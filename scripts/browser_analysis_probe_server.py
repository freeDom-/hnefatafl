"""Validated, isolated launcher for production-browser analysis probes.

Serves the unmodified FastAPI application against a disposable fixture data
directory. Unlike a bare ``uvicorn`` invocation it refuses to inherit a
conflicting deployment configuration: an inherited data directory, execution
mode, environment or browser-analysis switch that does not match the probe
fixture is rejected instead of silently operating on an existing deployment.

An optional advisor-execution barrier is test-only. When enabled, the admitted
advisor evaluation waits until the probe creates the release file, which lets a
probe observe outstanding server work across tab closure and browser restarts.
The barrier is never part of production code.

    python scripts/browser_analysis_probe_server.py \
      --data-dir /tmp/hnefatafl-fixture --port 8823 \
      --control-dir /tmp/hnefatafl-control --hold-advisor

The genuine server-receipt probe keeps using its documented wrapper
``browser_analysis_receipt_probe_server.py``, which delegates here with the
barrier enabled and the same validation.
"""

from __future__ import annotations

import argparse
from dataclasses import replace
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
import uuid
from pathlib import Path
from typing import Sequence

FIXTURE_MARKER = ".hnefatafl-fixture.json"
PROBE_MARKER = ".hnefatafl-browser-probe.json"
FIXTURE_KIND = "hnefatafl-browser-analysis-fixture"
PROBE_KIND = "hnefatafl-browser-probe"
TRUE_VALUES = {"1", "true", "yes", "on"}
ALLOWED_ENVS = {"development", "test"}
PROBE_MODES = ("browser_preferred", "server_only", "disabled")
LIFECYCLE_PROBE = "verify_browser_analysis_service_worker"
AUTHORIZATION_PROBE = "verify_browser_analysis_authorization_lifecycle"
STORAGE_PROBE = "verify_browser_analysis_storage"


class LauncherConfigurationError(RuntimeError):
    """The requested isolated fixture configuration cannot be honoured safely."""


def within(parent: Path, child: Path) -> bool:
    parent = parent.resolve()
    child = child.resolve()
    return child == parent or parent in child.parents


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def validate_fixture(data_dir: Path) -> dict:
    """Accept only a disposable fixture directory created by the fixture tooling."""
    resolved = data_dir.resolve()
    if not resolved.is_dir():
        raise LauncherConfigurationError(f"Data directory does not exist: {resolved}")
    marker = _read_json(resolved / FIXTURE_MARKER)
    if (
        not marker
        or marker.get("schema") != 1
        or marker.get("kind") != FIXTURE_KIND
        or marker.get("disposable") is not True
    ):
        raise LauncherConfigurationError(
            "Refusing to serve a data directory that is not a disposable "
            f"browser-analysis fixture (missing or invalid {FIXTURE_MARKER})"
        )
    return marker


def _control_marker(probe: str) -> dict:
    return {
        "schema": 1,
        "kind": PROBE_KIND,
        "probe": probe,
        "role": "control",
        "createdBy": "browser_analysis_probe_server",
        "createdAt": time.time(),
    }


def ensure_control_dir(control_dir: Path, probe: str) -> Path:
    """Own a dedicated control directory, never adopting an unrelated one."""
    resolved = control_dir.resolve()
    if not resolved.exists():
        resolved.mkdir(parents=True)
        (resolved / PROBE_MARKER).write_text(
            json.dumps(_control_marker(probe), indent=2) + "\n", encoding="utf-8"
        )
        return resolved
    marker = _read_json(resolved / PROBE_MARKER)
    if (
        not marker
        or marker.get("schema") != 1
        or marker.get("kind") != PROBE_KIND
        or marker.get("probe") != probe
    ):
        raise LauncherConfigurationError(
            "Refusing to use a control directory that is not owned by this probe "
            f"(missing or invalid {PROBE_MARKER}): {resolved}"
        )
    return resolved


def enforce_environment(data_dir: Path, analysis_mode: str = "browser_preferred") -> dict:
    """Reject conflicting inherited settings, then pin the isolated values."""
    if analysis_mode not in PROBE_MODES:
        raise LauncherConfigurationError(f"Unsupported fixture analysis mode: {analysis_mode!r}")
    resolved = str(data_dir.resolve())
    conflict = []

    inherited_data = os.environ.get("HNEFATAFL_DATA_DIR")
    if inherited_data and Path(inherited_data).resolve() != Path(resolved):
        conflict.append(
            "HNEFATAFL_DATA_DIR points at "
            f"{Path(inherited_data).resolve()} instead of the requested fixture"
        )

    inherited_env = os.environ.get("HNEFATAFL_ENV")
    if inherited_env and inherited_env not in ALLOWED_ENVS:
        conflict.append(f"HNEFATAFL_ENV={inherited_env!r} is not a test environment")

    inherited_mode = os.environ.get("HNEFATAFL_ANALYSIS_MODE")
    if inherited_mode and inherited_mode != analysis_mode:
        conflict.append(f"HNEFATAFL_ANALYSIS_MODE={inherited_mode!r} is not {analysis_mode}")

    inherited_enabled = os.environ.get("HNEFATAFL_BROWSER_ANALYSIS_ENABLED")
    if inherited_enabled and inherited_enabled.strip().lower() not in TRUE_VALUES:
        conflict.append("HNEFATAFL_BROWSER_ANALYSIS_ENABLED must be enabled for the probe fixture")

    if conflict:
        raise LauncherConfigurationError(
            "Conflicting inherited test configuration: " + "; ".join(conflict)
        )

    # Explicit values, never setdefault: an inherited value can no longer
    # override the requested isolated fixture.
    os.environ["HNEFATAFL_DATA_DIR"] = resolved
    os.environ["HNEFATAFL_ENV"] = "development"
    os.environ["HNEFATAFL_BROWSER_ANALYSIS_ENABLED"] = "1"
    os.environ["HNEFATAFL_ANALYSIS_MODE"] = analysis_mode
    return {
        "data_dir": resolved,
        "env": os.environ["HNEFATAFL_ENV"],
        "browser_analysis_enabled": True,
        "analysis_mode": os.environ["HNEFATAFL_ANALYSIS_MODE"],
    }


def serve(
    *,
    data_dir: Path,
    port: int,
    host: str = "127.0.0.1",
    control_dir: Path | None = None,
    release_file: Path | None = None,
    log_path: Path | None = None,
    hold_advisor: bool = False,
    hold_seconds: float = 900.0,
    probe: str | None = None,
    analysis_mode: str = "browser_preferred",
    capture_account_mail: bool = False,
) -> None:
    fixture = validate_fixture(data_dir)
    if analysis_mode != "browser_preferred" and probe not in {LIFECYCLE_PROBE, STORAGE_PROBE}:
        raise LauncherConfigurationError("Lifecycle controls require the loopback lifecycle probe")
    if probe in {LIFECYCLE_PROBE, AUTHORIZATION_PROBE, STORAGE_PROBE} and host != "127.0.0.1":
        raise LauncherConfigurationError("Browser lifecycle probes require a loopback listener")
    if capture_account_mail and (probe != AUTHORIZATION_PROBE or host != "127.0.0.1"):
        raise LauncherConfigurationError("Mail capture requires the loopback authorization probe")
    settings = enforce_environment(data_dir, analysis_mode)
    if control_dir is None or probe is None:
        raise LauncherConfigurationError(
            "A probe launcher requires --control-dir and --probe ownership identity"
        )
    resolved_data = data_dir.resolve()
    resolved_control = control_dir.resolve()
    if within(resolved_data, resolved_control) or within(resolved_control, resolved_data):
        raise LauncherConfigurationError("The control directory must not overlap the fixture")
    control = ensure_control_dir(control_dir, probe)
    release = None
    log = None
    if hold_advisor:
        if release_file is None or log_path is None:
            raise LauncherConfigurationError("--hold-advisor requires --release-file and --log")
        release = release_file.resolve()
        if release.parent != control:
            raise LauncherConfigurationError(
                "Release file must live in the probe control directory"
            )
        log = log_path.resolve()
        if log.parent != control:
            raise LauncherConfigurationError("Barrier log must live in the probe control directory")
        if release == log:
            raise LauncherConfigurationError("Release file and barrier log must differ")
        if release.name in {".hnefatafl-browser-probe.json", "launcher.json"} or log.name in {
            ".hnefatafl-browser-probe.json",
            "launcher.json",
        }:
            raise LauncherConfigurationError("Control file name is reserved for probe metadata")
    launcher_secret = secrets.token_hex(32)
    fixture_fingerprint = hashlib.sha256(
        str(resolved_data).encode("utf-8") + b"\0" + (resolved_data / FIXTURE_MARKER).read_bytes()
    ).hexdigest()
    (control / "launcher.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "kind": "hnefatafl-probe-launcher",
                "probe": probe,
                "host": host,
                "port": port,
                "dataDir": str(resolved_data),
                "pid": os.getpid(),
                "nonce": uuid.uuid4().hex,
                "secret": launcher_secret,
                "fixtureFingerprint": fixture_fingerprint,
                "startedAt": time.time() * 1000,
                "holdAdvisor": bool(hold_advisor),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    import uvicorn
    from fastapi.responses import PlainTextResponse, Response

    from hnefatafl.server import app, create_app

    if capture_account_mail:
        from hnefatafl.account_mail import AccountSettings

        mailbox = control / "account-mail.jsonl"
        # Exclusive creation keeps test mail and its single-use tokens within
        # this launcher's owned directory.
        with mailbox.open("x", encoding="utf-8"):
            pass

        class FixtureMail:
            def send(self, recipient: str, purpose: str, link: str) -> None:
                with mailbox.open("a", encoding="utf-8") as handle:
                    handle.write(
                        json.dumps({"recipient": recipient, "purpose": purpose, "link": link})
                        + "\n"
                    )

        settings_ = replace(
            AccountSettings(),
            enabled=True,
            public_origin=f"http://127.0.0.1:{port}",
            sender="fixture@example.test",
            smtp_host="fixture.invalid",
            poll_seconds=1,
        )
        app = create_app(resolved_data, account_settings=settings_, mail_transport=FixtureMail())

    @app.middleware("http")
    async def probe_listener_handshake(request, call_next):
        """Prove this HTTP listener is the disposable launcher, not a lookalike.

        No route is added: the middleware answers only a caller that presents a
        challenge, and the proof is an HMAC with a secret that exists solely in
        the launcher's protected handshake file.
        """
        challenge = request.headers.get("x-hnefatafl-probe-challenge")
        path = request.url.path
        fault = (
            _read_json(control / "asset-fault.json")
            if probe in {LIFECYCLE_PROBE, AUTHORIZATION_PROBE}
            else None
        )
        broken_assets = fault.get("paths") if fault else None
        if (
            isinstance(broken_assets, list)
            and path in broken_assets
            and (path == "/index.html" or path.startswith("/assets/"))
        ):
            response = PlainTextResponse("Fixture asset unavailable", status_code=503)
        elif probe in {LIFECYCLE_PROBE, STORAGE_PROBE} and path == "/probe-unrelated/worker.js":
            response = Response(
                "/* independent fixture registration */", media_type="text/javascript"
            )
        else:
            response = await call_next(request)
        if challenge and 8 <= len(challenge) <= 128:
            response.headers["x-hnefatafl-probe-proof"] = hmac.new(
                launcher_secret.encode("utf-8"), challenge.encode("utf-8"), hashlib.sha256
            ).hexdigest()
            response.headers["x-hnefatafl-probe-fixture"] = fixture_fingerprint
        return response

    log_lock = threading.Lock()

    def append(event: str, **fields: object) -> None:
        if log is None:
            return
        entry = {"event": event, "at": time.time(), **fields}
        line = json.dumps(entry, sort_keys=True)
        with log_lock:
            with log.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")

    if hold_advisor and release is not None:
        evaluate = app.state.analyses.evaluate

        def gated(game, role, agent, settings_, progress, *, state):
            if role == "advisor":
                append(
                    "held",
                    game_id=game.get("id"),
                    agent_name=agent.get("name"),
                    release_file=str(release),
                )
                deadline = time.monotonic() + hold_seconds
                while not release.exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                append("released" if release.exists() else "hold-timeout", game_id=game.get("id"))
            result = evaluate(game, role, agent, settings_, progress, state=state)
            if role == "advisor":
                append("completed", game_id=game.get("id"))
            return result

        app.state.analyses.evaluate = gated

    append(
        "serving",
        data_dir=settings["data_dir"],
        port=port,
        analysis_mode=settings["analysis_mode"],
        hold_advisor=hold_advisor,
        hold_seconds=hold_seconds,
        fixture_schema=fixture.get("schema"),
        probe=probe,
    )
    uvicorn.run(app, host=host, port=port, log_level="warning")


def cli(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Serve a disposable analysis probe fixture")
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--port", type=int, default=8823)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--control-dir", required=True, type=Path)
    parser.add_argument("--release-file", type=Path)
    parser.add_argument("--log", type=Path)
    parser.add_argument("--hold-advisor", action="store_true")
    parser.add_argument("--hold-seconds", type=float, default=900.0)
    parser.add_argument("--probe", required=True, help="Probe ownership identity")
    parser.add_argument("--analysis-mode", choices=PROBE_MODES, default=PROBE_MODES[0])
    parser.add_argument("--capture-account-mail", action="store_true")
    args = parser.parse_args(argv)
    try:
        serve(
            data_dir=args.data_dir,
            port=args.port,
            host=args.host,
            control_dir=args.control_dir,
            release_file=args.release_file,
            log_path=args.log,
            hold_advisor=args.hold_advisor,
            hold_seconds=args.hold_seconds,
            probe=args.probe,
            analysis_mode=args.analysis_mode,
            capture_account_mail=args.capture_account_mail,
        )
    except LauncherConfigurationError as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
