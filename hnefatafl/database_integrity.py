"""Database integrity enforcement, preflight and hardening migrations.

SQLite enables foreign-key enforcement per connection and defaults it off. The
application therefore configures every connection explicitly and verifies the
pragma took effect before the connection is used.

The versioned hardening migration rebuilds only the tables whose missing
constraints cannot be added by ``ALTER TABLE``. Existing rows are validated
before any destructive work, ephemeral orphaned credentials are removed
deterministically, and semantically ambiguous data blocks the migration with an
actionable diagnostic instead of being guessed or silently discarded.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Iterable

LOGGER = logging.getLogger(__name__)

# This migration is permanently associated with schema 27. A later global schema
# version must not reconstruct these tables again or discard later columns.
INTEGRITY_SCHEMA_VERSION = 27

# Stored ``games.category`` values. Online, league and player-tournament games
# are authoritative ``online_games`` rows with their own constrained category;
# they are not duplicated in ``games``.
GAME_CATEGORIES = ("account-single-player", "local")

# Core relationships verified at migration and restore boundaries.
REQUIRED_FOREIGN_KEYS = (
    ("account_tokens", "account_id", "accounts", "id", "NO ACTION", "CASCADE"),
    ("account_mail", "account_id", "accounts", "id", "NO ACTION", "CASCADE"),
    ("sessions", "account_id", "accounts", "id", "NO ACTION", "NO ACTION"),
    ("games", "owner_account_id", "accounts", "id", "NO ACTION", "NO ACTION"),
    ("online_games", "match_id", "online_matches", "id", "NO ACTION", "NO ACTION"),
    ("online_moves", "game_id", "online_games", "id", "NO ACTION", "NO ACTION"),
    ("online_results", "game_id", "online_games", "id", "NO ACTION", "NO ACTION"),
    ("player_tournament_legs", "game_id", "online_games", "id", "NO ACTION", "NO ACTION"),
    ("league_games", "game_id", "online_games", "id", "NO ACTION", "NO ACTION"),
    ("rating_events", "game_id", "online_games", "id", "NO ACTION", "NO ACTION"),
)

# Tables whose update/delete path is guarded by database triggers. ``online_migrations``
# re-exports this tuple so trigger creation and verification share one source.
APPEND_ONLY_TABLES = (
    "replay_analysis_completions",
    "online_moves",
    "online_results",
    "online_void_audit",
    "online_gate_audit",
    "player_tournament_audit",
    "league_audit",
    "achievement_awards",
    "account_portraits",
)

# JSON document columns. ``(table, column, identifying columns, nullable, types)``
# The identifying columns are used only in diagnostics and never include tokens,
# email addresses or other credentials.
JSON_DOCUMENTS: tuple[tuple[str, str, tuple[str, ...], bool, tuple[str, ...]], ...] = (
    ("games", "data", ("id",), False, ("object",)),
    ("jobs", "data", ("id",), False, ("object",)),
    ("model_history", "data", ("id",), False, ("object",)),
    ("tournaments", "data", ("id",), False, ("object",)),
    ("training_workers", "data", ("id",), False, ("object",)),
    ("game_analysis", "data", ("game_id", "position_key"), False, ("object",)),
    ("game_analytics", "data", ("game_id",), False, ("object",)),
    ("advisor_analysis", "data", ("game_id", "position_key", "revision"), False, ("object",)),
    ("league_audit", "details", ("sequence",), False, ("object", "null")),
    ("player_tournament_audit", "details", ("id",), True, ("object", "null")),
)

# ``games.data`` is enforced by the rebuilt table CHECK. Adding a trigger for the
# same invariant would parse the document twice on every write.
JSON_GUARDED_DOCUMENTS = tuple(document for document in JSON_DOCUMENTS if document[0] != "games")


class DatabaseIntegrityError(ValueError):
    """A migration preflight found data that requires operator resolution."""


def configure_connection(
    connection: sqlite3.Connection, *, wait_ms: int, apply_busy_timeout: bool = True
) -> None:
    """Apply the settings shared by every application connection.

    Foreign keys must be enabled before any transaction starts. The pragma is
    verified rather than assumed; a SQLite build without foreign-key support is a
    fatal deployment problem, not a reason to continue without enforcement.
    Fresh connections receive the same wait through ``sqlite3.connect``; a reused
    pooled writer must be reconfigured on every lease.
    """
    if apply_busy_timeout:
        connection.execute(f"PRAGMA busy_timeout={int(wait_ms)}")
    connection.execute("PRAGMA foreign_keys=ON")
    if connection.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
        raise RuntimeError("SQLite foreign-key enforcement could not be enabled")


def _table_exists(connection: sqlite3.Connection, table: str) -> bool:
    return (
        connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone()
        is not None
    )


def _columns(connection: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}


def _count(connection: sqlite3.Connection, table: str) -> int:
    return int(connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])


def _format_rows(columns: Iterable[str], rows: Iterable[Iterable[object]]) -> str:
    columns = tuple(columns)
    values = []
    for row in rows:
        cells = tuple(row)
        values.append(
            "; ".join(f"{column}={cells[index]!r}" for index, column in enumerate(columns))
        )
    return "; ".join(values) or "(none)"


def _identifiers(connection: sqlite3.Connection, table: str, columns: Iterable[str]) -> str:
    columns = tuple(columns)
    rows = connection.execute(f"SELECT {', '.join(columns)} FROM {table} LIMIT 5").fetchall()
    return _format_rows(columns, rows)


def _require_json1(connection: sqlite3.Connection) -> None:
    try:
        connection.execute("SELECT json_valid('{}')").fetchone()
    except sqlite3.OperationalError as error:
        raise DatabaseIntegrityError(
            "SQLite JSON1 support is required for the hardened schema; upgrade the Python SQLite build"
        ) from error


def _integrity_check(connection: sqlite3.Connection, stage: str) -> None:
    try:
        rows = connection.execute("PRAGMA integrity_check").fetchall()
    except sqlite3.DatabaseError as error:
        raise DatabaseIntegrityError(
            f"SQLite integrity_check could not run {stage}: {error}"
        ) from error
    values = [tuple(row) for row in rows]
    if values != [("ok",)]:
        details = "; ".join(":".join(str(value) for value in row) for row in values[:5])
        raise DatabaseIntegrityError(f"SQLite integrity_check failed {stage}: {details}")


def _foreign_key_violations(connection: sqlite3.Connection) -> list[sqlite3.Row]:
    return connection.execute("PRAGMA foreign_key_check").fetchall()


def _format_foreign_key_violations(rows: list[sqlite3.Row]) -> str:
    details = []
    for row in rows[:10]:
        details.append(f"{row[0]} rowid={row[1]} references missing {row[2]} (fk {row[3]})")
    suffix = f"; {len(rows) - 10} more" if len(rows) > 10 else ""
    return "; ".join(details) + suffix


def _remove_orphaned_ephemeral_rows(connection: sqlite3.Connection) -> dict[str, int]:
    """Remove only unusable short-lived account state.

    Sessions, verification/reset tokens and queued account mail all require a
    live account row to be usable. Their absence from ``accounts`` makes them
    dead credentials or undeliverable work, never historical player data.
    """
    removed: dict[str, int] = {}
    if not _table_exists(connection, "accounts"):
        return removed
    for table in ("sessions", "account_tokens", "account_mail"):
        if not _table_exists(connection, table):
            continue
        cursor = connection.execute(
            f"DELETE FROM {table} WHERE NOT EXISTS ("
            f"SELECT 1 FROM accounts a WHERE a.id={table}.account_id)"
        )
        if cursor.rowcount:
            removed[table] = cursor.rowcount
    return removed


def _log_removed_orphans(removed: dict[str, int]) -> None:
    if removed:
        LOGGER.warning(
            "Removed unusable orphaned account state before enabling enforced foreign keys: %s",
            ", ".join(f"{table}={count}" for table, count in sorted(removed.items())),
        )


def _check_json_documents(connection: sqlite3.Connection) -> None:
    for table, column, identifiers, nullable, expected in JSON_DOCUMENTS:
        if not _table_exists(connection, table) or column not in _columns(connection, table):
            continue
        invalid = connection.execute(
            f"SELECT {', '.join(identifiers)} FROM {table} "
            f"WHERE {column} IS NOT NULL AND json_valid({column})=0 LIMIT 5"
        ).fetchall()
        if invalid:
            keys = _format_rows(identifiers, invalid)
            raise DatabaseIntegrityError(
                f"{table}.{column} contains malformed JSON; repair or preserve the "
                f"affected rows before upgrading. Sample rows: {keys}"
            )
        expected_sql = ", ".join(repr(value) for value in expected)
        wrong_type = connection.execute(
            f"SELECT {', '.join(identifiers)} FROM {table} "
            f"WHERE {column} IS NOT NULL AND json_type({column}) NOT IN ({expected_sql}) LIMIT 5"
        ).fetchall()
        if wrong_type:
            keys = _format_rows(identifiers, wrong_type)
            raise DatabaseIntegrityError(
                f"{table}.{column} must be JSON with type(s) {', '.join(expected)}; "
                f"repair the affected rows before upgrading. Sample rows: {keys}"
            )


def _check_game_categories(connection: sqlite3.Connection, *, required: bool) -> None:
    if not _table_exists(connection, "games"):
        return
    if "category" not in _columns(connection, "games"):
        if required:
            raise DatabaseIntegrityError(
                "games.category is missing; the online migration did not complete"
            )
        return
    allowed = ", ".join(repr(value) for value in GAME_CATEGORIES)
    rows = connection.execute(
        f"SELECT id, category FROM games WHERE category IS NULL OR category NOT IN ({allowed}) LIMIT 5"
    ).fetchall()
    if rows:
        samples = "; ".join(f"id={row[0]!r} category={row[1]!r}" for row in rows)
        raise DatabaseIntegrityError(
            f"games.category contains unsupported values; map or correct them before "
            f"upgrading. Allowed values: {', '.join(GAME_CATEGORIES)}. Sample rows: {samples}"
        )


def _check_game_participants(connection: sqlite3.Connection) -> None:
    if not _table_exists(connection, "game_participants"):
        return
    count = _count(connection, "game_participants")
    if count:
        samples = _identifiers(connection, "game_participants", ("game_id", "side"))
        raise DatabaseIntegrityError(
            f"game_participants contains {count} row(s), but no application version "
            "has ever written that table. Export or reconcile the rows before "
            f"upgrading; the migration will not discard them. Sample rows: {samples}"
        )


def require_foreign_keys(connection: sqlite3.Connection) -> None:
    if connection.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
        raise DatabaseIntegrityError("Foreign-key enforcement is not active")


def integrity_migration_required(connection: sqlite3.Connection) -> bool:
    current = int(connection.execute("PRAGMA user_version").fetchone()[0])
    return current < INTEGRITY_SCHEMA_VERSION


def validate_pre_migration(connection: sqlite3.Connection) -> None:
    """Validate data before any migration operation may depend on it.

    This runs before the expression index over ``jobs.data`` and before historical
    backfills that decode game documents. It only inspects tables and columns that
    already exist, so legitimate older schemas remain upgradable.
    """
    require_foreign_keys(connection)
    _require_json1(connection)
    _integrity_check(connection, "before migration")
    _check_json_documents(connection)
    _check_game_categories(connection, required=False)
    _check_game_participants(connection)
    removed = _remove_orphaned_ephemeral_rows(connection)
    _log_removed_orphans(removed)
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Foreign-key violations must be resolved before upgrading: "
            + _format_foreign_key_violations(violations)
        )


def validate_restore_candidate(connection: sqlite3.Connection, *, target_version: int) -> None:
    """Validate a completed restore candidate before it may replace live data."""
    require_foreign_keys(connection)
    _require_json1(connection)
    version = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if version > target_version:
        raise DatabaseIntegrityError(
            f"Restore candidate schema {version} is newer than this application ({target_version})"
        )
    if version >= 8:
        for table in ("accounts", "games"):
            if not _table_exists(connection, table):
                raise DatabaseIntegrityError(
                    f"Restore candidate schema {version} is missing the required {table} table"
                )
    _integrity_check(connection, "in restore candidate")
    _check_json_documents(connection)
    _check_game_categories(connection, required=False)
    _check_game_participants(connection)
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Restore candidate has foreign-key violations: "
            + _format_foreign_key_violations(violations)
        )
    if version >= INTEGRITY_SCHEMA_VERSION:
        _verify_hardened_schema(connection)


def remove_redundant_json_guards(connection: sqlite3.Connection) -> None:
    """Remove guards superseded by a table CHECK or append-only protection."""
    names = {
        "games_data_json_insert_guard",
        "games_data_json_update_guard",
        *(f"{table}_details_json_update_guard" for table in APPEND_ONLY_TABLES),
    }
    for name in sorted(names):
        if connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?", (name,)
        ).fetchone():
            connection.execute(f"DROP TRIGGER {name}")


def _guard_expression(column: str, nullable: bool, expected: tuple[str, ...]) -> str:
    allowed = ", ".join(repr(value) for value in expected)
    guard = (
        f"CASE WHEN json_valid(NEW.{column}) THEN "
        f"json_type(NEW.{column}) IN ({allowed}) ELSE 0 END = 0"
    )
    if nullable:
        return f"NEW.{column} IS NOT NULL AND ({guard})"
    return guard


def ensure_json_guards(connection: sqlite3.Connection) -> None:
    """Install database-level JSON validity guards for non-table-CHECK columns.

    Append-only tables cannot be updated, so their insert guard is the complete
    invariant; an update guard would never be the deciding constraint.
    """
    for table, column, _identifiers_, nullable, expected in JSON_GUARDED_DOCUMENTS:
        if not _table_exists(connection, table) or column not in _columns(connection, table):
            continue
        actions = ("insert", "update") if table not in APPEND_ONLY_TABLES else ("insert",)
        for action in actions:
            name = f"{table}_{column}_json_{action}_guard"
            when = _guard_expression(column, nullable, expected)
            if action == "update":
                when = f"({when})"
                trigger = f"BEFORE UPDATE OF {column} ON {table}"
            else:
                trigger = f"BEFORE INSERT ON {table}"
            connection.execute(
                f"""CREATE TRIGGER IF NOT EXISTS {name} {trigger}
                    WHEN {when}
                    BEGIN SELECT RAISE(ABORT,'{table}.{column} must contain valid JSON'); END"""
            )


def _additional_indexes(
    connection: sqlite3.Connection, table: str, recreated: set[str]
) -> list[str]:
    """Capture operator indexes on a rebuilt table that are not recreated explicitly."""
    rows = connection.execute(
        "SELECT name,sql FROM sqlite_master "
        "WHERE tbl_name=? AND type='index' AND sql IS NOT NULL ORDER BY name",
        (table,),
    ).fetchall()
    return [
        sql
        for name, sql in rows
        if not name.startswith("sqlite_autoindex_") and name not in recreated
    ]


def _quote_identifier(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _capture_schema_objects(
    connection: sqlite3.Connection,
) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """Capture all views and triggers before reconstruction.

    Dropping and recreating every supported view/trigger avoids unreliable SQL
    substring dependency detection. Definitions on retained tables, views that
    reference a rebuilt table and triggers on other tables that reference it are
    all restored after the table names are authoritative again.
    """
    views = [
        (row[0], row[1])
        for row in connection.execute(
            "SELECT name,sql FROM sqlite_master WHERE type='view' AND sql IS NOT NULL ORDER BY name"
        )
    ]
    triggers = [
        (row[0], row[1])
        for row in connection.execute(
            "SELECT name,sql FROM sqlite_master "
            "WHERE type='trigger' AND sql IS NOT NULL ORDER BY name"
        )
    ]
    return views, triggers


def _drop_schema_objects(
    connection: sqlite3.Connection,
    views: list[tuple[str, str]],
    triggers: list[tuple[str, str]],
) -> None:
    for name, _sql in triggers:
        connection.execute(f"DROP TRIGGER IF EXISTS {_quote_identifier(name)}")
    for name, _sql in views:
        connection.execute(f"DROP VIEW IF EXISTS {_quote_identifier(name)}")


def _restore_schema_objects(
    connection: sqlite3.Connection,
    views: list[tuple[str, str]],
    triggers: list[tuple[str, str]],
) -> None:
    for name, sql in views:
        try:
            connection.execute(sql)
            # A view may be accepted while referencing a table that this migration
            # removed. Compile and resolve it before publication so an unusable
            # operator view is rejected instead of silently retained.
            connection.execute(f"SELECT * FROM {_quote_identifier(name)} LIMIT 0").fetchall()
        except sqlite3.Error as error:
            raise DatabaseIntegrityError(
                f"Cannot preserve usable view {name!r} after table reconstruction: {error}"
            ) from error
    for name, sql in triggers:
        try:
            connection.execute(sql)
        except sqlite3.Error as error:
            raise DatabaseIntegrityError(
                f"Cannot preserve trigger {name!r} after table reconstruction: {error}"
            ) from error


def _rebuild_account_tokens(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "account_tokens", {"account_token_expiry"})
    connection.execute(
        """CREATE TABLE account_tokens_integrity_new (
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
            token_hash TEXT NOT NULL UNIQUE, email_version INTEGER NOT NULL,
            address_hash TEXT NOT NULL, created_at REAL NOT NULL, expires REAL NOT NULL,
            consumed_at REAL, PRIMARY KEY(account_id,purpose))"""
    )
    connection.execute(
        """INSERT INTO account_tokens_integrity_new
           SELECT account_id,purpose,token_hash,email_version,address_hash,
                  created_at,expires,consumed_at
           FROM account_tokens"""
    )
    connection.execute("DROP TABLE account_tokens")
    connection.execute("ALTER TABLE account_tokens_integrity_new RENAME TO account_tokens")
    connection.execute("CREATE INDEX IF NOT EXISTS account_token_expiry ON account_tokens(expires)")
    for statement in extra:
        connection.execute(statement)


def _rebuild_account_mail(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "account_mail", {"account_mail_due"})
    connection.execute(
        """CREATE TABLE account_mail_integrity_new (
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
            generation TEXT NOT NULL, email_version INTEGER NOT NULL,
            address_hash TEXT NOT NULL, status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL,
            next_attempt REAL NOT NULL, lease_id TEXT, lease_until REAL,
            PRIMARY KEY(account_id,purpose))"""
    )
    connection.execute(
        """INSERT INTO account_mail_integrity_new
           SELECT account_id,purpose,generation,email_version,address_hash,status,
                  attempts,created_at,next_attempt,lease_id,lease_until
           FROM account_mail"""
    )
    connection.execute("DROP TABLE account_mail")
    connection.execute("ALTER TABLE account_mail_integrity_new RENAME TO account_mail")
    connection.execute(
        "CREATE INDEX IF NOT EXISTS account_mail_due ON account_mail(status,next_attempt)"
    )
    for statement in extra:
        connection.execute(statement)


def _rebuild_games(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "games", {"games_owner", "games_category_owner"})
    allowed = ", ".join(repr(value) for value in GAME_CATEGORIES)
    connection.execute(
        f"""CREATE TABLE games_integrity_new (
            id TEXT PRIMARY KEY,
            version INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            data TEXT NOT NULL CHECK(
                CASE WHEN json_valid(data) THEN json_type(data)='object' ELSE 0 END
            ),
            owner_account_id TEXT REFERENCES accounts(id),
            category TEXT NOT NULL DEFAULT 'account-single-player'
                CHECK(category IN ({allowed}))
        )"""
    )
    connection.execute(
        """INSERT INTO games_integrity_new
           SELECT id,version,created_at,data,owner_account_id,category FROM games"""
    )
    connection.execute("DROP TABLE games")
    connection.execute("ALTER TABLE games_integrity_new RENAME TO games")
    connection.execute("CREATE INDEX IF NOT EXISTS games_owner ON games(owner_account_id)")
    connection.execute(
        "CREATE INDEX IF NOT EXISTS games_category_owner "
        "ON games(category,owner_account_id,created_at DESC)"
    )
    for statement in extra:
        connection.execute(statement)


def _require_object(connection: sqlite3.Connection, kind: str, name: str, message: str) -> None:
    if (
        connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type=? AND name=?", (kind, name)
        ).fetchone()
        is None
    ):
        raise DatabaseIntegrityError(message)


def _trigger_sql(connection: sqlite3.Connection, name: str) -> str | None:
    row = connection.execute(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", (name,)
    ).fetchone()
    return row[0] if row else None


def _require_trigger(connection: sqlite3.Connection, name: str, *fragments: str) -> None:
    sql = _trigger_sql(connection, name)
    if sql is None:
        raise DatabaseIntegrityError(f"Required database trigger {name} is missing")
    missing = [fragment for fragment in fragments if fragment not in sql]
    if missing:
        raise DatabaseIntegrityError(
            f"Database trigger {name} does not enforce the expected invariant"
        )


def _verify_hardened_schema(connection: sqlite3.Connection) -> None:
    _require_object(connection, "table", "games", "games table is missing after migration")
    for index in (
        "games_owner",
        "games_category_owner",
        "account_token_expiry",
        "account_mail_due",
    ):
        _require_object(connection, "index", index, f"Required index {index} is missing")
    if _table_exists(connection, "game_participants"):
        raise DatabaseIntegrityError("game_participants was not removed")

    games_sql = connection.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='games'"
    ).fetchone()[0]
    allowed = ", ".join(repr(value) for value in GAME_CATEGORIES)
    required_games_fragments = (
        "json_valid(data)",
        "json_type(data)='object'",
        f"CHECK(category IN ({allowed}))",
    )
    if any(fragment not in games_sql for fragment in required_games_fragments):
        raise DatabaseIntegrityError("games constraints are missing after migration")
    for redundant in ("games_data_json_insert_guard", "games_data_json_update_guard"):
        if _trigger_sql(connection, redundant) is not None:
            raise DatabaseIntegrityError(f"games.data has a redundant JSON guard {redundant}")

    for table, child, parent, parent_column, on_update, on_delete in REQUIRED_FOREIGN_KEYS:
        expected = (child, parent, parent_column, on_update, on_delete)
        actual = {
            (row[3], row[2], row[4], row[5], row[6])
            for row in connection.execute(f"PRAGMA foreign_key_list({table})")
        }
        if expected not in actual:
            raise DatabaseIntegrityError(
                f"{table}.{child} is missing its expected foreign key to "
                f"{parent}.{parent_column} ({on_delete})"
            )

    for table, column, _identifiers_, _nullable, _expected in JSON_GUARDED_DOCUMENTS:
        actions = ("insert", "update") if table not in APPEND_ONLY_TABLES else ("insert",)
        for action in actions:
            _require_trigger(
                connection,
                f"{table}_{column}_json_{action}_guard",
                "json_valid(NEW." + column + ")",
                "json_type(NEW." + column + ")",
                "RAISE(ABORT",
            )

    for table in APPEND_ONLY_TABLES:
        for action in ("update", "delete"):
            _require_trigger(
                connection,
                f"{table}_{action}_immutable",
                f"BEFORE {action.upper()} ON {table}",
                "RAISE(ABORT",
            )


def migrate_database_integrity(connection: sqlite3.Connection) -> None:
    """Validate and harden the schema inside the caller's migration transaction.

    Execution is permanently gated on schema 27, not on the current global
    ``SCHEMA_VERSION``. A later release may add migrations without reconstructing
    these tables or losing columns added afterwards.
    """
    require_foreign_keys(connection)
    remove_redundant_json_guards(connection)

    current = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if current >= INTEGRITY_SCHEMA_VERSION:
        return

    # The pre-migration validation normally runs before additive DDL. Re-run the
    # stage-specific checks here so tables/columns created by those migrations are
    # covered and a direct caller cannot skip validation.
    _integrity_check(connection, "before migration")
    _check_json_documents(connection)
    _check_game_categories(connection, required=True)
    _check_game_participants(connection)
    removed = _remove_orphaned_ephemeral_rows(connection)
    _log_removed_orphans(removed)
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Foreign-key violations must be resolved before upgrading: "
            + _format_foreign_key_violations(violations)
        )

    if _table_exists(connection, "game_participants"):
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='game_participants'"
        ):
            raise DatabaseIntegrityError(
                f"game_participants has operator trigger {row[0]!r}; remove or export it "
                "before the obsolete table can be reconstructed"
            )

    counts_before = {
        table: _count(connection, table) for table in ("games", "account_tokens", "account_mail")
    }
    views, triggers = _capture_schema_objects(connection)
    _drop_schema_objects(connection, views, triggers)
    try:
        if _table_exists(connection, "game_participants"):
            connection.execute("DROP TABLE game_participants")
        _rebuild_account_tokens(connection)
        _rebuild_account_mail(connection)
        _rebuild_games(connection)
        _restore_schema_objects(connection, views, triggers)
        ensure_json_guards(connection)
    except DatabaseIntegrityError:
        raise
    except sqlite3.Error as error:
        raise DatabaseIntegrityError(
            f"Schema-27 reconstruction failed and was rolled back: {error}"
        ) from error

    for table, expected in counts_before.items():
        actual = _count(connection, table)
        if actual != expected:
            raise DatabaseIntegrityError(
                f"{table} row count changed during migration: expected {expected}, found {actual}"
            )

    foreign_check = _foreign_key_violations(connection)
    if foreign_check:
        raise DatabaseIntegrityError(
            "Foreign-key violations appeared during migration: "
            + _format_foreign_key_violations(foreign_check)
        )
    _integrity_check(connection, "after migration")
    _verify_hardened_schema(connection)
