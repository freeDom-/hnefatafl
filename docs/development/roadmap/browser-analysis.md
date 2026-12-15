# Browser-side analysis roadmap

Canonical roadmap for high-strength browser-side Hnefatafl analysis. It tracks
every phase, its scope, dependencies, acceptance criteria, current status and
validation evidence. Update this document in every PR that touches browser-local
analysis and include the phase table in the pull request description.

Related: [Phase 2 validation](../../evaluation/browser-analysis/browser-analysis-phase2.md) ·
[Phase 1 validation](../../evaluation/browser-analysis/browser-analysis-phase1.md) ·
[Phase 0 feasibility](../../evaluation/browser-analysis/browser-analysis-prototype.md) ·
[browser neural feasibility](../../evaluation/browser-analysis/browser-neural-feasibility.md) ·
[isolated spike](../../../spikes/browser_offline/README.md) ·
[documentation index](../../../README.md).

**Current integration revision:** Phase 5 transparent browser-first integration was
reviewed and merged in PR #129; PR #130 then reorganized the canonical
documentation. The Phase 5 head reviewed in the ninth review was
`09e07f7c2edb28121bd34fcc746cfaa486cb4f2e`; its S01 admission-classification
correction is implemented on the Phase 6 branch. The server owns a deployment
execution policy (`browser_only`, `browser_preferred`, `server_only`, `disabled`);
the existing analysis UI executes locally without a player-facing mode selector
and falls back to the server only under `browser_preferred` and only for
classified failures. Warm offline Jarl and neural searches were validated in a
production browser build. Phase 6 adds persistent verified runtime assets, a
narrow service worker, persistent canonical contexts and server-issued offline
grants. Production Chromium evidence covers cold offline Jarl for all three
rulesets and cold restoration of a published structural neural model. Browser
analysis remains opt-in and disabled by default on existing installations.
Competitive-model, playing-strength, physical-device, verified-GPU,
sustained-memory and distribution-licensing gates remain open. Phase 3B direct
transport, inference caching and independent batching remain opt-in. Single-tree
batching and subtree reuse remain deferred.

## Status definitions

| Status | Meaning |
| --- | --- |
| Not started | No implementation work has begun. |
| In progress | Work is actively underway, incomplete. |
| Implemented but not validated | Code exists but has no acceptance evidence. |
| Partially validated | Some acceptance criteria are met; others are open. |
| Completed | All acceptance criteria for the phase are met and evidenced. |
| Blocked | An external dependency (hardware, weights, authorization) prevents progress. |
| Regression detected | Previously passing evidence no longer holds. |

Implementation completion is not acceptance. A passing unit test does not
establish browser compatibility, runtime performance, trained-model strength or
production readiness.

Phase 3 external acceptance gates remain outstanding: competitive trained
checkpoints, physical WebGPU execution, physical desktop/mobile browser
compatibility, sustained memory measurements and playing-strength tournaments.
Phase 3 is not complete.

## Phase status

| Phase | Scope | Previous status | Current status | Validation evidence | Remaining work / blockers |
| --- | --- | --- | --- | --- | --- |
| 0 | Browser engine feasibility | Not started | Completed | [Phase 0 report](../../evaluation/browser-analysis/browser-analysis-prototype.md), [JSON](../../evaluation/browser-analysis/evidence/browser-offline-phase0.json) | Historical; independently reproduced |
| 1A | Full-strength Jarl | In progress | Partially validated | [Phase 1 validation](../../evaluation/browser-analysis/browser-analysis-phase1.md), `jarl-*-r3/r4.json` | Physical devices, Copenhagen depth-5 budget (Phase 3) |
| 1B | ONNX export and browser neural inference | In progress | Partially validated | [Phase 1 validation](../../evaluation/browser-analysis/browser-analysis-phase1.md), `neural-*-r3/r4/r5/r6`, `neural-*-r8/r9.json` | Competitive weights, physical WebGPU |
| 2 | Browser-side neural MCTS | Not started (inference boundary prepared) | **Revision 4: implementation and software validation complete; external gates open** | [Phase 2 validation](../../evaluation/browser-analysis/browser-analysis-phase2.md), `mcts-*-r1/r2/r3/r4.json`, `*-r8/r9.json` | Competitive trained-model validation, physical WebGPU/mobile, sustained memory, playing strength |
| 3 | Optimization and strength evaluation | Not started | **In progress** | [Phase 3 validation](../../evaluation/browser-analysis/browser-analysis-phase3.md), [Phase 3B](../../evaluation/browser-analysis/browser-analysis-phase3b.md), [Phase 3C-A](../../evaluation/browser-analysis/browser-analysis-phase3c.md) | 3C external gates outstanding |
| 3A | Validation, profiling and initial transport optimization | Not started | **Merged; implementation and software validation complete** | [Phase 3 validation](../../evaluation/browser-analysis/browser-analysis-phase3.md), `*-phase3a.json` | Competitive-model/device strength gates remain external |
| 3B | Caching and batching | Not started | **Merged; software validated within scope** | [Phase 3B validation](../../evaluation/browser-analysis/browser-analysis-phase3b.md), `*-phase3b.json` | Direct/cache/batching opt-in; single-tree batching/subtree reuse deferred; sustained memory open |
| 3C | Competitive strength and stability | Not started | **In progress: 3C-A validation platform; external gates blocked** | [Phase 3C-A validation](../../evaluation/browser-analysis/browser-analysis-phase3c.md), [device matrix](../../evaluation/browser-analysis/device-matrix-phase3c.md) | Competitive checkpoints, tournaments, verified WebGPU, physical desktop/mobile, sustained memory, playing strength |
| 3C-B | Competitive measurements, performance and stability | Not started | **Partial: software + structural measurements; external gates blocked** | [Phase 3C-B report](../../evaluation/browser-analysis/browser-analysis-phase3c-b.md) | Competitive models, physical devices, verified GPU, full tournaments, memory acceptance |
| 4 | Production security and runtime integration | Not started | **Implemented; structurally and browser validated; feature disabled by default** | [Phase 4 report](../../evaluation/browser-analysis/browser-analysis-phase4.md), [browser evidence](../../evaluation/browser-analysis/evidence/browser-analysis-phase4-browser.json), [neural browser evidence](../../evaluation/browser-analysis/evidence/browser-analysis-phase4-browser-neural.json) | Competitive/physical/sustained-memory gates remain external |
| 5 | Transparent browser-first integration | Not started | **Merged in PR #129; K/L/M/N/O corrections and S01 resolved; external gates open** | [Phase 5 report](../../evaluation/browser-analysis/browser-analysis-phase5.md), [browser integration evidence](../../evaluation/browser-analysis/evidence/browser-analysis-phase5-browser-integration.json), [memory 30 m](../../evaluation/browser-analysis/evidence/browser-analysis-phase5-memory-30m.json.gz) | Sustained-memory step, competitive weights/strength, physical devices, verified GPU, distribution licensing |
| 6 | Offline readiness and resilience | Partially validated | Open. Clean `467f57b` passed the production core, advisor picker, completed online recovery, receipts, ownership, authorization with BFCache, storage policy, recovery UI and worker rollback probes. Both sustained runs failed authoritative growth. The 30-minute WASM observations also had a gap. | [TT evidence](../../evaluation/browser-analysis/README.md#phase-6-tt-acceptance-and-local-advisor-coverage) | Memory acceptance, native rollback, physical and cross-browser validation, external and owner gates |
| 7 | Production acceptance | Not started | Not started | — | All external gates, controlled rollout, browser-only default decision |
| 8 | Server analysis decommissioning | Not started | Not started | — | Remove legacy analysis endpoints after Phase 7 acceptance |

## Phase 0 — Browser engine feasibility

- **Objective:** establish that the existing Python engine can run in a browser
  worker without a divergent JavaScript rules engine.
- **Status:** Completed and independently reproduced by the project owner on WSL
  (desktop and mobile-emulated profiles). Evidence:
  [browser-analysis-prototype.md](../../evaluation/browser-analysis/browser-analysis-prototype.md),
  [browser-offline-phase0.json](../../evaluation/browser-analysis/evidence/browser-offline-phase0.json).
- **Baseline (externally supplied):** Brandubh 1.0 / 34.1 / 40.3 ms; Tablut
  2.3 / 31.4 / 79.7 ms; Copenhagen 7.1 / 69.7 / 206.6 ms (baseline / depth-2
  alpha-beta / MCTS). Startup 1,019.2 ms (1,308.2 ms offline); cancellation ack
  0.8 ms; restart 1,039.6 ms; 20 MiB WASM heap capacity; 136 fixture comparisons;
  no external requests. Mobile emulation is not physical-mobile evidence.
- **Revision-3 re-check:** the full `verify.mjs` browser gate still passes on the
  merged sources (both profiles, no external/API requests).

## Phase 1A — Full-strength Jarl and native/browser comparison

- **Objective:** execute the production-equivalent Jarl agent in the isolated
  browser worker, compare it with native CPython on identical workloads, and
  report performance, correctness and incompleteness honestly.
- **Dependencies:** Phase 0 runtime staging; the `alpha_beta` catalog preset in
  `hnefatafl/ai.py`.
- **Status:** Partially validated.
- **Delivered:**
  - Production-equivalent Jarl preset: depth 5, 2 s cooperative deadline, Shield
    maiden evaluation, optimized search defaults.
  - Named workloads: quick (3 / 250 ms), interactive (5 / 1 s), standard (5 / 2 s),
    deep (8 / 5 s), extended (10 / 10 s).
  - One shared `jarl_benchmark.py` (positions, per-position legal-move/terminal
    contracts, effective configs, workload digest) used unchanged by native
    CPython and Pyodide.
  - One canonical `jarl_compare.py` used by the browser verifier and the CLI.
  - `verify_jarl.mjs` analyses the exact `--positions` state objects, records the
    workload digest, runs each case as an independently bounded request, preserves
    earlier records on failure, and exits non-zero on mandatory failures.
  - Watchdogs: 30 s initialization; 5 s ordinary job; analysis deadline + margin
    up to 20 s; 75 s per benchmark case.
- **Revision-3 contract:** every repetition is validated (record keys include the
  repetition index; duplicates rejected; expected coverage derived independently
  from workload cases × configurations × declared repetitions). Record-level
  position hash, ruleset, mode, seed and normalised effective-settings digest are
  validated. Execution validity (finite value, legal workload move, correct
  defender-relative terminal value, coherent status/depth), parity at equal
  completed work, and acceptance completion are reported separately. Asymmetric or
  limited cases are unresolved acceptance targets, not regressions. Terminal,
  unsupported, failed and non-equivalent cases are excluded from equal-work
  latency ratios; node-rate metrics are `null` when unavailable.
- **Revision-4 contract:** deterministic parity is compared whenever both valid
  results completed the same depth, even when node/evaluation counters differ;
  computational-work equivalence (depth, interruption state and measured counters)
  only governs equal-work latency/throughput. Any mandatory failure prevents
  `acceptance_complete`, and invalid parity never contributes acceptance counts.
  Required depth and cooperative deadline come from the validated effective
  configuration; a record cannot redefine `expected_depth`, report an inconsistent
  budget, or supply malformed work counters.
- **Engine constraint:** alpha-beta depth is capped at 8; the public validator caps
  at 5. `extended` (depth 10) is rejected by the engine and reported explicitly;
  it is never silently reduced.
- **Validation evidence (revision 4):**
  - Fresh quick (depth 3) fixed-work on the merged sources: 42/42 expected,
    compared and execution-valid; 36/36 parity; acceptance complete; 2.13×
    equal-work ratio.
  - Revision-3 depth-5 and fixed-time measurements **re-evaluated** with the
    revision-4 comparator (engine source identity unchanged, no long reruns):
    Brandubh 14/14 with 12/12 parity and acceptance complete; Tablut+Copenhagen
    12/12 parity with 3 Copenhagen cases unresolved at depth 4 and acceptance
    incomplete; fixed-time 16/16 parity at equal work with 24 not equal-work
    comparable.
  - Evidence: [jarl-native-fixed-work-quick-r4.json](../../evaluation/browser-analysis/evidence/jarl-native-fixed-work-quick-r4.json),
    [jarl-browser-fixed-work-quick-r4.json](../../evaluation/browser-analysis/evidence/jarl-browser-fixed-work-quick-r4.json),
    [jarl-acceptance-depth5-brandubh-r4.json](../../evaluation/browser-analysis/evidence/jarl-acceptance-depth5-brandubh-r4.json),
    [jarl-acceptance-depth5-tablut-copenhagen-r4.json](../../evaluation/browser-analysis/evidence/jarl-acceptance-depth5-tablut-copenhagen-r4.json),
    [jarl-acceptance-fixed-time-standard-r4.json](../../evaluation/browser-analysis/evidence/jarl-acceptance-fixed-time-standard-r4.json).
- **Validation evidence (revision 3):**
  - quick (depth 3), all rulesets, reps=2: 42/42 expected, 42/42 compared and
    execution-valid, 36/36 parity at equal work, acceptance complete, browser
    2.14× native at equal work.
  - standard (depth 5), Brandubh, reps=2: 14/14, 12/12 parity, acceptance
    complete, 2.25×.
  - standard (depth 5), Tablut+Copenhagen, reps=1: 14/14 execution-valid, 12/12
    parity; **3 Copenhagen cases unresolved** (opening, midgame, repetition reach
    depth 4 on both runtimes inside the 60 s safety limit). Tablut completes
    depth 5.
  - fixed-time standard, all rulesets, reps=2: 42/42 valid, 16 cases with
    identical completed work and matching parity, 24 not equal-work comparable.
    Informational only; not a speedup claim.
  - Evidence: [jarl-native-fixed-work-quick-r3.json](../../evaluation/browser-analysis/evidence/jarl-native-fixed-work-quick-r3.json),
    [jarl-browser-fixed-work-quick-r3.json](../../evaluation/browser-analysis/evidence/jarl-browser-fixed-work-quick-r3.json),
    [jarl-native-depth5-brandubh-r3.json](../../evaluation/browser-analysis/evidence/jarl-native-depth5-brandubh-r3.json),
    [jarl-browser-depth5-brandubh-r3.json](../../evaluation/browser-analysis/evidence/jarl-browser-depth5-brandubh-r3.json),
    [jarl-native-depth5-tablut-copenhagen-r3.json](../../evaluation/browser-analysis/evidence/jarl-native-depth5-tablut-copenhagen-r3.json),
    [jarl-browser-depth5-tablut-copenhagen-r3.json](../../evaluation/browser-analysis/evidence/jarl-browser-depth5-tablut-copenhagen-r3.json),
    [jarl-native-fixed-time-standard-r3.json](../../evaluation/browser-analysis/evidence/jarl-native-fixed-time-standard-r3.json),
    [jarl-browser-fixed-time-standard-r3.json](../../evaluation/browser-analysis/evidence/jarl-browser-fixed-time-standard-r3.json).
- **Historical evidence:** revision 1 and revision 2 files are preserved; they do
  not validate the revision-3 contract.
- **Open criteria:** physical mobile and low-end device latency; deadline
  overshoot percentiles over repeated runs; a longer Copenhagen budget decision
  (Phase 3, not this PR).
- **Blockers:** none for depth 3/5 fixed-work; physical devices belong to Phase 3.

## Phase 1B — Trained-model ONNX export and browser inference

- **Objective:** export an actual trained policy/value checkpoint to
  inference-only ONNX, establish native and browser numerical policy parity, and
  execute it in a browser via ORT Web WASM/WebGPU with explicit capability
  reporting.
- **Dependencies:** Phase 1A worker boundary; a validated export; the optional
  pinned exporter environment (`requirements-onnx.txt`).
- **Status:** Partially validated. Smoke-model export, native parity, browser WASM
  policy parity, distinct-position batching and worker lifecycle are validated;
  competitive trained weights and physical WebGPU are blocked.
- **Delivered:**
  - Transactional fail-closed `onnx_export.py`: staging, graph validation, native
    reference vectors, native parity, manifest + `VALIDATED.json` that agree on
    status/ruleset/model digest/model size/**reference digest**. A forced
    replacement invalidates the old marker before attempting publication, so a
    failed or unvalidated replacement cannot inherit it. `--no-parity` produces an
    explicitly unvalidated artifact that staging refuses by default.
  - Reference vectors carry position identity, six-plane inputs, logits, defender
    values, legal indices, legal-only probabilities, shapes and dtypes.
  - Canonical fail-closed `neural_parity.py`: validates the **actual returned**
    legal indices and order, reported probabilities, postprocessing consistency,
    shapes/dtypes, model/position identity, finiteness, batch count/order,
    duplicate identities, tolerances and material vs near-tied ranking changes.
  - `prepare_neural.py` validates the actual ONNX graph (opset, tensor ranks,
    element types, spatial dims, dynamic batch, policy width) plus the full
    sidecar/manifest/marker contract and both model and reference digests.
  - Neural worker: awaiting session release, releasing failed sessions, disposing
    input/output tensors in finally blocks, validating returned tensors (batch
    count, shapes, dtypes, finiteness, value range, legal indices, FP32 overflow)
    before publishing, and genuine distinct-position batched inference (1–32).
  - Neural client: generation guards extended across download admission, bounded
    body read, digest verification, worker initialization, session creation and
    model publication; failed WASM loads do not block a later WebGPU worker;
    deterministic load admission and cancellation; failed replacements never
    publish a stale model.
  - Revision-4 response contract: the comparator requires model/ruleset identity,
    request/position identity, policy/value data, shapes, dtypes, legal indices
    and order, probabilities and batch count/result count/index. Missing fields
    fail; the harness never substitutes expected values. Harness-generated
    terminal skips are marked; native ONNX outputs are normalized explicitly.
  - Revision-4 batch contract: `batch_count == results_count == outputs.length`,
    each returned index equals its array position, request identities are unique
    and match the requested order. Sixteen corruption kinds fail independently.
  - Revision-4 resource ownership: output tensors are disposed on every failure
    path; disposal failure reports `RESOURCE_CLEANUP_FAILED` and resets the worker.
  - Revision-4 artifact trust chain: manifest and marker cover model,
    reference-vector, metadata-sidecar and parity-report digests; unvalidated
    replacement cannot inherit a marker and cannot keep a stale parity report.
  - Revision-4 UI: an internal loader runs inside the owned operation, so Infer,
    distinct batch and Benchmark work from a clean initial state; provider changes
    reload; cancellation invalidates stale UI.
  - Revision-5 request identity: inference requests carry the immutable expected
    model digest, ruleset and size. The worker validates them against the active
    session before building inputs (single and batch-level metadata), the client
    exposes `modelIdentity()` for capture at workload preparation and rejects
    stale identities, and loading requires a supported ruleset. A request prepared
    for model A cannot execute against model B.
  - Revision-5 UI ownership: the operation token is propagated through manifest
    and reference-vector loading, model initialization, inference, benchmark and
    publication; shared cached fetches never let a cancelled operation resume.
  - Revision-5 provider tests: deterministic simulated WebGPU failure recovery is
    separated from a hardware test that accepts legitimate WebGPU success or an
    explicit unsupported outcome.
  - Revision-5 reference compatibility: reference vectors are written as compact
    JSON (exact values, digest over bytes), so Copenhagen (11.55 MB) fits the
    unchanged 16 MiB budget; indented output had exceeded it.
- **Provider reporting (revision 4):** requested provider, adapter availability,
  session creation, inference success, numerical parity and observed placement are
  separate. Placement is `wasm`, `webgpu-session-unverified`, `webgpu-mixed`,
  `cpu-fallback` or `placement-unknown`. A session-level provider list is never
  treated as proof of per-operator GPU execution, and `gpu_execution_verified` is
  false because the pinned ORT Web version exposes no supported per-operator
  diagnostic. `--require-webgpu` requires an adapter, a WebGPU-requested session
  and successful numerical inference; `--require-gpu-execution` requires
  independently verified GPU execution and currently fails explicitly.
- **Validation evidence (revision 4, trained **smoke** model):**
  - Native PyTorch → ORT CPU and browser WASM parity over 39 cases: worst logit
    7.15e-7 / 1.67e-6, value 2.98e-8, postprocess 0; batched 1–32 pass.
  - All 16 deliberate corruption kinds fail (numerical, metadata, identity, batch
    count/missing/extra/duplicate/missing/wrong index, reorder, position).
  - WASM: init 508.6 ms, first inference 18.6 ms, warm 0.6 ms, sustained
    4,469.3 positions/s; six actual-browser UI checks pass.
  - Evidence: [neural-export-manifest-r4.json](../../evaluation/browser-analysis/evidence/neural-export-manifest-r4.json),
    [neural-native-onnx-parity-r4.json](../../evaluation/browser-analysis/evidence/neural-native-onnx-parity-r4.json),
    [neural-browser-parity-wasm-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-parity-wasm-r4.json),
    [neural-browser-corruption-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-corruption-r4.json),
    [neural-browser-wasm-benchmark-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-wasm-benchmark-r4.json),
    [neural-browser-ui-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-ui-r4.json),
    [neural-browser-parity-webgpu-blocked-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-parity-webgpu-blocked-r4.json),
    [neural-browser-benchmark-webgpu-blocked-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-benchmark-webgpu-blocked-r4.json),
    [neural-browser-gpu-execution-blocked-r4.json](../../evaluation/browser-analysis/evidence/neural-browser-gpu-execution-blocked-r4.json).
- **Validation evidence (revision 3, trained **smoke** model):**
  - Native PyTorch → ORT CPU over 39 reference cases: worst logit 7.15e-7, value
    2.98e-8, postprocess 0, zero material ranking changes.
  - Native PyTorch → browser ORT WASM over the same 39 cases: worst logit 1.67e-6,
    value 2.98e-8, postprocess 0.
  - Distinct-position batched inference 1–32 all matched their own single
    reference in order.
  - All nine deliberate corruption kinds (logit, value, legal indices, ordering,
    probabilities, policy shape, value shape, model identity, batch count/order)
    fail the mandatory gate.
  - WASM: init 528.9 ms, first inference 24.7 ms, warm run 0.8 ms, sustained
    in-worker 4,523.6 positions/s (batch 8).
  - WebGPU: no adapter; both gates fail explicitly and exit non-zero.
  - Evidence: [neural-export-manifest-r3.json](../../evaluation/browser-analysis/evidence/neural-export-manifest-r3.json),
    [neural-native-onnx-parity-r3.json](../../evaluation/browser-analysis/evidence/neural-native-onnx-parity-r3.json),
    [neural-browser-parity-wasm-r3.json](../../evaluation/browser-analysis/evidence/neural-browser-parity-wasm-r3.json),
    [neural-browser-corruption-r3.json](../../evaluation/browser-analysis/evidence/neural-browser-corruption-r3.json),
    [neural-browser-wasm-benchmark-r3.json](../../evaluation/browser-analysis/evidence/neural-browser-wasm-benchmark-r3.json),
    [neural-browser-parity-webgpu-blocked-r3.json](../../evaluation/browser-analysis/evidence/neural-browser-parity-webgpu-blocked-r3.json),
    [neural-browser-benchmark-webgpu-blocked-r3.json](../../evaluation/browser-analysis/evidence/neural-browser-benchmark-webgpu-blocked-r3.json).
- **Open criteria / blockers:**
  - **Competitive trained weights (32×2+) for all three rulesets are unavailable.**
    Only a tiny trained smoke checkpoint was validated. Competitive-model parity,
    performance and strength remain **blocked**.
  - **WebGPU execution is blocked:** no adapter on this host. Physical-device
    validation (Windows Chrome/Edge, Intel, NVIDIA RTX 3060, Linux, Firefox WASM,
    Android Chrome, Safari) is required before any GPU claim.
  - Representative-network memory growth and download budgets are unmeasured.
  - ORT Web exposes no stable per-node placement API; strict GPU-only execution may
    remain unverified even on hardware and is reported as such.

## Phase 2 — Browser-side neural MCTS

- **Objective:** execute the *existing* Python neural MCTS search semantics
  locally in the browser using actual ONNX-backed predictions, without a second
  rules/search implementation.
- **Status:** Implemented and software-validated on this revision. Mandatory
  implementation gates are met; competitive-model, physical-device and
  playing-strength gates remain open (see
  [Phase 2 validation](../../evaluation/browser-analysis/browser-analysis-phase2.md)).
- **Design decision:** `mcts_context(neural=True)` owns traversal, PUCT, widening,
  lazy states, prediction reuse and backpropagation unchanged. A shared
  PyTorch-free encoder produces the six-plane input; a Pyodide search worker
  advances exactly one generator slice per message; the coordinator relays the
  dependent evaluation to the persistent ORT Web inference worker and resumes the
  same generator. No JavaScript/Rust/C++ MCTS, no PyTorch in the browser, and no
  blocking synchronisation or `SharedArrayBuffer` requirement.
- **Subphases:**
  - **2.0 Phase 1 follow-ups:** retryable shared asset loading with status checks
    and cleared failed promises; page-lifecycle cancellation ownership; independent
    single/batch corruption boundaries with exact error-code assertions; mandatory
    model identity for `infer`, `inferMany`, `benchmark`, `sustained` and search
    workloads.
  - **2.1 Shared encoding:** `hnefatafl/encoding.py` (`six-plane-v1`, byte planes,
    action indexing), used by native `encode_state()` and the search worker; exact
    parity across all rulesets, both sides, openings, tactics, endgames, terminals
    and repetition-sensitive states.
  - **2.2 Cooperative driver:** `hnefatafl/mcts_driver.py` + search worker bridge:
    bounded request validation, exact request/response association, finite
    non-negative priors, defender-relative value validation, deterministic
    best-move finalisation, versioned `search` envelope, model and full position
    identity, cooperative cancellation and generator disposal.
  - **2.3 Parity suite:** Level A shared-driver parity (exact), Level B actual
    model-backed parity (moves/values/visits/reporting), Level C fixed-time
    behaviour; one comparison implementation (`mcts_compare.py`).
  - **2.4 Worker lifecycle:** separate search and neural workers, coordinator
    generations, per-step and watchdog deadlines, supersession, cooperative cancel
    with bounded termination recovery, progress throttling, retained sessions
    across compatible searches.
  - **2.5 Benchmarks:** native and browser neural MCTS benchmarks over the shared
    workload matrix with completed-work, throughput, timing-breakdown and resource
    reporting (cold vs warm, fixed work vs fixed time).
  - **2.6 Experimental UI:** Jarl and neural MCTS analysis on the existing neural
    page, with lazy neural loading, budgets, progress, cancellation, provider/model
    reporting and result export. Not production frontend integration.
- **Validation evidence (revision 4, current):**
  - Level A: 21/21 exact with validated built-in workload states/history; custom
    3/3 exact with mandatory file digest; Level B Brandubh/Tablut/Copenhagen 7/7
    each against native ONNX and 7/7 vs native PyTorch.
  - Fixed-work completion is classified independently per runtime; acceptance
    requires both to complete (terminal/immediate-win excepted), with separate
    native/browser incomplete and deadline-limited reporting and unchanged
    unequal-work fixed-time semantics.
  - Fresh-page UI tests use only normal controls (Jarl, neural MCTS, other ruleset,
    non-default position, initial position-data failure and retry, selection and
    history preservation, no neural requests for Jarl); 30/30 UI checks.
  - Cascading supersession: 29/29 coordinator checks covering delayed
    acknowledgement/drain, acknowledgement/drain failure, obsolete responses and
    missing model identity; pending requests/acknowledgements are owner-bound and a
    cleanup barrier is inherited across admissions.
  - Real pending-inference browser coverage (bounded 0–5000 ms test delay): healthy
    drain retains the session/worker; unhealthy drain replaces them before the
    replacement runs.
  - Parity CLI failures are structured for malformed files/JSON/workloads and
    unexpected exceptions with nonzero exits and no second traceback; custom
    sources distinguish file-backed vs embedded and validate version/digest.
  - Benchmarks (smoke fixture): 1,024 fixed simulations in 1.74–1.94 s
    (527–590 simulations/s); equal-work ratios 0.134–0.243; fixed-time overshoot
    median 8–13 ms (max 15 ms); timing shares 36.1 % step boundary, 37.7 % neural
    wait, 25.2 % Python search, 0.5 % unattributed.
- **Validation evidence (revision 3, historical):**
  - Level A: 21/21 exact across all rulesets with validated built-in workload
    states/history; custom-position workload (3 owner-style positions including
    repetition history) 3/3 exact with a verified custom-source digest.
  - Level B (smoke fixtures): Brandubh 7/7 (256), Tablut and Copenhagen 7/7 (128)
    against native ONNX; Brandubh 7/7 against native PyTorch; max value delta
    ≤3.7e-9, visit total variation 0.
  - Semantic validation: exact terminal values (−1/+1/0), required and consistent
    best moves with maximum root visit share, recomputed full-position identity,
    and rejection of every tested corruption (sign, missing/illegal/inconsistent
    move, altered identity/history/model).
  - Workload contract: fixtures reconstructed with exact states/history; custom
    files validated by content and digest; both-omitted cases and malformed
    metadata produce structured failures; browser consumes the declared workload.
  - Lifecycle: abandoned inference outcomes classified (success, cleanup/session
    failure, generic error, obsolete generation, drain timeout); 38 neural-client
    checks, 24 coordinator checks, 23 analysis UI checks including immediate
    restart without sleeps after cancelling download/ORT init/cold init/blocked
    leaf inference, repeated cancel/restart, healthy reuse and unhealthy-drain
    replacement; 21 staged-integrity checks; 39 inference parity cases and 19
    inference UI checks re-verified; 4 identity boundaries exact.
  - Benchmarks (smoke fixture): 1,024 fixed simulations in 1.85–1.94 s
    (528–552 simulations/s); equal-work ratios 0.136–0.227; fixed-time overshoot
    median 7.5–16.5 ms, max 18 ms; timing shares 36.5 % step boundary, 37.9 %
    neural wait, 25.1 % Python search work, 0.6 % unattributed.
- **Validation evidence (revision 2, historical):**
  - Level A: 21/21 positions exact across all three rulesets with identical engine
    source identity, workload digest and fixture-derived coverage; workload
    complete. The comparator independently validates both reports (schema,
    identity, coverage, budgets, terminal/immediate-win semantics, visit
    integrity) and separates execution validity, deterministic parity, numerical
    comparison, workload completion and performance comparability.
  - Level B (smoke fixtures): Brandubh 7/7 (256 simulations), Tablut and Copenhagen
    7/7 (128 simulations) against native ONNX; Brandubh 7/7 against native PyTorch;
    max value delta ≤3.7e-9, visit total variation 0. Checkpoint weight
    fingerprints bind the native PyTorch evaluator to the exported ONNX artifact;
    identical-architecture different-weight checkpoints are rejected.
  - Independent production-MCTS reference: new tests drive the production
    `mcts_context`/`mcts_policy` directly and require exact tree, policy, value,
    visit, request/reuse and evaluation-trace agreement for deterministic
    predictions (including a real tiny network), plus terminal/immediate-win and
    cancellation-vs-deadline semantics.
  - Benchmarks (4-channel zero-residual smoke fixture): 1,024 fixed simulations
    complete in 1.93–1.94 s (528–532 simulations/s) on Brandubh; 512–1,024
    workloads complete with acceptance true. Browser/native equal-work throughput
    ratio 0.139–0.210 (Brandubh/Tablut/Copenhagen). Fixed-time overshoot median
    8.5–20 ms, max 22 ms. Benchmarks validate raw repetition coverage, missing and
    duplicate records, failed repetitions and fixed-work completion before
    comparing equal work.
  - Lifecycle gates: 24 search-coordinator checks, 33 neural-client checks, 18
    staged-source integrity checks and 18 analysis UI checks (lazy assets,
    cancellation during download/session/worker initialization, bfcache and
    navigation restoration with a full neural search, non-default positions,
    in-flight selector change). Phase 1 inference parity (39 cases), benchmark and
    19 UI checks re-verified at this revision; four identity corruption boundaries
    assert exact error codes.
  - Native encoding: the shared encoder is 8.9–15.5× faster than the previous
    tensor-assignment path with exact parity (19.3–26.9 µs per representative
    position).
  - Measured bottleneck (unchanged): 36 % coordinator/Pyodide step boundary, 37 %
    neural wait (only ~36 % of it ORT execution), 25 % Python search work, 0.6 %
    unattributed.
- **Validation evidence (revision 1, historical):** preserved in
  [Phase 2 validation](../../evaluation/browser-analysis/browser-analysis-phase2.md) and the
  `mcts-*-r1.json` files; superseded by revision 2 for current acceptance.
  - UI: 9/9 neural MCTS analysis checks; Phase 1 inference UI 19/19 and inference
    parity 39/39 re-verified at this revision; identity boundaries 4/4 with exact
    codes.
- **Explicit non-claims:** no competitive-model throughput, no GPU execution, no
  physical-device performance, no playing-strength result, no production
  integration.
- **Next:** see Phase 3 priorities below; competitive checkpoints and physical
  hardware run the documented commands unchanged.

## Phase 3 — Optimization and strength evaluation

- **Status:** Phase 3A/3B merged and software-validated within their declared
  scopes. Phase 3C-A validation infrastructure is implemented; external gates
  remain blocked.
- **Delivered in 3A (evidence: [Phase 3 report](../../evaluation/browser-analysis/browser-analysis-phase3.md)):**
  - Independent `workload_identity()` recomputation in the comparator, covering
    settings, ordered states/repetition history, evaluator and ONNX model digest;
    identical corruption in both reports is rejected.
  - Non-negative validation for all accumulated diagnostics with valid zeros for
    terminal/immediate-win cases and no one-request-per-simulation assumption.
  - Test-only inference delay isolated in a dedicated worker entry point that is
    never staged; the normal worker has no delay implementation/configuration and
    rejects every test action, even when called directly. Normal and test-worker
    lifecycle, cancellation and replacement behavior are covered.
  - Extended workload kinds/budgets, `--repetitions`, `--warmup` and
    `--payload-mode compact|full`; profiling fields for serialization, parsing,
    bytes, policy extraction and unattributed time.
  - Legal-only MCTS inference: base64 planes decoded directly to `Float32Array`,
    legal softmax read from the output tensor, no full policy-row transfer, and
    no duplicate serialized position in browser evaluation events or pending
    context state. An end-to-end full/compact search parity gate covers all three
    rulesets, repetition/terminal/immediate-win positions, a 32×2 architecture
    and fixed-time behavior. Full logits remain the parity/benchmark/inspection
    path.
  - Controlled Brandubh A/B: +32.6 % (128/256 budgets) and +32.7 % (512/1024);
    Tablut +22.3 %; Copenhagen +86.9 % on smoke/representative architectures;
    1,024 Brandubh simulations in 1.50–1.66 s, versus 1.76–2.32 s with full
    logits. These are not competitive-model or device claims.
- **Phase 3B merged (opt-in):**
  - Direct search↔inference `MessageChannel` implemented as opt-in; coordinator
    retains admission/ownership/watchdog/cancellation/final validation. Corrected
    runs vary (latest +7.4 % quick; strong -1.2 %; earlier runs ranged from
    -10.4 % to +14.1 %), so there is no reproducible gain yet; relay remains the
    default.
  - Bounded exact legal-only inference cache implemented opt-in (model/provider/
    planes/legal key, LRU, entry/byte/eviction/hit accounting, model invalidation).
    Corrected repeated-position smoke runs measured +21.9 % quick and +47.6 %
    strong at ~82 % hit rate; retained opt-in, not a general speedup claim.
  - Bounded independent-search batching scheduler implemented opt-in (batch/
    queue limits, request association, queue overflow/failure/cancellation
    tests). Actual two-context batching works; on CPU smoke it was slower
    (193.7 ms sequential vs 337.1 ms batched), so it is not enabled by default.
  - 3B.0 authoritative nested best-move validation and coverage-identifier
    hardening completed.
  - Direct transport is opt-in with no reproducible measured gain; the
    coordinator relay remains the default.
  - Exact cache is opt-in with workload-dependent repeated-position benefit.
  - Independent batching is implemented and actual-browser validated, but has no
    demonstrated CPU-smoke performance advantage.
  - Single-tree batching and subtree reuse are deferred with recorded rationale.
  - Sustained memory profiling is outstanding.
- **Outstanding/deferred 3B:** single-tree batched leaf selection (deferred:
  requires consequential search-tree refactor and still lacks benchmark
  justification), subtree reuse (deferred: internal generator tree makes safe
  reuse disproportionate), sustained 10/30-minute memory profiles.
- **Outstanding 3C:** competitive 32×2+ trained checkpoints, reproducible
  fixed-work and fixed-time role-balanced tournaments with uncertainty, WebGPU
  verified execution, physical desktop/mobile/Safari/Firefox validation.
- **Constraint:** sequential Python neural MCTS remains the correctness and
  playing-strength reference; no JavaScript/Rust/C++ search engine.
- **Aspirational target:** 1,024 simulations within two seconds on capable desktop
  hardware with a representative trained model. Only the tiny smoke model has
  reached it; the competitive-model gate is open.

## Phase 3C-A — Competitive validation, tournaments, memory and device runbooks

- **Status:** Implemented; external acceptance blocked.
- **Detach strictness:** direct detach acknowledgments require matching
  request/worker/generation and a well-formed `direct_port_detached` response;
  malformed/rejected/timeout cleanup fails closed; one detach implementation.
- **Competitive validation:** fail-closed owner-checkpoint provenance/parity/
  benchmark validator with an executable CLI; Level A/B gates must match their
  validation level, native and browser evidence must come from distinct runtimes,
  and model/weight/ruleset/architecture/encoder identities are bound to the
  export. `--validate` is structural report inspection only; provenance and
  acceptance policy are explicit, so a structural label cannot be edited into
  competitive acceptance.
- **Tournament harness:** role-balanced paired openings, canonical manifests
  binding game IDs/pair indexes to openings, authoritative replay (including
  failed-game prefixes), per-game seed/budget/deadline/move-limit validation,
  canonical bootstrap recomputation, and a persistent newline-JSON process agent
  with per-generation queues, request-id matching, bounded diagnostics and one
  hard deadline covering writes, reads and recovery.
- **Memory validation:** explicit budgets, timestamp-derived coverage, minimum
  usable RSS coverage, missing-metric reasons without substitution, sustained
  progress throughout the window, worker/cache/WASM limits and profile-specific
  lifecycle events; structural, partial and acceptance outcomes are separate and
  blocked/partial CLI runs exit nonzero. 10/30-minute profiles remain owner runs.
- **Device/WebGPU:** physical matrix/runbook and per-combination evidence
  validator; verified-GPU acceptance requires independent per-operator inventory
  coverage, and WebGPU fallback/unverified/mixed placement cannot satisfy it.
- **Copenhagen depth-5:** native measurements at 2/5/10/30 s still do not reach
  depth 5; requirement remains outstanding, browser evidence blocked.
- **Evidence:** [Phase 3C-A report](../../evaluation/browser-analysis/browser-analysis-phase3c.md),
  [device matrix](../../evaluation/browser-analysis/device-matrix-phase3c.md),
  `*-phase3c*.json`.
- **Explicit non-goals:** no single-tree batching, subtree reuse, production
  frontend, or playing-strength claim without actual tournament evidence.

## Phase 3C-B — Competitive measurements and readiness

- **Status:** Software and structural measurements complete; external acceptance
  gates blocked.
- **Delivered:** V1 shared provider-evidence validation; executable native neural
  MCTS tournament adapter; sustained browser workload driver; cache-growth
  validator correction; consolidated owner runbook; versioned 3C-B evidence.
- **Measured:** 32×2 synthetic structural-representative models for Brandubh,
  Tablut and Copenhagen; Level A 21/21 exact; Level B 7/7 best-move parity per
  ruleset; fixed-work 128–1,024 and fixed-time 0.5–5 s benchmarks; browser/native
  equal-work ratios; optimization comparisons; structural tournaments; real
  10/30-minute memory profiles and lifecycle runs; Copenhagen depth-5 reassessment.
- **Findings:** 1,024 simulations approximately met only for Brandubh (2.0 s);
  Tablut 2.7 s and Copenhagen 3.7 s miss the aspirational target. Relay remains
  default; direct transport was slower; cache benefit is workload-dependent;
  batching was slower on CPU/WASM. The 30-minute profile showed a bounded JS-heap
  step (9.5→19.6 MB) with stable process RSS but failed the declared growth
  threshold.
- **Blocked:** competitive trained checkpoints, meaningful playing-strength
  samples, physical desktop/mobile/Safari/Firefox, verified GPU execution,
  sustained-memory acceptance (WASM capacity unavailable/JS-heap threshold),
  Windows physical cleanup verification and Copenhagen depth-5 acceptance.
- **Recommendation:** keep depth 5 blocked for Copenhagen; if a practical target
  is required, evaluate adaptive iterative deepening in a separately approved
  change. Phase 4 production integration is not started.
- **Evidence:** [Phase 3C-B report](../../evaluation/browser-analysis/browser-analysis-phase3c-b.md),
  `phase3cb-*` evidence files.

## Phase 4 — Production security and runtime integration

- **Status:** Implemented and structurally/browser validated. Feature disabled by
  default; no player-facing UI. External Phase 3C-B gates remain open.
- **Delivered:**
  - Pinned same-origin runtime distribution (`hnefatafl/browser_runtime.py`,
    `browser_pins.py`): Pyodide 0.27.7 + ORT Web 1.22.0 with recorded digests,
    deterministic content-addressed manifests, full-tree verification
    (size/digest/extra-file/symlink/incompatible/stale), atomic activation and
    prune-safe rollback. No CDN at runtime.
  - Production Pyodide bridges expose only the bounded analysis/search protocol
    (no spike fixtures, parity, benchmark or test-worker actions); the validated
    worker/client JavaScript is distributed verbatim from the spike.
  - Canonical export-artifact validation extracted to
    `hnefatafl/onnx_artifacts.py` and shared with the spike staging tool (one
    implementation; 31 spike export tests pass).
  - Explicit administrator-only model publication
    (`hnefatafl/browser_models.py`): validated-only export, graph/IO/opset/
    encoder/runtime/size/source-fingerprint checks, immutable content-addressed
    artifacts, atomic index, supersession/replacement, revocation, audit trail,
    active-admin authorization via the application database. Server model
    deletion never removes a published copy.
  - Versioned, authenticated delivery endpoints (`availability`, published model
    catalog/manifest, streamed no-store artifact, immutable runtime assets) with
    the existing Origin/session boundary and API permission inventory.
  - Narrow CSP change: only `script-src 'self' 'wasm-unsafe-eval'` and
    `worker-src 'self'` when enabled; the disabled policy is byte-identical to
    the previous strict policy. No broad eval/inline/wildcard/blob workers; no
    COOP/COEP change.
  - Browser-side bounded storage (IndexedDB content-addressed models, LRU/quota,
    corruption invalidation, degradation to memory), streaming download manager
    (size/digest verification, dedupe, cancellation, timeouts, bounded retries,
    aggregate limits) and a lazy runtime manager (availability, capability
    detection, verified asset loading, Jarl without ONNX, neural MCTS with
    published models only, cancellation, provider reporting, disposal,
    account-context invalidation).
  - Feature flag `HNEFATAFL_BROWSER_ANALYSIS_ENABLED` (default `0`); ordinary
    pages never load runtime/model assets; runtime absence leaves the app and
    server analysis unaffected.
  - Deployment/update/rollback integration: runtime and publication data live in
    the persistent data root outside release directories; manifests pin the
    application/encoder/worker versions so partial deployments and rollbacks
    cannot activate incompatible pairs.
  - Finding E1 resolved: `scripts/browser_analysis_lifecycle_sweep.sh` handles
    validator exit statuses 0/1/2 explicitly, continues after valid partial
    evidence without labelling it accepted, uses ownership-file cleanup on
    failure/interruption, clears process tracking after reap and validates each
    session-specific finalized report. Bounded stub-command tests cover it.
- **Measured:** 37-file runtime (48,102,829 bytes); production-browser cold init
  2,486–2,488 ms, second init 1,972–2,181 ms, Jarl depth-3 240–245 ms, 32-simulation
  neural MCTS with the published smoke model; initial bundle unchanged
  (573,936 raw / 183,181 gzip); lazy contract chunk 26,131 bytes. Details in the
  [Phase 4 report](../../evaluation/browser-analysis/browser-analysis-phase4.md).
- **Review corrections (F1–F8):**
  - F1 explicit operation ownership across availability, imports, verification,
    worker/client/coordinator creation, model download/init, search, cancellation
    and cleanup; idempotent initialization; generation- and runtime-bound resources;
    deterministic deferred-promise tests assert actual worker counts.
  - F2 immutable runtime snapshots per identity; no `current`-based asset
    resolution; retained identities serve their own bytes; same-size replacement,
    symlink and prune cases fail closed; stat-signature digest cache avoids
    per-request full hashing; browser module caches bound to runtime identity;
    activation after cached unavailability detected; actual-browser identity-change
    test.
  - F3 real coordinator provider evidence (`search.provider.execution_placement`),
    no synthesised placement, no-inference `none`, fail-closed malformed/mismatched
    evidence, preserved model identity/settings/simulations/inference counts;
    separate Pyodide execution runtime from neural inference.
  - F4 generation-scoped download reservations, subscriber tracking, last-subscriber
    abort, already-aborted checks, bounded queue/retry/verification deadline,
    conflicting-spec rejection, cancellation-safe cache admission.
  - F5 verified model bytes loaded directly into the validated neural client (no
    duplicate transfer), re-authorized before activation, safe non-detaching buffer
    handling, serialized quota-safe admissions with retention reporting.
  - F6 publication record/version/file resolved atomically, `?version=` binding,
    revocation/​replacement races fail closed, same-size corruption/symlink/escape
    rejected, audit/index rollback.
  - F7 full Python/TypeScript compatibility contract and independent pinned-upstream
    digest binding; canonical identity recomputed in the browser; `0+local`
    development-only; cross-language test.
  - F8 explicit `jarl`/`neural_mcts` algorithm, production Jarl alpha-beta profile
    (no baseline fallback), bounded classical vs neural budgets, effective settings
    exposed.
  - E1 workload-failure exit code 6 distinct from validator partial 2; deterministic
    telemetry producer-completion handshake stabilizes the transition-history test.
  - G1–G6 corrections: classical cancellation reaches the active request and recovery
    reuses the client; neural session identity is reconciled with the actual client
    (A→B failure → A recovery, load cancellation, worker failure); account
    invalidation is an atomic admission boundary with captured-resource cleanup;
    download slots/bytes are global across retiring generations with ownership-token
    cache cleanup and a per-tab singleton admission policy; provider/effective-settings
    evidence is strictly validated (no GPU claim, no silent WebGPU fallback);
    runtime/model files use device/inode/size/mtime/ctime identity, lstat symlink
    checks, before/after-hash checks and verified-descriptor streaming; healthy neural
    sessions skip byte retrieval; temperature is fixed at zero and nested Jarl search
    settings are validated.
  - Offline runtime execution is deferred by explicit owner approval to a separate
    implementation phase; it is not a Phase 4 completion requirement and is not
    implemented in this PR.
- **Explicit non-claims:** no competitive playing strength, no verified GPU
  execution, no physical-device compatibility, no sustained-memory acceptance, no
  offline runtime execution (owner-approved deferral to a separate phase; no service
  worker), no Phase 5 UI.
- **Remaining:** Phase 5 integration; owner publication of competitive exports;
  the unchanged Phase 3C-B external gates.

## Phase 5 — Transparent browser-first integration

- **Status:** Implemented and validated at the software and production-browser
  level; **not** production acceptance.
- **Owner-approved architecture:** the deployment controls execution. There is no
  player-facing `Local`/`Server`/`Auto`/`Disabled` selector, no provider selector
  and no separate browser-analysis page. The server policy is
  `browser_only`, `browser_preferred`, `server_only` or `disabled`.
  `HNEFATAFL_BROWSER_ANALYSIS_ENABLED` remains the compatibility flag; an explicit
  policy wins, and the legacy flag alone keeps the historical server-only
  behaviour with browser delivery available for diagnostics.
- **Delivered:**
  - Server-authoritative policy resolution, validation, capability projection,
    CSP/delivery gating and rejection of direct endpoint bypasses.
  - `browser_only` rejects all server analysis computation; `disabled` suppresses
    optional analysis while replay, gameplay, validation, AI opponents, training
    and tournaments continue.
  - `browser_preferred` keeps the server endpoints as a strictly bounded
    compatibility fallback with per-account/global concurrency, request-rate and
    queue limits; direct and fallback requests share the same controls and client
    claims never grant capacity.
  - Transparent integration through `useGameAnalysis` and `AgentAnalysis`; the
    existing agent/strength controls, settings, board overlay, progress and error
    components are reused. A narrowly scoped lazy orchestration layer normalizes
    requests, owns the Phase 4 managed runtime, selects WASM (WebGPU only when a
    deployment enables the evidence-gated path), recovers WebGPU to WASM, and
    adapts advisory results without inventing fields or changing requested
    strength.
  - Authenticated read-only analysis-context delivery of the authoritative
    serialized positions (including repetition history), so local execution uses
    the same engine semantics and no divergent JavaScript rules engine.
  - Automatic published-model resolution through the server-exposed registered
    model mapping; no model/agent substitution when a compatible publication is
    absent.
  - Warm offline execution after online initialization: repeated Jarl and neural
    searches, prepared replay positions, cancellation/recovery and no network
    revalidation during the warm offline window. The offline lease is account,
    runtime and TTL bound; logout/account changes dispose it; reconnection forces
    origin authorization revalidation before further work.
  - Lifecycle coordination for React Strict Mode, unmounting, rapid navigation,
    stale results, account changes, model/ruleset/settings changes and runtime
    replacement, reusing the Phase 4 ownership/retirement contract.
  - Coarse server metrics (`/api/analysis/metrics`, administrator-only) and
    local execution evidence; no per-search telemetry, external analytics or
    position history is transmitted.
- **Measured:** production browser build with real FastAPI, CSP, workers, WASM and
  a staged 48,106,695-byte runtime; one published 47,540-byte structural smoke
  model. Local Jarl and 32-simulation neural MCTS executed through the application
  integration; warm offline searches completed with no analysis/authorization
  request; successful local analysis incremented no server computation counter;
  a server-supported advisor that the browser cannot run locally failed eligibility
  checks and completed through exactly one logical server fallback whose retained
  result was retrieved read-only after receipt retirement.
  Initial bundle 599,385 raw / 190,564 gzip in CI (599,023/190,468 local; budgets 600,000/200,000); the runtime,
  integration and entry chunks are absent from the initial graph. Details and
  limits are in the [Phase 5 report](../../evaluation/browser-analysis/browser-analysis-phase5.md).
- **K1–K16 review corrections:** canonical server-resolved effective settings
  (analytics time limit, analyzed-position seed, requested/effective split),
  generation-owned single-path execution, per-context/per-model offline leases,
  account-generation ownership for integration caches/requests, synchronous AI
  evaluation admission, version/revision/position-bound contexts, compact bounded
  context delivery (8-entry/24 MiB server cache, 64-entry/8 MiB browser cache),
  historical-evaluation merging, policy revalidation/refresh, finite recovery
  classification, bounded rate buckets and corrected UI provenance/cancellation.
  Local Jarl now supports the default 5 s budget with a matching watchdog; classical
  MCTS/baseline and UI budgets above 5 s (Jarl) / 10 s (neural) remain explicit
  local blockers for Phase 8.
- **L1–L11 second-review corrections:** fallback no longer uses position-key
  authorization or computation-capable POSTs as retirement probes (read-only
  `analysis-status` handover), canonical advisor revision/config/model identity is
  bound into contexts, account identity is exclusively owned by auth lifecycle,
  settings refreshes do not invalidate unchanged running work, offline leases have
  immutable absolute expiry and full identity binding, context caches are
  concurrency-safe and strictly bounded, synchronous optional server analysis uses
  the bounded executor, rate-bucket capacity is enforced at admission, runtime
  network/unavailable states are classified, historical hints are authoritative,
  and UI provenance/progress/cancellation terminology is corrected.
- **M1–M8 third-review corrections:** correctly owned bounded context-build
  records with no eviction of active/pending consumers and separate aggregate
  preparation/rate capacity; receipt-bound admission/retirement states that never
  treat elapsed time or missing status as completion; explicit policy lifecycle
  invalidation outside local searches; required canonical configuration and
  recomputed position/result identity; genuine retirement barriers on runtime
  acquisition plus busy/retiring state distinctions; policy-complete operation
  identity and terminal stale/retry states; one provider-cache identity including
  publication/artifact/account/runtime; and corrected UI status presentation.
  Context capacity evidence now records same-context dedup, distinct-overload,
  polling and gameplay-under-load measurements.
- **N1–N7 fourth-review corrections:** authoritative receipt lifecycle integrated
  with service task admission/completion (terminal receipts cannot admit again;
  no grace-time inference); exactly-once aggregate context-build capacity with
  cache-hit consumers outside capacity; bounded recoverable receipt reconciliation
  with account-bound direct evidence and a reconciled-before watermark; account/
  policy generation captured once across every async boundary; per-cursor cached
  position verification; publication-specific runtime model-authorization evidence;
  cross-language canonical identity fixtures; and passed production-browser direct,
  integration/offline and non-integer-limit probes on the final corrected head.
- **O1–O6 fifth-review corrections:** read-only receipt result retrieval with
  submit/observe/retrieve separation; duplicate submissions as pending observers
  without schedules or writes; atomic context-build admission with no orphaned
  records; sequence-based blocked-watermark reconciliation with bounded coalesced
  browser passes; model lease expiry derived from genuine authorization time; and
  separate bounded receipt/status rate protection with periodic cleanup. Production
  browser probes now include a real eligible local failure and completed server
  fallback with exactly one fallback POST/read-only result retrieval.
- **K10 open owner decision:** browser-only execution does not earn replay-analysis
  achievement credit because no server-verifiable analysis evidence exists. A
  future authorized replay-review activity protocol could preserve credit without
  server computation, but it changes progression semantics and requires approval.
- **Open gates:** competitive trained checkpoints and playing-strength parity,
  physical device matrix, independently verified GPU execution, Copenhagen
  depth-5 fixed-work completion, sustained-memory acceptance (30-minute JS-heap
  step remains above the unchanged growth threshold; evidence is bounded
  high-water, not proven unbounded growth), and complete distribution licensing.
- **Non-claims:** no browser-only production default, no public rollout, no
  competitive strength claim, no physical-device or verified-GPU acceptance, no
  cold offline startup (deferred to the in-progress Phase 6), and no claim that client-side restrictions can
  prevent a determined player from extracting or independently using a
  distributed engine.

## Phase 6 — Offline readiness and resilience

The TT review keeps Phase 6 open. Readiness publication is fenced by each
applicable corruption and fallback deletion. Preparation ownership extends
through the final durable lookup. The revised memory comparison follows
delayed reconstruction, checks the original workload and observes disposal
separately. The existing growth limits remain authoritative pending owner
approval. The completed-online production probe uses genuine account sessions,
a participant grant and the Hall of records after a browser process restart.

- **Status:** The core matrix, receipt, runtime ownership and authorization
  probes establish the production baseline. Package B covers the service-worker
  and residual authorization lifecycle. Package C covers storage pressure,
  interrupted preparation and durable retirement. The
  [Phase 6 acceptance matrix](#phase-6-acceptance-matrix) records application
  revisions, measured Package D outcomes and the remaining acceptance gates.
- **Delivered:**
  - Verified runtime assets are retained in a dedicated Cache Storage bucket,
    re-verified by size and SHA-256 before reuse, and pruned to a bounded set of
    compatible runtime identities. Only bytes that already passed the existing
    download/verification path are admitted.
  - The analysis service worker serves only allowlisted `/browser-analysis/runtime/`
    URLs with correct MIME types, re-hashes delivered bytes against the admitted
    digest and the signed-manifest pin, and refuses a shell captured without a CSP.
    Offline navigation responses re-attach the original security headers. Worker
    ownership, first-install activation, waiting updates, bounded readiness and
    own-registration-only retirement are explicit.
  - Canonical contexts are persisted account-scoped (64 entries / 8 MiB) and reused
    across authorized historical cursors; a persisted context is validated
    independently of the network-response cursor.
  - Server-issued offline grants (`POST /api/browser-analysis/offline-grant`) bind
    account, game/replay, version, ruleset, advisor revision, canonical context
    identity, effective advisor/seed projection, execution-policy projection,
    runtime identity and exact publication/artifact identity for neural search.
    They are signed with ECDSA P-256/SHA-256 over strict canonical JSON. Public
    verification keys are pinned from the authenticated response; private key
    material stays in the data root; rotation keeps a previous key.
  - The client verifies structure, signature against a pinned key id, bindings,
    policy, model identity and immutable expiry before offline execution. Modified
    issuance/expiry timestamps preserving the nominal duration, changed account,
    context, model, runtime, advisor settings, policy, key or signature all fail.
  - A transactional persisted authorization epoch plus tab-scoped invalidation
    broadcast makes logout, account transitions, policy changes and known denials
    clear grants/contexts even without a runtime, and prevents delayed obsolete
    writes from resurrecting authorization. Cross-tab duplicates/older epochs are
    ignored; ordinary browser shutdown does not clear grants; shared runtime bytes
    remain.
  - Reconnection returns the runtime to the online lifecycle and restores normal
    catalogue retrieval/downloading. Wall-clock grant expiry is converted once to a
    monotonic deadline; queued execution and result publication recheck it.
  - Persistent admission is transactional and bounded for contexts/grants, with
    active-resource protection, model catalogue retention and storage-usage
    reporting. Failure is classified as optional-readiness degradation, never as a
    license to claim offline readiness.
  - P06: outstanding fallback retirement metadata is stored per record (no
    whole-registry snapshot), bounded and account-scoped, with read-back conflict
    detection, cross-tab settlement, exact receipt identity and durable ownership
    required before submission. Elapsed time or a missing local record is never
    treated as proof that server work retired.
  - A narrow, deferred restarted-browser recovery entry restores only the newest
    authorized account's prepared replay context, reuses the existing board and
    analysis presentation, supports cursor navigation, cancellation/restart and
    confirms service-worker control plus shell readiness before a cold offline
    start. It is not a general analysis page or offline login.
  - S01: synchronous waiting timeouts are classified as `analysis_wait_timeout`
    (HTTP 504, `admitted: true`) instead of confirmed pre-admission
    `analysis_admission_unavailable`; interrupted admitted work uses
    `analysis_interrupted`.
- **T01–T11 resolution matrix:**

  | Finding | Correction | Evidence |
  | --- | --- | --- |
  | T11 merge main | `main@5925f0b` merged into the branch; PR #132 corrections preserved; one troubleshooting conflict resolved toward corrected main content plus the Phase 6 section | `676a147`, `git diff --check` |
  | T01 grant endpoint | `/api/api/...` corrected to `/browser-analysis/offline-grant`; response signature verified before pinning/saving | frontend unit regression asserts exact URL, CSRF, credentials, persistence and rejection of forged response; production probe exercises real issuance when the host completes initialization |
  | T02 asymmetric grant | ECDSA P-256/SHA-256, canonically signed payload, pinned public keys, stable key ids, rotation/previous key, unknown-key and malformed-signature rejection | `tests/test_analysis_grants.py`, shared `grantVectors.json` fixture verified by Python and Vitest |
  | T03 restart recovery | Deferred recovery entry restores newest authorized account/context, new runtime/workers, cursor navigation, cancellation; reconnection returns to Auth | Vitest recovery fixtures; production-browser complete-process restart passed for all rulesets and neural MCTS |
  | T04 MIME/integrity/CSP | Correct runtime content types, delivery-time digest/pin verification, repaired legacy entries, shell CSP/security-header reconstruction | runtime-cache Vitest; production browser executed modules/WASM/workers offline; deleted-WASM probe failed closed |
  | T05 revocation/ownership | Transactional account epoch, logout/account/policy/denial invalidation without a runtime, cross-tab ordering, model/game revocation helpers | integration/session/retirement Vitest; persistent-store assertions remain software-level |
  | T06 reconnection/deadlines | Online/offline lifecycle reset, monotonic deadline conversion, queued/publication rechecks, immutable expiry | integration Vitest lease/reconnection regressions; clock-domain unit coverage |
  | T07 bounded readiness | Transactional context/grant admission, active protection, runtime identity retention, bounded catalogues, storage usage, optional-failure classification | Vitest storage/runtime-cache capacity tests; production storage-pressure probe blocked |
  | T08 historical positions | Persisted-context validation separated from network cursor validation; one context reused across cursors; out-of-range rejection | integration warm-navigation Vitest; production restart analysed a different cursor than preparation on all rulesets |
  | T09 retirement ownership | Per-record persistence, read-back conflict detection, cross-tab settlement, durable ownership before submission | `analysisRetirements` Vitest (multi-record, conflict, storage failure, settlement, account scope) |
  | T10 worker lifecycle | Explicit ownership, narrow allowlist, bounded readiness/control, shell confirmation, waiting updates, own-registration retirement | production registration/control/shell readiness and offline delivery passed; update/rollback with older tabs remains open |
  | S01 | Distinct post-admission timeout/interruption classification retained | existing Phase 5 regressions |

- **W01–W06 review corrections:** local execution holds a per-position Web Lock for the whole operation; exact tokens release only their own claim, same-tab overlap is rejected busy, and fallback admission requires the same lock (without Web Locks server fallback fails safely). Startup 401/403 invalidates the cached account persistent authorization with session-generation guards; account-switch invalidation uses the persisted account cache. Registration requests the desired build even with an older owned registration and never replaces an unrelated root worker; pin publication to an older build worker is reported as online-only, not readiness, and pin inventories reject malformed/conflicting entries and confirm every requested entry. Recovery readiness uses the generated build-specific dependency inventory (analysis-recovery.json), the exact shell cache and build identity, rejects oversized/truncated inventories, protects mandatory URLs from shell eviction and rechecks their presence at recovery. Origin unreachable while navigator.onLine remains true redirects once to the matching account recovery route; explicit 401/403 is never offline eligibility. The arena top bar is deferred to recover bundle headroom. Production probes pass for cold Jarl all rulesets, neural MCTS, the seeded receipt restart regression, and startup denial followed by offline restart. Origin-unreachable entry selection failed in production and is not claimed. Still open: two-build worker update/rollback with older tabs, real quota/eviction, concurrent production pin inventory, sustained-memory transitions and screenshot refresh.
- **W01–W06 resolution matrix:**

  | Finding | Correction | Evidence / limitation |
  | --- | --- | --- |
  | W01 | Per-position Web Lock held for operation lifetime; exact-token release; same-tab busy; fallback shares lock | retirement/integration Vitest; the seeded receipt restart regression blocks local search after restart (superseded for lifecycle evidence by the EE03 genuine probe) |
  | W02 | Startup denial invalidates cached account with generation guards; account-switch uses persisted cache; one dispatcher | Auth/session Vitest; production 401 removed grants/contexts and offline restart did not recover |
  | W03 | Desired-build registration/update; unrelated root worker preserved; old-build pin result online-only; activation verifies expected control | source/type tests; two-build production upgrade/rollback open |
  | W04 | Generated build-specific mandatory inventory; exact shell/build readiness; oversized rejection; eviction protection; pin completeness/conflicts | production readiness 55 URLs; quota/eviction open |
  | W05 | navigator.onLine is a hint; transport failure selects account recovery; explicit denial never eligible | Superseded by Y01: the failed production entry exposed the login form before the asynchronous recovery decision completed. |
  | W06 | Cold Jarl all rulesets, neural, restart, seeded receipt regression, startup denial, origin unreachable, pins recorded | W03/W04 production and sustained-memory/screenshots remain open |

- **EE01–EE06 final acceptance corrections (2026-12-01):**

  | Item | Current state | Evidence / limitation |
  | --- | --- | --- |
  | EE01 denial lifecycle | Remote invalidation consumption no longer writes denial evidence; scoped/global evidence uses collision-safe IDs; recovery and warm continuation reject denied grants. | Scoped/remote denial tests; controlled invalidation-failure production probe open. |
  | EE02 runtime lease settlement | Runtime leases now cover pending Cache Storage verification, eviction and persistent writes in addition to download settlement, and the captured lease identity still prevents obsolete cleanup releasing a newer runtime. | Deterministic runtime/runtime-cache regressions; the two-tab production probe passes 53/53 checks on `267863a`. |
  | EE03 genuine receipt | Implemented and production-validated. The seeded receipt restart regression stays as a separate scenario. The new probe issues a genuine server receipt from a real eligible local failure, persists actual client ownership, observes one real admission, blocks equivalent local work in another tab and after a complete browser restart with the origin unreachable, settles only on authoritative completion, then succeeds locally, and refuses a competing fallback while local work is active. | [`browser-analysis-phase6-ee03-genuine-receipt-18ca1d9-2026-12-02.json`](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-ee03-genuine-receipt-18ca1d9-2026-12-02.json): 49/49 checks on build `18ca1d9`; `fallback_request` 0→1 and receipt sequence 0→1 on admission; zero local searches while outstanding; inverse race added no fallback admission. |
  | EE04 visible recovery | Visible content revalidates on restore/focus/visibility and before admission/result publication. | Component logic; dedicated suspension/bfcache production probe open. |
  | EE05 resilience matrix | Core 160 checks pass; multi-tab runtime ownership/eviction and concurrent pin publication are now production-validated. General quota pressure, controlled invalidation failure, two-build upgrade/rollback and sustained memory remain open. | Two-tab runtime probe (53/53 on `267863a`); do not claim unperformed scenarios. |
  | EE06 docs/UI | Active statuses corrected; UI screenshot matrix not regenerated in this round. | Remaining UI evidence open. |

- **EE03 genuine server-receipt lifecycle (2026-12-02):**
  `scripts/verify_browser_analysis_receipt.mjs` drives the real production build
  and FastAPI backend through the isolated
  `scripts/browser_analysis_receipt_probe_server.py` launcher, which keeps the
  admitted advisor evaluation outstanding until the probe releases it. A genuine
  eligible local technical failure falls back through the production workflow;
  the server issues the receipt and admits real computation; the client-persisted
  ownership record is checked against the receipt identity, account, context,
  epoch and sequence; one fallback admission is observed; a second tab and a
  complete browser-process restart with an unreachable origin both execute zero
  local searches while the receipt is outstanding; the exact record is settled
  only after authoritative completion; equivalent local analysis then succeeds;
  and in an inverse race an active local execution refuses a competing fallback
  admission without adding server computation. Local search invocations are
  observed at the real worker boundary. Measured on the fresh fixture: the
  admission snapshot starts at zero (`fallback_request` 0, receipt sequence 0)
  and reaches `fallback_request` 1, one active receipt and sequence 1; the
  second tab and the restarted offline page executed 0 local searches; the
  inverse race kept `fallback_request` at 1 and admitted no task while creating
  one prepared (never admitted) reservation. Aggregate `admitted` rose by two
  because the disposable game also schedules its gameplay AI evaluation; the
  fallback-specific counter is used for admission claims. The existing
  `verify_browser_analysis_offline.mjs --retirement-pending` run remains the
  synthetic seeded-record restart regression and is not lifecycle evidence.
  Limitations: the local failure is produced by a deterministic test-only
  WebAssembly-capability barrier in the preparing page, and the admitted
  computation is held by the test launcher rather than by real search duration.
  Re-measured on `267863a` (53/53): the stricter run also requires a genuine
  prepared receipt in the inverse race and asserts unchanged fallback-specific
  admissions.

- **EE02/EE05 runtime ownership, eviction and pin publication (2026-12-03):**
  `scripts/verify_browser_analysis_runtime_ownership.mjs` drives a disposable
  fixture served by `scripts/browser_analysis_probe_server.py`. Three genuinely
  distinct, fully verified runtime identities are staged through the existing
  runtime tooling (one unmodified and two fixture-annotated compatible builds);
  identity A is cached completely (48,106,704 bytes) and leases are held by
  their tabs. Caching the protected base group of C raises protected usage to
  62,256,198 bytes, so B's 14,149,494-byte base group cannot be admitted while A
  and C are active: B executes online, persists nothing and writes no runtime
  readiness record, while A and C keep every entry and A stays executable.
  After A is retired through `disposeLocalAnalysis`, a real Cache Storage write
  is held at the `Cache.put` boundary: caller-facing disposal returns in 4 ms,
  the exact A lease stays held, a competing B preparation waits on the shared
  admission boundary, and the lease is released 155 ms after the write settles.
  A retry then evicts A (observed 18 ms after the retry starts), stores B's
  complete 27-file base set (14,149,494 bytes) with readiness, retains protected
  C, and executes B locally without a server analysis POST. A separate
  concurrent pin-publication scenario deletes the pin inventory, publishes
  compatible A and B inventories from two clients through the real service-worker
  protocol, verifies both acknowledgements and all 38 entries per runtime,
  rejects conflicting digest and byte-size claims without changing admitted
  pins, serves the executable only against the pinned SHA-256, and keeps the
  active runtime executable. Evidence:
  [`browser-analysis-phase6-ee02-runtime-ownership-267863a-2026-12-03.json`](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-ee02-runtime-ownership-267863a-2026-12-03.json).
  Limitations: the fixture uses localhost loopback, headless Chromium and a
  test-only source annotation for the distinct identities; general storage-quota
  exhaustion, interrupted-preparation acceptance, two-build upgrades and
  physical devices remain open.

- **GG01–GG05 corrections and remaining production acceptance (2026-12-03):**

  | Item | Correction | Validation | Status |
  | --- | --- | --- | --- |
  | GG01 concurrent invalidation | `invalidateAuth` and the persisted primitive now serialize genuinely newer denial snapshots behind a running pass instead of coalescing them; an older success clears only its captured snapshot, every newer marker is covered by a committed follow-up pass, and fresh grant issuance waits for unresolved invalidation. Remote invalidations still never recreate evidence. | 6 new deterministic concurrency tests (two authentication callers, integration cleanup, newer scoped denial, failed-then-successful retry, queued-pass await, A→B→A); A1 production probe under real failure. | Implemented and validated. |
  | GG02 recovery visibility/expiry | Presentation eligibility is bound to session and visibility lifecycle generations; hiding or foreground restoration invalidates pending checks and hides content; expiry is rechecked after asynchronous validation; elapsed monotonic time plus maximum observed wall time preserve the immutable expiry across backward clock changes. | 5 new component tests (hidden pending check, foreground revalidation, superseded check, backward-clock elapsed expiry, replaced session) plus A1 live restore. | Implemented and unit-validated; production A2/A3 phases remain. |
  | GG03 probe listener safety | Launcher handshake now includes a launcher-only secret and fixture fingerprint; the probe proves the actual HTTP listener with a challenge/HMAC before authentication. Wrong listeners, occupied ports, stale launchers and foreign fixtures are rejected. Adopted profile locks are released without deleting the directory. | Executable safety self-test 26 checks (wrong listener, missing proof material, foreign fixture, adopted-lock release); A1 probe ran through the proven handshake. | Implemented and tested. |
  | GG04 (prerequisite from FF05) UI/screenshot | Not started. | — | Unperformed; requires the documentation screenshot workflow across themes, locales, breakpoints and scaling. |
  | GG05 stability observations | The FF Copenhagen probe crashed once in browser/Node during the matrix and passed on the next identical run. The earlier live-telemetry CI failure was sample-attribution scheduling sensitivity. | No application stack evidence or reproducible failure; both reruns passed unchanged. | Recorded, not reproducible; no regression claimed. |

- **HH01–HH05 preparation consistency and acceptance (2026-12-03):**

  | Item | Correction | Validation | Status |
  | --- | --- | --- | --- |
  | HH01 preparation ordering | A retained authentication invalidation is reconciled, and awaited to genuine settlement, before any fresh account-scoped context, model catalogue or grant is captured or persisted. Grant issuance verifies the committed context and (for neural) catalogue bind to the same current epoch and withholds the grant/readiness claim otherwise; context persistence is tracked and the catalogue write is awaited. | New integration test (no grant without a same-epoch context); invalidation-chain settlement tests; strengthened A1 probe proves the first fresh preparation survives an immediate offline restart with matching context/grant epochs. | Implemented and production-validated (A1). |
  | HH02 strengthened A1 probe | Reads actual contexts and model catalogue, uses full grant identities, verifies context/grant/catalogue epochs, restarts offline immediately after the first fresh preparation (no reload), exercises a second prepared replay with an unrelated denied scope, records local/server computation and separates application-build and probe-script provenance. | 24/24 checks on clean revision `6052051`; probe digest recorded. | Implemented and validated. |
  | HH03 fail-closed deferred/storage failure | Durable identity-bound denial evidence is written eagerly at logout and before account publication at login, independently of the deferred module; the account-scoped epoch advance/deletion remains the durable invalidation (no database-wide deletion). Fresh grant issuance withholds readiness while evidence blocks the scope. | Marker-write-failure, aborted-wait, login-invalidation and invalidation-chain tests. | Implemented and unit-tested; total simultaneous localStorage+IndexedDB unavailability at login cannot produce durable evidence and is documented, with fresh authorization reconciling once storage returns. |
  | HH04 remaining groups | A2/A3 live expiry/revocation/suspension, two-build upgrade/rollback, browser quota/interrupted preparation, sustained memory and UI screenshots. | — | Unperformed; no full Phase 6 acceptance claimed. |
  | HH05 documentation | Active statuses corrected, stale invalidation names fixed, one current acceptance matrix retained. | `make docs`. | Implemented. |

- **II01–II04 authorization lifecycle acceptance (2026-12-03):**

  | Item | Correction | Validation | Status |
  | --- | --- | --- | --- |
  | II01 deletion fallback | The unawaited database-wide `deleteDatabase` fallback is removed. Marker-write failure leaves the account-scoped epoch advance/deletion as the durable invalidation; unrelated accounts, runtime metadata and artifacts are untouched, and no durable guarantee is claimed when both mechanisms fail. No blocked deletion/open sequence exists. | Marker-write-failure with successful and failed transactions; no `deleteDatabase` request assertion; production A1a under a real forced transaction failure. | Implemented and tested. |
  | II02 cancellable waiting | Caller-facing invalidation waits race the pending pass against the abort signal, exit promptly on cancellation without claiming settlement, and leave the transaction owned until it genuinely settles. Reconciliation starts synchronously; subsequent valid preparation observes settlement. | Abort-while-pending, multiple-queued-pass, aborted-wait and later-settlement tests. | Implemented and tested. |
  | II03 eager authentication boundary | The smallest durable fail-closed denial evidence is written eagerly at logout and before account publication at login, with the deferred module still performing the epoch/deletion; deferred-import failure cannot silently bypass the boundary. | Auth lifecycle test (evidence present independently of deferred storage), login-invalidation test, invalidation-chain tests. | Implemented and tested. |
  | II04 strengthened acceptance | A1 now also covers a failed logout **and** failed login invalidation followed by first-preparation reconciliation and an immediate offline restart (A1a), a neural grant/catalogue epoch check, a completely restarted unrelated denied replay (A1c), and separate application/probe provenance. | 36/36 checks on clean revision `bb9a265` | Implemented and production-validated for A1/A1a/A1c; A1b neural failure/restart, A2/A3 remain open. |

- **JJ01–JJ05 authorization acceptance completion (2026-12-03):**

  | Item | Correction | Validation | Status |
  | --- | --- | --- | --- |
  | JJ01 scoped reauthorization | Only account-wide/malformed evidence blocks fresh grant issuance; a previously denied exact scope may reach genuine online authorization and clear only its captured scoped marker after verified persistence. Unrelated/newer evidence is preserved. | Scoped/global separation tests. Production A1c checks that reauthorizing the first replay preserves the second replay's denial. KK03 reauthorizes the previously denied replay itself. | See [acceptance matrix](#phase-6-acceptance-matrix). |
  | JJ02 eager authentication boundary | Eager durable evidence covers departing-account replacement, logout, expiry, known startup rejection and login, before account publication; deferred work still advances the epoch/deletes. | Auth lifecycle and scoped/global tests; production failed-logout+login barrier. | Implemented and tested. |
  | JJ03 bounded waits | Waits remove abort listeners on either outcome, have an explicit timeout and return settled/cancelled/timeout without false settlement; the pass remains owned. | Listener/deadline/cancellation and queued-pass tests. | Implemented and tested. |
  | JJ04 production acceptance | A1b neural failed-invalidation reconciliation with exact grant/catalogue, immediate restart and offline neural MCTS; A1d combined failure evidence; A2 controlled expiry while dispatch is pending and notification response; A3 controlled visibility events and clock injection. | Historical 57/57 on clean `56d7064` | See [acceptance matrix](#phase-6-acceptance-matrix) for originating revocation, actual worker result holding and Chromium history restoration. |
  | JJ05 documentation | One acceptance matrix, corrected Phase 6 substatuses. | `make docs`. | Implemented. |

- **FF01–FF06 remaining acceptance corrections (2026-12-03):**

  | Item | Correction | Validation | Status |
  | --- | --- | --- | --- |
  | FF01 authentication invalidation | Logout, session expiry, startup rejection, account switching and integration account replacement commit a global fail-closed marker before the persisted epoch advance; fresh offline-grant preparation retries the invalidation and waits for it to commit before issuing a new epoch-bound grant. Failed IndexedDB writes therefore cannot leave obsolete grants eligible after A→B→A, while a successful invalidation/deletion or fresh applicable authorization restores eligibility. Remote committed invalidations never recreate evidence. | `sessionInvalidation`, `Auth`, `AuthRecovery` and integration regressions; deterministic failed-logout, delayed-clearance and account-replacement coverage. | Implemented and unit-tested; controlled production IndexedDB-failure lifecycle probe not completed. |
  | FF02 probe safety | Shared helper validates loopback targets, a marked disposable fixture and a live launcher handshake before authentication; control files must be direct non-symlink children of the probe-owned control directory with distinct roles; profiles are probe-created/locked and cleanup re-checks ownership. Invalid arguments fail before side effects. | Executable safety self-test (20 checks) run by Vitest; launcher isolation pytest (11 cases); both production probes re-executed under the handshake. | Implemented and tested. |
  | FF03 stale recovery results | Publication is bound to the exact operation, analyzed cursor, abort signal and recovery session; only the newest validation applies; cancellation/navigation/session replacement cannot publish a delayed result; obsolete stage/error updates are suppressed; the pending gate persists until cleanup. | 11 deterministic `OfflineRecovery` component tests holding the post-search authorization check across cancel, navigate, revoke, replace and unmount. | Implemented and unit-tested. |
  | FF04 visible recovery authorization | Protected content renders only after asynchronous persisted authorization revalidation; content is hidden while hidden and revalidated on focus/pageshow restore; conservative wall time prevents backward-clock extension; immutable expiry, epoch/scope checks and cross-tab revocation hide content and cannot be resurrected by a delayed success. | Same component suite plus expiry and backward-clock tests. | Implemented and unit-tested. |
  | FF05 production acceptance at that revision | Core matrix, genuine receipt and runtime ownership re-run on `37c17f6`. | [Phase 6 acceptance matrix](#phase-6-acceptance-matrix). | Historical production result. |
  | FF06 documentation | Active statuses corrected, repetitive review-round matrices consolidated, FF evidence linked. | `make docs`. | Implemented. |

### Phase 6 acceptance matrix

The gameplay and replay checks cover suggested moves and current-side estimates.
The Hall of records review link must match the signed game and category. Local
1v1, live online play and list views cannot restore advice. Switching views must
preserve grants until a confirmed policy change, and offline permission must
still be valid when the worker returns. The production probe checks the board
markers, score meter and offline review link alongside direct game recovery.

The [evidence index](../../evaluation/browser-analysis/README.md) preserves runs by application revision and records the probe source and fixture separately.

| Scenario | Evidence class and result | Record |
| --- | --- | --- |
| Core cold and restart matrix | 160/160 on clean `9afe6f9`. Brandubh, Tablut and Copenhagen Jarl and origin-unreachable entry each passed 27/27, structural neural MCTS passed 28/28, and startup denial and the seeded receipt each passed 12/12. | [Final core matrix](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-mm-core-9afe6f9-2026-12-04.json.gz), [historical](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-ff-core-matrix-37c17f6-2026-12-03.json) |
| Genuine receipt lifecycle | 53/53 on `9afe6f9`. The production UI also shows the retirement-pending state for genuine outstanding server work. | [Final receipt](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-mm-receipt-9afe6f9-2026-12-04.json.gz), [Package B](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-receipt-ba0cf68-2026-12-03.json.gz) |
| Runtime ownership, eviction and concurrent pins | 53/53 on `9afe6f9`. | [Final ownership](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-mm-runtime-ownership-9afe6f9-2026-12-04.json.gz), [Package B](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-runtime-ownership-ba0cf68-2026-12-03.json.gz) |
| A1/A1a/A1b/A1c, controlled A2/A3 | Historical production-browser result, 57/57 on clean `56d7064`. Includes failed logout/login invalidation, recovery after reauthorization and offline 32-simulation neural MCTS. The outgoing-request hold covers pending dispatch, the fabricated message covers notification handling, and property and clock overrides cover controlled visibility and time. | [JJ results](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-jj-authorization-lifecycle-56d7064-2026-12-03.json) |
| MM authorization checks | Standalone residual 38/38 on `9afe6f9`. The earlier extended run had 63 of 66 recorded checks pass. Two old-epoch assertions failed and the fixture login rate limit stopped the remaining scenarios. | [Standalone residual](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-mm-residual-authorization-9afe6f9-2026-12-04.json.gz), [earlier extended run](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-mm-authorization-9afe6f9-2026-12-04.json.gz) |
| B1 — A installation and recovery | Actual controller, authenticated move, exact mandatory asset and readiness records, full offline restart, local Jarl and reconnection. | [Worker lifecycle](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz) |
| B2 — B upgrade | Actual B install and waiting state while A and another client controlled by A remain open. B gets matching control after both leave. The old shell remains retained, and authenticated play works during the wait. | [Worker lifecycle](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz) |
| B3 — Interrupted update and repair | Controlled asset faults and an actual browser restart at controller replacement. Incomplete preparation yields no recovery readiness. B repairs the shell within the same signed grant and survives a cold offline restart. A's stale dependency announces a reload option. | [Worker lifecycle](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz) |
| B4 — Phase 5 rollback and Phase 6 return | Actual production Phase 5 revision on compatible fixture storage, with the same browser profile. The obsolete Phase 6 worker retires, Phase 5 authenticates, plays and analyzes locally, and unrelated resources survive. Phase 6 prepares after redeployment. | [Worker lifecycle](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz) |
| B5 — Policy retirement | Actual `server_only` and `disabled` deployments. Each retires analysis caches and the registration, preserves unrelated resources and rejects recovery after restart. Server-only computes the applicable advisor evaluation. Disabled preserves gameplay estimates and suppresses optional advice. | [Worker lifecycle](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-worker-ba0cf68-2026-12-03.json.gz) |
| B6 — Deferred account paths | Production-browser login, logout, registration, verification, reset, account replacement and startup rejection. Controlled asset faults exercise the loading and retry states, eager denial before deferred invalidation, and fresh signed preparation. | [Residual authorization](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-authorization-ba0cf68-2026-12-03.json.gz) |
| KK01 — Originating revocation | Actual UI logout commits the epoch transition during computation. The old result and protected replay disappear, the execution lock settles, and a reader that missed coordination cannot recover after restart. Fresh genuine authorization restores local analysis. | [Residual authorization](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-authorization-ba0cf68-2026-12-03.json.gz) |
| KK02 — Expiry and settlement | Controlled clock with actual Python computation in progress, an actual worker result held before publication, and a cold worker initialization acknowledgement held. Protected UI and obsolete results clear, execution settles, and the signed expiry and optional server counters are unchanged. | [Residual authorization](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-authorization-ba0cf68-2026-12-03.json.gz) |
| KK03 — Exact-scope reauthorization | Controlled scope denial on a genuine replay, definitive rejection after restart, fresh signed authorization for that replay, preservation of a newer unrelated marker, immediate offline restart and local execution. Chromium reports actual back-forward cache restoration with revalidated recovery content. | [Residual authorization](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-kk-authorization-ba0cf68-2026-12-03.json.gz) |
| KK04 — Evidence and provenance | Clean application and worker identities, commands, fixture settings, source digests, storage/authorization observations and retry history are recorded. Absent admission metrics are distinguished from measured zero browser requests. | [Reproduction](../setup.md#browser-analysis-runtime-integration) and linked raw evidence |
| C1 — Native browser quota | Chromium rejects real runtime Cache Storage writes with `QuotaExceededError`. Online local Jarl completes with recovery unavailable, and removing quota pressure restores preparation. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| C2 — Persistent write faults | Controlled initial and replacement cache writes, shell and pin writes, and IndexedDB readiness, context, model and grant failures pass. Previous compatible bytes are preserved and both local methods execute. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| C3 — Missing resources | Cold starts with the fixture stopped exercise shell, deferred recovery, runtime WASM, neural artifact, readiness, context and grant removal. Applicable grants retain their exact signatures and expiry during repair. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| C4 — Interrupted preparation | Real download, cache, pin, inventory and IndexedDB operations are interrupted across complete Chromium process restarts. Incomplete authorization stays ineligible and compatible resources survive. Jarl and the published structural model work after repair. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| C5 / LL01 — Pressure, ownership and repair | Native quota failure and bounded recovery preserve an applicable grant. Logical retirement applies while the actual shell and runtime operations hold their admission locks. Obsolete pin and inventory publications fail and online gameplay continues. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| C5 / LL02 — Partial retirement | Controlled cache deletion and unregistration failures leave a retained controller. Genuine worker-context restarts reject obsolete offline delivery. Reactivation during delayed cleanup preserves newly authorized and unrelated resources. Durability relies on committing the policy record. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| LL03 — Production storage evidence | 113 checks on clean `f23d8bb` cover C1–C5. Browser quota, controlled transaction failures, actual removals and actual process restarts have separate evidence classifications. | [Storage evidence](../../evaluation/browser-analysis/README.md#phase-6-browser-storage-resilience) |
| LL04 — Rollback qualification | The genuine Phase 5 build uses compatible schema 26 fixture storage and the same browser profile across rollback and re-upgrade. Complete production database rollback evidence remains open. | [Worker lifecycle rerun](../../evaluation/browser-analysis/evidence/browser-analysis-phase6-ll-worker-f23d8bb-2026-12-04.json.gz) |
| MM01 — Unavailable policy storage | A previously controlled production page completes verified online Jarl and bound neural analysis during real calls with a controlled IndexedDB read failure. A bad digest still fails, durable offline readiness is withheld, and preparation resumes when storage returns. | [Production policy evidence](../../evaluation/browser-analysis/README.md#durable-storage-policy-and-warm-authorization) |
| MM02 — Missed retirement notification | Genuine retirement and superseded generations reject obsolete warm analysis in tabs that missed the notice. Warm authorization remains valid during a temporary read failure with no known retirement. A fresh signed grant prepares under the current controller. | [Production policy evidence](../../evaluation/browser-analysis/README.md#durable-storage-policy-and-warm-authorization) |
| MM03 — Acceptance enforcement | The production sampler applies the existing growth, peak, coverage and successful-progress gates. Controlled failures stay distinct from unexpected failures. Both full probes return status 1 for measurable growth failures and record the unavailable WASM capacity. | [Sustained resource evidence](../../evaluation/browser-analysis/README.md#sustained-resource-acceptance) |
| MM04 / D1 — Sustained resources | On `c26b84b`, full 601.779 s and 1,801.061 s windows complete 573 and 1,925 local requests with all eight transitions, zero unexpected failures and zero optional server analysis requests. Disposal settles the measured resources. RSS and JavaScript heap growth fail both profiles. | [Sustained resource evidence](../../evaluation/browser-analysis/README.md#sustained-resource-acceptance) |
| MM05 / D2 — Recovery UI | All 48 combinations validate the applied theme, language, density, board geometry, focus and read-only keyboard interaction. Representative recovery states, the real deferred header response and four inspected screenshots use the final UI build. | [Recovery UI evidence](../../evaluation/browser-analysis/README.md#recovery-ui-and-screenshots) |
| MM06 — Consolidated regression and provenance | The final clean `9afe6f9` build passed the core, worker lifecycle, focused storage policy, retained-controller, and bundle checks. The evidence index also records the exact authorization results, all raw trial outcomes, fixture versions and source digests. | [Final production evidence](../../evaluation/browser-analysis/README.md#consolidated-production-checks), [PR #135](https://github.com/freeDom-/hnefatafl/pull/135) |
| NN01 — Sustained memory and WASM capacity | Removed a redundant response clone and the probe's restored dashboard. Both final `44b91a5` windows completed all eight transitions, productive work and verified disposal. RSS and JavaScript heap growth still exceed the existing limits. ORT live capacity remains unavailable. | [Diagnostics and sustained results](../../evaluation/browser-analysis/README.md#nn01-sustained-memory-analysis) |
| NN02 — Extended authorization | 110/110 on clean `44b91a5`. The old page-only barrier missed commits from restored tabs. The complete failure scenarios roll back real writes in both documents, preserve denial through restart, and reconcile into exact fresh grants for Jarl and neural recovery. | [Authorization groups and historical replay](../../evaluation/browser-analysis/README.md#nn02-and-nn04-authorization-and-state-inspection) |
| NN03 — Native ONNX cache writes | Chromium's blob paging free-space reserve explains both native WASM write failures. A low-free-space control reproduces them on tmpfs with the same build and browser. Verified online neural execution continues and incomplete readiness stays ineligible. | [Native cache comparison](../../evaluation/browser-analysis/README.md#nn03-native-onnx-cache-storage-writes) |
| NN04 — Atomic authorization inspection | One readonly transaction reads the relevant stores and closes its database connection. A native abort test verifies explicit failure and connection cleanup. | [Authorization observations](../../evaluation/browser-analysis/README.md#nn02-and-nn04-authorization-and-state-inspection) |
| NN targeted production regressions | `44b91a5` passed cold Jarl and neural, genuine receipt, runtime ownership, worker lifecycle and policy checks. Existing UI evidence remains on `9afe6f9`. | [Final targeted checks](../../evaluation/browser-analysis/README.md#final-targeted-checks) |
| OO01 — Sustained-memory follow-up | Both full windows on clean `fb31efc` completed all eight transitions, genuine Jarl and neural work, zero unexpected failures, zero optional server analysis requests and verified disposal. RSS growth fell to 446.65 MB (10 m) and 458.45 MB (30 m) against limits of 224.21 and 224.63 MB; heap growth fell to 3.44 and 4.69 MB against 1.89 and 1.72 MB. The 30-minute late RSS mean (879.1 MB) is below its early mean (902.9 MB), so the previous sustained late plateau is gone. PartitionAlloc native retention in the renderer explains the remaining peak; live JS heaps, DOM and WASM capacities stay flat. | [Own follow-up measurements](../../evaluation/browser-analysis/README.md#oo01-sustained-memory-follow-up) |
| OO02 — Complete live WASM capacity | The probe observes the actual live `WebAssembly.Memory` capacity of every Jarl, cooperative search, neural worker and service-worker realm before its first script runs, counts shared memory once and reports unavailable instead of an estimate. Measured total is 63.05 MB in both sustained windows (20.06 + 20.06 + 16.78 MiB plus bounded growth), shared bytes are zero, and a 128 MiB budget is declared. Capacity is sampled in the measured windows and the gate now has usable coverage. | [WASM capacity](../../evaluation/browser-analysis/README.md#oo02-live-wasm-memory-capacity) |
| OO03 — Consolidated final regressions | Clean `fb31efc` passed the seven-scenario production core matrix 160/160 (Brandubh, Tablut and Copenhagen cold/restarted Jarl, restarted structural neural MCTS, origin-unreachable entry, startup denial and seeded receipt) and the focused storage-policy group 8/8. Earlier receipt, ownership, worker-lifecycle and extended-authorization evidence remains attached to its own revisions. | [Core and policy evidence](../../evaluation/browser-analysis/README.md#oo03-consolidated-final-regressions) |
| OO04 — Supported database rollback | The supported upgrade and rollback contract is snapshot restoration with the previous release, not an in-place schema downgrade. The genuine cross-version suite passed 10/10 with pinned 0.40.0/0.41.0/0.41.1/0.42/0.43 sources and databases created by historical code. A browser-profile rollback from a genuine populated Phase 5 deployment to a restored snapshot remains unverified. | [Rollback qualification](../../evaluation/browser-analysis/README.md#oo04-supported-database-rollback) |
| PP01 — Durable readiness and corruption repair | The delivery worker classifies and removes an invalid cached resource and reports its exact identity and observation time; the document invalidates in-memory and durable readiness, ignores superseded or foreign notifications, repairs online through the verified preparation/admission path and re-establishes readiness only after persistence and acknowledgement, and fails closed offline. Production-browser validation covers same-size corruption with valid metadata, verified fallback, persistent repair and a cold offline restart after the repair. | [PP01 evidence](../../evaluation/browser-analysis/README.md#pp01-durable-readiness-and-corruption-recovery) |
| PP02 — Shared WASM capacity accounting | Independent instances are counted individually; shared memory is exact only when its identity is unambiguous and is otherwise reported as ambiguous with no exact total. Renderer identity is attributed lazily only when shared memory appears. Measured totals stay 58.85/63.05 MB with zero shared and zero ambiguous bytes. | [PP02 and PP03 evidence](../../evaluation/browser-analysis/README.md#pp02-and-pp03-wasm-capacity-accounting-and-completeness) |
| PP03 — Complete WASM observation | Pre-first-script instrumentation is required, live analysis workers are reconciled against observed targets, nested and duplicate attachments are handled, late or missing instrumentation is reported as incomplete, and only a genuine disposal may report zero. Three Chromium integration tests and 45 unit checks pass. | [PP02 and PP03 evidence](../../evaluation/browser-analysis/README.md#pp02-and-pp03-wasm-capacity-accounting-and-completeness) |
| PP04 — Sustained-memory acceptance | Both windows on `dd5b7a6` complete all eight transitions, the restored one-second sampling cadence (600/600, 1,800/1,800), live WASM capacity coverage, zero failures and zero optional server requests. RSS growth is still 473.75/479.93 MB against 225.35/226.99 MB limits and heap growth 3.86/4.07 MB against 1.88/1.90 MB; the peaks follow session reacquisition and the late means show no sustained growth. Native renderer allocator retention remains the measured source. | [PP04 evidence](../../evaluation/browser-analysis/README.md#pp04-sustained-memory-acceptance) |
| PP05 — Observer overhead and throughput | Controlled full/capacity-only/disabled diagnostic runs share the same productive-work outcome and show median sampling of 23/6/5 ms; acceptance sampling recovered to the one-second cadence and completions rose to 457/1,457. | [PP05 evidence](../../evaluation/browser-analysis/README.md#pp05-observer-overhead-and-throughput) |
| PP06 — Consolidated regressions | Core 185/185, receipt 53/53, ownership 53/53 and policy 8/8 on `dd5b7a6`. Extended authorization is 109/110; the only failure is the back-forward-cache assertion, which Chromium disabled for the headless shell (`BackForwardCacheDisabledForDelegate`, `BrowsingInstanceNotSwapped`). The two-build worker probe and the genuine Phase 5 browser rollback were not re-executed. | [PP06 evidence](../../evaluation/browser-analysis/README.md#pp06-consolidated-regressions) |
| QQ01 — Cache-mutation ownership | The delivery worker never deletes or rewrites Cache Storage in the fetch path; a prepared document owns mutation inside the admission lock with a fresh verification. Corruption classification reports the exact resource; normal first-time misses and in-progress preparations are ignored; immutable identities and unrelated resources are untouched; verified network fallback remains. | [QQ01 evidence](../../evaluation/browser-analysis/README.md#qq01-cache-mutations-are-ownership--and-generation-aware) |
| QQ02 — Durable version-bound readiness | Readiness and a bounded per-group corruption marker carry monotonic versions bound to the active storage generation. The marker is written before notification, the throttle cannot suppress it, obsolete failures are ignored by version, historical reuse writes nothing, and repairs advance above the marker. Misses are classified by whether a confirmed resource set exists and whether a preparation holds admission. | [QQ02 evidence](../../evaluation/browser-analysis/README.md#qq02-durable-version-bound-readiness-invalidation) |
| QQ03 — Session/context-bound instrumentation | Early instrumentation requires a successful paused install through the same session whose token is present in the live realm; duplicates never promote on another session's pause, replaced contexts are reported, attempts are bounded and attachments serialized. Four Chromium tests and 47 unit checks pass. | [QQ03 evidence](../../evaluation/browser-analysis/README.md#qq03-instrumentation-evidence-is-session--and-context-bound) |
| QQ04 — Sustained-memory peaks | Both windows pass every non-growth gate with full one-second sampling and complete WASM coverage. RSS growth 444.43/457.62 MB against 224.34/224.89 MB and heap 4.15/4.43 MB against 1.67/1.76 MB still fail; late means are 923.7/877.7 MB. Removing spurious repair churn improved the peak by 29.3/22.3 MB; the residual is native allocator retention. Limits unchanged. | [QQ04 evidence](../../evaluation/browser-analysis/README.md#qq04-sustained-memory-acceptance) |
| QQ05 — Final regressions and BFCache | Core 210/210, receipt 53/53, ownership 53/53, policy 8/8 and extended authorization 110/110 on `2151441`. Genuine BFCache restoration used the full Chromium build with Playwright's default disable flag removed. The two-build worker probe and genuine Phase 5 browser rollback were not re-executed. | [QQ05 evidence](../../evaluation/browser-analysis/README.md#qq05-final-regressions-and-bfcache) |
| RR01 — Invalidation independent of preparation | Known corruption is always invalidated regardless of any held or pending admission lock; missing entries count only when a confirmed resource set existed; normal first-time misses and the exact-resource repair are not reclassified. The document defers duplicate repair while it owns verification and its conditional publication rejects the attempt if a marker arrived. Production: 40/40 readiness/repair probe with a real held admission lock, no deadlock, and core 225/225. | [RR01 evidence](../../evaluation/browser-analysis/README.md#rr01-invalidation-does-not-depend-on-preparation-scheduling) |
| RR02 — Explicit failed invalidation | Marker transactions report committed/aborted/stale/unavailable only after the transaction settles; a transient abort is retried once; if the marker still fails the worker deletes the durable readiness record; the session-only guard is cleared by a verified delivery; complete persistence unavailability is documented as a session-only guarantee that still fails closed at delivery. | [RR02 evidence](../../evaluation/browser-analysis/README.md#rr02-failed-invalidation-is-explicit-and-recoverable) |
| RR03 — Publication bound to verification | Each attempt observes the corruption-marker version before reading bytes; publication above the marker only if no newer marker was committed meanwhile; stale attempts do not re-assert in-memory or durable readiness; the historical shortcut re-reads readiness after the metadata check. | [RR03 evidence](../../evaluation/browser-analysis/README.md#rr03-readiness-publication-is-bound-to-its-verification-attempt) |
| RR04 — Observer ordering documentation | Documentation corrected: page worker auto-attach is enabled while the page is paused and only then resumed; a Chromium regression covers a worker created by a page's first script and requires early evidence or an explicit incomplete result. | [RR04 evidence](../../evaluation/browser-analysis/README.md#rr04-observer-ordering-documentation) |
| RR05 — Sustained memory | Both windows pass every non-growth gate with complete sampling and WASM coverage; RSS growth is 448.15/465.13 MB against 225.94/224.72 MB and heap 4.86/4.31 MB against 1.76/1.78 MB; late means 917.3/879.6 MB. Limits unchanged; owner proposal remains separate. | [RR05 evidence](../../evaluation/browser-analysis/README.md#rr05-sustained-memory) |
| RR06 — Regression matrix and rollback | Core 225/225, receipt 53/53, ownership 53/53, policy 8/8, extended authorization 110/110 with genuine BFCache. The two-build worker lifecycle probe and the genuine populated Phase 5 deployment browser rollback were not executed (no native systemd updater deployment in this container; the historical cross-version suite covers the deployment/schema mechanism). | [RR06 evidence](../../evaluation/browser-analysis/README.md#rr06-regression-matrix-and-remaining-lifecycle-validation) |
| S1 — Final readiness-state correctness | Documented state invariants; SS01 stale observations are terminal no-ops and fallback deletion is generation/version guarded; SS02 corruption-state revision advances on every applicable event; SS03 preparation/ownership tokens and local reconciliation; SS04 corrected historical evidence abbreviation. Unit 329, Chromium observation 5, readiness/repair 43/43 with real IndexedDB and Web Lock interleavings. | [S1 evidence](../../evaluation/browser-analysis/README.md#s1--final-readiness-state-correctness) |
| S2 — Cross-build lifecycle and genuine rollback | Standalone two-build probe 42/42 with builds A `f5a610d`, B `0933b28` and genuine Phase 5 tag `0.43`, including rollback, re-upgrade, cold offline recovery and unrelated-resource preservation. Genuine native updater/snapshot rollback not executed: no authorized Phase 6 stable artifact and no disposable native-systemd snapshot target; algorithm and assertions documented. | [S2 evidence](../../evaluation/browser-analysis/README.md#s2--cross-build-lifecycle-and-genuine-rollback) |
| S3 — Multidimensional memory acceptance | Non-authoritative v1 profile implements A–I criteria, explicit unavailable/missing intervals, 17 synthetic-trace tests and dual evaluation over identical samples. Final: A/B/D/E/F/G/H/I pass, C fails/unavailable; legacy growth gate remains authoritative and still fails. Owner approval required. | [S3 evidence](../../evaluation/browser-analysis/README.md#s3--multidimensional-memory-acceptance-non-authoritative) |
| S4 — Platform validation | Desktop Chromium capability and practical stability executed; Firefox/WebKit, Android/iOS, low-memory desktop, OS suspension and WebGPU execution listed as not executed with exact prerequisites and runbook. No device-driven production change. | [Platform runbook](../../evaluation/browser-analysis/platform-validation-phase6.md) |
| S5 — Final consolidated matrix | Core 228/228, receipt 53/53, ownership 53/53, policy 8/8, authorization 110/110 (genuine BFCache), worker lifecycle 42/42, observation 5/5; UI recovery smoke via offline probe and CI. Final acceptance matrix separates passed/failed/unavailable/not-executed/owner/external. | [Final matrix](../../evaluation/browser-analysis/README.md#consolidated-final-acceptance-matrix) |
| TT01–TT03 | Repeated corrupt deliveries and fallback deletions supersede older verification attempts. Preparation ownership lasts through reconciliation. | [Readiness contract](../browser-analysis.md) |
| TT04–TT07 | Proposed v2 records delayed peaks, continuous settling, comparable windows, seven post-disposal observations and original workload invariants. Legacy limits remain authoritative. Both durations failed. | [Memory results](../../evaluation/browser-analysis/README.md#memory-and-throughput) |
| TT08–TT10 | Genuine completed online recovery passed 12/12. The short regression did not reproduce. All advisor presets and custom algorithms produced moves and estimates. Cold recovery uses the latest signed revision. | [Consolidated matrix](../../evaluation/browser-analysis/README.md#phase-6-tt-acceptance-and-local-advisor-coverage) |
| External acceptance gates | Physical devices, OS-level suspension, verified GPU execution, competitive checkpoints/strength, redistribution licensing, Copenhagen depth-5 and K10 owner approval remain open. | [Phase 7](#phase-7--production-acceptance) and the existing sub-status matrix below. |

Builds A and B have distinct fingerprints and worker inventories. A and B share a schema 27 fixture. The Phase 5 rollback target uses compatible fixture storage at schema 26, with the same browser profile.

The pre-fix rollback retained the old Phase 6 controller and used server advice in Phase 5. The pre-fix startup test retained durable denial during the invalidation asset failure, then emitted an uncaught import rejection. The acceptance reruns exercise both corrections.

- **FF05 CI telemetry-flake investigation:** the initially failing
  `tests/test_phase3c_workflow.py::test_live_memory_collection_separates_warmup_and_acceptance`
  requires every sample in its 1 s measured window to be attributed to the live
  telemetry session. On the loaded CI host one sample preceded telemetry
  attribution, so `progress_consistency.verified` was false while the structural
  and workload checks held. The test passes locally (3.3 s) and on the CI rerun
  without any change; the assertion was retained. This is sample/attribution
  scheduling sensitivity in the short live-collection window, not a Phase 6
  lifecycle regression or a reason to weaken acceptance assertions.

- **Phase 6 review-round index (2026-11-30 – 2026-12-01):** earlier correction
  rounds are consolidated here; their raw reports remain in the evidence index.
  Durable behavior is covered by the canonical sections above and the current tests.

  | Round | Durable outcome | Evidence |
  | --- | --- | --- |
  | V01–V07 | Durable local claim under the shared retirement lock, one invalidation ingestion path, build-specific worker registration, serialized immutable pin inventories and readiness URL rechecks. | `browser-analysis-phase6-v01-v07-2026-11-30.json` (production rerun blocked by a host filesystem failure; software tests only) |
  | Y01–Y07 | Recovery-entry selection, loss-of-fixture corrections and scoped continuity. | `browser-analysis-phase6-y01-y07-2026-12-01.json` |
  | Z01–Z06 | Aggregate runtime admission, verified-only readiness, awaited startup denial, durable enumeration and online-only unrelated controllers. | `browser-analysis-phase6-z01-z06-2026-12-01.json`, per-scenario `z-*.json` |
  | AA01–AA07 | Shared runtime admission lock, denial-before-invalidation, shell admission, promotion readiness and fixture guarding. | `browser-analysis-phase6-aa01-aa07-2026-12-01.json` |
  | BB01–BB06 | Active-identity locks, denial survival across auth/me, in-memory receipt ownership, shell accounting and readiness invalidation. | `browser-analysis-phase6-bb01-bb06-2026-12-01.json` |
  | CC01–CC06 | Shared lease initialization, nonblocking victim locks, scoped denial evidence, unresolved-receipt admission, shell rollback accounting and resource-presence readiness. | `browser-analysis-phase6-cc01-cc06-2026-12-01.json` |
  | DD01–DD05 | Victim-runtime locking, scoped/versioned denial evidence, executable shell accounting, warm-continuation denial and bounded shell repair. | `browser-analysis-phase6-dd01-dd05-2026-12-01.json` |
  | EE01–EE06 | Remote-denial lifecycle separation, collision-safe denial identities, settled runtime lease release, visible recovery revalidation and the genuine receipt lifecycle. | `browser-analysis-phase6-ee01-ee06-2026-12-01.json`, `browser-analysis-phase6-ee03-genuine-receipt-*.json` |

  The [Phase 6 acceptance matrix](#phase-6-acceptance-matrix) records the current
  status of those historical limitations.

- **U01–U10 resilience corrections:** retirement ownership is enforced at the
  shared local-execution boundary (offline recovery cannot start overlapping work
  while an equivalent receipt may be active); invalidation is idempotent and
  separates originating/committing from consuming another tab's event; known grant
  denials stop obsolete work and revoke persistent authorization instead of being
  swallowed as optional readiness; executable delivery requires the trusted
  manifest pin inventory (missing/wrong pins and self-consistent cached
  substitutions fail closed); recovery is route/account scoped and closes on expiry
  or cross-tab revocation; retirement reservation uses serialized Web Locks with
  durable read-back and tombstone-matched settlement; runtime/shell readiness is
  confirmed and bounded; service-worker caches are build-bound with waiting
  updates and own-registration retirement; authorization deadlines keep the
  original absolute issuance window with strict backward-clock rejection; UI copy
  uses the existing translator with a deferred German resource.
  Unit/software regressions cover these; production probes pass for Jarl on all
  rulesets and neural MCTS including wrong-pin/self-consistent substitution,
  different-route/account recovery rejection, cross-tab revocation while visible,
  cancellation and missing-resource failure. The production outstanding-retirement
  probe did not reproduce the seeded receipt and is not claimed; that path is
  covered by the shared-boundary unit regression. See the
  [Phase 6 acceptance matrix](#phase-6-acceptance-matrix) for the later production
  evidence and current limitations.
- **U01–U10 resolution matrix:**

  | Finding | Correction | Evidence / limitation |
  | --- | --- | --- |
  | U01 retirement in recovery | Shared `runLocalAnalysis` boundary rejects `retirement-pending` when an equivalent receipt exists; no server call offline | integration Vitest; production seeded-receipt probe did not reproduce the seed, so not claimed |
  | U02 invalidation/denial | Coalesced originating invalidation, apply-without-rebroadcast, ordered epochs; typed grant denial revokes account/game/model and is not fallback-eligible; authorization generation guards async boundaries | sessionInvalidation/integration Vitest; production cross-tab revocation passed |
  | U03 manifest integrity | SW requires a trusted pin for cached **and** network runtime delivery, rejects missing/wrong pins, merges classical/neural inventories, acknowledged publication barrier, pins published before downloads | runtime/serviceWorker code; production self-consistent substitution and wrong-pin probes fail closed |
  | U04 recovery scope | Recovery only for non-public account routes and matching game/base path; account cache required; expiry timer and cross-tab invalidation clear visible replay/results | recovery Vitest; production different replay/public route/other account rejected and visible revocation closed the surface. An origin that is unreachable while `navigator.onLine` still reports online continues to show normal login; it is not treated as offline eligibility. |
  | U05 atomic retirement | Web Locks serialization with durable read-back, shared capacity, exact-receipt settlement and tombstone matching; stale deletion ignored | 41 retirement Vitest including concurrent reservation and stale deletion; the genuine-receipt probe exercises cross-tab exclusion, restart recovery and authoritative settlement; a production multi-tab retirement-race probe is still open |
  | U06 readiness/budgets | Persisted runtime/recovery readiness records; transactional context/grant admission; bounded runtime identities, shell entries and model catalogue; optional storage failure never claims readiness | runtime/cache Vitest; the two-tab ownership probe validates active-victim protection, aggregate-budget degradation and settlement-ordered eviction on `37c17f6`; actual browser quota exhaustion remains open |
  | U07 worker lifecycle | Build-hashed registration/caches, owned-controller+build check, waiting updates, bounded shell retention, prepared-recovery requirement, own-registration retirement | Source/unit and historical production registration/control. Current update and rollback results are in B. |
  | U08 deadlines/metadata | Absolute authorization deadline retained through grant/warming, monotonic enforcement, strict backward-clock rejection, queued/publication rechecks, ordered availability and epoch-guarded catalogue/key writes | Integration/authorization Vitest and FF04 component checks. Current production expiry evidence is in KK02. |
  | U09 evidence | Four final production runs on build `5f82e4dd…` (26 checks Jarl per ruleset, 27 neural; clean rebuild `9709cb7` has the identical fingerprint) plus route/account/pin/revocation checks | evidence index; U01 seeded probe and update/rollback not claimed |
  | U10 UI/i18n | Deferred German resource through existing translator, existing controls/tokens, expired/revoked/retirement/missing-resource states, keyboard board/buttons | component/UI regressions; screenshot refresh dependent on documentation workflow |

- **Production validation:** probe revision `051e97c` (latest main `95c972e` merged after the probes with an unchanged frontend fingerprint), production build
  fingerprint `71e908bf…` (599,957 raw / 191,031 gzip bytes), served by FastAPI
  with real CSP, staged 48,106,704-byte runtime, published 47,155-byte structural
  smoke model (`79b3fbaa…`, not competitive), real login/CSRF and a persistent
  Chromium profile. Each run authenticated, prepared a replay through the
  production UI, persisted context + pinned keys + ECDSA grant, closed the whole
  browser, relaunched offline, restored the recovery surface, stepped to a
  different cursor, ran analysis with zero successful `/api/` responses, then
  reconnected and observed no added server computation. Cold analysis: Brandubh
  2.8 s, Tablut 4.4 s, Copenhagen 4.4 s, neural MCTS 4.8 s; online preparation
  3.5–8.6 s; 14.1 MB verified runtime cache (48.1 MB when neural assets are
  retained), 2.2–3.3 kB context. Cancellation/restart
  and a deleted `pyodide.asm.wasm` (explicit missing-resource failure) passed. An
  earlier attempt failed under unrelated host load; both raw records are in the
  [evidence index](../../evaluation/browser-analysis/README.md).
- **Still open in Phase 6:** the authoritative peak-growth gate still fails on
  `f5a610d` (RSS growth 428.2/437.6 MB against 213.5/214.6 MB), although the
  absolute 2,048 MB budget, late means and every other gate pass. A
  multidimensional proposed profile is implemented and tested but needs owner
  approval before it can replace the authoritative criteria. The two-build
  browser-profile rollback against the genuine Phase 5 release passes; genuine
  native updater/snapshot deployment rollback remains unexecuted because no
  Phase 6 stable release is authorized and no disposable native-systemd snapshot
  target exists. Physical devices, Firefox/WebKit, OS suspension and verified GPU
  execution remain open external gates in the
  [Phase 6 acceptance matrix](#phase-6-acceptance-matrix).
- **Proposal for owner consideration (not applied):** the residual failure is a
  single transient peak after genuine session reacquisition, dominated by native
  Chromium allocator retention that the application cannot release. A
  peak-window criterion (for example a bounded post-transition settling window
  rather than a maximum sample against the 60-second baseline) would describe
  legitimate allocator behaviour more faithfully, at the cost of a less strict
  gate. The existing growth limits remain in force until the owner approves any
  change.
- **Boundary:** Phase 5 implements warm offline execution after online
  initialization. Phase 6 adds cold runtime initialization and recovery after a
  complete browser restart when resources were previously downloaded, verified,
  persisted and authorized. It does not implement offline login, offline online-game
  submission, queued gameplay mutations or a full PWA.

## Phase 7 — Production acceptance

- **Status:** Not started.
- **Scope:** competitive trained-model validation and playing-strength
  preservation, physical Windows/Linux/Android/Safari acceptance, independently
  verified GPU execution evidence, sustained-memory acceptance, mobile
  resource-pressure validation, Copenhagen depth-5 acceptance, distribution
  licensing acceptance, controlled rollout with measured fallback rates, the K10
  replay-credit owner decision, and the owner decision to make browser-only the
  production default.

## Phase 8 — Server analysis decommissioning

- **Status:** Not started.
- **Scope:** disable legacy server analysis by default, resolve compatibility
  dependencies (including locally unsupported classical MCTS/baseline agents and
  Jarl >5 s / neural >10 s budgets), remove obsolete server-analysis endpoints and
  scheduling infrastructure, and preserve native engines needed by AI opponents,
  training, tournaments, testing and ordinary gameplay.

A full offline application startup remains a separate optional future task and is
not part of Phases 5–8.

## Sub-status matrix

| Area | Status |
| --- | --- |
| Production-equivalent Jarl execution | Validated (browser worker) |
| All-repetition fixed-work correctness gate | Implemented and validated (r3) |
| Fixed-work acceptance completion | Brandubh/Tablut complete; Copenhagen 3 cases unresolved |
| Fixed-time search performance | Partially validated (informational only) |
| Brandubh validation | Validated (depth 3 and 5 fixed-work) |
| Tablut validation | Validated (depth 3 and 5 fixed-work) |
| Copenhagen validation | Partially validated (depth 3 full; depth 5 limited on 3 cases) |
| Native ONNX parity | Validated (smoke model) |
| Actual browser WASM execution | Validated |
| Browser WASM numerical policy parity | Validated (smoke model, actual returned policy) |
| WebGPU capability | Reported; adapter unavailable |
| Verified GPU execution | Blocked (no physical adapter) |
| Distinct-position batched inference | Completed (1–32, equals single inference) |
| Complete inference-response contract | Validated (mandatory fields; no substitution) |
| Independent batch order/association | Validated (16 corruption kinds) |
| Output-tensor release on failure paths | Validated (7 instrumented checks) |
| Request-side model identity binding | Validated (client + worker; 6 corruption kinds) |
| UI operation ownership through asset loading | Validated (delayed asset/cancel checks) |
| Hardware-independent provider tests | Validated (deterministic + outcome-agnostic) |
| Larger-board reference compatibility | Structurally validated (Copenhagen fixture 11.57 MB) |
| Actual-browser UI clean-state flows | Validated (11 interaction checks) |
| GPU execution evidence | Not available (no per-operator diagnostic); GPU execution blocked |
| Competitive trained-model validation | Blocked (weights unavailable) |
| Physical-device validation | Blocked |
| Worker lifecycle validation | Validated (27 deterministic Node checks + browser gates) |
| Artifact integrity/lifecycle validation | Validated (structural negative tests) |
| Runtime tensor validation | Validated (worker rejects malformed outputs) |
| Playing-strength validation | Not started |
| Production integration | Implemented and merged (Phase 5 transparent UI; disabled by default) |
| Phase 6 / persistent verified runtime Cache Storage | Production-validated: cold restart, ownership/eviction and concurrent pins |
| Phase 6 / offline initialization from persisted manifest | Production-validated (cold restart, all rulesets) |
| Phase 6 / server-issued offline grants | Validated (signed grants, reauthorization and denial lifecycle) |
| Phase 6 / persistent canonical contexts and model catalogue | Validated with bounded account-scoped storage and same-epoch issuance |
| Phase 6 / cold offline neural session reconstruction | Validated from the verified artifact cache with the structural smoke model |
| Phase 6 / service-worker runtime/shell serving | Actual two-build update, rollback, repair and policy retirement in the [Phase 6 acceptance matrix](#phase-6-acceptance-matrix) |
| Phase 6 / restarted-browser recovery surface | Implemented; production-validated for offline restart and origin-unreachable transport failure |
| Phase 6 / sustained resources and recovery UI | All 48 UI combinations pass. Both measured resource windows still exceed the peak RSS and JavaScript heap growth limits; sampling cadence, WASM capacity measurement, readiness/corruption correctness and the sustained late mean are resolved. |
| Phase 6 / P06 retirement across browser restart | Validated (seeded regression and genuine receipt lifecycle) |
| S01 / post-admission timeout classification | Resolved: `analysis_wait_timeout` / `analysis_interrupted` distinct from pre-admission rejection |
| Phase 2 / Phase 1 follow-up corrections | Completed (retryable assets, lifecycle ownership, independent boundaries, mandatory identity) |
| Phase 2 / shared PyTorch-free position encoding | Completed and exact-parity validated |
| Phase 2 / cooperative browser search driver | Completed (software-validated) |
| Phase 2 / deterministic search parity (Level A) | Completed: 21/21 exact, all rulesets |
| Phase 2 / actual model-backed parity (Level B) | Validated with structural smoke models only |
| Phase 2 / Brandubh | Search, parity and benchmark validated (smoke model) |
| Phase 2 / Tablut | Search, parity and benchmark validated (smoke model) |
| Phase 2 / Copenhagen | Search, parity and benchmark validated (smoke model) |
| Phase 2 / sequential neural MCTS | Completed (correctness reference) |
| Phase 2 / independent search batching | Not implemented (Phase 3B candidate) |
| Phase 2 / single-tree batching | Deferred to Phase 3B |
| Phase 3A / independent workload identity | Validated (recomputed from level, settings, states/history, evaluator, model) |
| Phase 3A / diagnostic counters | Validated (non-negative; terminal zeros; Level A and B) |
| Phase 3A / test-hook isolation | Validated (dedicated test worker; normal worker has no capability; direct test actions rejected) |
| Phase 3A / profiling instrumentation | Implemented (boundary, bytes, serialization, parsing, policy extraction, unattributed) |
| Phase 3A / legal-only inference transport | Validated (exact legal-probability and end-to-end full/compact search parity; full path retained) |
| Phase 3A / full vs compact search parity | Validated (13 fixed-work cases across three rulesets, 32×2, 13 fixed-time cases) |
| Phase 3A / measured optimization | Validated on smoke/representative architectures (+22–87 %); allocation cleanup below noise |
| Phase 3A / representative 32×2 architecture | Performance measured only; synthetic, not competitive validation |
| Phase 3B / direct worker transport | Implemented opt-in; no reproducible gain after hardening; relay default |
| Phase 3B / exact inference cache | Implemented opt-in; repeated-workload benefit demonstrated |
| Phase 3B / independent batching | Implemented opt-in; actual two-context batching validated; no CPU smoke gain |
| Phase 3B / single-tree batching | Deferred with rationale |
| Phase 3B / subtree reuse | Deferred with rationale |
| Phase 3B / sustained memory | Monitoring/validator implemented; 10/30-minute profiles blocked |
| Phase 3C-A / detach acknowledgments | Validated (strict/fail-closed) |
| Phase 3C-A / competitive checkpoint validation | Implemented; blocked (no competitive checkpoints) |
| Phase 3C-A / tournament harness | Implemented/validated structurally; competitive/browser tournament blocked |
| Phase 3C-A / memory validation | Monitor/validator implemented; sustained profiles blocked |
| Phase 3C-A / device & WebGPU evidence | Runbook/validator implemented; physical hardware blocked |
| Phase 3C-A / Copenhagen depth-5 | Re-measured natively through 30 s; depth 5 still incomplete |
| Phase 3C / competitive models | Blocked (private checkpoints unavailable) |
| Phase 3C / playing-strength tournaments | Not started |
| Phase 3C / physical GPU/mobile | Blocked (hardware unavailable) |
| Phase 3C / sustained memory stability | Not started |
| Phase 2 / WASM inference in search | Validated |
| Phase 2 / WebGPU-requested inference in search | Not validated (no adapter) |
| Phase 2 / verified physical GPU execution | Blocked (no per-operator diagnostic, no adapter) |
| Phase 2 / worker communication overhead | Measured: 36 % step boundary, ~64 % of neural wait is dispatch/transport |
| Phase 2 / search cancellation | Validated (cooperative + bounded recovery) |
| Phase 2 / search memory lifecycle | Generator/trace/diagnostics released; long-term growth unmeasured |
| Phase 2 / competitive trained models | Blocked (weights unavailable) |
| Phase 2 / end-to-end simulations per second | Measured for smoke fixtures only (232–564/s) |
| Phase 2 / tactical validation | Validated structurally (legal moves, terminals, immediate wins) |
| Phase 2 / playing strength | Not started |
| Phase 2 / search ownership before initialization | Validated (24 coordinator checks) |
| Phase 2 / cancellation across search and inference workers | Validated (drain/terminate, replacement refusal, repeated recovery) |
| Phase 2 / model identity and checkpoint binding | Validated (source-weight fingerprint, same-architecture different-weight rejection) |
| Phase 2 / search-context cleanup | Validated (all exit paths, registry capacity, final summary) |
| Phase 2 / independent production MCTS parity | Validated (exact deterministic reference, real-network policy reference) |
| Phase 2 / custom-position tactical parity | Validated (owner-style positions including repetition history) |
| Phase 2 / fixed-work benchmark acceptance | Validated (raw-record coverage, completion, duplicates/missing) |
| Phase 2 / fixed-time benchmark acceptance | Validated (informative unequal-work reporting, no false ratio) |
| Phase 2 / staged-source integrity | Validated (mandatory digests; 21 negative checks) |
| Phase 2 / lazy neural asset loading | Validated (Jarl with neural assets unavailable) |
| Phase 2 / bfcache and navigation restoration | Validated (full neural search after restore) |
| Phase 2 / native encoding performance | No regression; 8.9–15.5× faster with exact parity |
| Phase 2 / semantic search-result validation | Validated (exact terminal values, best-move consistency, recomputed identity, 10+ negative cases) |
| Phase 2 / fresh-page analysis initialization | Validated (auto position load, retry, selection preservation, 30 UI checks) |
| Phase 2 / independent fixed-work completion | Validated (native and browser classified separately; terminal/immediate-win exceptions) |
| Phase 2 / cascading supersession ownership | Validated (29 coordinator checks; owner-bound requests, inherited cleanup barrier) |
| Phase 2 / real pending-inference browser coverage | Validated (bounded delay seam; healthy reuse and unhealthy replacement) |
| Phase 2 / parity CLI failure reporting | Validated (structured input/workload/execution failures) |
| Phase 2 / custom-source verification | Validated (file vs embedded, mandatory digest, property-order independence) |
| Phase 2 / built-in and custom workload contract | Validated (versioned source, state/history reconstruction, file digest, structured failures) |
| Phase 2 / abandoned inference error handling | Validated (success, cleanup/session failure, generic error, obsolete generation, drain timeout) |
| Phase 2 / UI replacement admission after cancellation | Validated (23 browser checks; bounded cleanup awaited; immediate restart without sleeps) |
| Phase 2 / experimental UI | Validated in the isolated spike (23 checks; position/settings ownership) |
| Phase 2 / production integration | Phase 4 foundation and Phase 5 transparent UI merged; Phase 6 offline work in progress |

## Open findings and technical debt

- Browser Pyodide is consistently ≈2.1–2.3× slower than native CPython at equal
  completed work; expected overhead, not a regression.
- Three Copenhagen depth-5 fixed-work cases cannot finish inside the 60 s safety
  limit on native CPython either. They are reported as unresolved acceptance
  targets; lengthening the budget or choosing a shallower workload is a Phase 3
  decision, not a silent assertion change.
- The neural runtime exposes no per-node placement API; strict GPU-only execution
  may remain unverifiable and is reported as `webgpu-session-unverified`.
- The smoke model's absolute latencies are not representative of competitive
  networks or of MCTS simulation throughput.
- Headless Chromium does not expose `performance.memory`, and ORT Web does not
  expose its WASM heap size, so heap fields are `null`; no memory-stability claim
  is made.
- `verify_jarl.mjs`/`neural_*.mjs`/`mcts_*.mjs` remain opt-in browser gates; their
  comparison and validation logic is covered by ordinary native pytest.
- Phase 2 measured overhead: the coordinator/Pyodide per-step boundary (≈0.68 ms
  per dependent evaluation, 36 % of end-to-end time) and inference dispatch
  transport (≈64 % of neural wait) dominate before Python traversal. These are
  measured, not optimized, in Phase 2.
- Phase 2 throughput numbers use 4-channel, zero-residual structural fixtures.
  They say nothing about competitive-network throughput; raw inference throughput
  is not extrapolated to MCTS throughput.
- Search-result identity is the full position (including repetition history) plus
  ruleset, model digest, effective settings, seed and algorithm version. The
  six-plane encoding is an inference-input identity only and is never used to
  reuse a completed search result.

## Phase 3B/3C remaining priorities (from measured evidence)

1. Reduce the remaining ~40 % per-step coordinator↔Pyodide boundary cost: measure
   a direct search-worker↔inference-worker `MessageChannel` against the relay,
   keeping per-request timeout, cancellation, identity and ownership checks.
2. Evaluate bounded exact inference caching against the existing prediction reuse;
   retain only if repeated-workload measurements justify memory and complexity.
3. Add independent-search batching over several cooperative contexts; report
   actual batch distribution, foreground latency and cancellation isolation.
4. Only then evaluate single-tree batched leaf selection with virtual loss,
   reservations, exactly-once backpropagation and deterministic ordering.
5. Run owner commands with competitive checkpoints (32×2 and larger) for parity,
   throughput, memory growth and fixed-work/fixed-time role-balanced tournaments.
6. Physical-device and WebGPU runs with the documented placement reporting, plus
   sustained memory/stability profiles.

## Recommended next tasks

1. Provide representative trained checkpoints (32×2 and larger) for all three
   rulesets and run the documented export/parity/browser commands, including the
   Phase 2 neural MCTS parity and benchmark commands.
2. Run the neural MCTS benchmark (`--provider webgpu --require-webgpu`) and the
   Phase 1 inference gates on physical Windows/Linux/Android/Safari hardware;
   record capability, placement and end-to-end simulations/second.
3. Optimize the measured Phase 2 bottlenecks (step boundary, inference dispatch)
   and add independent-search batching; then evaluate single-tree batching.
4. Decide a bounded Copenhagen depth-5 budget (or workload) and record the
   resulting completion.
5. Run playing-strength tournaments (browser vs native neural MCTS at equal
   budgets, browser vs Jarl, WASM vs WebGPU) with paired openings and uncertainty.
6. Investigate a narrow, reviewed CSP allowance for WASM as part of Phase 4.

## Reproducibility (Phase 2 revision 1)

```sh
# Environment
uv sync --frozen --extra train --extra dev
uv pip install --python .venv/bin/python -r spikes/browser_offline/requirements-onnx.txt
npm --prefix frontend ci && npx --prefix frontend playwright install chromium

# Structural smoke checkpoint (not competitive) and validated export
.venv/bin/python spikes/browser_offline/smoke_checkpoint.py --ruleset brandubh --output /tmp/smoke.pt
.venv/bin/python spikes/browser_offline/onnx_export.py /tmp/smoke.pt /tmp/model-export
.venv/bin/python spikes/browser_offline/prepare_neural.py \
  --model-dir /tmp/model-export --output /tmp/neural-spike

# Level A shared-driver parity (exact), Level B model-backed parity
.venv/bin/python spikes/browser_offline/native_mcts_parity.py --level a \
  --iterations 128 --output /tmp/mcts-native-a.json
node spikes/browser_offline/mcts_parity.mjs /tmp/neural-spike \
  --native /tmp/mcts-native-a.json --level a --output /tmp/mcts-browser-a.json
.venv/bin/python spikes/browser_offline/native_mcts_parity.py --level b \
  --evaluator onnx --model-export /tmp/model-export --rulesets brandubh \
  --iterations 256 --output /tmp/mcts-native-b.json
node spikes/browser_offline/mcts_parity.mjs /tmp/neural-spike \
  --native /tmp/mcts-native-b.json --level b --provider wasm \
  --output /tmp/mcts-browser-b.json

# Benchmarks (fixed work and fixed time; equal-work comparison)
.venv/bin/python spikes/browser_offline/native_mcts_benchmark.py \
  --model-export /tmp/model-export --evaluator onnx --quick --output /tmp/mcts-native-bench.json
node spikes/browser_offline/mcts_benchmark.mjs /tmp/neural-spike \
  --provider wasm --quick --native /tmp/mcts-native-bench.json \
  --output /tmp/mcts-browser-bench.json

# Experimental analysis UI, cancellation/lifecycle and Phase 1 follow-up gates
node spikes/browser_offline/test_mcts_ui.mjs /tmp/neural-spike --output /tmp/mcts-ui.json
node spikes/browser_offline/test_search_lifecycle.mjs
node spikes/browser_offline/test_neural_ui.mjs /tmp/neural-spike --output /tmp/ui.json
node spikes/browser_offline/test_browser_lifecycle.mjs
```

Private competitive checkpoints use the same commands with the model directory
produced by `onnx_export.py`; weights are never committed.

## Reproducibility (revision 3, Jarl and Phase 1)

```sh
# Environment
uv sync --frozen --extra train --extra dev
uv pip install --python .venv/bin/python -r spikes/browser_offline/requirements-onnx.txt

# Native vs browser Jarl (mandatory fixed-work gate, every repetition)
.venv/bin/python spikes/browser_offline/native_jarl_benchmark.py \
  --mode fixed_work --suite quick --warmup 1 --repetitions 2 --output /tmp/jarl-native.json
.venv/bin/python spikes/browser_offline/prepare.py --output /tmp/hnefatafl-analysis
node spikes/browser_offline/verify_jarl.mjs /tmp/hnefatafl-analysis \
  --mode fixed_work --suite quick --warmup 1 --reps 2 \
  --native /tmp/jarl-native.json --output /tmp/jarl-browser.json
# standalone comparison (non-zero on mandatory failure, --require-complete for acceptance)
.venv/bin/python spikes/browser_offline/compare_jarl_benchmarks.py \
  /tmp/jarl-native.json /tmp/jarl-browser.json --output /tmp/jarl-comparison.json

# Custom positions (exact supplied states, not name-selected fixtures)
node spikes/browser_offline/verify_jarl.mjs /tmp/hnefatafl-analysis \
  --positions /path/to/custom-positions.json --mode fixed_work \
  --native /tmp/jarl-native-custom.json --output /tmp/jarl-browser-custom.json

# Owner-supplied trained checkpoint: export + native parity
.venv/bin/python spikes/browser_offline/onnx_export.py /path/to/last.pt /tmp/model-export

# Stage and run browser policy parity, corruption checks and benchmark
.venv/bin/python spikes/browser_offline/prepare_neural.py \
  --model-dir /tmp/model-export --output /tmp/neural-spike
node spikes/browser_offline/neural_parity.mjs /tmp/neural-spike \
  --provider wasm --output /tmp/neural-parity-wasm.json
node spikes/browser_offline/neural_parity.mjs /tmp/neural-spike \
  --provider wasm --corrupt reorder --output /tmp/neural-parity-corrupt.json  # must fail
node spikes/browser_offline/neural_parity.mjs /tmp/neural-spike \
  --provider wasm --corrupt request-model-worker --output /tmp/neural-identity-corrupt.json
node spikes/browser_offline/test_neural_identity.mjs
node spikes/browser_offline/neural_benchmark.mjs /tmp/neural-spike \
  --provider wasm --sustained 200 --output /tmp/neural-wasm.json
node spikes/browser_offline/test_neural_ui.mjs /tmp/neural-spike \
  --output /tmp/neural-ui.json
node spikes/browser_offline/test_neural_tensors.mjs
node spikes/browser_offline/neural_parity.mjs /tmp/neural-spike \
  --provider webgpu --require-webgpu --output /tmp/neural-parity-webgpu.json
node spikes/browser_offline/neural_parity.mjs /tmp/neural-spike \
  --provider webgpu --require-gpu-execution   # fails without a placement API

# Deterministic client lifecycle checks (no browser)
node spikes/browser_offline/test_browser_lifecycle.mjs
```

Physical WebGPU (Windows Chrome/Edge over a WSL-served staged directory) is
documented in `spikes/browser_offline/README.md`.

## Status history

| Date | Change |
| --- | --- |
| 2026-12-15 | PR #135 startup latency fix. Local search proceeds while a replacement worker waits. Recovery loads only missing shell assets. [Chromium timings](../../evaluation/browser-analysis/README.md#advisor-startup-and-switching-during-updates). |
| 2026-12-14 | TT01–TT10 and local advisor coverage on PR #135. Browser-only execution passed for all advisor choices on clean `467f57b`. Memory and external gates keep Phase 6 open. |
| 2026-12-12 | Phase 6 finalization on PR #135 (`f5a610d`, frontend `40e25e6`): documented the readiness state model and invariants; made stale invalidation a terminal no-op and the fallback deletion generation/version guarded; added a monotonic corruption-state revision so repeated corruption supersedes in-flight verification; added preparation ownership tokens and durable/local reconciliation; corrected the historical `6982edd`→`6982ed6` evidence abbreviation; passed the two-build service-worker lifecycle and Phase 5 rollback 42/42; added a non-authoritative multidimensional memory evaluator with 17 regression tests and dual evaluation; reran both sustained windows (legacy growth still fails, proposed C fails/unavailable only); core 228/228, receipt 53/53, ownership 53/53, policy 8/8, authorization 110/110 with genuine BFCache; documented platform and genuine-deployment rollback prerequisites. Phase 6 remains open. |
| 2026-12-07 | Phase 6 RR follow-up on PR #135 (`6982ed6`): removed the admission-lock suppression from corruption invalidation so unrelated preparations cannot keep a corrupt resource authoritatively ready; distinction of missing entries by confirmed readiness; transaction outcomes reported only after commit with retry and a durable readiness-deletion fallback for failed marker writes; conditional readiness publication bound to the marker version observed before verification, with fast-path re-read and bounded stale-publication retries; corrected observer page auto-attach ordering with a first-script worker regression; both sustained windows rerun (growth 448.15/465.13 MB, late means 917.3/879.6 MB, WASM coverage 98.0/99.2%); core 225/225, receipt 53/53, ownership 53/53, policy 8/8 and authorization 110/110 with genuine BFCache. Two-build worker lifecycle and genuine Phase 5 browser rollback remain open. |
| 2026-12-07 | Phase 6 QQ follow-up on PR #135 (`2151441`): removed the service worker's cache mutation so only admission-lock-owned preparation can delete or rewrite runtime bytes (no deadlock while a preparation awaits its own intercepted fetch); added a bounded, generation-bound corruption marker ordered by monotonic readiness version, written before notifications and unaffected by notification throttling, with obsolete-failure rejection, historical-reuse non-evidence, fail-closed failed invalidation and normal-miss classification; bound WASM instrumentation evidence to the installing session and execution context with duplicate/context-replacement handling and target-level auto-attach; and used the full Chromium build with Playwright's default BFCache-disable flag removed for genuine authorization restoration. Core 210/210, receipt 53/53, ownership 53/53, policy 8/8 and authorization 110/110. Both sustained windows pass every non-growth gate with full sampling and complete WASM coverage; peak RSS growth remains 444.43/457.62 MB against 224.34/224.89 MB. Two-build worker and genuine Phase 5 browser rollback reruns remain open. |
| 2026-12-07 | Phase 6 PP follow-up on PR #135 (`dd5b7a6`): made verified-delivery rejection invalidate and repair durable readiness (bounded worker notifications, entry removal, guarded record deletion, obsolete-notification rejection, fail-closed offline and verified online repair before readiness re-acknowledgement); unified missing size/self-digest metadata semantics with verified metadata repair; corrected shared WASM capacity accounting and enforced pre-first-script instrumentation with worker reconciliation, lazy renderer attribution and real Chromium integration tests; decoupled expensive diagnostics from the acceptance sampler and moved capacity observation to non-blocking per-realm reports. Acceptance sampling recovered to 600/600 and 1,800/1,800 intervals with 457/1,457 completions and full capacity coverage, but peak RSS (473.75/479.93 MB against 225.35/226.99 MB) and heap growth (3.86/4.07 MB against 1.88/1.90 MB) still fail; late means remain flat. Core 185/185, receipt 53/53, ownership 53/53 and policy 8/8 pass; extended authorization is 109/110 with the back-forward-cache assertion blocked by Chromium policy. Browser worker-lifecycle and genuine Phase 5 deployment rollback reruns remain open. |
| 2026-12-07 | Phase 6 OO follow-up on PR #135 (`fb31efc`): measured the live WebAssembly capacity of every analysis realm through pre-execution instrumentation over a disposable DevTools endpoint; charged steady-state readiness from the durable readiness record plus exact size and self-digest metadata while the delivery worker still verifies every delivered byte against the pinned digest; rejected a cache entry whose recorded digest contradicts the manifest; removed the duplicate cache-write copy and the chunk-accumulation copy from runtime downloads. Page-side runtime body reads fell from 70 MB to 0 after warmup and the 46.8 MB per-preparation buffer copies disappeared. Both full windows complete all eight transitions and all productive-work, coverage, disposal and optional-server gates, with RSS growth of 446.65/458.45 MB against 224.21/224.63 MB limits and heap growth of 3.44/4.69 MB against 1.89/1.72 MB limits; the 30-minute late mean is now below its early mean. Core matrix 160/160 and policy 8/8 on the same revision. Complete live WASM capacity is now measured rather than unavailable. Supported rollback is validated at the deployment/schema level with genuine historical releases; the browser-profile rollback on a genuine Phase 5 deployment remains open. |
| 2026-11-30 | Phase 6 U01–U10 resilience correction on PR #135: idempotent invalidation/denial ownership, manifest-pinned executable delivery, route/account-scoped recovery, serialized retirement ownership, readiness/budget confirmation, build-bound worker lifecycle, absolute deadlines and deferred i18n. Soft 9; production Jarl all rulesets and neural probes pass; update/rollback, live expiry, quota/eviction and the U01 seeded production probe remain open. |
| 2026-11-30 | Phase 6 T01–T11 correction on PR #135 (`a46ab84`): merged `main@5925f0b` preserving PR #132 corrections; corrected the `/api/api/` grant endpoint; replaced HMAC with pinned ECDSA P-256/SHA-256 grants and shared cross-language fixtures; added authenticated public-key delivery and rotation; transactional authorization epochs/cross-tab invalidation; monotonic expiry and online-lifecycle reset; bounded transactional context/grant admission; persisted-context cursor reuse; per-record retirement persistence with durable ownership; MIME/integrity/CSP-preserving runtime delivery; explicit service-worker lifecycle; and a deferred restarted-browser recovery entry. All software checks and bundles pass; production-browser cold offline Jarl (Brandubh/Tablut/Copenhagen) and neural MCTS pass after a complete browser-process restart at a different cursor with zero API responses or added server computation. An earlier attempt under unrelated host contention failed and is preserved. Storage-pressure, concurrent-tab, service-worker update/rollback, live-revocation and sustained-memory gates remain open. |
| 2026-11-29 | Phase 6 foundation on `feat/browser-analysis-phase6` (base `c04cf0b`): persistent verified Cache Storage runtime assets and manifest, narrow analysis service worker, bounded persistent canonical contexts/model catalogue, server-issued HMAC offline grants, offline session reconstruction from verified model bytes, P06 retirement persistence across restart, and the S01 post-admission timeout classification. Software tests pass; real cold-offline/browser-restart probes and a restarted-browser recovery surface remain open. |
| 2026-11-19 | Roadmap created; Phase 1A/1B implemented and partially validated (revision 1). |
| 2026-11-19 | Revision 2: corrected fixed-work gate, custom positions, bounded per-case watchdogs, browser WASM parity, provider reporting, lifecycle, artifact integrity and distinct-position batching. |
| 2026-11-19 | Revision 3: integrated `main` `07d7438`; validate every repetition and derive coverage independently; separate execution/parity/acceptance; validate the actual returned browser policy and all corruption kinds; coherent artifact lifecycle; graph/runtime tensor validation; awaited resource release; closed load/cancellation races; refined provider evidence and harness failure handling. |
| 2026-11-20 | Revision 4: integrated `main` `17d3819` (frontend feature splitting and bundle budgets); deterministic parity independent of work counters; acceptance cannot pass with mandatory failures; record depth/budget validated against the effective configuration; complete inference-response contract and independent batch order/association; output tensors released on every failure path; artifact trust chain covers sidecar and parity digests; actual-browser clean-state UI flows; provider evidence no longer claims GPU execution from session lists. |
| 2026-11-20 | Revision 5: integrated `main` `1b4c4ae`; request-side model identity (digest/ruleset/size) validated against the active session for single and batched inference; operation ownership propagated through asset loading; hardware-independent provider tests; compact reference vectors keep Copenhagen within the 16 MiB budget; WASM inference infrastructure marked ready for Phase 2. |
| 2026-11-20 | Phase 2 revision 1: existing Python neural MCTS now runs in the browser through a shared PyTorch-free encoder and a cooperative search worker; Level A exact parity (21/21), Level B smoke-model parity for all three rulesets (7/7 each), native/browser benchmarks with a measured timing breakdown, cancellation/lifecycle and experimental analysis UI. Phase 1 follow-ups (retryable assets, page lifecycle, independent corruption boundaries, mandatory model identity) completed. Competitive models, physical devices and playing strength remain open. |
| 2026-11-25 | Phase 4 J1: cache verification tracked in an outstanding-record set independent of same-key deduplication, safely reused across cancellation generations, included in shared bounded concurrency/aggregate-byte admission and `whenIdle()`/`drain()`/managed retirement; conflicts rejected and accounting released exactly once. |
| 2026-11-25 | Phase 4 I1–I2: tracked/deduplicated cache verification included in download occupancy, `whenIdle()`/`drain()`/managed disposal, with runtime model-byte acquisition delegated to the same bounded path (one lookup on miss, no lookup for healthy sessions); shared retirement registry composing cancellation/invalidation/disposal cleanup barriers, forced termination of captured older clients on timeout and safe barrier replacement. |
| 2026-11-25 | Phase 4 H1–H4: idempotent initialization during active searches with sequenced availability; captured-resource cancellation quarantine and recovery; managed-instance admission retained until workers/downloads/hashing/admission settle with bounded disposal outcome; one caller deadline across cache/queue/transfer/hash/admission with explicit response-stream cancellation; caller-signal listener cleanup. Owner-approval recorded for deferring offline runtime execution to a separate phase; embedded-notice licensing blocker documented. |
| 2026-11-25 | Phase 4 G1–G6 corrections: complete cancellation/session recovery and atomic account invalidation; global download occupancy across retiring generations with ownership-token cache cleanup and per-tab singleton admission; strict provider/effective-settings and completion-budget validation; device/ctime file-identity hardening with verified-descriptor streaming; healthy-session reuse without model-byte retrieval; fixed-zero temperature and strict nested Jarl search settings; E1 cleanup diagnostics; offline runtime execution deferred pending owner approval and embedded notice review documented as unresolved. |
| 2026-11-25 | Phase 4 review corrections F1–F8: operation ownership, immutable runtime identity and snapshot delivery, real provider evidence, generation-safe download reservations, verified model bytes for inference, atomic publication/version binding, complete compatibility validation, explicit algorithm/effective-settings contract; E1 follow-up exit code 6 and deterministic transition-history producer handshake; actual production-browser Jarl/neural and runtime-identity-change evidence. Offline runtime execution remains an explicit proposed deferral. |
| 2026-11-27 | Phase 5 fifth-review O1–O6 correction on PR #129: read-only receipt result retrieval after terminal retirement, duplicate observers without scheduling/writes, orphan-free context-build admission, sequence-watermark reconciliation with bounded coalescing, authorization-time model lease expiry, separate receipt/status rate protection and real production-browser fallback validation. External gates remain open. |
| 2026-11-27 | Phase 5 fourth-review N1–N7 correction on PR #129 (`731001c`): authoritative receipt lifecycle tied to service task futures, cache-hit/admission/terminal semantics, separate active/terminal receipt capacity with reconciled-before recovery, exactly-once bounded context-build capacity, account/policy generation ownership across async boundaries, per-cursor cached-position identity validation, publication-specific model authorization evidence, cross-language identity fixtures and passed production-browser direct/integration/offline/non-integer-limit probes. External gates remain open. |
| 2026-11-27 | Phase 5 third-review M1–M8 correction on PR #129: correctly owned bounded context-build records with separate preparation/rate capacity; receipt-bound admission/retirement tracking; explicit policy lifecycle invalidation; canonical configuration and recomputed position/result identity; genuine runtime-retirement barriers and busy-state handling; policy-complete operation identity and terminal stale states; canonical provider-cache identity; corrected UI status semantics. Focused backend/frontend/bundle checks pass; physical/GPU/competitive/sustained-memory/licensing gates remain open. |
| 2026-11-25 | Phase 4 production integration: pinned same-origin runtime distribution and verification, explicit administrator model publication with immutable/audited artifacts, authenticated delivery API, narrow enabled-only WASM CSP, bounded IndexedDB storage/download/runtime lifecycle managers, disabled-by-default feature flag, deployment/rollback documentation, canonical export validation shared with the spike, E1 lifecycle-sweep correction and actual production-browser evidence. Browser analysis remains disabled; competitive/physical/sustained-memory gates remain open. |
| 2026-11-24 | Phase 3C-B executable-workflow correction: compatible extended benchmark commands, reproducible 50-pair opening corpora, workload failure/accounting binding, nonterminal sustained selection, validated native neural artifacts, telemetry-only progress/ready handshake, lifecycle mode coverage and driver regressions. Historical memory outcomes preserved; 30-minute JS-heap step remains an unresolved investigation. |
| 2026-11-24 | Phase 3C-B: shared provider-evidence validation, native neural tournament adapter, sustained workload driver, 32×2 structural parity/benchmark measurements, real 10/30-minute memory profiles, optimization comparisons, device/GPU blockers and Copenhagen depth-5 recommendation. External gates remain blocked. |
| 2026-11-24 | Phase 3C-A ownership/evidence correction: token-verified process ownership resistant to group-id reuse, actual browser search provider/normalized-settings evidence, and eviction-independent lifecycle-event aggregates with reset handling. External gates remain blocked. |
| 2026-11-24 | Phase 3C-A final correction: captured process-group cleanup independent of the parent, absolute-ply execution evidence, mode-aware fixed-work/fixed-time agent execution and placement binding, observation-window boundary memory gaps, and acceptance-window telemetry identity/progress/event binding. External gates remain blocked. |
| 2026-11-24 | Phase 3C-A fourth review correction: live timestamp-aligned memory telemetry with separate warmup/acceptance windows and per-metric coverage/gap policy; process-tree shutdown before stream cleanup; training-provenance/architecture/competitive-workload policy; versioned agent handshake and per-move evidence; physical/emulated device provenance and runtime-registered GPU evidence. External gates remain blocked. |
| 2026-11-24 | Phase 3C-A third review correction: competitive CLI/provenance orchestration, runtime-independent parity gates, persistent process-agent lifecycle, canonical tournament replay/budget validation, sustained-memory coverage and progress gates, per-combination device acceptance, malformed-input hardening, and documented native/browser collection-to-validation workflows. External gates remain blocked. |
| 2026-11-23 | Phase 3C-A after merged PR #115: strict detach acknowledgment validation; competitive checkpoint validator; role-balanced paired tournament harness/validator; sustained-memory validator; physical device/WebGPU evidence schema/runbook; Copenhagen depth-5 native reassessment. External competitive/hardware/sustained-memory gates remain blocked; Phase 3C in progress. |
| 2026-11-22 | Phase 3B PR #115 attachment cleanup hardening: direct ownership states pending/attached/detaching/released; failed attachment holds ownership until bounded detach; unacknowledged detach invalidates the worker; one detach implementation; provider switches/loads reject during uncertain cleanup and recover after safe release. |
| 2026-11-22 | Phase 3B experimental PR #115, based on merged `main` `64ec43e`: authoritative nested best-move validation and coverage-identifier hardening; opt-in direct worker `MessageChannel`; bounded legal-only inference cache; bounded independent-search batching; actual-browser validation and smoke benchmarks. Single-tree batching/subtree reuse deferred; relay/cache/batching remain opt-in where benefit is conditional. Phase 3B in progress; 3C and external gates outstanding. |
| 2026-11-21 | Phase 3A acceptance hardening: browser collector `raw_ok`/`harness_failures` now gate acceptance separately from per-case failures; malformed nested reports validate safely; fixed-time simulation accounting and root-visit/deadline metadata are enforced per runtime; 57 synthetic regression tests and fresh acceptance evidence. Phase 3A remains implementation/software validated; 3B/3C outstanding. |
| 2026-11-21 | Phase 3A review corrections: delay capability moved to a dedicated non-staged test worker entry point; normal worker rejects direct test actions and ordinary inference stays operational; end-to-end full/compact search parity gate for Brandubh/Tablut/Copenhagen, repetition/terminal/immediate-win, 32×2 and fixed-time behavior; unused serialized-position allocation removed from pending context (impact below noise). Phase 3A implementation-validated; 3B/3C remain outstanding. |
| 2026-11-21 | Phase 3A on merged `main` `c23845f`: independent workload identity recomputation; non-negative diagnostic counters; isolated test-only delay hook; extended/repeatable benchmarks and new boundary/serialization/extraction metrics; legal-only MCTS inference transport with base64 plane decoding and no duplicate browser position. Controlled smoke-model gains +22–87 %; Phase 3B/3C remain outstanding. Fresh Phase 3 r1 evidence. |
| 2026-11-21 | Phase 2 revision 4, integrated `main` `8a11ee6`: fresh-page analysis-position initialization with retry and selection preservation; independent native/browser fixed-work completion classes; owner-bound pending requests and inherited cleanup barrier for cascading supersession; explicit model identity required; bounded pending-inference test seam with healthy/unhealthy browser coverage; exception-safe parity CLI with structured failure schema; file-backed vs embedded custom workload sources with mandatory digest and property-order-independent comparison. Fresh r4/r9 evidence; r1–r3 preserved. |
| 2026-11-21 | Phase 2 revision 3 (final PR #108 corrections), integrated `main` `3074790`: exact terminal values and non-terminal best-move/root-visit semantics; recomputed full-position identity; versioned built-in/custom workload sources with exact state/history and file-digest validation; interpreted abandoned-inference outcomes with session invalidation; UI replacement admission awaits bounded cancellation cleanup (immediate restart, healthy reuse, unhealthy-drain replacement). Fresh r3/r8 evidence; r1/r2 preserved. |
| 2026-11-20 | Phase 2 revision 2 (PR #108 review corrections): ownership reserved before initialization with validated response association; cancellation drains/terminates inference and releases the generator without killing newer work; UI cancellation covers model download/init; bfcache restoration installs usable clients; parity/benchmark comparators independently validate coverage, budgets, semantics and raw repetitions; checkpoint weight fingerprint binds native evaluators to the export; independent production-MCTS reference tests; strict legal-probability contract; exception-safe context cleanup; lazy neural assets; mandatory staged-source digests; shared encoder measured 8.9–15.5× faster. Fresh r2/r7 evidence; r1 preserved. |
