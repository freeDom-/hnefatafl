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

# Stored ``games.category`` values. Online, league and player-tournament games
# are authoritative ``online_games`` rows with their own constrained category;
# they are not duplicated in ``games``.
GAME_CATEGORIES = ("account-single-player", "local")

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
    rows = connection.execute("PRAGMA integrity_check").fetchall()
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


def _check_game_categories(connection: sqlite3.Connection) -> None:
    if not _table_exists(connection, "games"):
        return
    if "category" not in _columns(connection, "games"):
        raise DatabaseIntegrityError(
            "games.category is missing; the online migration did not complete"
        )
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
    """Install database-level JSON validity guards for document columns.

    ``games.data`` also has a table CHECK because that table is rebuilt by this
    migration. The remaining columns use triggers so their tables, indexes and
    append-only protections are preserved byte-for-byte.
    """
    for table, column, _identifiers_, nullable, expected in JSON_DOCUMENTS:
        if not _table_exists(connection, table) or column not in _columns(connection, table):
            continue
        for action in ("INSERT", "UPDATE"):
            name = f"{table}_{column}_json_{action.lower()}_guard"
            when = _guard_expression(column, nullable, expected)
            if action == "UPDATE":
                when = f"({when})"
                trigger = f"BEFORE UPDATE OF {column} ON {table}"
            else:
                trigger = f"BEFORE INSERT ON {table}"
            connection.execute(
                f"""CREATE TRIGGER IF NOT EXISTS {name} {trigger}
                    WHEN {when}
                    BEGIN SELECT RAISE(ABORT,'{table}.{column} must contain valid JSON'); END"""
            )


def _json_trigger_names(table: str, column: str) -> set[str]:
    return {f"{table}_{column}_json_{action}_guard" for action in ("insert", "update")}


def _additional_schema_objects(
    connection: sqlite3.Connection, table: str, recreated: set[str]
) -> list[str]:
    """Capture indexes/triggers that the rebuild does not recreate explicitly.

    The application currently defines no custom triggers on the rebuilt tables,
    but an operator may have added one. Preserve it rather than silently dropping
    schema objects. Generated JSON guards and the named indexes recreated by this
    migration are excluded to avoid duplicates.
    """
    rows = connection.execute(
        "SELECT type,name,sql FROM sqlite_master "
        "WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL "
        "ORDER BY type,name",
        (table,),
    ).fetchall()
    statements = []
    for kind, name, sql in rows:
        if name.startswith("sqlite_autoindex_") or name in recreated:
            continue
        if kind == "trigger":
            for json_table, json_column, _ids, _nullable, _expected in JSON_DOCUMENTS:
                if json_table == table and name in _json_trigger_names(json_table, json_column):
                    break
            else:
                statements.append(sql)
            continue
        statements.append(sql)
    return statements


def _rebuild_account_tokens(connection: sqlite3.Connection) -> None:
    extra = _additional_schema_objects(connection, "account_tokens", {"account_token_expiry"})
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
    extra = _additional_schema_objects(connection, "account_mail", {"account_mail_due"})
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
    extra = _additional_schema_objects(connection, "games", {"games_owner", "games_category_owner"})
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


def _verify_hardened_schema(connection: sqlite3.Connection) -> None:
    _require_object(connection, "table", "games", "games table is missing after migration")
    _require_object(
        connection, "index", "games_owner", "games_owner index is missing after migration"
    )
    _require_object(
        connection,
        "index",
        "games_category_owner",
        "games_category_owner index is missing after migration",
    )
    _require_object(
        connection,
        "index",
        "account_token_expiry",
        "account_token_expiry index is missing after migration",
    )
    _require_object(
        connection, "index", "account_mail_due", "account_mail_due index is missing after migration"
    )
    if _table_exists(connection, "game_participants"):
        raise DatabaseIntegrityError("game_participants was not removed")
    games_sql = connection.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='games'"
    ).fetchone()[0]
    if "json_valid(data)" not in games_sql or "CHECK(category IN" not in games_sql:
        raise DatabaseIntegrityError("games constraints are missing after migration")
    for table, expected in (("account_tokens", "accounts"), ("account_mail", "accounts")):
        parents = {row[2] for row in connection.execute(f"PRAGMA foreign_key_list({table})")}
        if expected not in parents:
            raise DatabaseIntegrityError(f"{table} is missing its account foreign key")
    for table, column, _identifiers_, _nullable, _expected in JSON_DOCUMENTS:
        for action in ("insert", "update"):
            _require_object(
                connection,
                "trigger",
                f"{table}_{column}_json_{action}_guard",
                f"{table}.{column} is missing its JSON {action} guard",
            )


def migrate_database_integrity(connection: sqlite3.Connection, *, target_version: int) -> None:
    """Validate and harden the schema inside the caller's migration transaction."""
    if connection.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
        raise DatabaseIntegrityError("Foreign-key enforcement is not active during migration")

    current = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if current >= target_version:
        # A completed migration published its version only after verification.
        # Repeated startup must not rewrite the schema or re-run preflight.
        return

    _require_json1(connection)
    _integrity_check(connection, "before migration")
    _check_json_documents(connection)
    _check_game_categories(connection)
    _check_game_participants(connection)

    removed = _remove_orphaned_ephemeral_rows(connection)
    if removed:
        LOGGER.warning(
            "Removed unusable orphaned account state before enabling enforced foreign keys: %s",
            ", ".join(f"{table}={count}" for table, count in sorted(removed.items())),
        )
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Foreign-key violations must be resolved before upgrading: "
            + _format_foreign_key_violations(violations)
        )

    # ``game_participants`` has never had an application writer. An empty table
    # carries no information; a populated one is rejected above.
    if _table_exists(connection, "game_participants"):
        connection.execute("DROP TABLE game_participants")

    counts_before = {
        table: _count(connection, table) for table in ("games", "account_tokens", "account_mail")
    }
    _rebuild_account_tokens(connection)
    _rebuild_account_mail(connection)
    _rebuild_games(connection)
    ensure_json_guards(connection)

    for table, expected in counts_before.items():
        actual = _count(connection, table)
        if actual != expected:
            raise DatabaseIntegrityError(
                f"{table} row count changed during migration: expected {expected}, found {actual}"
            )

    _foreign_check = _foreign_key_violations(connection)
    if _foreign_check:
        raise DatabaseIntegrityError(
            "Foreign-key violations appeared during migration: "
            + _format_foreign_key_violations(_foreign_check)
        )
    _integrity_check(connection, "after migration")
    _verify_hardened_schema(connection)
