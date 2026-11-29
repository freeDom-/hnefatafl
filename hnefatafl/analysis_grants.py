"""Bounded, server-issued authorization for offline browser analysis.

Phase 5 kept offline continuation in memory: an already initialized runtime plus
a lease established by a genuine online analysis-context read. That is enough
while the tab survives, but it cannot survive a browser process restart. Phase 6
therefore persists a server-issued grant alongside the verified runtime, model
and canonical-context data.

Design boundaries
-----------------
* The grant is opaque to the application: only the server can mint a signature,
  so an ordinary client cannot turn a local flag into new server-recognized
  authorization.
* The grant binds the account, game/replay, game version, ruleset, advisor
  revision, canonical context identity, execution-policy projection, runtime
  identity and (for neural search) publication/artifact identity.
* Expiry is immutable and derived from the genuine server issuance time. Nothing
  the browser does (restart, cache verification, replay reads, completed
  searches) can extend it.
* Verification is only authoritative on the server. A fully disconnected,
  user-controlled browser cannot be made tamper-proof against a determined user
  who edits its storage or system clock; see the security documentation for the
  exact guarantees and limitations.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

SCHEMA = 1
ENVELOPE_SCHEMA = 1
KEY_BYTES = 32
MAX_TOKEN_LENGTH = 16 * 1024
KEY_FILE = "analysis-grant.key"


class GrantError(Exception):
    """A grant is missing, malformed, expired or not authentic."""

    def __init__(self, message: str, *, code: str = "offline_grant_invalid"):
        super().__init__(message)
        self.code = code


def canonical_json(value: object) -> str:
    """Deterministic JSON shared with the browser identity projection."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def encode_signature(payload: Mapping[str, object], key: bytes) -> str:
    return hmac.new(key, canonical_json(payload).encode("utf-8"), hashlib.sha256).hexdigest()


def context_identity(payload: Mapping[str, object]) -> str:
    """Content identity of the canonical analysis context the grant authorizes.

    Only rule-relevant position identities are included. Serialized boards,
    repetition histories and advisor display metadata are not needed to bind the
    grant to the context and stay out of the token.
    """
    return hashlib.sha256(
        canonical_json(
            {
                "schema": 1,
                "game_id": payload["game_id"],
                "game_version": payload["game_version"],
                "ruleset": payload["ruleset"],
                "advisor_revision": payload["advisor_revision"],
                "position_keys": payload["position_keys"],
            }
        ).encode("utf-8")
    ).hexdigest()


def load_or_create_key(root: Path) -> bytes:
    """Load the installation grant key, creating it once with restrictive mode.

    The key lives in the persistent data root, never in a release directory, so
    package upgrades and rollbacks keep outstanding offline authorization valid
    until its configured expiry. It is not an authentication credential and is
    never exposed by the API.
    """
    path = root / "secrets" / KEY_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.parent.chmod(0o700)
    except OSError:
        pass
    try:
        value = path.read_bytes()
    except FileNotFoundError:
        value = b""
    except OSError as error:
        raise GrantError(
            "The analysis grant key is unreadable", code="offline_grant_unavailable"
        ) from error
    if len(value) == KEY_BYTES:
        return value
    if value:
        raise GrantError(
            "The analysis grant key is malformed",
            code="offline_grant_unavailable",
        )
    created = secrets.token_bytes(KEY_BYTES)
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        # Another worker won the race; use the complete key it wrote.
        try:
            raced = path.read_bytes()
        except OSError as error:
            raise GrantError(
                "The analysis grant key is unreadable",
                code="offline_grant_unavailable",
            ) from error
        if len(raced) != KEY_BYTES:
            raise GrantError(
                "The analysis grant key is malformed",
                code="offline_grant_unavailable",
            )
        return raced
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(created)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as error:
        raise GrantError(
            "The analysis grant key could not be stored",
            code="offline_grant_unavailable",
        ) from error
    return created


@dataclass(frozen=True)
class GrantAuthority:
    key: bytes
    offline_seconds: int

    @classmethod
    def open(cls, root: Path, offline_seconds: int) -> "GrantAuthority":
        return cls(load_or_create_key(root), offline_seconds)

    def issue(self, payload: Mapping[str, object], *, issued_at: float | None = None) -> dict:
        """Sign one grant. ``issued_at`` must be genuine server time."""
        if not 60 <= self.offline_seconds <= 3600:
            raise GrantError("Offline authorization window is invalid")
        issued = int(issued_at if issued_at is not None else time.time())
        body = {
            "schema": SCHEMA,
            "account_id": payload["account_id"],
            "game_id": payload["game_id"],
            "game_version": payload["game_version"],
            "base_path": payload["base_path"],
            "ruleset": payload["ruleset"],
            "advisor_revision": payload["advisor_revision"],
            "context_sha256": payload["context_sha256"],
            "execution": payload["execution"],
            "runtime_id": payload["runtime_id"],
            "model": payload.get("model"),
            "issued_at": issued,
            "expires_at": issued + self.offline_seconds,
            "nonce": secrets.token_hex(16),
        }
        return {"v": ENVELOPE_SCHEMA, "payload": body, "sig": encode_signature(body, self.key)}

    def verify(
        self,
        token: object,
        *,
        account_id: str,
        now: float | None = None,
    ) -> dict:
        """Validate authenticity, binding and expiry for the given account."""
        if not isinstance(token, dict) or token.get("v") != ENVELOPE_SCHEMA:
            raise GrantError("Offline authorization is malformed")
        payload = token.get("payload")
        signature = token.get("sig")
        if (
            not isinstance(payload, dict)
            or not isinstance(signature, str)
            or len(signature) != 64
            or len(canonical_json(token)) > MAX_TOKEN_LENGTH
        ):
            raise GrantError("Offline authorization is malformed")
        expected = encode_signature(payload, self.key)
        if not hmac.compare_digest(signature, expected):
            raise GrantError("Offline authorization is not authentic")
        issued = payload.get("issued_at")
        expires = payload.get("expires_at")
        if (
            payload.get("schema") != SCHEMA
            or not isinstance(issued, int)
            or not isinstance(expires, int)
            or expires - issued != self.offline_seconds
        ):
            raise GrantError("Offline authorization has an invalid lifetime")
        current = time.time() if now is None else now
        if current >= expires:
            raise GrantError("Offline authorization has expired", code="offline_grant_expired")
        if current < issued - 60:
            # A large backwards clock jump makes expiry unreliable.
            raise GrantError(
                "Offline authorization time is inconsistent",
                code="offline_grant_clock_invalid",
            )
        if payload.get("account_id") != account_id:
            raise GrantError(
                "Offline authorization belongs to another account",
                code="offline_grant_account_mismatch",
            )
        for field in (
            "game_id",
            "base_path",
            "ruleset",
            "context_sha256",
            "runtime_id",
        ):
            if not isinstance(payload.get(field), str) or not payload[field]:
                raise GrantError("Offline authorization is incomplete")
        for field in ("game_version", "advisor_revision"):
            if not isinstance(payload.get(field), int) or payload[field] < 0:
                raise GrantError("Offline authorization is incomplete")
        if not isinstance(payload.get("execution"), dict):
            raise GrantError("Offline authorization is incomplete")
        model = payload.get("model")
        if model is not None and (
            not isinstance(model, dict)
            or not isinstance(model.get("publication_id"), str)
            or not isinstance(model.get("artifact_sha256"), str)
        ):
            raise GrantError("Offline model authorization is incomplete")
        return payload
