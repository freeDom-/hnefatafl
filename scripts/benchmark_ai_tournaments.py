"""Measure the AI Testing runner with reproducible, disposable checkpoints."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import hashlib
import json
import os
import platform
import resource
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch


def persisted_tournament(
    config: dict, directory: Path, executor: str, profile: bool
) -> tuple[dict, dict]:
    """Exercise the actual API, executor subprocess and SQLite using fixture data."""
    from fastapi.testclient import TestClient

    from hnefatafl.remote_worker import Lease, TournamentRunner, WorkerAPIError
    from hnefatafl.server import create_app

    timings: dict[str, dict[str, float]] = {}

    def time_method(stack, owner, method):
        original = getattr(owner, method)
        values = timings[method] = {"calls": 0, "seconds": 0.0}

        def timed(*args, **kwargs):
            before = time.perf_counter()
            try:
                return original(*args, **kwargs)
            finally:
                values["calls"] += 1
                values["seconds"] += time.perf_counter() - before

        stack.enter_context(patch.object(owner, method, timed))

    def checked(response):
        if response.is_error:
            raise WorkerAPIError(response.text, response.status_code)
        return response.json()

    started = time.perf_counter()
    app = create_app(directory / "server", account_background=False, online_background=False)
    password = "benchmark-fixture-password-123"
    app.state.auth.create_account(
        "Benchmark", "bench@example.test", password, "ADMIN", bootstrap=True
    )
    with ExitStack() as stack:
        client = stack.enter_context(TestClient(app))
        if profile:
            from hnefatafl.remote_tournaments import RemoteTournaments
            from hnefatafl.storage import Store
            from hnefatafl.tournament_schedule import TournamentResults

            time_method(stack, RemoteTournaments, "_validate_game")
            time_method(stack, TournamentResults, "add")
            time_method(stack, TournamentResults, "snapshot")
            time_method(stack, Store, "update_tournament")
        client.headers["Origin"] = "http://testserver"
        login = checked(
            client.post("/api/auth/login", json={"identity": "Benchmark", "password": password})
        )
        client.headers["X-CSRF-Token"] = login["csrf_token"]
        players, checkpoint_ids = [], {}
        for provided in config["players"]:
            player = dict(provided)
            if path := player.pop("model_path", None):
                if path not in checkpoint_ids:
                    with open(path, "rb") as file:
                        checkpoint = checked(
                            client.post("/api/models/import", files={"file": ("model.pt", file)})
                        )
                    checkpoint_ids[path] = checkpoint["id"]
                player["model_id"] = checkpoint_ids[path]
            players.append({"config": player})
        publication: list[float] = []
        reads: list[float] = []
        worker_id = None
        worker_headers: dict[str, str] = {}
        if executor == "remote":
            worker = checked(
                client.post("/api/training/workers", json={"name": "Benchmark worker"})
            )
            worker_id = worker["worker"]["id"]
            worker_headers = {"Authorization": "Bearer " + worker["token"]}
            from hnefatafl.models import device_info

            checked(
                client.post(
                    "/api/worker/heartbeat",
                    headers=worker_headers,
                    json={
                        "capabilities": {
                            **device_info(),
                            "package_version": app.version,
                            "ai_tournaments": True,
                            "ai_tournament_protocol": 2,
                        },
                    },
                )
            )

        class Transport:
            timeout = 20

            @property
            def token(self):
                return worker_headers["Authorization"].removeprefix("Bearer ")

            def request(self, route, payload):
                before = time.perf_counter()
                reply = checked(client.post(route, headers=worker_headers, json=payload))
                if route.endswith("/report"):
                    publication.append(time.perf_counter() - before)
                return reply

            def download_checkpoint(
                self, route, lease_token, path, *, require_digest, should_stop=None
            ):
                response = client.get(
                    route, headers={**worker_headers, "X-Lease-Token": lease_token}
                )
                response.raise_for_status()
                assert (
                    require_digest
                    and hashlib.sha256(response.content).hexdigest()
                    == response.headers["X-Checkpoint-SHA256"]
                )
                path.write_bytes(response.content)

            def redact(self, message, lease_token):
                return message.replace(self.token, "[redacted]").replace(lease_token, "[redacted]")

        prepared = time.perf_counter()
        created = checked(
            client.post(
                "/api/tournaments",
                json={
                    **config,
                    "players": players,
                    "name": "Tournament throughput fixture",
                    "worker_id": worker_id,
                },
            )
        )
        stop = threading.Event()
        with ThreadPoolExecutor(1) as pool:
            future = None
            if worker_id:
                lease = checked(
                    client.post(
                        "/api/worker/claim",
                        headers=worker_headers,
                        json={"request_id": "benchmark-claim"},
                    )
                )["job"]
                worker_dir = directory / "worker"
                worker_dir.mkdir()
                future = pool.submit(
                    TournamentRunner(Transport(), Lease(lease, 0.25, 120), worker_dir, stop).run
                )
            try:
                while True:
                    before = time.perf_counter()
                    records = checked(client.get("/api/tournaments"))
                    if len(reads) < 30000:
                        reads.append(time.perf_counter() - before)
                    saved = next(item for item in records if item["id"] == created["id"])
                    if saved["status"] != "running":
                        break
                    if future and future.done():
                        raise RuntimeError(f"Worker stopped before finishing: {future.result()}")
                    if time.perf_counter() - prepared >= 3600:
                        raise TimeoutError(
                            "The persisted tournament exceeded the benchmark deadline"
                        )
                    stop.wait(0.05)
                detail = checked(client.get(f"/api/tournaments/{created['id']}"))
                if detail["status"] != "completed":
                    log_dir = (
                        worker_dir
                        if worker_id
                        else directory / "server" / "tournaments" / created["id"]
                    )
                    raise RuntimeError(
                        (detail["status"], (log_dir / "worker.log").read_text()[-4000:])
                    )
                finished = time.perf_counter()
            finally:
                stop.set()
        result = detail["result"]
        result["performance"] = detail.get("performance")
        idle_reads = []
        if profile:
            for _ in range(30):
                before = time.perf_counter()
                checked(client.get("/api/tournaments"))
                idle_reads.append(time.perf_counter() - before)
        return result, {
            "end_to_end_seconds": finished - prepared,
            "fixture_setup_seconds": prepared - started,
            "summary_api_seconds": reads,
            "remote_report_seconds": publication,
            **(
                {"persistence_profile": timings, "idle_summary_api_seconds": idle_reads}
                if profile
                else {}
            ),
        }


def main() -> None:
    import torch

    from hnefatafl.ai import _loaded_model, tournament
    from hnefatafl.models import ARCHITECTURE, PolicyValueNet, save_checkpoint, weights_fingerprint

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workload",
        choices=[
            "jarl",
            "mcts",
            "same",
            "different",
            "four-models",
            "mixed",
            "round-robin",
            "classical-round-robin",
        ],
        required=True,
    )
    parser.add_argument("--ruleset", default="brandubh")
    parser.add_argument("--games", type=int, default=8, help="Games per pairing")
    parser.add_argument("--plies", type=int, default=60)
    parser.add_argument("--seed", type=int, default=31)
    parser.add_argument("--depth", type=int, default=2)
    parser.add_argument("--simulations", type=int, nargs=2, default=[12, 24])
    parser.add_argument("--channels", type=int, default=16)
    parser.add_argument("--blocks", type=int, default=1)
    parser.add_argument("--second-channels", type=int)
    parser.add_argument(
        "--checkpoints",
        type=Path,
        nargs="+",
        help="Optional compatible trained checkpoints in model order",
    )
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--execution", type=json.loads)
    parser.add_argument(
        "--executor", choices=["in-process", "local", "remote"], default="in-process"
    )
    parser.add_argument(
        "--profile-persistence",
        action="store_true",
        help="Time publication components in the API process",
    )
    args = parser.parse_args()
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    cpu_threads = (args.execution or {}).get("cpu_threads", 2)
    torch.set_num_threads(cpu_threads)
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()

    with tempfile.TemporaryDirectory(prefix="tafl-tournament-bench-") as directory:

        def neural(seed: int, iterations: int) -> dict:
            if args.checkpoints:
                path = args.checkpoints[[3, 7, 11, 13].index(seed)].resolve(strict=True)
            else:
                path = Path(directory) / f"model-{seed}.pt"
            if not path.exists():
                torch.manual_seed(seed)
                channels = (args.second_channels or args.channels) if seed != 3 else args.channels
                model = PolicyValueNet(args.ruleset, channels=channels, blocks=args.blocks)
                save_checkpoint(path, model, {"seed": seed})
            return {
                "algorithm": "neural",
                "model_id": f"fixture-{seed}",
                "model_path": str(path),
                "iterations": iterations,
                "time_limit": 15.0,
            }

        jarl = {"algorithm": "alpha_beta", "depth": args.depth, "time_limit": 15.0}
        classical = {
            "algorithm": "mcts",
            "iterations": args.simulations[0],
            "rollout_depth": 4,
            "time_limit": 15.0,
        }
        if args.workload == "jarl":
            players = [jarl, jarl]
        elif args.workload == "mcts":
            players = [classical, {**classical, "iterations": args.simulations[1]}]
        elif args.workload == "classical-round-robin":
            players = [jarl, jarl, jarl, jarl]
        elif args.workload == "four-models":
            players = [
                neural(seed, args.simulations[index % 2])
                for index, seed in enumerate((3, 7, 11, 13))
            ]
        else:
            first = neural(3, args.simulations[0])
            second = neural(
                3 if args.workload == "same" or args.workload == "mixed" else 7, args.simulations[1]
            )
            players = {
                "same": [first, second],
                "different": [first, second],
                "mixed": [first, jarl],
                "round-robin": [first, second, jarl, classical],
            }[args.workload]
        config = {
            "rulesets": [args.ruleset],
            "games": args.games,
            "max_plies": args.plies,
            "players": players,
            "seed": args.seed,
            "randomize_start_positions": True,
        }
        if args.execution is not None:
            config["execution"] = args.execution
        initialization = time.perf_counter()
        checkpoints = {
            player["model_id"]: hashlib.sha256(Path(player["model_path"]).read_bytes()).hexdigest()
            for player in players
            if "model_path" in player
        }
        weights = {
            player["model_id"]: weights_fingerprint(_loaded_model(player["model_path"]))
            for player in players
            if "model_path" in player
        }
        initialized = time.perf_counter()
        tournament({**config, "games": 2, "max_plies": min(4, args.plies)})
        warmed = time.perf_counter()

        runs = []

        def cpu_seconds() -> float:
            usage = [
                resource.getrusage(who) for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN)
            ]
            return sum(item.ru_utime + item.ru_stime for item in usage)

        for sample in range(args.repeats):
            cpu_started = cpu_seconds()
            started = time.perf_counter()
            if args.executor == "in-process":
                result = tournament(config)
                persistence = {}
            else:
                path = Path(directory) / f"sample-{sample}"
                path.mkdir()
                result, persistence = persisted_tournament(
                    config, path, args.executor, args.profile_persistence
                )
            wall = time.perf_counter() - started
            performance = result.get("performance") or {}
            seconds = performance.get("elapsed_seconds", wall)
            games = result["games"]
            plies = sum(game["agent_plies"] for game in games)
            simulations = sum(
                round((stats.get("mean_simulations") or 0) * stats.get("simulation_decisions", 0))
                for game in games
                for stats in game["diagnostics"].values()
            )
            replays = [(game["winner"], game["reason"], game["moves"]) for game in games]
            runs.append(
                {
                    "seconds": seconds,
                    "wall_seconds": wall,
                    "setup_seconds": performance.get("setup_seconds"),
                    "games_per_hour": 3600 * len(games) / seconds,
                    "rule_finished": len(games) - result["truncated"],
                    "unfinished": result["truncated"],
                    "agent_plies": plies,
                    "simulations": simulations,
                    "agent_decisions_per_second": plies / seconds,
                    "simulations_per_second": simulations / seconds,
                    "cpu_cores_used": (cpu_seconds() - cpu_started) / wall,
                    "standings_diagnostics": [
                        seat.get("diagnostics", {}) for seat in result["standings"]
                    ],
                    "replay_sha256": hashlib.sha256(
                        json.dumps(replays, sort_keys=True).encode()
                    ).hexdigest(),
                    "effective_execution": result.get("execution"),
                    "performance": result.get("performance"),
                    "peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                    "child_peak_rss_kib": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
                    "cuda_allocated_peak_bytes": torch.cuda.max_memory_allocated()
                    if torch.cuda.is_available()
                    else None,
                    **persistence,
                }
            )

    config["players"] = [
        {k: v for k, v in player.items() if k != "model_path"} for player in players
    ]
    print(
        json.dumps(
            {
                "revision": revision,
                "workload": args.workload,
                "executor": args.executor,
                "config": config,
                "platform": platform.platform(),
                "cpu_count": os.cpu_count(),
                "python": platform.python_version(),
                "torch": torch.__version__,
                "torch_threads": cpu_threads,
                "cpu_quota": (
                    Path("/sys/fs/cgroup/cpu.max").read_text().strip()
                    if Path("/sys/fs/cgroup/cpu.max").is_file()
                    else None
                ),
                "checkpoints": checkpoints,
                "weights_sha256": weights,
                "model": {
                    "architecture": ARCHITECTURE,
                    "configs": {
                        player["model_id"]: _loaded_model(player["model_path"]).config
                        for player in players
                        if "model_path" in player
                    },
                }
                if checkpoints
                else None,
                "initialization_seconds": initialized - initialization,
                "warmup_seconds": warmed - initialized,
                "runs": runs,
            },
            indent=2,
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    main()
