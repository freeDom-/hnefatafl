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
    CancelledError,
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
        self.in_flight: list[_Request] = []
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
                    self.in_flight = batch
                    self.queue_seconds += sum(time.monotonic() - r.submitted for r in batch)
                    self.served += len(batch)
                    self.condition.notify_all()
                values = self.evaluate(first.identity, [item.state for item in batch])
                if len(values) != len(batch):
                    raise RuntimeError("Inference returned the wrong number of evaluations")
                with self.condition:
                    if self.error is None:
                        for item, value in zip(batch, values):
                            item.ready.set_result(value)
                    self.in_flight = []
        except BaseException as error:
            with self.condition:
                self._fail(error)

    def _fail(self, error: BaseException) -> None:
        if self.error is None:
            self.error = error
        for item in self.in_flight:
            item.ready.set_exception(self.error)
        self.in_flight = []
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


def selected_device(settings: TournamentExecution) -> str:
    if settings.inference_backend == "openvino":
        from .inference_backends import selected_openvino_device

        return selected_openvino_device(settings.inference_device)
    from .models import resolve_device

    device = resolve_device(settings.inference_device)
    return "cuda:0" if str(device) == "cuda" else str(device)


def effective_execution(
    settings: TournamentExecution,
    total: int,
    neural: list[bool],
    device: str | None,
    available_threads: int,
    *,
    suspendable: bool = False,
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
    # Explicit Batched opts in to neural actors. Automatic retains the measured
    # in-process accelerator strategy until the target hardware is validated.
    neural_actors = suspendable and concurrency > 1 and settings.mode == "batched"
    actor_local = neural_actors and settings.inference_backend == "pytorch" and device == "cpu"
    workers = (
        min(settings.search_workers, threads - int(use_models and not actor_local), concurrency)
        if (cpu_agents and concurrency > 1) or neural_actors
        else 0
    )
    if not use_models:
        concurrency = max(1, workers)
    if concurrency == 1:
        workers = 0
    batch = min(concurrency, settings.inference_batch_size) if use_models else 1
    actor_local = actor_local and workers > 0
    strategy = (
        "sequential"
        if concurrency == 1
        else "cpu_actors"
        if actor_local
        else "shared_inference_actors"
        if neural_actors and workers
        else "cooperative"
        if suspendable
        else "parallel_games"
    )
    return {
        "mode": "batched" if concurrency > 1 else "sequential",
        "strategy": strategy,
        "concurrent_games": concurrency,
        "inference_batch_size": batch,
        "cpu_threads": threads,
        "inference_threads": 1 if actor_local else threads - workers if use_models else 0,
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

        self.metrics: list[InferenceMetrics] = []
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
                self.metrics.append(InferenceMetrics())
                # The total cache allocation stays bounded with multiple models.
                self.caches.append(
                    ExactInferenceCache(4096 // len(players))
                    if settings.inference_cache_mode == "exact"
                    and effective["strategy"] != "cpu_actors"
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
        metrics = self.metrics[index]
        with self.lock:
            if (
                self.queue is None
                and not self.cooperative
                and self.backends[index] is None
                and self.caches[index] is None
            ):
                with metrics.measure(1):
                    metrics.requests += 1
                    metrics.cache_misses += 1
                    return [ai.policy_value(states[0], model=model)]
            return policy_value_batch(
                states,
                model,
                metrics=metrics,
                backend=self.backends[index],
                cache=self.caches[index],
            )

    def snapshot(self, actor_metrics: list | None = None) -> dict:
        from .inference import InferenceMetrics

        with self.lock:
            per_model = actor_metrics if actor_metrics is not None else self.metrics
            combined = InferenceMetrics()
            for item in per_model:
                combined.add(item)
            metrics = combined.snapshot()
            metrics["inference_by_model"] = [
                {
                    "inference_batches": item.batches,
                    "neural_evaluations": item.evaluations,
                    "inference_batch_size_max": item.batch_maximum,
                    "inference_batch_size_average": item.evaluations / item.batches
                    if item.batches
                    else 0.0,
                }
                for item in per_model
            ]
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


def tournament_game_context(game, opening, *, players, identities, max_plies, cancelled):
    """Run one tournament game on the shared inference-leaf protocol."""
    experiment = ai._experiment_game(
        game.ruleset,
        players[game.attacker],
        players[game.defender],
        game.seed,
        max_plies,
        cancelled,
        opening,
    )
    try:
        state, provided, details = next(experiment)
        while True:
            settings = ai._profile_configuration(provided)
            seat = game.attacker if state.turn == "attackers" else game.defender
            identity = identities[seat]
            policy_only = (
                settings.get("algorithm") == "neural" and settings.get("search_wrapper") == "none"
            )
            if policy_only:
                seconds = float(settings.get("time_limit", 2.0))
                if not math.isfinite(seconds) or not 0 < seconds <= 300:
                    raise ValueError("Time limit must be positive and at most 300 seconds")
                policy, value = yield identity, state
                details["value"] = value
            else:
                context = ai.mcts_context(
                    state, settings, diagnostics=details, should_stop=cancelled, neural=True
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


def _run_cooperative(
    entries, schedule, players, effective, should_stop, update, results, inference, statistics
):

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
            search.start(
                game.index,
                tournament_game_context(
                    game,
                    opening,
                    players=players,
                    identities=inference.identities,
                    max_plies=schedule.max_plies,
                    cancelled=should_stop,
                ),
            )
        update(len(search))

    try:
        search.run(refill)
    finally:
        statistics["search_cpu_seconds"] = search.traversal_cpu_seconds
        search.close()


def _run_concurrent(
    entries,
    schedule: TournamentSchedule,
    players: list[dict],
    effective: dict,
    should_stop: Callable[[], bool] | None,
    update: Callable[[int], None],
    results: TournamentResults,
    inference: _Inference | None,
    *,
    stop: threading.Event,
) -> None:
    concurrency = effective["concurrent_games"]
    processes = effective["search_workers"]
    context = mp.get_context("spawn")
    cpu_stop = context.Event() if processes else None
    waiting: dict[Future, ScheduledGame] = {}
    exhausted = False
    classical = threading.Lock()

    def cancelled() -> bool:
        return stop.is_set() or (should_stop is not None and should_stop())

    def collect(ready) -> Exception | None:
        failure = None
        for future in sorted(ready, key=lambda f: waiting[f].index):
            game = waiting.pop(future)
            try:
                results.add(game, future.result())
            except Exception as error:
                if isinstance(error, (CancelledError, InterruptedError)) and cancelled():
                    continue
                results.failures += 1
                failure = failure or error
        return failure

    def drain(_exc_type, error, _traceback) -> None:
        failure = collect(waiting.copy())
        if failure is not None:
            if error is None:
                raise failure
            error.add_note(f"Another tournament game also failed: {failure!r}")

    with ExitStack() as pools:
        # This callback runs after the executors have reaped their workers.
        # Futures that finished before or during shutdown are still valid.
        pools.push(drain)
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
            if "_policy_value" in config:
                return ai.choose_move(
                    state, config, diagnostics=diagnostics, should_stop=should_stop
                )
            if cpu is None:
                with classical:
                    return ai.choose_move(
                        state, config, diagnostics=diagnostics, should_stop=should_stop
                    )
            move, details = cpu.submit(_cpu_move, state, config).result()
            diagnostics.update(details)
            return move

        def fill() -> None:
            nonlocal exhausted
            while len(waiting) < concurrency and not exhausted and not cancelled():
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
                        cancelled,
                        decide,
                    )
                waiting[future] = game

        try:
            fill()
            while waiting and not cancelled():
                update(len(waiting))
                ready, _ = wait(waiting, timeout=0.1, return_when=FIRST_COMPLETED)
                failure = collect(ready)
                if failure is not None:
                    raise failure
                fill()
        finally:
            stop.set()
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
    device = selected_device(settings) if modern and any(neural) else None
    suspendable = (
        modern
        and all(neural)
        and all(
            ai._profile_configuration(player).get("algorithm") in ("mcts", "neural")
            and player.get("search_wrapper", "mcts") in ("mcts", "none")
            for player in players
        )
    )
    effective = effective_execution(
        settings, schedule.total, neural, device, _available_threads(), suspendable=suspendable
    )
    started = last_report = time.monotonic()
    setup_seconds = 0.0
    setup_complete = False
    last_count = 0
    inference = None
    pool = None
    statistics: dict = {}
    cooperative = suspendable and effective["concurrent_games"] > 1
    actor_local = effective["strategy"] == "cpu_actors"
    actor_search = effective["strategy"] in ("cpu_actors", "shared_inference_actors")

    def snapshot(active: int) -> dict:
        result = results.snapshot()
        if modern:
            count = len(results.games)
            elapsed = time.monotonic() - started
            inference_stats: dict = (
                inference.snapshot(pool.inference_metrics if pool and actor_local else None)
                if inference is not None
                else {}
            )
            if pool is not None:
                counters = pool.tournament_metrics
                positions = counters.get("search_inference_queue_positions", 0)
                statistics.update(
                    search_processes=len(pool.processes),
                    search_ipc_seconds=counters.get("search_ipc_seconds", 0),
                    search_cpu_seconds=sum(
                        game.get("search_cpu_seconds", 0) for game in results.games.values()
                    ),
                )
                if positions:
                    statistics["mean_inference_queue_seconds"] = (
                        counters["search_inference_queue_seconds"] / positions
                    )
            if setup_complete:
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
                **statistics,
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

    def ready() -> None:
        nonlocal setup_seconds, setup_complete, started, last_report
        setup_seconds = time.monotonic() - started
        setup_complete = not cancelled()
        started = last_report = time.monotonic()
        if report_interval > 0 and report is not None:
            report(snapshot(0))

    with ExitStack() as owned:
        failure: BaseException | None = None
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
            entries = iter(schedule.openings(cancelled))
            if not actor_search:
                ready()
            if actor_search and not cancelled():
                from .parallel_search import SearchPool, TournamentPhase

                assert inference is not None
                workers = effective["search_workers"]
                with SearchPool(workers, inference="actors" if actor_local else "parent") as pool:
                    phase = TournamentPhase(
                        models=inference.models,
                        entries=entries,
                        context={
                            "players": players,
                            "identities": inference.identities,
                            "max_plies": schedule.max_plies,
                        },
                        count=schedule.total,
                        concurrency=effective["concurrent_games"],
                        batch_size=effective["inference_batch_size"],
                        complete=lambda index, game: results.add(schedule.game(index), game),
                        progress=publish,
                        ready=ready,
                        evaluate=None if actor_local else inference.evaluate,
                    )
                    for _ in pool.games(
                        "tournament",
                        None,
                        {
                            "inference_cache_mode": settings.inference_cache_mode
                            if actor_local
                            else "off",
                            "inference_cache_capacity": max(
                                1, 4096 // (len(inference.models) * workers)
                            ),
                        },
                        seed=schedule.seed,
                        should_stop=cancelled,
                        tournament=phase,
                    ):
                        pass  # Tournament results are committed as soon as the parent receives them.
                    statistics["search_worker_peak_active"] = pool.performance[
                        "search_worker_peak_active"
                    ]
            elif cooperative and not cancelled():
                _run_cooperative(
                    entries,
                    schedule,
                    players,
                    effective,
                    cancelled,
                    publish,
                    results,
                    inference,
                    statistics,
                )
            elif effective["concurrent_games"] > 1:
                _run_concurrent(
                    entries,
                    schedule,
                    players,
                    effective,
                    should_stop,
                    publish,
                    results,
                    inference,
                    stop=stop,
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
        except BaseException as error:
            if not (isinstance(error, InterruptedError) and should_stop and should_stop()):
                failure = error
                raise
        finally:
            stop.set()
            if report_interval > 0:
                try:
                    publish(0, final=True)
                except Exception as reporting_error:
                    if failure is None:
                        raise
                    failure.add_note(
                        f"Saving the final tournament progress also failed: {reporting_error!r}"
                    )
        return snapshot(0)
