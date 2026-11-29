"""Server-issued offline authorization for persistent browser analysis."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_support import AuthenticatedClient
from hnefatafl import browser_pins, browser_runtime
from hnefatafl.analysis_grants import GrantAuthority, GrantError, encode_signature
from hnefatafl.server import create_app
from hnefatafl.versioning import application_metadata
from record_fixtures import historical_game

PROJECT_ROOT = Path(__file__).resolve().parents[1]
COOKIE = "hnefatafl_session"


def _stage_runtime(data_dir: Path, monkeypatch) -> dict:
    cache = data_dir / "asset-cache"
    pyodide = {}
    for name in browser_pins.PYODIDE_ASSETS:
        payload = f"pyodide:{name}".encode()
        (cache / "pyodide").mkdir(parents=True, exist_ok=True)
        (cache / "pyodide" / name).write_bytes(payload)
        pyodide[name] = hashlib.sha256(payload).hexdigest()
    ort = {}
    for name in browser_pins.ORT_ASSETS:
        payload = f"ort:{name}".encode()
        (cache / "ort").mkdir(parents=True, exist_ok=True)
        (cache / "ort" / name).write_bytes(payload)
        ort[name] = hashlib.sha256(payload).hexdigest()
    monkeypatch.setattr(browser_runtime, "PYODIDE_ASSETS", pyodide)
    monkeypatch.setattr(browser_runtime, "ORT_ASSETS", ort)
    return browser_runtime.build_runtime(
        data_dir,
        asset_cache=cache,
        activate=True,
        source_root=PROJECT_ROOT,
        application_version=application_metadata()["package_version"],
    )


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("HNEFATAFL_BROWSER_ANALYSIS_ENABLED", "1")
    monkeypatch.setenv("HNEFATAFL_ANALYSIS_MODE", "browser_only")
    _stage_runtime(tmp_path, monkeypatch)
    with AuthenticatedClient(create_app(tmp_path)) as session:
        yield session


def _game(client):
    game = historical_game(client, ruleset="brandubh", seed=51)
    response = client.put(
        f"/api/games/{game['id']}/analytics",
        json={"advisor": {"name": "Jarl advisor", "profile_id": "alpha_beta"}},
    )
    assert response.status_code == 200, response.text
    return client.get(f"/api/games/{game['id']}").json()


def _runtime_id(client):
    return client.get("/api/browser-analysis/availability").json()["runtime"]["runtime_id"]


def _request(client, game, **overrides):
    body = {
        "game_id": game["id"],
        "version": game["version"],
        "cursor": game["cursor"],
        "revision": game["analytics"]["revision"],
        "base_path": "/games",
        "runtime_id": _runtime_id(client),
    }
    body.update(overrides)
    return client.post("/api/browser-analysis/offline-grant", json=body)


def test_grant_binds_account_context_runtime_and_immutable_expiry(client):
    game = _game(client)
    response = _request(client, game)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["schema"] == 1
    assert body["offline_seconds"] == 900
    grant = body["grant"]
    assert grant["v"] == 1
    payload = grant["payload"]
    account = client.app.state.auth.session(client.cookies.get(COOKIE))
    assert payload["account_id"] == account["id"]
    assert payload["game_id"] == game["id"]
    assert payload["game_version"] == game["version"]
    assert payload["advisor_revision"] == game["analytics"]["revision"]
    assert payload["runtime_id"] == _runtime_id(client)
    assert payload["expires_at"] - payload["issued_at"] == 900
    assert payload["model"] is None
    assert len(payload["context_sha256"]) == 64
    assert "states" not in json.dumps(grant)
    assert "history_keys" not in json.dumps(grant)

    authority = client.app.state.analysis_grant_authority
    assert authority.verify(grant, account_id=payload["account_id"]) == payload
    with pytest.raises(GrantError):
        authority.verify(grant, account_id="another-account")
    with pytest.raises(GrantError):
        authority.verify(grant, account_id=payload["account_id"], now=payload["expires_at"] + 0.1)

    tampered = json.loads(json.dumps(grant))
    tampered["payload"]["expires_at"] += 3600
    with pytest.raises(GrantError, match="not authentic"):
        authority.verify(tampered, account_id=payload["account_id"])


def test_grant_revalidation_fails_closed_after_the_game_changes(client):
    game = _game(client)
    assert _request(client, game).status_code == 200
    moved = client.post(
        f"/api/games/{game['id']}/moves",
        json={**game["legal_moves"][0], "version": game["version"]},
    )
    assert moved.status_code == 200, moved.text
    denied = _request(client, game)
    assert denied.status_code == 409
    assert denied.json()["code"] == "analysis_context_stale"


def test_grant_requires_authentication(client):
    game = _game(client)
    anonymous = TestClient(client.app)
    response = anonymous.post(
        "/api/browser-analysis/offline-grant",
        json={
            "game_id": game["id"],
            "version": game["version"],
            "runtime_id": _runtime_id(client),
        },
    )
    assert response.status_code == 401


def test_grant_rejects_a_stale_or_unknown_runtime(client):
    game = _game(client)
    stale = _request(client, game, runtime_id="0" * 16)
    assert stale.status_code == 409
    assert stale.json()["code"] == "analysis_runtime_stale"


def test_grant_key_is_persistent_and_never_world_readable(tmp_path):
    first = GrantAuthority.open(tmp_path, 900)
    second = GrantAuthority.open(tmp_path, 900)
    assert first.key == second.key
    key_file = tmp_path / "secrets" / "analysis-grant.key"
    assert key_file.stat().st_mode & 0o077 == 0
    assert len(key_file.read_bytes()) == 32
    assert os.path.exists(key_file)


def test_grant_rejects_malformed_lifetime_and_clock_rollback(tmp_path):
    authority = GrantAuthority.open(tmp_path, 900)
    payload = {
        "account_id": "a",
        "game_id": "g",
        "game_version": 1,
        "base_path": "/games",
        "ruleset": "brandubh",
        "advisor_revision": 2,
        "context_sha256": "0" * 64,
        "execution": {"mode": "browser_only"},
        "runtime_id": "0" * 16,
        "model": None,
    }
    grant = authority.issue(payload, issued_at=10_000)
    with pytest.raises(GrantError, match="time is inconsistent"):
        authority.verify(grant, account_id="a", now=9_000)

    # Re-sign an invalid lifetime so the signature check cannot mask the contract.
    invalid = json.loads(json.dumps(grant))
    invalid["payload"]["expires_at"] = invalid["payload"]["issued_at"] + 1
    invalid["sig"] = encode_signature(invalid["payload"], authority.key)
    with pytest.raises(GrantError, match="invalid lifetime"):
        authority.verify(invalid, account_id="a", now=10_001)
