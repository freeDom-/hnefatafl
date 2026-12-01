# Database migrations and testing

[Development index](../README.md) · [Database overview](README.md) · [Data model](data-model.md) · [Architecture](../architecture.md) · [Updating and recovery](../../installation/updating.md)

This page owns schema initialization, versioning, migration ordering, restore
boundaries, the developer schema-change workflow and database test fixtures.
Operational update/backup/recovery commands remain in [Updating](../../installation/updating.md).

## Schema management and migrations

### Initialization and upgrade

`create_app()` constructs `Store($HNEFATAFL_DATA_DIR/hnefatafl.sqlite3)` during
application startup. A new `Store`:

1. Creates the data root and opens the database.
2. Enables WAL and creates the original base tables (`games`, `players`, `jobs`,
   `model_history`) with `executescript`. This bootstrap DDL and the WAL setting are
   outside the immediate migration transaction described next.
3. Enters an immediate transaction, refuses a `PRAGMA user_version` newer than the application
   `SCHEMA_VERSION` (see [current schema version](README.md#schema-version)), and
   applies additive base tables/indexes/columns.
4. Calls `migrate_accounts` (including its normalization collision preflight),
   then `migrate_online`, then `migrate_profiles`. `migrate_online` calls
   `migrate_leagues`; `migrate_leagues` calls `migrate_league_recovery`. Catalog
   seeding and bounded historical backfills run inside this hierarchy, not as a
   separate migration phase.
5. When `user_version` is older than 27, runs `migrate_database_integrity`: the
   integrity/JSON/category/orphan preflight, narrowly scoped table reconstruction,
   index and trigger recreation, and post-migration verification described below.
6. Writes the current schema version to `PRAGMA user_version` last and commits. Any exception inside the
   versioned migration transaction rolls that transaction back; SQLite DDL is
   transactional. WAL mode itself is a persistent database property and is not
   rolled back, and base bootstrap tables created before the transaction can remain
   without a version advance.
7. In a separate connection after the migration commit, reserves runes for existing
   historical players and returns the store. A failure at this post-commit step does
   not undo the schema migration.

`python -m hnefatafl.accounts migrate --data-dir <absolute-data-root>` opens the same
`Store`, runs the same migration path and prints the ready schema version. It is
useful for an explicit pre-start migration and uses the same code as service
startup. Stop writers and take a consistent data-root backup before running it
manually; the updater performs its own verified pre-deployment snapshot. The
`check-collisions` command is read-only and does not create a missing database.

### During application updates

The updater stops writers, takes its verified pre-deployment snapshot and activates
the target release before the new service starts. The target release's `Store`
performs the schema migration during startup, before routes serve requests. There is
no separate online migration daemon and no server-side database migration service.
Compatibility preflight, snapshot retention and recovery are operational procedures;
follow [Updating](../../installation/updating.md), not a hand-written SQL sequence.

### Schema-27 integrity preflight and reconstruction

Schema 27 enables foreign-key enforcement on every application connection and adds
the constraints that `ALTER TABLE` cannot introduce. The migration in
`hnefatafl/database_integrity.py` is permanently gated on schema 27; a database
already at 27 is not rewritten or rechecked on ordinary startup, and a later global
`SCHEMA_VERSION` increase does not repeat reconstruction or discard later columns.

Validation is split around additive migrations. Before the `jobs_status` expression
index or any historical backfill decodes JSON, the pre-migration stage checks SQLite
JSON1 availability, `PRAGMA integrity_check`, every document column that already
exists, any existing `games.category`, `game_participants` contents, and existing
foreign-key relationships. It only inspects tables/columns present in the older
schema. Account normalization collision checks remain in `migrate_accounts`.

After additive migrations have created the remaining tables, columns and triggers,
the integrity migration runs inside the same immediate transaction. It avoids
repeating the full preflight: JSON validation covers only newly created document
columns, and the final `PRAGMA foreign_key_check`/`PRAGMA integrity_check` remain.
It also checks the `games.category` allowlist after that column exists.

Before any reconstruction it rejects:

- incoming foreign keys that reference `games`, `account_tokens` or `account_mail`
  from outside the obsolete empty `game_participants` table, regardless of their
  delete action. Parent/child identifiers use SQLite's ASCII case-insensitive
  semantics, so quoted or differently capitalized references cannot bypass the
  check; the application-table inventory also treats `_` literally when excluding
  real `sqlite_` internal objects;
- incoming foreign keys or operator triggers on tables used by automatic orphan
  cleanup;
- additional columns, generated columns, defaults, constraints or table options in
  the reconstructed tables;
- operator triggers directly attached to the obsolete `game_participants` table.

The accepted pre-reconstruction layouts are limited to the canonical historical
column/constraint definitions produced by supported application releases. Additional
nullable columns, UNIQUE/CHECK constraints, generated columns, table options and
custom relationships are rejected rather than silently discarded. Operator indexes
directly attached to a rebuilt table are recreated.

It then rebuilds only `games`, `account_tokens` and `account_mail`, preserving primary
keys, values, indexes and foreign-key actions while adding:

- `games.category IN ('account-single-player','local')` and a JSON-object check on
  `games.data`;
- `account_tokens.account_id → accounts.id ON DELETE CASCADE` and
  `account_mail.account_id → accounts.id ON DELETE CASCADE`;
- JSON insert/update triggers for the other mutable document columns and insert-only
  guards for append-only audit tables, preserving their tables and indexes. The
  redundant `games.data` trigger was removed; its table CHECK is authoritative.

The rebuild follows SQLite's supported create/copy/drop/rename sequence. Before it,
every view and trigger is captured in `sqlite_master` creation order and dropped.
All views are recreated first and only then validated as a complete inventory, so
multi-level views succeed even when alphabetical order differs from dependency
order. A view that cannot resolve a retained object is rejected by name. Triggers
are recreated in their original order, preserving the effective order of multiple
triggers on the same table/event. Representative INSERT, UPDATE and DELETE statements
are compiled with `EXPLAIN` to detect missing tables/columns and invalid `UPDATE OF`
columns without executing operator side effects. INSTEAD OF triggers on views use
their corresponding view operation.

Dropping `game_participants` first removes the only canonical child relationship to
`games`. After the rebuild it rechecks row counts, `PRAGMA foreign_key_check` and
`PRAGMA integrity_check`, then compares application-owned table/index/trigger SQL
with the shared canonical definitions: complete `games` CHECKs, all foreign-key
source/target/deletion actions, JSON guard events/WHEN/type/null semantics, indexes
and unconditional append-only triggers. String fragments alone are not accepted as
proof. Canonical comparison is token-based: string literals retain case, whitespace
and escaped quotation semantics; quoted identifiers retain their boundaries; SQL
keywords/identifiers use ASCII case folding. Legitimate SQLite quoting of a
reconstructed table name is the only additional table representation accepted.
Semantically different literals, defaults, constraints or identifiers therefore
cannot pass merely because whitespace or quotes were removed. A failure rolls the
whole transaction back, including data, schema objects and view/trigger recreation.

Diagnostics name tables, columns, record identifiers and allowed values only. They
never include token hashes, addresses, password material or full malformed payloads.
An operator must correct or export the affected rows, restart the service, and verify
the schema version; the [update guide](../../installation/updating.md) describes the
snapshot/recovery boundary.

### Versioning and compatibility

- The application `SCHEMA_VERSION` (see [current schema version](README.md#schema-version))
  is a single global ceiling. Individual migration modules are idempotent helpers,
  not independently versioned databases.
- `CREATE TABLE/INDEX IF NOT EXISTS` and conditional `ALTER TABLE ... ADD COLUMN`
  make repeated startup safe. Some additive indexes were intentionally added without
  a version bump; semantic/schema changes that must block older releases or affect
  restore compatibility require a version bump and updated compatibility tests.
- A database with a newer `user_version` is refused at startup with
  `This database uses a newer unsupported schema`.
- Migration fixtures cover the representative legacy schema 8/9 upgrades in
  `tests/test_account_migrations.py`, `tests/test_online_migrations.py` and
  `tests/test_league_migrations.py`, plus the pinned historical schema 15/20/21
  deployment cases in `tests/test_deployment_cross_version.py`. Domain tests
  (`test_local_games.py`, `test_profile.py`, `test_progression.py`, etc.) verify
  current writes rather than every legacy version.
- `tests/test_database_integrity.py` builds a representative populated schema-26
  database, upgrades it, and compares the result with a fresh installation. It also
  covers orphaned account state, unresolved foreign keys, invalid categories,
  malformed JSON, populated `game_participants`, dependent and multi-level views,
  trigger usability, additional columns/constraints, custom and differently-
  capitalized incoming foreign keys, internal-filter edge cases, canonical SQL
  literal/identifier preservation, unsupported dependencies, preflight ordering,
  failed-migration rollback,
  connection reuse, restore-candidate validation, future-version gating and
  repeated startup. `tests/test_deployment_cross_version.py` additionally builds a
  populated schema-26 database with the pinned 0.43 release source.
- Automatic restore retains authoritative online/league state only when live and
  restored schemas and column sets match exactly (`retain_online_on_restore`).
  It clears retained tables child-first, inserts them parent-first and reinstates
  append-only triggers. Schema mismatch raises `Online schema changed; manual
  recovery is required`. The restore-candidate connection enables verified foreign
  keys, rejects unsafe incoming account relationships/cleanup triggers, defers
  constraints only while replacing account rows in the reviewed order, then runs the
  full candidate validation (`integrity_check`, `foreign_key_check`, JSON/category
  checks and canonical schema guards) before commit. A rejected candidate never
  replaces the live root. See [Online retention and restore](#online-retention-and-restore).

### Failure and rollback limits

- Migrations are forward-only. There is no down-migration command, automatic
  schema downgrade or portable reverse migration.
- A pre-upgrade snapshot is not automatically a safe downgrade target after a
  successful migration. Deployment preflight refuses replacing a current-schema live
  database with an older-schema snapshot; manual reviewed recovery is required.
  Operational procedures are in [Updating](../../installation/updating.md) and
  [Deployment internals](../deployment.md#retention-snapshots-and-schema-authority).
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
derived/cache tables must not silently become authority. `online_creation_metrics`
remains an observability table outside retained authority, but restore mutation
safety includes it because retention/migration updates it separately. Missing
metrics tables in older supported schemas remain tolerated and are recreated with
defaults before live counters are copied.

## Database development and testing

### Source map

| Area | Primary files |
| --- | --- |
| Core store, connection/transaction lifecycle, base tables, game/analysis/job/tournament/worker access | `hnefatafl/storage.py` |
| Connection integrity settings, schema-27 preflight/reconstruction and JSON guards | `hnefatafl/database_integrity.py` |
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

For inspection while the service is stopped, open the database directly. For a
consistent copy, stop writers or use the supported backup/snapshot procedure; do
not independently copy the main database and its `-wal`/`-shm` sidecars while
writers are active. The `-shm` file is transient coordination state, not a durable
backup artifact. A database-consistent backup is still not a complete Hnefatafl
backup: include the full data root (models, checkpoints, jobs, studies and other
persistent files) as documented in [Updating](../../installation/updating.md). Never
point development commands at production data.

### Adding a table, column, index or relationship

1. Add idempotent DDL to the owning migration function. Do not edit an already
   applied definition in place without a compatibility plan.
2. Add typed columns for identity, ownership, status, ordering/uniqueness and
   values used in queries. Keep large/evolving payloads in validated JSON rather
   than unconstrained visible columns.
3. Declare foreign keys and `ON DELETE` behaviour in the schema. Application
   connections enforce them, so a parent cannot be deleted while a child remains;
   implement explicit child-first cleanup or a reviewed cascade.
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
9. If a relationship or value needs a table rebuild, add it to the appropriate schema-gated
   integrity migration, preserve indexes/rows and verify fresh versus migrated
   schema equivalence. Do not disable foreign keys globally to make a test pass.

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
  [testing rules](../testing.md).
- Browser/API tests use disposable SQLite processes and never production records.
  Use `HNEFATAFL_DATA_DIR` for any manual server/CLI run.
- `tests/historical_fixture.py` is a disposable generator run with the pinned
  historical source. It creates a schema-15 installation using historical
  `Store`/`Auth` code and upgrades it with historical code for schemas 20/21; it is
  not normal API-flow coverage.
- `tests/record_fixtures.py` seeds historical player/game rows directly through
  `store.connection()`/`store.create_game()` while a captured principal provides
  ownership, then reads the result through the real owned GET route. It deliberately
  does not create those fixtures through a normal game-creation POST. Tests for
  normal API persistence use authenticated clients and routes instead.

Focused migration and persistence checks:

```sh
.venv/bin/python -m pytest tests/test_account_migrations.py tests/test_online_migrations.py \
  tests/test_league_migrations.py tests/test_local_games.py tests/test_progression.py \
  tests/test_ratings.py tests/test_player_tournaments.py tests/test_remote_worker.py -q
```

Stop services/child processes afterwards and do not run overlapping heavyweight
suites on a constrained host; use `make check` for the full repository gate and
`make deployment-cross-version` only when its built-frontend/historical-ref
prerequisites are available. See [Testing](../testing.md).

The automated validator checks the canonical table inventory, table-reference
primary-key column order, every Mermaid primary-key declaration, declared foreign-key
column order/nullability/deletion action and the single current schema-version
reference. It does not attempt to prove Mermaid cardinalities, prose claims or
application-only conditional invariants; those remain review responsibilities.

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

