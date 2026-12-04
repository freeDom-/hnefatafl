"""Stage a second, genuinely distinct compatible browser-runtime identity.

Used by the runtime-ownership production probe. The identity is built with the
existing ``hnefatafl.browser_runtime.build_runtime`` staging and verification
path from a fixture-only source tree: every engine, bridge, worker, client,
license and pinned upstream asset is copied from the checkout, with a single
test-only annotation appended to the validated analysis client. The resulting
manifest, inventory and runtime identity are therefore genuinely distinct and
fully verified; the application serves and executes it through the normal
runtime distribution path.

    python scripts/stage_browser_runtime_identity.py \
      --data-dir /tmp/hnefatafl-fixture --asset-cache /tmp/pinned-assets \
      --variant b
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _fixture_valid(data_dir: Path) -> bool:
    try:
        marker = json.loads((data_dir / ".hnefatafl-fixture.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return (
        isinstance(marker, dict)
        and marker.get("schema") == 1
        and marker.get("kind") == "hnefatafl-browser-analysis-fixture"
        and marker.get("disposable") is True
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--asset-cache", type=Path)
    parser.add_argument("--variant", default="b")
    args = parser.parse_args()
    data_dir = args.data_dir.resolve()
    if not data_dir.is_dir() or not _fixture_valid(data_dir):
        parser.error("Refusing to stage into a directory that is not a disposable fixture")

    from hnefatafl.browser_pins import ENGINE_MODULES, JS_ASSETS, LICENSE_ASSETS, ROOT_MODULES
    from hnefatafl.browser_runtime import SPIKE_RUNTIME_JS, build_runtime, public_manifest

    with tempfile.TemporaryDirectory(prefix="hnefatafl-runtime-source-") as temporary:
        source = Path(temporary)
        package = source / "hnefatafl"
        package.mkdir(parents=True)
        (package / "browser_licenses").mkdir(parents=True)
        (source / SPIKE_RUNTIME_JS).mkdir(parents=True)

        for name in ENGINE_MODULES:
            shutil.copyfile(ROOT / "hnefatafl" / name, package / name)
        for staged in ROOT_MODULES.values():
            shutil.copyfile(ROOT / "hnefatafl" / staged, package / staged)
        for staged, relative in LICENSE_ASSETS.items():
            shutil.copyfile(ROOT / relative, package / relative.split("/", 1)[1])
        for name in JS_ASSETS:
            shutil.copyfile(ROOT / SPIKE_RUNTIME_JS / name, source / SPIKE_RUNTIME_JS / name)

        client = source / SPIKE_RUNTIME_JS / "analysis-client.js"
        # Variant ``a`` is the unmodified source identity used as the protected
        # runtime; other variants carry a test-only annotation so their manifest
        # identity is genuinely distinct while the protocol stays compatible.
        annotation = None if args.variant == "a" else f"Fixture runtime identity {args.variant}"
        if annotation:
            client.write_text(
                client.read_text(encoding="utf-8") + f"\n// {annotation} (test-only annotation).\n",
                encoding="utf-8",
            )

        manifest = build_runtime(
            data_dir,
            asset_cache=args.asset_cache,
            activate=False,
            source_root=source,
            development=True,
        )

    public = public_manifest(manifest)
    print(
        json.dumps(
            {
                "runtime_id": public["runtime_id"],
                "total_bytes": public["total_bytes"],
                "files": public["files"],
                "pins": public["pins"],
                "variant": args.variant,
                "fixture_only_annotation": annotation,
            },
            indent=2,
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
