# Database system and architecture

[Development index](../README.md) · [Architecture](../architecture.md) · [API](../api/README.md) · [Installation data root](../../installation/installation.md#data-and-configuration) · [Update and recovery](../../installation/updating.md) · [Operational account migration](../../administration/user-management.md#migration-and-rollback)

This page is the canonical developer reference for Hnefatafl's SQLite database:
the engine, connection and transaction behaviour, concurrency, foreign-key
enforcement, persistence boundaries and architectural limitations. The data model,
table reference and ER diagrams are in [Data model](data-model.md); initialization,
migrations, retention and testing are in [Migrations and testing](migrations.md).

## Database system and architecture

| Topic | Implementation |
| --- | --- |
| Engine | SQLite through Python's standard-library `sqlite3`; no separate database server and no supported PostgreSQL/MySQL alternative |
| Runtime support | Python 3.11+ and its bundled SQLite build. The schema uses WAL, JSON1 functions, partial indexes, triggers and `PRAGMA user_version` |
| Access layer | Raw parameterized SQL in `hnefatafl/storage.py` and domain modules; no ORM and no model-mapping layer |
| Primary database | `$HNEFATAFL_DATA_DIR/hnefatafl.sqlite3`, with runtime `-wal`/`-shm` sidecars; a consistent backup is a stopped-writer/supported snapshot, not an independent live-file copy |
| Default data root | `./data`; production installation uses `/var/lib/hnefatafl` |
| Other SQLite files | One Optuna `study.sqlite3` inside its owning job directory; these are extracted/validated as job archives, not migrated by the application schema |
| Schema version | [Current schema version](#schema-version) |
| Configuration | `HNEFATAFL_DATA_DIR` selects the data root. There is no database-host, port, username or password setting |
| Emergency writer wait | `SQLITE_BUSY_MS = 15_000` in `hnefatafl/storage.py`; not an environment setting |
| Online writer lease pool | At most four idle reusable connections (`MAX_IDLE_ONLINE_WRITERS`) |
| Deployment topology | One API process owns the database. Docker is not a supported first-party deployment; SQLite is a local-file database, not a network database service |

### Schema version

Current schema version: `27` (`PRAGMA user_version`; exported as
`hnefatafl.storage.SCHEMA_VERSION` from `hnefatafl/online_migrations.py`). This is
the single current-version reference for the Database subchapter; the
[migration reference](migrations.md) links here rather than repeating it. Historical
schema numbers in Installation/Updating and release notes describe their own
revisions and are intentionally preserved.

The application deliberately stores variable domain documents as JSON in a small
number of columns (`games.data`, `jobs.data`, `tournaments.data`,
`training_workers.data`, analysis payloads) while promoting fields needed for
identity, ownership, status, ordering, uniqueness and integrity into typed columns.
This keeps ruleset/search payloads compatible across additive changes without an ORM.
The database now validates that the main document columns contain a syntactically
valid JSON object (or the documented nullable shape); arbitrary nested properties
remain application-validated and are not generally queryable unless the schema adds
an expression index.

### Connection and transaction lifecycle

`Store.connection()` is the single connection context manager. On normal exit it
commits; on an exception it attempts a rollback and re-raises. Every lease applies
and verifies `PRAGMA foreign_keys=ON` before yielding; a SQLite build that cannot
enable enforcement fails closed. A general-purpose lease opens a fresh connection,
sets `sqlite3.Row` and the `public_account_name` SQL function, and closes the
connection afterwards.

Online gameplay uses `reuse_writer=True`: the connection is leased from a bounded
idle pool, and the foreign-key and busy-timeout settings are reapplied on every
lease.
After a commit, the connection is eligible for the pool. After an exception, it is
eligible only when rollback succeeds, the exception is a non-`sqlite3.Error`
exception, and the connection is not in a transaction with legacy transaction
control. Before reuse, trace/progress/authorizer callbacks are cleared and
`row_factory`/`text_factory` are reset. A connection that fails these checks is
closed instead of pooled. The idle pool is capped at
`MAX_IDLE_ONLINE_WRITERS` (four), is rejected after the database file identity
changes (for example, after a restore), and can be closed explicitly by the API
lifespan. Critical multi-step mutations use explicit `BEGIN IMMEDIATE` transactions
so a read-then-write sequence cannot race another writer. Helpers that compose
inside an existing transaction accept an existing connection rather than nesting
transactions.

The base database file, the `games`/`players`/`jobs`/`model_history` bootstrap DDL
and WAL mode are established before the main migration transaction. Do not describe
initialization as one atomic operation covering every file or PRAGMA; the versioned
migration work itself is transactional and the schema version is published last.

### Concurrency and locking

- WAL mode allows readers while one writer commits. SQLite still allows only one
  writer at a time, and the busy timeout bounds contention.
- `BEGIN IMMEDIATE` is used for schema changes, moves, analysis admission, deletes,
  ratings, tournament/league transitions and other multi-row mutations. Optimistic
  `version` columns provide a second guard for stale clients; a mismatched expected
  version raises `ConflictError` instead of overwriting newer state.
- The supported deployment is the documented single-API-worker topology. A
  consistent backup requires stopped writers or a supported snapshot mechanism
  that captures the database and its WAL state together. Independently copying the
  main file and its sidecars while writers are active is not a reliable backup; the
  `-shm` file is runtime coordination state, not a separately required durable
  artifact. See [Updating](../../installation/updating.md) and
  [Backup and recovery](../training-data.md#backup-and-recovery).
- There is no cross-process application lock in the database layer. Deployment
  stops writers before snapshots, migrations and replacement; see
  [deployment locks and journals](../deployment.md#locks-journals-and-activation).

### Foreign-key enforcement

SQLite enables foreign-key enforcement per connection and defaults it off.
`Store.connection()` applies `PRAGMA foreign_keys=ON` on every fresh lease and on
every reused online writer, then verifies `PRAGMA foreign_keys` reports `1` before
the caller can start a transaction. `hnefatafl/database_integrity.py` owns this
connection contract. Direct read-only inspection, backup scripts and external study
databases are separate tools; application data must go through `Store`.

Consequences:

- Account tokens and queued mail reference `accounts` with `ON DELETE CASCADE`;
  every other declared relationship in the [data model](data-model.md#declared-foreign-keys)
  is enforced with its documented action.
- A mutation that deletes a parent before its children now fails instead of leaving
  an orphan. Application transactions delete children first or rely on a reviewed
  cascade; tests exercise real SQLite enforcement.
- Restore mutation safety inventories incoming relationships using SQLite's
  case-insensitive identifier rules. It covers account/security replacement,
  capability cleanup, every retained online/rating/progression/league/tournament
  table replaced by `retain_online_on_restore`, the separately updated
  `online_creation_metrics` observability counters, and the timeout gate/audit
  writes used by snapshot-only recovery. Canonical triggers are allowed; unsupported
  custom relationships and triggers are rejected before any replacement.
- Schema-27 migration preflight rejects unresolved orphans rather than weakening the
  constraint. Unusable orphaned sessions, verification/reset tokens and queued mail
  are removed deterministically before enforcement is published.
- Automatic restore is the one controlled multi-connection flow. The private
  candidate enables foreign keys, defers checks only while replacing account rows in
  the reviewed order, retains live account/online/league authority, and validates the
  completed candidate before commit. Rejected candidates are rolled back and never
  published.

### Architectural limitations

- SQLite permits one writer at a time. The implementation is sized for the supported
  single-API-worker deployment, not horizontal write scaling or a shared network
  filesystem.
- Foreign-key lookups use existing indexes on the child columns; no speculative
  indexes were added. Measured write overhead is recorded in the pull request for the
  hardening change, not maintained as a permanent benchmark claim here.
- JSON documents keep rules/search payloads flexible. Database constraints validate
  syntax and the expected top-level type, not the application-specific schema of
  nested properties; high-volume lookups still need an explicit expression index.
- Online moves/results and append-only audit history, plus the mutable rating
  ledger, grow with play. There is no automatic archival or retention policy for
  authoritative online results.
- There is no general account hard-delete/anonymization path. Deactivation preserves
  historical ownership and references.
- Account hard deletion is outside the current product scope. The token/mail
  cascades document lifecycle semantics but are not exposed as a deletion feature.

### Performance validation

Measurements compare current `main` (schema 26), the reviewed PR revision
`dc9e071` (schema 27) and the corrected revision on the same temporary ext4
filesystem with SQLite 3.53.1 and Python 3.12.16. This is shared-host comparative
evidence, not a capacity or tail-latency guarantee.

Write workload: 60 game creations, 1,200 growing-history updates (40 moves),
20 completions, 30 jobs with 100 history entries, 30 tournament documents with 100
matches, and 400 concurrent updates over four writers.

| Revision | Game update median | Concurrent updates |
| --- | --- | --- |
| `main` | 11.03 ms | 564 ops/s |
| reviewed `dc9e071` | 11.15 ms | 488 ops/s |
| corrected | 11.30 ms | 496 ops/s |

No lock errors occurred. Corrected migration timings and peak database + WAL/SHM
size, with all row counts preserved:

| Fixture | Rows | Reviewed revision | Corrected | Final DB |
| --- | --- | --- | --- | --- |
| 13.8 MB | 5,000 games / 1,000 jobs / 500 tournaments / 2,000 analysis | 0.45 s, 22.6 MB peak | 0.35 s, 22.6 MB peak | 18.0 MB |
| 54.8 MB | 36,000 games / 3,000 jobs / 500 tournaments / 10,000 analysis | 1.97 s, 117 MB peak | 1.65 s, 117 MB peak | 84.9 MB |
| 98.9 MB | 70,000 games / 5,000 jobs / 500 tournaments / 20,000 analysis | 4.03 s, 220 MB peak | 3.21 s, 220 MB peak | 157.5 MB |

The smaller migration figure is dominated by fixed overhead; larger fixtures show
the reduced duplicate scan work. Peak temporary space is roughly 2.2x the input
database for the largest fixture, so operators should preserve comparable free
space and the verified snapshot.

The existing service-level League benchmark was run with 200 players, 100 historical
games, five samples and two writers. The final run measured mixed common-operation
throughput of 141 ops/s on `main`, 139 ops/s on the reviewed revision and 170 ops/s
on the corrected revision; settlement throughput was 36, 40 and 41 ops/s, and the
small-queue workload reached 87, 76 and 96 pairs/s respectively. Queue and tournament
operations reported no errors or writer timeouts. Repeated runs varied with shared-
host scheduling; the corrected revision does not add verification work to ordinary
request paths.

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

## References

- [Data model, table reference and ER diagrams](data-model.md)
- [Schema management, migrations and database testing](migrations.md)
- [Architecture overview](../architecture.md) for module and deployment boundaries.
- [Core configuration](../../installation/configuration.md#core) for `HNEFATAFL_DATA_DIR`.
- [Accounts](../accounts.md) and [Security](../security.md) for authentication, profiles and authorization semantics.
- [Game authority](../game-authority.md) and [Analysis](../analysis.md) for local game and analysis payload/lifecycle contracts.
- [Online authority](../online-authority.md), [Rating authority](../rating-authority.md), [League authority](../league-authority.md), [Tournament authority](../tournament-authority.md) and [Progression authority](../progression-authority.md) for domain rules.
- [Training data](../training-data.md) and [Worker protocol](../worker-protocol.md) for filesystem/checkpoint/worker boundaries.
- [Installation data root](../../installation/installation.md#data-and-configuration) and [Updating and recovery](../../installation/updating.md) for operator data-root, backup, restore and rollback procedures.
- [Deployment internals](../deployment.md) for updater/transaction/schema-authority implementation.
- [Testing](../testing.md) for full and focused suite commands.
