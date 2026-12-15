# Security implementation

[Development index](README.md) · [Security administration](../administration/security.md) · [API](api/README.md)

This page describes the implemented security boundary. Operational configuration
and incident handling are in [administration security](../administration/security.md).

## Accounts and sessions

- Passwords use the project's password policy and a memory-hard hash. No default
  account or password exists; administrators are created locally.
- Browser sessions use HttpOnly cookies with an expiry (`HNEFATAFL_SESSION_SECONDS`
  default 43200). Session state is server-owned and can be revoked.
- Unsafe browser requests require the session CSRF token and an allowed `Origin`.
  Worker requests use a scoped bearer token instead.
- Routes marked `public` require no session. They are limited to account entry and
  recovery (login; registration availability and registration; email verification
  and resend; password reset), `/api/health`, and public spectator reads. The
  classification is route-level, not a guarantee of availability: registration and
  mail delivery are off by default and require deployment configuration, including
  a usable SMTP setup for mail-dependent actions. The
  [API reference](api/README.md#accounts-profiles-and-security) and
  [permission inventory](../API_PERMISSIONS.json) are canonical; this page does not
  repeat the endpoint list.

## Permissions and ownership

Every registered route has a permission in `docs/API_PERMISSIONS.json`:
`public`, `session`, `accounts`, `profile`, `play`, `training`, `models`,
`tournaments` or `worker`. `tests/test_security.py` derives the matrix from the real
route table, so a new route without a permission fails the test.

Route permission is not sufficient by itself. Game, job, model, worker, tournament
and analysis resources are resolved through owned IDs; clients cannot supply
filesystem paths. Administrators may read all data where the API explicitly grants
`accounts`; ordinary accounts cannot read another account's private records.

## Tokens and account changes

- Email verification and password-reset tokens are single-use, expiring and stored
  hashed. Only the newest link works. Consumption and the account mutation commit
  in one transaction.
- Account identity is the immutable authorization key. Display names are editable,
  non-unique presentation data and never establish ownership.
- Profile publication is per optional field. Clearing a field withdraws its public
  value; private birth dates never enter public responses.
- Account switches, logout, permission changes and revocation invalidate dependent
  browser state. A background response from an older session cannot replace newer
  game state.

## Browser analysis boundary

Browser-local analysis is opt-in and deployment-controlled. When enabled, the
server delivers a pinned, digest-verified runtime and validated published model
artifacts. It adds only `script-src 'self' 'wasm-unsafe-eval'` and
`worker-src 'self'` to the CSP; it does not enable broad eval, inline scripts,
wildcard workers or cross-origin scripts. Disabled deployments keep the previous
strict policy byte-for-byte. Published models are explicit administrator actions;
invalid or unvalidated artifacts are rejected. See
[browser analysis](browser-analysis.md).

## Offline authorization

Offline execution requires a server-issued grant in addition to verified cached
bytes. The grant is signed with ECDSA P-256 / SHA-256. Private signing material
stays on the server in the data root
(`secrets/analysis-grant-key.pem`, mode 0600; an optional
`analysis-grant-key.previous.pem` keeps grants verifiable during rotation). The
grant binds the account, game/replay, game version, ruleset, advisor revision,
canonical context identity (ordered position identities, effective advisor
settings and seed identity), execution policy, runtime identity and, for neural
search, the exact publication and artifact digest. The issuance endpoint is an
authenticated read-only context reconstruction; it schedules no analysis
computation.

Public verification keys are pinned from an authenticated online response
(`POST /api/browser-analysis/offline-grant` returns the current keys and
`GET /api/browser-analysis/offline-grant/keys` exposes them for rotation). A
disconnected browser verifies the persisted signature with a pinned key id. A
public key supplied next to a modified grant is never trusted by itself, and an
unknown key id fails closed. Payload canonicalization is shared with the Python
issuer, and shared fixtures cover both implementations.

Guarantees against ordinary application misuse:

- Cached runtime, model, context or grant data never authorizes use by itself.
- Browser restart, cache verification, reading a context/model, completing a
  search or repeated offline use never renews the authorization window.
- Logout, account changes and known server denials clear that account's persisted
  grants and contexts even when no runtime exists in the tab. Cross-tab
  invalidation is ordered by a persisted authorization epoch and is idempotent:
  consuming another tab's committed event does not advance the epoch or
  rebroadcast, and a delayed obsolete write cannot resurrect authorization.
  Known grant denials are security boundaries, not optional readiness failures.
- Expired, tampered-structure, forged-signature, wrong-account, wrong-context,
  wrong-runtime, wrong-advisor-settings or wrong-model grants fail closed. A
  detected backward clock jump requires online revalidation.
- The service worker never caches `/api/` responses, credentials, CSRF tokens or
  gameplay mutations. It serves only allowlisted runtime URLs with correct MIME
  types and requires the trusted manifest pin inventory for cached and network
  delivery; missing/wrong pins and self-consistent substituted bytes fail closed.
  Readiness is confirmed only after every mandatory resource was stored/pinned.
  Registration/caches are bound to the application build, only its own controller
  is accepted, updates wait for older tabs, and an offline shell is served only
  with the original CSP/security headers.
- Runtime resources are retained in a bounded Cache Storage identity set; model
  bytes, contexts and grants are separately bounded. Storage pressure degrades to
  online analysis rather than silently claiming offline readiness.

Limitations against a determined user controlling the browser, extensions, storage
and system clock: offline expiry cannot be made tamper-proof; a disconnected
browser cannot discover a new remote revocation, and cached engine/model bytes
cannot be un-distributed. The signature proves that the deployment issued the
grant, not that a disconnected browser is up to date. Current permissions are
re-established on the next successful online revalidation. These limitations are
not a claim that client-side analysis is authoritative gameplay evidence.

A complete browser restart without network access may enter a narrowly scoped
recovery surface. It restores only the newest previously authorized account and
prepared replay context; it is not an authenticated session, exposes no unrelated
account data, permits no account switching and performs no gameplay mutation.
Reconnection returns to normal authentication and revalidation.

## Explicit exceptions and tests

The security matrix covers every registered API route. Intentional exceptions are
listed in [security administration](../administration/security.md#dependency-audit).
Dependency-audit exceptions live in
`frontend/security/dependency-audit-exceptions.json` and currently contain none.
Do not add a suppression, ignore list or route bypass without tests and documented
approval.
