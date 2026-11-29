# ADR 004: Persistent offline authorization and verified browser resources

**Status:** accepted for the Phase 6 offline work.

## Context

Phase 5 supported warm offline execution only while an initialized runtime and an
in-memory lease survived. Cached bytes are client-controlled and cannot by
themselves prove that a deployment still permits analysis for a particular account,
game, advisor revision, runtime or published model. Browser restart, storage
eviction and reconnection therefore need a restart-safe authorization artifact and
an explicit trust boundary.

## Decision

- Offline execution requires both verified persistent resources and a
  server-issued grant. Neither alone authorizes a search.
- The deployment issues a bounded grant from a genuine authenticated online
  request. Issuance reconstructs the already-authorized canonical context but
  schedules no analysis computation. There is still no player-selectable execution
  mode or provider.
- The grant binds account, game/replay, game version, ruleset, advisor revision,
  canonical context identity, execution-policy projection, runtime identity and,
  for neural search, publication/artifact identity, plus immutable server issuance
  and expiry times.
- The grant is HMAC-SHA256 signed with an installation key stored once in the
  persistent data root with restrictive permissions. The key is never delivered to
  the browser.
- Offline client verification is structural and binding-based, with conservative
  persisted clock evidence. Cryptographic authenticity and current permissions are
  re-established only by a successful online revalidation. The documentation
  states both the guarantees against ordinary application misuse and the
  limitations against a determined user controlling storage and the clock.
- Verified runtime assets are persisted in Cache Storage and re-verified before
  use. A narrowly scoped service worker may serve only those immutable runtime
  URLs, a cached application shell for offline navigations and same-origin build
  assets; it never caches API responses, credentials or gameplay mutations.
- Reading, restarting, verifying or reusing cached resources never extends an
  authorization period. Logout, account changes and known denials clear the
  account's persisted grants and contexts.
- Phase 6 does not introduce a separate browser-analysis page. Full offline
  application startup, offline login and queued gameplay mutations remain out of
  scope.

## Consequences

- Cold offline execution and browser-restart recovery become possible without
  server computation, while the deployment keeps final authority.
- The installation gains one secret file and browser-side cache budgets that must
  be documented, backed up and bounded.
- A disconnected browser cannot discover new remote revocations, and offline
  expiry is not tamper-proof against a user who controls the clock. These are
  documented limitations, not acceptance claims.
- Physical-device, cold-offline, storage-pressure, sustained-memory and
  distribution-licensing evidence remain Phase 6/7 gates. Merged code is not
  production acceptance.

## Revisit

Revisit if a hardware-backed or asymmetric verification mechanism becomes
available, if the service worker must broaden its scope, or if a future phase
introduces a minimal restarted-browser recovery surface. Such a change must
preserve ADR 002 and this grant/resource separation.
