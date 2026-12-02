"""Durable, process-isolated tournament execution and worker lifecycle.

Only completed games enter a report. A stopped search discards its unfinished
current game rather than manufacturing a rule draw or a budget truncation.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from .storage import Store
from .identities import agent_identity
from .tournament_statistics import historical_statistics, standing, terminal_game_counts


STOPPED_WORKER_ERROR = "The tournament worker stopped. Completed games have been kept."


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat()


class TournamentManager:
    """Own workers for the supported single API-process deployment."""

    def __init__(self, store: Store, root: Path):
        self.store = store
        self.root = root
        self.directory = root / "tournaments"
        self.directory.mkdir(exist_ok=True)
        self.processes: dict[str, subprocess.Popen] = {}
        self.lock = threading.RLock()

    def alive(self, tournament: dict) -> bool:
        if "remote" in tournament:
            lease = tournament["remote"]
            return tournament["status"] == "running" and (
                lease.get("worker_id") is None or lease["expires"] > time.time()
            )
        process = self.processes.get(tournament["id"])
        if process is not None:
            return process.poll() is None
        pid = tournament.get("pid")
        if not pid:
            return False
        try:
            arguments = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
            return (
                b"hnefatafl.tournaments" in arguments
                and str(self.store.path).encode() in arguments
                and tournament["id"].encode() in arguments
            )
        except OSError:
            return False

    def reap(self, identifier: str) -> None:
        """Drop a finished worker handle without blocking.

        ``poll`` collects the child's exit status, so calling it here prevents a
        completed worker from being retained as a zombie when nobody opens its
        detail view. A worker that is still running keeps its handle.
        """
        process = self.processes.get(identifier)
        if process is not None and process.poll() is not None:
            self.processes.pop(identifier, None)

    def read(self, identifier: str) -> dict | None:
        with self.lock:
            tournament = self.store.get_tournament(identifier)
            if tournament is None:
                return None
            if tournament["status"] == "running" and not self.alive(tournament):
                # The conditional transition keeps a terminal state that the
                # worker published concurrently.
                self.store.settle_tournament(
                    identifier,
                    status="failed",
                    ended_at=timestamp(),
                    error=STOPPED_WORKER_ERROR,
                    honor_cancel=True,
                )
                tournament = self.store.get_tournament(identifier)
                if tournament is None:
                    return None
            process = self.processes.get(identifier)
            if process is not None and tournament["status"] != "running":
                # A worker publishes its final state immediately before Python
                # teardown. Reap it before presenting a deletable terminal row.
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            self.reap(identifier)
            return tournament

    def public(
        self,
        tournament: dict,
        *,
        summary: bool = False,
        runes: dict[str, str] | None = None,
    ) -> dict:
        """Present one saved tournament.

        ``runes`` lets a collection response reuse one batched lookup. On its own
        the record still resolves all of its participants in a single batch
        instead of one transaction per participant.
        """
        players = tournament["config"]["players"]
        if runes is None:
            runes = self.store.runes(agent_identity(player) for player in players)
        result = {
            key: value
            for key, value in tournament.items()
            if key not in {"pid", "remote"} and not (summary and key == "result")
        }
        progress = tournament.get("progress")
        if isinstance(progress, dict):
            if tournament["status"] != "running":
                retained = result.get("result") or {}
                metrics = retained.get("performance") or {}
                terminal = terminal_game_counts(progress, metrics, retained.get("truncated"))
                if terminal:
                    progress = {**progress, **terminal}
                    if retained:
                        result["result"] = {**retained, "performance": {**metrics, **terminal}}
            counters = {"completed_games", "total_games"}
            result["progress"] = {key: value for key, value in progress.items() if key in counters}
            performance = {key: value for key, value in progress.items() if key not in counters}
            if performance:
                result["performance"] = performance
        if summary:
            result["summary"] = True
        if remote := tournament.get("remote"):
            result["executor"] = {
                "worker_id": remote["target_worker_id"],
                "worker_name": remote["worker_name"],
                "queued": remote.get("worker_id") is None and tournament["status"] == "running",
                "stopping": remote.get("cancel_requested", False)
                and tournament["status"] == "running",
            }
        # The mode is additive inside the saved configuration; older records
        # without one keep their original balanced round-robin behaviour.
        result["mode"] = tournament.get("config", {}).get("mode", "round_robin")
        # Present the canonical recorded model/profile name and underlying agent rune.
        # Copies backfill legacy aliases and seat runes without rewriting saved JSON.
        presented = []
        for player in players:
            identity = agent_identity(player)
            rune = runes.get(identity) or self.store.rune(identity)
            presented.append(
                {
                    **player,
                    "name": player.get("model_name")
                    or player.get("profile_name")
                    or player["name"],
                    "rune": rune,
                    "agent_rune": rune,
                }
            )
        result["config"] = {**tournament["config"], "players": presented}
        if not summary and result.get("result") is not None:
            result["result"] = historical_statistics(result["result"], len(players))
        return result

    def public_collection(self, records: list[dict], *, summary: bool = False) -> list[dict]:
        """Present a saved collection, resolving every participant rune in one batch.

        Participant identities repeat across tournaments, so one lookup keeps a
        large collection from opening a transaction per participant and returns
        identical runes for a repeated model or profile identity.
        """
        runes = self.store.runes(
            agent_identity(player)
            for record in records
            for player in record.get("config", {}).get("players", [])
        )
        return [self.public(record, summary=summary, runes=runes) for record in records]

    def list(self, *, summary: bool = False) -> list[dict]:
        with self.lock:
            listed = []
            for record in self.store.tournaments(summary=summary):
                identifier = record["id"]
                if record["status"] != "running":
                    # A worker publishes its terminal state immediately before it
                    # exits, so its finished handle is collected here even when
                    # nobody opens the detail view.
                    self.reap(identifier)
                    listed.append(record)
                    continue
                if self.alive(record):
                    listed.append(record)
                    continue
                # Liveness uses only the loaded id and pid, so a running
                # tournament is never decoded merely to poll its status.
                updated = self.store.settle_tournament(
                    identifier,
                    status="failed",
                    ended_at=timestamp(),
                    error=STOPPED_WORKER_ERROR,
                    honor_cancel=True,
                )
                self.reap(identifier)
                if updated is None:
                    continue  # deleted concurrently
                listed.append(
                    updated if summary else (self.store.get_tournament(identifier) or updated)
                )
            return listed

    def export(self, identifier: str) -> dict | None:
        """Portable configuration plus saved results; never server-managed paths/IDs.

        The top level matches the importable configuration schema so an export
        can be re-imported as a fresh tournament. The nested ``results`` object
        is informational and is ignored by the configuration importer.
        """
        with self.lock:
            tournament = self.read(identifier)
            if tournament is None:
                return None
            public = self.public(tournament)
            config = public["config"]
            return {
                "format": "hnefatafl-tournament-configuration",
                "format_version": 1,
                "name": public["name"],
                "mode": config.get("mode", "round_robin"),
                "rulesets": config["rulesets"],
                "players": [
                    {
                        key: value
                        for key, value in {
                            "profile_id": player.get("profile_id"),
                            "config": player["config"],
                        }.items()
                        if value is not None
                    }
                    for player in config["players"]
                ],
                "games": config["games"],
                "max_plies": config["max_plies"],
                "seed": config["seed"],
                "randomize_start_positions": config.get("randomize_start_positions", False),
                **({"execution": config["execution"]} if "execution" in config else {}),
                "results": {
                    "status": public["status"],
                    "created_at": public["created_at"],
                    "ended_at": public.get("ended_at"),
                    "progress": public["progress"],
                    **({"performance": public["performance"]} if "performance" in public else {}),
                    "result": public.get("result"),
                    "error": public.get("error"),
                },
            }

    def launch(self, name: str, config: dict, *, worker: dict | None = None) -> dict:
        """Caller holds the catalog lock, keeping model references valid."""
        with self.lock:
            if any(
                item["status"] == "running" and self.alive(item) for item in self.list(summary=True)
            ):
                raise ValueError(
                    "A tournament is already running. Stop it before starting another."
                )
            identifier = uuid4().hex
            directory = self.directory / identifier
            directory.mkdir()
            config = {
                **config,
                "players": [
                    {
                        **player,
                        "rune": self.store.rune(agent_identity(player)),
                        "agent_rune": self.store.rune(agent_identity(player)),
                    }
                    for player in config["players"]
                ],
            }
            player_count = len(config["players"])
            mode = config.get("mode", "round_robin")
            if mode == "fixed_roles":
                # Seat 0 always attacks, seat 1 always defends: the plain game
                # count is the scheduled total for every selected battlefield.
                total_games = len(config["rulesets"]) * config["games"]
            else:
                pair_count = player_count * (player_count - 1) // 2
                total_games = len(config["rulesets"]) * config["games"] * pair_count
            tournament = {
                "id": identifier,
                "name": name,
                "status": "running",
                "created_at": timestamp(),
                "ended_at": None,
                "config": config,
                "progress": {
                    "completed_games": 0,
                    "total_games": total_games,
                },
                "result": {
                    "players": [player["config"] for player in config["players"]],
                    "scores": [0.0] * player_count,
                    "standings": [standing(index) for index in range(player_count)],
                    "by_ruleset": {
                        ruleset: {
                            "wins": [0] * player_count,
                            "draws": 0,
                            "truncated": 0,
                            "games": 0,
                            "standings": [standing(index) for index in range(player_count)],
                        }
                        for ruleset in config["rulesets"]
                    },
                    "games": [],
                    "truncated": 0,
                    "average_game_length": 0.0,
                    "average_decision_time": 0.0,
                    "seed": config["seed"],
                },
                "error": None,
            }
            if worker is not None:
                tournament["remote"] = {
                    "target_worker_id": worker["id"],
                    "worker_name": worker["name"],
                }
            self.store.save_tournament(tournament)
            if worker is not None:
                return self.public(tournament)
            try:
                with (directory / "worker.log").open("wb") as output:
                    process = subprocess.Popen(
                        [
                            sys.executable,
                            "-m",
                            "hnefatafl.tournaments",
                            "--database",
                            str(self.store.path),
                            "--id",
                            identifier,
                        ],
                        stdout=output,
                        stderr=subprocess.STDOUT,
                        cwd=Path(__file__).resolve().parents[1],
                        start_new_session=True,
                    )
                self.processes[identifier] = process
                self.store.update_tournament(identifier, {"pid": process.pid})
            except OSError:
                self.store.settle_tournament(
                    identifier,
                    status="failed",
                    ended_at=timestamp(),
                    error="The tournament worker could not start.",
                )
            record = self.read(identifier)
            assert record is not None
            return self.public(record)

    def cancel(self, identifier: str) -> dict | None:
        with self.lock:
            tournament = self.read(identifier)
            if tournament is None or not self.alive(tournament):
                return tournament
            if remote := tournament.get("remote"):
                if remote.get("worker_id"):
                    self.store.update_tournament(
                        identifier, {"remote": {**remote, "cancel_requested": True}}, running=True
                    )
                else:
                    self.store.settle_tournament(
                        identifier, status="cancelled", ended_at=timestamp()
                    )
                return self.store.get_tournament(identifier)
            process = self.processes.get(identifier)
            pid = process.pid if process is not None else tournament["pid"]
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + 2
            while self.alive(tournament) and time.monotonic() < deadline:
                time.sleep(0.02)
            if self.alive(tournament):
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                deadline = time.monotonic() + 5
                while self.alive(tournament) and time.monotonic() < deadline:
                    time.sleep(0.02)
                if self.alive(tournament):
                    raise ValueError(
                        "The tournament worker has not stopped yet. Try stopping it again."
                    )
            if process is not None:
                process.wait(timeout=5)
                self.processes.pop(identifier, None)
            # Merge after the worker has stopped; never overwrite its last
            # successfully persisted result with an older API snapshot.
            self.store.settle_tournament(identifier, status="cancelled", ended_at=timestamp())
            return self.store.get_tournament(identifier)

    def delete(self, identifier: str) -> bool:
        with self.lock:
            tournament = self.read(identifier)
            if tournament is None:
                return False
            if self.alive(tournament):
                raise ValueError("Stop this tournament before deleting it.")
            # IDs used for filesystem access are generated server-side and
            # must match the saved identity; URL input never supplies a path.
            if len(identifier) != 32 or any(c not in "0123456789abcdef" for c in identifier):
                return self.store.delete_tournament(identifier)
            directory = self.directory / identifier
            if directory.is_symlink():
                directory.unlink()
            elif directory.exists():
                shutil.rmtree(directory)
            return self.store.delete_tournament(identifier)

    def shutdown(self) -> None:
        with self.lock:
            for tournament in self.list():
                if "remote" not in tournament and self.alive(tournament):
                    self.cancel(tournament["id"])


def tournament_progress(result: dict, total: int) -> dict:
    return {
        **result.get("performance", {}),
        "completed_games": len(result["games"]),
        "total_games": total,
        **(
            {"execution": result["execution"], "unfinished_games": result.get("truncated", 0)}
            if "execution" in result
            else {}
        ),
    }


def run_worker(database: Path, identifier: str) -> int:
    from .ai import tournament as run_tournament

    store = Store(database)
    record = store.get_tournament(identifier)
    if record is None or record["status"] != "running":
        return 1
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    config = dict(record["config"])
    snapshots = config["players"]
    configs = [dict(player["config"]) for player in snapshots]

    def report(result: dict) -> None:
        # Filesystem paths are worker implementation details, including when
        # evaluating a registered model. Persist only the public configurations.
        result = {**result, "players": [player["config"] for player in snapshots]}
        store.update_tournament(
            identifier,
            {
                "result": result,
                "progress": tournament_progress(result, record["progress"]["total_games"]),
            },
            running=True,
        )

    try:
        paths: dict[str, str] = {}
        revisions: dict[str, str] = {}
        for snapshot, player in zip(snapshots, configs):
            model_id = player.get("model_id")
            if not model_id:
                continue
            if model_id not in paths:
                from .models import ModelRegistry

                paths[model_id] = ModelRegistry(database.parent / "models").get(model_id)["path"]
            player["model_path"] = paths[model_id]
            if revision := snapshot.get("model", {}).get("checkpoint_sha256"):
                revisions[model_id] = revision
        config["players"] = configs
        config["_checkpoint_revisions"] = revisions
        result = run_tournament(config, report=report, should_stop=stop.is_set, report_interval=1.0)
        if not stop.is_set() and len(result["games"]) != record["progress"]["total_games"]:
            raise RuntimeError("Tournament ended before every scheduled game was saved")
        store.settle_tournament(
            identifier,
            status="cancelled" if stop.is_set() else "completed",
            ended_at=timestamp(),
        )
        return 0
    except Exception:
        traceback.print_exc()
        store.settle_tournament(
            identifier,
            status="failed",
            ended_at=timestamp(),
            error="The tournament worker failed. Completed games have been kept. See its worker log.",
        )
        return 1


def run_remote_worker(configuration: Path) -> int:
    """Write private result deltas for the lease-owning remote supervisor."""
    from .ai import tournament as run_tournament
    from .remote_worker import _write_private

    config = json.loads(configuration.read_text())
    directory = configuration.parent
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    published: set[int] = set()
    status = "failed"
    with (directory / "games.jsonl").open("wb") as stream:

        def report(result: dict) -> None:
            for game in result["games"]:
                index = game["game_index"]
                if index not in published:
                    line = json.dumps(
                        {
                            key: game[key]
                            for key in ("game_index", "moves", "total_decision_time", "diagnostics")
                        },
                        allow_nan=False,
                    )
                    stream.write(line.encode("utf-8") + b"\n")
                    published.add(index)
            stream.flush()
            progress = result["performance"]
            _write_private(
                directory / "progress.json",
                {**progress, "execution": result.get("execution"), "spool_offset": stream.tell()},
            )

        try:
            run_tournament(config, report, stop.is_set, report_interval=1.0)
            status = "cancelled" if stop.is_set() else "completed"
        except Exception:
            traceback.print_exc()
    _write_private(directory / "result.json", {"status": status})
    return int(status == "failed")


def main() -> int:
    parser = argparse.ArgumentParser(description="Internal persisted tournament worker")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--database", type=Path)
    source.add_argument("--config", type=Path)
    parser.add_argument("--id")
    args = parser.parse_args()
    if args.config is not None and args.id is None:
        return run_remote_worker(args.config)
    if args.database is not None and args.id:
        return run_worker(args.database, args.id)
    parser.error("Use --database with --id, or --config on its own.")


if __name__ == "__main__":
    raise SystemExit(main())
