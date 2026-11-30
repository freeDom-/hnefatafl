# Database data model

[Development index](../README.md) · [Database overview](README.md) · [Migrations and testing](migrations.md) · [Architecture](../architecture.md)

This page owns the persisted entity inventory, ER diagrams, table reference,
relationships and data-lifecycle semantics. All table names below are the actual
SQLite names.

## Data model

The entity diagrams use actual table names and show declared/application
relationships. Cardinality is read left-to-right: `||` = exactly one, `|o` = zero or
one, `}o` = zero or many. Where one line represents two seat columns (for example
attacker/defender or first/second account), the declared foreign-key table lists
each column separately. Every application connection enables and verifies SQLite
foreign-key enforcement, so the declared relationships below are runtime
constraints. Logical associations without a declared foreign key are listed
separately below.

### Domain map

| Domain | Tables | Canonical behaviour |
| --- | --- | --- |
| Accounts, sessions and access | `accounts`, `sessions`, `auth_meta`, `login_attempts`, `account_tokens`, `account_mail`, `account_limits` | [Accounts](../accounts.md), [Security](../security.md) |
| Local play, players and analysis | `games`, `players`, `game_analysis`, `game_analytics`, `advisor_analysis`, `replay_analysis_completions` | [Game authority](../game-authority.md), [Analysis](../analysis.md) |
| Progression | `achievement_catalog`, `achievement_awards`, `portrait_catalog`, `account_portraits`, `account_portrait_selection` | [Progression authority](../progression-authority.md) |
| Online play | `online_matches`, `online_games`, `online_moves`, `online_results`, `online_game_start_ratings`, `online_creation_metrics`, `online_void_audit`, `online_timeout_gate`, `online_gate_audit` | [Online authority](../online-authority.md) |
| Ratings | `rating_events`, `rating_applications`, `player_ratings` | [Rating authority](../rating-authority.md) |
| Player tournaments | `player_tournaments`, `player_tournament_entrants`, `player_tournament_matches`, `player_tournament_legs`, `player_tournament_audit`, `player_tournament_settlement_queue` | [Tournament authority](../tournament-authority.md) |
| Leagues | `league_seasons`, `league_settings`, `league_games`, `league_requests`, `league_queue`, `league_match_cursor`, `league_active_players`, `league_side_balance`, `league_side_pairs`, `league_contributions`, `league_standings`, `league_achievement_progress`, `league_achievement_evidence`, `league_achievement_reconciliation`, `league_settlement_queue`, `league_audit`, `league_rebuild_jobs` | [League authority](../league-authority.md) |
| Training, models and workers | `jobs`, `model_history`, `training_workers`, `tournaments` | [Training data](../training-data.md), [Worker protocol](../worker-protocol.md), [AI Testing](../ai-testing.md) |
| Cross-domain identity | `entity_runes` | [Persistent identity runes](../../game/interface/README.md) |

### Accounts, sessions and progression

```mermaid
erDiagram
  accounts ||--o{ sessions : "owns"
  accounts ||--o{ account_tokens : "verification or reset"
  accounts ||--o{ account_mail : "queued mail"
  accounts ||--o{ achievement_awards : "earns"
  accounts ||--o{ account_portraits : "is entitled to"
  accounts ||--o| account_portrait_selection : "selects"
  achievement_catalog ||--o{ achievement_awards : "defines"
  achievement_catalog |o--o{ portrait_catalog : "unlocks"
  achievement_catalog |o--o{ account_portraits : "source achievement"
  portrait_catalog ||--o{ account_portraits : "grants"
  portrait_catalog ||--o{ account_portrait_selection : "eligible choice"

  accounts {
    TEXT id PK
    TEXT username UK
    TEXT email UK
    TEXT password_hash
    TEXT role
    INTEGER active
    TEXT profile_private_fields
  }
  sessions {
    TEXT token_hash PK
    TEXT account_id FK
    REAL expires
    TEXT csrf_hash
  }
  account_tokens {
    TEXT account_id PK
    TEXT purpose PK
    TEXT token_hash UK
    REAL expires
    REAL consumed_at
  }
  account_mail {
    TEXT account_id PK
    TEXT purpose PK
    TEXT status
    REAL next_attempt
    TEXT lease_id
  }
  account_limits {
    TEXT key PK
    REAL started
    INTEGER attempts
  }
  login_attempts {
    TEXT key PK
    REAL started
    INTEGER attempts
  }
  auth_meta {
    TEXT key PK
    TEXT value
  }
  achievement_catalog {
    TEXT id PK
    INTEGER catalog_version
    TEXT category
    TEXT criterion
    INTEGER threshold
  }
  achievement_awards {
    TEXT account_id PK
    TEXT achievement_id PK
    INTEGER catalog_version
  }
  portrait_catalog {
    TEXT id PK
    INTEGER catalog_version
    TEXT unlock_achievement_id FK
    INTEGER retired
  }
  account_portraits {
    TEXT account_id PK
    TEXT portrait_id PK
    TEXT source_achievement_id FK
  }
  account_portrait_selection {
    TEXT account_id PK
    TEXT portrait_id FK
  }
  entity_runes {
    TEXT entity_key PK
    INTEGER ordinal UK
    TEXT rune UK
  }
```

Profiles are columns on `accounts` (display name, country/city, birth metadata,
publication flags and private-field exceptions); there is no separate profile table.
`account_tokens.account_id` and `account_mail.account_id` reference `accounts.id`
with `ON DELETE CASCADE`; both are short-lived operational state rather than
historical records. Registration code still prunes expired and completed rows.
`auth_meta` currently holds the
one-time bootstrap marker and is also checked by deployment tooling. `entity_runes`
is a global sequence of non-recycled presentation runes keyed by an application
identity such as `player:<id>` or `model:<id>`; it has no foreign keys.

### Local games, players and analysis

```mermaid
erDiagram
  accounts |o--o{ games : "owns account games"
  accounts |o--o{ players : "may own historical players"
  games ||--o{ game_analysis : "position reports"
  games ||--o| game_analytics : "advisor preferences"
  games ||--o{ advisor_analysis : "revision reports"
  accounts ||--o{ replay_analysis_completions : "analysis milestone"

  games {
    TEXT id PK
    INTEGER version
    TEXT created_at
    TEXT data
    TEXT owner_account_id FK
    TEXT category
  }
  players {
    TEXT id PK
    TEXT name
    TEXT deleted_at
    TEXT owner_account_id FK
  }
  game_analysis {
    TEXT game_id PK
    TEXT position_key PK
    TEXT data
  }
  game_analytics {
    TEXT game_id PK
    TEXT data
  }
  advisor_analysis {
    TEXT game_id PK
    TEXT position_key PK
    INTEGER revision PK
    TEXT data
  }
  replay_analysis_completions {
    TEXT account_id PK
    TEXT category PK
    TEXT game_id PK
  }
```

`games.data` is the authoritative serialized game (ruleset/version, mode, seats,
initial state, move history, cursor, seed, terminal record and related settings).
`games.version` is the optimistic write guard and the JSON `version` is kept in step.
`category` is `account-single-player` or `local` for stored rows; `online` is a
projection of `online_games`, not a `games` row. `players` is the saved historical
local-player directory; `players.deleted_at` is a soft-delete marker for legacy
players. The seat mapping lives only in `games.data`; the former inert
`game_participants` table was removed in schema 27. Personal statistics and record
projections are derived from these game tables and `player_ratings`; no per-account
statistics summary table is persisted.

Analysis reports are position-keyed JSON. `game_analysis` retains the first report for
a position; `advisor_analysis` adds the advisor revision; `game_analytics` stores
preferences with their own revision. `replay_analysis_completions` is an append-only
per-account/category/game milestone ledger.

### Online play and ratings

```mermaid
erDiagram
  accounts ||--o{ online_matches : "creator"
  accounts |o--o{ online_matches : "opponent"
  online_matches ||--o{ online_games : "legs"
  accounts ||--o{ online_games : "creator"
  accounts |o--o{ online_games : "seated player"
  online_games ||--o{ online_moves : "accepted moves"
  online_games ||--o{ online_results : "result revisions"
  accounts |o--o{ online_results : "abandoned account"
  online_results |o--o| online_results : "supersedes previous revision"
  online_games ||--o{ online_game_start_ratings : "captures start ratings"
  accounts ||--o{ online_game_start_ratings : "start rating"
  online_games ||--o| online_void_audit : "void record"
  accounts ||--o{ online_void_audit : "actor"
  accounts |o--o{ online_gate_audit : "administrator actor"
  online_games ||--o| rating_events : "rated game"
  accounts ||--o{ rating_events : "attacker seat"
  accounts ||--o{ rating_events : "defender seat"
  rating_events ||--o{ rating_applications : "per account"
  accounts ||--o{ rating_applications : "application account"
  accounts ||--o{ rating_applications : "opponent account"
  accounts ||--o{ player_ratings : "current pool rating"

  online_matches {
    TEXT id PK
    TEXT creator_id FK
    TEXT opponent_id FK
    TEXT mode
    TEXT ruleset
  }
  online_games {
    TEXT id PK
    TEXT match_id FK
    INTEGER leg
    TEXT creator_id FK
    TEXT attackers_id FK
    TEXT defenders_id FK
    TEXT status
    INTEGER version
    TEXT position
    INTEGER result_revision FK
  }
  online_moves {
    TEXT game_id PK
    INTEGER ply PK
    INTEGER game_version
  }
  online_results {
    TEXT game_id PK
    INTEGER revision PK
    INTEGER supersedes FK
    TEXT payload
  }
  online_game_start_ratings {
    TEXT game_id PK
    TEXT account_id PK
    REAL rating
  }
  online_void_audit {
    TEXT game_id PK
    TEXT actor_id FK
  }
  online_creation_metrics {
    TEXT reason PK
    INTEGER denials
  }
  online_timeout_gate {
    INTEGER id PK
    INTEGER enabled
    INTEGER version
  }
  online_gate_audit {
    INTEGER version PK
    TEXT actor_id FK
    TEXT source
  }
  rating_events {
    TEXT game_id PK
    TEXT pool
    INTEGER sequence UK
    TEXT state
    INTEGER effective_revision
  }
  rating_applications {
    TEXT game_id PK
    TEXT account_id PK
    TEXT pool
    REAL rating_after
  }
  player_ratings {
    TEXT account_id PK
    TEXT pool PK
    REAL rating
  }
```

`online_moves` is append-only. Its uniqueness is composite: `UNIQUE(game_id, game_version)`, not a globally unique `game_version`. Result
revisions never rewrite the original result; the current revision is selected by
`online_games.result_revision`, with a deferred composite foreign key to
`online_results`. A result row may reference at most one predecessor
(`supersedes IS NULL` for revision 1, otherwise `supersedes = revision - 1`) and
at most one successor; the composite primary key and revision CHECK make the chain
linear, not branching. `rating_events` retains applied/withdrawn history and a monotonic
global sequence; `rating_applications` and `player_ratings` are derived, rebuildable
projections; `rating_events` is the retained mutable rating ledger. `online_creation_metrics`, the timeout gate and gate audit are operational
state, not gameplay authority.

### Player tournaments

```mermaid
erDiagram
  accounts ||--o{ player_tournaments : "creates"
  accounts |o--o{ player_tournaments : "wins officially"
  player_tournaments ||--o{ player_tournament_entrants : "registers"
  accounts ||--o{ player_tournament_entrants : "entrant"
  player_tournaments ||--o{ player_tournament_matches : "bracket"
  player_tournaments ||--o{ player_tournament_audit : "audit"
  accounts |o--o{ player_tournament_audit : "actor"
  player_tournaments ||--o| player_tournament_settlement_queue : "settlement"
  player_tournament_matches ||--o{ player_tournament_legs : "legs"
  online_games ||--o| player_tournament_legs : "played as"
  accounts ||--o{ player_tournament_legs : "attacker/defender seats"
  accounts |o--o{ player_tournament_matches : "participant or winner"

  player_tournaments {
    TEXT id PK
    TEXT status
    TEXT format
    INTEGER version
    TEXT created_by FK
    TEXT official_winner FK
  }
  player_tournament_entrants {
    TEXT tournament_id PK
    TEXT account_id PK
    INTEGER seed
    TEXT status
  }
  player_tournament_matches {
    TEXT id PK
    TEXT tournament_id FK
    TEXT bracket
    INTEGER round
    INTEGER slot
  }
  player_tournament_legs {
    TEXT match_id PK
    INTEGER leg PK
    TEXT game_id UK
    TEXT outcome
  }
  player_tournament_audit {
    INTEGER id PK
    TEXT tournament_id FK
    TEXT actor_id FK
  }
  player_tournament_settlement_queue {
    TEXT tournament_id PK
    INTEGER due_at
    INTEGER attempts
  }
```

`player_tournament_matches.next_winner_match`, `next_loser_match`, `source_a` and
`source_b` are application-managed bracket links; they are not declared foreign keys.
`player_tournament_entrants` has `UNIQUE(tournament_id, seed)`, not a globally unique seed. `player_tournament_legs.game_id` is unique and references `online_games`. Audit and
settlement rows are separate from the public bracket. Settlement queue is the only
declared `ON DELETE CASCADE` child in the schema.

### Leagues

```mermaid
erDiagram
  league_seasons ||--o{ league_games : "owns"
  league_seasons ||--o{ league_standings : "projects"
  league_seasons ||--o{ league_contributions : "derives"
  league_seasons ||--o{ league_achievement_evidence : "evidence"
  league_seasons ||--o{ league_achievement_reconciliation : "reconciles"
  league_seasons ||--o{ league_settlement_queue : "settles"
  league_seasons ||--o| league_rebuild_jobs : "rebuilds"
  online_games ||--o| league_games : "official game"
  accounts ||--o{ league_games : "first/second seats"
  accounts ||--o{ league_requests : "requests"
  league_requests ||--o| league_queue : "active queue"
  accounts ||--o| league_queue : "queues"
  accounts ||--o| league_active_players : "one active game"
  league_games ||--o{ league_active_players : "active"
  accounts ||--o{ league_side_balance : "side balance"
  accounts ||--o{ league_side_pairs : "first/second accounts"
  league_games ||--o{ league_contributions : "result"
  league_games |o--o{ league_requests : "matched game"
  accounts ||--o{ league_contributions : "result"
  accounts ||--o{ league_standings : "standing"
  accounts ||--o{ league_achievement_progress : "peak"
  accounts ||--o{ league_achievement_evidence : "evidence"
  accounts ||--o{ league_achievement_reconciliation : "check"
  league_games ||--o| league_settlement_queue : "pending"
  accounts |o--o{ league_audit : "actor"
  league_seasons |o--o{ league_audit : "season"

  league_seasons {
    TEXT id PK
    INTEGER starts_at
    INTEGER ends_at
    INTEGER revision
  }
  league_settings {
    INTEGER id PK
    INTEGER paused
    INTEGER version
  }
  league_games {
    TEXT game_id PK
    TEXT season_id FK
    TEXT ruleset
    TEXT first_account FK
    TEXT second_account FK
    TEXT state
  }
  league_requests {
    TEXT id PK
    TEXT account_id FK
    TEXT status
    TEXT game_id FK
    TEXT entry_id
  }
  league_queue {
    TEXT account_id PK
    TEXT request_id UK
    TEXT ruleset
    REAL rating
  }
  league_match_cursor {
    TEXT ruleset PK
    TEXT account_id
  }
  league_active_players {
    TEXT account_id PK
    TEXT game_id FK
  }
  league_side_balance {
    TEXT account_id PK
    TEXT ruleset PK
    INTEGER balance
  }
  league_side_pairs {
    TEXT first_account PK
    TEXT second_account PK
    TEXT ruleset PK
    INTEGER first_attacked
  }
  league_contributions {
    TEXT game_id PK
    TEXT account_id PK
    TEXT season_id FK
    INTEGER sequence
    TEXT outcome
  }
  league_standings {
    TEXT season_id PK
    TEXT ruleset PK
    TEXT account_id PK
    INTEGER points
  }
  league_achievement_progress {
    TEXT account_id PK
    TEXT ruleset PK
    INTEGER highest_tier
  }
  league_achievement_evidence {
    TEXT account_id PK
    TEXT season_id PK
    TEXT ruleset PK
    INTEGER generation
  }
  league_achievement_reconciliation {
    TEXT account_id PK
    TEXT season_id PK
    TEXT ruleset PK
    INTEGER due_at
  }
  league_settlement_queue {
    TEXT game_id PK
    INTEGER due_at
    INTEGER attempts
  }
  league_audit {
    INTEGER sequence PK
    TEXT actor_id FK
    TEXT season_id FK
  }
  league_rebuild_jobs {
    TEXT season_id PK
    TEXT stage
    INTEGER attempts
  }
```

`league_games` is the authoritative official-game provenance and requires
`first_account < second_account`. `league_queue.rating` is an indexed discovery copy,
kept in sync with `player_ratings` by triggers; Elo remains authoritative. Standings
and contributions are rebuildable from league provenance and effective rated results.
`league_audit` is append-only; `league_rebuild_jobs` is a durable staged rebuild
cursor. `league_settings` is a single row (`id=1`) controlling administrative pause.

### Training, models, workers and legacy AI tournaments

```mermaid
erDiagram
  jobs {
    TEXT id PK
    TEXT created_at
    TEXT data
  }
  model_history {
    TEXT id PK
    TEXT data
  }
  training_workers {
    TEXT id PK
    TEXT token_hash UK
    TEXT data
  }
  tournaments {
    TEXT id PK
    TEXT created_at
    TEXT data
  }
```

These four entities are deliberately independent: job metadata, deleted/pre-snapshot
model provenance, remote-worker registration and AI-tournament run documents do not
share database foreign keys. Their bytes, job directories and Optuna studies live on
the filesystem and are documented in [Training data](../training-data.md). `jobs.data`
contains status/config/progress/result and is indexed by `json_extract(data,'$.status')`;
`model_history` is metadata only, never model weights; `training_workers.token_hash`
is a hash of the scoped bearer credential. The `tournaments` table stores headless
AI-vs-AI tournament runs; it is not `player_tournaments`.

## Declared foreign keys

This is the complete declared foreign-key inventory from `PRAGMA foreign_key_list`
on a fresh schema. Composite rows are one foreign key with multiple columns, in the
exact order returned by the pragma. `Schema nullability` is the literal
`PRAGMA table_info.notnull` result per child column: `NULL` means SQLite does not
enforce `NOT NULL` for that column, not that the application may omit it. `NULL` on
a TEXT primary key such as `online_games.id` is the SQLite rowid-table PK rule; the
separate `Application requirement` column records the application-level contract.
`Required (PK)` means application inserts always populate the column as part of the
primary key. Conditional application invariants remain in the lifecycle text and are
not inferred by the validator.

| Child column(s) | Parent column(s) | Schema nullability | Application requirement | On delete |
| --- | --- | --- | --- | --- |
| `account_mail.account_id` | `accounts.id` | NOT NULL | Required (PK) | CASCADE |
| `account_portrait_selection.portrait_id` | `portrait_catalog.id` | NOT NULL | Required | NO ACTION |
| `account_portrait_selection.account_id` | `accounts.id` | NULL | Required (PK) | NO ACTION |
| `account_portraits.source_achievement_id` | `achievement_catalog.id` | NULL | Optional | NO ACTION |
| `account_tokens.account_id` | `accounts.id` | NOT NULL | Required (PK) | CASCADE |
| `account_portraits.portrait_id` | `portrait_catalog.id` | NOT NULL | Required (PK) | NO ACTION |
| `account_portraits.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `achievement_awards.achievement_id` | `achievement_catalog.id` | NOT NULL | Required (PK) | NO ACTION |
| `achievement_awards.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `games.owner_account_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `league_achievement_evidence.season_id` | `league_seasons.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_achievement_evidence.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_achievement_progress.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_achievement_reconciliation.season_id` | `league_seasons.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_achievement_reconciliation.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_active_players.game_id` | `league_games.game_id` | NOT NULL | Required | NO ACTION |
| `league_active_players.account_id` | `accounts.id` | NULL | Required (PK) | NO ACTION |
| `league_audit.season_id` | `league_seasons.id` | NULL | Optional | NO ACTION |
| `league_audit.actor_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `league_contributions.season_id` | `league_seasons.id` | NOT NULL | Required | NO ACTION |
| `league_contributions.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_contributions.game_id` | `league_games.game_id` | NOT NULL | Required (PK) | NO ACTION |
| `league_games.second_account` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `league_games.first_account` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `league_games.season_id` | `league_seasons.id` | NOT NULL | Required | NO ACTION |
| `league_games.game_id` | `online_games.id` | NULL | Required (PK) | NO ACTION |
| `league_queue.request_id` | `league_requests.id` | NOT NULL | Required | NO ACTION |
| `league_queue.account_id` | `accounts.id` | NULL | Required (PK) | NO ACTION |
| `league_rebuild_jobs.season_id` | `league_seasons.id` | NULL | Required (PK) | NO ACTION |
| `league_requests.game_id` | `league_games.game_id` | NULL | Optional | NO ACTION |
| `league_requests.account_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `league_settlement_queue.season_id` | `league_seasons.id` | NOT NULL | Required | NO ACTION |
| `league_settlement_queue.game_id` | `league_games.game_id` | NULL | Required (PK) | NO ACTION |
| `league_side_balance.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_side_pairs.second_account` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_side_pairs.first_account` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_standings.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `league_standings.season_id` | `league_seasons.id` | NOT NULL | Required (PK) | NO ACTION |
| `online_game_start_ratings.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `online_game_start_ratings.game_id` | `online_games.id` | NOT NULL | Required (PK) | NO ACTION |
| `online_games.id`, `online_games.result_revision` | `online_results.game_id`, `online_results.revision` | NULL + NULL | Required for completed result; optional before completion | NO ACTION |
| `online_games.defenders_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `online_games.attackers_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `online_games.creator_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `online_games.match_id` | `online_matches.id` | NOT NULL | Required | NO ACTION |
| `online_gate_audit.actor_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `online_matches.opponent_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `online_matches.creator_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `online_moves.game_id` | `online_games.id` | NOT NULL | Required (PK) | NO ACTION |
| `online_results.game_id`, `online_results.supersedes` | `online_results.game_id`, `online_results.revision` | NOT NULL + NULL | game_id required (PK); supersedes optional | NO ACTION |
| `online_results.abandoned_account_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `online_results.game_id` | `online_games.id` | NOT NULL | Required (PK) | NO ACTION |
| `online_void_audit.actor_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `online_void_audit.game_id` | `online_games.id` | NULL | Required (PK) | NO ACTION |
| `player_ratings.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `player_tournament_audit.actor_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournament_audit.tournament_id` | `player_tournaments.id` | NOT NULL | Required | NO ACTION |
| `player_tournament_entrants.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `player_tournament_entrants.tournament_id` | `player_tournaments.id` | NOT NULL | Required (PK) | NO ACTION |
| `player_tournament_legs.defenders_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `player_tournament_legs.attackers_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `player_tournament_legs.game_id` | `online_games.id` | NOT NULL | Required | NO ACTION |
| `player_tournament_legs.match_id` | `player_tournament_matches.id` | NOT NULL | Required (PK) | NO ACTION |
| `player_tournament_matches.loser` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournament_matches.winner` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournament_matches.participant_b` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournament_matches.participant_a` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournament_matches.tournament_id` | `player_tournaments.id` | NOT NULL | Required | NO ACTION |
| `player_tournament_settlement_queue.tournament_id` | `player_tournaments.id` | NULL | Required (PK) | CASCADE |
| `player_tournaments.official_winner` | `accounts.id` | NULL | Optional | NO ACTION |
| `player_tournaments.created_by` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `players.owner_account_id` | `accounts.id` | NULL | Optional | NO ACTION |
| `portrait_catalog.unlock_achievement_id` | `achievement_catalog.id` | NULL | Optional | NO ACTION |
| `rating_applications.opponent_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `rating_applications.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `rating_applications.game_id` | `rating_events.game_id` | NOT NULL | Required (PK) | NO ACTION |
| `rating_events.defenders_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `rating_events.attackers_id` | `accounts.id` | NOT NULL | Required | NO ACTION |
| `rating_events.game_id` | `online_games.id` | NULL | Required (PK) | NO ACTION |
| `replay_analysis_completions.account_id` | `accounts.id` | NOT NULL | Required (PK) | NO ACTION |
| `sessions.account_id` | `accounts.id` | NOT NULL | Required | NO ACTION |

Foreign-key enforcement is connection-dependent; see
[Database overview](README.md#foreign-key-enforcement). The table above is the
complete declared set. The following table lists important relationships that have
no declared foreign key.

## Application-managed associations

These relationships are implemented by store/service code or JSON references, not
by a declared SQLite foreign key. They are included because deleting one side
without the other can leave orphaned or misleading data.

| Child / reference | Parent / target | Relationship | Cleanup or validation |
| --- | --- | --- | --- |
| `account_tokens.account_id` | `accounts.id` | One account to zero/one token per purpose | Account/registration code deletes tokens; no FK. |
| `account_mail.account_id` | `accounts.id` | One account to zero/one mail row per purpose | Account/registration code deletes/prunes mail; no FK. |
| `game_analysis.game_id` | `games.id` | One game to zero/many position reports | `discard_games` deletes reports. |
| `game_analytics.game_id` | `games.id` | One game to zero/one preference row | `discard_games` deletes preferences. |
| `advisor_analysis.game_id` | `games.id` | One game to zero/many revision reports | `discard_games` deletes reports. |
| `league_match_cursor.account_id` | `accounts.id` | Last matched account hint per ruleset | Rebuilt/replaced by matchmaking; no FK. |
| `player_tournament_matches.source_a`, `source_b`, `next_winner_match`, `next_loser_match` | bracket match/seed identifiers | Application bracket links | Validated by bracket generation/settlement; no FK. |
| `games.data` player/model IDs | `players.id`, model registry IDs | JSON references plus resolved display metadata | Historical records may retain names/IDs after a player/model is deleted; no FK. |
| `entity_runes.entity_key` | polymorphic `player:<id>` / `model:<id>` keys | Presentation identity allocation | Rows are not deleted by the target entity lifecycle. |

## Table reference

Columns show the primary key, important foreign keys and the constraints/indexes
that affect safe modification. Full column definitions remain in the migration
source and the live `PRAGMA table_info`; every timestamp-like `BLOB` value is an
integer microsecond/epoch value enforced by `typeof(...)='integer'` checks where
shown.

### Accounts, sessions and access

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `accounts` | Identity, password hash, role/active state and profile publication | `id` | `username` unique `COLLATE NOCASE`; `email` unique; publication flags are `0/1`; `profile_private_fields` is a JSON array. No declared account parent. |
| `sessions` | Opaque login sessions; only token/CSRF hashes retained | `token_hash` | `account_id → accounts.id`; index `session_account`; `expires` bounds validity. |
| `auth_meta` | Small durable authentication metadata | `key` | `bootstrapped` records the one-time initial administrator; no relationships. |
| `login_attempts` | Rate-limit bucket state | `key` | `started, attempts`; cleaned when older than the login window. |
| `account_tokens` | One active verification/reset token per account/purpose | `account_id, purpose` | `account_id → accounts.id ON DELETE CASCADE`; `token_hash` unique; expiry index; `purpose` check. |
| `account_mail` | Durable queued verification/reset mail with lease/retry state | `account_id, purpose` | `account_id → accounts.id ON DELETE CASCADE`; `purpose` check; index `account_mail_due(status,next_attempt)`. |
| `account_limits` | Durable registration/mail/hash/request budgets | `key` | Index `account_limit_expiry(started)`; old buckets are pruned by registration code. |

### Local games, players and analysis

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `games` | Authoritative account/local game record | `id` | `version` optimistic guard; `data` JSON object enforced by `CHECK`; `owner_account_id → accounts.id` nullable for legacy/admin-only rows; `category` is `account-single-player` or `local` enforced by `CHECK`; indexes `games_owner` and `games_category_owner(category,owner_account_id,created_at DESC)`. |
| `players` | Saved historical local-player directory | `id` | `name`, `created_at`, nullable `deleted_at` soft-delete marker; `owner_account_id → accounts.id`; index `players_owner`. |
| `game_analysis` | First retained position analysis report | `game_id, position_key` | `data` JSON object enforced by DB trigger; no declared game FK; cleanup is application-managed in `discard_games`. |
| `game_analytics` | Advisor preferences and revision for a game | `game_id` | `data` JSON object enforced by DB trigger, includes `revision`; no declared game FK. |
| `advisor_analysis` | Advisor report keyed by game/position/revision | `game_id, position_key, revision` | `data` JSON object enforced by DB trigger; `revision` is part of the key. |
| `replay_analysis_completions` | Append-only replay-analysis achievement evidence | `account_id, category, game_id` | `account_id → accounts.id`; immutable update/delete triggers. |
| `entity_runes` | Non-recycled globally unique presentation runes | `entity_key` | `ordinal` unique; `rune` unique; rows are only inserted (no delete path). |

### Progression

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `achievement_catalog` | Code-seeded achievement definitions | `id` | `catalog_version`, `ordinal`, category/criterion/scope/threshold; index `achievement_catalog_order`. Rows are reseeded on startup; client edits are not authoritative. |
| `achievement_awards` | Permanent earned achievements | `account_id, achievement_id` | FKs to `accounts` and `achievement_catalog`; `catalog_version`; append-only update/delete triggers; index `achievement_awards_account`. |
| `portrait_catalog` | Code-seeded portrait definitions and unlock relationship | `id` | Optional `unlock_achievement_id → achievement_catalog.id`; `retired`; unique partial index allows one non-retired default portrait; index `portrait_catalog_order`. |
| `account_portraits` | Permanent portrait entitlements | `account_id, portrait_id` | FKs to accounts/portraits and optional source achievement; append-only update/delete triggers; index `account_portraits_account`. |
| `account_portrait_selection` | Currently selected portrait | `account_id` | FKs to account and portrait; one row per account; mutable selection. |

### Online play

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `online_matches` | Match container for one or two independently versioned legs | `id` | `creator_id, opponent_id → accounts.id`; mode/seat/time-control checks; `rated` 0/1 controls rating eligibility; `UNIQUE(creator_id, creation_request)` is on the child game, not here. Immutable-configuration trigger; index `online_creation_window(creator_id,created_at)`. |
| `online_games` | Authoritative online leg, seat/clock/state record | `id` | `rated_intent` is compatibility-constrained to 0; rating eligibility comes from the match/account policy. FKs to match/accounts; unique `(creator_id,creation_request)` and `(match_id,leg)`; `category='online'`; status/start/result/clock CHECKs; deferred composite FK `(id,result_revision) → online_results(game_id,revision)`; indexes `online_due(deadline,id) WHERE status='active'`, `online_updated`, `online_created`, seat indexes and waiting-creator partial index. Immutable-configuration, transition and clock triggers. |
| `online_moves` | Append-only accepted moves | `game_id, ply` | `game_id → online_games.id`; unique `(game_id,game_version)`; source/target range checks; append-only update/delete triggers. |
| `online_results` | Append-only result revisions and terminal payload | `game_id, revision` | `game_id → online_games.id`; self FK `supersedes`; revision-chain and eligibility checks; payload must be valid JSON; append-only triggers. |
| `online_game_start_ratings` | Activation-time rating snapshot, retained by application convention | `game_id, account_id` | FKs to online game and account; `pool`, rating, captured time; index `online_start_ratings_account`. No append-only trigger; normal code only inserts and pool rebuilds do not rewrite it. |
| `online_creation_metrics` | Coarse admission-denial counters | `reason` | Reasons are `waiting_limit`/`creation_rate`; denials and last timestamps; not gameplay authority. |
| `online_void_audit` | One audit record per voided game | `game_id` | `game_id → online_games.id`; `actor_id → accounts.id`; append-only triggers. |
| `online_timeout_gate` | Single-row timeout-finalization gate | `id` (`CHECK(id=1)`) | `enabled`, monotonic `version`, `updated_at`; toggled by administrators/restore. |
| `online_gate_audit` | Append-only timeout-gate changes | `version` | Optional `actor_id → accounts.id`; source/note checks; append-only triggers. |

### Ratings

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `rating_events` | Durable applied/withdrawn rating event per game | `game_id` | `game_id → online_games.id`; unique `sequence`; `state` applied/withdrawn; effective revision, winner, seats, policy version; index `rating_events_pool(pool,sequence)`. Mutable event state supports rebuilds. |
| `rating_applications` | Per-account calculation for one event | `game_id, account_id` | `game_id → rating_events.game_id`; account/opponent FKs; before/after/delta/expected/score fields; index `rating_applications_account(account_id,pool)`. Rebuilt from events. |
| `player_ratings` | Current running rating per account/pool | `account_id, pool` | `account_id → accounts.id`; rated count/wins/losses/draws, policy version, update time; index `player_ratings_pool(pool,rating DESC)`. Rebuilt from events; triggers copy rating into `league_queue`. |

### Player tournaments

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `player_tournaments` | Tournament configuration, status and official winner | `id` | `created_by → accounts.id`; optional `official_winner → accounts.id`; status-dependent CHECKs; unique per-bracket field is on matches; indexes `status`, `ruleset`, `creator`, due-start and registration indexes. |
| `player_tournament_entrants` | Registered/withdrawn participant and seed | `tournament_id, account_id` | `tournament_id → player_tournaments.id`; `account_id → accounts.id`; unique `(tournament_id,seed)`; withdrawn timestamp consistency; registration index. |
| `player_tournament_matches` | Bracket node, participants and links | `id` | `tournament_id → player_tournaments.id`; participant/winner/loser account FKs; unique `(tournament_id,bracket,round,slot)`; status/decided-by checks; next match/slot are application links. |
| `player_tournament_legs` | Played game leg belonging to a match | `match_id, leg` | `match_id → player_tournament_matches.id`; `game_id → online_games.id` unique; attacker/defender account FKs; outcome/settled consistency. |
| `player_tournament_audit` | Append-only administrative/audit trail | `id` | `tournament_id → player_tournaments.id`; optional actor FK; action/note/details checks; append-only triggers; order index. |
| `player_tournament_settlement_queue` | Durable settlement outbox | `tournament_id` | `tournament_id → player_tournaments.id ON DELETE CASCADE`; due time, attempts, last error; due index. |

### Leagues

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `league_seasons` | Season window and policy revision | `id` | `starts_at < ends_at < grace_ends_at`; policy version 1; non-negative revision. |
| `league_settings` | Single-row League pause control | `id` (`CHECK(id=1)`) | `paused` 0/1; monotonic version. |
| `league_games` | Official league provenance for an online game | `game_id` | `game_id → online_games.id`; season/account FKs; ruleset check; `first_account < second_account`; state check; history/rebuild indexes. |
| `league_requests` | Join/cancel/expiry request history | `id` | Account FK; optional `game_id → league_games.game_id`; status/joined/expiry consistency; actor/time, live partial indexes. |
| `league_queue` | Current matchmaking queue entry | `account_id` | `account_id → accounts.id`; `request_id` unique FK; `joined_at < expires_at`; opponent fields paired; pool/rating/age/expiry indexes. Rating copy is trigger-synchronized. |
| `league_match_cursor` | Per-ruleset persistent pair cursor | `ruleset` | `joined_at`, `account_id`; application-managed cursor, no account FK. |
| `league_active_players` | One currently reserved league game per account | `account_id` | Account FK; `game_id → league_games.game_id`; index `league_active_game`. |
| `league_side_balance` | Side assignment balance counter | `account_id, ruleset` | Account FK; integer balance. |
| `league_side_pairs` | Recent pair/side history | `first_account, second_account, ruleset` | Account FKs; `first_attacked` 0/1; `first_account < second_account`. |
| `league_contributions` | Effective game contribution to a season | `game_id, account_id` | FKs to league game/account/season; unique `(season_id,ruleset,account_id,sequence)`; outcome check. Rebuilt from league provenance. |
| `league_standings` | Season/ruleset/account projection | `season_id, ruleset, account_id` | Season/account FKs; non-negative counters; sequence/tier change consistency; qualified and account indexes. Rebuilt from contributions. |
| `league_achievement_progress` | Permanent per-ruleset peak tier | `account_id, ruleset` | Account FK; `highest_tier` 1–5; not revoked by later corrections. |
| `league_achievement_evidence` | Recorded evidence generation per account/season/ruleset | `account_id, season_id, ruleset` | Account/season FKs; non-negative generation. |
| `league_achievement_reconciliation` | Durable reconciliation cursor/retry state | `account_id, season_id, ruleset` | Account/season FKs; candidate/progress tier checks; cursor/standing fields; due and season indexes; tier triggers. |
| `league_settlement_queue` | Durable league settlement outbox | `game_id` | `game_id → league_games.game_id`; season FK; due/attempts/pending; due/season/pending indexes. |
| `league_audit` | Append-only administrator audit | `sequence` autoincrement | Optional actor/season FKs; immutable update/delete triggers; `details` JSON enforced by DB trigger. |
| `league_rebuild_jobs` | Durable staged season rebuild | `season_id` | Season FK; stage/attempt/cursor fields; due index. |

### Training, models, workers and legacy AI tournaments

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `jobs` | Training/optimization job metadata and retained progress/result document | `id` | `created_at`; `data` JSON object enforced by DB trigger; index `jobs_status` on `json_extract(data,'$.status')`. Filesystem output is separate. |
| `model_history` | Historical model metadata for references after registry deletion/pre-snapshot games | `id` | `data` JSON object enforced by DB trigger; never stores weights; no delete/update path in normal operation. |
| `training_workers` | Remote-worker registration, capabilities and leases | `id` | `token_hash` unique; `data` JSON object enforced by DB trigger; credential hash only. |
| `tournaments` | Headless AI-vs-AI tournament run documents | `id` | `created_at`; `data` JSON object enforced by DB trigger; separate from `player_tournaments`; `delete_tournament` removes only this row. |

## Data integrity and lifecycle

### Data classes

Do not treat every historical-looking row as append-only. The implementation has
five distinct classes:

| Class | Tables / records | Guarantee |
| --- | --- | --- |
| Database-enforced append-only | `online_moves`, `online_results`, `online_void_audit`, `online_gate_audit`, `achievement_awards`, `account_portraits`, `replay_analysis_completions`, `player_tournament_audit`, `league_audit` | `BEFORE UPDATE`/`BEFORE DELETE` triggers abort the operation. This is the `APPEND_ONLY` inventory in `online_migrations.py`. |
| Insert-only/permanent by application convention | `online_game_start_ratings`, `model_history`, `entity_runes` | Normal application code has no update/delete path. No append-only trigger protects these rows; a manual or future code path could change them. Start-rating rows are excluded from pool rebuilds, so they retain activation-time values in normal operation. |
| Mutable authoritative state | `accounts`, `sessions`, `games`, `online_matches`, `online_games`, `player_tournaments`, `league_games`, `league_requests`, `league_queue`, `online_timeout_gate` | Mutable state with transaction, version, status, ownership or guard-trigger checks. Online configuration/transition triggers constrain specific columns, not every update. |
| Rebuildable projections/calculation records | `rating_applications`, `player_ratings`, `league_contributions`, `league_standings` | Rebuilt from authoritative events/provenance by rating pools and League rebuilds; deletion/reinsertion is expected. `rating_events` is the retained, mutable rating ledger (applied/withdrawn state and effective revision) from which applications are derived. |
| Operational queues, cursors, counters and recovery state | `account_mail`, `account_limits`, `login_attempts`, `online_creation_metrics`, `player_tournament_settlement_queue`, `league_match_cursor`, `league_active_players`, `league_settlement_queue`, `league_achievement_evidence`, `league_achievement_reconciliation`, `league_rebuild_jobs`, `jobs`, `training_workers` | Bounded/retryable operational state. Some tables also have historical meaning (for example settlement attempts); absence of a row is not proof that related authoritative work completed. |

### Enforced by SQLite

- Primary keys, unique constraints and `CHECK` expressions listed above.
- Append-only triggers on accepted online moves/results, online void/gate audit,
  achievement awards, portrait entitlements, replay-analysis completions,
  player-tournament audit and league audit.
- Online transition/configuration/clock triggers and League rating-copy triggers.
- `online_results` revision chain and deferred current-result relationship; result
  payload/position JSON validity checks.
- Foreign keys on every application connection, including `account_tokens` and
  `account_mail` to `accounts` with `ON DELETE CASCADE`.
- `games.category` and `games.data` `CHECK` constraints, plus JSON validity triggers
  on `jobs`, `model_history`, `tournaments`, `training_workers`, `game_analysis`,
  `game_analytics`, `advisor_analysis`, `league_audit` and
  `player_tournament_audit` documents.
- Unique index for the single non-retired default portrait and partial indexes for
  active/due/live rows.

### Enforced by application logic

- Ownership and visibility (`owner_scope`, authenticated principal, seat checks) on
  reads and writes; database FKs do not replace these checks.
- Optimistic versions on `games`, `online_games`, `player_tournaments` and
  League/tournament settlement state.
- Multi-row game/analysis deletion, job/model filesystem coordination, tournament
  bracket linkage, League queue/rebuild ordering and rating idempotency.
- JSON payload shape and semantic rules beyond syntax and the expected top-level
  JSON type enforced by the database.
- No generic account deletion path exists: administrators deactivate or demote an
  account and sessions are removed. Historical account-owned rows remain. Do not
  infer that a missing account row implies deletion.

### Lifecycle rules

- **Account security:** passwords use a memory-hard hash; sessions store only token
  and CSRF hashes; verification/reset tokens store hashes; mail queue rows retain an
  address hash and lease state. Password/role/active changes revoke sessions and
  reset-token state as documented in [Accounts](../accounts.md).
- **Local games:** creation inserts a `games` row; every mutation uses the expected
  version in an immediate transaction; deletion removes the game and its
  `game_analysis`, `game_analytics` and `advisor_analysis` rows in the same
  transaction. Seat information remains in `games.data`; there is no separate
  participant table to clean.
- **Online games:** moves/results/audit are append-only; corrections create result
  revisions and voids create audit records rather than deleting history. Timeout
  finalization is gated by `online_timeout_gate`; restore pauses it with an audit
  entry. There is no application delete path for accepted online authority.
- **Ratings:** a first eligible result inserts an applied `rating_events` row at the
  next sequence, with its applications and running ratings. A repeated effective
  revision is idempotent. An eligible correction updates that same event (retaining
  its sequence position) and rebuilds the affected pool. An applied event is
  withdrawn when the effective result becomes ineligible; if eligibility is later
  restored, the same event can become applied again and the pool is rebuilt. The
  event sequence is not reissued. `rating_applications` and `player_ratings` are
  rebuildable projections; start-rating snapshots are insert-only by application
  convention and are not rewritten by normal pool rebuilds, but no database trigger
  enforces that rule. Detailed policy remains in [Rating authority](../rating-authority.md).
- **Progression:** catalogs are reseeded from code on startup; awards/entitlements
  are permanent and idempotent. Later corrections affect future milestones only.
  League peak progress is permanent; reconciliation evidence/cursors are durable.
- **Player tournaments:** entrants/matches/legs are durable; audit is append-only;
  settlement is a durable outbox. Cancel/rebuild retains history unless a reviewed
  administrative path explicitly removes derived rows. The same game cannot be
  assigned to two legs (`UNIQUE(game_id)`).
- **Leagues:** queue requests/entries are bounded and expiring; active-game mapping
  is one row per account; contributions/standings are projections rebuilt from
  official league games and effective ratings; audit and rebuild jobs survive
  restart. Settlement and reconciliation queues are retried with durable attempts.
- **Training/model/workers:** job metadata is separate from job files; deleting a
  job and deleting a playable model are independent; a deleted model can still leave
  `model_history` provenance for old games/replays. Worker tokens are hashes.
- **Cleanup/retention:** expired sessions/tokens, old rate-limit buckets, completed
  mail rows and expired queue entries are pruned by bounded application sweeps.
  Append-only audit/result history and the rating ledger are not time-pruned. There
  is no general data-retention policy for online authority beyond deployment
  restore/backup.

### Deleting and changing rows safely

1. Determine whether the row is referenced by declared FKs, JSON references or
   application-only relationships. Application connections enable foreign keys;
   offline inspection and repair tools may not.
2. Use an immediate transaction and update/delete dependent rows explicitly unless
   the table has a verified cascade. Do not disable foreign-key enforcement to avoid
   ordering work.
3. Preserve append-only tables; corrections belong in a new revision/audit row.
4. Preserve optimistic versions on gameplay/tournament/League rows.
5. Update the owning domain's tests and the table reference when lifecycle changes.

## Related domain references

- [Game authority](../game-authority.md), [Analysis](../analysis.md) for local-game and analysis payload contracts.
- [Online authority](../online-authority.md), [Rating authority](../rating-authority.md), [League authority](../league-authority.md), [Tournament authority](../tournament-authority.md) and [Progression authority](../progression-authority.md) for domain rules.
- [Accounts](../accounts.md) and [Security](../security.md) for account, session and authorization semantics.
- [Training data](../training-data.md) and [Worker protocol](../worker-protocol.md) for filesystem/checkpoint/worker boundaries.
