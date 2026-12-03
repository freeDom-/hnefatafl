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

A protocol-1 worker advertises `ai_tournaments: true` and
`ai_tournament_protocol: 2` to accept `kind: tournament` from the claim endpoint.
The server checks the worker's version, tournament protocol, device, backend and
cache support. Version overrides still require those capabilities. Older workers
can claim compatible training work.

The server drains existing jobs before claiming a compatible series and reserves
the worker for that series until its lease ends. The claim carries a portable
execution configuration and resolved search parameters. The worker downloads
assigned model files with the lease token and checks the SHA-256 response header.
The child loads checkpoints through the validated tensor-only loader. A separate
lease renewal runs during transfer, verification, initialization, execution and
final publication. It also carries cancellation, and leaves the report sequence
and acknowledged spool offset untouched.

The executor appends complete game records, flushes them, and atomically replaces
its progress snapshot with the effective settings and committed spool byte offset.
Each new report uses one snapshot and reads only records within its boundary.
The supervisor persists the bounded payload, sequence and report end offset before
sending it. It advances the acknowledged offset only when the server acknowledges
that report. Retries and restarts resend the pending payload exactly. The server
commits a payload digest with the result delta and acknowledges an identical retry.
A conflicting payload or a stale sequence returns a conflict. The byte boundary and
journal format are worker-local. The wire protocol and advertised capability stay
at AI tournament protocol 2.

The server validates moves and derives turn counts and outcomes from legal replays. It checks
worker-reported search and inference diagnostics against typed limits, replay
counters and requested configuration. Malformed requests return a validation error
with a redacted response. Replay validation establishes legality and
the outcome. Search work and hardware use remain worker-reported measurements.
After executor exit, the supervisor retries any pending report and drains through the
final snapshot's byte offset. It sends the final metrics even when the offset is already
acknowledged. Revoked or expired leases lose write authority. A crash between a spool
write and replacement of the progress snapshot can leave an uncommitted suffix, which
the supervisor excludes from reports. When recovering an older manifest without byte
boundaries, the supervisor can scan the complete records once the legacy executor
has stopped and effective execution metadata is available. An incomplete trailing
record is outside that prefix. Recovery assumes the worker filesystem remains
available across process restarts.

The supervisor saves the requested terminal status with its lease before sending
the finish request. It reuses that request across retries and restarts, including
when the server accepted it and the acknowledgement was lost. Publication errors
are recorded separately. Once acknowledged, the server's status is authoritative.
A concurrent cancellation can settle a request for completion as cancelled.
Recovery uses the status recorded by older supervisors. For older manifests whose
original intent was overwritten, rely on the server's saved outcome.

After the ordinary retry window for final publication, a retryable failure can
start one additional window of up to one lease duration, capped at 60 seconds.
It is shared by all remaining reports and the finish request. The supervisor
keeps its exclusive slot and renews the lease during that window. Shutdown or loss
of authority stops recovery. A permanent report-validation error can settle the
series as failed with its previously acknowledged games. At the recovery deadline
the supervisor stops starting requests. In-flight requests keep the normal
transport timeout, and the supervisor ends renewal when recovery returns. The
next supervisor can use the private journal under the same valid lease.
See [AI Testing authority](ai-testing.md) and
the [worker API](api/README.md#worker-api).
