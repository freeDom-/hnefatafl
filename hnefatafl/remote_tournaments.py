"""Lease-scoped AI Testing transport on the enrolled worker protocol."""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import re
import secrets
from typing import Annotated, Any, Literal

from fastapi import FastAPI, Header
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StrictFloat, StrictInt, model_validator

from .ai import _profile_configuration
from .engine import Move, apply_move, new_game
from .openings import OPENING_VERSION
from .remote_training import FinishRequest, RemoteTraining, digest, fail, timestamp
from .tournament_execution import execution_settings
from .tournament_schedule import TournamentResults, TournamentSchedule
from .tournaments import TournamentManager, timestamp as ended_at

REPORT_GAMES = 8
REPORT_BYTES = 512_000
_LOST = "The tournament worker stopped. Completed games have been kept."
Side = Literal["attackers", "defenders"]
Count = Annotated[StrictInt, Field(ge=0, le=1_000_000_000_000)]
Measurement = Annotated[StrictFloat, Field(ge=0, le=1e12, allow_inf_nan=False)]
Fraction = Annotated[StrictFloat, Field(ge=0, le=1, allow_inf_nan=False)]


class ReplayMove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: StrictInt = Field(ge=0, le=120)
    target: StrictInt = Field(ge=0, le=120)


class GameDiagnostics(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decisions: Count
    mean_completed_depth: Measurement | None = None
    mean_decision_time: Measurement | None = None
    mean_nodes: Measurement | None = None
    mean_evaluations: Measurement | None = None
    mean_simulations: Measurement | None = None
    total_cutoffs: Count = 0
    transposition_cutoffs: Count = 0
    symmetry_moves_skipped: Count = 0
    depth_cap_reached_fraction: Fraction | None = None
    configured_simulations: Measurement | None = None
    simulation_decisions: Count = 0
    eligible_simulation_decisions: Count = 0
    budget_reached_decisions: Count = 0
    budget_reached_fraction: Fraction | None = None
    deadline_cutoffs: Count = 0
    immediate_win_shortcuts: Count = 0

    def validate_search(self, decisions: int, config: dict, won: bool) -> None:
        if self.decisions != decisions:
            raise ValueError("Tournament search counters do not match the replay")
        if not decisions and self.model_dump(exclude_defaults=True) != {"decisions": 0}:
            raise ValueError("A side with no decisions cannot report search work")
        algorithm = config.get("algorithm", "baseline")
        wrapper = config.get("search_wrapper", "mcts")
        if self.mean_completed_depth is not None:
            depth = (
                config.get("depth", 2)
                if algorithm in ("alpha_beta", "alphabeta")
                or (algorithm == "neural" and wrapper == "alpha_beta")
                else 1
            )
            if self.mean_completed_depth > depth:
                raise ValueError("Tournament search depth exceeds the configured depth")
        is_mcts = algorithm == "mcts" or (algorithm == "neural" and wrapper == "mcts")
        reported = self.model_fields_set & {
            "configured_simulations",
            "simulation_decisions",
            "eligible_simulation_decisions",
            "budget_reached_decisions",
            "budget_reached_fraction",
            "deadline_cutoffs",
            "immediate_win_shortcuts",
        }
        if not reported and self.mean_simulations is None:
            return
        budget = config.get("iterations", 80)
        wins, reached, cutoffs = (
            self.immediate_win_shortcuts,
            self.budget_reached_decisions,
            self.deadline_cutoffs,
        )
        eligible = self.eligible_simulation_decisions
        fraction = reached / eligible if eligible else None
        if (
            not is_mcts
            or self.configured_simulations != budget
            or self.simulation_decisions != decisions
            or not decisions
            or wins > int(won)
            or eligible + wins != decisions
            or reached + cutoffs != eligible
            or self.budget_reached_fraction != fraction
            or self.mean_simulations is None
        ):
            raise ValueError("Tournament MCTS budget counters are inconsistent")
        total = self.mean_simulations * decisions
        if not (
            reached * budget + cutoffs - 1e-7
            <= total
            <= reached * budget + cutoffs * (budget - 1) + 1e-7
            and math.isclose(total, round(total), rel_tol=0, abs_tol=1e-7)
        ):
            raise ValueError("Tournament MCTS simulation count is inconsistent")


class GameReport(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    game_index: StrictInt = Field(ge=0, lt=1800)
    moves: list[ReplayMove] = Field(max_length=1006)
    total_decision_time: Measurement
    diagnostics: dict[Side, GameDiagnostics] = Field(default_factory=dict, max_length=2)


class TournamentLeaseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_token: str = Field(min_length=1, max_length=128)


class ModelInferenceReport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inference_batches: Count
    neural_evaluations: Count
    inference_batch_size_max: StrictInt = Field(ge=0, le=64)
    inference_batch_size_average: StrictFloat = Field(ge=0, le=64, allow_inf_nan=False)

    @model_validator(mode="after")
    def validate_batch_sizes(self):
        batches, evaluations = self.inference_batches, self.neural_evaluations
        size = evaluations / batches if batches else 0
        if (
            self.inference_batch_size_average != size
            or bool(batches) != bool(evaluations)
            or size > self.inference_batch_size_max
            or self.inference_batch_size_max > evaluations
            or evaluations < batches
        ):
            raise ValueError("Inconsistent inference batch counts")
        return self


class TournamentReport(TournamentLeaseRequest):
    sequence: StrictInt = Field(ge=0, le=2**53 - 1)
    games: list[GameReport] = Field(default_factory=list, max_length=REPORT_GAMES)
    # A worker can report only bounded measurements. Game counts are server-owned.
    elapsed_seconds: float = Field(default=0, ge=0, le=1e9, allow_inf_nan=False)
    setup_seconds: float = Field(default=0, ge=0, le=1e9, allow_inf_nan=False)
    active_games: StrictInt = Field(default=0, ge=0, le=64)
    failed_games: StrictInt = Field(default=0, ge=0, le=64)
    inference_batch_size_average: float = Field(default=0, ge=0, le=64)
    inference_batch_size_max: StrictInt = Field(default=0, ge=0, le=64)
    inference_batches: StrictInt = Field(default=0, ge=0, le=2**53 - 1)
    neural_evaluations: StrictInt = Field(default=0, ge=0, le=2**53 - 1)
    inference_cache_hit_rate: float = Field(default=0, ge=0, le=1)
    mean_inference_queue_seconds: float = Field(default=0, ge=0, le=1e9, allow_inf_nan=False)
    inference_by_model: list[ModelInferenceReport] = Field(default_factory=list, max_length=4)
    search_processes: StrictInt = Field(default=0, ge=0, le=32)
    search_cpu_seconds: Measurement = 0.0
    search_ipc_seconds: Measurement = 0.0
    execution: dict[str, Any] | None = None


def compatible(config: dict, capabilities: dict) -> bool:
    if (
        capabilities.get("ai_tournaments") is not True
        or capabilities.get("ai_tournament_protocol") != 2
    ):
        return False
    if not any(item["config"].get("model_id") for item in config["players"]):
        return True
    settings = execution_settings(config)
    device = settings.inference_device
    if settings.inference_cache_mode not in capabilities.get("inference_cache_modes", ["off"]):
        return False
    if settings.inference_backend == "openvino":
        from .inference_backends import supports_openvino

        return supports_openvino(capabilities, device)
    if "pytorch" not in capabilities.get("inference_backends", ["pytorch"]):
        return False
    if device == "mps":
        return capabilities.get("mps_available") is True
    if device.startswith("cuda"):
        devices = capabilities.get("devices", [])
        if not isinstance(devices, list):
            return False
        return capabilities.get("cuda_available") is True and (
            device == "cuda"
            or any(isinstance(entry, dict) and entry.get("id") == device for entry in devices)
        )
    return device != "cpu" or capabilities.get("cpu_available", True) is True


class RemoteTournaments:
    def __init__(self, manager: TournamentManager, training: RemoteTraining):
        self.manager = manager
        self.training = training
        self.store = manager.store
        self.lock = training.lock
        self.openings: dict[int, Any] = {}
        self.opening_id: str = ""
        self.opening_source: Any = None
        self.results_cache: tuple[str, int, TournamentResults] | None = None

    @staticmethod
    def _devices(capabilities: dict) -> dict:
        result = {
            key: capabilities[key]
            for key in (
                "inference_backends",
                "openvino_devices",
            )
            if key in capabilities
        }
        devices = capabilities.get("devices", [])
        if isinstance(devices, list):
            result["devices"] = [
                {"id": entry["id"], "name": entry["name"][:200]}
                for entry in devices[:64]
                if isinstance(entry, dict)
                and isinstance(entry.get("id"), str)
                and re.fullmatch(r"cuda:\d{1,3}", entry["id"])
                and isinstance(entry.get("name"), str)
            ]
        for key in ("cpu_available", "cuda_available", "mps_available"):
            if type(capabilities.get(key)) is bool:
                result[key] = capabilities[key]
        default = capabilities.get("default_device")
        if isinstance(default, str) and re.fullmatch(r"cpu|mps|cuda(?::\d{1,3})?", default):
            result["default_device"] = default
        return result

    def workers(self, include_devices: bool = False) -> list[dict]:
        workers = [
            {
                **{key: worker[key] for key in ("id", "name")},
                **(
                    {
                        "status": self.training.public_worker(worker, {})["status"],
                        "capabilities": self._devices(worker.get("capabilities", {})),
                    }
                    if include_devices
                    else {}
                ),
            }
            for worker in self.store.workers()
            if not worker.get("revoked_at")
            and self.training.compatibility(worker)["eligible"]
            and worker.get("capabilities", {}).get("ai_tournaments") is True
            and worker.get("capabilities", {}).get("ai_tournament_protocol") == 2
        ]
        if include_devices:
            try:
                from .models import device_info

                capabilities = self._devices(device_info())
            except ImportError:
                capabilities = {"inference_backends": []}
            workers.insert(
                0,
                {
                    "id": "",
                    "name": "Local server",
                    "status": "online",
                    "capabilities": capabilities,
                },
            )
        return workers

    def select(self, worker_id: str, config: dict) -> dict:
        worker = self.store.get_worker(worker_id)
        if (
            worker is None
            or worker.get("revoked_at")
            or self.training.public_worker(worker, {})["status"] != "online"
            or not self.training.compatibility(worker)["eligible"]
            or not compatible(config, worker.get("capabilities", {}))
        ):
            fail(
                "Select a compatible worker with the requested AI Testing inference capabilities.",
                409,
            )
        return worker

    def reconcile(self) -> None:
        with self.manager.lock:
            for record in self.store.remote_tournaments():
                if (
                    "remote" in record
                    and record["status"] == "running"
                    and not self.manager.alive(record)
                ):
                    self.expire(record)

    def expire(self, record: dict) -> None:
        self.store.fail_running_tournament(record["id"], ended_at=ended_at(), error=_LOST)

    def revoke(self, worker_id: str) -> None:
        with self.manager.lock:
            for record in self.store.remote_tournaments(worker_id):
                remote = record.get("remote", {})
                if record["status"] == "running" and remote.get("target_worker_id") == worker_id:
                    self.store.update_tournament(
                        record["id"],
                        {
                            "status": "failed" if "worker_id" in remote else "cancelled",
                            "ended_at": ended_at(),
                            "error": "The remote worker was revoked.",
                            "progress": {
                                **record["progress"],
                                "active_games": 0,
                                "eta_seconds": None,
                            },
                        },
                        running=True,
                    )

    def claim(self, worker: dict, compatibility: dict, nonce: str, bearer: str, active: int):
        """Return a lease or reserve all this worker's slots for its tournament."""
        with self.manager.lock:
            records = self.store.remote_tournaments(worker["id"])
            registered = next(
                (record for record in records if record["remote"].get("claim_request_id") == nonce),
                None,
            )
            exclusive = any(
                record["status"] == "running" and record["remote"].get("worker_id")
                for record in records
            )
            queued = next(
                (
                    item
                    for item in records
                    if item["status"] == "running"
                    and item["remote"].get("worker_id") is None
                    and compatibility["eligible"]
                    and compatible(item["config"], worker.get("capabilities", {}))
                ),
                None,
            )
            if registered is not None:
                if registered["status"] != "running" or not self.manager.alive(registered):
                    fail("This claim has already ended. Use a new claim request.", 409)
                record = registered
            elif queued is not None and active == 0:
                record = queued
            else:
                # Drain currently occupied slots before starting a tournament.
                return None, exclusive or queued is not None
            token = hmac.new(
                bearer.encode(), f"{record['id']}:{nonce}".encode(), hashlib.sha256
            ).hexdigest()
            remote = {
                **record["remote"],
                "worker_id": worker["id"],
                "claim_request_id": nonce,
                "lease_hash": digest(token),
                "expires": timestamp() + self.training.lease_seconds,
            }
            self.store.update_tournament(record["id"], {"remote": remote}, running=True)
            config = record["config"]
            return {
                "id": record["id"],
                "kind": "tournament",
                "config": {**config, "players": [player["config"] for player in config["players"]]},
                "lease_token": token,
            }, True

    def lease(
        self,
        identifier: str,
        authorization: str | None,
        token: str,
        *,
        terminal=False,
        summary=False,
    ):
        worker = self.training.authenticate(authorization)
        record = self.store.get_tournament(identifier, summary=summary)
        if record is None or "remote" not in record:
            fail("Remote tournament not found.", 404)
        remote = record["remote"]
        if remote.get("worker_id") != worker["id"] or not secrets.compare_digest(
            remote.get("lease_hash", ""), digest(token)
        ):
            fail("This worker does not own the tournament lease.", 403)
        if record["status"] == "running" and not self.manager.alive(record):
            self.expire(record)
            fail("The tournament lease has expired.", 409)
        if record["status"] != "running" and not terminal:
            fail("The tournament lease is no longer active.", 409)
        return record, worker

    def _opening(self, record: dict, schedule: TournamentSchedule, index: int):
        # The single-running-series invariant bounds this cache to one schedule.
        if record["id"] != self.opening_id:
            self.opening_id = record["id"]
            self.openings.clear()
            self.opening_source = schedule.openings(None)
        while index not in self.openings:
            game, opening = next(self.opening_source)
            self.openings[game.index] = opening
        return self.openings[index]

    def _validate_game(
        self, record: dict, schedule: TournamentSchedule, report: GameReport
    ) -> dict:
        game = schedule.game(report.game_index)
        opening = self._opening(record, schedule, game.index) if schedule.randomize else None
        state = opening.state if opening else new_game(game.ruleset)
        moves = [Move(item.source, item.target) for item in report.moves]
        prefix = len(opening.moves) if opening else 0
        agent_plies = len(moves) - prefix
        if not 1 <= agent_plies <= schedule.max_plies or (
            opening and tuple(moves[:prefix]) != opening.moves
        ):
            raise ValueError(
                "The tournament replay does not match its scheduled opening or ply cap"
            )
        decisions = {"attackers": 0, "defenders": 0}
        for move in moves[prefix:]:
            if not 0 <= move.source < len(state.board) or not 0 <= move.target < len(state.board):
                raise ValueError("Move outside the battlefield")
            decisions[state.turn] += 1
            state = apply_move(state, move)
        if state.winner is None and agent_plies != schedule.max_plies:
            raise ValueError("The tournament replay stopped before reaching a result")
        diagnostics = {}
        seats: dict[Side, int] = {"attackers": game.attacker, "defenders": game.defender}
        for side, index in seats.items():
            stats = report.diagnostics.get(side)
            if stats is not None:
                stats.validate_search(
                    decisions[side],
                    _profile_configuration(schedule.players[index]),
                    state.winner == side,
                )
            diagnostics[side] = {
                **(stats.model_dump(exclude_unset=True) if stats else {}),
                "decisions": decisions[side],
            }
        if all(
            report.diagnostics.get(side) and report.diagnostics[side].mean_decision_time is not None
            for side in seats
            if decisions[side]
        ):
            measured = sum(
                (stats.mean_decision_time or 0) * decisions[side]
                for side, stats in report.diagnostics.items()
            )
            if not math.isclose(measured, report.total_decision_time, abs_tol=1e-6):
                raise ValueError("Tournament decision time does not match its per-side summaries")
        return game.identify(
            {
                "winner": state.winner,
                "outcome": "completed" if state.winner else "truncated",
                "reason": state.reason or "experiment_ply_limit",
                "plies": len(moves),
                "agent_plies": agent_plies,
                **(
                    {
                        "opening_seed": opening.seed,
                        "opening_version": OPENING_VERSION,
                        "opening_plies": prefix,
                        "opening_unique": opening.unique,
                    }
                    if opening
                    else {}
                ),
                "moves": [move.to_dict() for move in moves],
                "state": state.to_dict(),
                "total_decision_time": report.total_decision_time,
                "average_decision_time": report.total_decision_time / agent_plies,
                "diagnostics": diagnostics,
            }
        )

    @staticmethod
    def _execution(raw: dict, config: dict, worker: dict) -> dict:
        settings = execution_settings(config)
        result: dict[str, Any] = {}
        for key, bound in {
            "concurrent_games": settings.concurrent_games,
            "inference_batch_size": settings.inference_batch_size,
            "cpu_threads": settings.cpu_threads,
            "inference_threads": settings.cpu_threads,
            "search_workers": settings.search_workers,
        }.items():
            value = raw.get(key)
            minimum = 0 if key in ("inference_threads", "search_workers") else 1
            if type(value) is not int or not minimum <= value <= bound:
                raise ValueError("Invalid effective tournament execution limits")
            result[key] = value
        concurrent = result["concurrent_games"] > 1
        if concurrent and settings.mode == "sequential":
            raise ValueError("A sequential tournament cannot report concurrent execution")
        result.update(mode="batched" if concurrent else "sequential", shared_time_limits=concurrent)
        strategy = raw.get("strategy")
        if strategy is not None:
            if strategy not in (
                "sequential",
                "cooperative",
                "parallel_games",
                "cpu_actors",
                "shared_inference_actors",
            ):
                raise ValueError("Invalid effective tournament execution strategy")
            if (strategy == "sequential") != (not concurrent) or (
                strategy in ("cpu_actors", "shared_inference_actors")
                and not result["search_workers"]
            ):
                raise ValueError("Inconsistent effective tournament execution strategy")
            result["strategy"] = strategy
        cpu_usage = (
            result["search_workers"] * result["inference_threads"]
            if strategy == "cpu_actors"
            else result["search_workers"] + result["inference_threads"]
        )
        if (
            cpu_usage > result["cpu_threads"]
            or result["inference_batch_size"] > result["concurrent_games"]
        ):
            raise ValueError("The effective execution exceeds the configured CPU limit")
        use_models = any(player["config"].get("model_id") for player in config["players"])
        result.update(
            inference_backend=None,
            inference_device=None,
            precision=None,
            inference_cache_mode="off",
        )
        if use_models:
            device = raw.get("inference_device")
            if not isinstance(device, str) or device == "auto":
                raise ValueError("Invalid effective tournament inference device")
            requested = settings.inference_device
            if (
                requested != "auto"
                and device != requested
                and not (
                    (requested == "cuda" and device == "cuda:0")
                    or (requested == "GPU" and re.fullmatch(r"GPU\.\d+", device))
                )
            ):
                raise ValueError("A tournament worker changed the requested inference device")
            if not compatible(
                {**config, "execution": {**settings.model_dump(), "inference_device": device}},
                {**worker.get("capabilities", {}), "ai_tournament_protocol": 2},
            ):
                raise ValueError("The effective tournament inference device is unsupported")
            if (
                raw.get("precision") != "float32"
                or raw.get("inference_backend") != settings.inference_backend
            ):
                raise ValueError("A tournament worker changed the inference backend or precision")
            if raw.get("inference_cache_mode") != settings.inference_cache_mode:
                raise ValueError("A tournament worker changed the requested inference cache mode")
            if strategy == "cpu_actors" and (
                settings.inference_backend != "pytorch"
                or device != "cpu"
                or result["inference_threads"] != 1
            ):
                raise ValueError(
                    "Actor-local tournament inference requires single-thread CPU PyTorch"
                )
            result.update(
                inference_backend=settings.inference_backend,
                inference_device=device,
                precision="float32",
                inference_cache_mode=settings.inference_cache_mode,
            )
            models = {
                player["config"]["model_id"]: player["model"]
                for player in config["players"]
                if player["config"].get("model_id")
            }
            revisions = raw.get("models")
            if not isinstance(revisions, list) or len(revisions) != len(models):
                raise ValueError("Invalid tournament inference model list")
            result["models"] = []
            for revision in revisions:
                if not isinstance(revision, dict):
                    raise ValueError("Invalid tournament inference model revision")
                model_id = revision.get("model_id")
                expected = models.pop(model_id, None) if isinstance(model_id, str) else None
                architecture = expected["architecture"] if expected else {}
                checkpoint = revision.get("checkpoint_sha256")
                if (
                    expected is None
                    or not isinstance(checkpoint, str)
                    or not re.fullmatch(r"[0-9a-f]{64}", checkpoint)
                    or checkpoint != expected.get("checkpoint_sha256", checkpoint)
                    or revision.get("ruleset") != expected["ruleset"]
                    or revision.get("architecture") != architecture.get("name")
                    or type(revision.get("channels")) is not int
                    or revision["channels"] != architecture.get("channels")
                    or type(revision.get("blocks")) is not int
                    or revision["blocks"] != architecture.get("blocks")
                ):
                    raise ValueError("Invalid tournament inference model revision")
                result["models"].append(
                    {
                        **{
                            key: revision[key]
                            for key in ("channels", "blocks", "ruleset", "architecture")
                        },
                        "model_id": model_id,
                        "checkpoint_sha256": checkpoint,
                    }
                )
        return result

    def attach(self, app: FastAPI) -> None:
        @app.get("/api/tournaments/executors")
        def executors(include_devices: bool = False):
            return self.workers(include_devices)

        @app.get("/api/worker/tournaments/{job_id}/models/{model_id}")
        def download(
            job_id: str,
            model_id: str,
            authorization: str | None = Header(default=None),
            x_lease_token: str = Header(default=""),
        ):
            from pathlib import Path
            from .models import ModelRegistry

            with self.lock, self.manager.lock:
                record, _ = self.lease(job_id, authorization, x_lease_token, summary=True)
                if record["remote"].get("cancel_requested"):
                    fail("The tournament is stopping.", 409)
                matching = next(
                    (
                        player
                        for player in record["config"]["players"]
                        if player["config"].get("model_id") == model_id
                    ),
                    None,
                )
                if matching is None:
                    fail("This model does not belong to the tournament.", 404)
                registry = ModelRegistry(self.manager.root / "models")
                try:
                    entry = registry.get(model_id)
                    path = Path(entry["path"]).resolve(strict=True)
                    if not path.is_relative_to(registry.root.resolve()):
                        raise ValueError("Invalid checkpoint path")
                except (ValueError, OSError):
                    fail("The tournament checkpoint is unavailable.", 404)
                expected = matching.get("model", {}).get("checkpoint_sha256")
            # Hashing the file must leave the renew endpoint free to extend the
            # lease. Recheck authority before handing the file to the response.
            try:
                with path.open("rb") as file:
                    checksum = hashlib.file_digest(file, "sha256").hexdigest()
            except OSError:
                fail("The tournament checkpoint is unavailable.", 404)
            if expected is not None and checksum != expected:
                fail("The scheduled tournament model revision is unavailable.", 409)
            with self.lock, self.manager.lock:
                record, _ = self.lease(job_id, authorization, x_lease_token, summary=True)
                if record["remote"].get("cancel_requested"):
                    fail("The tournament is stopping.", 409)
            return FileResponse(
                path,
                media_type="application/octet-stream",
                headers={"X-Checkpoint-SHA256": checksum},
            )

        @app.post("/api/worker/tournaments/{job_id}/renew")
        def renew(
            job_id: str,
            request: TournamentLeaseRequest,
            authorization: str | None = Header(default=None),
        ):
            with self.lock, self.manager.lock:
                record, _ = self.lease(
                    job_id, authorization, request.lease_token, terminal=True, summary=True
                )
                terminal = record["status"] != "running"
                if not terminal:
                    self.store.renew_tournament_lease(
                        job_id, timestamp() + self.training.lease_seconds
                    )
                return {
                    "terminal": terminal,
                    "cancel_requested": record["remote"].get("cancel_requested", False),
                }

        @app.post("/api/worker/tournaments/{job_id}/report")
        def publish(
            job_id: str, report: TournamentReport, authorization: str | None = Header(default=None)
        ):
            try:
                fingerprint = hashlib.sha256(
                    json.dumps(
                        report.model_dump(exclude={"lease_token"}, exclude_unset=True),
                        sort_keys=True,
                        separators=(",", ":"),
                        allow_nan=False,
                    ).encode()
                ).hexdigest()
            except (TypeError, ValueError):
                fail("The tournament report contains invalid data.")
            with self.lock, self.manager.lock:
                record, worker = self.lease(job_id, authorization, report.lease_token, summary=True)
                remote = record["remote"]
                previous = remote.get("sequence", -1)
                if report.sequence < previous:
                    fail("A newer tournament report has already been saved.", 409)
                cancelled = remote.get("cancel_requested", False)
                expires = timestamp() + self.training.lease_seconds
                if report.sequence == previous:
                    if remote.get("report_sha256") != fingerprint:
                        fail("This tournament sequence already has a different report.", 409)
                    self.store.renew_tournament_lease(job_id, expires)
                    return {"cancel_requested": cancelled}

                config = record["config"]
                progress = record["progress"]
                execution = progress.get("execution")
                total = progress["total_games"]
                count = progress["completed_games"]
                unfinished = progress.get("unfinished_games", 0)
                cached = self.results_cache
                results = cached[2] if cached and cached[:2] == (job_id, previous) else None
                added: dict[int, dict] = {}
                try:
                    if report.execution is not None:
                        reported = self._execution(report.execution, config, worker)
                        if execution is not None and reported != execution:
                            raise ValueError("The effective tournament execution changed")
                        execution = reported
                    if execution is not None:
                        models = report.inference_by_model
                        if models and (
                            len(models) != len(execution.get("models", []))
                            or sum(item.inference_batches for item in models)
                            != report.inference_batches
                            or sum(item.neural_evaluations for item in models)
                            != report.neural_evaluations
                            or max(item.inference_batch_size_max for item in models)
                            != report.inference_batch_size_max
                        ):
                            raise ValueError(
                                "Per-model inference counters do not match the tournament totals"
                            )
                        if (
                            report.search_processes > execution["search_workers"]
                            or report.inference_batch_size_max > execution["inference_batch_size"]
                            or report.inference_batch_size_average
                            > execution["inference_batch_size"]
                        ):
                            raise ValueError(
                                "Tournament diagnostics exceed effective resource limits"
                            )
                    if report.games:
                        if execution is None:
                            raise ValueError(
                                "Effective execution is required with tournament results"
                            )
                        if results is None:
                            schedule = TournamentSchedule(
                                {
                                    **config,
                                    "players": [player["config"] for player in config["players"]],
                                }
                            )
                            results = TournamentResults(schedule)
                            if count:
                                saved = self.store.get_tournament(job_id)
                                assert saved is not None
                                for game in saved["result"]["games"]:
                                    results.add(schedule.game(game["game_index"]), game)
                        for game_report in report.games:
                            result = self._validate_game(record, results.schedule, game_report)
                            index = game_report.game_index
                            saved_result = added.get(index) or results.games.get(index)
                            if saved_result is None:
                                added[index] = result
                            elif saved_result != result:
                                raise ValueError(
                                    "A different result was already saved for this game"
                                )
                except (ValueError, IndexError, TypeError) as exc:
                    fail(str(exc))

                retained = None
                if added:
                    assert results is not None
                    # The cache represents only committed data. Invalidate it
                    # before mutation so a failed transaction forces a reload.
                    self.results_cache = None
                    for index, result in added.items():
                        results.add(results.schedule.game(index), result)
                    count = len(results.games)
                    unfinished = results.truncated
                    retained = results.snapshot()
                performance = report.model_dump(
                    exclude={"lease_token", "sequence", "games", "execution"}
                )
                active = min(
                    total - count,
                    report.active_games,
                    execution["concurrent_games"] if execution else 0,
                )
                elapsed = report.elapsed_seconds
                failed = min(report.failed_games, total - count - active)
                performance.update(
                    active_games=active,
                    failed_games=failed,
                    pending_games=total - count - active - failed,
                    games_per_hour=count * 3600 / max(elapsed, 1e-9) if elapsed else 0.0,
                    neural_evaluations_per_second=report.neural_evaluations / max(elapsed, 1e-9)
                    if elapsed
                    else 0.0,
                    eta_seconds=elapsed * (total - count) / count if count and active else None,
                )
                metadata = {"performance": performance}
                if execution is not None:
                    metadata["execution"] = execution
                changes = {
                    "remote": {
                        **remote,
                        "expires": timestamp() + self.training.lease_seconds,
                        "sequence": report.sequence,
                        "report_sha256": fingerprint,
                    },
                    "progress": {
                        **performance,
                        "completed_games": count,
                        "total_games": total,
                        **(
                            {"execution": execution, "unfinished_games": unfinished}
                            if execution is not None
                            else {}
                        ),
                    },
                }
                if retained is None:
                    self.store.update_tournament(
                        job_id, changes, running=True, result_fields=metadata
                    )
                else:
                    self.store.update_tournament(
                        job_id, {**changes, "result": {**retained, **metadata}}, running=True
                    )
                if results is not None:
                    self.results_cache = (job_id, report.sequence, results)
                return {"cancel_requested": cancelled}

        @app.post("/api/worker/tournaments/{job_id}/finish")
        def finish(
            job_id: str, request: FinishRequest, authorization: str | None = Header(default=None)
        ):
            with self.lock, self.manager.lock:
                record, _ = self.lease(
                    job_id, authorization, request.lease_token, terminal=True, summary=True
                )
                remote = record["remote"]
                if record["status"] != "running":
                    if remote.get("finish_requested_status") == request.status:
                        return {"status": record["status"]}
                    fail("The tournament lease is no longer active.", 409)
                status = "cancelled" if remote.get("cancel_requested") else request.status
                if status not in {"completed", "cancelled", "failed"}:
                    fail("Invalid tournament finish status.")
                progress = record["progress"]
                if status == "completed" and progress["completed_games"] != progress["total_games"]:
                    fail("Save every scheduled result before completing the tournament.", 409)
                self.store.update_tournament(
                    job_id,
                    {
                        "status": status,
                        "ended_at": ended_at(),
                        "error": "The remote tournament process failed. See its worker log."
                        if status == "failed"
                        else None,
                        "remote": {**remote, "finish_requested_status": request.status},
                        "progress": {
                            **progress,
                            "active_games": 0,
                            "eta_seconds": None,
                            "pending_games": progress["total_games"]
                            - progress["completed_games"]
                            - progress.get("failed_games", 0),
                        },
                    },
                    running=True,
                )
                self.results_cache = None
                return {"status": status}
