from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "prepare_browser_analysis_fixture.py"


def run(data: Path):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--data-dir", str(data), "--validate-only"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )


def test_rejects_unrecognized_existing_directory(tmp_path):
    data = tmp_path / "deployed"
    data.mkdir()
    (data / "hnefatafl.sqlite3").write_bytes(b"production")
    result = run(data)
    assert result.returncode != 0
    assert "Refusing to modify" in result.stderr


def test_accepts_new_empty_and_marked_fixture(tmp_path):
    empty = tmp_path / "new"
    assert run(empty).returncode == 0
    marked = tmp_path / "marked"
    marked.mkdir()
    (marked / ".hnefatafl-fixture.json").write_text(
        '{"schema":1,"kind":"hnefatafl-browser-analysis-fixture","disposable":true}\n'
    )
    assert run(marked).returncode == 0
