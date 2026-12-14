# Development and verification

[Documentation index](../../README.md) · [Architecture](./architecture.md) · [Working conventions](../../AGENTS.md)

## Environment and startup

Use the existing checkout; cloud tasks are already isolated. Do not create a Git
worktree unless explicitly requested. Python 3.12 is recommended (3.11+ supported),
Node.js 22.12+ (or Node.js 24+) is required (CI runs the frontend unit/build job
on Node 22.12 and the browser suite on Node 24, and fails on moderate npm
advisories), and CI pins uv 0.12.23. From the root:

```sh
make install
make foundation
.venv/bin/python -m hnefatafl.accounts init-admin
bash scripts/dev.sh
```

`make install` uses `uv sync --frozen --extra train --extra dev` and `npm --prefix frontend ci`.
For OpenVINO parity tests, explicitly add `--extra openvino` to that sync command.
CI installs all extras to exercise the portable OpenVINO CPU plugin.
The lock selects CPU PyTorch. The Makefile places uv/npm caches under `.cache`
and defaults OMP/MKL math threads to two. `foundation` checks real PyTorch autograd
and FastAPI/Optuna imports. Development starts a reloadable loopback API on 8000
and Vite on its default port 5173 (Vite binds all interfaces). Vite proxies `/api`
to 8000; `VITE_API_TARGET` can override that destination. Keep dev access trusted.

For a production-shaped local check, run `make build` then
`HNEFATAFL_DATA_DIR=/absolute/disposable/path bash scripts/start.sh`. The script
requires the built frontend and starts one API worker. It honors `HNEFATAFL_HOST`
and `HNEFATAFL_PORT`; `dev.sh` uses its fixed API host/port. `.env` is not loaded
automatically. See [Deployment](../installation/installation.md) for persistent/service configuration.

## Browser-analysis runtime integration

The browser runtime is a separate, verified download. Building the frontend
and starting the API do not install it. For a local checkout, start in the
repository root and use the same data directory for staging and serving.

```sh
export HNEFATAFL_DATA_DIR="${HNEFATAFL_DATA_DIR:-$PWD/data}"
npm --prefix frontend run build
make browser-runtime
make browser-runtime-status
HNEFATAFL_ANALYSIS_MODE=browser_only \
HNEFATAFL_ANALYSIS_WEBGPU=1 \
HNEFATAFL_ANALYSIS_OFFLINE_SECONDS=3600 \
bash scripts/start.sh
```

Open the built app at `http://127.0.0.1:8000`. Stage once per data directory
and rebuild the runtime when the pinned engine or runtime changes. The WebGPU
switch is optional. All classical advisors use WebAssembly. In `browser_only` mode the
server never takes over a failed search.

If Chrome reports “Local analysis is not available in this browser”, check
`/api/browser-analysis/availability` while signed in. When `runtime_available`
is false and `reason` is `runtime-missing`, run `make browser-runtime` with
the server’s data directory and retry the evaluation. If the runtime is
available, check support for WebAssembly and Web Workers. Offline preparation
also needs a secure context such as loopback or HTTPS.

Neural advisors require a separate validated ONNX export of the exact registered
model for the selected ruleset. Verify redistribution rights before publication.
With the optional ONNX dependencies below, an administrator can use the registered
checkpoint and a fresh export directory. Set `CHECKPOINT`, `EXPORT_DIR`, `ADMIN` and
`MODEL_ID` for that installation. Keep checkpoints outside the served directories.

```sh
.venv/bin/python spikes/browser_offline/onnx_export.py "$CHECKPOINT" "$EXPORT_DIR"
.venv/bin/python -m hnefatafl.browser_models --data-dir "$HNEFATAFL_DATA_DIR" \
  publish "$EXPORT_DIR" --account "$ADMIN" --model-id "$MODEL_ID"
.venv/bin/python -m hnefatafl.browser_models --data-dir "$HNEFATAFL_DATA_DIR" list
```

The production Chromium probe `scripts/verify_browser_analysis_offline.mjs --advisors`
uses a disposable Brandubh fixture with one published model. It switches all
advisor presets and custom algorithms, then restarts offline with Seer.

Focused backend checks (bounded, no sustained measurements):

```sh
.venv/bin/python -m pytest tests/test_browser_runtime_distribution.py   tests/test_browser_model_publication.py tests/test_browser_analysis_api.py   tests/test_browser_analysis_lifecycle_sweep.py tests/test_security.py -q
npm --prefix frontend run test -- src/browserAnalysis
npm --prefix frontend run build
```

The canonical export validator is exercised by
`tests/test_browser_neural_export.py` when the optional ONNX dependencies are
installed (`uv pip install --python .venv/bin/python -r
spikes/browser_offline/requirements-onnx.txt`). Actual-browser verification needs
a production build, Chromium and a staged runtime:

```sh
HNEFATAFL_DATA_DIR=/absolute/disposable make browser-runtime
HNEFATAFL_BROWSER_ANALYSIS_BROWSER=1 HNEFATAFL_BROWSER_ANALYSIS_DATA=/absolute/disposable   .venv/bin/python -m pytest tests/test_browser_analysis_browser.py -q
```

`scripts/verify_browser_analysis.mjs --neural` additionally exercises published
model download, verified-byte inference (one cold artifact transfer), provider
evidence and effective settings; it requires an explicit publication. The
genuine server-receipt lifecycle probe needs a disposable fixture and the
barrier launcher that holds an admitted advisor evaluation until the probe
releases it:

```sh
.venv/bin/python scripts/prepare_browser_analysis_fixture.py \
  --data-dir /absolute/disposable --asset-cache /absolute/pinned-assets
# The launcher creates and validates its control directory, writes a live
# launcher handshake and rejects any pre-existing directory that is not owned by
# this probe.
.venv/bin/python scripts/browser_analysis_receipt_probe_server.py \
  --data-dir /absolute/disposable --port 8823 --control-dir /absolute/control \
  --probe verify_browser_analysis_receipt \
  --release-file /absolute/control/release --log /absolute/control/barrier.jsonl
BROWSER_ANALYSIS_PASSWORD='<fixture password>' \
  node scripts/verify_browser_analysis_receipt.mjs \
  --base-url http://127.0.0.1:8823 --dist frontend/dist \
  --control-dir /absolute/control \
  --data-dir /absolute/disposable --output /absolute/receipt-report.json
```

The runtime ownership and eviction probe stages three verified runtime
identities itself (one unmodified and two fixture-annotated compatible builds)
and serves the same disposable fixture with the validated launcher; it needs no
execution barrier:

```sh
.venv/bin/python scripts/browser_analysis_probe_server.py \
  --data-dir /absolute/disposable --port 8824 --control-dir /absolute/control-runtime \
  --probe verify_browser_analysis_runtime_ownership
BROWSER_ANALYSIS_PASSWORD='<fixture password>' \
  node scripts/verify_browser_analysis_runtime_ownership.mjs \
  --base-url http://127.0.0.1:8824 --dist frontend/dist \
  --data-dir /absolute/disposable --asset-cache /absolute/pinned-assets \
  --control-dir /absolute/control-runtime \
  --output /absolute/runtime-ownership-report.json
```

The authorization-lifecycle probe drives the production login form, a forced
IndexedDB invalidation failure, offline denial before fresh authorization and
restored recovery afterwards:

```sh
.venv/bin/python scripts/browser_analysis_probe_server.py \
  --data-dir /absolute/disposable --port 8830 --control-dir /absolute/control-auth \
  --probe verify_browser_analysis_authorization_lifecycle
BROWSER_ANALYSIS_PASSWORD='<fixture password>' \
  node scripts/verify_browser_analysis_authorization_lifecycle.mjs \
  --base-url http://127.0.0.1:8830 --dist frontend/dist \
  --data-dir /absolute/disposable --control-dir /absolute/control-auth \
  --output /absolute/authorization-lifecycle-report.json
```

The probes validate the loopback target, the marked disposable fixture and the
launcher handshake before authentication, require release/barrier files to be
direct non-symlink children of the probe control directory, and create a uniquely
named locked profile unless an explicit path is given. They refuse to delete any
directory that does not carry their own ownership marker. Passwords come from
`BROWSER_ANALYSIS_PASSWORD`, not from recorded command lines.

The [Phase 6 acceptance matrix](roadmap/browser-analysis.md#phase-6-acceptance-matrix)
links the production service-worker and authorization runs. Build each recorded revision
from the clean checkout with `npm --prefix frontend ci` and `npm --prefix frontend run build`.
Stage its source using `git archive` and copy in that build's `frontend/dist`. The two
Phase 6 snapshots share the disposable analysis fixture. The Phase 5 rollback
snapshot uses its own schema-compatible fixture, with the same fixture login.

```sh
flock /run/lock/hnefatafl-tests.lock node scripts/verify_browser_analysis_service_worker.mjs \
  --build-a /absolute/build-a --build-b /absolute/build-b --phase5 /absolute/phase5 \
  --data-dir /absolute/phase6-fixture --phase5-data-dir /absolute/phase5-fixture \
  --output /absolute/service-worker-evidence.json
```

Build the Phase 5 fixture with the release's own package so the rollback target
has a compatible populated database and a staged Phase 5 runtime. Run this from
the checkout with `PYTHONPATH` pointing at the Phase 5 release tree:

```sh
PYTHONPATH=/absolute/phase5 .venv/bin/python \
  scripts/prepare_browser_analysis_phase5_fixture.py \
  --data-dir /absolute/phase5-fixture --asset-cache /absolute/pinned-assets
```

The lifecycle probe starts each staged release through the validated launcher at
the same loopback origin. It checks worker control, exact Cache Storage bytes and
IndexedDB readiness. It preserves one owned browser profile across release
changes and complete browser-process restarts. Faults use the launcher's
probe-owned asset control file. For the residual authorization and deferred-account
checks, start the authorization launcher with `--capture-account-mail` and pass
`--residual-only --account-mail /absolute/control-auth/account-mail.jsonl` to the
authorization probe. The loopback fixture captures single-use account mail
in the control directory. The report records route outcomes and signature digests.

Run the extended authorization probe with `--group all`, or use a fresh marked
fixture and owned control directory for each of `legacy`, `failed-classical`,
`failed-neural`, `controlled-lifecycle`, `residual` and `invalidation-context`.
Run those groups serially under `/run/lock/hnefatafl-tests.lock`. The combined
run and the residual group use the captured account-mail file for the deferred
forms and account replacement scenarios. The combined run reuses a session
only after a genuine `/api/auth/me` response. Logout and
the tested login paths still use the real account UI. The context comparison
lets another real authenticated document commit while only the initiating
document rolls back. The two full failure groups roll back writes from both.

Run the Phase 6 storage-policy, sustained-memory and recovery UI probes against
one clean staged release. Use a fresh copy of the marked fixture for each run.
The fixture setup above supplies the pinned assets and a published structural
Brandubh model. Export `BROWSER_ANALYSIS_PASSWORD` for the disposable account
and set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` when using system Chromium.

```sh
export OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 OPENBLAS_NUM_THREADS=2 NUMEXPR_NUM_THREADS=2
for group in policy-storage memory-10m memory-30m ui; do
  cp -a /absolute/disposable /absolute/evidence/fixture-"$group"
  flock /run/lock/hnefatafl-tests.lock node scripts/verify_browser_analysis_storage.mjs \
    --build /absolute/staged-release --groups "$group" \
    --data-dir /absolute/evidence/fixture-"$group" --asset-cache /absolute/pinned-assets \
    --output /absolute/evidence/"$group".json --ui-output /absolute/evidence/screenshots
done
```

The runner starts and verifies the loopback listener itself. Each memory
profile records a 60-second warmup followed by its full measurement window.
Exit status `1` reports a failed check, including a failed measurable memory
gate. Status `2` reports incomplete acceptance when a required metric stays
unavailable; live WASM capacity is normally measurable, so this now means the
disposable DevTools endpoint or a realm tracker could not be observed. The raw
report is saved in both cases.

For `memory-*` groups the probe launches the disposable profile with an
ephemeral Chromium DevTools endpoint, auto-attaches to pages, workers and
service workers, and installs a passive `WebAssembly.Memory`/`Instance` tracker
before new dedicated workers run their first script. Realms push their live
capacity report on a short heartbeat and immediately after `memory.grow`; the
acceptance sampler only reads the latest report, records its age and never blocks
behind a long synchronous search. Independent memories are counted per instance.
Shared memory is exact only when its identity is unambiguous for a known
renderer; otherwise the exact total is withheld as ambiguous. A realm
instrumented late, a live analysis worker that was not attached, an auto-attach
failure or an empty observation without a genuine disposal is reported as
incomplete, never as zero. The tracker is probe-only and never part of the
application bundle. Each memory profile declares
`budgets.max_wasm_heap_capacity_bytes` (128 MiB, more than twice the measured
maximum) and the shared validator applies coverage and peak checks.

Each sustained memory report now carries two evaluations over the same samples:
the authoritative legacy acceptance (`acceptance`) and a non-authoritative
multidimensional proposal (`proposedAcceptance`, profile `phase6-memory-2` v1).
The legacy result still decides the check and the exit status. To inspect or
re-evaluate a saved report directly:

```sh
gzip -dc /absolute/evidence/memory-30m.json.gz | \
  .venv/bin/python spikes/browser_offline/memory_validation.py - --proposed
```

The proposed profile is not authoritative until the project owner approves it;
do not change the legacy thresholds or report the memory gate as passed on the
proposal alone. Threshold rationale and the final comparison are in the
[Phase 6 evaluation record](../evaluation/browser-analysis/README.md#s3--multidimensional-memory-acceptance-non-authoritative).

Per-sample renderer PSS, DOM counters and worker heap reads are diagnostic-only.
For controlled overhead comparisons run the diagnostic profile with
`--observation full`, `--observation minimal` (capacity only) or
`--observation off`. The comparison is diagnostic; acceptance always uses the
full capacity observation.

Physical-device, Firefox/WebKit, OS-suspension and genuine native deployment
rollback validation are documented with their exact prerequisites and executable
procedure in the
[platform runbook](../evaluation/browser-analysis/platform-validation-phase6.md).

The readiness boundary is fail-closed and version-bound: the delivery worker
records a durable corruption marker for the readiness version it observed before
notifying any document, and never mutates Cache Storage itself. Invalidation is
independent of preparation scheduling; the production probe holds a real
`hnefatafl-analysis-runtime-admission-v1` Web Lock in one document while another
document triggers a rejected delivery and asserts that the marker is still
written. Publication is conditional on the marker version observed before the
verification read any bytes, and the historical shortcut re-reads readiness after
its size inspection. A readiness
record is current only above any marker for the same storage generation, so a
missed notification or closed document cannot leave a corrupt resource
authoritatively ready. Repairs run through the admission-owned preparation path
and advance the readiness version; offline starts with an unresolved corruption
report a missing-resource failure instead of claiming readiness. `--observation`
modes are diagnostic only.

For the extended authorization probe, run the full Chromium build so the
back-forward-cache check exercises genuine restoration:

```sh
PLAYWRIGHT_CHROMIUM_CHANNEL=chromium node scripts/verify_browser_analysis_authorization_lifecycle.mjs ...
```

The probe already removes Playwright's default `--disable-back-forward-cache`
argument. The headless *shell* cannot restore the back-forward cache; its run
reports the browser's denial reasons and the check fails rather than being
weakened.

A new runtime instance reuses the durable readiness record (written only after
full size/digest/MIME verification for the current runtime identity, build and
storage generation) together with the exact size and recorded self-digest
metadata instead of re-hashing unchanged cached bytes. The delivery worker still
verifies every delivered byte against the durable pins, and a recorded digest
that contradicts the manifest forces the full verification path. Probes that
simulate cache corruption therefore still fail closed.

`--groups memory-diagnostic` runs a separate short production workload with
renderer mapping attribution (`smaps` groups), Linux PSS, per-worker heap and
WASM capacity, allocation sampling and runtime I/O counts. Use the full
`memory-10m` and `memory-30m` profiles for acceptance. The allocation sampler,
I/O counters and mapping attribution do not run in those measured windows; the
per-second PSS, DOM and capacity reads are the only additional probe work.

The WASM-capacity tracker has a Node regression test that evaluates the exact
realm source in an isolated VM context, and a Chromium integration suite that
launches disposable profiles with an ephemeral DevTools endpoint:

```sh
node scripts/test_browser_analysis_wasm_capacity.mjs
npm --prefix frontend run test:observation   # observation-tests/, needs the Playwright Chromium build
```

The frontend suite executes the unit script; CI's browser job runs both after
`npx playwright install`.

The seeded receipt restart regression remains available through
`scripts/verify_browser_analysis_offline.mjs --retirement-pending`. The final
production [core report](../evaluation/browser-analysis/README.md#consolidated-production-checks)
records the launcher and flags for all seven scenarios. For the cold neural
scenario, the passing run used bundled Chromium with `--neural` and a fresh
`--profile` directory created by `mktemp -d` under `/tmp`. The pinned Chromium
desktop build needs enough free space for its native blob paging reserve even
when the browser’s per-origin quota is available. The [controlled comparison](../evaluation/browser-analysis/evidence/browser-analysis-phase6-nn-cache-native-9afe6f9-2026-12-05.json.gz)
records the two storage outcomes and the reserve test. The actual-browser
suite also stages a second verified runtime and asserts immutable
identity handling during activation. Source-checkout runtime staging requires
`--development`. Never publish
private checkpoints from a development tree. The E1 lifecycle sweep is covered by
stub-command tests (`tests/test_browser_analysis_lifecycle_sweep.py`) and does not
require a browser or a sustained run.

## CLI reference

Use `.venv/bin/python -m hnefatafl.cli --help` (or the installed `hnefatafl` entry
point). All commands print JSON; train/tune stream JSON progress before the final
result. Do not parse their entire stdout as a single JSON document. Failures return
nonzero status and a JSON error on stderr. Paths are relative to the current
working directory unless absolute; the server data variable does not override CLI
configuration paths.

| Command | Interface and guide |
| --- | --- |
| `devices` | Report actual PyTorch and optional OpenVINO availability; [hardware](../training/performance.md#choose-hardware) |
| `train --config FILE [--resume FILE]` | JSON training config; safe full checkpoint resume; [training](../training/getting-started.md) |
| `tune --config FILE` | Local Optuna study/trials; [optimization](../training/tuning.md#tuning-workflow) |
| `tournament --config FILE` | JSON round-robin or fixed-role comparison, final report to stdout; [tournaments](../evaluation/ai-tournaments.md) |
| `benchmark-heuristics [--config FILE] [--output FILE]` | CPU heuristic strength, latency and complete-evaluation comparisons; [evidence](../evaluation/shield-maiden.md) |
| `benchmark-alpha-beta [--config FILE] [--output FILE] [--summary-output FILE]` | Fixed-depth correctness, independent minimax oracle, fixed-time depth and alpha-beta optimization ablations; `--summary-output` writes the compact evidence with the run's source hashes; [evidence](../training/../evaluation/benchmarks/search-alpha-beta.md#alpha-beta-profiling-and-comparison-2026-10-26) |
| `benchmark-training --config FILE [--output FILE]` | Complete CPU/OpenVINO training iterations with repeated seeded runs; [OpenVINO](../evaluation/benchmarks/inference/openvino.md#complete-iteration-benchmark) |
| `benchmark [--config FILE] [--output FILE]` | Fixed-model self-play, optional checkpoint/device/mode selection, no optimizer/model registration; [benchmark protocol](../training/../evaluation/methodology.md) |
| `models [--registry DIR]` | List; optional `--import FILE --name NAME` or `--export ID --output FILE`; [models](../training/models.md#checkpoint-types) |
| `worker --server URL [--work-dir DIR] [--concurrency N] [--once] [--max-jobs N]` | Token from `HNEFATAFL_WORKER_TOKEN`, concurrency 1–16; [workers](../training/remote-workers.md) |

Runnable budgets live in [configs](../../configs): smoke training, beginner training,
smoke tuning and tournaments. Inspect a config before running: a full tournament
or recommended plan can be much more expensive than a syntax/interface check.

`scripts/alpha_beta_strength.py` is a standalone equal-time strength series for
two alpha-beta configurations (wins/draws/losses, 95% interval and mean completed
depth); see the [control-refinement evidence](../evaluation/benchmarks/search-alpha-beta.md#equal-time-strength-comparison-legacy-vs-full-symmetry).
