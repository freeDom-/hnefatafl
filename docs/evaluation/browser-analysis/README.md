# Browser-local analysis

This section preserves the research and evidence for executing the existing
Python rules/MCTS analysis in a browser. The canonical status, phase table,
acceptance criteria and remaining work are in the
[roadmap](../../development/roadmap/browser-analysis.md); this page is the
evidence index.

The feature is opt-in and disabled by default. It is **not** a production
analysis executor, does not establish competitive playing strength and does not
prove physical-device or verified-GPU performance.

## Phase reports

| Phase | Report |
| --- | --- |
| 0 | [Feasibility prototype](browser-analysis-prototype.md), [neural feasibility](browser-neural-feasibility.md) |
| 1 | [Full-strength Jarl and ONNX inference](browser-analysis-phase1.md) |
| 2 | [Browser neural MCTS](browser-analysis-phase2.md) |
| 3A | [Optimization, profiling and compact transport](browser-analysis-phase3.md) |
| 3B | [Cache, direct transport and batching](browser-analysis-phase3b.md) |
| 3C-A | [Competitive validation, tournaments, memory and device runs](browser-analysis-phase3c.md) |
| 3C-B | [Competitive measurements and readiness](browser-analysis-phase3c-b.md) |
| 4 | [Production security and runtime integration](browser-analysis-phase4.md) |
| 5 | [Transparent browser-first integration](browser-analysis-phase5.md) |
| Physical devices | [Device matrix](device-matrix-phase3c.md) |

## Raw evidence

`evidence/` contains the checked-in JSON and text evidence referenced by the
reports: native/browser parity, Jarl fixed-work and fixed-time runs, neural export
manifests, WASM/WebGPU capability records, MCTS parity and benchmark runs, memory
profiles, tournament harness records, and phase-specific acceptance manifests.
Files retain their original names and revisions; superseded runs are not deleted.

## Status summary

- Implemented and software-validated: shared encoder, Pyodide search driver,
  ONNX export/parity, WASM inference, browser neural MCTS, compact legal-only
  inference, bounded exact cache, independent batching, production runtime
  distribution, publication controls and the transparent execution policy.
- Open external gates: competitive 32×2+ checkpoints for all rulesets, physical
  desktop/mobile/Safari/Firefox validation, verified WebGPU execution, sustained
  memory acceptance, meaningful playing-strength tournaments, distribution
  licensing and a controlled rollout decision.
- Deferred: single-tree batching, subtree reuse, server analysis decommissioning.
- Phase 6 (in progress): persistent verified runtime Cache Storage, MIME/integrity-
  checked service-worker delivery with CSP reconstruction, ECDSA-signed offline
  grants with pinned public keys, transactional revocation epochs, persistent
  canonical contexts/model catalogue, a narrow restarted-browser recovery entry and
  restart-safe fallback retirement metadata are implemented and covered by software
  tests. The W01–W06 production probes pass on build `8c2a30dc…`: see
  [`browser-analysis-phase6-w01-w06-2026-12-01.json`](evidence/browser-analysis-phase6-w01-w06-2026-12-01.json).
  The X01–X05 correction evidence records the X-build Brandubh cold/restart and
  receipt passes and the still-failing origin-unreachable entry:
  [`browser-analysis-phase6-x01-x05-2026-12-01.json`](evidence/browser-analysis-phase6-x01-x05-2026-12-01.json).
  The Y01–Y07 correction record separates software tests from the production
  validation that the lost fixture prevented:
  [`browser-analysis-phase6-y01-y07-2026-12-01.json`](evidence/browser-analysis-phase6-y01-y07-2026-12-01.json).
  The Z correction reconstructed the disposable fixture and reran the production
  matrix on build `7c2271e9…`, including origin-unreachable entry, all three Jarl
  rulesets, neural MCTS, startup denial and the outstanding receipt. The summary
  and raw reports are indexed by
  [`browser-analysis-phase6-z01-z06-2026-12-01.json`](evidence/browser-analysis-phase6-z01-z06-2026-12-01.json).
  The AA correction preserved that 160/160 matrix on build `f63a7163…` and adds
  bounded shared admission, denial fail-closed, shell admission, healthy-runtime
  promotion and fixture guarding:
  [`browser-analysis-phase6-aa01-aa07-2026-12-01.json`](evidence/browser-analysis-phase6-aa01-aa07-2026-12-01.json).
  The BB correction integrates schema-27 main and preserves the matrix while
  correcting active-runtime protection, denial lifecycle, retirement evidence,
  shell accounting and readiness invalidation:
  [`browser-analysis-phase6-bb01-bb06-2026-12-01.json`](evidence/browser-analysis-phase6-bb01-bb06-2026-12-01.json).
  The CC correction adds actual victim-runtime locking, scoped denial evidence,
  unresolved-receipt admission in every path, shell rollback accounting and
  resource-presence readiness checks:
  [`browser-analysis-phase6-cc01-cc06-2026-12-01.json`](evidence/browser-analysis-phase6-cc01-cc06-2026-12-01.json).
  The DD correction completes retention victim locking, scoped/versioned denial
  evidence, executable shell accounting, warm-continuation denial and recovery
  shell repair:
  [`browser-analysis-phase6-dd01-dd05-2026-12-01.json`](evidence/browser-analysis-phase6-dd01-dd05-2026-12-01.json).
  The EE correction adds remote-denial lifecycle separation, collision-safe
  denial identities, settled runtime lease release and visible recovery
  revalidation while preserving the 160-check core matrix:
  [`browser-analysis-phase6-ee01-ee06-2026-12-01.json`](evidence/browser-analysis-phase6-ee01-ee06-2026-12-01.json).
  The EE03 genuine server-receipt lifecycle probe is separate from the seeded
  receipt restart regression. On build `18ca1d9` it produces a real server-issued
  receipt and real admission, verifies the persisted ownership record, blocks
  equivalent local work in another tab and after a complete browser-process
  restart with an unreachable origin, settles the exact record only on
  authoritative completion, then executes equivalent local analysis, and shows
  the inverse local/server exclusion (49/49 checks):
  [`browser-analysis-phase6-ee03-genuine-receipt-18ca1d9-2026-12-02.json`](evidence/browser-analysis-phase6-ee03-genuine-receipt-18ca1d9-2026-12-02.json).
  Runtime leases now also settle pending Cache Storage verification, eviction and
  writes; the re-measured receipt probe passes 53/53 checks on `267863a`:
  [`browser-analysis-phase6-ee03-genuine-receipt-267863a-2026-12-03.json`](evidence/browser-analysis-phase6-ee03-genuine-receipt-267863a-2026-12-03.json).
  The EE02/EE05 two-tab runtime ownership probe passes 53/53 checks on the same
  build. It protects active victim runtimes under real aggregate Cache Storage
  pressure, releases the exact lease only after a gated persistent write settles,
  evicts A and stores a complete verified B with readiness and local execution,
  retains a second protected runtime, and demonstrates concurrent trusted
  service-worker pin publication with conflict rejection and digest-correct
  executable delivery:
  [`browser-analysis-phase6-ee02-runtime-ownership-267863a-2026-12-03.json`](evidence/browser-analysis-phase6-ee02-runtime-ownership-267863a-2026-12-03.json).
  Earlier measured-build files are preserved unchanged.

  The FF corrections commit fail-closed authentication invalidation before
  persisted deletion, retry it before fresh offline-grant preparation, and present protected
  recovery content only after revalidation. The seven-scenario core matrix,
  genuine receipt and runtime ownership probes were re-measured on clean
  revision `37c17f6` (fingerprint `789854b8…`):
  [`browser-analysis-phase6-ff-core-matrix-37c17f6-2026-12-03.json`](evidence/browser-analysis-phase6-ff-core-matrix-37c17f6-2026-12-03.json),
  [`browser-analysis-phase6-ff-genuine-receipt-37c17f6-2026-12-03.json`](evidence/browser-analysis-phase6-ff-genuine-receipt-37c17f6-2026-12-03.json)
  and
  [`browser-analysis-phase6-ff-runtime-ownership-37c17f6-2026-12-03.json`](evidence/browser-analysis-phase6-ff-runtime-ownership-37c17f6-2026-12-03.json).
  The GG correction serializes genuinely newer denial snapshots, binds recovery
  presentation to visibility/session generations with monotonic expiry, proves
  the launcher HTTP listener with a challenge/HMAC, and introduced the controlled
  IndexedDB-failure authorization lifecycle probe:
  [`browser-analysis-phase6-gg-authorization-lifecycle-8c7dc43-2026-12-03.json`](evidence/browser-analysis-phase6-gg-authorization-lifecycle-8c7dc43-2026-12-03.json).
  HH strengthens that probe to read actual contexts, model catalogue and full
  grant identities, verify one current epoch, restart offline immediately after
  the first fresh preparation, and exercise a second prepared replay with an
  unrelated denied scope (24/24 checks on `6052051`, with the probe source digest
  recorded separately from the application build):
  [`browser-analysis-phase6-hh-authorization-lifecycle-6052051-2026-12-03.json`](evidence/browser-analysis-phase6-hh-authorization-lifecycle-6052051-2026-12-03.json).
  II removes the unsafe database-deletion fallback, makes pending invalidation
  waits bounded/cancellable and writes fail-closed authentication evidence
  eagerly. JJ adds legitimate scoped reauthorization, account-replacement and
  startup-rejection eager evidence, and listener/deadline cleanup. The historical
  run covers A1/A1a/A1c, A1b neural failed-invalidation restart with exact
  grant/catalogue and offline neural MCTS, A2 controlled pending dispatch and
  notification response, and A3 controlled visibility events and clock injection
  (57/57 on `56d7064`):
  [`browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json`](evidence/browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json). The
  lifecycle probe now also validates deferred reconciliation after failed logout
  **and** login invalidation (A1a) and a completely restarted unrelated denied
  replay (A1c): 36/36 checks on `bb9a265` with separate application/probe
  provenance:
  [`browser-analysis-phase6-ii-authorization-lifecycle-bb9a265-2026-12-03.json`](evidence/browser-analysis-phase6-ii-authorization-lifecycle-bb9a265-2026-12-03.json).
  The current [Phase 6 acceptance matrix](../../development/roadmap/browser-analysis.md#phase-6-acceptance-matrix)
  records package B, residual authorizations and the remaining work.

The V01–V07 software corrections are recorded in
  [`browser-analysis-phase6-v01-v07-2026-11-30.json`](evidence/browser-analysis-phase6-v01-v07-2026-11-30.json);
  their production rerun was blocked by a host filesystem failure, so no new
  production claim is made for those corrections. The U01–U10 resilience probes
  pass on build `5f82e4dd…` (Jarl all rulesets and
  neural MCTS, manifest-pin substitution/wrong-pin, route/account scoping,
  cross-tab revocation, cancellation, missing-resource): see
  [`browser-analysis-phase6-u01-u10-2026-11-30.json`](evidence/browser-analysis-phase6-u01-u10-2026-11-30.json).
  Earlier cold-offline and complete-browser-restart runs pass on revision
  `a46ab84`: Jarl on Brandubh/Tablut/Copenhagen and neural MCTS with the
  exact structural smoke model at a different authorized cursor, with no API
  response during offline work and no added server computation. The raw record is
  [`browser-analysis-phase6-offline-2026-11-30.json`](evidence/browser-analysis-phase6-offline-2026-11-30.json);
  the earlier contention failure is preserved in
  [`browser-analysis-phase6-validation-2026-11-30.json`](evidence/browser-analysis-phase6-validation-2026-11-30.json).
  See the [browser storage evidence](#phase-6-browser-storage-resilience) for the later storage and retirement runs.

## Phase 6 worker lifecycle and residual authorization evidence

The [worker lifecycle run](evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz)
passes 42/42 checks on Chromium 154.0.8037.57 with Node 24.19.0, Playwright 1.64.1,
Python 3.12.14 and Linux x86-64. The HMAC-validated loopback launcher serves the
staged production source and bundle on port 8836. Build A and B use one disposable
Brandubh fixture with Pyodide 0.27.7, ORT Web 1.22.0 and verified runtime
`f3ecddcc933ef130`. The two builds preserve separate inventories of 56 mandatory
assets each. The actual Phase 5 rollback uses schema 26 fixture storage and its
verified runtime `71a9eeef250f9e5d`.

| Build | Clean application revision | Production fingerprint | Worker build query |
| --- | --- | --- | --- |
| A | `bb9a26597bf80207eb39296b715b2b82a6a3ed23` | `c574b2589ebf250420db0a0656fe8989b8ad5feeb440991b1dce1c2d54858e7a` | `index-DGUGn8Yk.js` |
| B | `ba0cf680996e9747a3e957126c8a4c7f4b3d0d07` | `d1caec08bbead35177955211893d6b248f205837676db706245553285370080b` | `index-ByqXSZI9.js` |
| Phase 5 | `2571a143287ec1ab7cff01b9b004c36529a11500` | `799ee34ad60c35be35ac7661f880331c5dab11f3cb0e2471f1c411e3a8c32f25` | Phase 5 runtime delivery |

The [residual authorization run](evidence/browser-analysis-phase6-kk-authorization-ba0cf68-2026-12-03.json.gz)
passes 38/38 on B with the same browser and a separate fixture on port 8830.
The report records actual worker events and locks, held results, signed expiry and
signature digests, durable epochs, marker identities and local execution counts.
The account runs use captured fixture mail. Chromium reported a real
`pageshow.persisted` restoration. Its lifecycle commands produced no freeze/resume
document events in this run. OS-level suspension remains unmeasured.

The raw records include launch commands, authenticated live build checks, source
digests, relevant cache entries and hashes, readiness, authorization and server
counter snapshots. Installation and mandatory-file faults return controlled HTTP
503 responses. The old A tab receives a genuine 404 for its deferred dependency.
The B graph repair uses a controlled forward clock step just beyond the existing
repair interval and instruments grant issuance. Comparison of the exact signed
grant and the observed zero grant requests establish that repair did not renew
authorization. A missing server counter remains missing in the record. Browser
analysis request observations provide an independently measured zero for the
successful local flows. The server-only deployment recorded one advisor
admission, and the disabled deployment recorded zero advisor requests.

The [genuine receipt rerun](evidence/browser-analysis-phase6-kk-receipt-ba0cf68-2026-12-03.json.gz)
and [runtime ownership rerun](evidence/browser-analysis-phase6-kk-runtime-ownership-ba0cf68-2026-12-03.json.gz)
each passed 53/53 on B in Playwright Chromium 156.0.8078.4. The receipt probe
source SHA-256 is `6748380860365da820c6aae69adae8e1dda789fbdcea868fdc332062c5944785`.
The runtime ownership probe source SHA-256 is
`aee022146c35a4a32d3e97f3d33b2b11876bc8ce144230284b064a9fc981a802`.
Build B passed the existing bundle limits with 594,800 raw / 189,777 gzip bytes
of initial JavaScript and 115,563 raw / 24,116 gzip bytes of CSS.

Before the fixes, the Phase 5 rollback remained controlled by a Phase 6 worker
and used server advice, and a missing startup invalidation asset emitted an
uncaught import rejection despite durable denial. Preliminary probe runs also
encountered an unauthenticated build-metadata redirect, inspector selection and
evaluation-cancellation retries, a history navigation waiting for a load event
after the document returned, and a reused fixture's login rate limit. The final
runs use authenticated metadata reads, visible replay controls, a recorded UI
retry when needed, history commit and `pageshow` observations, and fresh
disposable fixture copies.

## Phase 6 browser storage resilience

The [storage resilience probe](evidence/browser-analysis-phase6-ll-storage-f23d8bb-2026-12-04.json.gz)
passes 113 checks across the combined run and its isolated follow-ups. It runs the fingerprinted production application at a disposable, HMAC-validated
loopback listener. It uses Chromium 154.0.8037.57, Playwright 1.64.1, Node
24.19.0 and Python 3.12.14 on Linux x86-64. The clean application revision is
`f23d8bba87f2201b30d1312785ee884648a16466`, with fingerprint
`168a9a265211ae8a3bf9a3df37a226fa59edfb06c19f4858801752db63181fd4`.
The raw report includes the sources' SHA-256 digests, launcher arguments, actual
browser process IDs, fixture runtime and model IDs, signed-grant signature
digests and expiry, epochs, readiness, Cache Storage inventories, lock owners,
outstanding operations and request outcomes.

| Group | Browser evidence |
| --- | --- |
| C1 quota | Chromium's origin quota override produced native `QuotaExceededError` on actual verified runtime `Cache.put` calls. Online local Jarl worked with incomplete offline readiness. The override was 952,653 bytes from 592,653 bytes of recorded origin usage. Eight native writes failed. A genuine grant could persist, with no eligible recovery readiness. Removing the quota restored complete preparation. |
| C2 persistent writes | Controlled cache insertion, MIME replacement, shell and pin write failures. Actual IndexedDB transactions abort during readiness, context, catalogue and grant writes. Compatible previous bytes survive a failed replacement. Jarl and the published structural model complete locally. |
| C3 missing resources | Removes mandatory and deferred shell assets, runtime WASM, the ONNX artifact, readiness, context and grant from the real browser profile. Cold recovery blocks incomplete execution. The reconnect repairs compatible resources with the same signed grant and expiry where the grant still exists and applies. |
| C4 interruption | Browser process replacements interrupt real download, cache, mandatory-inventory, pin, context, catalogue, grant and readiness operations. Durable state rejects incomplete preparation, compatible stored bytes survive, and both local methods execute after repair. |
| C5 retirement | Native quota pressure during repair, held cache creation and verified writes, queued pin and inventory publication, successful gameplay while retirement waits for settlement, forced deletion and unregistration failures, genuine worker context restarts, retained-controller rejection and rapid reauthorization. |

LL01 uses the existing runtime admission, active runtime and shell admission locks
through genuine settlement. LL02 records a durable generation before cleanup,
checks that generation on delivery and readiness, and requires a current online
build for reactivation. A previously retained controller defers cache cleanup
while an active runtime still owns resources. If durable policy storage is
unavailable, the running worker can deny offline delivery in its own context.
Persistence of that observation across a worker restart depends on a successful
durable write. Chromium's quota override, controlled write faults and storage
removals are identified independently in the report.

The [receipt](evidence/browser-analysis-phase6-ll-receipt-87e9ee8-2026-12-04.json.gz) and
[runtime ownership](evidence/browser-analysis-phase6-ll-runtime-ownership-87e9ee8-2026-12-04.json.gz)
reruns on `87e9ee8` each pass 53/53. The [worker lifecycle rerun](evidence/browser-analysis-phase6-ll-worker-f23d8bb-2026-12-04.json.gz)
passes 42/42 with the Phase 6 production build, distinct application A and the
genuine Phase 5 build. LL04 qualifies the Phase 5 application against compatible
schema 26 fixture storage with the same browser profile. Complete production
database rollback evidence remains open.

The preliminary attempts recorded an authenticated metadata redirect, UI evaluation
cancellation, grant renewal on cold repair, and a reconnect race that could
recreate a retired registration before its install was rejected. The acceptance
probe reads authenticated metadata and records bounded UI retries. The application
revalidates reusable grants and confirms the live deployment before registering
a replacement worker. Chromium repopulated a removed deferred asset while the
fixture was reachable. The cold eviction follow-up clears the HTTP cache and
stops the fixture listener before browser restart. The two retained-controller
follow-ups isolate cache deletion and registration failures from evaluation
startup retries in the combined run. Server counter records retain absent metrics. Separately
measured HTTP request and worker-result ledgers establish local execution.

## Phase 6 sustained memory and final production regression

The sustained profiles and the first UI and policy checks used clean application
revision `c26b84b36d8dac29fe89c1546f0932d891715476`
with fingerprint `2123616052e725638827aeb120ca19dcff5b88e15a0fd4babb5e2c3c7adb9b08`.
The worker SHA-256 is `1cd0837c9a404ab02fe0085ba7c9424295c5e90fcf3767a1353f67c676d086e7`.
The final production regression uses clean application revision
`9afe6f96a750375fd614144025e0c37043ef87ab` with fingerprint
`58ac929803b8fda83d2738fb657c5ba23956978f109aa41a1fbfb7f172626eb9`. The later
build changes the large-scale header height and the decoration in the suggested
move text. The memory acceptance figures remain attributed to `c26b84b`.
Raw reports record the probe source digests and launcher arguments. The
storage, memory, UI and worker runs used headless Chromium 154.0.8037.57 with
Playwright 1.64.1, Node 24.19.0 and Python 3.12.14 on Linux x86-64.
The HMAC-validated loopback launcher used copies of the disposable schema 27
Phase 6 fixture. The original runtime was `f3ecddcc933ef130`, the staged
compatible replacement was `55a155d9e28d2f96`, and the structural Brandubh
publication was `36bf245b9c50534a5cc26411`, with ONNX SHA-256
`f8af6760257ee7d7f2443fad69eda3e1a976faea488988822441dd3e8b9f8a89`.
[Fixture and probe commands](../../development/setup.md#browser-analysis-runtime-integration)

### Durable storage policy and warm authorization

The [production policy probe](evidence/browser-analysis-phase6-mm-policy-9afe6f9-2026-12-04.json.gz)
passed 8/8 on the final build and on the earlier
[`c26b84b` build](evidence/browser-analysis-phase6-mm-policy-c26b84b-2026-12-04.json.gz).
A controlled IndexedDB policy-read failure in an already-controlled page and
worker allowed verified Jarl and bound neural
searches with live deployment authorization. The probe independently checked
asset size, MIME and SHA-256, rejected a wrong manifest digest, and observed
zero optional server requests and no durable grants or offline readiness under
the fault. Healthy storage prepared the verified runtime and recovery again.

Warm authorization remained valid during an optional read failure when no
retirement was known. Genuine server-only deployment retired generation 0.
Two warm tabs missed the worker’s retirement notification. The first rejected
its warm lease against the retired generation, and the second rejected its
superseded lease after generation 1 took over. A fresh server-issued grant and
new base and recovery readiness supported local analysis under the current
controller.
The [earlier trials](evidence/browser-analysis-phase6-mm-policy-trials-c26b84b-2026-12-04.json.gz)
retain the controller handoff and evidence-selection failures.

Final cold preparation took 9.79 seconds, with 96 page policy reads and 911
worker policy reads. The five subsequent neural analyses took 105–141 ms each,
with 15 page policy reads and zero worker policy reads in total. The raw report
includes summed request intervals, which can overlap during preparation.

### Sustained resource acceptance

Both runs reserve 60 seconds for warmup. The workload keeps depth 3 Jarl on
Brandubh, Tablut and Copenhagen and the published structural Brandubh neural
advisor at 32 MCTS simulations. It exercises warm offline continuation,
complete browser restart and cold neural restoration, cancellation and
disposal, runtime replacement, native Chromium quota pressure and exact-grant
repair, signed expiry, actual logout and reauthorization, and deployment
retirement and reactivation.

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window and raw trace | [601.779 s](evidence/browser-analysis-phase6-mm-memory-10m-c26b84b-2026-12-04.json.gz) | [1,801.061 s](evidence/browser-analysis-phase6-mm-memory-30m-c26b84b-2026-12-04.json.gz) |
| RSS baseline → peak and growth limit | 951.11 MB → 1,289.99 MB (+338.88 MB, limit 237.78 MB) | 950.74 MB → 1,313.09 MB (+362.35 MB, limit 237.68 MB) |
| RSS early → late mean and slope | 953.88 MB → 1,015.60 MB, +18.966 MB/min | 964.77 MB → 963.48 MB, +4.825 MB/min |
| Page heap baseline → peak and growth limit | 7.76 MB → 12.37 MB (+4.61 MB, limit 1.94 MB) | 7.89 MB → 11.77 MB (+3.88 MB, limit 1.97 MB) |
| Page heap early → late mean and slope | 7.75 MB → 9.42 MB, +0.254 MB/min | 7.71 MB → 9.37 MB, +0.065 MB/min |
| RSS sample coverage | 590/600 (98.3%), max gap 11.000 s | 1,789/1,799 (99.4%), max gap 11.000 s |
| Page heap sample coverage | 590/600 (98.3%), max gap 11.000 s | 1,789/1,799 (99.4%), max gap 11.000 s |
| Peak persistent storage and analysis workers | 68.41 MB, 3 workers | 68.01 MB, 3 workers |
| Local Jarl and neural completions | 431 Jarl, 142 neural | 1,445 Jarl, 480 neural |
| Successful-progress intervals | 264 (minimum 150) | 862 (minimum 450) |
| Completed lifecycle transitions | 8/8 | 8/8 |
| Controlled cancellations, unexpected failures, optional server requests | 1, 0, 0 | 1, 0, 0 |
| WASM heap capacity | Unavailable | Unavailable |
| Probe exit status | 1 | 1 |

Both full profiles passed computation, transition, sample coverage, disposal and
absolute resource limits. RSS and JavaScript heap growth exceeded the existing
limits in both profiles. After disposal, both runs measured zero dedicated
analysis workers, neural sessions, managed runtime instances, outstanding
runtime network and cache operations, downloads, reserved download bytes,
admission locks and active runtime leases. The request ledger retained at most
8,192 events and counted additional events independently. The 10-minute and
30-minute runs observed 9,809 and 11,305 requests respectively. Exact scoped
counters measured zero optional server analysis requests in both profiles.

The first `c26b84b` trial opened another tab after cold recovery. Reusing the
recovered tab reduced the renderer cohort at the subsequent RSS peaks from four
to three processes. Both archived RSS peaks followed the signed-expiry
transition. The 30-minute peak included about 929 MiB in
renderers compared with about 611 MiB at the baseline. Its late mean RSS fell
back to within 1.3 MB of the early mean. The JavaScript trace shows allocation
steps and drops around initialization and reacquisition. After the measured
windows, diagnostic garbage collection reduced the page heap from 10.57 to
6.46 MB in the 10-minute run and from 11.25 to 6.53 MB in the 30-minute run. The
measurements show reclaimable JavaScript allocations and transient renderer RSS
peaks. The traces leave persistent native allocation growth unresolved.

The established limits are 2 GiB browser/process RSS, 384 MiB JavaScript heap,
96 MiB persistent storage, four analysis workers and growth no larger than the
greater of 1 MiB or 25% of the first usable measured sample. JavaScript heap
comes from the page CDP session. RSS sums the real process resident sizes
returned for the Chromium process cohort. WASM capacity is unavailable through
the pinned production worker protocols. Acceptance requires at least 80% usable
observations, a maximum usable gap of one tenth of the window, and successful
progress in both halves and at least 25% of measured sample intervals. The raw
sample rows preserve the missing values, process cohorts, outstanding
operations, leases, cache use and measured progress. The parent enforces
measurable failures and retains the report. Exit status 2 is reserved for
unmeasured acceptance after measurable checks have passed.

The preliminary `f23d8bb` [10-minute](evidence/browser-analysis-phase6-mm-memory-10m-trial-f23d8bb-2026-12-04.json.gz)
and [30-minute](evidence/browser-analysis-phase6-mm-memory-30m-trial-f23d8bb-2026-12-04.json.gz)
profiles exceeded both growth limits. The 10-minute trial recorded one busy
search. The 30-minute trial issued one unexpected grant request during repair
and selected an obsolete runtime's grant for the expiry test. The next
[c26b84b 10-minute trial](evidence/browser-analysis-phase6-mm-memory-10m-trial-c26b84b-2026-12-04.json.gz)
completed all eight transitions and exposed both measurable failures through exit
status 1. Its RSS peak occurred after quota repair, with four renderer processes
present after cold recovery. Reusing the cold-recovery tab removed the extra
probe navigation for the final runs. The later exact-grant checks bind game
version, advisor revision, current runtime and durable generation.

### Recovery UI and screenshots

The [production UI report](evidence/browser-analysis-phase6-mm-ui-9afe6f9-2026-12-04.json.gz)
passes 69/69 checks on the final build. All 48 combinations cover four themes,
English and German, and six viewport and density settings. Each case checks
applied density, a square and responsive board, horizontal containment,
visible keyboard focus, read-only Enter and Space interaction, live status and
expiry formatted in `en-GB` or `de-DE` using the shared date formatter.

Representative cases exercised a held real grant read, signed expiry, actual
logout, cancellation with a genuine worker result held before publication,
reconnection, unavailable policy storage, a missing mandatory cache entry,
interrupted IndexedDB grant preparation, and successful cold repair with the
origin stopped. The same build is used for the genuine receipt retirement
pending presentation in the consolidated regression.

The [earlier UI trial](evidence/browser-analysis-phase6-mm-ui-trial-c26b84b-2026-12-04.json.gz)
had passed its 48 recovery variants and exposed a 70 px control group in a
60 px header at large scale on 4K. On the final build, the application served
its real deferred top-bar chunk after a controlled hold in fresh authenticated
pages. The placeholder and loaded header measured 60 px on desktop and 96 px
on 4K at large scale. The 4K controls measured 12.5–82.5 px within that header.

The shared documentation capture workflow produced four JPEGs. Visual review
confirmed the localized replay, read-only board, move suggestion and expiry on
Classic Table desktop, the King’s Table German phone, Iron Ash landscape and
Saga Hall German 4K. The captures use Chromium viewport emulation. The raw
report records each screenshot's SHA-256. [Interface guide and screenshots](../../game/interface/arena.md#offline-analysis-recovery)

### Consolidated production checks

The production core, genuine receipt and runtime ownership probes used bundled
Chromium 156.0.8078.4. The authorization and worker probes used system Chromium
154.0.8037.57. The [core report](evidence/browser-analysis-phase6-mm-core-9afe6f9-2026-12-04.json.gz)
records seven fresh fixture runs and the earlier neural attempts on the same
application build.

| Scenario | Checks |
| --- | ---: |
| Brandubh cold offline Jarl | 27/27 |
| Tablut cold offline Jarl | 27/27 |
| Copenhagen cold offline Jarl | 27/27 |
| Cold offline neural MCTS | 28/28 |
| Origin-unreachable recovery | 27/27 |
| Startup denial and restart | 12/12 |
| Seeded outstanding receipt through restart | 12/12 |
| **Total** | **160/160** |

| Related production regression | Checks and record |
| --- | --- |
| Genuine receipt admission, exclusion and retirement-pending UI | [53/53](evidence/browser-analysis-phase6-mm-receipt-9afe6f9-2026-12-04.json.gz) |
| Runtime ownership, concurrent pins and storage admission | [53/53](evidence/browser-analysis-phase6-mm-runtime-ownership-9afe6f9-2026-12-04.json.gz) |
| Standalone residual authorization | [38/38](evidence/browser-analysis-phase6-mm-residual-authorization-9afe6f9-2026-12-04.json.gz) |
| Extended authorization lifecycle | [63/66 recorded, stopped early](evidence/browser-analysis-phase6-mm-authorization-9afe6f9-2026-12-04.json.gz) |
| Two-build worker lifecycle, cross-version browser rollback and retirement | [42/42](evidence/browser-analysis-phase6-mm-worker-9afe6f9-2026-12-04.json.gz) |
| Verified online storage-policy failure and missed durable retirement | [8/8](evidence/browser-analysis-phase6-mm-policy-9afe6f9-2026-12-04.json.gz) |
| Retained controller through cache deletion and registration failures | [4/4](evidence/browser-analysis-phase6-mm-retained-controller-9afe6f9-2026-12-04.json.gz) |

The first neural attempt stopped when the test-only notification sender
navigated to the root while disconnected. Later runs reused a same-origin
replay page that had loaded offline and required a published neural estimate
and persisted readiness. On both tested Chromium versions, the workspace
profiles completed online neural analysis but retained only the smaller runtime
files. The settled-replay trace recorded native `NetworkError` on writes of
both ONNX Runtime WASM files. A fresh profile under `/tmp` on Chromium
156.0.8078.4 stored both files, retained 48,102,237 bytes of verified runtime
assets, and completed cold neural MCTS in 4.873 seconds. The core report
retains each tested configuration and its outcome.

The standalone authorization run verified genuine logout and reauthorization,
signed expiry during real work and initialization, Chromium back-forward cache
restoration, and deferred account forms. The extended run included the older
controlled IndexedDB invalidation cases. Both cases observed injected write
failures and retained denial markers. Their old-epoch assertions failed.
The Jarl epoch advanced from 16 to 22 and the neural epoch from 33 to 42 while
the barrier was active. Both cases subsequently reconciled, prepared fresh
grants, and recovered local analysis offline, including 32-simulation neural
MCTS. The fixture's genuine login rate limit stopped the combined run during
the later exact-scope scenario. The historical [57/57 lifecycle run](evidence/browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json)
and the [earlier final-build attempts](evidence/browser-analysis-phase6-mm-authorization-trial-9afe6f9-2026-12-04.json.gz)
retain their separate outcomes.

The worker probe used A `bb9a265`, B `9afe6f9` and the genuine Phase 5 build
`2571a14`. It verified authenticated gameplay and local analysis during the
transition. Phase 5 uses a compatible schema 26 fixture and the same browser
profile, and the Phase 6 snapshots use schema 27 fixture data. A full production
database rollback remains unverified.

Initial JavaScript is **594,882 raw / 189,825 gzip bytes**. Initial CSS is
**115,626 raw / 24,152 gzip bytes**. The build remains within the existing
600,000 / 200,000 byte JavaScript and 150,000 / 35,000 byte CSS limits. The
bundle manifest confirms deferred runtime, recovery, account forms and the
Arena top bar. The five required Verify jobs appear on [PR #135](https://github.com/freeDom-/hnefatafl/pull/135/checks).

At `0670c12`, the sustained browser RSS and JavaScript heap growth gates had
failed, live WASM capacity was unavailable, and the extended authorization run
had stopped early. Physical devices, OS-level suspension, verified GPU execution,
competitive-model strength, redistribution licensing, Copenhagen depth-5 and K10
owner approval remain open.

## Phase 6 memory and authorization follow-up

### NN01 sustained-memory analysis

The recorded `c26b84b` RSS peaks occurred 6.021 and 4.588 seconds after the
signed-expiry transition completed. In the 10-minute trace the renderer cohort
grew from 641.64 to 950.87 MB, and in the 30-minute trace it grew from 640.29 to
974.30 MB. Both peak samples had three analysis workers and zero outstanding
document or worker cache operations. Native quota repair raised renderer RSS
earlier in both windows. The runtime replacement and cold neural restoration
had finished before those peaks. The 30-minute late RSS mean returned to within
1.3 MB of its early mean. [Earlier sustained resource acceptance](#sustained-resource-acceptance)

The short diagnostics repeated all eight real operations and mapped each page,
service worker and dedicated worker to its Linux PID using Chromium trace
marks. They sampled proportional set size (PSS), anonymous pages and JavaScript
allocation stacks. The baseline trace showed a second dashboard restored from
Chromium’s session history. That dashboard shared a renderer with the service
worker. The active offline replay and its three analysis workers used another
renderer. About 224 MB of the first renderer’s PSS was anonymous at the RSS
peak. The workload now closes its previous dashboard before the browser process
exits. The same profile cold-starts the exact signed neural replay, and the next
document uses the controller without restoring a second dashboard.

| Diagnostic | Restored dashboard alongside the replay | Peak RSS | Peak page heap | Page heap after disposal → diagnostic GC |
| --- | --- | ---: | ---: | ---: |
| Baseline `9afe6f9` | Yes | 1,370.08 MB | 13.21 MB | 9.80 → 6.18 MB |
| Probe corrections on `9afe6f9` | No | 1,325.25 MB | 12.09 MB | 9.50 → 6.05 MB |
| Final application `44b91a5` | No | 1,503.77 MB | 11.30 MB | 9.20 → 6.12 MB |

The allocation trace includes normal React shell reconstruction, worker request
serialization and browser probe overhead. Before the final change, one
reacquisition sample showed about 15.24 MB of V8 backing storage separately
from the roughly 12 MB page heap. Steady requests now return only status and
provider to the probe. Transition observations retain full responses. Real UI
login reacquires the fixture session in the existing document after logout and
keeps the existing signed authorization checks.

In the second diagnostic, the controller had read 185.87 MB of runtime bodies
and called `Response.clone()` 150 times by the signed-expiry checkpoint. That
branch consumed only the clone. The service worker now consumes the original
cache-match response once and validates the same bytes, size, digest, MIME and
durable policy before delivery. The final diagnostic made the same 179 body
reads through the expiry checkpoint and recorded zero runtime response clones.
The document still creates an
owned buffer for verified cache writes. The trace recorded 46.80 MB of those
copies during initial runtime preparation. Stored bytes can outlive the supplying
buffer while the Cache Storage write settles.

The final diagnostic’s RSS peak came 3.946 seconds after policy reactivation
finished. One renderer held the dashboard and active workers. Dedicated
analysis workers rose from one to three as real Jarl and neural work resumed.
Chromium listed two service worker contexts during the generation handoff.
The page’s V8 backing storage rose to 102.53 MB and fell to 0.95 MB in the next
sample. The RSS peak and JavaScript heap peak occurred at different times.
The correction removed the redundant responses and stale dashboard seen in
the trace. Bounded runtime reconstruction still produces native peaks.

The same checkpoint recorded 153 document and 4,264 service-worker policy
reads after the cold restart, with summed intervals of 41.8 and 4,396.5 ms.
Those intervals can overlap. The short sampling pass took a median of 17–19 ms
per observation and recorded the Node probe’s memory separately from Chromium
RSS. The raw traces retain allocation stacks, discarded samples, PSS and
worker lifecycle ownership. Live Pyodide 0.27.7 heap views reported 20 MiB in
each initialized Jarl and cooperative search worker. The pinned ORT Web 1.22.0
worker loaded WASM successfully and exposed no supported live memory-capacity
readout. The all-worker WASM capacity gate remains unavailable.
[Diagnostic and allocation traces](evidence/browser-analysis-phase6-nn-memory-diagnostics-44b91a5-2026-12-05.json.gz)

#### Final sustained runs

Clean application `44b91a5dfd3d4b99d968f2b2fea2f90a38f91948` uses fingerprint
`0aecd9266a0be36e21dbaffa7e440d10142ac4d80731875c98b2cf287a80b445` and service
worker SHA-256 `c3be679ecdeeda1056d9b787e43b14e7fa3399a7307877468c0106c7564e8cf6`.
The final browser run uses headless
Chromium 154.0.8037.57 with Playwright 1.64.1, Node 24.19.0 and Python 3.12.14.
It uses the original pinned runtime `f3ecddcc933ef130`, replacement
`55a155d9e28d2f96` and published structural Brandubh model
`36bf245b9c50534a5cc26411`. The raw reports record the exact program digests,
launcher commands, fixture identities and native responses. Both acceptance
runs use the 60-second warmup and the existing shared validator.

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window and raw trace | [604.093 s](evidence/browser-analysis-phase6-nn-memory-10m-44b91a5-2026-12-05.json.gz) | [1,802.792 s](evidence/browser-analysis-phase6-nn-memory-30m-44b91a5-2026-12-05.json.gz) |
| RSS baseline → peak and growth limit | 953.31 → 1,441.37 MB (+488.06, limit 238.33 MB) | 952.61 → 1,513.93 MB (+561.31, limit 238.15 MB) |
| RSS early → late mean and slope | 955.22 → 979.59 MB, +23.605 MB/min | 964.33 → 1,332.98 MB, +14.312 MB/min |
| Page heap baseline → peak and growth limit | 7.48 → 16.10 MB (+8.62, limit 1.87 MB) | 7.70 → 14.73 MB (+7.02, limit 1.93 MB) |
| Page heap early → late mean and slope | 7.75 → 8.79 MB, +0.258 MB/min | 7.71 → 9.28 MB, +0.068 MB/min |
| Page heap after disposal → diagnostic GC | 10.31 → 6.17 MB | 11.37 → 6.58 MB |
| RSS coverage | 594/602 (98.67%), 8.997 s max gap | 1,791/1,800 (99.50%), 10.016 s max gap |
| Page heap coverage | 594/602 (98.67%), 8.997 s max gap | 1,791/1,800 (99.50%), 10.016 s max gap |
| Peak persistent storage and analysis workers | 68.40 MB, 3 workers | 67.86 MB, 3 workers |
| Jarl and neural completions | 434 Jarl, 143 neural | 1,430 Jarl, 475 neural |
| Successful-progress intervals | 252 (minimum 151) | 859 (minimum 450) |
| Lifecycle transitions | 8/8 | 8/8 |
| Controlled cancellations, unexpected failures, optional server requests | 1, 0, 0 | 1, 0, 0 |
| WASM heap capacity | Unavailable | Unavailable |
| Probe exit status | 1 | 1 |

Both profiles completed all eight transitions, met the absolute budgets and
coverage requirements, and verified disposal. The probe recorded zero analysis
workers, neural sessions, managed runtime instances, outstanding downloads and
cache operations, reserved bytes and active runtime leases after disposal. The
RSS and page heap growth gates failed in each run, so both returned status `1`.

The 10-minute RSS peak came 13.520 seconds after session reacquisition finished.
There were zero dedicated analysis workers after logout, one after Jarl
reconstructed, and three as neural work resumed. At the peak, the main renderer
held 965.27 MB RSS and the cache-operation counters were zero. Page heap peaked
later during policy reactivation and fell to 6.17 MB after post-window GC.

The 30-minute RSS peak came 4.723 seconds after reactivation finished. The main
renderer held 1,028.96 MB RSS with three dedicated analysis workers and two
service worker contexts. Both contexts remained visible in all 190 subsequent
samples. RSS settled near 1.32 GB for the rest of the window, producing a late
mean of 1,332.98 MB versus 964.33 MB early. Page heap peaked during retirement
before the dedicated workers were rebuilt and fell to 6.58 MB after post-window
GC. The traces show a late resident plateau in the main Chromium renderer.
The allocator ownership of that retained resident memory remains unresolved.
A separate short diagnostic added 45 seconds of passive observation after
actual disposal and before forced diagnostic GC. Chromium RSS fell from
1,147.43 to 1,037.46 MB while the two service-worker targets remained visible
and no dedicated analysis worker remained. Their simultaneous visibility alone
cannot account for the elevated late RSS. The full 30-minute record still
carries the late resident plateau, so the existing growth gate remains relevant.

### NN02 and NN04 authorization and state inspection

The earlier page-only barrier left other same-origin documents able to commit
their real invalidations. In the focused control, the initiating document
attempted epoch 1 and its transaction aborted. The already-authenticated peer
received a genuine session rejection, committed epoch 1 and removed the old
grant. Persisted state reported epoch 1 after the peer committed. A traced
replay of the previous probe showed eight automatically restored application
documents in the classical case and ten in the neural case. The old barriers
fired in their selected pages. The restored pages committed epochs 6–11 and
52–60, advancing the observed epochs from 5 to 11 and from 51 to 60. These are
the same six- and nine-epoch advances recorded in the earlier results.

The current probe logs attempts and commits or aborts with the originating
browser, page, document and epoch. The origin-wide barrier aborts each real
epoch write after the native `put` succeeds and before the transaction can
commit, including the peer document’s write. Both classical and neural cases
retain the exact old grant and denial through logout, login and an offline
browser restart. Fresh signed preparation reconciles the denial and restores
real local execution across the next browser restart. State inspection reads
grants, contexts and metadata in one readonly transaction, waits for completion,
and closes the connection in `finally`. The native abort check verifies that a
failed inspection reports an error and closes the connection once.

On `44b91a5`, the complete six-group run passed **110/110**, with zero
optional server analysis requests and no restored application documents across
22 Chromium launches. Fresh independent fixtures on `9afe6f9` passed **115/115**
across the same groups. They recorded 28 legacy checks, 15 classical failed
invalidation checks, 17 neural failed invalidation checks, 10 controlled
lifecycle checks, 39 residual checks and six peer context checks. The combined
run checks group completion once. The result retains exact scoped reauthorization,
unrelated denial preservation, genuine revocation, actual worker-held expiry,
Chromium history restoration and the deferred account forms. It reuses an
existing genuine session when `/api/auth/me` succeeds and exercises the real
logout and login UI in the required scenarios.
[Final authorization, individual groups and historical replay](evidence/browser-analysis-phase6-nn-authorization-44b91a5-2026-12-05.json.gz) · [Earlier trials](evidence/browser-analysis-phase6-nn-authorization-trials-9afe6f9-2026-12-05.json.gz)

### NN03 native ONNX Cache Storage writes

With the same application, pinned runtime, model and bundled Chromium
156.0.8078.4, both fresh `/tmp` profiles stored both ONNX Runtime WASM files and
passed 28/28 core checks. The intervening workspace overlay profile had mode
0700 and available disk and inodes. Both WASM writes failed with native
`NetworkError`, leaving 15,019,767 runtime bytes retained versus 48,102,237 bytes
on `/tmp`. The online neural calculation succeeded in the workspace case and
the incomplete neural readiness check failed. The site quota was about 8.61 GB
on the overlay, higher than the about 5.42 GB quota on the successful tmpfs runs.

The follow-up used the same tmpfs profile filesystem and unchanged browser
binary. A probe-only `statvfs64` interceptor returned about 1.70 GB available
only for that Chromium profile’s blob directory, where native availability
exceeded 5.1 GB. The normal control stored both files and passed 28/28. The
limited control reproduced `NetworkError` on both writes and the same retained
byte count as the overlay. Chromium’s pinned 64-bit blob backend reserves
4,284,481,536 bytes of free disk before allowing additional file paging. That
reserve exceeded the workspace availability. This classifies an environment
limit in Chromium’s native blob paging path. The application preserves exact
verified online execution and withholds persistent neural readiness when the
writes fail. [Cache comparisons and control source](evidence/browser-analysis-phase6-nn-cache-native-9afe6f9-2026-12-05.json.gz)
[Chromium disk reserve implementation](https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.4/storage/browser/blob/blob_memory_controller.cc) · [Chromium blob stream allocation](https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.4/storage/browser/blob/blob_builder_from_stream.cc)

### Final targeted checks

| Production regression on `44b91a5` | Checks |
| --- | ---: |
| Brandubh cold Jarl | 27/27 |
| Cold structural neural MCTS | 28/28 |
| Genuine receipt and local/server exclusion | 53/53 |
| Runtime ownership, settlement and concurrent pins | 53/53 |
| Two-build worker lifecycle and rollback | 42/42 |
| Storage-policy failure and missed durable retirement | 8/8 |

The full seven-case core matrix, retained-controller checks and 48-variant UI
acceptance remain recorded on `9afe6f9`. The worker rollback still uses a
compatible schema 26 fixture and the same browser profile. Full production
database rollback remains unverified.
[Targeted raw results](evidence/browser-analysis-phase6-nn-targeted-regression-44b91a5-2026-12-05.json.gz)

Initial JavaScript is **594,882 raw / 189,825 gzip bytes**. Initial CSS is
**115,626 raw / 24,152 gzip bytes**. Both meet the existing budgets, and the
build still defers runtime, recovery, account forms and the Arena top bar.
[Required Verify jobs on PR #135](https://github.com/freeDom-/hnefatafl/pull/135/checks)

Keep Phase 6 open. The remaining transient peak-growth failures prevent
sustained-memory acceptance. Physical devices, OS-level suspension, verified GPU
execution, competitive-model strength, redistribution licensing, Copenhagen
depth-5 and K10 owner approval remain open.

## Phase 6 OO follow-up — memory, capacity and final regressions

This follow-up used clean application revision
`fb31efcd68c7f786fbc81a9398dcf770fb74ad48` (fingerprint
`df59849437eeedb7ece881e0f6d122ca86cce0c4d4be9f16cec4c6f07e074c36`) with
Node 22.23.4, Python 3.12.16, Playwright 1.64.1 and bundled Chromium
156.0.8078.4. Every browser run used a fresh disposable fixture prepared by
`scripts/prepare_browser_analysis_fixture.py` from the pinned assets and the
published structural Brandubh model. Each raw report records its command,
program digests, fixture identities and browser identity.

### OO01 sustained-memory follow-up

The investigation separated four candidate sources with direct measurements.
The probe now samples, in the measured window, the per-process RSS, every
renderer's Linux PSS and anonymous PSS, the DOM counters, every worker's JS heap
and the live WebAssembly capacity of every analysis realm. The diagnostic
profile additionally aggregates each renderer's virtual mappings by name.

Measured attribution at the diagnostic peak (three analysis realms live): the
three workers' JS heaps are 8.12–11.3 MB each, the neural worker's ORT session
3.3 MB, total live WASM capacity 56.12 MB, page heap 8–11 MB, 670 DOM nodes and
three documents. The same renderer's `[anon:partition_alloc]` mapping holds
557 MB of its 834 MB PSS, with 90–169 MB in `[anon:v8]` regions. When the
document is destroyed the renderer PSS falls from 834 MB to 347 MB in the same
process, so the retained memory is native renderer allocation tied to the
document and worker lifetime, not JS objects, DOM, WASM capacity or a live
application data structure. The remaining peak is Chromium's native allocator
retaining freed pages from legitimate Pyodide/ORT initialization and analysis
churn.

Two application changes reduce that churn:

- A durable readiness record (written only after full size, digest and MIME
  verification for the current storage generation, build and runtime identity)
  plus the exact per-file size and recorded self-digest metadata now satisfies a
  new runtime instance instead of re-reading and re-hashing every cached byte.
  The delivery worker still verifies every byte against the durable pins before
  a runtime executes it, so integrity is unchanged. Page-side runtime body reads
  fell from 70 MB cumulative by reactivation to zero after the warmup, with only
  8 MB and 14 MB for the two preparations that established a new generation.
- Cache writes use a view of the verified buffer instead of a second copy, and
  streaming downloads fill one exactly-sized buffer instead of accumulating
  chunks and copying them. The probe's large-copy counter no longer records the
  previous 46.8 MB of per-preparation copies.

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window | [602.742 s](evidence/browser-analysis-phase6-oo-memory-10m-fb31efc-2026-12-07.json.gz) | [1,801.027 s](evidence/browser-analysis-phase6-oo-memory-30m-fb31efc-2026-12-07.json.gz) |
| RSS baseline → peak and growth limit | 896.85 → 1,343.50 MB (+446.65, limit 224.21 MB) | 898.51 → 1,356.96 MB (+458.45, limit 224.63 MB) |
| RSS early → late mean and slope | 899.20 → 912.60 MB, +21.04 MB/min | 902.90 → 879.10 MB, +6.47 MB/min |
| Page heap baseline → peak and growth limit | 7.56 → 11.01 MB (+3.44, limit 1.89 MB) | 6.87 → 11.56 MB (+4.69, limit 1.72 MB) |
| Page heap early → late mean | 7.80 → 8.10 MB | 7.70 → 8.60 MB |
| Page heap after disposal → diagnostic GC | 9.19 → 5.71 MB | 7.95 → 6.07 MB |
| RSS and heap coverage | 393/401 (98.0%), 8.996 s max gap | 1,104/1,113 (99.2%), 10.0 s max gap |
| Live WASM capacity maximum / budget | 63.05 MB / 128 MiB | 63.05 MB / 128 MiB |
| Peak analysis workers and service-worker contexts | 3, 2 during handoff | 3, 2 during handoff |
| Jarl and neural completions | 335 Jarl, 110 neural | 1,036 Jarl, 344 neural |
| Successful-progress intervals | 309 (minimum 100) | 1,012 (minimum 278) |
| Lifecycle transitions | 8/8 | 8/8 |
| Controlled cancellations, unexpected failures, optional server analysis requests | 1, 0, 0 | 1, 0, 0 |
| Probe exit status | 1 | 1 |

Both profiles preserve the 60-second warmup, complete all eight lifecycle
transitions, run genuine local Jarl and neural MCTS, satisfy the productive-work,
coverage, absolute-memory, WASM-capacity and disposal gates, and record zero
optional server analysis requests and zero unexpected failures. Compared with the
`44b91a5` NN evidence, RSS growth fell by 41.41 MB (10 m) and 102.86 MB (30 m);
the 30-minute late mean fell from 1,332.98 MB to 879.10 MB, so the previously
unresolved late resident plateau is gone. Heap growth fell from 8.62 to 3.44 MB
and from 7.02 to 4.69 MB. The remaining failure is the maximum sample: the
transient native allocator peak during runtime reinitialization still exceeds 25%
of the warmup baseline, so both profiles return status `1`. [Diagnostic mapping
attribution](evidence/browser-analysis-phase6-oo-memory-diagnostic-fb31efc-2026-12-07.json.gz)

### OO02 live WASM memory capacity

The pinned ORT Web 1.22.0 build keeps its `WebAssembly.Memory` private, so the
probe now installs a passive tracker in every dedicated worker, shared worker and
service-worker realm *before* its first script runs. Chromium's disposable
profile is launched with an ephemeral DevTools endpoint; the probe auto-attaches,
pauses new realms, evaluates the tracker and resumes them. The tracker wraps the
`WebAssembly.Memory` constructor and the two instantiate entry points, records
`WeakRef`s and reports each live buffer's current `byteLength`; it also records
module-defined exported memories. Shared memories are marked and counted once per
renderer and source, and every realm reports `crossOriginIsolated`, so shared and
independent allocations cannot be double counted. This instrumentation runs only
in the probe and is never part of the application bundle or the production API.

Measured capacities on `fb31efc`: the two Jarl/cooperative-search Pyodide realms
hold 20.06 MiB each (20 MiB linear memory plus a 64 KiB instance) and the neural
ORT realm holds 16.78 MiB; the maximum total live capacity is 63.05 MB with zero
shared bytes in both windows. The service worker creates no WASM memory and is
reported as a measured zero. When every analysis realm is disposed the sample
records a measured zero rather than a missing value, and a realm that cannot be
read is reported as unavailable with its reason. Observation coverage is 98.0%
and 99.2% in the measured windows. Regression coverage for the measurement
correctness, module-defined memories, shared-memory de-duplication, unavailable
reports and the budget lives in
`scripts/test_browser_analysis_wasm_capacity.mjs`, executed by the frontend
suite. The acceptance validator now evaluates the measured capacity against the
declared 128 MiB budget instead of carrying an unavailable reason.

### OO03 consolidated final regressions

All seven offline core scenarios ran on clean `fb31efc` through the validated
launcher with a fresh fixture and profile per scenario: **160/160** checks.
Brandubh, Tablut and Copenhagen cold/restarted Jarl passed 27/27 each, the
restarted structural neural MCTS 28/28, origin-unreachable entry 27/27, startup
denial and restart 12/12, and the seeded outstanding receipt through restart
12/12. Cold analysis times were 6.589 s, 3.324 s, 3.343 s and 5.331 s
respectively. The focused storage-policy group passed **8/8** on the same
revision. [Combined core report](evidence/browser-analysis-phase6-oo-core-fb31efc-2026-12-07.json.gz)
· [Policy report](evidence/browser-analysis-phase6-oo-policy-fb31efc-2026-12-07.json.gz)

The genuine receipt lifecycle (53/53), runtime ownership and concurrent pins
(53/53), two-build worker lifecycle and rollback (42/42) and the extended
authorization groups (110/110) remain attached to their own application
revisions as recorded in [Final targeted checks](#final-targeted-checks) and
[NN02 and NN04](#nn02-and-nn04-authorization-and-state-inspection). No new
authorization, receipt or ownership run was claimed for `fb31efc`; those
subsystems are unchanged by this follow-up and their earlier evidence is not
restated as new validation. The recovery UI matrix was not rerun because no
visible behaviour, layout, shared style, shell behaviour or recovery state
changed; the existing 48-combination evidence remains applicable and the two
recovery-relevant core scenarios above were re-executed.

Initial JavaScript is **594,882 raw / 189,823 gzip bytes** and initial CSS is
**115,626 raw / 24,152 gzip bytes**, inside the unchanged budgets. The deferred
runtime, recovery, account-form and Arena top-bar chunks remain deferred.

### OO04 supported database rollback

The supported contract is **snapshot restoration with the previous release**, not
an in-place schema downgrade: `hnefatafl-update --rollback` stops writers,
verifies the matching pre-deployment snapshot and release, and restores the data
directory. [Rollback and recovery](../../installation/updating.md#rollback-and-recovery)

`make deployment-cross-version` with pinned historical sources (0.40.0, 0.41.0,
0.41.1, 0.42 and 0.43 fetched by `scripts/fetch_historical_refs.py`) passed
**10/10** in 48.39 s. That suite creates databases with the genuine historical
code, upgrades the released 0.43 schema with populated accounts, games, history,
ratings, progression and tournament authority, activates the current release,
and exercises the supported rollback/refusal paths with real Uvicorn
subprocesses. [Cross-version record](evidence/browser-analysis-phase6-oo-checks-fb31efc-2026-12-07.json.gz)

The browser-profile half of OO04 remains unverified: the two-build worker probe
still uses a schema-26-compatible fixture rather than a database created by a
genuine populated Phase 5 deployment, so service-worker retirement and
replacement across an actual snapshot restore, and the subsequent Phase 6
redeployment, are not claimed. The rollback gate stays open with that precise
limitation; no reverse migration or production data change was performed.

### OO follow-up checks

`make docs`, lint, formatting, MyPy and TypeScript pass; the production build
passes the bundle budgets. The backend suite reached 89% locally without failures
before the task's time budget ended, so the complete suite runs in CI.
`make deployment-check` reported 284 passed, 1 skipped and 1 failure caused by
the private uv CPython being executed as an unprivileged uid on this host; CI's
privileged job runs that case under native systemd with a copied runtime.
Details are in [the OO checks record](evidence/browser-analysis-phase6-oo-checks-fb31efc-2026-12-07.json.gz).

Keep Phase 6 open: sustained-memory acceptance and the genuine-deployment
browser rollback remain unsatisfied, and the external gates above are unchanged.

## Phase 6 PP follow-up — readiness correctness, observation and acceptance

This round used clean application revision
`dd5b7a6d64d9ac89b29799903dce3b7d6d215998` (dist fingerprint
`87a75b9e6f17059e4224f1c39aeb62cfc3dc23795786dba89aa10b3096b2d1f2`) with
Node 22.23.4, Python 3.12.16, Playwright 1.64.1 and bundled Chromium
156.0.8078.4. Probe, evidence and documentation commits carry their own
provenance. The runtime identity, model publication and disposable fixture were
prepared by `scripts/prepare_browser_analysis_fixture.py` from the pinned
assets; every raw report records its command, source digests, fixture identities
and browser identity.

### PP01 durable readiness and corruption recovery

The durable-readiness shortcut could confirm offline readiness from a historical
record while a cached resource later changed bytes without changing its size or
self-digest headers. The delivery worker already rejected such bytes, but its
verified network fallback neither repaired the entry nor invalidated the stale
readiness record.

The corrected boundary is explicit at every level:

- **Delivery.** The worker classifies a cached rejection as `size-mismatch`,
  `digest-mismatch` or `unreadable`, deletes the invalid entry, and reports
  `RUNTIME_RESOURCE_INVALID` with the runtime identity, path, expected digest and
  size, build, storage generation and observation time. Notifications are bounded
  per resource and reason (10-second window, 64-entry cap). The verified network
  fallback still serves only bytes that match the trusted pin.
- **Document.** The runtime invalidates the affected group's in-memory
  verification and readiness, deletes the durable readiness record only when it
  predates the observed failure, ignores notifications for another runtime
  identity, build or controller generation, and ignores a late notification
  superseded by a newer verification. Offline it does not attempt a repair, so a
  later cold start fails closed with a precise missing-resource error.
- **Repair.** Online it re-runs the existing verified preparation and admission
  path (pin publication, cache admission, size/digest/MIME verification,
  persistent write, readiness acknowledgement) and only then re-asserts
  readiness. Missing size or self-digest metadata now consistently takes that
  full path; a successful full verification repairs the metadata so later
  readiness checks can use it without re-reading every byte.

Production-browser validation on `dd5b7a6` covers a same-size corruption whose
size and self-digest headers stay valid: the delivery worker rejects the cached
bytes, the verified fallback completes the analysis, the entry is rewritten to
the manifest digest, readiness is re-established with a newer `verifiedAt`, and a
cold offline restart afterwards completes local analysis. The earlier
self-consistent-substitution, wrong-pin and missing-resource scenarios still fail
closed offline. Unit coverage adds strict metadata semantics, legacy metadata
repair, same-size corruption deletion, notification classification and bounding,
obsolete-notification rejection, offline invalidation without repair, and
fail-closed behaviour when a repair fails.
[Core reports including the PP01 scenarios](evidence/browser-analysis-phase6-pp-core-dd5b7a6-2026-12-07.json.gz)

### PP02 and PP03 WASM capacity accounting and completeness

The observer now counts independent memories once per live instance even when
sizes and allocation sources match, and never proves shared-allocation identity
from equal capacity, renderer identity or constructor source. Shared memory is
exact only when each observed shared allocation is the sole one for a known
renderer process; otherwise the shared capacity and the exact total are reported
as ambiguous/unavailable instead of being under-counted. Renderer process IDs are
attributed lazily through Chromium tracing only when shared memory actually
appears, so the pinned non-shared configuration pays no attribution cost.

Measurement completeness is enforced rather than assumed:

- Dedicated and shared workers are paused before their first script, instrumented
  and then resumed; service workers are instrumented on attach and reported but
  never treated as an analysis runtime.
- Nested workers are attached the same way. Duplicate attachment sessions are
  de-duplicated by target id, detached targets are dropped, and live analysis
  workers from `Target.getTargets` are reconciled against observed targets.
- A realm instrumented after its first script, an unattached live analysis
  worker, a page/worker auto-attach failure or a page-reported worker count above
  the observed count makes the observation explicitly incomplete. An empty
  observation is never reported as zero unless the page reports no active
  analysis workers and this observer previously saw an analysis realm.
- Module-exported memories are tracked under any export name and for direct
  `WebAssembly.Instance` construction as well as the `WebAssembly.Memory`
  constructor. Tracking is bounded (64 records) with an explicit truncation
  result. Closing the observer settles pending requests and closes the DevTools
  connection.

Measured capacities on `dd5b7a6`: 20.06 MiB for each Jarl/cooperative-search
Pyodide realm and 16.78 MiB for the neural ORT realm; the maximum total was
58.85 MB in the 10-minute window and 63.05 MB in the 30-minute window, with zero
shared and zero ambiguous bytes. Capacity coverage is 585/600 (97.5%) and
1,783/1,800 (99.1%); the largest accepted report age is about 5 seconds because a
worker busy with a long synchronous search pushes its next report only when it
regains its event loop. Capacity is pushed from each realm on a 500 ms heartbeat
and immediately after `memory.grow`, and is sampled without blocking the
acceptance loop. Three Playwright Chromium tests cover early and late
attachment, nested workers, duplicate sessions, growth, disposal, missing
targets, a missing endpoint and unavailable observations; 45 unit checks cover
the tracker and accounting rules.
[Capacity and sustained windows](evidence/browser-analysis-phase6-pp-memory-10m-dd5b7a6-2026-12-07.json.gz) · [30-minute window](evidence/browser-analysis-phase6-pp-memory-30m-dd5b7a6-2026-12-07.json.gz)

### PP05 observer overhead and throughput

Three diagnostic runs used the same application, fixture, browser and workload
with the full observation, capacity-only observation and observation disabled.
All three fail the same diagnostic-only productive-work assertion (33–35 of 37
required active intervals), so that failure is host/workload duration behaviour,
not observation overhead. The measurements show the reduced overhead:

| Observation | Jarl + neural | Samples | Median sampling | Maximum sampling | Capacity coverage |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full (capacity + PSS/DOM/heap) | 44 + 14 | 146 | 23 ms | 106 ms | 121/146 (83%) |
| Capacity only | 44 + 13 | 147 | 6 ms | 75 ms | 134/147 (91%) |
| Disabled | 47 + 14 | 147 | 5 ms | 70 ms | not measured |

Per-sample renderer PSS, DOM counters and worker heap reads moved out of the
acceptance sampler into the diagnostic profile; capacity sampling is push-based
and non-blocking. The sustained workloads recovered the one-second cadence
(600/600 and 1,800/1,800 samples, median sampling 6 ms) and completed 457 and
1,457 local searches, compared with 445 and 1,380 on `fb31efc`.
[Comparison reports](evidence/browser-analysis-phase6-pp-observation-dd5b7a6-2026-12-07.json.gz)

### PP04 sustained-memory acceptance

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window | [601.621 s](evidence/browser-analysis-phase6-pp-memory-10m-dd5b7a6-2026-12-07.json.gz) | [1,802.079 s](evidence/browser-analysis-phase6-pp-memory-30m-dd5b7a6-2026-12-07.json.gz) |
| RSS baseline → peak and growth limit | 901.41 → 1,375.16 MB (+473.75, limit 225.35 MB) | 907.95 → 1,387.88 MB (+479.93, limit 226.99 MB) |
| RSS early → late mean | 904.50 → 904.70 MB | 913.50 → 872.20 MB |
| Page heap baseline → peak and growth limit | 7.53 → 11.40 MB (+3.86, limit 1.88 MB) | 7.59 → 11.66 MB (+4.07, limit 1.90 MB) |
| Sampled intervals | 600/600 (99.7%), median 1,000 ms | 1,800/1,800 (99.9%), median 1,000 ms |
| Live WASM capacity maximum / coverage | 58.85 MB, 585/600 (97.5%) | 63.05 MB, 1,783/1,800 (99.1%) |
| Jarl + neural completions | 344 + 113 | 1,094 + 363 |
| Lifecycle transitions / failures / optional server requests | 8/8, 0, 0 | 8/8, 0, 0 |
| Probe exit status | 1 | 1 |

The peak in both windows follows the genuine session reacquisition transition
(about 14 and 20 seconds after it finishes) and persists while the rebuilt
analysis workers stay alive; the 30-minute late mean is again below the early
mean, so there is no sustained growth. Live JS heaps (8–12 MB per worker), DOM
and WASM capacities stay flat; the diagnostic mapping attribution places most of
the added native memory in the renderer's `[anon:partition_alloc]` regions, and
the same renderer drops by hundreds of megabytes when the document is replaced.
The measurements therefore still fail the peak-growth gate while showing no
sustained leak; the gate is not redefined and the limit is unchanged. The
sampling fidelity is now complete, so the higher measured peak than on
`fb31efc` (446.65/458.45 MB with only 401/1,113 samples) reflects previously
unsampled peaks rather than a new allocation source.

### PP06 consolidated regressions

| Production scenario on `dd5b7a6` | Result |
| --- | ---: |
| Seven-scenario core matrix (adds the PP01 repair checks to each) | **185/185** |
| Genuine receipt lifecycle and local/server exclusion | **53/53** |
| Runtime ownership, concurrent pins, eviction and settlement | **53/53** |
| Storage-policy failure and missed durable retirement | **8/8** |
| Extended authorization lifecycle, group `all` | **109/110** |

The single authorization failure is the back-forward-cache assertion; Chromium
reported `BackForwardCacheDisabledForDelegate` and `BrowsingInstanceNotSwapped`
for the headless shell, so the document was never eligible for restoration. The
freeze/resume lifecycle was likewise unavailable. The assertion is retained; this
is a browser-policy/environment limitation, not an application result. All other
authorization checks, including genuine logout/login, failed invalidation,
offline denial and recovery, and the deferred account paths, passed.
[Core](evidence/browser-analysis-phase6-pp-core-dd5b7a6-2026-12-07.json.gz) ·
[Receipt](evidence/browser-analysis-phase6-pp-receipt-dd5b7a6-2026-12-07.json.gz) ·
[Ownership](evidence/browser-analysis-phase6-pp-ownership-dd5b7a6-2026-12-07.json.gz) ·
[Policy](evidence/browser-analysis-phase6-pp-policy-dd5b7a6-2026-12-07.json.gz) ·
[Authorization](evidence/browser-analysis-phase6-pp-authorization-dd5b7a6-2026-12-07.json.gz)

The two-build worker lifecycle browser probe and the genuine populated Phase 5
deployment rollback with a persistent browser profile were **not** re-executed on
`dd5b7a6`. The supported rollback contract remains snapshot restoration with the
previous release; the genuine historical cross-version suite continues to cover
that mechanism at the deployment/schema level. The browser-profile rollback gate
therefore stays open with this precise limitation, and no reverse migration or
production data change was performed.

Checks for this round are recorded in [the PP checks
record](evidence/browser-analysis-phase6-pp-checks-dd5b7a6-2026-12-07.json.gz).

Keep Phase 6 open: the peak-growth acceptance gate and the genuine-deployment
browser rollback remain unsatisfied, and the external gates above are unchanged.

## Phase 6 QQ follow-up — cache-mutation ownership and final acceptance

Application revision `2151441ade1c1c7611fdb4e3b5f3c1e9a6322985` (dist fingerprint
`21a34d4cde1726bd16ea9dc97fb9c711f841dd1ba4a2fee375a43c4b437100f4`). The final
branch head changes probe scripts and tests only; this fingerprint is the
application bundle, so the production-browser runs below apply to the final
application artifacts. Node 22.23.4, Python 3.12.16, Playwright 1.64.1, Chromium
156.0.8078.4, and the pinned runtime/model from the disposable fixture.

### QQ01 cache mutations are ownership- and generation-aware

The delivery worker no longer deletes a verified-against-cache entry. A runtime
preparation can hold `hnefatafl-analysis-runtime-admission-v1` while it waits for
the intercepted fetch, so taking the same exclusive lock (or deleting
synchronously) inside the fetch would deadlock or delete newly repaired bytes
from a stale verification. The worker instead classifies the rejection
(`size-mismatch`, `digest-mismatch`, `unreadable`, or a missing entry when a
confirmed resource set exists), records the durable marker described below, and
serves the verified network fallback. Deletion and rewrite happen only in the
existing `RuntimeAssetCache.prepare` path, under the admission lock, where a
fresh verification owns the exact bytes being replaced.

Normal first-time cache misses and misses during an in-progress preparation
(admission lock held or pending) are not classified as corruption, so a repair no
longer triggers recursive or redundant preparation. `CacheStorage.match()`
returning `undefined` is handled explicitly. Immutable identities and unrelated
resources are never touched, and the verified network fallback keeps online
analysis working when optional persistence is unavailable.

### QQ02 durable, version-bound readiness invalidation

Readiness now carries a monotonic `version` and a `verification: verified`
marker. Each runtime group additionally has at most one durable corruption
marker containing the readiness version observed when the rejected bytes were
delivered, the storage generation, path, reason and pin identity. A readiness
record is current only when it is complete, bound to the active storage
generation, not retired, and strictly newer than any marker for that generation.
Ordering never uses wall-clock time.

The marker is written inside the worker's transaction **before** any
notification, and the notification throttle is keyed by readiness version, so a
known corruption is never left authoritatively ready because a client missed a
message. Failed marker writes fail closed: that resource is never served from
cache again in that worker's lifetime, and the readiness lookup fails closed.
Repairs write a new readiness version above the marker; an obsolete failure
therefore cannot invalidate a newer repair, and a late notification is ignored by
version. Historical readiness reuse writes nothing and is reported as `reused`,
so it never creates evidence of a new verification.

A page still repairs online through the verified preparation and admission path
and only re-asserts readiness after persistence and acknowledgement; offline it
does not repair and the next start fails with a precise missing-resource error.

Production evidence: same-size corruption with valid metadata is rejected,
the verified fallback completes analysis, a documentless rejection (the only app
document closed before the rejected fetch) durably invalidates readiness, a new
verified preparation repairs it under a higher version, and a cold offline
restart after the repair completes local analysis. Unresolved offline corruption
leaves readiness ineligible and is reported instead of executed. The diagnostic
run recorded zero spurious delivery invalidations during normal preparation.
[Readiness/repair probe](evidence/browser-analysis-phase6-qq-readiness-repair-2151441-2026-12-07.json.gz)

### QQ03 instrumentation evidence is session- and context-bound

Every install attempt records its session, a unique token, whether the realm was
paused before its first script, and the installation result. A target is
`early` only when a paused attempt's own token is present in the live realm; a
duplicate attachment never promotes a target merely because another session was
paused, and a failed first installation stays unavailable. Attachment handling is
serialized per target, attempts are bounded, and a tracker that disappears from a
live realm (execution-context replacement) is reported as replaced/unavailable
rather than reused as a complete total. New page targets are paused until their
session auto-attach is enabled while the page is still paused, so a worker created
by the page's first script is paused before execution. If auto-attach cannot be
enabled, the page is resumed and any missed worker is classified as
late/incomplete rather than assumed instrumented.

Five unit checks were added (47 total) and four real-Chromium tests cover early
and late attachment, a failed/legacy first installation, successful and failed
duplicate sessions, context replacement, nested workers, growth, disposal,
missing targets and a missing endpoint.
[Observation runs](evidence/browser-analysis-phase6-qq-observation-2151441-2026-12-07.json.gz)

### QQ04 sustained-memory acceptance

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window | [603.823 s](evidence/browser-analysis-phase6-qq-memory-10m-2151441-2026-12-07.json.gz) | [1,802.023 s](evidence/browser-analysis-phase6-qq-memory-30m-2151441-2026-12-07.json.gz) |
| RSS baseline → peak and growth limit | 897.4 → 1,341.8 MB (+444.43, limit 224.34 MB) | 899.6 → 1,357.2 MB (+457.62, limit 224.89 MB) |
| RSS early → late mean | 900.1 → 923.7 MB | 905.6 → 877.7 MB |
| Page heap growth / limit | +4.15 / 1.67 MB | +4.43 / 1.76 MB |
| Sampled intervals | 593 (0.98/s, median 1,000 ms) | 1,792 (0.99/s, median 1,000 ms) |
| Live WASM capacity / coverage | 63.05 MB, 578/593 (97.5%) | 63.05 MB, 1,776/1,792 (99.1%) |
| Jarl + neural completions | 323 + 106 | 1,058 + 351 |
| Transitions / unexpected failures / optional server requests | 8/8, 0, 0 | 8/8, 0, 0 |

Both windows complete all lifecycle, productive-work, coverage, disposal and
zero-optional-server gates; the WASM-capacity gate is available with no
ambiguity. Peak RSS and heap growth remain above the unchanged limits, and the
10-minute late mean is slightly above its early mean because the
reacquisition-induced peak persists until the retirement transition; the
30-minute late mean is below its early mean, so there is no sustained growth.
The measured improvements from removing spurious repair churn and the delivery
call are 29.3 MB (10 m) and 22.3 MB (30 m) versus the PP run. The remaining peak
is native renderer allocator retention (PartitionAlloc) after genuine Pyodide/ORT
worker reconstruction; live JS heaps, DOM and WASM capacities stay flat and the
same renderer releases the memory when its document is replaced. No further
application-level optimization is supported by the evidence. A separate proposal
for owner consideration is recorded in the roadmap; the acceptance limits are
not changed.

### QQ05 final regressions and BFCache

| Production scenario on `2151441` | Result |
| --- | ---: |
| Seven-scenario core matrix (including QQ01/QQ02 corruption-repair checks) | **210/210** |
| Genuine receipt lifecycle and local/server exclusion | **53/53** |
| Runtime ownership, concurrent pins, eviction and settlement | **53/53** |
| Storage-policy failure and missed durable retirement | **8/8** |
| Extended authorization lifecycle, group `all` | **110/110** |

The authorization run used the **full Chromium build**
(`PLAYWRIGHT_CHROMIUM_CHANNEL=chromium`) with Playwright's default
`--disable-back-forward-cache` argument removed. Chromium then performed genuine
back-forward-cache restoration (`backForwardCacheRestored: true`, no denial
reasons) and the real production recovery document revalidated on restore; the
assertion was not weakened and no synthetic `pageshow` was used. The headless
shell remains unable to restore the cache, which explains the earlier failure.
[Core](evidence/browser-analysis-phase6-qq-core-2151441-2026-12-07.json.gz) ·
[Receipt](evidence/browser-analysis-phase6-qq-receipt-2151441-2026-12-07.json.gz) ·
[Ownership](evidence/browser-analysis-phase6-qq-ownership-2151441-2026-12-07.json.gz) ·
[Policy](evidence/browser-analysis-phase6-qq-policy-2151441-2026-12-07.json.gz) ·
[Authorization](evidence/browser-analysis-phase6-qq-authorization-2151441-2026-12-07.json.gz)

The two-build worker lifecycle browser probe and the genuine populated Phase 5
deployment rollback with a persistent browser profile were not re-executed. The
supported rollback contract remains snapshot restoration with the previous
release (never an in-place downgrade), and the genuine historical cross-version
suite continues to cover it at the deployment/schema level. The browser rollback
gate stays open with this precise limitation; no reverse migration or production
data change was performed.

Keep Phase 6 open: the peak-growth acceptance gate, the two-build worker rerun and
the genuine-deployment browser rollback remain unsatisfied, and the external
gates above are unchanged.

## Phase 6 RR follow-up — invalidation ownership and publication ordering

Application revision `6982ed665985568638eb8b90e0ca6c82eab329cc` (dist fingerprint
`aeeea183e6a3fb1155d8669fc8c2a9d1f9c54343e59ec487780f5236d420723d`). The final
branch head changes one probe script only; the application bundle fingerprint is
unchanged. Node 22.23.4, Python 3.12.16, Playwright 1.64.1, Chromium
156.0.8078.4, pinned runtime `f3ecddcc933ef130` and the disposable fixture.

### RR01 invalidation does not depend on preparation scheduling

Known corruption of an existing entry is now always durably invalidated,
regardless of whether an unrelated runtime identity, group or file is being
prepared or an admission request is merely pending. A missing entry is
classified as corruption only when a previously confirmed resource set existed
for that runtime, group and storage generation; ordinary first-time preparation
misses and the exact-resource repair already in progress are not reclassified.
Removing the lock-based suppression is safe because the delivery worker never
mutates Cache Storage, so there is no lock to acquire from an intercepted fetch
whose requesting preparation already holds it. The document records the group it
is currently verifying and defers duplicate repair while it owns that
verification; its conditional publication (below) rejects the attempt if a
corruption marker was committed meanwhile. Verified network fallback and
online analysis remain unchanged.

Production evidence: a real `hnefatafl-analysis-runtime-admission-v1` Web Lock
held by another controlled document does not suppress invalidation of a corrupt
runtime asset fetched by a second document; the readiness/repair probe passes
40/40, including documentless invalidation, the lock-held case, absence of a
delivery deadlock, repair above the marker and a cold offline restart. The core
matrix is 225/225. The diagnostic recorded zero spurious invalidations during
normal preparation.
[Readiness/repair probe](evidence/browser-analysis-phase6-rr-readiness-repair-6982ed6-2026-12-07.json.gz)

### RR02 failed invalidation is explicit and recoverable

The corruption-marker transaction reports `recorded` only after it commits. A put
scheduled and then aborted reports `aborted`; obsolete generations or a newer
marker report `stale`; an unavailable database reports `unavailable`. A transient
abort is retried once; if the marker still cannot be committed, the worker
deletes the durable readiness record in a separate transaction so a transient
write failure cannot leave a corrupt resource authoritatively ready, and it
reports both outcomes in the notification together with the readiness-deletion
result. A verified delivery clears the same-session guard, and the next delivery
after a worker restart re-verifies the cached bytes and retries invalidation.

Where all persistence mechanisms are unavailable the guarantee is explicitly
session-only: the worker refuses to serve that resource from cache and every
delivery re-verifies and rejects corrupt bytes, so no unverified code executes
and offline analysis fails at delivery, but no durable marker or readiness
deletion can be claimed. Unit tests use a failing/fake IndexedDB to cover commit,
abort, stale, generation retirement and the readiness-deletion fallback.

### RR03 readiness publication is bound to its verification attempt

Before reading any bytes, a verification attempt records the corruption-marker
version for the group. Publication advances the readiness version above the
marker only if no newer marker was committed meanwhile; otherwise the attempt is
rejected as stale, in-memory readiness is not re-asserted, and a bounded number
of online retries is scheduled while the next analysis always retries. The
historical metadata shortcut re-reads durable readiness after the file-size
inspection so an invalidation committed during the lookup cannot be ignored, and
historical reuse still writes no readiness evidence. Publication remains bound to
exact runtime identity, build, storage generation, runtime ownership and
operation cancellation, and ordering never uses wall-clock time.

### RR04 observer ordering documentation

The observer enables worker auto-attach for a page session while the page is
still paused and only then resumes it, so a worker created by the page's first
script is paused before execution; if auto-attach cannot be enabled the page is
resumed and any missed worker is classified incomplete. The documentation now
states this implementation ordering, and a Chromium regression creates a worker
synchronously in a new page's first script and asserts the observation is either
complete with session-bound early evidence or explicitly incomplete with no
total.

### RR05 sustained memory

| Metric | 10 minutes | 30 minutes |
| --- | --- | --- |
| Measured window | [602.134 s](evidence/browser-analysis-phase6-rr-memory-10m-6982ed6-2026-12-07.json.gz) | [1,801.036 s](evidence/browser-analysis-phase6-rr-memory-30m-6982ed6-2026-12-07.json.gz) |
| RSS baseline → peak and growth limit | 903.77 → 1,351.93 MB (+448.15, limit 225.94 MB) | 898.88 → 1,364.01 MB (+465.13, limit 224.72 MB) |
| RSS early → late mean | 904.3 → 917.3 MB | 905.3 → 879.6 MB |
| Page heap growth / limit | +4.86 / 1.76 MB | +4.31 / 1.78 MB |
| Sampled intervals | 592 (median 1,000 ms) | 1,791 (median 1,000 ms) |
| Live WASM capacity / coverage | 60.12 MiB, 580/592 (98.0%) | 60.12 MiB, 1,777/1,791 (99.2%) |
| Jarl + neural completions | 326 + 107 | 1,052 + 349 |
| Transitions / unexpected failures / optional server requests | 8/8, 0, 0 | 8/8, 0, 0 |

Both windows pass every non-growth gate with complete sampling and no ambiguity;
peak RSS and heap growth remain above the unchanged limits. The 30-minute late
mean is below its early mean; the 10-minute late mean is slightly above because
the reacquisition peak persists until retirement. The residual allocation is
native renderer memory after genuine runtime reconstruction, and no further
application-level optimization is supported by the evidence. The separate owner
proposal remains a proposal; no limit or validator was changed.

### RR06 regression matrix and remaining lifecycle validation

| Production scenario on `6982ed6` | Result |
| --- | ---: |
| Seven-scenario core matrix (including corruption, documentless and lock-held repair checks) | **225/225** |
| Genuine receipt lifecycle and local/server exclusion | **53/53** |
| Runtime ownership, concurrent pins, eviction and settlement | **53/53** |
| Storage-policy failure and missed durable retirement | **8/8** |
| Extended authorization lifecycle, group `all` | **110/110** |

The authorization run again used the full Chromium build with Playwright's
default `--disable-back-forward-cache` removed and performed genuine back-forward
cache restoration (`backForwardCacheRestored: true`, no denial reasons). The
two-build service-worker lifecycle probe and the genuine populated Phase 5
deployment rollback with the same browser profile were **not executed** on this
revision: the probe requires a Phase 5 (0.43) production build plus its
schema-26 populated fixture, and the genuine rollback requires the supported
updater/systemd deployment and snapshot restoration, which are unavailable in
this container without native systemd. The genuine historical cross-version
suite continues to validate the deployment and snapshot mechanism (10/10). Those
gates stay open with this precise limitation; no reverse migration or production
data change was performed.

## Phase 6 finalization — S1 readiness correctness, cross-build lifecycle and memory model

Final production runs used application revision
`f5a610dfcb2587147be68f9fa4f019353f5e7377` (frontend `40e25e6`, distribution
fingerprint recorded in each report). Chromium 156.0.8078.4, Node 22.23.4,
Python 3.12.16. Later commits change probe scripts, tests and documentation
only; the frontend fingerprint is unchanged.

### S1 — final readiness-state correctness

The canonical [state model](../../development/browser-analysis.md#readiness-state-model-and-invariants-phase-6)
now names every identity, revision, ownership rule and transition. The
following defects were corrected and regression-tested.

| Requirement | Result |
| --- | --- |
| **SS01** generation-safe fallback invalidation | A stale observation is a terminal no-op: it is never retried, deletes nothing and notifies nobody. Fallback readiness deletion is limited to genuine persistence failures (`aborted`/`unavailable`) and, inside one transaction, re-checks the active policy generation, the exact build/runtime/group record and the observed readiness version, so it cannot remove newer verified readiness or touch a newer generation. Verified network fallback is unchanged. |
| **SS02** monotonic corruption ordering | Every applicable corruption event advances a dedicated corruption-state revision, even at an unchanged readiness version. A verification attempt observes both version and revision before reading bytes; conditional publication rejects an attempt superseded by either. Repeated corruption therefore cannot disappear behind an unchanged readiness version, and an obsolete observation cannot invalidate a newer repair. The marker stays one bounded record per group; notification throttling remains version-keyed and independent. |
| **SS03** local/durable readiness and ownership | Preparation ownership uses a per-group token, so overlapping or cancelled attempts cannot release a newer attempt's ownership. Repairs are bound to the runtime, group and storage generation they started in. Local readiness is reconciled after asynchronous publication; disposal, cancellation or a missing/invalid durable record clears it. Fast-path reuse still re-reads durable readiness after metadata inspection. |
| **SS04** evidence provenance | Historical RR evidence was renamed from the erroneous `6982edd` abbreviation to the verified `6982ed6`; full commit identifiers inside the evidence remain unchanged. |

Coverage: 329 browser-analysis unit tests (including commit/abort/stale/
generation transaction outcomes and token ownership), 5 Chromium observation
tests, and a 43/43 offline readiness/repair probe. The probe adds real IndexedDB
assertions for an obsolete observation, two applicable events at one readiness
version (revision 1→2→3) and the guarded fallback deletion, plus the existing
real Web Lock case. No deadlock, unbounded repair loop, integrity, authorization
or UI regression was observed.

### S2 — cross-build lifecycle and genuine rollback

The standalone two-build probe passed **42/42** on the same application revision
with three pinned builds and the same persistent profile:

| Build | Identity |
| --- | --- |
| A | `f5a610d` Phase 6, distribution `b8a64d06…` |
| B | `0933b28` Phase 6, distribution `51bd1602…` |
| Phase 5 | tag `0.43` (`4b3a6b9`), distribution `569d5f70…` |

It validates A installation and persistent offline preparation, cold offline
analysis, B installation with A documents active, a real waiting worker and
continued A operation, interrupted B installation without a recovery claim,
controller replacement, an offline restart before B preparation, complete graph
repair through the existing lease, cross-build readiness invalidation,
corruption markers across storage generations, retirement/reactivation,
unrelated-resource preservation, rollback to the genuine Phase 5 release,
re-upgrade, and genuine cold offline recovery after re-upgrade. The Phase 5
fixture is created by the release's own code with a `scripts/prepare_browser_analysis_phase5_fixture.py` staging helper; no second deployment mechanism was added.

**Genuine native deployment rollback: not executed.** The supported contract is
snapshot restoration with the previous release through the updater/systemd
deployment. This container has no native systemd or updater unit, no supported
pre-upgrade snapshot tooling, and no disposable VM/CI target with those
capabilities; its only Docker-less process is the development launcher. The
executable procedure, exact identities, prerequisites, assertions and cleanup
are documented in
[platform-validation-phase6.md](platform-validation-phase6.md#genuine-native-deployment-rollback)
and `docs/development/setup.md`. No reverse database migration and no
production data were used. The historical cross-version suite remains at 10/10.

### S3 — multidimensional memory acceptance (non-authoritative)

The legacy schema-3 gates remain authoritative. Both final windows still fail
the legacy *growth* thresholds while passing the absolute budget:

| Metric | 10 min | 30 min |
| --- | ---: | ---: |
| Process-tree peak / absolute budget | 1,282.2 / 2,048 MB | 1,296.1 / 2,048 MB |
| Legacy growth / threshold | **428.2 / 213.5 MB** | **437.6 / 214.6 MB** |
| Early → late mean RSS | 857.1 → 873.4 MB | 863.1 → 839.6 MB |
| Legacy heap growth / threshold | **4.70 / 1.73 MB** | **4.98 / 1.78 MB** |
| Sampling / maximum interval | 586 / 9,864 ms | 1,793 / 9,756 ms |
| WASM coverage / maximum | 566/586, 60.1 MiB | 1,778/1,793, 60.1 MiB |
| Jarl + neural completions | 257 + 84 | 1,049 + 348 |

The original evaluator (`spikes/browser_offline/memory_acceptance_v2.py`, profile
`phase6-memory-2` v1) separates absolute peak, per-transition reconstruction
overhead, settling time, comparable-window steady growth, excess memory-time,
post-disposal retention, heap, WASM capacity and productive work. It is computed
over the same samples and reported as `proposedAcceptance`; it does not alter the
legacy result and is not authoritative until owner approval.

| Proposed criterion | Limit | 10 min | 30 min |
| --- | --- | --- | --- |
| A absolute process-tree peak | 2,048 MB | pass (1,282) | pass (1,296) |
| B transient per transition | +640 MB / +75 % / 240 s | pass (max +87.9) | pass (max +158.4) |
| C settling to warmup envelope +10 % | 90 s preserved / 240 s restarted, 20 s hold | **unavailable** (last transitions end too near the window end) | **fail** (signed expiry and revocation plateaus persist to the next transition) |
| D early/late steady growth | 96 MB or 10 %, slope 64 KiB/s | **unavailable** (no 60 s late window after the final transition) | pass (−41.4 MB) |
| E excess memory-time | 10 % of envelope × window | pass (38,649 / 56,446 MB·s) | pass (128,497 / 168,403 MB·s) |
| F post-disposal | zero workers/leases/ops, +512 MB | pass | pass |
| G heap | 384 MB peak / 32 MB growth | pass (11.1 / 1.1) | pass (11.5 / 1.0) |
| H WASM capacity | 128 MiB, ≥80 % coverage, no ambiguity | pass | pass |
| I productive work | unchanged workload gates | pass | pass |

Historical calibration over 15 phase-6 runs (MM/NN/OO/PP/QQ/RR, 10 and 30
minutes) shows process-tree peaks of 1,230–1,444 MB and per-transition increases
of 16–210 MB. The legacy failure is the *cold-start baseline* comparison: growth
is measured from the first post-warmup sample to the absolute peak, which
conflates initial reconstruction with transition peaks and therefore exceeds 25 %
even when early and late stable means are flat or lower. The proposed thresholds
are declared before evaluation and are not derived from the lowest passing run:
2,048 MB keeps the shipped budget (42 % headroom above the observed maximum);
640 MB/75 % is ~3× the observed transient maximum; 96 MB/10 % matches a
no-detectable-growth band; the 10 % memory-time budget bounds a persistent
plateau while allowing bounded reconstruction; 512 MB/32 MB bound native
retention and heap growth. A separate per-platform profile is not introduced
because no materially different platform evidence exists yet.

The evaluator has 17 deterministic synthetic-trace tests covering stable
workloads, bounded reconstruction, excessive peak, slow recovery, repeated
increasing peaks, linear growth, persistent elevation, failed disposal, missing
samples near a peak, ambiguous WASM, insufficient work, an inflated baseline,
irregular sampling, boundaries, overlapping transitions, incomplete traces,
invalid timestamps and absent identity. **Owner approval is required before
these criteria replace the legacy gate; until then the memory gate remains
open.**

#### Corrected historical evaluation (TT04–TT07)

The v1 table above records the original decision only. Its transient peaks,
settling times and post-disposal passes are superseded. Replaying the 14
non-trial 10- and 30-minute traces from MM through S1 with v2 found no
timestamped post-disposal RSS and page-heap window in any of them. Neither the
last three productive samples nor a single idle reading establishes retention.
The traces also lack the per-completion strength checks and complete probe
provenance now required. They cannot establish proposed acceptance.

For S1, the largest observed increases through the next transition were
189 and 241 decimal MB (rounded down), including delayed reconstruction.
The short window lacks conclusive recovery and a comparable late minute.
The long window fails transient duration and settling while passing the matched
steady windows. Both still pass the absolute RSS, excess memory-time and live
WASM criteria. Original samples and authoritative decisions are unchanged.
The [measurement contract](../../development/browser-analysis.md#sustained-memory-acceptance-model)
describes the revised non-authoritative evaluation.

### S4 — platform validation

Desktop Chromium 156 is the only actually executed platform. The runbook records
the tested capability set (WASM, SIMD, storage quota, service worker, Web Locks,
IndexedDB, Cache Storage, BFCache, offline restart) and explicitly lists
desktop Firefox, desktop WebKit/Safari, Android Chromium, iOS Safari and
low-memory desktop profiles as **not executed**. No physical device, device farm
or WebGPU-capable adapter is available here, and Playwright's Firefox/WebKit
builds are not installed; these are the exact missing prerequisites, not a
generic environment statement. Physical-device validation, verified GPU
execution and OS-level suspension therefore remain open external gates. No
production device-degradation change was made because no tested device
demonstrated a need.

### Consolidated final acceptance matrix

| Item | Result |
| --- | --- |
| Core scenarios (brandubh, tablut, copenhagen, neural, origin-unreachable, auth-denied) | **228/228** |
| Offline readiness/repair probe (incl. Web Lock and SS01/SS02 transactions) | **43/43** |
| Genuine receipt lifecycle and local/server exclusion | **53/53** |
| Runtime ownership, concurrent pins, eviction, settlement | **53/53** |
| Storage-policy failure and durable retirement | **8/8** |
| Extended authorization lifecycle, group `all`, genuine BFCache | **110/110** |
| Two-build service-worker lifecycle incl. Phase 5 rollback/re-upgrade | **42/42** |
| Chromium WASM observation tests / unit accounting | **5/5**, 47 checks |
| Sustained 10-minute and 30-minute workloads | Executed; **legacy growth gate fails**, all other legacy gates pass; proposed model non-authoritative |
| UI recovery smoke | Offline recovery entry, corrupt-byte rejection, repair and cold restart in the offline probe; full UI matrix in CI |
| Genuine native deployment rollback | **Not executed** (prerequisites and procedure documented) |
| Physical devices, Firefox/WebKit, Android/iOS, OS suspension | **Not executed** |
| Verified GPU execution, competitive-model strength, redistribution licensing, Copenhagen depth-5, K10 | **Open external/owner gates** |
| Memory acceptance policy approval | **Owner decision required** |

### Final evidence

- [Core matrix](evidence/browser-analysis-phase6-s1-core-f5a610d-2026-12-12.json.gz)
- [Receipt lifecycle](evidence/browser-analysis-phase6-s1-receipt-f5a610d-2026-12-12.json.gz)
- [Runtime ownership](evidence/browser-analysis-phase6-s1-ownership-f5a610d-2026-12-12.json.gz)
- [Storage policy](evidence/browser-analysis-phase6-s1-policy-f5a610d-2026-12-12.json.gz)
- [Authorization and BFCache](evidence/browser-analysis-phase6-s1-authorization-f5a610d-2026-12-12.json.gz)
- [Two-build worker lifecycle and rollback](evidence/browser-analysis-phase6-s1-worker-lifecycle-f5a610d-2026-12-12.json.gz)
- [10-minute sustained workload](evidence/browser-analysis-phase6-s1-memory-10m-f5a610d-2026-12-12.json.gz)
- [30-minute sustained workload](evidence/browser-analysis-phase6-s1-memory-30m-f5a610d-2026-12-12.json.gz)

Keep Phase 6 open: the authoritative sustained-memory acceptance gate, the
genuine native deployment rollback, physical-device/Firefox/WebKit validation,
the external gates and the owner decisions on the memory policy and K10 remain
unsatisfied.

## Phase 6 TT acceptance and local advisor coverage

Application `467f57b13b9f62db7660cc8bb2d82207f0be82fc` was built clean with
distribution SHA-256 `f09e7fbdb4a4f69dee92002636a62ce39ac18a14cdd350ee006ee6491eaaeaa6`
and runtime `e9ce0328da6b25cd`. The browser probes used Chromium 156.0.8078.4
on Linux and isolated fixtures. The model was a validated structural Brandubh
export. Production code did not change between workloads. The linked JSON
retains measurement samples and build identities with local paths and sensitive
values redacted. Phase 6 remains open.

### Functional results

| Scenario | Result | Observation |
| --- | --- | --- |
| [Core and repair](evidence/browser-analysis-phase6-tt-core-467f57b-2026-12-14.json.gz) | Passed 267/267 | Brandubh, Tablut and Copenhagen each passed 48 checks, neural 49, origin unreachable 48, denial and pending retirement 13 each. Includes repeated corrupted Cache Storage deliveries with two controlled documents and conditional publication in IndexedDB. |
| [Advisor picker](evidence/browser-analysis-phase6-tt-core-467f57b-2026-12-14.json.gz) | Passed 69/69 | Browser-only mode with WebGPU enabled. Ten changes across all presets, custom algorithms and the published model produced suggestions and score meters. After a cold restart, Seer ran on a different position. |
| [Completed online](evidence/browser-analysis-phase6-tt-completed-467f57b-2026-12-14.json.gz) | Passed 12/12 | Two authenticated players completed a real match. With the server stopped, the Hall of records restored the signed replay and updated the board and score on navigation. Live play, spectators, unrelated accounts and expired grants were denied. |
| [Browser-first integration](evidence/browser-analysis-phase6-tt-integration-467f57b-2026-12-14.json.gz) | Passed 29/29 | Warm offline Jarl and neural search, plus policy-permitted fallback for a six-second classical budget and historical receipt recovery. |
| [Receipt lifecycle](evidence/browser-analysis-phase6-tt-receipt-467f57b-2026-12-14.json.gz) | Passed 53/53 | Local execution and optional server computation mutually excluded each other. |
| [Ownership](evidence/browser-analysis-phase6-tt-ownership-467f57b-2026-12-14.json.gz) | Passed 53/53 | Multiple runtime identities, concurrent pins, cache operations, eviction and settlement. |
| [Authorization](evidence/browser-analysis-phase6-tt-authorization-467f57b-2026-12-14.json.gz) | Passed 110/110 | All groups, including genuine back-forward cache restoration in full Chromium, expiry and cross-document revocation. |
| [Storage policy](evidence/browser-analysis-phase6-tt-policy-467f57b-2026-12-14.json.gz) | Passed 8/8 | Failed policy reads, retirement and reactivation. |
| [Worker lifecycle](evidence/browser-analysis-phase6-tt-lifecycle-467f57b-2026-12-14.json.gz) | Passed 42/42 | Builds A and B (`0933b28`), release `0.43` (`4b3a6b9`) and re-upgrade in one profile with separate compatible storage. |
| [Recovery UI](evidence/browser-analysis-phase6-tt-ui-467f57b-2026-12-14.json.gz) | Passed 73/73 | 48 theme, language, viewport and scale combinations. The desktop and mobile gameplay, replay and local 1v1 Playwright selection also passed 4/4. |
| WASM observation | Passed | 5/5 Chromium observation tests, 47 accounting checks and 26 probe safety checks. |

The initial picker run at `a490d47` restored Jarl after switching to Seer.
The account-scoped grant list was in key order. Recovery now verifies the latest
game version and advisor revision and fails closed if that grant is invalid.
The probe compares offline metrics after all online settings changes. A worker
with no WebGPU adapter completed neural analysis through local WASM with the
same verified model and 1,024 simulations. No GPU placement was established.

The initial lifecycle probe missed B's pending status while A was still
searching after reconnection. The integration probe also supplied a placeholder
account to signed-grant verification. Probe revision `27fe2ad` waits for A to
complete while keeping its document open and passes the actual session account
in the integration probe. Both reruns used the unchanged clean distribution.
The receipt launcher required explicit release and barrier-log paths before
it could start.

### Memory and throughput

Both models evaluated the same samples. Each run completed all eight lifecycle
transitions with no unexpected failures or optional server analysis. All
classical runs used depth 3 with Shield maiden and a five-second budget. The
neural runs used 32 simulations with the original budget. All memory values
below are MiB. Growth is peak minus the first measured value.

| Observation | [10 minutes](evidence/browser-analysis-phase6-tt-memory-10m-467f57b-2026-12-14.json.gz) | [30 minutes](evidence/browser-analysis-phase6-tt-memory-30m-467f57b-2026-12-14.json.gz) |
| --- | ---: | ---: |
| Measured seconds / samples | 600.808 / 591 | 1,802.422 / 1,794 |
| Brandubh, Tablut, Copenhagen, neural completions | 113, 108, 107, 108 | 357, 352, 352, 352 |
| Process-tree RSS peak / absolute budget | 1,277.48 / 2,048 | 1,291.48 / 2,048 |
| RSS growth / authoritative limit | **421.74 / 213.93 failed** | **431.89 / 214.90 failed** |
| Heap growth / authoritative limit | **4.06 / 1.66 failed** | **4.66 / 1.70 failed** |
| Early / late average RSS | 858.05 / 868.48 | 862.26 / 834.89 |
| Usable WASM samples / peak | 575 / 56.125 | 1,589 / 60.125 |
| Maximum transient increase | 224.35 | 229.57 |
| Post-disposal RSS change / surviving heap | −288.85 / 8.80 | −284.89 / 8.53 |

**Authoritative result** — both workloads failed. The longer run also had a
193.959-second gap between usable WASM observations after session revocation.
The probe reported a realm instrumented after its first script. The capacity
peak and overall coverage passed, but that gap failed the continuity requirement.

**Proposed v2 result** — no pass. A, E, F, G, H, I and K passed in both runs.
B and C were incomplete in the shorter run and failed in the longer run for
quota repair, expiry and revocation. D lacked comparable short windows and
passed in the longer run. J passed in the short run and retained the long
run's WASM gap failure. Seven timed observations over 30 seconds after each
disposal showed zero analysis workers and settled resource ownership. These
observations cannot identify an avoidable allocator source. The proposal
remains non-authoritative pending owner approval.

The short workload completed **436** searches against RR's 433 and S1's 341.
First observed progress was 15.25, 15.19 and 15.21 seconds respectively.
Transitions occupied 53.1, 54.6 and 113.0 seconds. S1 spent 31.9 seconds on
runtime replacement and 33.0 seconds on quota repair, compared with 8.6 and
6.1 seconds here. Counting only adjacent sample pairs entirely within a
productive stretch of the measured window gives 388 completions in 537.86
seconds here, 383 in 535.84 for RR and 296 in 480.01 for S1. Both transition
time and productive throughput differed in S1. The 30-minute totals were
1,413, 1,401 and 1,397. The short regression did not reproduce. These
observations do not establish a cause for optimization.

**Unavailable** — verified GPU execution, competitive neural strength,
redistribution clearance and Copenhagen depth-5 acceptance. **Not executed** —
native deployment snapshot rollback, physical devices, Firefox/WebKit and OS
suspension. **Owner approval required** — memory policy changes and K10.

## Advisor startup and switching during updates

On 2026-12-15 a local Brandubh probe used Chromium 156.0.8078.4, runtime
`2d3f54843b698aff`, browser-only mode, WebGPU enabled and a 3,600-second grant
window. It drove the production Analytics picker on loopback. Times include
rendering and authorization. The initial result was measured from navigation
with the probe's depth-3 Jarl configuration. Subsequent switches used the
presets in order (Shield maiden, Shield bearer, Seer, Jarl, Shield bearer,
Jarl, Seer). Each column represents one run on this host.

| Measurement | Before, `25571be` | After, distribution `e541fc46140d` |
| --- | ---: | ---: |
| Initial result in a fresh profile | 5.76 s | 4.79 s |
| Shield maiden | 1.40 s | 0.26 s |
| Shield bearer | 1.37 s | 0.26–0.32 s |
| Seer | 6.39–6.41 s | 5.36–5.38 s |
| Jarl | 6.38–6.40 s | 5.40–5.43 s |
| Completed browser requests per switch | 119–120 | 5–6 |

A separate update test started from copies of the same populated profile.
To reproduce the mismatch before the fix, the fixture served the original
entry under a new filename and updated its shell and inventory references.
The previous worker retained control. The original code attempted registration
17 times and timed out at 180 seconds before dispatching the search. With
the patched build, the initial result appeared in 4.10 seconds while the
replacement worker was still waiting. Offline readiness for that build
requires the new controller. The latency check leaves the sustained-memory
and external gates above open.
