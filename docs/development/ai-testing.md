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

Neural MCTS and policy-only games can suspend at inference leaves. With zero search
workers they use the training evaluation scheduler in the executor. Explicit Batched
execution with positive search workers can use training's persistent `SearchPool`
actors when every seat can suspend. Each actor holds multiple independent game
contexts. The parent allocates the initial capacity across actors and hands the
next scheduled opening to an actor as soon as it reports a completed game.

CPU PyTorch actors receive immutable weight snapshots and evaluate their own leaves
with one math thread per process. The exact cache budget is divided across their
models and processes. With CUDA, OpenVINO or MPS, the executor owns the models and
sessions. The same pool collects bounded requests across actors, dispatches separate
model batches and returns results by request token. A bounded merge window lets
busy actors contribute, and a full batch can dispatch immediately.

Mixed games and synchronous wrappers, including neural alpha-beta, use the existing
game loop. Game threads submit one dependent neural request at a time to the
inference owner, which starts with the oldest waiting model. A bounded process pool
handles classical games or moves where capacity permits. Without that pool, one
classical move at a time runs on the game threads.

The inference owner loads a validated checkpoint once per model revision, reuses the
training forward path, and bounds the optional exact cache across models. Each
session keeps its checkpoint, network shape, ruleset encoding, backend, device and
FP32 precision together. The shared inference path applies the existing legal policy
mask. CUDA and OpenVINO graphs stay in the executor process. Search limits, fallback
rules and move selection come from the regular agents. The executor plans CPU
processes and inference threads within the requested budget and visible host
affinity and quota. Saved progress exposes the effective strategy, worker and game
limits, and per-model forward counts and batch occupancy. Accelerator actor
execution is opt-in pending the [hardware acceptance gates](roadmap/batched-ai-tournaments.md).

## Local and remote lifecycle

The API owns one active AI Testing series. A local series runs in its own process
group. A remote series runs wholly on the selected executor under an exclusive lease
from the existing worker claim protocol. Model downloads are scoped to that lease's
assigned checkpoints. The [worker protocol](worker-protocol.md#ai-testing) describes
capability gating, transfers and acknowledgements.

The executor publishes bounded, aggregated progress. Saved results retain requested
and effective execution settings and the search configuration for both seats. The
publisher commits each game index once. The remote server validates replay deltas
before merging their standings into the active tournament's aggregate. It can
rebuild that aggregate from the durable snapshot after restart. The
match log is sorted by scheduled index and replay links address that index even if
earlier games are still running. A historical replay without game indices uses its
recorded list position. Remote publication validates the scheduled opening and
replays submitted moves on the authoritative engine before scoring the result.

Cancellation stops admission, interrupts incomplete searches and drains successful
results before publication. The executor owns graceful shutdown and reaps its actors.
A process-group kill bounds forced termination. A healthy remote lease lets the
worker drain completed spool entries during shutdown. A hard kill or expired lease
can lose buffered updates. A move-cap truncation is recorded separately from failure,
cancellation and a rule draw. A completed series requires a result for every scheduled
game. Terminal series remain readable after model deletion. An active series protects
its referenced checkpoints.

## API

The `/api/tournaments` group creates, lists, reads, exports, cancels and deletes AI
comparisons and serves game replays. These routes require the `tournaments` permission.
See the [API reference](api/README.md#training-models-workers-and-ai-testing).
