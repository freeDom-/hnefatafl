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
| Functional regressions | In validation | Backend/frontend checks, real training and browser flows on the feature branch |
| Accelerator throughput and resource acceptance | Outstanding | Measure CUDA and Intel OpenVINO GPU, and MPS when available, on compatible executor hardware |
| Operational acceptance | Outstanding | Verify sustained accelerator memory, cancellation under load, coexistence with training and fixed-time methodology |

The production rules engine and training inference implementation remain shared.
Synchronous neural alpha-beta uses the same batched inference function through a
small bounded request queue. Spawned CPU workers keep classical searches from
holding the inference owner. Accelerator acceptance depends on matching checkpoint,
backend, precision and legal-replay evidence, with no systematic reduction in
completed search work or increase in unfinished games.

Track accelerator evidence in the canonical benchmark page. This roadmap stays
linked until all acceptance phases have been completed.
