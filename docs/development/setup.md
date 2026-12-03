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

Phase 4 browser-analysis work is opt-in and disabled by default. Focused backend
checks (bounded, no sustained measurements):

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
HNEFATAFL_BROWSER_ANALYSIS_ENABLED=1 HNEFATAFL_DATA_DIR=/absolute/disposable   .venv/bin/python -m hnefatafl.browser_runtime --data-dir "$HNEFATAFL_DATA_DIR"   build --fetch --activate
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

The lifecycle probe starts each staged release through the validated launcher at
the same loopback origin. It checks worker control, exact Cache Storage bytes and
IndexedDB readiness. It preserves one owned browser profile across release
changes and complete browser-process restarts. Faults use the launcher's
probe-owned asset control file. For the residual authorization and deferred-account
checks, start the authorization launcher with `--capture-account-mail` and pass
`--residual-only --account-mail /absolute/control-auth/account-mail.jsonl` to the
authorization probe. The loopback fixture captures single-use account mail
in the control directory. The report records route outcomes and signature digests.

The seeded receipt restart regression remains available through
`scripts/verify_browser_analysis_offline.mjs --retirement-pending`. The
actual-browser suite also stages a second verified runtime and asserts immutable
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
