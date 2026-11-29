# Remote worker protocol

[Development index](README.md) · [Worker guide](../training/remote-workers.md) · [API](api/README.md)

## Enrollment and identity

An administrator enrolls a worker in the Workshop. The server returns a one-time
bearer token and stores only its hash; the token is scoped to that worker and never
returned again. Worker cards expose name, capacity, status and advertised
capabilities but never the token.

Each heartbeat advertises package version, protocol, devices, inference backends,
cache/symmetry modes and optional feature capabilities. The server assigns only jobs
the worker can execute. Exact package/commit matching is the default; an administrator
can persist a version override for compatible software, but hardware/protocol and
algorithm capability gates cannot be bypassed.

## Claim, lease and progress

`POST /api/worker/claim` atomically selects compatible queued work and issues a lease.
Progress reports are ordered and owner-bound; a stale lease, obsolete generation or
different worker cannot publish. Progress includes bounded structured counters and
may be paired with a heartbeat; full history stays in the checkpoint, not in every log
line.

## Artifacts and completion

The worker uploads full checkpoints, registered model copies, history/progress and
optional tuning artifacts under size/type/digest validation. Temporary uploads are
cleaned up; incomplete final checkpoints are rejected. Completion acknowledgement is
idempotent; a lost response can be retried without double-registering a model.

A disconnect leaves uploaded state resumable. The server never resumes from worker
memory or a private local path. Resume transport copies the source checkpoint and
omits only backend preferences when they are not portable, preserving tensors,
optimizer/replay/RNG and source files.

## Compatibility

Jobs advertise capabilities such as parallel search, evaluation batching, symmetry
augmentation, Schedule-Free, HyperController state versions and iteration dwell.
Older workers may omit newer keys; a job requiring an absent capability stays queued
or is rejected. Server cleanup does not remove worker-local files. See
[worker troubleshooting](../training/troubleshooting.md#remote-workers).


## AI Testing

A protocol-1 worker advertises `ai_tournaments: true` to accept `kind: tournament`
from the existing claim endpoint. The server checks the selected worker's protocol,
version, device, backend and cache support. The version override cannot grant a
missing execution capability. Older workers continue to claim compatible training.

The server drains existing jobs before claiming a compatible series and reserves
the worker for that series until its lease ends. The claim carries a portable
execution configuration and resolved search parameters. The worker downloads
assigned model files with the lease token and checks the SHA-256 response header.
The child loads these checkpoints through the validated tensor-only loader.

Reports have monotonic sequence numbers and include bounded game deltas and the
effective execution configuration. A repeated sequence can be acknowledged after
a lost response. The server validates replays and owns game indices, counters and
scores. Completion requires all scheduled indices. Cancellation is acknowledged
after the child stops, and a revoked or expired lease cannot publish. A worker
restart can flush its retained results before ending the interrupted series. See
[AI Testing authority](ai-testing.md) and the [worker API](api/README.md#worker-api).
