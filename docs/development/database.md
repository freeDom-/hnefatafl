# Database architecture and data model

[Development index](README.md) · [Architecture](architecture.md) · [API](api/README.md) · [Installation data root](../installation/installation.md#data-and-configuration) · [Update and recovery](../installation/updating.md) · [Operational account migration](../administration/user-management.md#migration-and-rollback)

This page is the canonical developer reference for Hnefatafl's SQLite database:
engine and connection behaviour, schema versioning, the persisted entities and
their relationships, and the safe workflow for changing them. Operational backup,
update, restore and rollback procedures remain in
[Updating](../installation/updating.md) and
[Installation](../installation/installation.md#data-and-configuration).

The database owns accounts and security state, local/online game records, analysis
attachments, ratings, progression, player tournaments, leagues, training-job
metadata, worker registration and legacy AI-tournament runs. Checkpoints, model
bytes, job output, Optuna study databases and browser-analysis assets are filesystem
data; see [database and filesystem boundaries](#database-and-filesystem-boundaries).

## Database system and architecture

| Topic | Implementation |
| --- | --- |
| Engine | SQLite through Python's standard-library `sqlite3`; no separate database server and no supported PostgreSQL/MySQL alternative |
| Runtime support | Python 3.11+ and its bundled SQLite build. The schema uses WAL, JSON1 functions, partial indexes, triggers and `PRAGMA user_version` |
| Access layer | Raw parameterized SQL in `hnefatafl/storage.py` and domain modules; no ORM and no model-mapping layer |
| Primary database | `$HNEFATAFL_DATA_DIR/hnefatafl.sqlite3`, with SQLite `-wal` and `-shm` sidecars |
| Default data root | `./data`; production installation uses `/var/lib/hnefatafl` |
| Other SQLite files | One Optuna `study.sqlite3` inside its owning job directory; these are extracted/validated as job archives, not migrated by the application schema |
| Schema version | `PRAGMA user_version = 26`, also exposed as `hnefatafl.storage.SCHEMA_VERSION` (defined in `hnefatafl/online_migrations.py`) |
| Configuration | `HNEFATAFL_DATA_DIR` selects the data root. There is no database-host, port, username or password setting |
| Emergency writer wait | `SQLITE_BUSY_MS = 15_000` in `hnefatafl/storage.py`; not an environment setting |
| Online writer lease pool | At most four idle reusable connections (`MAX_IDLE_ONLINE_WRITERS`) |
| Deployment topology | One API process owns the database. Docker is not a supported first-party deployment; SQLite is a local-file database, not a network database service |

The application deliberately stores variable domain documents as JSON in a small
number of columns (`games.data`, `jobs.data`, `tournaments.data`,
`training_workers.data`, analysis payloads) while promoting fields needed for
identity, ownership, status, ordering, uniqueness and integrity into typed columns.
This keeps ruleset/search payloads compatible across additive changes without an ORM,
but it means JSON properties are not generally queryable/constrained unless the
schema explicitly adds a generated expression, index or `CHECK`.

### Connection and transaction lifecycle

`Store.connection()` is the single connection context manager. On normal exit it
commits; on an exception it rolls back and re-raises. A general-purpose lease opens a
fresh connection, sets `sqlite3.Row` and the `public_account_name` SQL function, and
closes the connection afterwards.

Online gameplay uses `reuse_writer=True`: the connection is leased from a bounded
idle pool, `PRAGMA foreign_keys=ON` and the busy timeout are applied on every lease,
and the connection returns to the pool only after a clean commit with no open
transaction. The pool is invalidated when the database file identity changes (for
example, after a restore), and the API lifespan opens/closes it. Critical multi-step
mutations use explicit `BEGIN IMMEDIATE` transactions so a read-then-write sequence
cannot race another writer. Helpers that compose inside an existing transaction
accept an existing connection rather than nesting transactions.

### Concurrency and locking

- WAL mode allows readers while one writer commits. SQLite still allows only one
  writer at a time, and the busy timeout bounds contention.
- `BEGIN IMMEDIATE` is used for schema changes, moves, analysis admission, deletes,
  ratings, tournament/league transitions and other multi-row mutations. Optimistic
  `version` columns provide a second guard for stale clients; a mismatched expected
  version raises `ConflictError` instead of overwriting newer state.
- The supported deployment is the documented single-API-worker topology. The
  database file and its WAL sidecars must be backed up together; copying only the
  main file while writers are active is not consistent. See
  [Backup and recovery](training-data.md#backup-and-recovery).
- There is no cross-process application lock in the database layer. Deployment
  stops writers before snapshots, migrations and replacement; see
  [deployment locks and journals](deployment.md#locks-journals-and-activation).

### Foreign-key enforcement

Foreign-key declarations below document intended relationships, but SQLite enables
foreign-key enforcement per connection and defaults it off. `Store` enables it only
for `reuse_writer=True` connections (the online writer path). General
`Store.connection()` leases used by most account, game, analysis, training,
progression, tournament and league code do **not** run `PRAGMA foreign_keys=ON`.

Consequences:

- Online/league paths that use the online writer receive database-enforced parent
  checks and the single `ON DELETE CASCADE` in `player_tournament_settlement_queue`.
- Other paths rely on application ownership, transaction ordering and explicit
  cleanup; declared foreign keys on those tables are not a universal runtime
  guarantee.
- This inconsistency is recorded as a finding in
  [Database findings](#database-findings) and must be considered when deleting rows
  or adding relationships. The documentation describes the implementation, not an
  intended stronger guarantee.

### Architectural limitations

- SQLite permits one writer at a time. The implementation is sized for the supported
  single-API-worker deployment, not horizontal write scaling or a shared network
  filesystem.
- JSON documents keep rules/search payloads flexible, but arbitrary JSON properties
  are not indexed or constrained; high-volume lookups need an explicit expression
  index and validated fields.
- Append-only online/audit/rating history grows with play. There is no automatic
  archival or retention policy for authoritative online results.
- There is no general account hard-delete/anonymization path. Deactivation preserves
  historical ownership and references.
- Database foreign keys are not uniformly enforced; see
  [Foreign-key enforcement](#foreign-key-enforcement) and
  [Database findings](#database-findings).

### Database and filesystem boundaries

| Data | Location | Authority |
| --- | --- | --- |
| Accounts, sessions, tokens, games, analysis, online play, ratings, progression, player tournaments, leagues, job/worker metadata | `hnefatafl.sqlite3` | Database |
| Active playable model registry | `models/index.json` plus `models/<model-id>.pt` | Filesystem, validated by `ModelRegistry` |
| Training job configuration/progress/result/logs/heartbeats/checkpoints | `jobs/<job-id>/` | Filesystem, with a `jobs` metadata row in SQLite |
| Optuna study | `jobs/<job-id>/study.sqlite3` | Job-owned external SQLite schema, validated on export/import |
| Player-tournament/AI-tournament result files and retained tournament output | `tournaments/` | Filesystem; the legacy `tournaments` table stores AI-run metadata |
| Browser runtime/model caches and staged analysis artifacts | `browser_runtime/`, `browser_models/` | Filesystem plus browser storage; not application database tables |
| Ruleset Markdown | `docs/rules/` | Versioned runtime assets, never database rows |

Deleting a job, model or game does not automatically delete unrelated filesystem
artifacts. The deletion paths coordinate database state and owned directories
transactionally where documented; model and job lifetimes are independent.

## Data model

The entity diagrams use actual table names and show declared/application
relationships. Cardinality is read left-to-right: `||` = exactly one, `|o` = zero or
one, `}o` = zero or many. Because general connections do not enforce foreign keys,
diagrams describe the implemented schema contract; the application and tests enforce
the remaining integrity.

### Domain map

| Domain | Tables | Canonical behaviour |
| --- | --- | --- |
| Accounts, sessions and access | `accounts`, `sessions`, `auth_meta`, `login_attempts`, `account_tokens`, `account_mail`, `account_limits`, `game_participants` | [Accounts](accounts.md), [Security](security.md) |
| Local play, players and analysis | `games`, `players`, `game_analysis`, `game_analytics`, `advisor_analysis`, `replay_analysis_completions` | [Game authority](game-authority.md), [Analysis](analysis.md) |
| Progression | `achievement_catalog`, `achievement_awards`, `portrait_catalog`, `account_portraits`, `account_portrait_selection` | [Progression authority](progression-authority.md) |
| Online play | `online_matches`, `online_games`, `online_moves`, `online_results`, `online_game_start_ratings`, `online_creation_metrics`, `online_void_audit`, `online_timeout_gate`, `online_gate_audit` | [Online authority](online-authority.md) |
| Ratings | `rating_events`, `rating_applications`, `player_ratings` | [Rating authority](rating-authority.md) |
| Player tournaments | `player_tournaments`, `player_tournament_entrants`, `player_tournament_matches`, `player_tournament_legs`, `player_tournament_audit`, `player_tournament_settlement_queue` | [Tournament authority](tournament-authority.md) |
| Leagues | `league_seasons`, `league_settings`, `league_games`, `league_requests`, `league_queue`, `league_match_cursor`, `league_active_players`, `league_side_balance`, `league_side_pairs`, `league_contributions`, `league_standings`, `league_achievement_progress`, `league_achievement_evidence`, `league_achievement_reconciliation`, `league_settlement_queue`, `league_audit`, `league_rebuild_jobs` | [League authority](league-authority.md) |
| Training, models and workers | `jobs`, `model_history`, `training_workers`, `tournaments` | [Training data](training-data.md), [Worker protocol](worker-protocol.md), [AI Testing](ai-testing.md) |
| Cross-domain identity | `entity_runes` | [Persistent identity runes](../game/interface/README.md) |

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
`account_tokens` and `account_mail` have no declared foreign key to `accounts`; their
rows are cleaned by account/registration code. `auth_meta` currently holds the
one-time bootstrap marker and is also checked by deployment tooling. `entity_runes`
is a global sequence of non-recycled presentation runes keyed by an application
identity such as `player:<id>` or `model:<id>`; it has no foreign keys.

### Local games, players and analysis

```mermaid
erDiagram
  accounts |o--o{ games : "owns account games"
  accounts |o--o{ players : "may own historical players"
  games ||--o{ game_participants : "declares seats"
  accounts ||--o{ game_participants : "account seat"
  games ||--o{ game_analysis : "position reports"
  games ||--o{ game_analytics : "advisor preferences"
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
  game_participants {
    TEXT game_id PK
    TEXT side PK
    TEXT account_id FK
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
players. `game_participants` is currently created and declared but has no application
reader or writer; see [Database findings](#database-findings). Personal statistics and
record projections are derived from these game tables and `player_ratings`; no
per-account statistics summary table is persisted.

Analysis reports are position-keyed JSON. `game_analysis` retains the first report for
a position; `advisor_analysis` adds the advisor revision; `game_analytics` stores
preferences with their own revision. `replay_analysis_completions` is an append-only
per-account/category/game milestone ledger.

### Online play and ratings

```mermaid
erDiagram
  accounts ||--o{ online_matches : "creator"
  accounts |o--o{ online_matches : "opponent"
  online_matches ||--o{ online_games : "one or two legs"
  accounts ||--o{ online_games : "creator"
  accounts |o--o{ online_games : "seated player"
  online_games ||--o{ online_moves : "accepted moves"
  online_games ||--o{ online_results : "result revisions"
  online_results |o--o{ online_results : "supersedes"
  online_games ||--o{ online_game_start_ratings : "captures start ratings"
  accounts ||--o{ online_game_start_ratings : "start rating"
  online_games ||--o| online_void_audit : "void record"
  accounts ||--o{ online_void_audit : "actor"
  accounts |o--o{ online_gate_audit : "administrator actor"
  online_games ||--o| rating_events : "rated game"
  rating_events ||--o{ rating_applications : "per account"
  accounts ||--o{ rating_applications : "application"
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
    INTEGER game_version UK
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

`online_moves` is append-only and uniquely ties a game version to a ply. Result
revisions never rewrite the original result; the current revision is selected by
`online_games.result_revision`, with a deferred composite foreign key to
`online_results`. `rating_events` retains applied/withdrawn history and a monotonic
global sequence; `rating_applications` and `player_ratings` are derived, rebuildable
ledgers. `online_creation_metrics`, the timeout gate and gate audit are operational
state, not gameplay authority.

### Player tournaments

```mermaid
erDiagram
  accounts ||--o{ player_tournaments : "creates"
  accounts ||--o{ player_tournaments : "wins officially"
  player_tournaments ||--o{ player_tournament_entrants : "registers"
  accounts ||--o{ player_tournament_entrants : "entrant"
  player_tournaments ||--o{ player_tournament_matches : "bracket"
  player_tournaments ||--o{ player_tournament_audit : "audit"
  accounts |o--o{ player_tournament_audit : "actor"
  player_tournaments ||--o| player_tournament_settlement_queue : "settlement"
  player_tournament_matches ||--o{ player_tournament_legs : "legs"
  online_games ||--o{ player_tournament_legs : "played as"
  accounts ||--o{ player_tournament_legs : "seats"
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
    INTEGER seed UK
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
`player_tournament_legs.game_id` is unique and references `online_games`. Audit and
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
  league_seasons ||--o{ league_rebuild_jobs : "rebuilds"
  online_games ||--o| league_games : "official game"
  accounts ||--o{ league_games : "two seats"
  accounts ||--o{ league_requests : "requests"
  league_requests ||--o| league_queue : "active queue"
  accounts ||--o{ league_queue : "queues"
  accounts ||--o{ league_active_players : "one active game"
  league_games ||--o{ league_active_players : "active"
  accounts ||--o{ league_side_balance : "side balance"
  accounts ||--o{ league_side_pairs : "pair history"
  league_games ||--o{ league_contributions : "result"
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
the filesystem and are documented in [Training data](training-data.md). `jobs.data`
contains status/config/progress/result and is indexed by `json_extract(data,'$.status')`;
`model_history` is metadata only, never model weights; `training_workers.token_hash`
is a hash of the scoped bearer credential. The `tournaments` table stores headless
AI-vs-AI tournament runs; it is not `player_tournaments`.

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
| `account_tokens` | One active verification/reset token per account/purpose | `account_id, purpose` | `token_hash` unique; expiry index; `purpose` check; no declared account FK. |
| `account_mail` | Durable queued verification/reset mail with lease/retry state | `account_id, purpose` | `purpose` check; index `account_mail_due(status,next_attempt)`; no declared account FK. |
| `account_limits` | Durable registration/mail/hash/request budgets | `key` | Index `account_limit_expiry(started)`; old buckets are pruned by registration code. |
| `game_participants` | Declared local-game seat mapping | `game_id, side` | `game_id → games.id`; `account_id → accounts.id`; currently no application reader/writer. |

### Local games, players and analysis

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `games` | Authoritative account/local game record | `id` | `version` optimistic guard; `data` JSON; `owner_account_id → accounts.id` nullable for legacy/admin-only rows; `category` is `account-single-player` or `local` in stored rows; indexes `games_owner` and `games_category_owner(category,owner_account_id,created_at DESC)`. |
| `players` | Saved historical local-player directory | `id` | `name`, `created_at`, nullable `deleted_at` soft-delete marker; `owner_account_id → accounts.id`; index `players_owner`. |
| `game_analysis` | First retained position analysis report | `game_id, position_key` | `data` JSON; no declared game FK; cleanup is application-managed in `discard_games`. |
| `game_analytics` | Advisor preferences and revision for a game | `game_id` | `data` JSON includes `revision`; no declared game FK. |
| `advisor_analysis` | Advisor report keyed by game/position/revision | `game_id, position_key, revision` | `data` JSON; `revision` is part of the key. |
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
| `online_game_start_ratings` | Immutable rating snapshot at activation | `game_id, account_id` | FKs to online game and account; `pool`, rating, captured time; index `online_start_ratings_account`. |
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
| `league_audit` | Append-only administrator audit | `sequence` autoincrement | Optional actor/season FKs; immutable update/delete triggers. |
| `league_rebuild_jobs` | Durable staged season rebuild | `season_id` | Season FK; stage/attempt/cursor fields; due index. |

### Training, models, workers and legacy AI tournaments

| Table | Purpose | Primary key | Relationships and notable constraints |
| --- | --- | --- | --- |
| `jobs` | Training/optimization job metadata and retained progress/result document | `id` | `created_at`; `data` JSON; index `jobs_status` on `json_extract(data,'$.status')`. Filesystem output is separate. |
| `model_history` | Historical model metadata for references after registry deletion/pre-snapshot games | `id` | `data` JSON only; never stores weights; no delete/update path in normal operation. |
| `training_workers` | Remote-worker registration, capabilities and leases | `id` | `token_hash` unique; `data` JSON; credential hash only. |
| `tournaments` | Headless AI-vs-AI tournament run documents | `id` | `created_at`; `data` JSON; separate from `player_tournaments`; `delete_tournament` removes only this row. |

## Data integrity and lifecycle

### Enforced by SQLite

- Primary keys, unique constraints and `CHECK` expressions listed above.
- Append-only triggers on accepted online moves/results, online void/gate audit,
  achievement awards, portrait entitlements, replay-analysis completions,
  player-tournament audit and league audit.
- Online transition/configuration/clock triggers and League rating-copy triggers.
- `online_results` revision chain and deferred current-result relationship; result
  payload/position JSON validity checks.
- Unique index for the single non-retired default portrait and partial indexes for
  active/due/live rows.

### Enforced by application logic

- Ownership and visibility (`owner_scope`, authenticated principal, seat checks) on
  reads and writes; database FKs do not replace these checks.
- Optimistic versions on `games`, `online_games`, `player_tournaments` and
  League/tournament settlement state.
- Multi-row game/analysis deletion, job/model filesystem coordination, tournament
  bracket linkage, League queue/rebuild ordering and rating idempotency.
- JSON payload shape and semantic rules; only selected JSON fields have database
  `json_valid`/expression checks.
- No generic account deletion path exists: administrators deactivate or demote an
  account and sessions are removed. Historical account-owned rows remain. Do not
  infer that a missing account row implies deletion.

### Lifecycle rules

- **Account security:** passwords use a memory-hard hash; sessions store only token
  and CSRF hashes; verification/reset tokens store hashes; mail queue rows retain an
  address hash and lease state. Password/role/active changes revoke sessions and
  reset-token state as documented in [Accounts](accounts.md).
- **Local games:** creation inserts a `games` row; every mutation uses the expected
  version in an immediate transaction; deletion removes the game and its
  `game_analysis`, `game_analytics` and `advisor_analysis` rows in the same
  transaction. `game_participants` is not cleaned by that path because nothing
  currently writes it.
- **Online games:** moves/results/audit are append-only; corrections create result
  revisions and voids create audit records rather than deleting history. Timeout
  finalization is gated by `online_timeout_gate`; restore pauses it with an audit
  entry. There is no application delete path for accepted online authority.
- **Ratings:** result revisions write rating events/applications/running ratings in
  one transaction. A correction/void marks the event withdrawn, retains its sequence,
  and rebuilds the affected pool by replaying applied events. `rating_applications`
  and `player_ratings` can be reconstructed; start-rating snapshots are immutable.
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
  Append-only audit/result/rating history is not time-pruned. There is no general
  data-retention policy for online authority beyond deployment restore/backup.

### Deleting and changing rows safely

1. Determine whether the row is referenced by declared FKs, JSON references or
   application-only relationships. Do not assume `PRAGMA foreign_keys` is on.
2. Use an immediate transaction and update/delete dependent rows explicitly unless
   the table has a verified cascade and the connection has foreign keys enabled.
3. Preserve append-only tables; corrections belong in a new revision/audit row.
4. Preserve optimistic versions on gameplay/tournament/League rows.
5. Update the owning domain's tests and the table reference when lifecycle changes.

## Schema management and migrations

### Initialization and upgrade

`create_app()` constructs `Store($HNEFATAFL_DATA_DIR/hnefatafl.sqlite3)` during
application startup. A new `Store`:

1. Creates the data root and opens the database.
2. Enables WAL and creates the original base tables (`games`, `players`, `jobs`,
   `model_history`).
3. Enters an immediate transaction, refuses a `PRAGMA user_version` newer than
   `SCHEMA_VERSION` (26), applies additive base tables/indexes/columns, then runs
   `migrate_accounts`, `migrate_online`, `migrate_leagues` (inside online
   migration), `migrate_profiles` and `migrate_league_recovery`.
4. Seeds achievement/portrait catalogs and applies bounded historical backfills.
5. Writes `PRAGMA user_version=26` last and commits. Any exception rolls the
   schema transaction back; SQLite DDL is transactional. WAL mode itself is a
   persistent database property and is not rolled back.
6. Reserves runes for existing historical players and returns the store.

`python -m hnefatafl.accounts migrate --data-dir <absolute-data-root>` opens the same
`Store`, runs the same migration path and prints the ready schema version. It is
useful for an explicit pre-start migration and uses the same code as service
startup. `check-collisions` is read-only and does not create a missing database.

### During application updates

The updater stops writers, takes its verified pre-deployment snapshot and activates
the target release before the new service starts. The target release's `Store`
performs the schema migration during startup, before routes serve requests. There is
no separate online migration daemon and no server-side database migration service.
Compatibility preflight, snapshot retention and recovery are operational procedures;
follow [Updating](../installation/updating.md), not a hand-written SQL sequence.

### Versioning and compatibility

- `SCHEMA_VERSION=26` is a single global ceiling. Individual migration modules are
  idempotent helpers, not independently versioned databases.
- `CREATE TABLE/INDEX IF NOT EXISTS` and conditional `ALTER TABLE ... ADD COLUMN`
  make repeated startup safe. Some additive indexes were intentionally added without
  a version bump; semantic/schema changes that must block older releases or affect
  restore compatibility require a version bump and updated compatibility tests.
- A database with a newer `user_version` is refused at startup with
  `This database uses a newer unsupported schema`.
- Legacy/current migration fixtures cover schema 8/9 through the current schema in
  `tests/test_account_migrations.py`, `tests/test_online_migrations.py`,
  `tests/test_league_migrations.py`, `tests/test_local_games.py` and
  `tests/test_deployment_cross_version.py`.
- Automatic restore retains authoritative online/league state only when live and
  restored schemas and column sets match exactly (`retain_online_on_restore`).
  It replaces retained tables in child-first order and reinstates append-only
  triggers. Schema mismatch raises `Online schema changed; manual recovery is
  required`. See [Online retention and restore](#online-retention-and-restore).

### Failure and rollback limits

- Migrations are forward-only. There is no down-migration command, automatic
  schema downgrade or portable reverse migration.
- A pre-upgrade snapshot is not automatically a safe downgrade target after a
  successful migration. Deployment preflight refuses replacing a schema-26 live
  database with an older-schema snapshot; manual reviewed recovery is required.
  Operational procedures are in [Updating](../installation/updating.md) and
  [Deployment internals](deployment.md#retention-snapshots-and-schema-authority).
- A failed migration leaves the prior committed schema version and rolls back the
  migration transaction. Restore the matching release/snapshot only after checking
  the live database, journal and snapshot identities; do not force a downgrade.
- Account normalization collisions stop migration before rewriting identities;
  resolve them with the read-only collision report and reviewed plan.

### Online retention and restore

`hnefatafl/online_migrations.py` defines `ONLINE_TABLES` in parent-before-child order,
`APPEND_ONLY` tables with immutable triggers and restore compatibility checks.
`retain_online_on_restore` operates only on a stopped-writer candidate, retains live
authority, verifies matching columns/version, clears retained tables child-first,
inserts them parent-first and then pauses timeout processing with an audit row.
League tables are part of this retained inventory. New authoritative online/league
tables must be added to the appropriate ordered list and to restore tests;
derived/cache tables must not silently become authority.

## Database development and testing

### Source map

| Area | Primary files |
| --- | --- |
| Core store, connection/transaction lifecycle, base tables, game/analysis/job/tournament/worker access | `hnefatafl/storage.py` |
| Global schema version, online/rating/progression/tournament/league migration orchestration, triggers, retained restore | `hnefatafl/online_migrations.py` |
| Account security migration and normalization collision preflight | `hnefatafl/account_migrations.py` |
| Profile columns/publication exceptions | `hnefatafl/profile_migrations.py` |
| League schema and durable recovery tables | `hnefatafl/league_migrations.py`, `hnefatafl/league_recovery_migrations.py` |
| Online lifecycle and writer leases | `hnefatafl/online_core.py` |
| Rating ledger/rebuilds | `hnefatafl/online_ratings.py` |
| Progression catalogs/awards/portraits | `hnefatafl/progression.py` |
| Player tournaments and settlement | `hnefatafl/player_tournaments.py`, `hnefatafl/player_tournament_settlement.py` |
| Leagues, administration and result settlement | `hnefatafl/leagues.py`, `hnefatafl/league_administration.py`, `hnefatafl/league_results.py` |
| Accounts, sessions, registration and profile API | `hnefatafl/auth.py`, `hnefatafl/registration.py`, `hnefatafl/accounts.py`, `hnefatafl/profile_api.py` |
| Jobs, model registry, workers and study DBs | `hnefatafl/job_deletion.py`, `hnefatafl/models.py`, `hnefatafl/remote_training.py`, `hnefatafl/job_studies.py` |

### Local database workflow

```sh
make install
HNEFATAFL_DATA_DIR=/absolute/disposable/data .venv/bin/python -m hnefatafl.accounts migrate \
  --data-dir /absolute/disposable/data
HNEFATAFL_DATA_DIR=/absolute/disposable/data .venv/bin/python -m hnefatafl.accounts init-admin
HNEFATAFL_DATA_DIR=/absolute/disposable/data bash scripts/start.sh
```

The service creates/migrates the database on start. For inspection use the SQLite
CLI against the disposable file (the database is not a network service):

```sh
sqlite3 /absolute/disposable/data/hnefatafl.sqlite3 'PRAGMA user_version;'
sqlite3 /absolute/disposable/data/hnefatafl.sqlite3 '.tables'
sqlite3 /absolute/disposable/data/hnefatafl.sqlite3 '.schema online_games'
sqlite3 /absolute/disposable/data/hnefatafl.sqlite3 \
  "SELECT id,status,version FROM online_games ORDER BY created_at DESC LIMIT 20;"
```

Include `hnefatafl.sqlite3-wal` and `-shm` if copying a live database; stop writers
or use the supported backup path instead. Never point development commands at
production data.

### Adding a table, column, index or relationship

1. Add idempotent DDL to the owning migration function. Do not edit an already
   applied definition in place without a compatibility plan.
2. Add typed columns for identity, ownership, status, ordering/uniqueness and
   values used in queries. Keep large/evolving payloads in validated JSON rather
   than unconstrained visible columns.
3. Declare foreign keys and `ON DELETE` behaviour in the schema **and** implement
   explicit dependent cleanup because general connections do not enforce FKs.
4. Add indexes for every new high-volume lookup/order; use partial indexes for
   active/due/live subsets. Update `ONLINE_TABLES`/`LEAGUE_TABLES` when the table
   belongs to retained authoritative online/league state.
5. Update `APPEND_ONLY` if the table must reject updates/deletes; add the
   corresponding trigger.
6. Bump `SCHEMA_VERSION` when older releases/restores must reject the file; update
   schema compatibility tests and operational schema references. Purely additive
   indexes may follow the existing `IF NOT EXISTS` convention.
7. Update `docs/API_PERMISSIONS.json` only if a route/permission changes (not
   required for internal schema work), and update this page when the data model or
   lifecycle changes.
8. Add tests for fresh creation, a legacy/upgrade fixture, invalid data, dependent
   deletion, restore compatibility and any append-only/trigger semantics.

### Testing migrations and isolation

- Use `tmp_path`/disposable data roots and `Store(path)`/`create_app(path)`; never
  reuse the developer's `data` directory.
- `tests/test_account_migrations.py` builds schema 8 and checks normalization,
  version refusal and preservation.
- `tests/test_online_migrations.py` builds schema 9, checks retained restore,
  append-only/online invariants and current version.
- `tests/test_league_migrations.py` exercises the reviewed League preview layout,
  queue/settlement retries and restore retention.
- `tests/test_local_games.py`, `tests/test_profile.py`, `tests/test_progression.py`,
  `tests/test_ratings.py`, `tests/test_player_tournaments.py`,
  `tests/test_online_core.py` and `tests/test_remote_worker.py` cover domain
  lifecycle, constraints and concurrency.
- Deployment tests stop writers, verify snapshot/database schema compatibility and
  refuse unsafe downgrades. `make deployment-cross-version` runs real pinned
  historical schemas; it is heavyweight and must be run serially per the
  [testing rules](testing.md).
- Browser/API tests use disposable SQLite processes and never production records.
  Use `HNEFATAFL_DATA_DIR` for any manual server/CLI run.
- `tests/historical_fixture.py` builds pinned historical data for cross-version
  checks; `tests/record_fixtures.py` writes through real authenticated/owned APIs
  rather than bypassing route/store contracts.

Focused migration and persistence checks:

```sh
.venv/bin/python -m pytest tests/test_account_migrations.py tests/test_online_migrations.py \
  tests/test_league_migrations.py tests/test_local_games.py tests/test_progression.py \
  tests/test_ratings.py tests/test_player_tournaments.py tests/test_remote_worker.py -q
```

Stop services/child processes afterwards and do not run overlapping heavyweight
suites on a constrained host; use `make check` for the full repository gate and
`make deployment-cross-version` only when its built-frontend/historical-ref
prerequisites are available. See [Testing](testing.md).

### Concurrency, security and review checklist

- Wrap read-then-write mutations in `BEGIN IMMEDIATE` and preserve expected versions.
- Do not add a second writer process or assume SQLite network-file semantics.
- Store only hashes for credentials/tokens; never log passwords, session tokens,
  CSRF tokens, mail lease secrets or private profile fields.
- Keep account ownership checks and JSON validation at the route/service boundary;
  database constraints are a second line of defence, not a replacement.
- Preserve append-only audit/result rows and rune non-recycling.
- Verify backup/restore of the whole data root, not just the main database file,
  after schema changes.

## Database findings

These are observations from validating the current implementation; this
documentation change does not alter application behaviour.

1. **Foreign-key enforcement is connection-dependent.** `PRAGMA foreign_keys=ON` is
   applied only to `reuse_writer=True` online connections. General account, game,
   analysis, training, progression, tournament and League transactions run with
   SQLite's default enforcement disabled. Declared FKs therefore do not uniformly
   protect those paths. Any delete/relationship change must use explicit cleanup and
   tests until enforcement is made consistent.
2. **`game_participants` is currently unused.** It is created with FKs and a
   composite primary key, but no application code reads or writes it, and
   `discard_games` does not clean it. Treat it as declared-but-inactive schema rather
   than a maintained seat-authority table.
3. **`games.category` has no database `CHECK`.** The column is `NOT NULL` with a
   default, but stored values (`account-single-player`, `local`) are constrained only
   by application code; `online` is a read projection, not a stored games category.
4. **Several JSON payloads have no database shape validation.** `games.data`,
   `jobs.data`, `training_workers.data`, `game_analysis.data` and related analysis
   documents rely on application validation; only selected fields (for example
   online position/result payloads) have `json_valid` checks or expression indexes.
5. **Account deletion is not implemented.** Accounts can be deactivated/demoted and
   sessions revoked, but there is no general hard-delete or retention/anonymization
   path. Account-scoped foreign-key cleanup must not be assumed to exist.
6. **Child cleanup for account/token/mail tables is application-managed.** These
   tables have no account FK (or depend on the general FK caveat above), so future
   account lifecycle changes must explicitly clean them.

## Related references

- [Architecture overview](architecture.md) for module and deployment boundaries.
- [Accounts](accounts.md), [Security](security.md) for authentication, profiles and
  authorization semantics.
- [Game authority](game-authority.md), [Analysis](analysis.md) for local game and
  analysis payload/lifecycle contracts.
- [Online authority](online-authority.md), [Rating authority](rating-authority.md),
  [League authority](league-authority.md), [Tournament authority](tournament-authority.md)
  and [Progression authority](progression-authority.md) for domain rules.
- [Training data](training-data.md), [Worker protocol](worker-protocol.md) for
  filesystem/checkpoint/worker boundaries.
- [Installation data root](../installation/installation.md#data-and-configuration),
  [Updating and recovery](../installation/updating.md) and
  [Deployment internals](deployment.md) for operator backup, update, restore and
  rollback procedures.
- [Testing](testing.md) for suite commands and resource limits.
