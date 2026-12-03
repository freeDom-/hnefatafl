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
  startup-rejection eager evidence, listener/deadline cleanup, and completes the
  production authorization lifecycle: A1/A1a/A1c, A1b neural failed-invalidation
  restart with exact grant/catalogue and offline neural MCTS, A2 expiry during
  search with an unpublished delayed result and known revocation, and A3
  hidden/foreground and backward-clock elapsed expiry (57/57 on `56d7064`):
  [`browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json`](evidence/browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json). The
  lifecycle probe now also validates deferred reconciliation after failed logout
  **and** login invalidation (A1a) and a completely restarted unrelated denied
  replay (A1c): 36/36 checks on `bb9a265` with separate application/probe
  provenance:
  [`browser-analysis-phase6-ii-authorization-lifecycle-bb9a265-2026-12-03.json`](evidence/browser-analysis-phase6-ii-authorization-lifecycle-bb9a265-2026-12-03.json).
  A1b neural failure/restart, A2 live expiry/revocation, A3 suspension/page
  restoration, two-build upgrade/rollback, browser quota/interrupted preparation,
  sustained-memory lifecycle and screenshots remain open.
  Live expiry/revocation/suspension production phases, two-build service-worker
  upgrade/rollback, actual browser quota and interrupted preparation,
  sustained-memory lifecycle and the screenshot matrix remain open.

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
  Storage-pressure, concurrent-tab, service-worker update/rollback, live revocation
  and sustained-memory gates remain open, so this section does not claim Phase 6
  production acceptance.

Do not convert a software validation into a competitive or production claim. Read
the roadmap's status table before assigning further work, and check current pull
request/merge state because it is a point-in-time record.
