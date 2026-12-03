# Parallel AI Testing tournaments

[Roadmaps](README.md) · [AI Testing architecture](../ai-testing.md) ·
[Benchmark evidence](../../evaluation/benchmarks/ai-tournament-throughput.md)

Improve AI Testing throughput by running independent games concurrently and sharing
compatible neural inference. Preserve the rules, seeded schedule, role balance,
search settings, authority and recoverability for local and remote comparisons.

| Phase | Status | Acceptance |
| --- | --- | --- |
| Inspect existing search and collect a sequential baseline | Implemented | Replayable workloads on the documentation restructure base, with fixed work and truncation counts |
| Schedule and collect games independently | Implemented | Dynamic replacement, bounded resource use, canonical game indices and equivalent seeded classical results |
| Reuse the training scheduler and inference | Implemented | Same and different checkpoints, mixed agents, all wrappers, fixed deadlines and verified legal replay |
| Local and remote persistence | Implemented | Scoped worker claims, exclusive slots, validated models and replays, cancellation and stale-report rejection |
| Configuration, monitoring and documentation | Implemented | Portable requested settings, visible effective settings, EN/DE controls and current screenshots |
| Measure CPU throughput | Measured | Repeat the same workloads and inspect simulations, depths, unfinished counts and legal moves |
| Functional regressions | CPU and browser validation | Backend regressions, real training updates and browser flows on the feature branch |
| Accelerator throughput and resource acceptance | Outstanding | Measure CUDA and Intel OpenVINO GPU, and MPS when available, on compatible executor hardware |
| Operational acceptance | Outstanding | Verify sustained accelerator memory, cancellation under load, coexistence with training and fixed-time methodology |

## PR 133 review

| Finding | Resolution | Remaining acceptance |
| --- | --- | --- |
| F01 Report retry | Persisted payload and spool offsets with digest checks and restart regression coverage | — |
| F02 Completion on shutdown | Drains completed futures, actor messages and remote spool entries | Sustained cancellation on accelerator hardware |
| F03 Initialization leases | Independent renewal during startup, transfer and shutdown | Verify long transfers on a deployed worker with the operator's network |
| F04 Timing | Documented dispatch, thinking and inference waits with preserved search ceilings | Fixed-time strength requires separate comparison |
| F05 CPU accounting | One math thread per local actor and bounded classical searching without a process pool | Larger hardware budgets and concurrent accelerator training |
| F06 Hardware selection | Capability-aware options, strategy preview and effective settings | Verify device discovery on CUDA, Intel GPU and Apple MPS hosts |
| F07 Collapsed invalid fields | Both dialogs reveal and focus the invalid field in desktop and mobile keyboard tests | — |
| F08 Publication | Measured the persisted paths and incrementally aggregates validated replay deltas | Profile sustained published workloads on the target deployment |
| F09 Remote diagnostics | Typed measurements and replay-derived decision counts | Keep measurements identified as worker-reported |
| F10 Different-model MCTS | Shared search actors with local PyTorch or parent-owned inference. The 32-game CPU fixture exceeded the 1.5× target with matching work | Repeat at higher CPU budgets and on CUDA, OpenVINO GPU and MPS |
| F11 Final report drain | Acknowledges the stopped executor's full publication boundary and final metrics. Covers empty lost acknowledgements, multiple batches, restart and cancellation | — |
| F12 Coherent worker snapshots | Atomically commits spool offsets with progress and effective settings. Covers concurrent publication and recovery of modern and legacy manifests | — |
| F13 Fatal execution stop | Stops unfinished searches and drains successful results. Covers threaded games, spawned CPU workers, cooperative search, actor exits and shared inference | Sustained cancellation on accelerator hardware |
| F14 Terminal progress | Settles both saved counter projections and preserves replays and execution settings. Covers normal finish, cancellation, forced process-group exit, failure, revocation, lease expiry and application shutdown | Measure local graceful shutdown with larger actors and accelerator workloads |
| F15 Automatic CPU strategy | Retains the conservative default after comparing short and long trials. Documents when to select Batched explicitly | Repeat with trained checkpoints, larger networks and larger CPU allocations before selecting a broader policy |
| F16 Dependency audit | The development-only `ws` lock entry moved from 8.22.0 to 8.23.1. The clean install and both dependency audits pass | — |
| F17 Remote finish acknowledgement | The worker keeps the requested terminal status in its private manifest until the server acknowledges it. Tests cover ambiguous completion, restart, cancellation and lease loss | — |
| F18 Final publication recovery | One bounded recovery window keeps renewal and exclusive slot ownership active. Tests cover outages, shutdown, revocation, invalid reports and slot release | Sustained remote publication across target deployment networks |

Different-checkpoint CPU acceptance requires repeated 32-game or larger paired
series, identical seeds and budgets, and no systematic loss of completed work or
increase in unfinished games. Compare end-to-end wall time with both the reviewed
cooperative path and historical sequential execution. The initial CPU target is
at least 1.5× sequential throughput on a representative workload. Accelerator
acceptance requires per-model batch occupancy, device memory, cancellation and
throughput measurements for cooperative and shared-inference actors. See the
[tournament benchmark evidence](../../evaluation/benchmarks/ai-tournament-throughput.md).

The production rules engine and training inference implementation remain shared.
Synchronous neural alpha-beta uses the same batched inference function through a
small bounded request queue. Spawned CPU workers keep classical searches from
holding the inference owner. Accelerator acceptance depends on matching checkpoint,
backend, precision and legal-replay evidence, with no systematic reduction in
completed search work or increase in unfinished games.

Track accelerator evidence in the canonical benchmark page. This roadmap stays
linked until all acceptance phases have been completed.
