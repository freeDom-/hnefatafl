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

- Offline execution requires both verified persistent resources and a server-issued
  grant. Neither alone authorizes a search.
- The deployment issues a bounded grant from a genuine authenticated online
  request. Issuance reconstructs the already-authorized canonical context but
  schedules no analysis computation. There is still no player-selectable execution
  mode or provider.
- The grant binds account, game/replay, game version, ruleset, advisor revision,
  canonical context identity (ordered position identities, the effective advisor
  projection and seed identity), execution-policy projection, runtime identity and,
  for neural search, publication/artifact identity, plus immutable server issuance
  and expiry times.
- The grant is signed with an installation ECDSA P-256 key over a strict canonical
  JSON payload (`r||s`, SHA-256). Private signing material stays in
  `secrets/analysis-grant-key.pem` (mode 0600) and never leaves the server. Public
  verification keys are delivered only from an authenticated online response with
  a stable key id derived from the public key. The browser pins that key and
  verifies the persisted grant after a restart; a key presented alongside a
  modified grant is not a trust anchor and an unknown key id fails closed.
- Key rotation is a documented operator action: move the current PEM to
  `analysis-grant-key.previous.pem`, restart (a new current key is created), and
  keep the previous key published until its grants expire. Rollback restores both
  PEM files from the data-root backup. Losing the key invalidates outstanding
  grants and requires online revalidation.
- Verified runtime assets are persisted in Cache Storage and re-verified before
  use. The analysis service worker serves only allowlisted, correctly typed
  runtime URLs (JavaScript, WASM, JSON, Python, archives). Executable delivery
  requires the trusted manifest pin inventory published with an acknowledgment
  before downloads; a missing or wrong pin, or bytes whose self-described digest
  was modified together with the bytes, fails closed. Classical and neural
  inventories are merged, and only a genuine online availability response may
  publish pins. The worker re-attaches the original CSP and security headers to a
  cached application-shell response. It never caches API responses, credentials,
  CSRF tokens, private HTML or gameplay mutations.
- Runtime and recovery readiness is confirmed only after every mandatory resource
  was stored and pinned. A manifest, grant or attempted write is not readiness.
  Shell inventory is bounded and the active runtime identity is protected.
- The worker registration and shell cache are bound to the content-hashed
  application build. Only a controller with the matching analysis script and build
  is accepted; updates wait while older tabs may still depend on previous
  resources, and retirement removes only this application's registration/caches.
- Reading, restarting, verifying or reusing cached resources never extends an
  authorization period. Expiry is enforced with monotonic deadlines derived from
  the immutable wall-clock expiry; cache access, runtime initialization and
  completed searches never renew it.
- Logout, account transitions, policy changes and known denials clear the
  account's persisted grants and contexts through a transactional authorization
  epoch. A delayed obsolete write commits only if its captured epoch is still
  current. Cross-tab invalidation distinguishes originating/committing an event
  from consuming another tab's already committed event: consuming does not
  advance the epoch or rebroadcast. Duplicate and older events are ignored, and
  one logical invalidation advances the epoch once.
- Local execution takes a durable per-position claim under the same cross-tab lock
  used by server-fallback receipt reservation, so a second tab or restarted
  browser cannot start equivalent work while an outstanding receipt exists.
  Conflicting fallback admission fails safely; claims expire and are never
  retirement evidence. The recovery surface rechecks persisted ownership after
  subscription and clears visible content on expiry/revocation. It is route/account scoped,
  validates persisted context, and closes the visible replay/results on expiry or
  cross-tab revocation. Exact absolute deadline and applied-clock honesty are
  preserved; any detectable backward clock movement requires online revalidation.
- Phase 6 does not introduce a general browser-analysis page. A narrow
  restarted-browser recovery entry restores only the newest authorized prepared
  replay context; full offline application startup, offline login and queued
  gameplay mutations remain out of scope.

## Consequences

- Cold offline execution and browser-restart recovery become possible without
  server computation, while the deployment keeps final authority.
- The installation gains one private key file, one optional rotation file and
  browser-side cache budgets that must be documented, backed up and bounded.
- A disconnected browser cannot discover new remote revocations, and offline
  expiry is not tamper-proof against a user who controls the clock. The signature
  proves deployment issuance, not current permission. These are documented
  limitations, not acceptance claims.
- Physical-device, storage-pressure, sustained-memory and distribution-licensing
  evidence remain Phase 6/7 gates. Merged code is not production acceptance.

## Revisit

Revisit if a hardware-backed verifier becomes available, if the service worker
must broaden its scope, or if a future phase introduces a fuller offline
application surface. Such a change must preserve ADR 002 and this
grant/resource separation.
