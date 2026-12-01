"""Prepare a disposable, reproducible Phase 6 production-browser fixture.

Creates an isolated administrator/database, stages and activates the pinned
runtime, trains a structural smoke checkpoint, imports it into the server model
registry, publishes the validated ONNX export, and prints the environment needed
to serve it. It never touches deployed data and never commits artifacts.

    .venv/bin/python scripts/prepare_browser_analysis_fixture.py \
      --data-dir /tmp/hnefatafl-phase6-fixture --fetch

Then serve the production build:

    HNEFATAFL_DATA_DIR=... HNEFATAFL_ENV=development \
    HNEFATAFL_BROWSER_ANALYSIS_ENABLED=1 HNEFATAFL_ANALYSIS_MODE=browser_preferred \
    .venv/bin/python -m uvicorn hnefatafl.server:app --host 127.0.0.1 --port 8811
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "fixture-only-password-123"


def run(*args: str) -> None:
    subprocess.run(args, cwd=ROOT, check=True, env={**os.environ, "PYTHONPATH": str(ROOT)})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--ruleset", default="brandubh", choices=("brandubh", "tablut", "copenhagen"))
    parser.add_argument("--fetch", action="store_true", help="Fetch missing pinned runtime assets")
    parser.add_argument(
        "--asset-cache", type=Path, help="Reuse a previously downloaded pyodide/ort cache"
    )
    args = parser.parse_args()
    data = args.data_dir.resolve()
    data.mkdir(parents=True, exist_ok=True)

    from hnefatafl.auth import Auth, SecuritySettings
    from hnefatafl.browser_models import PublishedModelStore
    from hnefatafl.browser_runtime import build_runtime
    from hnefatafl.models import ModelRegistry
    from hnefatafl.storage import Store

    store = Store(data / "hnefatafl.sqlite3")
    auth = Auth(store, SecuritySettings(production=False))
    with store.connection() as connection:
        exists = connection.execute(
            "SELECT 1 FROM accounts WHERE username='Odin' AND role='ADMIN'"
        ).fetchone()
        connection.execute("DELETE FROM login_attempts")
    if not exists:
        auth.create_account("Odin", "odin@example.test", PASSWORD, "ADMIN", bootstrap=True)

    runtime = build_runtime(
        data,
        asset_cache=args.asset_cache,
        fetch=args.fetch,
        activate=True,
        development=True,
    )

    with tempfile.TemporaryDirectory(prefix="hnefatafl-fixture-") as temporary:
        work = Path(temporary)
        checkpoint = work / "smoke.pt"
        export = work / "export"
        run(
            sys.executable,
            "spikes/browser_offline/smoke_checkpoint.py",
            "--ruleset",
            args.ruleset,
            "--output",
            str(checkpoint),
        )
        run(sys.executable, "spikes/browser_offline/onnx_export.py", str(checkpoint), str(export))
        registered = ModelRegistry(data / "models").import_model(checkpoint)
        publication = PublishedModelStore(data).publish(
            export,
            actor="Odin",
            display_name="Phase 6 smoke",
            model_id=registered["id"],
            expected_ruleset=args.ruleset,
        )

    print(
        {
            "data_dir": str(data),
            "password": PASSWORD,
            "runtime_id": runtime["runtime_id"],
            "publication_id": publication["publication_id"],
            "registered_model_id": registered["id"],
            "structural_only": True,
            "serve": [
                "HNEFATAFL_DATA_DIR=" + str(data),
                "HNEFATAFL_ENV=development",
                "HNEFATAFL_BROWSER_ANALYSIS_ENABLED=1",
                "HNEFATAFL_ANALYSIS_MODE=browser_preferred",
            ],
        }
    )


if __name__ == "__main__":
    main()
