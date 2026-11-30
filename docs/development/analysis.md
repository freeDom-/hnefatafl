# Analysis execution and receipts

[Development index](README.md) · [Replay guide](../game/replay-and-analysis.md) · [API](api/README.md)

Database tables and relationships are documented in [Database](database/README.md).

## Sources

- The moving AI's estimate comes from its actual search and is saved before the
  game advances. The server does not run a preliminary search to fabricate a second
  opinion.
- Another agent may evaluate the same position independently in the background,
  including during a human turn.
- A selected move advisor runs a bounded search, returns a legal move and an
  expected-score estimate, and never executes the move.

## Revisions, receipts and persistence

Analysis is tied to a game/position revision. Stale requests, deleted positions,
branched replays and changed advisors cannot publish a result for a newer position.
Replay analysis receipts use account/category/game/position identity and are
idempotent; concurrent requesters may share computation while each eligible account
receives credit at most once.

Saved reports retain value, best move, source, effective configuration, derived
seed and available diagnostics. Missing older fields are omitted rather than
invented. Model references remain historical after model deletion; an unavailable
model is reported explicitly.

## Execution policy

The deployment resolves one policy at startup: `browser_only`,
`browser_preferred`, `server_only` or `disabled`. There is no player-facing provider
selector. `browser_only` rejects server analysis; `browser_preferred` keeps the
server as a bounded fallback; `disabled` suppresses optional analysis while
gameplay, replay, AI opponents, training and tournaments continue. The legacy
`HNEFATAFL_BROWSER_ANALYSIS_ENABLED` flag only controls delivery compatibility; an
explicit mode wins.

Browser execution uses the shared Python engine/search through a pinned Pyodide
worker and a validated ONNX model. There is no JavaScript rules/search engine.
Model publication is an explicit administrator action with immutable,
digest-verified artifacts. See [browser analysis](browser-analysis.md) and
[analysis policy ADR](decisions/adr-002-analysis-execution-policy.md).
The persistent offline-grant and service-worker decision is recorded in
[ADR 004](decisions/adr-004-persistent-offline-authorization.md).

## Eligibility and limitations

Only successful completed server analysis of a completed replay can count toward
replay achievements. Passive viewing, live/spectator analysis, partial/failed/
cancelled searches and browser-local reports do not. Displayed probabilities are
uncalibrated model/search scores, not measured win rates.

## Admission error classification

Structured codes distinguish confirmed pre-admission rejection from failures that
follow admission. Only the former prove that no computation was submitted:

| Code | HTTP | Admitted | Meaning |
| --- | --- | --- | --- |
| `analysis_admission_unavailable` | 503 | false | Capacity, requester or shutdown rejection before task submission |
| `analysis_overloaded`, `analysis_account_busy`, `analysis_rate_limited`, `analysis_rate_capacity` | 429/503 | false | Existing bounded admission controls |
| `analysis_wait_timeout` | 504 | true | Synchronous wait expired; the admitted search may still be running |
| `analysis_interrupted` | 503 | true | Admitted work was retired by shutdown before completion |

Only confirmed pre-admission codes preserve an explicit `retry_revision` intent.
A post-admission timeout keeps bounded read-only/observation polling but never
triggers automatic replacement computation. `Retry-After` guidance is preserved.
Receipt lifecycle, exactly-once submission and R01/R02 retry behavior are unchanged.

## Offline authorization

The deployment-issued offline grant (`POST /api/browser-analysis/offline-grant`)
is a read-only authorization artifact, not analysis computation. It binds the
account, game/replay, version, advisor revision, canonical context identity,
execution policy, runtime and (for neural search) model publication/artifact.
Only a genuine successful online issuance starts a new authorization period;
restart, cache verification or offline use never renews it. See
[browser analysis](browser-analysis.md#offline-authorization-and-context-identity)
and [security](security.md#offline-authorization).
