"""Serve a disposable production build with one injected advisor interruption.

Compatibility entry point for the genuine server-receipt probe. It delegates to
the validated launcher with the advisor barrier enabled, so inherited
deployment configuration can no longer override the requested fixture.

    .venv/bin/python scripts/browser_analysis_receipt_probe_server.py \
      --data-dir /tmp/hnefatafl-receipt-fixture \
      --port 8823 \
      --control-dir /tmp/hnefatafl-receipt-control \
      --release-file /tmp/hnefatafl-receipt-control/release \
      --log /tmp/hnefatafl-receipt-control/barrier.jsonl
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

try:
    from browser_analysis_probe_server import LauncherConfigurationError, serve
except ModuleNotFoundError:  # Imported as ``scripts.<module>`` in tests/tooling.
    from scripts.browser_analysis_probe_server import LauncherConfigurationError, serve


def cli(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path, help="Disposable probe data")
    parser.add_argument("--port", type=int, default=8823)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--control-dir", required=True, type=Path)
    parser.add_argument("--release-file", required=True, type=Path)
    parser.add_argument("--log", required=True, type=Path)
    parser.add_argument("--hold-seconds", type=float, default=900.0)
    args = parser.parse_args(argv)
    try:
        serve(
            data_dir=args.data_dir,
            port=args.port,
            host=args.host,
            control_dir=args.control_dir,
            release_file=args.release_file,
            log_path=args.log,
            hold_advisor=True,
            hold_seconds=args.hold_seconds,
            probe="verify_browser_analysis_receipt",
        )
    except LauncherConfigurationError as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
