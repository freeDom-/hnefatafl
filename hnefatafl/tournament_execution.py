"""Bounded game execution and shared neural inference for AI Testing."""

from __future__ import annotations

import hashlib
import math
import multiprocessing as mp
import os
import random
import threading
import time
from collections import deque
from concurrent.futures import (
    FIRST_COMPLETED,
    Future,
    ProcessPoolExecutor,
    ThreadPoolExecutor,
    wait,
)
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator

from . import ai
from .cooperative import CooperativeSearch, single_identity
from .engine import Move, State
from .tournament_schedule import ScheduledGame, TournamentResults, TournamentSchedule


class TournamentExecution(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    mode: Literal["auto", "sequential", "batched"] = "auto"
    concurrent_games: StrictInt = Field(default=8, ge=1, le=64)
    inference_batch_size: StrictInt = Field(default=16, ge=1, le=64)
    cpu_threads: StrictInt = Field(default=2, ge=1, le=64)
    search_workers: StrictInt = Field(default=2, ge=0, le=32)
    inference_backend: Literal["pytorch", "openvino"] = "pytorch"
    inference_device: str = Field(default="cpu", max_length=16)
    inference_cache_mode: Literal["off", "exact"] = "off"

    @model_validator(mode="after")
    def validate_device(self):
        import re

        devices = (
            r"(auto|CPU|GPU(\.\d{1,3})?)"
            if self.inference_backend == "openvino"
            else r"(auto|cpu|mps|cuda(:\d{1,3})?)"
        )
        if not re.fullmatch(devices, self.inference_device):
            raise ValueError("The inference device is invalid for the selected backend")
        return self


def execution_settings(config: dict) -> TournamentExecution:
    # Inputs without an execution section keep the historical serial path.
    return TournamentExecution.model_validate(config.get("execution", {"mode": "sequential"}))


Evaluation = tuple[dict[Move, float], float]
EvaluateBatch = Callable[[int, list[State]], list[Evaluation]]


@dataclass
class _Request:
    identity: int
    state: State
    ready: Future[Evaluation]
    submitted: float


class InferenceQueue:
    """One owner serves bounded batches for synchronous, dependent searches.

    Each admitted game waits on at most one leaf. The oldest request selects the
    model for the next pass, so a busy model cannot starve another model.
    """

    def __init__(
        self,
        evaluate: EvaluateBatch,
        *,
        capacity: int,
        batch_size: int,
        should_stop: Callable[[], bool],
        gather_seconds: float,
    ):
        self.evaluate = evaluate
        self.capacity = capacity
        self.batch_size = batch_size
        self.should_stop = should_stop
        self.gather_seconds = gather_seconds
        self.condition = threading.Condition()
        self.requests: deque[_Request] = deque()
        self.error: BaseException | None = None
        self.queue_seconds = 0.0
        self.served = 0
        self.thread = threading.Thread(target=self._run, name="tournament-inference")
        self.thread.start()

    def request(self, identity: int, state: State) -> Evaluation:
        future: Future[Evaluation] = Future()
        with self.condition:
            self.condition.wait_for(
                lambda: (
                    self.error is not None
                    or self.should_stop()
                    or len(self.requests) < self.capacity
                )
            )
            if self.error is not None:
                raise self.error
            if self.should_stop():
                raise InterruptedError("Tournament stopped during inference")
            self.requests.append(_Request(identity, state, future, time.monotonic()))
            self.condition.notify_all()
        return future.result()

    def _run(self) -> None:
        batch: list[_Request] = []
        try:
            while True:
                with self.condition:
                    self.condition.wait_for(lambda: self.error is not None or self.requests)
                    if self.error is not None:
                        return
                    first = self.requests[0]
                    while True:
                        batch = [item for item in self.requests if item.identity == first.identity][
                            : self.batch_size
                        ]
                        left = first.submitted + self.gather_seconds - time.monotonic()
                        if (
                            len(batch) == self.batch_size
                            or len(self.requests) == self.capacity
                            or left <= 0
                        ):
                            break
                        self.condition.wait(left)
                        if self.error is not None:
                            return
                    if self.should_stop():
                        raise InterruptedError("Tournament stopped during inference")
                    selected = {item.ready for item in batch}
                    self.requests = deque(r for r in self.requests if r.ready not in selected)
                    self.queue_seconds += sum(time.monotonic() - r.submitted for r in batch)
                    self.served += len(batch)
                    self.condition.notify_all()
                values = self.evaluate(first.identity, [item.state for item in batch])
                if len(values) != len(batch):
                    raise RuntimeError("Inference returned the wrong number of evaluations")
                with self.condition:
                    for item, value in zip(batch, values):
                        if self.error is not None:
                            item.ready.set_exception(self.error)
                        else:
                            item.ready.set_result(value)
                    batch = []
        except BaseException as error:
            with self.condition:
                self._fail(error)
                for item in batch:
                    if not item.ready.done():
                        item.ready.set_exception(error)

    def _fail(self, error: BaseException) -> None:
        if self.error is None:
            self.error = error
        while self.requests:
            self.requests.popleft().ready.set_exception(self.error)
        self.condition.notify_all()

    def stop(self) -> None:
        with self.condition:
            self._fail(InterruptedError("Tournament inference stopped"))

    def close(self) -> None:
        self.stop()
        self.thread.join()


def _available_threads() -> int:
    count = (
        len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
    )
    try:
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()
        if quota != "max":
            count = min(count, max(1, int(quota) // int(period)))
    except (OSError, ValueError, ZeroDivisionError):
        pass
    return count


def _neural(player: dict) -> bool:
    return bool(
        player.get("model_path") or player.get("_model") is not None
    ) and ai._profile_configuration(player).get("algorithm") in (
        "mcts",
        "neural",
        "alpha_beta",
        "alphabeta",
    )


def _accelerator(backend: str, device: str) -> bool:
    return device.startswith("cuda") or (backend == "openvino" and device.startswith("GPU"))


def effective_execution(
    settings: TournamentExecution,
    total: int,
    neural: list[bool],
    device: str | None,
    available_threads: int,
) -> dict:
    use_models = any(neural)
    cpu_agents = not all(neural)
    threads = min(settings.cpu_threads, available_threads)
    parallel = settings.mode == "batched" or (
        settings.mode == "auto"
        and (
            not use_models
            or (device is not None and _accelerator(settings.inference_backend, device))
        )
    )
    concurrency = min(total, settings.concurrent_games) if parallel else 1
    workers = (
        min(settings.search_workers, threads - int(use_models), concurrency)
        if cpu_agents and concurrency > 1
        else 0
    )
    if not use_models:
        concurrency = max(1, workers)
    if concurrency == 1:
        workers = 0
    batch = min(concurrency, settings.inference_batch_size) if use_models else 1
    return {
        "mode": "batched" if concurrency > 1 else "sequential",
        "concurrent_games": concurrency,
        "inference_batch_size": batch,
        "cpu_threads": threads,
        "inference_threads": max(1, threads - workers) if use_models else 0,
        "search_workers": workers,
        "inference_backend": settings.inference_backend if use_models else None,
        "inference_device": device,
        "precision": "float32" if use_models else None,
        "inference_cache_mode": settings.inference_cache_mode if use_models else "off",
        "shared_time_limits": concurrency > 1,
    }


class _Inference:
    def __init__(
        self,
        players: list[dict],
        settings: TournamentExecution,
        effective: dict,
        should_stop: Callable[[], bool],
        owned: ExitStack,
        *,
        cooperative: bool,
        revisions: dict[str, str],
    ):
        import torch

        from .inference import ExactInferenceCache, InferenceMetrics
        from .inference_backends import create_inference
        from .models import ARCHITECTURE, load_checkpoint

        self.metrics = InferenceMetrics()
        self.lock = threading.Lock()
        self.models: list[Any] = []
        self.backends: list[Any] = []
        self.caches: list[Any] = []
        self.queue: InferenceQueue | None = None
        self.identities: dict[int, int] = {}
        self.cooperative = cooperative
        compiled_batch = effective["inference_batch_size"]
        device = effective["inference_device"]
        old_threads = torch.get_num_threads()
        torch.set_num_threads(effective["inference_threads"])
        owned.callback(torch.set_num_threads, old_threads)
        if device.startswith("cuda"):
            matmul_precision = torch.get_float32_matmul_precision()
            convolution_tf32 = torch.backends.cudnn.allow_tf32
            torch.set_float32_matmul_precision("highest")
            torch.backends.cudnn.allow_tf32 = False
            owned.callback(torch.set_float32_matmul_precision, matmul_precision)
            owned.callback(setattr, torch.backends.cudnn, "allow_tf32", convolution_tf32)
        identities: dict[tuple, int] = {}
        model_details = []
        for seat, player in enumerate(players):
            if should_stop():
                raise InterruptedError("Tournament stopped during model setup")
            if not _neural(player):
                continue
            identity: tuple
            supplied = player.get("_model")
            if supplied is None:
                path = Path(player["model_path"]).resolve(strict=True)
                stat = path.stat()
                revision = stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size
                identity = (path, *revision)
            else:
                identity = (id(supplied),)
            # A run has one fixed encoding implementation, backend, device and FP32
            # precision. Each bucket owns one validated checkpoint/architecture.
            if identity not in identities:
                checkpoint_hash = None
                if supplied is None:
                    model, _ = load_checkpoint(
                        path, "cpu" if settings.inference_backend == "openvino" else device
                    )
                    with path.open("rb") as file:
                        checkpoint_hash = hashlib.file_digest(file, "sha256").hexdigest()
                    expected = revisions.get(player.get("model_id", ""))
                    if expected is not None and checkpoint_hash != expected:
                        raise ValueError(
                            "The tournament checkpoint does not match its selected revision"
                        )
                    current = path.stat()
                    if (
                        current.st_dev,
                        current.st_ino,
                        current.st_mtime_ns,
                        current.st_size,
                    ) != revision:
                        raise ValueError("The tournament checkpoint changed during model setup")
                else:
                    model = supplied
                    if str(next(model.parameters()).device) != device:
                        raise ValueError("The supplied model does not match the inference device")
                backend = None
                if settings.inference_backend == "openvino":
                    backend = create_inference(
                        model,
                        {
                            "inference_backend": "openvino",
                            "inference_device": device,
                            "cpu_threads": effective["inference_threads"],
                            "inference_batch_size": compiled_batch,
                            "self_play_concurrency": effective["concurrent_games"],
                            "games": effective["concurrent_games"],
                        },
                    )
                    owned.callback(backend.close)
                    backend.refresh()
                identities[identity] = len(self.models)
                self.models.append(model)
                self.backends.append(backend)
                # The total cache allocation stays bounded with multiple models.
                self.caches.append(
                    ExactInferenceCache(4096 // len(players))
                    if settings.inference_cache_mode == "exact"
                    else None
                )
                model_details.append(
                    {
                        "model_id": player.get("model_id"),
                        "checkpoint_sha256": checkpoint_hash,
                        "architecture": ARCHITECTURE,
                        **model.config,
                    }
                )
            self.identities[seat] = identities[identity]
        effective["models"] = model_details

        if effective["concurrent_games"] > 1 and not cooperative:
            self.queue = InferenceQueue(
                self.evaluate,
                capacity=effective["concurrent_games"],
                batch_size=compiled_batch,
                should_stop=should_stop,
                gather_seconds=0.0015
                if _accelerator(settings.inference_backend, device)
                else 0.0008,
            )
            owned.callback(self.queue.close)

        if not cooperative:
            for seat, model_index in self.identities.items():
                players[seat]["_policy_value"] = self._provider(model_index, should_stop)

    def _provider(self, index: int, should_stop: Callable[[], bool]):
        def evaluate(state: State) -> Evaluation:
            if should_stop():
                raise InterruptedError("Tournament stopped during inference")
            if self.queue is not None:
                return self.queue.request(index, state)
            return self.evaluate(index, [state])[0]

        return evaluate

    def evaluate(self, index: int, states: list[State]) -> list[Evaluation]:
        from .inference import policy_value_batch

        model = self.models[index]
        with self.lock:
            if (
                self.queue is None
                and not self.cooperative
                and self.backends[index] is None
                and self.caches[index] is None
            ):
                with self.metrics.measure(1):
                    self.metrics.requests += 1
                    self.metrics.cache_misses += 1
                    return [ai.policy_value(states[0], model=model)]
            return policy_value_batch(
                states,
                model,
                metrics=self.metrics,
                backend=self.backends[index],
                cache=self.caches[index],
            )

    def snapshot(self) -> dict:
        with self.lock:
            metrics = self.metrics.snapshot()
        if self.queue is not None:
            with self.queue.condition:
                metrics["mean_inference_queue_seconds"] = self.queue.queue_seconds / max(
                    1, self.queue.served
                )
        return metrics


_cpu_stop: Any = None


def _initialize_cpu_worker(stop) -> None:
    global _cpu_stop
    _cpu_stop = stop
    parent = mp.parent_process()
    if parent is not None:

        def stop_when_parent_exits() -> None:
            parent.join()
            os._exit(1)

        threading.Thread(
            target=stop_when_parent_exits, name="tournament-parent", daemon=True
        ).start()


def _cpu_game(game, opening, attackers, defenders, max_plies) -> dict:
    return _play(game, opening, attackers, defenders, max_plies, _cpu_stop.is_set)


def _cpu_move(state, config) -> tuple[Move, dict]:
    details: dict = {}
    return ai.choose_move(state, config, diagnostics=details, should_stop=_cpu_stop.is_set), details


def _play(
    game, opening, attackers, defenders, max_plies, should_stop, decide=None, on_move=None
) -> dict:
    extra = {}
    if opening is not None:
        extra["opening"] = opening
    if decide is not None:
        extra["_choose_move"] = decide
    if on_move is not None:
        extra["_on_move"] = on_move
    return ai.play_game(
        game.ruleset,
        attackers,
        defenders,
        seed=game.seed,
        max_plies=max_plies,
        should_stop=should_stop,
        **extra,
    )


def _run_cooperative(
    entries, schedule, players, effective, should_stop, update, results, inference
):
    """Use the training scheduler when every agent can suspend at neural leaves."""

    def play(game, opening):
        experiment = ai._experiment_game(
            game.ruleset,
            players[game.attacker],
            players[game.defender],
            game.seed,
            schedule.max_plies,
            should_stop,
            opening,
        )
        try:
            state, provided, details = next(experiment)
            while True:
                settings = ai._profile_configuration(provided)
                seat = game.attacker if state.turn == "attackers" else game.defender
                identity = inference.identities[seat]
                policy_only = (
                    settings.get("algorithm") == "neural"
                    and settings.get("search_wrapper") == "none"
                )
                if policy_only:
                    seconds = float(settings.get("time_limit", 2.0))
                    if not math.isfinite(seconds) or not 0 < seconds <= 300:
                        raise ValueError("Time limit must be positive and at most 300 seconds")
                    policy, value = yield identity, state
                    details["value"] = value
                else:
                    context = ai.mcts_context(
                        state, settings, diagnostics=details, should_stop=should_stop, neural=True
                    )
                    policy = yield from single_identity(context, identity=identity)
                move = ai._select_policy_move(
                    policy, settings, random.Random(settings["seed"]), policy_only=policy_only
                )
                details["best_move"] = move.to_dict()
                state, provided, details = experiment.send(move)
        except StopIteration as finished:
            return finished.value
        finally:
            experiment.close()

    search = CooperativeSearch(
        inference.evaluate,
        identities=len(inference.models),
        batch_size=effective["inference_batch_size"],
        should_stop=should_stop,
        on_complete=lambda index, outcome: results.add(schedule.game(index), outcome),
    )

    def refill() -> None:
        while len(search) < effective["concurrent_games"]:
            entry = next(entries, None)
            if entry is None:
                break
            game, opening = entry
            search.start(game.index, play(game, opening))
        update(len(search))

    try:
        search.run(refill)
    finally:
        search.close()


def _run_concurrent(
    entries,
    schedule: TournamentSchedule,
    players: list[dict],
    effective: dict,
    should_stop: Callable[[], bool],
    update: Callable[[int], None],
    results: TournamentResults,
    inference: _Inference | None,
) -> None:
    concurrency = effective["concurrent_games"]
    processes = effective["search_workers"]
    context = mp.get_context("spawn")
    cpu_stop = context.Event() if processes else None
    waiting: dict[Future, ScheduledGame] = {}
    exhausted = False

    with ExitStack() as pools:
        cpu = (
            pools.enter_context(
                ProcessPoolExecutor(
                    processes,
                    mp_context=context,
                    initializer=_initialize_cpu_worker,
                    initargs=(cpu_stop,),
                )
            )
            if processes
            else None
        )
        threads = (
            pools.enter_context(
                ThreadPoolExecutor(concurrency, thread_name_prefix="tournament-game")
            )
            if inference is not None or cpu is None
            else None
        )

        def decide(state, config, *, diagnostics, should_stop):
            if cpu is None or "_policy_value" in config:
                return ai.choose_move(
                    state, config, diagnostics=diagnostics, should_stop=should_stop
                )
            move, details = cpu.submit(_cpu_move, state, config).result()
            diagnostics.update(details)
            return move

        def fill() -> None:
            nonlocal exhausted
            while len(waiting) < concurrency and not exhausted and not should_stop():
                entry = next(entries, None)
                if entry is None:
                    exhausted = True
                    break
                game, opening = entry
                attackers, defenders = players[game.attacker], players[game.defender]
                if (
                    cpu is not None
                    and "_policy_value" not in attackers
                    and "_policy_value" not in defenders
                ):
                    future = cpu.submit(
                        _cpu_game, game, opening, attackers, defenders, schedule.max_plies
                    )
                else:
                    assert threads is not None
                    future = threads.submit(
                        _play,
                        game,
                        opening,
                        attackers,
                        defenders,
                        schedule.max_plies,
                        should_stop,
                        decide,
                    )
                waiting[future] = game

        try:
            fill()
            while waiting and not should_stop():
                update(len(waiting))
                ready, _ = wait(waiting, timeout=0.1, return_when=FIRST_COMPLETED)
                failure = None
                for future in sorted(ready, key=lambda f: waiting[f].index):
                    game = waiting.pop(future)
                    try:
                        results.add(game, future.result())
                    except Exception as error:
                        if not should_stop():
                            results.failures += 1
                        failure = failure or error
                if failure is not None and not should_stop():
                    raise failure
                fill()
        finally:
            if cpu_stop is not None:
                cpu_stop.set()
            if inference is not None and inference.queue is not None:
                inference.queue.stop()
            for future in waiting:
                future.cancel()


def run_tournament(
    config: dict,
    report: Callable[[dict], None] | None,
    should_stop: Callable[[], bool] | None,
    *,
    report_interval: float,
) -> dict:
    schedule = TournamentSchedule(config)
    results = TournamentResults(schedule)
    settings = execution_settings(config)
    modern = "execution" in config
    players = [dict(player) for player in schedule.players]
    stop = threading.Event()

    def cancelled() -> bool:
        return stop.is_set() or (should_stop is not None and should_stop())

    neural = [_neural(player) for player in players]
    device = None
    if modern and any(neural):
        if settings.inference_backend == "openvino":
            from .inference_backends import selected_openvino_device

            device = selected_openvino_device(settings.inference_device)
        else:
            from .models import resolve_device

            resolved = resolve_device(settings.inference_device)
            if resolved.type == "cuda" and resolved.index is None:
                resolved = resolve_device("cuda:0")
            device = str(resolved)
    effective = effective_execution(settings, schedule.total, neural, device, _available_threads())
    started = last_report = time.monotonic()
    setup_seconds = 0.0
    last_count = 0
    inference = None
    cooperative = (
        modern
        and effective["concurrent_games"] > 1
        and all(neural)
        and all(
            player.get("algorithm") in ("mcts", "neural")
            and player.get("search_wrapper", "mcts") in ("mcts", "none")
            for player in players
        )
    )

    def snapshot(active: int) -> dict:
        result = results.snapshot()
        if modern:
            count = len(results.games)
            elapsed = time.monotonic() - started
            inference_stats: dict = inference.snapshot() if inference is not None else {}
            result["execution"] = effective
            result["performance"] = {
                "total_games": schedule.total,
                "completed_games": count,
                "active_games": active,
                "pending_games": schedule.total - count - active - results.failures,
                "failed_games": results.failures,
                "unfinished_games": results.truncated,
                "elapsed_seconds": elapsed,
                "setup_seconds": setup_seconds,
                "games_per_hour": count * 3600 / elapsed if elapsed else 0,
                "eta_seconds": elapsed * (schedule.total - count) / count
                if count and active
                else None,
                **inference_stats,
                "neural_evaluations_per_second": inference_stats.get("neural_evaluations", 0)
                / elapsed
                if elapsed
                else 0,
            }
        return result

    def publish(active: int, *, final: bool = False) -> None:
        nonlocal last_report, last_count
        if report is None:
            return
        now = time.monotonic()
        count = len(results.games)
        if (
            final
            or (
                report_interval > 0
                and (now - last_report >= report_interval or count - last_count >= 16)
            )
            or (report_interval == 0 and count != last_count)
        ):
            report(snapshot(active))
            last_report, last_count = now, count

    def sequential_progress() -> None:
        publish(1)

    with ExitStack() as owned:
        try:
            if modern and any(neural) and not cancelled():
                inference = _Inference(
                    players,
                    settings,
                    effective,
                    cancelled,
                    owned,
                    cooperative=cooperative,
                    revisions=config.get("_checkpoint_revisions", {}),
                )
            setup_seconds = time.monotonic() - started
            started = last_report = time.monotonic()
            entries = iter(schedule.openings(cancelled))
            if report_interval > 0 and report is not None:
                report(snapshot(0))
            if cooperative:
                _run_cooperative(
                    entries, schedule, players, effective, cancelled, publish, results, inference
                )
            elif effective["concurrent_games"] > 1:
                _run_concurrent(
                    entries, schedule, players, effective, cancelled, publish, results, inference
                )
            else:
                for game, opening in entries:
                    try:
                        result = _play(
                            game,
                            opening,
                            players[game.attacker],
                            players[game.defender],
                            schedule.max_plies,
                            should_stop,
                            on_move=sequential_progress if modern and report_interval > 0 else None,
                        )
                    except Exception:
                        results.failures += int(not cancelled())
                        raise
                    results.add(game, result)
                    publish(0)
        except InterruptedError:
            if not cancelled():
                raise
        finally:
            stop.set()
            if report_interval > 0:
                publish(0, final=True)
        return snapshot(0)
