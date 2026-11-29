"""Lease-scoped AI Testing transport on the enrolled worker protocol."""

from __future__ import annotations

import hashlib
import hmac
import math
import re
import secrets
from typing import Any, Literal

from fastapi import FastAPI, Header
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from .engine import Move, apply_move, new_game
from .openings import OPENING_VERSION
from .remote_training import FinishRequest, RemoteTraining, digest, fail, timestamp
from .tournament_execution import execution_settings
from .tournament_schedule import TournamentResults, TournamentSchedule
from .tournaments import TournamentManager, tournament_progress, timestamp as ended_at

REPORT_GAMES = 8
REPORT_BYTES = 512_000
_LOST = "The tournament worker stopped. Completed games have been kept."


class ReplayMove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: StrictInt = Field(ge=0, le=120)
    target: StrictInt = Field(ge=0, le=120)


class GameReport(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    game_index: StrictInt = Field(ge=0, lt=1800)
    moves: list[ReplayMove] = Field(max_length=1006)
    total_decision_time: float = Field(ge=0)
    diagnostics: dict[Literal["attackers", "defenders"], dict[str, float | None]] = Field(
        default_factory=dict, max_length=2
    )


class TournamentReport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_token: str = Field(max_length=128)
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
    execution: dict[str, Any] | None = None


def compatible(config: dict, capabilities: dict) -> bool:
    if capabilities.get("ai_tournaments") is not True:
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

    def workers(self) -> list[dict]:
        return [
            {key: worker[key] for key in ("id", "name")}
            for worker in self.store.workers()
            if not worker.get("revoked_at")
            and self.training.compatibility(worker)["eligible"]
            and worker.get("capabilities", {}).get("ai_tournaments") is True
        ]

    def select(self, worker_id: str, config: dict) -> dict:
        worker = self.store.get_worker(worker_id)
        if (
            worker is None
            or worker.get("revoked_at")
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
        cancelled = record["remote"].get("cancel_requested", False)
        self.store.update_tournament(
            record["id"],
            {
                "status": "cancelled" if cancelled else "failed",
                "ended_at": ended_at(),
                "error": None if cancelled else _LOST,
                "progress": {**record["progress"], "active_games": 0, "eta_seconds": None},
            },
            running=True,
        )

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

    def lease(self, identifier: str, authorization: str | None, token: str, *, terminal=False):
        worker = self.training.authenticate(authorization)
        record = self.store.get_tournament(identifier)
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
        for move in moves[prefix:]:
            if not 0 <= move.source < len(state.board) or not 0 <= move.target < len(state.board):
                raise ValueError("Move outside the battlefield")
            state = apply_move(state, move)
        if state.winner is None and agent_plies != schedule.max_plies:
            raise ValueError("The tournament replay stopped before reaching a result")
        # These values feed arithmetic and are never taken as a worker's standings.
        for stats in report.diagnostics.values():
            if len(stats) > 30 or any(
                len(key) > 64
                or value is not None
                and (not math.isfinite(value) or not 0 <= value <= 1e12)
                for key, value in stats.items()
            ):
                raise ValueError("Invalid tournament search diagnostics")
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
                "diagnostics": report.diagnostics,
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
        if (
            result["search_workers"] + result["inference_threads"] > result["cpu_threads"]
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
                worker.get("capabilities", {}),
            ):
                raise ValueError("The effective tournament inference device is unsupported")
            if (
                raw.get("precision") != "float32"
                or raw.get("inference_backend") != settings.inference_backend
            ):
                raise ValueError("A tournament worker changed the inference backend or precision")
            if raw.get("inference_cache_mode") != settings.inference_cache_mode:
                raise ValueError("A tournament worker changed the requested inference cache mode")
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
                checkpoint = revision.get("checkpoint_sha256")
                if (
                    expected is None
                    or not isinstance(checkpoint, str)
                    or not re.fullmatch(r"[0-9a-f]{64}", checkpoint)
                    or checkpoint != expected.get("checkpoint_sha256", checkpoint)
                    or revision.get("ruleset") != expected["ruleset"]
                    or revision.get("architecture") != expected["architecture"]
                    or type(revision.get("channels")) is not int
                    or not 4 <= revision["channels"] <= 128
                    or type(revision.get("blocks")) is not int
                    or not 0 <= revision["blocks"] <= 8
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
        def executors():
            return self.workers()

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
                record, _ = self.lease(job_id, authorization, x_lease_token)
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
                    with path.open("rb") as file:
                        checksum = hashlib.file_digest(file, "sha256").hexdigest()
                    expected = matching.get("model", {}).get("checkpoint_sha256")
                    if expected is not None and checksum != expected:
                        fail("The scheduled tournament model revision is unavailable.", 409)
                except (ValueError, OSError):
                    fail("The tournament checkpoint is unavailable.", 404)
                return FileResponse(
                    path,
                    media_type="application/octet-stream",
                    headers={"X-Checkpoint-SHA256": checksum},
                )

        @app.post("/api/worker/tournaments/{job_id}/report")
        def publish(
            job_id: str, report: TournamentReport, authorization: str | None = Header(default=None)
        ):
            with self.lock, self.manager.lock:
                record, worker = self.lease(job_id, authorization, report.lease_token)
                remote = record["remote"]
                previous = remote.get("sequence", -1)
                if report.sequence < previous:
                    fail("A newer tournament report has already been saved.", 409)
                if report.sequence > previous:
                    config = record["config"]
                    schedule = TournamentSchedule(
                        {**config, "players": [player["config"] for player in config["players"]]}
                    )
                    retained = record["result"]
                    execution = retained.get("execution")
                    try:
                        if report.execution is not None:
                            reported = self._execution(report.execution, config, worker)
                            if execution is not None and reported != execution:
                                raise ValueError("The effective tournament execution changed")
                            execution = reported
                        if report.games:
                            if execution is None:
                                raise ValueError(
                                    "Effective execution is required with tournament results"
                                )
                            results = TournamentResults(schedule)
                            for game in retained["games"]:
                                results.add(schedule.game(game["game_index"]), game)
                            for game_report in report.games:
                                result = self._validate_game(record, schedule, game_report)
                                saved = results.games.get(game_report.game_index)
                                if saved is None:
                                    results.add(schedule.game(game_report.game_index), result)
                                elif saved != result:
                                    raise ValueError(
                                        "A different result was already saved for this game"
                                    )
                            retained = results.snapshot()
                    except (ValueError, IndexError, TypeError) as exc:
                        fail(str(exc))
                    if execution is not None:
                        retained["execution"] = execution
                    performance = report.model_dump(
                        exclude={"lease_token", "sequence", "games", "execution"}
                    )
                    count = len(retained["games"])
                    active = min(
                        schedule.total - count,
                        report.active_games,
                        execution["concurrent_games"] if execution else 0,
                    )
                    elapsed = performance["elapsed_seconds"]
                    failed = min(report.failed_games, schedule.total - count - active)
                    performance.update(
                        active_games=active,
                        failed_games=failed,
                        pending_games=schedule.total - count - active - failed,
                        games_per_hour=count * 3600 / max(elapsed, 1e-9) if elapsed else 0.0,
                        neural_evaluations_per_second=report.neural_evaluations / max(elapsed, 1e-9)
                        if elapsed
                        else 0.0,
                        eta_seconds=elapsed * (schedule.total - count) / count
                        if count and active
                        else None,
                    )
                    retained["performance"] = performance
                    changes = {
                        "result": retained,
                        "progress": tournament_progress(retained, schedule.total),
                    }
                    remote["sequence"] = report.sequence
                else:
                    changes = {}
                remote["expires"] = timestamp() + self.training.lease_seconds
                self.store.update_tournament(job_id, {**changes, "remote": remote}, running=True)
                return {"cancel_requested": remote.get("cancel_requested", False)}

        @app.post("/api/worker/tournaments/{job_id}/finish")
        def finish(
            job_id: str, request: FinishRequest, authorization: str | None = Header(default=None)
        ):
            with self.lock, self.manager.lock:
                record, _ = self.lease(job_id, authorization, request.lease_token, terminal=True)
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
                return {"status": status}
