# AI Testing tournament throughput

[Benchmark methodology](../methodology.md) · [AI comparison tournaments](../ai-tournaments.md) ·
[Raw CPU runs](evidence/ai-tournament-throughput-cpu.json.gz)

## Workload and environment

The sequential baseline was measured before the execution change on
`c04cf0bed3c35a0d7f08a32f7ec0350e245f4085`. The same-revision comparisons ran on
`e98437c0631127252f45eb88360ecc5570dbaa9a`. The host was an AMD EPYC 9V74 with three
visible logical CPUs, a two-CPU cgroup quota and an 8 GiB memory limit. It ran Linux
6.18.57, Python 3.12.14, PyTorch 2.14.1+cpu and OpenVINO 2026.4.1. OpenVINO exposed
only its CPU device. CUDA and MPS were unavailable.

Every row is the median of three seeded runs after a separate warm-up. The
tournament seed was 31 and openings were paired and randomized. Games used a
48-decision cap. Classical MCTS used 12 or 24 simulations and four rollout plies.
Neural MCTS used 12 or 24 simulations. Jarl used depth two unless the row specifies
depth three. All searches had a 15-second ceiling. No MCTS decision reached that
ceiling and Jarl reached the specified depths. Inference used FP32 with the cache
disabled and a two-thread CPU budget. The shared-model fixture was a
`tafl-policy-value-v1` network with 16 channels and one residual block, initialized
with PyTorch seed 3. The different-model workload added seed 7. The raw runs contain
checkpoint hashes, weight fingerprints, configuration, replay hashes, completed
work and cumulative-process memory measurements.

## Sequential baseline before implementation

| Workload | Games | Median seconds | Rule-finished / unfinished |
| --- | ---: | ---: | ---: |
| Brandubh, same model | 4 | 1.013 | 3 / 1 |
| Brandubh, different models | 4 | 1.047 | 3 / 1 |
| Brandubh, neural MCTS and Jarl | 4 | 0.305 | 4 / 0 |
| Brandubh, Jarl and Jarl | 4 | 0.499 | 4 / 0 |
| Brandubh, classical MCTS | 4 | 0.937 | 4 / 0 |
| Brandubh, four-seat round robin | 24 | 3.626 | 22 / 2 |
| Tablut, same model | 4 | 1.413 | 3 / 1 |
| Copenhagen, same model | 4 | 3.420 | 0 / 4 |

## Updated sequential and concurrent execution

The software and model weights match within each row. Wall time in this table
starts after model/session setup and includes scheduling, opening generation,
search and result aggregation. API persistence and transfer overhead are outside
these in-process measurements. The raw runs also include total wall time, setup
time and each repeat. Batch and throughput columns describe concurrent execution.
Classical rows requested four concurrent games and used two spawned workers.
Requested batch sizes above concurrency are capped at the maximum number of
compatible active games.

| Workload | Requested games × batch | Sequential s | Concurrent s | Speedup | Games/hour, sequential → concurrent | Rule-finished / unfinished | Mean batch | Inferred positions/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Brandubh, same model | 4 × 4 | 1.037 | 0.993 | 1.04× | 13,880 → 14,497 | 3 / 1 | 2.63 | 2,408 |
| Brandubh, different models | 4 × 4 | 1.147 | 1.174 | 0.98× | 12,557 → 12,261 | 3 / 1 | 1.74 | 2,127 |
| Brandubh, neural MCTS and Jarl | 4 × 4 | 0.327 | 0.396 | 0.82× | 44,040 → 36,332 | 4 / 0 | 2.11 | 782 |
| Brandubh, Jarl and Jarl | 4 × 4 | 0.534 | 0.511 | 1.04× | 26,967 → 28,174 | 4 / 0 | — | — |
| Brandubh, classical MCTS | 4 × 4 | 0.987 | 0.819 | 1.21× | 14,588 → 17,580 | 4 / 0 | — | — |
| Brandubh, four-seat round robin | 4 × 4 | 3.998 | 3.259 | 1.23× | 21,612 → 26,508 | 22 / 2 | 2.01 | 1,630 |
| Tablut, same model | 4 × 4 | 1.428 | 1.314 | 1.09× | 10,086 → 10,962 | 3 / 1 | 2.79 | 1,940 |
| Copenhagen, same model | 4 × 4 | 3.757 | 3.093 | 1.21× | 3,833 → 4,656 | 0 / 4 | 4.00 | 1,180 |
| Brandubh, same model, 16 games | 8 × 8 | 4.301 | 2.694 | 1.60× | 13,394 → 21,382 | 11 / 5 | 5.55 | 3,679 |
| Brandubh, same model, 16 games | 16 × 32 | 4.301 | 2.015 | 2.13× | 13,394 → 28,590 | 11 / 5 | 10.87 | 4,919 |
| Brandubh, same model, OpenVINO CPU, 8 games | 8 × 8 | 1.928 | 1.444 | 1.34× | 14,939 → 19,946 | 6 / 2 | 4.73 | 2,985 |
| Brandubh, Jarl depth three, 8 games | 4 × 4 | 10.526 | 6.362 | 1.65× | 2,736 → 4,527 | 8 / 0 | — | — |

Each execution pair produced identical replay hashes, decision counts and outcomes.
The 16-game Brandubh series played 533 agent plies per run. Copenhagen is a
fixed-prefix throughput check. Its four games reached the cap in both modes.
The small mixed neural/Jarl series was slower when concurrent on this host.
The larger mixed round robin benefited from overlapping classical searches with
neural batches. These measurements characterize fixed work and fixed depth.

For the 16-game PyTorch run, median parent peak RSS was 201 MiB at 8 × 8 and 204
MiB at 16 × 32. Classical spawned-worker runs reported 192 MiB for the benchmark
parent and a maximum child RSS of 192 MiB. The 8 × 8 OpenVINO CPU run reported 322
MiB parent and 240 MiB maximum child RSS, including runner/backend setup. These
process maxima are separate and each may include shared libraries. OpenVINO setup
took median 0.419 s sequential and 0.381 s batched. The total invocation medians
were 2.334 s and 1.830 s respectively. A device memory measurement requires the
target accelerator.

The subset covers short classical, small mixed and larger single-session runs
on a two-CPU host. It samples 1 × 1, 4 × 4, 8 × 8 and 16 × 32. Batch sizes and
concurrency above those values still need target-hardware measurements. The
short, synthetic checkpoints are appropriate for reproducing system throughput.
Playing strength and fixed-time comparisons require separate workloads.

## Reproduce

From the project root with the locked training dependencies, use the repository
[test lock](../../development/testing.md) and an isolated data directory. The
benchmark creates fixture checkpoints in disposable storage. It prints raw
per-run evidence to standard output.

```sh
export HNEFATAFL_DATA_DIR="$(mktemp -d)"
export OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
flock /run/lock/hnefatafl-tests.lock .venv/bin/python -m scripts.benchmark_ai_tournaments \
  --workload same --ruleset brandubh --games 16 --plies 48 \
  --execution '{"mode":"sequential"}' > /tmp/tafl-sequential.json
flock /run/lock/hnefatafl-tests.lock .venv/bin/python -m scripts.benchmark_ai_tournaments \
  --workload same --ruleset brandubh --games 16 --plies 48 \
  --execution '{"mode":"batched","concurrent_games":16,"inference_batch_size":32}' \
  > /tmp/tafl-batched.json
```

For the OpenVINO CPU rows, use eight games and
`"inference_backend":"openvino","inference_device":"CPU"` in both modes. For the
Jarl depth-three rows, use `--workload jarl --depth 3 --games 8`. The raw evidence
contains the remaining configurations and runtime fingerprints.

## Accelerator acceptance

Use the same backend/device and identical budgets in both modes. The example
below uses CUDA. For Intel GPU set `backend=openvino` and `device=GPU`. For Apple
MPS set `backend=pytorch` and `device=mps`. Confirm availability first with
`.venv/bin/python -m hnefatafl.cli devices` on that executor.

```sh
backend=pytorch
device=cuda
for mode in sequential batched; do
  flock /run/lock/hnefatafl-tests.lock .venv/bin/python -m scripts.benchmark_ai_tournaments \
    --workload same --ruleset brandubh --games 32 --plies 160 \
    --simulations 64 128 --channels 32 --blocks 2 \
    --execution "{\"mode\":\"$mode\",\"inference_backend\":\"$backend\",\"inference_device\":\"$device\",\"concurrent_games\":16,\"inference_batch_size\":32}" \
    > "/tmp/tafl-$backend-$device-$mode.json"
done
```

Repeat with different models, a neural/Jarl pair and Tablut/Copenhagen where
practical. Compare completed simulations and depths, outcome counts, replay
legality, shape/numerical differences, peak GPU memory and cancellation under
load. CUDA, GPU OpenVINO and MPS acceptance remain open in the
[roadmap](../../development/roadmap/batched-ai-tournaments.md).
