# AI Testing and comparison authority

[Development index](README.md) · [AI Testing guide](../evaluation/ai-tournaments.md) · [API](api/README.md)

AI Testing (`/tournaments`) is an administrator/tournament-permission collection of
saved AI comparison series. Its records are independent of player ratings, statistics,
leagues, achievements and human tournaments.

## Configuration and scheduling

A round robin compares two to four independently configured opponents. Fixed roles
pin one attacker and one defender. The same agent validation applies to both formats.
The portable `execution` object holds the requested settings and is validated by the
API and runner. Older configurations use sequential execution. The request can also
select an enrolled `worker_id`. Export retains the execution settings and omits this
server-specific assignment. See the [parameter reference](../training/parameters.md#ai-testing-execution).

The schedule fixes each zero-based game index, ruleset, seed, role assignment and
opening seed before admission. Opening generation follows schedule order and reuses
or swaps the same immutable legal prefix for paired games. Each game holds its own
position, repetition history, move list and searches. Game admission and completion
order are independent. A freed slot immediately takes the next scheduled game.

## Search and inference

Neural MCTS and policy-only games can suspend at inference leaves and run on the same
cooperative scheduler used by training evaluation. Other combinations retain their
agent's synchronous search. Their game threads submit one dependent neural request at
a time to a single inference owner. The oldest waiting request selects the model,
compatible requests fill the remaining batch, and a short collection window flushes
partial batches. Classical games and moves can run in a bounded spawned CPU pool,
so a classical search in a mixed comparison leaves the inference owner available.

Training search actors use phase-specific model snapshots and search slices. AI
Testing uses the shared leaf scheduler in its executor and sends whole classical
games or turns to CPU processes. This keeps mixed wrappers on their existing
search implementations and avoids serializing GPU leaves between processes.

The inference owner loads a validated checkpoint once per model revision, reuses the
training forward path, and bounds the optional exact cache across models. Each
session keeps its checkpoint, network shape, ruleset encoding, backend, device and
FP32 precision together. The shared inference path applies the existing legal policy
mask. CUDA and OpenVINO graphs stay in the executor process. Search limits, fallback
rules and move selection come from the regular agents. The executor plans CPU
processes and inference threads within the requested budget and the visible host
affinity/quota when available.

## Local and remote lifecycle

The API owns one active AI Testing series. A local series runs in its own process
group. A remote series runs wholly on the selected executor under an exclusive lease
from the existing worker claim protocol. Model downloads are scoped to that lease's
assigned checkpoints. The [worker protocol](worker-protocol.md#ai-testing) describes
capability gating, transfers and acknowledgements.

The executor publishes bounded, aggregated progress. Saved results retain requested
and effective execution settings and the search configuration for both seats. The
publisher commits each game index once and aggregates only committed records. The
match log is sorted by scheduled index and replay links address that index even if
earlier games are still running. A historical replay without game indices uses its
recorded list position. Remote publication validates the scheduled opening and
replays submitted moves on the authoritative engine before scoring the result.

Cancellation stops admission and discards incomplete games. An executor failure
ends the series and preserves results already published. A hard kill or expired lease
can lose buffered updates. A move-cap truncation is recorded separately from failure,
cancellation and a rule draw. A completed series requires a result for every scheduled
game. Terminal series remain readable after model deletion. An active series protects
its referenced checkpoints.

## API

The `/api/tournaments` group creates, lists, reads, exports, cancels and deletes AI
comparisons and serves game replays. These routes require the `tournaments` permission.
See the [API reference](api/README.md#training-models-workers-and-ai-testing).
