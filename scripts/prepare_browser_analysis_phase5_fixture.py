"""Prepare a disposable populated fixture for a Phase 5 production release.

The standalone two-build service-worker probe exercises a browser-profile
rollback from the current Phase 6 build to the genuine Phase 5 production
release (tag ``0.43``) and back. That release predates the Phase 6 fixture
builder, so this helper seeds the same disposable admin account it needs,
using the release's own package (the caller selects it with ``PYTHONPATH``):

    PYTHONPATH=<phase5-release> .venv/bin/python \\
        scripts/prepare_browser_analysis_phase5_fixture.py \\
        --data-dir <disposable-dir>

It never writes to an unrecognized data directory and adds no deployment
mechanism; the launcher still owns the fixture lifecycle.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

PASSWORD = "fixture-only-password-123"
MARKER = ".hnefatafl-fixture.json"
MARKER_SCHEMA = 1


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument(
        "--asset-cache",
        type=Path,
        help="Reuse a previously downloaded pyodide/ort cache",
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
    data.mkdir(parents=True, exist_ok=True)
    marker.write_text(
        json.dumps(
            {
                "schema": MARKER_SCHEMA,
                "kind": "hnefatafl-browser-analysis-fixture",
                "disposable": True,
                "release": "phase5",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    from hnefatafl.auth import Auth, SecuritySettings
    from hnefatafl.browser_runtime import build_runtime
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
        fetch=False,
        activate=True,
        development=True,
    )
    print(
        json.dumps(
            {
                "data_dir": str(data),
                "password": PASSWORD,
                "release": "phase5",
                "runtime_id": runtime["runtime_id"],
                "serve": [
                    "HNEFATAFL_DATA_DIR=" + str(data),
                    "HNEFATAFL_ENV=development",
                    "HNEFATAFL_ANALYSIS_MODE=browser_preferred",
                ],
            }
        )
    )


if __name__ == "__main__":
    main()
