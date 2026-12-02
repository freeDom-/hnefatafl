"""Serve the real app with a deterministic advisor-execution barrier.

Test-only launcher for the genuine server-receipt production probe
(``scripts/verify_browser_analysis_receipt.mjs``). It serves the unmodified
FastAPI application and wraps ``app.state.analyses.evaluate`` so that an admitted
advisor computation stays outstanding until the probe creates the release file.
That keeps the server-side task and its receipt evidence alive across tab
closure and a complete browser-process restart without changing production
admission, ownership or authorization behavior.

The barrier is bounded, records its own held/released/completed lifecycle to a
JSON-lines log for the probe evidence, and never affects non-advisor work such
as gameplay AI moves.

    .venv/bin/python scripts/browser_analysis_receipt_probe_server.py \
      --data-dir /tmp/hnefatafl-receipt-fixture \
      --port 8823 \
      --release-file /tmp/hnefatafl-receipt-control/release \
      --log /tmp/hnefatafl-receipt-control/barrier.jsonl
"""

from __future__ import annotations

import argparse
import json
import os
import threading
import time
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path, help="Disposable probe data")
    parser.add_argument("--port", type=int, default=8823)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--release-file", required=True, type=Path)
    parser.add_argument("--log", required=True, type=Path)
    parser.add_argument(
        "--hold-seconds",
        type=float,
        default=900.0,
        help="Fail-safe upper bound so a crashed probe cannot hold a worker forever",
    )
    args = parser.parse_args()

    os.environ.setdefault("HNEFATAFL_DATA_DIR", str(args.data_dir.resolve()))
    os.environ.setdefault("HNEFATAFL_ENV", "development")
    os.environ.setdefault("HNEFATAFL_BROWSER_ANALYSIS_ENABLED", "1")
    os.environ.setdefault("HNEFATAFL_ANALYSIS_MODE", "browser_preferred")

    import uvicorn

    from hnefatafl.server import app

    release = args.release_file.resolve()
    log_path = args.log.resolve()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_lock = threading.Lock()

    def log(event: str, **fields: object) -> None:
        entry = {"event": event, "at": time.time(), **fields}
        line = json.dumps(entry, sort_keys=True)
        with log_lock:
            with log_path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")

    evaluate = app.state.analyses.evaluate

    def gated(game, role, agent, settings, progress, *, state):
        if role == "advisor":
            log(
                "held",
                game_id=game.get("id"),
                agent_name=agent.get("name"),
                release_file=str(release),
            )
            deadline = time.monotonic() + args.hold_seconds
            while not release.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            log("released" if release.exists() else "hold-timeout", game_id=game.get("id"))
        result = evaluate(game, role, agent, settings, progress, state=state)
        if role == "advisor":
            log("completed", game_id=game.get("id"))
        return result

    app.state.analyses.evaluate = gated
    log(
        "serving",
        data_dir=os.environ["HNEFATAFL_DATA_DIR"],
        port=args.port,
        analysis_mode=os.environ.get("HNEFATAFL_ANALYSIS_MODE"),
        hold_seconds=args.hold_seconds,
    )
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
