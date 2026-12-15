# Browser-local analysis architecture

[Development index](README.md) · [Active roadmap](roadmap/browser-analysis.md) · [Analysis](analysis.md)

Browser-local analysis executes the existing Python rules/search in a pinned Pyodide
worker and the trained policy/value network through a validated ONNX artifact in ORT
Web. It does not add a second rules/search implementation.

## Components

- Pinned, digest-verified runtime and model artifacts served from the application
  origin; no CDN at runtime.
- A Pyodide search worker that advances the existing MCTS generator one slice at a
  time.
- An independent ORT Web inference worker for single/batched WASM (and
  evidence-gated WebGPU) inference.
- A coordinator that owns request identity, generations, cancellation, deadlines,
  provider evidence and fallback.
- Deployment policy (`browser_only`, `browser_preferred`, `server_only`, `disabled`)
  resolved at startup; no player provider selector.

## Security and publication

Only administrator-authorized, validated ONNX exports can be published. Artifacts are
immutable and digest-addressed; model/reference/runtime identities are pinned.
The CSP changes only when delivery is enabled (`script-src 'self' 'wasm-unsafe-eval'`,
`worker-src 'self'`). Disabled deployments keep the strict policy unchanged.

## Persistent offline resources (Phase 6)

Browser-restart recovery uses four separate stores, each with an explicit budget:

| Store | Contents | Budget / rule |
| --- | --- | --- |
| Cache Storage `hnefatafl-analysis-runtime-v1` | Verified runtime bytes keyed by immutable runtime URL | Entire pinned runtime; delivery re-verifies every byte against the pinned digest and size, and an entry whose recorded self-digest contradicts the manifest is never treated as ready |
| IndexedDB `artifacts` | Published ONNX bytes | 96 MiB / 4 entries (`ArtifactCache`) |
| IndexedDB `contexts` | Canonical serialized positions for authorized games | 64 entries / 8 MiB, account scoped |
| IndexedDB `grants` | Server-issued offline grants and their bindings | 64 entries / 256 KiB, account scoped |
| IndexedDB `metadata` | Last verified runtime availability/manifest and per-account published-model catalogue | Replaced atomically; bounded catalogues |

Runtime assets are never duplicated into IndexedDB: Pyodide resolves its internal
assets by URL and executing stored bytes would require blob workers and a broader
CSP. The service worker answers only allowlisted `/browser-analysis/runtime/`
requests from the verified bucket, a cached application shell for navigations and
same-origin build assets network-first with a fallback. It never intercepts
`/api/`, session cookies, CSRF tokens, private HTML or gameplay mutations, and it
is registered only when browser execution is actually used. A disabled deployment
never registers or populates it.

Delivered runtime responses carry their real MIME type (ES modules and workers
`text/javascript`, WebAssembly `application/wasm`, Python `text/x-python`, JSON and
archives respectively); a stored entry with a wrong or binary type is repaired or
deleted before execution. The application publishes the trusted manifest pin
inventory with an acknowledgment before downloading, and the worker checks it for
cached and network delivery. Missing/wrong pins and bytes whose self-described
digest was changed with the bytes fail closed; classical and neural inventories
merge. The cached shell response re-attaches the original CSP and security
headers; a shell captured without a policy is not served offline. Registration and
shell caches are bound to the application build; the worker accepts only its own
matching controller, leaves updates waiting while older tabs may still use the
previous build, bounds retained shell inventories and scopes retirement to its own
registration. The [deployment shell capability](deployment.md#browser-analysis-offline-resources-and-rollback)
binds installation and retirement to the online deployment.
The recovery inventory is limited to 256 entries at generation,
transport, validation, persistence and worker admission; an oversized or
incomplete inventory is rejected rather than truncated. Mandatory recovery
resources are published only after a build-bound write/read-back acknowledgment.
Eviction accounts for actual cached body bytes, not an absent or
transport-encoded `Content-Length`. An unrelated controller leaves execution on
the verified online-only path: it never establishes persistent offline readiness,
and the analysis worker is never replaced or unregistered.

An online analysis request checks shell control once. When a previous build
still controls the tab, the browser registers the update and continues local
analysis with verified runtime delivery. It leaves the update waiting and
makes no recovery claim for the new build. Close all tabs for this origin
and reopen the application online to let the replacement take control.

Grant issuance and periodic repair share one recovery pass per request.
The page fetches only assets missing from the current build’s shell cache.
The worker checks the full mandatory inventory under the admission lock and
acknowledges its publication. The page checks the cache again after loading
the recovery modules and verifies that the controller and storage generation
still match before saving readiness. A cancelled position request leaves the
next position eligible to finish a due repair without renewing the grant.
Cold offline starts continue to require a compatible shell and a valid signed
grant.

### Runtime preparation lifecycle

`missing` → `preparing` → `downloading` / `verifying` → `complete` (verified
inventory for one immutable runtime identity) → `active`. A previous complete
runtime remains usable until its replacement is safely available; assets from
different runtime identities are never mixed. An interrupted transfer, cache
admission or verification never publishes readiness. Online initialization reuses
already verified entries instead of downloading them again; offline
initialization reuses only them and reports a precise missing/corrupt-resource
error instead of touching the network. A durable readiness record is written only
after a full size, digest and MIME verification for the current runtime identity,
build and storage generation. A new runtime instance (for example after logout
and fresh authorization) satisfies readiness from that record plus the exact size
and recorded self-digest metadata instead of re-reading and re-hashing identical
cached bytes; the delivery worker still verifies every delivered byte against the
durable pins, so executable integrity has one cryptographic boundary per
delivery rather than an additional page-side pre-hash. A stale generation,
different build, missing size/digest contradiction, or an unavailable service
worker takes the full verification path. Aggregate runtime-cache admission reserves
only the bytes that are not already verified, evicts non-active identities under a
shared lock and never evicts the active identity. A group verified online-only can
later be promoted to persistent readiness only after every required resource is
re-verified, the compatible worker acknowledges the full pin inventory, and the
readiness write itself succeeds; missing resources are downloaded through the same
verified delivery path. Failed writes do not advance in-memory readiness and can
be retried.

Shield bearer, Shield maiden, Jarl and Seer share the model-free Python worker.
The worker checks the explicit algorithm, settings and position identity. Seer
uses up to 5,000 iterations within the classical five-second budget. Suggestions
always use temperature zero as in `analyze_position`. Neural MCTS keeps its own
4,096-simulation and ten-second limits. A WebGPU adapter or session allocation
failure before search allows a local WASM retry with the same model and budget.
Model and grant checks still apply to that attempt. Neural search additionally
needs the verified ONNX artifact and ORT inference assets. Model bytes may remain
cached after authorization expires but never authorize use by themselves.

### Startup entry decision

Application startup is one bounded decision: authentication pending, genuine
online success, explicit denial, transport unavailable, valid offline recovery,
no eligible recovery, or reconnection. The login form is not rendered while the
recovery decision is still in flight, so an origin failure cannot expose a
transient ordinary-login entry. Only genuine network/status-0 or a bounded abort
may attempt recovery; HTTP errors and malformed successful responses remain
ordinary failures. Deferred recovery rechecks the session generation before
applying state, and reconnection always returns to ordinary authentication.

### Cross-tab execution compatibility

Server-capable browser execution requires the per-position Web Lock and accessible
retirement persistence. When Web Locks are unavailable, local analysis is admitted
only under deployment policy `browser_only`, where no server fallback can overlap;
`browser_preferred` fails safely rather than treating missing coordination or
storage as proof that server work retired. There is no heartbeat, timeout or
localStorage-only ownership substitute.

## Offline authorization and context identity

`POST /api/browser-analysis/offline-grant` is an authenticated, read-only context
reconstruction. It schedules no search and is therefore not server analysis
computation. Its signed payload binds:

- account, game/replay and base path;
- game version, ruleset and move advisor revision;
- a SHA-256 over the ordered canonical position keys (not boards/histories);
- the execution-policy projection and runtime identity;
- the publication and artifact digest for neural search;
- genuine server issuance time and immutable expiry.

The token is signed with ECDSA P-256 / SHA-256. Private signing material stays in
the data root (`secrets/analysis-grant-key.pem`, mode 0600); an optional
`analysis-grant-key.previous.pem` keeps rotating grants verifiable until they
expire. Public keys are pinned from the authenticated issuance response and used
to verify the persisted signature after a restart; a key supplied with a modified
grant is never trusted by itself, and an unknown key id fails closed. The signed
payload is strict canonical JSON shared with the Python issuer, and shared
fixtures exercise both implementations. Logout, account changes, policy changes
and known revocation clear that account's persisted grants and contexts through a
transactional authorization epoch; a delayed obsolete write cannot commit.
Invalidation has one ingestion path that deduplicates and delivers each accepted
event to every subscriber (visible recovery and execution integration together);
consuming another tab's committed event only clears local state. Known grant
denials stop obsolete work and revoke affected persistent authorization instead of
being swallowed as optional readiness. Offline recovery also checks equivalent
outstanding server-fallback receipts and will not start overlapping local work.
Reading a cached grant, model, context or runtime never renews authorization. Expiry uses
`HNEFATAFL_ANALYSIS_OFFLINE_SECONDS` (default 900, minimum 60, maximum 3,600) and
conservative persisted clock evidence; a backward clock jump makes expiry
unreliable and requires online revalidation. The wall-clock expiry is converted
once to a monotonic deadline, so cache access, clock changes and runtime restart
cannot extend it. Reconnection returns the runtime to the online lifecycle and
restores normal catalogue retrieval and downloading.

The exact guarantees against ordinary application misuse, and the limitations
against a determined user controlling storage and the system clock, are recorded
in [security](security.md#offline-authorization).

## Sustained-resource observation

Sustained-memory probes observe the production application from outside; none of
the instrumentation ships in the bundle. Beyond per-process RSS and the page heap,
the diagnostic profile attributes renderer memory through Linux `smaps` mapping
groups (for example `[anon:partition_alloc]` and `[anon:v8]`), DOM counters and
per-worker JS heaps. Those per-sample diagnostic reads are not part of the
acceptance sampler, which keeps the one-second cadence.

Live WebAssembly capacity is read from a passive tracker installed in each
analysis realm. New page targets are paused at browser level until the observer
handles them; worker auto-attach is enabled for the page session while it is
still paused and only then is the page resumed, so a worker created by the
page's first script is paused before execution. If auto-attach could not be
enabled the page is still resumed (the observation is then incomplete rather than
blocking the application). Dedicated and
shared workers (including nested ones) are paused before their first script,
instrumented with a `WebAssembly.Memory`/`Instance` wrapper, a unique install
token and a DevTools binding, and then resumed. Every install attempt records its
session and whether it ran paused, and a realm counts as pre-execution
instrumented only when a paused attempt's own token is present in the live
realm. A duplicate attachment never promotes a target because another session
was paused, and a failed or legacy first install stays unavailable. A live
analysis worker that was not attached, a page/worker auto-attach failure, or a
tracker that disappeared from a live realm (execution-context replacement) makes
the observation explicitly incomplete. A failed late install is retried a
bounded number of times; a genuinely dead realm still reports incomplete and is
never counted as observed. A target attached during teardown can therefore only
affect the samples in which it is still live. An empty observation is never reported as
zero unless the page reports no active analysis workers and the observer
previously saw an analysis realm. Service workers are instrumented after
attaching because a paused service worker cannot be evaluated; they are reported
but never required for completeness and never host an analysis runtime.

Accounting rules: independent memories are counted once per live instance even
when capacities match; module-exported memories are tracked under any export
name and for direct instance construction; tracking is bounded with an explicit
truncation result. Shared memories are de-duplicated inside a realm, but their
identity across realms cannot be proven from equal capacity, renderer identity or
allocation source. Shared capacity is therefore exact only when each observed
shared allocation is the sole one for a known renderer process; otherwise it is
reported as ambiguous, and the exact total is withheld instead of under-counted.
Renderer process identifiers are attributed lazily, only after shared memory
appears, so the pinned non-shared configuration pays no attribution cost.

Realm reports are pushed on a short heartbeat and immediately after
`memory.grow`, and capacity is sampled without blocking the acceptance loop; a
busy synchronous search delays the next heartbeat, so each sample records the
report age and age beyond a bounded limit is unavailable. The acceptance sampler
declares a capacity budget and evaluates the measured total; diagnostics add
allocation sampling, PSS and `smaps` groups that are never enabled in the
acceptance windows.

### Completed online replay verification

Use the disposable fixture builder with `--online-players` and run
`scripts/verify_browser_analysis_storage.mjs` with `--groups completed-online`.
This group owns the loopback server and runs alone. Two verified participants
play and complete an online game. A spectator and an unrelated account test
the authorization boundary. After preparing a signed review in the Hall of
records, the probe stops the server and restarts Chromium with the same profile.
It checks both directions of navigation, board hints, estimates, expired
authorization on focus and denial after reload. Only the disposable launcher
enables online play for this probe.

## Sustained-memory acceptance model

Two evaluators run over identical sustained-probe samples. The legacy schema-3
validator in `spikes/browser_offline/memory_validation.py` remains authoritative:
it declares absolute RSS/heap/cache budgets and rejects growth from the first
post-warmup sample to the peak. The Phase 6 probes also emit a non-authoritative
multidimensional evaluation (`spikes/browser_offline/memory_acceptance_v2.py`,
profile `phase6-memory-2` v2) that separates:

- **absolute peak** process-tree RSS against the shipped 2,048 MiB budget;
- **transient reconstruction** per lifecycle transition, measured from a stable
  30-second pre-transition median through the next transition or workload end.
  Duration runs from the first observation above the band until the start of
  the final confirmed recovery. An unresolved duration cannot pass.
- **settling time** back to a declared stable envelope (warmup median +10%),
  requiring a continuous 20-second hold after transition completion and the
  last excursion. A gap over five seconds restarts the hold. Deadlines run
  from completion for 90 seconds in preserved documents and 240 seconds after
  restart. Interrupted observation without a confirmed hold is incomplete.
- **steady growth** between matched one-minute windows, one early (before the first transition) and a
  second after final recovery, including medians, P95 and
  a least-squares slope;
- **excess memory-time**: the integral of RSS above the envelope in MB-seconds,
  with missing sampling intervals reported explicitly and excluded from the
  integral rather than treated as zero;
- **post-disposal retention** measured separately from ownership. Seven readings
  over 30 seconds measure process-tree RSS and the surviving page heap after
  disposal and before diagnostic GC. The median of the final three is compared
  with the baseline. Missing observations remain unavailable. Runtime workers,
  leases, sessions, transfers, reservations, admissions and cache work must settle.
- **WASM capacity** with the existing independent/conservative shared accounting
  and coverage requirement;
- **productive work** with all eight successful lifecycle transitions, all four
  workload inputs at the original strength, progress across both halves, zero
  unexpected failures and zero optional server computation. The evaluator
  checks application and distribution identity, browser, runtime, model and
  probe provenance and reuses the established coverage and budget checks.

The proposed profile is declared before evaluation and is not derived from the
lowest passing run. It is non-authoritative until the project owner approves it;
the probe records both results and the legacy result is unchanged. The full
threshold table, historical calibration and final measurements are in the
[evaluation record](../evaluation/browser-analysis/README.md#s3--multidimensional-memory-acceptance-non-authoritative).

## Platform compatibility and degradation

Browser analysis is validated on desktop Chromium. Other engines and physical
devices are listed with their exact missing prerequisites in the
[platform runbook](../evaluation/browser-analysis/platform-validation-phase6.md);
they are not claimed as validated, and mobile memory observations are never
reported as desktop RSS results. Capability detection already fails closed with
`capability-missing`, uses only the existing optional fallback where policy
allows it, and exposes the documented browser-only limitations. No device-specific
production change was introduced without device evidence; the existing resource
budgets, cancellation and fallback behavior remain the degradation mechanism.

## Upgrade and rollback contract

The supported upgrade/rollback contract is a published stable release installed
through the updater, with a full pre-upgrade data/config snapshot and snapshot
restoration for rollback. Phase 6 does not introduce a reverse database
migration. Browser state is handled separately: a new build gets its own worker,
caches and readiness namespace, the previous worker retires after its clients
leave, obsolete caches are retired under the storage policy, and unrelated
browser resources are preserved. The standalone two-build probe validates that
browser-profile contract against the genuine Phase 5 release; the native
updater/snapshot rollback remains an open gate because no Phase 6 stable release
is authorized yet. The executable procedure is in
[platform-validation-phase6.md](../evaluation/browser-analysis/platform-validation-phase6.md#genuine-native-deployment-rollback).

## Readiness state model and invariants (Phase 6)

Readiness is derived durable state, never authorization. The following
identities, revisions and ownership rules bound it.

| Concept | Invariant |
| --- | --- |
| Runtime identity | Every pin, readiness record, marker and delivery decision is bound to the exact manifest `runtimeId`. A record for another runtime identity never authorizes delivery or offline readiness. |
| Application build identity | Pins and readiness are keyed by the content build identity. A build never reuses another build's readiness, and a worker only serves caches for its own build. |
| Storage generation | The `storage-policy` record carries a monotonic generation and a retired flag. Readiness records, markers and fallback deletions apply only to the active generation; records from a replaced generation are stale no-ops, and a retired generation fails closed. |
| Published readiness version | Monotonic per (build, runtime, group), written inside the same transaction as the readiness record, and strictly greater than the marker version it supersedes. Only the attempt that owns preparation may publish it. |
| Corruption-state revision | Monotonic per (runtime, group) inside the single bounded marker record. Every applicable corruption event increments it, even when the group is already invalid at the same readiness version; it is never decremented and never grows beyond one record per group. |
| Active verification attempt | Identified by its operation and its preparation token. It must observe the applicable marker state before reading any bytes, and it publishes conditionally on that observation. |
| Preparation ownership | The document holds one token per (runtime, group). Only the token holder releases ownership, so an overlapping or cancelled attempt cannot release a newer attempt's ownership. A deferred repair is bound to the runtime identity, group and storage generation it started in. |
| Persistent resource verification | Readiness is claimed only after every mandatory file passed size, digest and MIME verification and was admitted to persistent storage under the trusted pin. Historical reuse is not a new cryptographic verification. |
| In-memory readiness | Derived and non-authoritative. It is cleared on invalidation, disposal, cancellation, a superseded publication, or when the durable record is missing, invalid or unavailable. |
| Pending repair | Coalesced per (runtime, group, generation); at most one in flight per document; bounded stale-publication retries; offline starts never schedule one. |
| Storage retirement and reactivation | Retirement makes existing readiness, markers and deletions stale. Reactivation is a new generation; an old record can never become current again. |

Conversely, no readiness, marker or deletion operation is valid when the policy
is retired, the generation differs, or the record identity (build, runtime,
group) differs.

## Readiness invalidation and repair (Phase 6)

Persistent offline readiness is a claim about bytes that passed size, digest and
MIME verification under one runtime identity, build and storage generation. It is
not authorization by itself, and it is invalidated when delivery proves it wrong.

The delivery worker verifies every cached and network runtime byte against the
trusted pin before handing it to a parser, worker or WebAssembly loader. It never
deletes or rewrites Cache Storage in the fetch path: a preparation may hold the
runtime admission lock while it waits for that intercepted fetch, so a mutation
there could deadlock or remove newly repaired bytes based on a stale
verification. A cached rejection (`size-mismatch`, `digest-mismatch`,
`unreadable`, or a missing entry when a confirmed resource set existed for that
runtime identity, group and storage generation) instead records a durable
corruption marker and reports the runtime identity, path, expected digest/size,
build, storage generation and readiness version to controlled documents, bounded
per resource and reason. Invalidation does not depend on preparation scheduling:
a held or pending admission lock for an unrelated runtime identity, group or file
never suppresses it, and a missing entry during ordinary first-time preparation
is not corruption. The verified network fallback still runs, so online analysis
can complete with verified bytes.
Deletion and rewrite happen only inside `RuntimeAssetCache.prepare` under the
admission lock, where a fresh verification owns the exact bytes being replaced.
Normal first-time cache misses and misses during an in-progress preparation
(admission lock held or pending) are not corruption, and native
`CacheStorage.match()` returning `undefined` is handled explicitly.

Readiness is versioned rather than timestamped, and the corruption state has its
own monotonic revision. Each runtime group has at most one bounded marker
recording the readiness version observed at delivery, the storage generation and
a corruption-state revision. A readiness record is current only when it is
complete, bound to the active generation, not retired, and strictly newer than
any marker for that generation. A repeated rejection of the same group while it is
already invalid still increments the revision, so it supersedes a verification
attempt that started after the previous event; the readiness version alone would
not distinguish the two.

The marker is written before any notification and the notification throttle is
keyed by readiness version, so a known corruption is never left authoritatively
ready because a client missed a message or a document closed. The marker
transaction reports success only after it commits; a transient abort is retried
once. A stale observation (newer verified readiness, newer marker, replaced or
retired generation) is a terminal no-op: it is never retried, deletes nothing and
notifies nobody. If the marker still cannot be committed because of a genuine
persistence failure, the worker deletes the durable readiness record in a
separate transaction that re-checks the active generation, the exact record
identity and the observed version, so it can never remove newer verified
readiness or touch a newer generation. The same transaction replaces the group
marker with a compact deletion record and increments its revision. Subsequent
corrupt deliveries use the active generation’s last record or marker version
even when the group is already invalid. Where every persistence mechanism is
unavailable the guarantee is explicitly session-only: the worker refuses to
serve that resource from cache and each delivery re-verifies and rejects corrupt
bytes, so no unverified code executes and offline analysis fails at delivery, but
no durable state can be claimed.

A repair writes a new readiness version above the marker only if the attempt
observed both the marker version and revision before it read any bytes; a newer
applicable marker event during verification makes the publication stale and the
attempt is rejected with bounded online retries. Obsolete failures are ignored
by version and revision and cannot invalidate a newer repair. Historical
readiness reuse writes nothing and is reported as reused, so it never creates
evidence of a new verification; the historical shortcut re-reads durable
readiness after the metadata inspection so an invalidation committed during the
lookup is not ignored. Each preparation owns its group through publication and
the final durable lookup. Cancellation, disposal, a newer owner, a controller
change or a local invalidation during that lookup prevents local reuse.

A document still invalidates its in-memory verification and readiness for the
affected group, ignores notifications for another runtime identity, build or
controller generation, and performs fallback deletion only when the worker
reports a genuine persistence failure and only at or below the observed version
and active generation. A stale notification is a terminal no-op that leaves a
newer verified readiness in place. While it owns the group's verification it
defers a duplicate repair; its conditional publication rejects the attempt if an
applicable marker event arrived meanwhile. Offline it does not attempt a repair,
and the next offline start fails closed with a precise missing-resource error. Online it re-runs the existing
verified preparation and admission path and re-asserts readiness only after
persistence and an acknowledgement. A missing size or self-digest header is not
readiness evidence: it takes the full path, which re-verifies the bytes and
repairs the metadata.

## Admission error classification (S01)

`AnalysisUnavailable` is reserved for confirmed pre-admission rejection
(`analysis_admission_unavailable`, HTTP 503, `admitted: false`). Admitted work that
does not finish inside the bounded synchronous wait returns HTTP 504 with
`analysis_wait_timeout` and `admitted: true`; the computation may still be running.
Service shutdown after admission uses `analysis_interrupted`. Clients keep bounded
observation but never treat either post-admission code as permission to start a
replacement search or restore an explicit retry intent.

## Status

Phases 0–5 are implemented and software/browser validated within their scope.
Phase 6 persistence, asymmetric grant verification, cache delivery, revocation,
retirement and S01 work is implemented and covered by software tests. A narrow
restarted-browser recovery entry (deferred chunk, not a general analysis page)
restores one previously authorized replay context and reuses the existing
analysis components. Production-browser cold-offline and complete-restart runs
pass for Jarl on all three rulesets and for neural MCTS with the authorized
structural smoke model at a different cursor. The
[Phase 6 acceptance matrix](roadmap/browser-analysis.md#phase-6-acceptance-matrix)
records the two-build worker lifecycle and residual authorization evidence.
Browser storage resilience and the complete UI matrix are recorded; the PP
QQ follow-up on `2151441` made readiness invalidation durable and version-bound,
removed the delivery worker's cache mutation so only admission-owned preparation
can delete or rewrite runtime bytes, and bound WASM instrumentation evidence to
the installing session and execution context. Peak RSS and page-heap growth
still exceed the established limits without sustained late growth. A
browser-profile rollback across a genuine populated Phase 5 deployment remains
unverified. Competitive checkpoints,
physical devices, verified GPU execution, sustained memory, distribution
licensing and production acceptance remain open. Offline application startup, single-tree
batching, subtree reuse and server-analysis decommissioning are deferred. The
[roadmap](roadmap/browser-analysis.md) is the canonical phase/evidence record;
phase reports and raw evidence are under
[Evaluation](../evaluation/browser-analysis/README.md).
