# AI Testing tournament throughput

[Benchmark methodology](../methodology.md) · [AI comparison tournaments](../ai-tournaments.md) ·
[Original CPU runs](evidence/ai-tournament-throughput-cpu.json.gz) ·
[PR 133 review CPU runs](evidence/ai-tournament-pr133-review-cpu.json.gz) ·
[PR 133 reliability CPU runs](evidence/ai-tournament-pr133-reliability-cpu.json.gz) ·
[PR 133 final publication CPU runs](evidence/ai-tournament-pr133-publication-cpu.json.gz)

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

## Different-checkpoint MCTS after PR 133 review

The review follow-up used an AMD EPYC 9V74 host with a two-CPU cgroup quota,
an 8 GiB memory limit and CPU PyTorch 2.14.1. CUDA and MPS were unavailable.
The primary Brandubh workload scheduled 32 games with paired openings, seed 31,
an 80-decision cap and identical 15-second per-search ceilings. Both networks
used 32 channels and two residual blocks with different seeded weights. The two
seats used 64 and 128 simulations. Each strategy played 741 agent decisions,
completed 68,224 simulations and produced the same replay hash and 30 rule-finished
games. Two games reached the cap. The cache was disabled and inference was FP32.

A separate short profile of the reviewed cooperative path used eight games,
24 decisions per game, and the same networks and search ceilings. Cumulative
profile time included 4.38 s in model forward, 1.95 s in MCTS traversal and
0.38 s encoding input planes. Across the whole profile, 0.94 s went to legal move
generation, 0.90 s to applying moves and 0.37 s to state construction. Tensor
masking, gather, softmax and conversion to lists together took about 0.10 s. The
call stacks overlap. The profile
included warm-up and imports. The in-process scheduler has no cross-process leaf
traffic. The measurements supported trying actor-local inference since the CPU
spent substantial time in both model forwards and game-tree work.

The table includes per-run checkpoint setup and actor startup. The warmed search
column begins after that setup. Medians summarize three repeats for the primary
comparisons and two repeats for the 8-slot and 32-slot variants.

| Strategy | Games / batch limit / actors | Wall s (median) | Wall s (range) | Warmed search s | Speedup over historical sequential | Mean batch by model |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Historical sequential, `c04cf0b` | 1 / 1 / 0 | 37.33 | 37.12–37.53 | — | 1.00× | — |
| Reviewed PR sequential, `b1e7499` | 1 / 1 / 0 | 39.69 | 39.09–39.70 | 39.68 | 0.94× | — |
| Reviewed PR cooperative, `b1e7499` | 16 / 16 / 0 | 23.86 | 23.83–24.08 | 23.85 | 1.56× | 4.65 overall |
| Reviewed PR cooperative, `b1e7499` | 32 / 32 / 0 | 22.26 | 20.73–22.60 | 22.25 | 1.68× | 5.33 overall |
| Updated cooperative | 16 / 16 / 0 | 22.49 | 22.32–23.58 | 22.48 | 1.66× | 3.72 / 5.33 |
| One actor | 16 / 16 / 1 | 23.34 | 22.98–23.34 | 22.24 | 1.60× | 3.72 / 5.33 |
| Two actors | 8 / 8 / 2 | 18.85 | 17.67–20.03 | 17.73 | 1.98× | 1.76 / 2.29 in the first run |
| Two actors | 16 / 16 / 2 | 17.34 | 16.89–17.57 | 16.32 | 2.15× | 2.61 / 3.40 |
| Two actors | 32 / 32 / 2 | 14.27 | 14.26–14.28 | 13.24 | 2.62× | 4.29 / 4.34 |

Two actors were 1.38× faster than the reviewed cooperative path at equal 16-slot
limits and 1.56× faster at equal 32-slot limits. Doubling the actor game slots
improved each model's batch occupancy. The 32-slot case processed about 8,074 games/hour including
setup. It completed about 5,151 simulations and 5,195 neural positions per second
after setup. Mean batches remained below the configured maximum because requests
were divided by checkpoint, and games ended at different times. One actor kept
the same work and batch shape as the updated cooperative path and paid the
startup cost of a process. This is one reason Automatic keeps its conservative
CPU policy. The 32-slot case recorded 197 MiB parent peak RSS and 208 MiB maximum
child peak RSS. Child RSS is a per-process maximum. The run averaged 1.73 CPU
cores including startup, compared with 1.94 for the updated cooperative run.
The actor metrics recorded about 14 s of inference CPU time and 4 s of traversal
CPU time across both processes. Timed coordinator receives took about 5 ms.
Actor-local inference sends no leaf requests through those pipes.

The secondary cases used up to 16 game slots and a maximum batch of 16. Each
row compares the updated cooperative scheduler with two local CPU actors and
reports the median of two runs including setup. All pairs matched their replay
hashes, simulation counts and unfinished counts.

| Workload | Games | Simulations by seat | Cooperative s | Actors s | Speedup | Unfinished |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Brandubh, one checkpoint | 16 | 64 / 128 | 13.39 | 10.18 | 1.32× | 7 |
| Brandubh, four checkpoints, 32 and 48 channels | 36 | 64 / 128 | 27.45 | 17.81 | 1.54× | 9 |
| Tablut, two checkpoints | 32 | 128 / 256 | 43.97 | 26.11 | 1.68× | 0 |
| Copenhagen, two checkpoints | 8 | 64 / 64 | 10.29 | 6.13 | 1.68× | 8 |

Copenhagen measures an identical 24-decision prefix for each game. This subset
uses two available CPUs and synthetic checkpoints. It leaves 64 concurrent games,
larger CPU budgets, 512 simulations and sustained trained-model comparisons for
target hardware. The raw runs preserve exact revisions, fingerprints, batch
counts, per-model occupancy, setup and resource measurements.

The two-CPU OpenVINO trial kept inference in the parent and assigned one CPU to
search. The eight-game, two-checkpoint Brandubh case took 6.89 s with zero actors
and 7.84 s with one actor, including setup. Warmed search took 5.86 s and 5.90 s
respectively. Both paths averaged 3.67 positions per forward and matched all
replays, including two truncations. Starting an actor added about one second in
this case. The CPU-only result leaves accelerator throughput open.

In the 16-game neural MCTS versus Jarl fixture with 64 simulations, Jarl depth
two and a 32-decision cap, running one classical search process took 2.66 s
versus 3.28 s with zero processes. Both configurations finished all games with
identical replays, decision counts and simulation counts.

## Reliability follow-up and Automatic mode

The reliability follow-up repeated the Brandubh different-checkpoint workload on
the AMD EPYC 9V74 host with a two-CPU quota and an 8 GiB limit. It ran Linux
6.18.64, Python 3.12.14, PyTorch 2.14.1+cpu and OpenVINO 2026.4.1.
It used the same two synthetic (32-channel, two-block) FP32 networks, 64/128
simulations, 15-second decision ceilings, seed 31 and paired openings. The
large fixture scheduled 32 games with an 80-decision cap. The
short fixture used four games and a 12-decision cap to expose initialization
costs. Every strategy in a fixture completed the same decisions and simulations,
with zero deadline cutoffs and matching replay hashes. The large fixture retained
30 rule-finished games and two truncations (741 decisions, 68,224 simulations).
The short fixture retained two rule-finished games and two truncations (45
decisions, 4,096 simulations).

Medians and ranges below cover three runs per strategy on `96704c8` and the
reviewed head `9755f9b`. Wall time includes per-run setup. The warmed column
starts after setup. Per-model batch sizes are mean positions per forward.

| Fixture and strategy | Effective games / batch / actors | Median wall s (range) | Warmed search s | Mean batch by model |
| --- | ---: | ---: | ---: | ---: |
| Large PyTorch, reviewed cooperative | 32 / 32 / 0 | 20.90 (20.86–21.06) | 20.90 | 4.45 / 5.93 |
| Large PyTorch, reviewed actor-local | 32 / 32 / 2 | 13.84 (13.59–13.86) | 12.76 | 4.29 / 4.34 |
| Large PyTorch, sequential | 1 / 1 / 0 | 40.49 (39.46–40.76) | 40.48 | 1.00 / 1.00 |
| Large PyTorch, cooperative | 32 / 32 / 0 | 20.88 (20.43–21.42) | 20.88 | 4.45 / 5.93 |
| Large PyTorch, actor-local | 16 / 16 / 2 | 17.07 (16.70–17.25) | 16.10 | 2.61 / 3.40 |
| Large PyTorch, actor-local | 32 / 32 / 2 | 14.56 (13.80–14.97) | 13.39 | 4.29 / 4.34 |
| Large OpenVINO CPU, cooperative | 32 / 32 / 0 | 25.34 (25.29–26.31) | 24.45 | 4.45 / 5.93 |
| Large OpenVINO CPU, shared owner | 32 / 32 / 1 | 27.76 (27.67–27.97) | 25.94 | 4.45 / 5.93 |
| Short PyTorch, sequential | 1 / 1 / 0 | 2.32 (2.30–2.60) | 2.31 | 1.00 / 1.00 |
| Short PyTorch, cooperative | 4 / 4 / 0 | 2.35 (2.25–2.69) | 2.34 | 1.83 / 2.34 |
| Short PyTorch, actor-local | 4 / 4 / 2 | 2.49 (2.49–2.56) | 1.53 | 1.81 / 1.74 |
| Short OpenVINO CPU, sequential | 1 / 1 / 0 | 2.94 (2.83–2.98) | 2.06 | 1.00 / 1.00 |
| Short OpenVINO CPU, cooperative | 4 / 4 / 0 | 2.99 (2.90–3.03) | 2.09 | 1.83 / 2.34 |
| Short OpenVINO CPU, shared owner | 4 / 4 / 1 | 4.45 (4.41–4.61) | 2.49 | 1.83 / 2.34 |

Two PyTorch actors with 32 slots ran 2.56× faster than the historical sequential
baseline and 1.53× faster than the original 32-slot cooperative review measurement.
The updated 32-slot run used 197 MiB of parent peak RSS and reached 208 MiB
maximum child RSS per process. Short PyTorch searches finished sooner with two
actors. Actor startup absorbed that gain in wall time. OpenVINO CPU kept
both model sessions in the parent and spent longer with a search actor on both
fixtures. The large shared-owner run recorded 2.69 s of parent IPC time.
Automatic remains conservative on CPU. Larger PyTorch comparisons
benefited from explicitly selecting Batched with two actors and enough games to
fill the available slots.

Three interleaved fresh-process pairs rechecked the large PyTorch actor-local
workload on `9755f9b` and `9a6b7a6`. The median was 14.37 s (14.19–14.85 s)
on the reviewed head and 14.31 s (13.59–15.13 s) after the follow-up, with
identical work and replays. The follow-up median corresponds to about 8,052 games
per hour including setup, 2.61× the historical sequential throughput and 1.56×
the original reviewed cooperative throughput at 32 slots.

For shutdown, the local tournament manager cancelled live 100-game series on
`9a6b7a6` after the saved progress showed active games and at least one retained
result. Three trials with two classical search processes took 0.10–0.17 s.
Three trials with two CPU neural actors took 0.77–0.80 s. Each coordinator
exited normally and all three children, including the multiprocessing resource
tracker, stopped. Every result saved before cancellation remained readable.
The two-second local grace period covers these measured CPU workloads.

## Persisted local and remote execution

The persisted benchmark uses the application API, authenticated fixture accounts,
the executor subprocess, authoritative replay validation on the remote path, and
the real SQLite store. The test transport calls FastAPI in-process. It excludes
network latency and TLS transfer overhead. The start-to-saved interval includes
executor startup, checkpoint transfer, search and durable publication. Fixture
account and model registration are timed separately. The summary endpoint is
polled about every 50 ms. Each row reports the median of two runs.

| Workload and path | Reviewed start-to-saved s | Updated start-to-saved s | Updated search s |
| --- | ---: | ---: | ---: |
| 600-game four-seat Jarl series, local | 6.73 | 7.02 | 6.63 |
| 600-game four-seat Jarl series, remote | 10.10 | 9.90 | 6.45 |
| 32-game different-checkpoint MCTS, local CPU actors | — | 20.97 | 17.62 |
| 32-game different-checkpoint MCTS, remote CPU actors | — | 22.02 | 18.74 |

The classical rows used depth one and a 16-decision cap. Each run replayed 7,455
decisions with 244 capped games. The neural rows used the primary 64/128-simulation
workload at 16 game slots and two actors. Their saved replays matched the in-process
benchmark, including its two capped games. The classical results show a modest
publication change, with whole-run times close across samples. The reviewed remote
runs spent 3.95–4.23 s in report calls. Updated remote runs spent 3.64–3.74 s.
Summary API p95 in the updated remote runs was 53–54 ms under that polling load.

An instrumented 600-game repeat separated publication costs. Incremental
aggregation reduced standings updates from 22,800 to 600 per run. The timed
aggregation fell from 0.24 s to 0.01–0.02 s. The server still validated 600 replays
per run and spent 0.45–0.52 s on that work. SQLite updates and their JSON encoding
took about 1.6–1.7 s per run. During the updated run, summary p95 was 56–59 ms
under publication and 9–10 ms after the series ended. This measures the API's
combined contention and processing, with authentication and transport overhead
included. Whole-run time was similar in the instrumented comparison.

### Final publication follow-up

The final publication change was measured on the same two-CPU host with the
32-game different-checkpoint Brandubh fixture at 32 game slots, a 32-position
batch limit and two PyTorch CPU actors. Each arm ran three times. The remote
measurements used `--executor remote --profile-persistence` and the in-process
arm omitted those flags. All samples matched the established replay hash and
weight fingerprints, retained 30 rule-finished games and two truncations, and
completed 741 decisions and 68,224 simulations with zero deadline cutoffs.

| Path | Revision | Median seconds (range) | Warmed search s |
| --- | --- | ---: | ---: |
| Remote, start to saved | `d3f72e9` | 17.74 (17.71–18.22) | 14.65 |
| Remote, start to saved | `5dee95a` | 17.75 (17.67–18.60) | 14.61 |
| In-process, including setup | `5dee95a` | 13.89 (13.55–14.88) | 12.89 |

The median total time in remote report calls was 1.54 s at the reviewed head
and 1.63 s after the change. The start-to-saved ranges overlap. These are healthy
test-transport runs. Outage, cancellation and lease-loss behavior have separate
regression coverage.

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

For the different-checkpoint review workload, run these settings from the feature
checkout with the same isolated directories and thread limits. Repeat with
32 game slots and a 32-position batch once the 16-slot comparison is stable.
Use `--checkpoints PATH_A PATH_B` to supply compatible trained models kept outside
the repository. `--executor local` or `--executor remote` adds the API and persistence.
With `--executor remote --profile-persistence`, the API process also measures replay
validation, aggregation, snapshot construction and SQLite update time.

```sh
for workers in 0 1 2; do
  flock /run/lock/hnefatafl-tests.lock .venv/bin/python -m scripts.benchmark_ai_tournaments \
    --workload different --games 32 --plies 80 --simulations 64 128 --channels 32 --blocks 2 \
    --execution "{\"mode\":\"batched\",\"concurrent_games\":16,\"inference_batch_size\":16,\"search_workers\":$workers}" \
    > "/tmp/tafl-different-w$workers.json"
done
```

For the Automatic policy trials, also run the same 32-game input with
`{"mode":"sequential"}` and with 32 slots and a 32-position batch. For the short
fixture use `--games 4 --plies 12`, four slots and a four-position batch.
For OpenVINO CPU, add `"inference_backend":"openvino","inference_device":"CPU"`
and compare zero search workers against one. The two-CPU budget reserves one CPU
for inference when the parent shares its session with a search actor.

## Accelerator acceptance

Use the same backend/device and identical budgets in both modes. The example
below uses CUDA. For Intel GPU set `backend=openvino` and `device=GPU`. For Apple
MPS set `backend=pytorch` and `device=mps`. Confirm availability first with
`.venv/bin/python -m hnefatafl.cli devices` on that executor.

```sh
backend=pytorch
device=cuda
for configuration in sequential:0 batched:0 batched:2; do
  mode=${configuration%:*}
  workers=${configuration#*:}
  flock /run/lock/hnefatafl-tests.lock .venv/bin/python -m scripts.benchmark_ai_tournaments \
    --workload different --ruleset brandubh --games 64 --plies 160 \
    --simulations 128 256 --channels 32 --blocks 2 \
    --execution "{\"mode\":\"$mode\",\"inference_backend\":\"$backend\",\"inference_device\":\"$device\",\"concurrent_games\":32,\"inference_batch_size\":32,\"cpu_threads\":3,\"search_workers\":$workers}" \
    > "/tmp/tafl-$backend-$device-$mode-w$workers.json"
done
```

Repeat with a single checkpoint, four distinct checkpoints, a neural/Jarl pair
and Tablut or Copenhagen where practical. Scale game slots and actor count
independently, leaving a CPU budget for the inference owner. Compare completed
work, outcome counts, replay legality, per-model occupancy and cancellation under
load. Record device utilization, idle intervals and peak memory with the target
hardware's profiling tools. CUDA, GPU OpenVINO and MPS acceptance remain open in the
[roadmap](../../development/roadmap/batched-ai-tournaments.md).
