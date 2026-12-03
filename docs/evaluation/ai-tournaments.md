# AI comparison tournaments

[Evaluation index](README.md) · [AI Testing UI](../training/interface.md#ai-testing) · [AI Testing authority](../development/ai-testing.md) · [Agents](agents.md)

AI Testing (`/tournaments`) saves reproducible comparisons between computer
opponents. It is an evaluation tool, not a player competition and never affects
player Elo, leagues or statistics.

## Comparison formats

| Format | Use |
| --- | --- |
| Round robin, two to four opponents | Every unordered pair meets; balanced attacker/defender assignments |
| Fixed-role comparison | One attacker and one defender with independent configurations |

Each seat can use a different algorithm, heuristic, compatible model and search
budget. Round robin seats cycle sides; fixed-role seats keep their role. Paired
openings can be randomized and legal, so the same opening is reused with swapped
sides where configured.

## Fairness requirements

Keep ruleset, model identity, search budget, ply cap and mode explicit; use balanced
sides and paired openings; report unfinished games separately. A win matrix describes
these matches, not a universal ranking. General rules are in
[benchmark methodology](methodology.md).

Parallel admission reuses the scheduled game index, seed and legal opening regardless
of when another game finishes. For fixed-work evaluations, compare replay outcomes
and completed simulations or depths under the same budgets. Different batch sizes or
device kernels can change floating-point policy/value output and move selection.
Compare effective settings with the results and retain separate evidence for each
numerical path.

Total move decision time covers the interval from presenting a position to
receiving its selected move. Work sent to the classical CPU pool includes dispatch,
queue and return time in that measurement. Its configured search deadline starts
when the worker begins searching. For neural MCTS, the deadline starts when the
active search begins and continues through inference waits, transport and periods
when other search trees advance. The existing interaction between that deadline and
the simulation or depth limit is unchanged.

CPU traversal time measures time spent computing in the search processes. A parent
inference queue measurement starts when the request is received and ends when its
model batch is dispatched. IPC measurements cover serialization and pipe transfers
at the parent. These components can overlap across games. Use completed visits and
depths to measure search work, with deadline cutoffs and immediate wins reported
separately. Concurrent fixed-time searches share resources. Use sequential runs on
the same isolated executor for strict timing comparisons. See
[throughput measurements](benchmarks/ai-tournament-throughput.md).

## Results

The saved series shows standings, per-opponent scores, battlefield win matrices,
role analytics, average game length and explicit unfinished counts. Games retain
their effective configurations, seed, side assignment, outcome and legal replay.
Results remain readable after source model deletion because canonical labels are
stored with the history.

Export writes the comparison configuration/result. Import validates fields instead
of accepting arbitrary client configuration. Stopping a running series and deleting
its data are separate actions; deletion protects live references.
Use retained games when calculating results from an interrupted series. Saved
move-cap truncations, failures and pending games without a retained result have
separate counts.

## Limits

- AI Testing is not training; a comparison does not prove general playing strength.
- Report the exact workload; small/short-budget samples are weak evidence.
- The complete API, persistence and worker semantics are in
  [AI Testing authority](../development/ai-testing.md). UI operation is in
  [AI Testing](../training/interface.md#ai-testing).
