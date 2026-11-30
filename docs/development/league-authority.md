# League authority and recovery

[Development index](README.md) · [League guide](../game/leagues.md) · [Online operations](../administration/online-operations.md)

Database tables and relationships are documented in [Database](database/README.md).

This page contains internal League API, worker/recovery and acceptance details.
Player-facing policy is in [Leagues](../game/leagues.md).

## API and recovery

The authenticated API uses the session account for personal progress, history
and queue operations. Requests use a supported ruleset, an optional season ID
in `YYYY-MM` format where applicable, and a page size from 1 to 50 for lists.
List responses include an opaque `next_cursor`. Reload from the first page when
the server reports a changed revision or the process has restarted. Standings
keep one shared sporting rank for tied players across page boundaries.
The Arena sends its expected account in `X-League-Account`. If a different
session has replaced the cookie, the server returns a conflict before reading
or writing League data for that session.

The season selector applies to personal progression, standings and history.
Matchmaking stays in the current UTC season. The shared **Refresh leagues**
control updates the visible projections. Focus, visibility and reconnect also
wake the reads. While idle, only the queue has a recurring one-minute read so
it can discover remote session activity, eligibility, pause or clock changes.

The canonical endpoint table is in the [API reference](api/README.md#online-play-ratings-leagues-and-human-tournaments). This page owns the queue/settlement/recovery semantics behind those routes.

The League worker shares the online lifespan configuration and periodically
checks indexed due work, queue expiry and matchmaking. Administrative pause
blocks queue admission and pairing. The worker continues expiry and bounded
eligibility reconciliation during administrative pause, disabled admission and
clock pause. Existing gameplay and results continue according to the online
authority and its clock gate. Deployment contention leaves pending writes
available for a later cycle.

The administration panel shows worker liveness, the last check and successful
processing timestamps, deployment deferral, pending and retrying settlements,
and the age of the oldest pending result. Rebuild jobs show their stage and
durable attempt count and next retry. The stale queue list pages through the
expiry index up to the first page's server time, then scans bounded ranges for
disabled, unverified and otherwise ineligible accounts beyond that expiry
boundary. Each page uses live queue rows and current account eligibility.
Removed entries disappear and restored eligibility takes effect on unread
pages. **Refresh league health** and **Refresh leagues** start a new stale
queue traversal to show newly expired entries and changes behind the cursor.
Automatic health polling retains the current stale page. The audit keeps its
own pagination. Cancellation checks current staleness and targets the exact
queue request UUID.

For a projection
repair, submit the season revision displayed by the server and a reason. The
worker clears and reconstructs contributions and standings in durable batches
from League game provenance and effective rated results. A running rebuild
reports the season as rebuilding. The worker catches up intervening result
changes before it publishes the repaired standings and their new revision.
Administrative audit and League authority participate in compatible restores.
See [League worker recovery](../installation/updating.md#league-worker-recovery).

## Daily pair quota

Pairing and its quota check share one immediate writer transaction, so concurrent
workers and simultaneous queue requests cannot both consume the final daily slot.
The authoritative provenance is the `league_games` row created with the seated
game. Its sorted `first_account`/`second_account` pair, `ruleset` and UTC
`paired_at` day define one quota, independent of attacker/defender assignment or
which account initiated matchmaking. The existing pair/day index bounds the
check; regular online and player-tournament games are not counted. Rows are
retained through voids, result corrections and restarts, so a consumed quota is
not reopened. `PAIR_DAILY_LIMIT` remains the per-quota limit. The global single
active League game restriction is enforced separately across all rulesets.
Player-facing policy is in [Leagues](../game/leagues.md#queue-and-games).

## Acceptance gates

Database tests must prove simultaneous queue joins/cancels, duplicate request IDs,
self-match exclusion, cross-ruleset isolation, distinct player seats, inactive or
unverified accounts, window growth/caps, expiry, pair caps, season/grace boundaries,
result retries/corrections/voids, nonlinear-floor rebuild, restart and restoration.
Those gates include the per-ruleset unordered-pair daily cap, its reset at the UTC
day boundary and independent eligibility in the other rulesets while the global
active-game restriction remains in force.
Read endpoints remain bounded and account-safe; unknown routes remain denied.

The frontend must show season/tier progress, qualified standings, official match
history, explicit queue/cancellation/expiry, match links, promotion/demotion and
empty-population states. Administrator monitoring must be permission-gated.
Reuse Arena themes, tier artwork, shared controls, focus and reduced-motion
behavior; support English/German and small screens. No live online advisor is
introduced. Domain and browser checks must pass before this contract becomes a
claim that league gameplay is delivered.
