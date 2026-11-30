"""Server-issued offline authorization for persistent browser analysis."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient

from auth_support import AuthenticatedClient
from hnefatafl import browser_pins, browser_runtime
from hnefatafl.analysis_grants import (
    GrantAuthority,
    GrantError,
    advisor_identity,
    context_identity,
    encode_signature,
    key_id,
    public_jwk,
    signature_valid,
)
from hnefatafl.server import create_app
from hnefatafl.versioning import application_metadata
from record_fixtures import historical_game

PROJECT_ROOT = Path(__file__).resolve().parents[1]
VECTORS = PROJECT_ROOT / "frontend" / "src" / "browserAnalysis" / "grantVectors.json"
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


def _payload():
    return {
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


def test_grant_binds_account_context_runtime_and_immutable_expiry(client):
    game = _game(client)
    response = _request(client, game)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["schema"] == 2
    assert body["offline_seconds"] == 900
    grant = body["grant"]
    assert grant["v"] == 2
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
    assert len(payload["key_id"]) >= 40
    assert "states" not in json.dumps(grant)
    assert "history_keys" not in json.dumps(grant)

    keys = body["keys"]
    assert keys[0]["key_id"] == payload["key_id"]
    assert keys[0]["current"] is True
    assert keys[0]["jwk"]["kty"] == "EC"
    assert keys[0]["jwk"]["crv"] == "P-256"
    assert "d" not in keys[0]["jwk"]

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

    # Both timestamps shifted by the same amount keep the nominal duration but
    # must still fail: the signed payload is authoritative.
    shifted = json.loads(json.dumps(grant))
    shifted["payload"]["issued_at"] += 3600
    shifted["payload"]["expires_at"] += 3600
    with pytest.raises(GrantError, match="not authentic"):
        authority.verify(shifted, account_id=payload["account_id"])


def test_grant_public_keys_require_authentication(client):
    anonymous = TestClient(client.app)
    assert anonymous.get("/api/browser-analysis/offline-grant/keys").status_code == 401
    response = client.get("/api/browser-analysis/offline-grant/keys")
    assert response.status_code == 200
    body = response.json()
    assert body["schema"] == 1
    assert body["keys"][0]["jwk"]["crv"] == "P-256"
    assert "d" not in body["keys"][0]["jwk"]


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


def test_grant_key_is_persistent_private_and_rotatable(tmp_path):
    first = GrantAuthority.open(tmp_path, 900)
    second = GrantAuthority.open(tmp_path, 900)
    assert key_id(first.current.public_key()) == key_id(second.current.public_key())
    key_file = tmp_path / "secrets" / "analysis-grant-key.pem"
    assert key_file.stat().st_mode & 0o077 == 0
    assert b"PRIVATE KEY" in key_file.read_bytes()

    grant = first.issue(_payload(), issued_at=10_000)
    old_key_id = grant["payload"]["key_id"]
    # Rotate: the old key remains published/verifying until its grants expire.
    (tmp_path / "secrets" / "analysis-grant-key.previous.pem").write_bytes(key_file.read_bytes())
    key_file.unlink()
    rotated = GrantAuthority.open(tmp_path, 900)
    assert rotated.verify(grant, account_id="a", now=10_100) == grant["payload"]
    published = {entry["key_id"] for entry in rotated.public_keys()}
    assert old_key_id in published
    assert rotated.current_key_id in published
    assert rotated.current_key_id != old_key_id
    fresh = rotated.issue(_payload(), issued_at=20_000)
    assert fresh["payload"]["key_id"] == rotated.current_key_id
    assert rotated.verify(fresh, account_id="a", now=20_100)["key_id"] == rotated.current_key_id


def test_grant_rejects_malformed_lifetime_and_clock_rollback(tmp_path):
    authority = GrantAuthority.open(tmp_path, 900)
    grant = authority.issue(_payload(), issued_at=10_000)
    with pytest.raises(GrantError, match="time is inconsistent"):
        authority.verify(grant, account_id="a", now=9_000)

    # Re-sign an invalid lifetime so the signature check cannot mask the contract.
    invalid = json.loads(json.dumps(grant))
    invalid["payload"]["expires_at"] = invalid["payload"]["issued_at"] + 1
    invalid["sig"] = encode_signature(invalid["payload"], authority.current)
    with pytest.raises(GrantError, match="invalid lifetime"):
        authority.verify(invalid, account_id="a", now=10_001)


def test_grant_rejects_unknown_key_identity_and_malformed_signature(tmp_path):
    authority = GrantAuthority.open(tmp_path, 900)
    grant = authority.issue(_payload(), issued_at=10_000)
    unknown = json.loads(json.dumps(grant))
    unknown["payload"]["key_id"] = "unknown-key-id"
    with pytest.raises(GrantError, match="unknown signing key"):
        authority.verify(unknown, account_id="a", now=10_100)
    malformed = json.loads(json.dumps(grant))
    malformed["sig"] = "not-hex"
    with pytest.raises(GrantError, match="malformed"):
        authority.verify(malformed, account_id="a", now=10_100)
    # A correctly formatted but fabricated signature is still rejected.
    fabricated = json.loads(json.dumps(grant))
    fabricated["sig"] = "A" * 86
    with pytest.raises(GrantError):
        authority.verify(fabricated, account_id="a", now=10_100)


def test_shared_python_javascript_grant_vectors():
    fixture = json.loads(VECTORS.read_text())
    assert fixture["schema"] == 1
    jwk = fixture["jwk"]
    assert jwk["kty"] == "EC" and jwk["crv"] == "P-256"
    nums = jwk
    import base64

    def decode(value):
        return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))

    public_key = ec.EllipticCurvePublicNumbers(
        int.from_bytes(decode(nums["x"]), "big"),
        int.from_bytes(decode(nums["y"]), "big"),
        ec.SECP256R1(),
    ).public_key()
    assert key_id(public_key) == fixture["key_id"]
    assert public_jwk(public_key) == jwk
    assert signature_valid(fixture["payload"], fixture["signature"], public_key)
    assert not signature_valid(fixture["shifted_payload"], fixture["signature"], public_key)
    assert context_identity(fixture["context"]) == fixture["context_sha256"]
    assert advisor_identity(fixture["context"]["advisor"]) == fixture["context"]["advisor"]

    # The committed fixture key is test-only and must never become the runtime key.
    private = serialization.load_pem_private_key(
        fixture["test_private_key_pem"].encode(), password=None
    )
    assert isinstance(private, ec.EllipticCurvePrivateKey)
    assert key_id(private.public_key()) == fixture["key_id"]
