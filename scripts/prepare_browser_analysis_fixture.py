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
import json
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "fixture-only-password-123"
MARKER = ".hnefatafl-fixture.json"
MARKER_SCHEMA = 1


def run(*args: str) -> None:
    subprocess.run(args, cwd=ROOT, check=True, env={**os.environ, "PYTHONPATH": str(ROOT)})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument(
        "--ruleset", default="brandubh", choices=("brandubh", "tablut", "copenhagen")
    )
    parser.add_argument("--fetch", action="store_true", help="Fetch missing pinned runtime assets")
    parser.add_argument(
        "--validate-only",
        action="store_true",
        help="Validate that the target is disposable or marked, then exit",
    )
    parser.add_argument(
        "--asset-cache", type=Path, help="Reuse a previously downloaded pyodide/ort cache"
    )
    parser.add_argument(
        "--online-players",
        action="store_true",
        help="Add verified disposable players for completed online replay checks",
    )
    args = parser.parse_args()
    data = args.data_dir.resolve()
    marker = data / MARKER
    if data.exists() and not data.is_dir():
        parser.error("--data-dir must be a directory")
    if data.is_dir() and any(data.iterdir()):
        try:
            recorded = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            recorded = None
        if (
            not isinstance(recorded, dict)
            or recorded.get("schema") != MARKER_SCHEMA
            or recorded.get("kind") != "hnefatafl-browser-analysis-fixture"
        ):
            parser.error("Refusing to modify an unrecognized existing data directory")
    if args.validate_only:
        print(json.dumps({"data_dir": str(data), "accepted": True}))
        return
    data.mkdir(parents=True, exist_ok=True)
    marker.write_text(
        json.dumps(
            {
                "schema": MARKER_SCHEMA,
                "kind": "hnefatafl-browser-analysis-fixture",
                "disposable": True,
            }
        )
        + "\n",
        encoding="utf-8",
    )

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

    if args.online_players:
        for name in ("Archer", "Keeper", "Witness", "Stranger"):
            email = f"{name.lower()}@example.test"
            with store.connection() as connection:
                existing = connection.execute(
                    "SELECT email FROM accounts WHERE username=?", (name,)
                ).fetchone()
            if existing is None:
                auth.create_account(name, email, PASSWORD)
            elif existing[0] != email:
                parser.error("Unexpected account in disposable online fixture")
            with store.connection() as connection:
                connection.execute(
                    "UPDATE accounts SET email_verified_at=1 WHERE username=?", (name,)
                )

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
