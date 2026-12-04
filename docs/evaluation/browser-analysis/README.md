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
to three processes. The final 10-minute RSS peak followed quota repair. The
30-minute peak followed the signed-expiry transition, with about 929 MiB in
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

Keep Phase 6 open. The sustained browser RSS and JavaScript heap growth gates
failed, live WASM capacity was unavailable, and the extended authorization run
did not complete. Physical devices, OS-level suspension, verified GPU execution,
competitive-model strength, redistribution licensing, Copenhagen depth-5 and K10
owner approval remain open.
