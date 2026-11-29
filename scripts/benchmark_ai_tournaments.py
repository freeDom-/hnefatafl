"""Measure the AI Testing runner with reproducible, disposable checkpoints."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import resource
import subprocess
import tempfile
import time
from pathlib import Path


def main() -> None:
    import torch

    from hnefatafl.ai import _loaded_model, tournament
    from hnefatafl.models import ARCHITECTURE, PolicyValueNet, save_checkpoint, weights_fingerprint

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workload",
        choices=["jarl", "mcts", "same", "different", "mixed", "round-robin"],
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
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--execution", type=json.loads)
    args = parser.parse_args()
    cpu_threads = (args.execution or {}).get("cpu_threads", 2)
    torch.set_num_threads(cpu_threads)
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()

    with tempfile.TemporaryDirectory(prefix="tafl-tournament-bench-") as directory:

        def neural(seed: int, iterations: int) -> dict:
            path = Path(directory) / f"model-{seed}.pt"
            if not path.exists():
                torch.manual_seed(seed)
                model = PolicyValueNet(args.ruleset, channels=args.channels, blocks=args.blocks)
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
        else:
            first = neural(3, args.simulations[0])
            second = neural(3 if args.workload == "same" else 7, args.simulations[1])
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
        for _ in range(args.repeats):
            started = time.perf_counter()
            result = tournament(config)
            wall = time.perf_counter() - started
            performance = result.get("performance") or {}
            seconds = performance.get("elapsed_seconds", wall)
            games = result["games"]
            replays = [(game["winner"], game["reason"], game["moves"]) for game in games]
            runs.append(
                {
                    "seconds": seconds,
                    "wall_seconds": wall,
                    "setup_seconds": performance.get("setup_seconds"),
                    "games_per_hour": 3600 * len(games) / seconds,
                    "rule_finished": len(games) - result["truncated"],
                    "unfinished": result["truncated"],
                    "agent_plies": sum(game["agent_plies"] for game in games),
                    "standings_diagnostics": [seat["diagnostics"] for seat in result["standings"]],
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
                }
            )

    config["players"] = [
        {k: v for k, v in player.items() if k != "model_path"} for player in players
    ]
    print(
        json.dumps(
            {
                "revision": subprocess.check_output(
                    ["git", "rev-parse", "HEAD"], text=True
                ).strip(),
                "workload": args.workload,
                "config": config,
                "platform": platform.platform(),
                "cpu_count": os.cpu_count(),
                "python": platform.python_version(),
                "torch": torch.__version__,
                "torch_threads": cpu_threads,
                "checkpoints": checkpoints,
                "weights_sha256": weights,
                "model": {
                    "architecture": ARCHITECTURE,
                    "channels": args.channels,
                    "blocks": args.blocks,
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
