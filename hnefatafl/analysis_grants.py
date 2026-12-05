"""Bounded, server-issued authorization for offline browser analysis.

Phase 5 kept offline continuation in memory: an already initialized runtime plus
a lease established by a genuine online analysis-context read. That is enough
while the tab survives, but it cannot survive a browser process restart. Phase 6
therefore persists a server-issued grant alongside the verified runtime, model
and canonical-context data.

Design boundaries
-----------------
* The grant is signed with an installation ECDSA P-256 key. Only the server
  holds private signing material, so an ordinary client cannot turn a local
  flag into new server-recognized authorization. A disconnected browser can
  verify the signature with the public key it pinned during an authenticated
  online response, without being able to mint a new grant.
* The grant binds the account, game/replay, game version, ruleset, advisor
  revision, canonical context identity (including the effective advisor
  configuration and seed identity), execution-policy projection, runtime
  identity and (for neural search) publication/artifact identity.
* Expiry is immutable and derived from the genuine server issuance time.
  Nothing the browser does (restart, cache verification, replay reads,
  completed searches) can extend it.
* Public verification material is pinned from an authenticated online response.
  A public key presented next to a modified persistent grant is never trusted by
  itself, and an unknown key id fails closed.
* Verification is only authoritative on the server. A fully disconnected,
  user-controlled browser cannot be made tamper-proof against a determined user
  who edits its storage or system clock; see the security documentation for the
  exact guarantees and limitations.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import (
    decode_dss_signature,
    encode_dss_signature,
)

SCHEMA = 2
ENVELOPE_SCHEMA = 2
MAX_TOKEN_LENGTH = 16 * 1024
KEY_FILE = "analysis-grant-key.pem"
PREVIOUS_KEY_FILE = "analysis-grant-key.previous.pem"
CURVE = ec.SECP256R1()
SIGNATURE_BYTES = 64


class GrantError(Exception):
    """A grant is missing, malformed, expired or not authentic."""

    def __init__(self, message: str, *, code: str = "offline_grant_invalid"):
        super().__init__(message)
        self.code = code


def _canonical_numbers(value: object) -> object:
    """Match JavaScript number serialization for integral JSON values.

    Python renders ``5.0`` where ``JSON.stringify`` renders ``5``. Advisor
    effective settings legitimately contain ``time_limit: 5.0``, so the shared
    identity projection normalizes integral floats to integers.
    """
    if isinstance(value, float) and value.is_integer() and abs(value) <= 2**53:
        return int(value)
    if isinstance(value, list):
        return [_canonical_numbers(entry) for entry in value]
    if isinstance(value, dict):
        return {key: _canonical_numbers(entry) for key, entry in value.items()}
    return value


def canonical_json(value: object) -> str:
    """Deterministic JSON shared with the browser identity projection."""
    return json.dumps(
        _canonical_numbers(value),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64url(value: str, *, expected_length: int | None = None) -> bytes:
    if not value or any(
        character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        for character in value
    ):
        raise GrantError("Offline authorization is malformed")
    padding = "=" * (-len(value) % 4)
    try:
        data = base64.urlsafe_b64decode(value + padding)
    except (ValueError, TypeError) as error:
        raise GrantError("Offline authorization is malformed") from error
    if expected_length is not None and len(data) != expected_length:
        raise GrantError("Offline authorization is malformed")
    return data


def key_id(public_key: ec.EllipticCurvePublicKey) -> str:
    """Stable identifier derived from the public key, never from the private key."""
    der = public_key.public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return _b64url(hashlib.sha256(der).digest())


def public_jwk(public_key: ec.EllipticCurvePublicKey) -> dict:
    numbers = public_key.public_numbers()
    return {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64url(numbers.x.to_bytes(32, "big")),
        "y": _b64url(numbers.y.to_bytes(32, "big")),
        "ext": True,
        "key_ops": ["verify"],
    }


def encode_signature(payload: Mapping[str, object], key: ec.EllipticCurvePrivateKey) -> str:
    """Sign the canonical payload and return a raw IEEE-P1363 r||s signature."""
    der = key.sign(canonical_json(payload).encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return _b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def signature_valid(
    payload: Mapping[str, object],
    signature: str,
    public_key: ec.EllipticCurvePublicKey,
) -> bool:
    raw = _unb64url(signature, expected_length=SIGNATURE_BYTES)
    r = int.from_bytes(raw[:32], "big")
    s = int.from_bytes(raw[32:], "big")
    try:
        public_key.verify(
            encode_dss_signature(r, s),
            canonical_json(payload).encode("utf-8"),
            ec.ECDSA(hashes.SHA256()),
        )
    except InvalidSignature:
        return False
    return True


def context_identity(payload: Mapping[str, object]) -> str:
    """Content identity of the canonical analysis context the grant authorizes.

    Only rule-relevant identity is included: the ordered position keys, the
    canonical advisor projection (effective settings, revision and seed policy)
    and the game seed identity. Serialized boards and repetition histories are
    not needed to bind the grant to the context and stay out of the token.
    """
    return hashlib.sha256(
        canonical_json(
            {
                "schema": 2,
                "game_id": payload["game_id"],
                "game_version": payload["game_version"],
                "ruleset": payload["ruleset"],
                "advisor_revision": payload["advisor_revision"],
                "seed": payload.get("seed"),
                "advisor": payload.get("advisor"),
                "position_keys": payload["position_keys"],
            }
        ).encode("utf-8")
    ).hexdigest()


def _load_private(path: Path) -> ec.EllipticCurvePrivateKey | None:
    try:
        value = path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError as error:
        raise GrantError(
            "The analysis grant key is unreadable", code="offline_grant_unavailable"
        ) from error
    try:
        key = serialization.load_pem_private_key(value, password=None)
    except (ValueError, TypeError) as error:
        raise GrantError(
            "The analysis grant key is malformed", code="offline_grant_unavailable"
        ) from error
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise GrantError(
            "The analysis grant key uses an unsupported curve",
            code="offline_grant_unavailable",
        )
    return key


def _create_private(path: Path) -> ec.EllipticCurvePrivateKey:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.parent.chmod(0o700)
    except OSError:
        pass
    created = ec.generate_private_key(CURVE)
    pem = created.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        # Another worker won the race; use the complete key it wrote.
        raced = _load_private(path)
        if raced is None:
            raise GrantError(
                "The analysis grant key is unreadable",
                code="offline_grant_unavailable",
            ) from None
        return raced
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(pem)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as error:
        raise GrantError(
            "The analysis grant key could not be stored",
            code="offline_grant_unavailable",
        ) from error
    return created


def load_or_create_key(root: Path) -> ec.EllipticCurvePrivateKey:
    """Load the current signing key, creating it once with restrictive mode.

    The key lives in the persistent data root, never in a release directory, so
    package upgrades and rollbacks keep outstanding offline authorization valid
    until its configured expiry. It is not an authentication credential and is
    never exposed by the API.
    """
    path = root / "secrets" / KEY_FILE
    current = _load_private(path)
    if current is not None:
        return current
    return _create_private(path)


@dataclass(frozen=True)
class GrantAuthority:
    current: ec.EllipticCurvePrivateKey
    previous: ec.EllipticCurvePrivateKey | None
    offline_seconds: int

    @classmethod
    def open(cls, root: Path, offline_seconds: int) -> "GrantAuthority":
        return cls(
            load_or_create_key(root),
            _load_private(root / "secrets" / PREVIOUS_KEY_FILE),
            offline_seconds,
        )

    @property
    def current_key_id(self) -> str:
        return key_id(self.current.public_key())

    def public_keys(self) -> list[dict]:
        """Public verification keys, current first.

        Rotation keeps the previous key published until its grants expire. A
        browser pins whichever key id signed its grant during the authenticated
        online response; an unknown key id fails closed.
        """
        keys = [
            {
                "key_id": self.current_key_id,
                "current": True,
                "jwk": public_jwk(self.current.public_key()),
            }
        ]
        if self.previous is not None:
            previous_id = key_id(self.previous.public_key())
            if previous_id != keys[0]["key_id"]:
                keys.append(
                    {
                        "key_id": previous_id,
                        "current": False,
                        "jwk": public_jwk(self.previous.public_key()),
                    }
                )
        return keys

    def _verification_key(self, identifier: object) -> ec.EllipticCurvePublicKey | None:
        if not isinstance(identifier, str):
            return None
        for private in (self.current, self.previous):
            if private is not None and key_id(private.public_key()) == identifier:
                return private.public_key()
        return None

    def issue(self, payload: Mapping[str, object], *, issued_at: float | None = None) -> dict:
        """Sign one grant. ``issued_at`` must be genuine server time."""
        if not 60 <= self.offline_seconds <= 3600:
            raise GrantError("Offline authorization window is invalid")
        issued = int(issued_at if issued_at is not None else time.time())
        body = {
            "schema": SCHEMA,
            "key_id": self.current_key_id,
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
        return {
            "v": ENVELOPE_SCHEMA,
            "payload": body,
            "sig": encode_signature(body, self.current),
        }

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
        if not isinstance(payload, dict) or not isinstance(signature, str):
            raise GrantError("Offline authorization is malformed")
        if len(canonical_json(token)) > MAX_TOKEN_LENGTH:
            raise GrantError("Offline authorization is malformed")
        public_key = self._verification_key(payload.get("key_id"))
        if public_key is None:
            raise GrantError(
                "Offline authorization uses an unknown signing key",
                code="offline_grant_key_unknown",
            )
        if not signature_valid(payload, signature, public_key):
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
        if payload.get("base_path") not in {"/games", "/history/online"}:
            raise GrantError("Offline authorization is incomplete")
        if not isinstance(payload.get("nonce"), str) or len(payload["nonce"]) < 16:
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
            or not isinstance(model.get("ruleset"), str)
            or not isinstance(model.get("board_size"), int)
        ):
            raise GrantError("Offline model authorization is incomplete")
        return payload


def advisor_identity(advisor: Mapping[str, object] | None) -> dict | None:
    """Canonical advisor/effective-settings projection bound into the grant.

    Display names are excluded because they are presentation, not execution
    identity, and would otherwise make the cross-language hash depend on
    locale-specific escaping. The projection is deliberately closed: the
    browser recomputes exactly these fields from the canonical context.
    """
    if advisor is None:
        return None
    return {
        "profile_id": advisor.get("profile_id"),
        "requested_config": advisor.get("requested_config"),
        "effective_config": advisor.get("effective_config"),
        "time_limit": advisor.get("time_limit"),
        "show_win_chances": advisor.get("show_win_chances"),
        "revision": advisor.get("revision"),
        "seed_with_ply": advisor.get("seed_with_ply"),
    }
