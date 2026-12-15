"""Isolation guarantees of the disposable production-browser probe launcher."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from scripts.browser_analysis_probe_server import (
    FIXTURE_KIND,
    FIXTURE_MARKER,
    PROBE_KIND,
    PROBE_MARKER,
    LauncherConfigurationError,
    enforce_environment,
    ensure_control_dir,
    validate_fixture,
)


def fixture_directory(root: Path) -> Path:
    root.mkdir(parents=True)
    (root / FIXTURE_MARKER).write_text(
        json.dumps({"schema": 1, "kind": FIXTURE_KIND, "disposable": True}),
        encoding="utf-8",
    )
    return root


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch):
    for name in (
        "HNEFATAFL_DATA_DIR",
        "HNEFATAFL_ENV",
        "HNEFATAFL_BROWSER_ANALYSIS_ENABLED",
        "HNEFATAFL_ANALYSIS_MODE",
    ):
        monkeypatch.delenv(name, raising=False)


def test_pins_the_requested_isolated_configuration(tmp_path, monkeypatch):
    data = fixture_directory(tmp_path / "fixture")
    monkeypatch.setenv("HNEFATAFL_DATA_DIR", str(data))
    monkeypatch.setenv("HNEFATAFL_ENV", "development")
    monkeypatch.setenv("HNEFATAFL_ANALYSIS_MODE", "browser_preferred")
    monkeypatch.setenv("HNEFATAFL_BROWSER_ANALYSIS_ENABLED", "1")
    settings = enforce_environment(data)
    assert settings["data_dir"] == str(data.resolve())
    assert settings["analysis_mode"] == "browser_preferred"
    assert os.environ["HNEFATAFL_BROWSER_ANALYSIS_ENABLED"] == "1"


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("HNEFATAFL_DATA_DIR", "/srv/hnefatafl"),
        ("HNEFATAFL_ENV", "production"),
        ("HNEFATAFL_ANALYSIS_MODE", "server_only"),
        ("HNEFATAFL_BROWSER_ANALYSIS_ENABLED", "0"),
    ],
)
def test_rejects_conflicting_inherited_configuration(tmp_path, monkeypatch, name, value):
    data = fixture_directory(tmp_path / "fixture")
    monkeypatch.setenv(name, value)
    with pytest.raises(LauncherConfigurationError, match="Conflicting inherited"):
        enforce_environment(data)


def test_rejects_a_data_directory_that_is_not_a_disposable_fixture(tmp_path):
    deployed = tmp_path / "deployed"
    deployed.mkdir()
    (deployed / "hnefatafl.sqlite3").write_bytes(b"production")
    with pytest.raises(LauncherConfigurationError, match="disposable"):
        validate_fixture(deployed)
    with pytest.raises(LauncherConfigurationError, match="does not exist"):
        validate_fixture(tmp_path / "missing")


def test_control_directory_is_owned_not_adopted(tmp_path):
    probe = "verify_browser_analysis_receipt"
    control = ensure_control_dir(tmp_path / "control", probe)
    marker = json.loads((control / PROBE_MARKER).read_text(encoding="utf-8"))
    assert marker["kind"] == PROBE_KIND
    assert marker["probe"] == probe
    assert ensure_control_dir(control, probe) == control

    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    (unrelated / "notes.txt").write_text("keep", encoding="utf-8")
    with pytest.raises(LauncherConfigurationError, match="not owned by this probe"):
        ensure_control_dir(unrelated, probe)

    other = ensure_control_dir(tmp_path / "other", "another-probe")
    with pytest.raises(LauncherConfigurationError, match="not owned by this probe"):
        ensure_control_dir(other, probe)


def test_serve_requires_control_and_probe_identity(tmp_path):
    from scripts.browser_analysis_probe_server import serve

    data = fixture_directory(tmp_path / "fixture")
    with pytest.raises(LauncherConfigurationError, match="requires --control-dir and --probe"):
        serve(data_dir=data, port=0)
    with pytest.raises(LauncherConfigurationError, match="requires --control-dir and --probe"):
        serve(data_dir=data, port=0, hold_advisor=True)


def test_control_directory_cannot_overlap_the_fixture(tmp_path):
    from scripts.browser_analysis_probe_server import serve

    data = fixture_directory(tmp_path / "fixture")
    with pytest.raises(LauncherConfigurationError, match="must not overlap"):
        serve(data_dir=data, port=0, control_dir=data / "control", probe="probe-a")


def test_hold_requires_release_and_log(tmp_path):
    from scripts.browser_analysis_probe_server import serve

    data = fixture_directory(tmp_path / "fixture")
    control = tmp_path / "control"
    with pytest.raises(LauncherConfigurationError, match="--release-file and --log"):
        serve(data_dir=data, port=0, control_dir=control, probe="probe-b", hold_advisor=True)


def test_control_files_must_be_contained_and_distinct(tmp_path):
    from scripts.browser_analysis_probe_server import serve

    data = fixture_directory(tmp_path / "fixture")
    control = tmp_path / "control"
    outside = tmp_path / "outside" / "release"
    with pytest.raises(LauncherConfigurationError, match="must live in the probe control"):
        serve(
            data_dir=data,
            port=0,
            control_dir=control,
            probe="probe-c",
            hold_advisor=True,
            release_file=outside,
            log_path=control / "barrier.jsonl",
        )
    control.mkdir(exist_ok=True)
    with pytest.raises(LauncherConfigurationError, match="must differ"):
        serve(
            data_dir=data,
            port=0,
            control_dir=control,
            probe="probe-c",
            hold_advisor=True,
            release_file=control / "same",
            log_path=control / "same",
        )
