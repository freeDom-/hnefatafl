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
import re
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
RECONSTRUCTED_TABLES = ("games", "account_tokens", "account_mail")
MIGRATION_CLEANUP_TABLES = ("sessions", "account_tokens", "account_mail")
RESTORE_CLEANUP_TABLES = (*MIGRATION_CLEANUP_TABLES, "training_workers")
RESTORE_REPLACED_TABLES = ("accounts", "auth_meta", "account_limits")

# Supported pre-reconstruction layouts. The tuples are
# (column, type, notnull, default, primary-key position, hidden/generated flag).
LEGACY_TABLE_COLUMNS = {
    "games": (
        ("id", "TEXT", 0, None, 1, 0),
        ("version", "INTEGER", 1, None, 0, 0),
        ("created_at", "TEXT", 1, None, 0, 0),
        ("data", "TEXT", 1, None, 0, 0),
        ("owner_account_id", "TEXT", 0, None, 0, 0),
        ("category", "TEXT", 1, "'account-single-player'", 0, 0),
    ),
    "account_tokens": (
        ("account_id", "TEXT", 1, None, 1, 0),
        ("purpose", "TEXT", 1, None, 2, 0),
        ("token_hash", "TEXT", 1, None, 0, 0),
        ("email_version", "INTEGER", 1, None, 0, 0),
        ("address_hash", "TEXT", 1, None, 0, 0),
        ("created_at", "REAL", 1, None, 0, 0),
        ("expires", "REAL", 1, None, 0, 0),
        ("consumed_at", "REAL", 0, None, 0, 0),
    ),
    "account_mail": (
        ("account_id", "TEXT", 1, None, 1, 0),
        ("purpose", "TEXT", 1, None, 2, 0),
        ("generation", "TEXT", 1, None, 0, 0),
        ("email_version", "INTEGER", 1, None, 0, 0),
        ("address_hash", "TEXT", 1, None, 0, 0),
        ("status", "TEXT", 1, None, 0, 0),
        ("attempts", "INTEGER", 1, "0", 0, 0),
        ("created_at", "REAL", 1, None, 0, 0),
        ("next_attempt", "REAL", 1, None, 0, 0),
        ("lease_id", "TEXT", 0, None, 0, 0),
        ("lease_until", "REAL", 0, None, 0, 0),
    ),
}

LEGACY_TABLE_SQL = {
    "games": (
        "CREATE TABLE games (id TEXT PRIMARY KEY, version INTEGER NOT NULL, "
        "created_at TEXT NOT NULL, data TEXT NOT NULL, "
        "owner_account_id TEXT REFERENCES accounts(id), "
        "category TEXT NOT NULL DEFAULT 'account-single-player')"
    ),
    "account_tokens": (
        "CREATE TABLE account_tokens (account_id TEXT NOT NULL, purpose TEXT NOT NULL "
        "CHECK(purpose IN ('verify','reset')), token_hash TEXT NOT NULL UNIQUE, "
        "email_version INTEGER NOT NULL, address_hash TEXT NOT NULL, "
        "created_at REAL NOT NULL, expires REAL NOT NULL, consumed_at REAL, "
        "PRIMARY KEY(account_id,purpose))"
    ),
    "account_mail": (
        "CREATE TABLE account_mail (account_id TEXT NOT NULL, purpose TEXT NOT NULL "
        "CHECK(purpose IN ('verify','reset')), generation TEXT NOT NULL, "
        "email_version INTEGER NOT NULL, address_hash TEXT NOT NULL, status TEXT NOT NULL, "
        "attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, "
        "next_attempt REAL NOT NULL, lease_id TEXT, lease_until REAL, "
        "PRIMARY KEY(account_id,purpose))"
    ),
}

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


_ALLOWED_CATEGORY_SQL = ", ".join(repr(value) for value in GAME_CATEGORIES)
GAMES_HARDENED_SQL = f"""CREATE TABLE games (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    data TEXT NOT NULL CHECK(
        CASE WHEN json_valid(data) THEN json_type(data)='object' ELSE 0 END
    ),
    owner_account_id TEXT REFERENCES accounts(id),
    category TEXT NOT NULL DEFAULT 'account-single-player'
        CHECK(category IN ({_ALLOWED_CATEGORY_SQL}))
)"""
ACCOUNT_TOKENS_HARDENED_SQL = """CREATE TABLE account_tokens (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
    token_hash TEXT NOT NULL UNIQUE, email_version INTEGER NOT NULL,
    address_hash TEXT NOT NULL, created_at REAL NOT NULL, expires REAL NOT NULL,
    consumed_at REAL, PRIMARY KEY(account_id,purpose))"""
ACCOUNT_MAIL_HARDENED_SQL = """CREATE TABLE account_mail (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
    generation TEXT NOT NULL, email_version INTEGER NOT NULL,
    address_hash TEXT NOT NULL, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL,
    next_attempt REAL NOT NULL, lease_id TEXT, lease_until REAL,
    PRIMARY KEY(account_id,purpose))"""
CANONICAL_INDEX_SQL = {
    "games_owner": "CREATE INDEX games_owner ON games(owner_account_id)",
    "games_category_owner": (
        "CREATE INDEX games_category_owner ON games(category,owner_account_id,created_at DESC)"
    ),
    "account_token_expiry": "CREATE INDEX account_token_expiry ON account_tokens(expires)",
    "account_mail_due": "CREATE INDEX account_mail_due ON account_mail(status,next_attempt)",
}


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


def _identifier_key(identifier: str) -> str:
    """ASCII case folding, matching SQLite's identifier comparison."""
    return "".join(chr(ord(char) + 32) if "A" <= char <= "Z" else char for char in identifier)


def _table_exists(connection: sqlite3.Connection, table: str) -> bool:
    return (
        connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE",
            (table,),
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


def _check_json_documents(
    connection: sqlite3.Connection,
    *,
    skip: Iterable[tuple[str, str]] = (),
) -> set[tuple[str, str]]:
    skipped = set(skip)
    checked: set[tuple[str, str]] = set()
    for table, column, identifiers, nullable, expected in JSON_DOCUMENTS:
        if not _table_exists(connection, table) or column not in _columns(connection, table):
            continue
        if (table, column) in skipped:
            checked.add((table, column))
            continue
        checked.add((table, column))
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
    return checked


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


def validate_pre_migration(connection: sqlite3.Connection) -> set[tuple[str, str]]:
    """Validate data before any migration operation may depend on it.

    This runs before the expression index over ``jobs.data`` and before historical
    backfills that decode game documents. It only inspects tables and columns that
    already exist, so legitimate older schemas remain upgradable.
    """
    require_foreign_keys(connection)
    _require_json1(connection)
    _integrity_check(connection, "before migration")
    validated_json = _check_json_documents(connection)
    _check_game_categories(connection, required=False)
    _check_game_participants(connection)
    validate_reconstruction_safety(connection)
    validate_cleanup_safety(connection)
    removed = _remove_orphaned_ephemeral_rows(connection)
    _log_removed_orphans(removed)
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Foreign-key violations must be resolved before upgrading: "
            + _format_foreign_key_violations(violations)
        )
    return validated_json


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
    validate_reconstruction_safety(connection)
    violations = _foreign_key_violations(connection)
    if violations:
        raise DatabaseIntegrityError(
            "Restore candidate has foreign-key violations: "
            + _format_foreign_key_violations(violations)
        )
    validate_existing_triggers(connection)
    if version >= INTEGRITY_SCHEMA_VERSION:
        verify_hardened_schema(connection)


def _guard_expression(column: str, nullable: bool, expected: tuple[str, ...]) -> str:
    allowed = ", ".join(repr(value) for value in expected)
    guard = (
        f"CASE WHEN json_valid(NEW.{column}) THEN "
        f"json_type(NEW.{column}) IN ({allowed}) ELSE 0 END = 0"
    )
    if nullable:
        return f"NEW.{column} IS NOT NULL AND ({guard})"
    return guard


def json_guard_sql(
    table: str,
    column: str,
    nullable: bool,
    expected: tuple[str, ...],
    action: str,
    *,
    if_not_exists: bool = False,
) -> str:
    name = f"{table}_{column}_json_{action}_guard"
    when = _guard_expression(column, nullable, expected)
    if action == "update":
        when = f"({when})"
        trigger = f"BEFORE UPDATE OF {column} ON {table}"
    else:
        trigger = f"BEFORE INSERT ON {table}"
    prefix = "CREATE TRIGGER IF NOT EXISTS" if if_not_exists else "CREATE TRIGGER"
    return (
        f"{prefix} {name} {trigger}\n"
        f"                    WHEN {when}\n"
        f"                    BEGIN SELECT RAISE(ABORT,'{table}.{column} must contain valid JSON'); END"
    )


def append_only_trigger_sql(table: str, action: str, *, if_not_exists: bool = False) -> str:
    prefix = "CREATE TRIGGER IF NOT EXISTS" if if_not_exists else "CREATE TRIGGER"
    return (
        f"{prefix} {table}_{action}_immutable\n"
        f"                BEFORE {action.upper()} ON {table}\n"
        f"                BEGIN SELECT RAISE(ABORT,'Online audit and accepted moves are append-only'); END"
    )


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
            connection.execute(
                json_guard_sql(table, column, nullable, expected, action, if_not_exists=True)
            )


def _sql_token(prefix: str, content: str) -> str:
    return f"{prefix}:{len(content)}:{content}"


def _sql_tokens(sql: str) -> tuple[str, ...]:
    """Conservative SQL tokenisation that preserves literal semantics."""
    tokens: list[str] = []
    index = 0
    length = len(sql)
    while index < length:
        char = sql[index]
        if char.isspace():
            index += 1
            continue
        if sql.startswith("--", index):
            newline = sql.find("\n", index + 2)
            index = length if newline < 0 else newline + 1
            continue
        if sql.startswith("/*", index):
            end = sql.find("*/", index + 2)
            index = length if end < 0 else end + 2
            continue
        if char == "'":
            end = index + 1
            parts = []
            while end < length:
                if sql[end] == "'":
                    if end + 1 < length and sql[end + 1] == "'":
                        parts.append("''")
                        end += 2
                        continue
                    end += 1
                    break
                parts.append(sql[end])
                end += 1
            tokens.append(_sql_token("S", "".join(parts)))
            index = end
            continue
        if char in {'"', "`", "["}:
            closing = "]" if char == "[" else char
            end = index + 1
            parts = []
            while end < length:
                if sql[end] == closing:
                    if closing != "]" and end + 1 < length and sql[end + 1] == closing:
                        parts.append(closing)
                        end += 2
                        continue
                    if closing == "]" and end + 1 < length and sql[end + 1] == "]":
                        parts.append("]")
                        end += 2
                        continue
                    end += 1
                    break
                parts.append(sql[end])
                end += 1
            tokens.append(_sql_token("Q", _identifier_key("".join(parts))))
            index = end
            continue
        if char.isdigit() or (char == "." and index + 1 < length and sql[index + 1].isdigit()):
            end = index
            while end < length and (sql[end].isalnum() or sql[end] in "._"):
                end += 1
            if end < length and sql[end] in "+-" and end > index and sql[end - 1] in "eE":
                end += 1
                while end < length and sql[end].isdigit():
                    end += 1
            tokens.append(_sql_token("R", _identifier_key(sql[index:end])))
            index = end
            continue
        if char.isalpha() or char in "_$":
            end = index + 1
            while end < length and (sql[end].isalnum() or sql[end] in "_$"):
                end += 1
            tokens.append(_sql_token("I", _identifier_key(sql[index:end])))
            index = end
            continue
        operator = sql[index : index + 2]
        if operator in {"<=", ">=", "<>", "!=", "==", "||", "->", "<<", ">>", "::"}:
            tokens.append(_sql_token("R", operator))
            index += 2
            continue
        tokens.append(_sql_token("R", char))
        index += 1
    return tuple(tokens)


def _normalise_schema_sql(sql: str) -> str:
    return "\x1f".join(_sql_tokens(sql))


def _quoted_table_sql(sql: str, table: str) -> str:
    prefix = f"CREATE TABLE {table}"
    if not _normalise_schema_sql(sql[: len(prefix)]).startswith(_normalise_schema_sql(prefix)):
        return sql
    return 'CREATE TABLE "' + table.replace('"', '""') + '"' + sql[len(prefix) :]


def validate_reconstruction_indexes(connection: sqlite3.Connection) -> None:
    """Reject operator indexes that reuse a canonical name with different SQL."""
    for name, expected in CANONICAL_INDEX_SQL.items():
        actual = _schema_sql(connection, "index", name)
        if actual is not None and _normalise_schema_sql(actual) != _normalise_schema_sql(expected):
            raise DatabaseIntegrityError(
                f"Index {name!r} has an unsupported definition; only the canonical "
                "application-managed index may use this name"
            )


def validate_reconstruction_layouts(connection: sqlite3.Connection) -> None:
    """Reject unsupported columns/constraints before a table is rebuilt."""
    for table, expected_columns in LEGACY_TABLE_COLUMNS.items():
        if not _table_exists(connection, table):
            raise DatabaseIntegrityError(f"Required table {table} is missing")
        actual_columns = tuple(
            (row[1], row[2].upper(), row[3], row[4], row[5], row[6])
            for row in connection.execute(f"PRAGMA table_xinfo({_quote_identifier(table)})")
        )
        if actual_columns != expected_columns:
            actual_names = {column[0] for column in actual_columns}
            expected_names = {column[0] for column in expected_columns}
            extras = sorted(actual_names - expected_names)
            missing = sorted(expected_names - actual_names)
            detail = []
            if extras:
                detail.append("additional columns: " + ", ".join(extras))
            if missing:
                detail.append("missing columns: " + ", ".join(missing))
            generated = sorted(column[0] for column in actual_columns if column[5] != 0)
            if generated:
                detail.append("generated/hidden columns: " + ", ".join(generated))
            if not detail:
                detail.append("column definitions, defaults or generated-column flags differ")
            raise DatabaseIntegrityError(
                f"Table {table} is not a supported historical layout ({'; '.join(detail)})"
            )
        row = connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone()
        actual_sql = row[0] if row else ""
        expected_sql = (
            LEGACY_TABLE_SQL[table],
            {
                "games": GAMES_HARDENED_SQL,
                "account_tokens": ACCOUNT_TOKENS_HARDENED_SQL,
                "account_mail": ACCOUNT_MAIL_HARDENED_SQL,
            }[table],
        )
        supported_sql = set()
        for expected in expected_sql:
            supported_sql.add(_normalise_schema_sql(expected))
            supported_sql.add(_normalise_schema_sql(_quoted_table_sql(expected, table)))
        if _normalise_schema_sql(actual_sql) not in supported_sql:
            raise DatabaseIntegrityError(
                f"Table {table} has unsupported constraints or table options; "
                "only the canonical application-managed layout is migratable"
            )


def _application_tables(connection: sqlite3.Connection) -> list[str]:
    return [
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"
        )
    ]


def _incoming_foreign_keys(
    connection: sqlite3.Connection, parent: str
) -> list[tuple[str, tuple[str, ...], str, str]]:
    """Return (child table, child columns, on_update, on_delete) for one parent."""
    incoming = []
    for table in _application_tables(connection):
        grouped: dict[int, list[sqlite3.Row]] = {}
        for row in connection.execute(f"PRAGMA foreign_key_list({_quote_identifier(table)})"):
            grouped.setdefault(int(row[0]), []).append(row)
        for rows in grouped.values():
            if _identifier_key(rows[0][2]) != _identifier_key(parent):
                continue
            child_columns = tuple(row[3] for row in sorted(rows, key=lambda row: row[1]))
            incoming.append((table, child_columns, rows[0][5], rows[0][6]))
    return incoming


def _attached_triggers(connection: sqlite3.Connection, table: str) -> list[str]:
    return [
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? COLLATE NOCASE",
            (table,),
        )
    ]


def _format_incoming_foreign_key(
    child: str, columns: tuple[str, ...], on_update: str, on_delete: str
) -> str:
    return f"{child}({','.join(columns)}) ON UPDATE {on_update} ON DELETE {on_delete}"


def validate_reconstruction_safety(connection: sqlite3.Connection) -> None:
    """Reject custom incoming relationships that DROP/rebuild could act on."""
    for parent in RECONSTRUCTED_TABLES:
        for child, columns, on_update, on_delete in _incoming_foreign_keys(connection, parent):
            if _identifier_key(parent) == "games" and _identifier_key(child) == "game_participants":
                continue
            raise DatabaseIntegrityError(
                f"Unsupported incoming foreign key "
                f"{_format_incoming_foreign_key(child, columns, on_update, on_delete)} "
                f"references reconstructed table {parent}; remove it or restore from a "
                "compatible application-managed schema"
            )


CANONICAL_CLEANUP_TRIGGERS = {
    "training_workers": frozenset(
        {"training_workers_data_json_insert_guard", "training_workers_data_json_update_guard"}
    )
}


def validate_cleanup_safety(
    connection: sqlite3.Connection, tables: Iterable[str] = MIGRATION_CLEANUP_TABLES
) -> None:
    """Reject operator triggers and incoming FKs that automatic cleanup could fire."""
    for table in tables:
        allowed = CANONICAL_CLEANUP_TRIGGERS.get(table, frozenset())
        attached = set(_attached_triggers(connection, table))
        triggers = [name for name in sorted(attached) if name not in allowed]
        if triggers:
            raise DatabaseIntegrityError(
                f"Automatic cleanup of {table} is unsafe because operator trigger(s) "
                f"{', '.join(sorted(triggers))} are attached"
            )
        for action in ("insert", "update"):
            name = f"{table}_data_json_{action}_guard"
            if name not in attached:
                continue
            expected = json_guard_sql(
                table, "data", False, ("object",), action, if_not_exists=False
            )
            if _normalise_schema_sql(_schema_sql(connection, "trigger", name) or "") != (
                _normalise_schema_sql(expected)
            ):
                raise DatabaseIntegrityError(
                    f"Automatic cleanup of {table} is unsafe because trigger {name!r} "
                    "is not canonical"
                )
        for child, columns, on_update, on_delete in _incoming_foreign_keys(connection, table):
            raise DatabaseIntegrityError(
                f"Automatic cleanup of {table} is unsafe because of incoming foreign key "
                f"{_format_incoming_foreign_key(child, columns, on_update, on_delete)}"
            )


SNAPSHOT_RESTORE_MUTATED_TABLES = ("online_timeout_gate", "online_gate_audit")


def validate_retained_restore_safety(
    connection: sqlite3.Connection,
    tables: Iterable[str],
    canonical_triggers: dict[str, str],
) -> None:
    """Reject custom relationships/triggers on tables replaced during restore."""
    table_keys = {_identifier_key(table) for table in tables}
    allowed_triggers = {
        _identifier_key(name): (name, sql) for name, sql in canonical_triggers.items()
    }
    for table in tables:
        for child, columns, on_update, on_delete in _incoming_foreign_keys(connection, table):
            if _identifier_key(child) in table_keys:
                continue
            raise DatabaseIntegrityError(
                f"Restore replacement of {table} is unsafe because of incoming foreign key "
                f"{_format_incoming_foreign_key(child, columns, on_update, on_delete)}"
            )
        for name in _attached_triggers(connection, table):
            allowed = allowed_triggers.get(_identifier_key(name))
            if allowed is None:
                raise DatabaseIntegrityError(
                    f"Restore replacement of {table} is unsafe because operator trigger "
                    f"{name!r} is attached"
                )
            expected_name, expected_sql = allowed
            actual_sql = _schema_sql(connection, "trigger", expected_name) or ""
            if _normalise_schema_sql(actual_sql) != _normalise_schema_sql(expected_sql):
                raise DatabaseIntegrityError(
                    f"Restore replacement of {table} is unsafe because trigger "
                    f"{name!r} is not canonical"
                )


def validate_restore_mutation_safety(
    connection: sqlite3.Connection,
    *,
    retained_tables: Iterable[str] = (),
    canonical_retained_triggers: dict[str, str] | None = None,
    snapshot_only: bool = False,
) -> None:
    """Validate every table mutated by the selected restore mode."""
    validate_cleanup_safety(connection, RESTORE_CLEANUP_TABLES)
    if snapshot_only:
        validate_retained_restore_safety(
            connection,
            SNAPSHOT_RESTORE_MUTATED_TABLES,
            canonical_retained_triggers or {},
        )
        return
    for table in RESTORE_REPLACED_TABLES:
        triggers = _attached_triggers(connection, table)
        if triggers:
            raise DatabaseIntegrityError(
                f"Restore replacement of {table} is unsafe because operator trigger(s) "
                f"{', '.join(sorted(triggers))} are attached"
            )
        for child, columns, on_update, on_delete in _incoming_foreign_keys(connection, table):
            if _identifier_key(table) == "accounts" and on_delete == "NO ACTION":
                continue
            if (
                _identifier_key(table) == "accounts"
                and _identifier_key(child) in {"account_tokens", "account_mail"}
                and on_delete == "CASCADE"
            ):
                continue
            raise DatabaseIntegrityError(
                f"Restore replacement of {table} is unsafe because of incoming foreign key "
                f"{_format_incoming_foreign_key(child, columns, on_update, on_delete)}"
            )
    validate_retained_restore_safety(connection, retained_tables, canonical_retained_triggers or {})


def _additional_indexes(
    connection: sqlite3.Connection, table: str, recreated: set[str]
) -> list[str]:
    """Capture operator indexes on a rebuilt table that are not recreated explicitly."""
    rows = connection.execute(
        "SELECT name,sql FROM sqlite_master "
        "WHERE tbl_name=? COLLATE NOCASE AND type='index' AND sql IS NOT NULL ORDER BY name",
        (table,),
    ).fetchall()
    recreated_keys = {_identifier_key(name) for name in recreated}
    return [
        sql
        for name, sql in rows
        if not name.startswith("sqlite_autoindex_") and _identifier_key(name) not in recreated_keys
    ]


def _quote_identifier(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _capture_schema_objects(
    connection: sqlite3.Connection,
) -> tuple[list[tuple[str, str]], list[tuple[str, str, str]]]:
    """Capture views and triggers in their original creation order.

    Dropping and recreating every supported view/trigger avoids unreliable SQL
    substring dependency detection. Keeping sqlite_master rowid order preserves
    the effective creation order of multiple triggers on the same table/event.
    """
    views = [
        (row[0], row[1])
        for row in connection.execute(
            "SELECT name,sql FROM sqlite_master "
            "WHERE type='view' AND sql IS NOT NULL ORDER BY rowid"
        )
    ]
    triggers = [
        (row[0], row[1], row[2])
        for row in connection.execute(
            "SELECT name,tbl_name,sql FROM sqlite_master "
            "WHERE type='trigger' AND sql IS NOT NULL ORDER BY rowid"
        )
    ]
    return views, triggers


def _drop_schema_objects(
    connection: sqlite3.Connection,
    views: list[tuple[str, str]],
    triggers: list[tuple[str, str, str]],
) -> None:
    for name, _table, _sql in triggers:
        connection.execute(f"DROP TRIGGER IF EXISTS {_quote_identifier(name)}")
    for name, _sql in views:
        connection.execute(f"DROP VIEW IF EXISTS {_quote_identifier(name)}")


def _trigger_event(sql: str) -> tuple[str, tuple[str, ...]] | None:
    match = re.search(
        r"\b(?:BEFORE|AFTER|INSTEAD\s+OF)\s+"
        r"(INSERT|DELETE|UPDATE(?:\s+OF\s+([^\s]+(?:\s*,\s*[^\s]+)*))?)\s+ON\b",
        sql,
        re.IGNORECASE,
    )
    if match is None:
        return None
    action = match.group(1).split()[0].upper()
    columns: tuple[str, ...] = ()
    if match.group(2):
        columns = tuple(
            column.strip().strip('"`[]') for column in match.group(2).split(",") if column.strip()
        )
    return action, columns


def _validate_recreated_triggers(
    connection: sqlite3.Connection, triggers: list[tuple[str, str, str]]
) -> None:
    """Compile representative trigger events with EXPLAIN; never execute them."""
    for name, table, sql in triggers:
        event = _trigger_event(sql)
        if event is None:
            raise DatabaseIntegrityError(
                f"Cannot validate unsupported trigger {name!r} on {table!r}"
            )
        action, update_columns = event
        quoted_table = _quote_identifier(table)
        if action == "INSERT":
            statements = [
                f"EXPLAIN INSERT INTO {quoted_table} SELECT * FROM {quoted_table} WHERE 0"
            ]
        elif action == "DELETE":
            statements = [f"EXPLAIN DELETE FROM {quoted_table} WHERE 0"]
        else:
            columns = update_columns or tuple(
                row[1]
                for row in connection.execute(f"PRAGMA table_xinfo({quoted_table})")
                if not row[6]
            )
            statements = [
                f"EXPLAIN UPDATE {quoted_table} SET {_quote_identifier(column)}="
                f"{_quote_identifier(column)} WHERE 0"
                for column in columns
            ]
        for statement in statements:
            try:
                connection.execute(statement).fetchall()
            except sqlite3.Error as error:
                raise DatabaseIntegrityError(
                    f"Recreated trigger {name!r} on {table!r} is not usable: {error}"
                ) from error


def validate_existing_triggers(connection: sqlite3.Connection) -> None:
    triggers = [
        (row[0], row[1], row[2])
        for row in connection.execute(
            "SELECT name,tbl_name,sql FROM sqlite_master "
            "WHERE type='trigger' AND sql IS NOT NULL ORDER BY rowid"
        )
    ]
    _validate_recreated_triggers(connection, triggers)


def _restore_schema_objects(
    connection: sqlite3.Connection,
    views: list[tuple[str, str]],
    triggers: list[tuple[str, str, str]],
) -> None:
    # Create every view first. SQLite permits a view to reference a view that is
    # created later, so validation must not run until the full inventory exists.
    for name, sql in views:
        try:
            connection.execute(sql)
        except sqlite3.Error as error:
            raise DatabaseIntegrityError(
                f"Cannot recreate view {name!r} after table reconstruction: {error}"
            ) from error
    for name, _sql in views:
        try:
            # Resolve the complete view now that all definitions are present.
            connection.execute(f"SELECT * FROM {_quote_identifier(name)} LIMIT 0").fetchall()
        except sqlite3.Error as error:
            raise DatabaseIntegrityError(
                f"Cannot preserve usable view {name!r} after table reconstruction: {error}"
            ) from error
    for name, _table, sql in triggers:
        try:
            connection.execute(sql)
        except sqlite3.Error as error:
            raise DatabaseIntegrityError(
                f"Cannot preserve trigger {name!r} after table reconstruction: {error}"
            ) from error
    _validate_recreated_triggers(connection, triggers)


def _rebuild_account_tokens(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "account_tokens", {"account_token_expiry"})
    connection.execute(
        ACCOUNT_TOKENS_HARDENED_SQL.replace(
            "CREATE TABLE account_tokens", "CREATE TABLE account_tokens_integrity_new", 1
        )
    )
    connection.execute(
        """INSERT INTO account_tokens_integrity_new
           SELECT account_id,purpose,token_hash,email_version,address_hash,
                  created_at,expires,consumed_at
           FROM account_tokens"""
    )
    connection.execute("DROP TABLE account_tokens")
    connection.execute("ALTER TABLE account_tokens_integrity_new RENAME TO account_tokens")
    connection.execute(CANONICAL_INDEX_SQL["account_token_expiry"])
    for statement in extra:
        connection.execute(statement)


def _rebuild_account_mail(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "account_mail", {"account_mail_due"})
    connection.execute(
        ACCOUNT_MAIL_HARDENED_SQL.replace(
            "CREATE TABLE account_mail", "CREATE TABLE account_mail_integrity_new", 1
        )
    )
    connection.execute(
        """INSERT INTO account_mail_integrity_new
           SELECT account_id,purpose,generation,email_version,address_hash,status,
                  attempts,created_at,next_attempt,lease_id,lease_until
           FROM account_mail"""
    )
    connection.execute("DROP TABLE account_mail")
    connection.execute("ALTER TABLE account_mail_integrity_new RENAME TO account_mail")
    connection.execute(CANONICAL_INDEX_SQL["account_mail_due"])
    for statement in extra:
        connection.execute(statement)


def _rebuild_games(connection: sqlite3.Connection) -> None:
    extra = _additional_indexes(connection, "games", {"games_owner", "games_category_owner"})
    connection.execute(
        GAMES_HARDENED_SQL.replace("CREATE TABLE games", "CREATE TABLE games_integrity_new", 1)
    )
    connection.execute(
        """INSERT INTO games_integrity_new
           SELECT id,version,created_at,data,owner_account_id,category FROM games"""
    )
    connection.execute("DROP TABLE games")
    connection.execute("ALTER TABLE games_integrity_new RENAME TO games")
    connection.execute(CANONICAL_INDEX_SQL["games_owner"])
    connection.execute(CANONICAL_INDEX_SQL["games_category_owner"])
    for statement in extra:
        connection.execute(statement)


def _schema_sql(connection: sqlite3.Connection, kind: str, name: str) -> str | None:
    row = connection.execute(
        "SELECT sql FROM sqlite_master WHERE type=? AND name=? COLLATE NOCASE",
        (kind, name),
    ).fetchone()
    return row[0] if row else None


def _verify_schema_sql(connection: sqlite3.Connection, kind: str, name: str, expected: str) -> None:
    actual = _schema_sql(connection, kind, name)
    if actual is None:
        raise DatabaseIntegrityError(f"Required {kind} {name!r} is missing")
    supported = {_normalise_schema_sql(expected)}
    if kind == "table":
        supported.add(_normalise_schema_sql(_quoted_table_sql(expected, name)))
    if _normalise_schema_sql(actual) not in supported:
        raise DatabaseIntegrityError(
            f"Required {kind} {name!r} does not match its canonical definition"
        )


def verify_hardened_schema(connection: sqlite3.Connection) -> None:
    _verify_schema_sql(connection, "table", "games", GAMES_HARDENED_SQL)
    _verify_schema_sql(connection, "table", "account_tokens", ACCOUNT_TOKENS_HARDENED_SQL)
    _verify_schema_sql(connection, "table", "account_mail", ACCOUNT_MAIL_HARDENED_SQL)
    if _table_exists(connection, "game_participants"):
        raise DatabaseIntegrityError("game_participants was not removed")

    for name, sql in CANONICAL_INDEX_SQL.items():
        _verify_schema_sql(connection, "index", name, sql)

    for table, child, parent, parent_column, on_update, on_delete in REQUIRED_FOREIGN_KEYS:
        expected = (child, parent, parent_column, on_update, on_delete)
        actual = {
            (row[3], row[2], row[4], row[5], row[6])
            for row in connection.execute(f"PRAGMA foreign_key_list({table})")
        }
        if expected not in actual:
            raise DatabaseIntegrityError(
                f"Table {table} is missing its canonical foreign key "
                f"{child} -> {parent}.{parent_column} ({on_delete})"
            )

    for table, column, _identifiers_, nullable, expected_types in JSON_GUARDED_DOCUMENTS:
        actions = ("insert", "update") if table not in APPEND_ONLY_TABLES else ("insert",)
        for action in actions:
            name = f"{table}_{column}_json_{action}_guard"
            _verify_schema_sql(
                connection,
                "trigger",
                name,
                json_guard_sql(table, column, nullable, expected_types, action),
            )

    for table in APPEND_ONLY_TABLES:
        for action in ("update", "delete"):
            name = f"{table}_{action}_immutable"
            _verify_schema_sql(
                connection,
                "trigger",
                name,
                append_only_trigger_sql(table, action),
            )


def migrate_database_integrity(
    connection: sqlite3.Connection,
    *,
    preflight_complete: bool = False,
    validated_json: Iterable[tuple[str, str]] = (),
) -> None:
    """Validate and harden the schema inside the caller's migration transaction.

    Execution is permanently gated on schema 27, not on the current global
    ``SCHEMA_VERSION``. A later release may add migrations without reconstructing
    these tables or losing columns added afterwards.
    """
    require_foreign_keys(connection)

    current = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if current >= INTEGRITY_SCHEMA_VERSION:
        return

    # Store runs the pre-migration stage before additive DDL. Direct callers and
    # tests may not, so retain the complete preflight in that case. When it has
    # already run, only validate schema/data newly created by those migrations.
    if not preflight_complete:
        _integrity_check(connection, "before migration")
        _check_json_documents(connection)
        _check_game_categories(connection, required=False)
        _check_game_participants(connection)
        validate_reconstruction_safety(connection)
        validate_cleanup_safety(connection)
        removed = _remove_orphaned_ephemeral_rows(connection)
        _log_removed_orphans(removed)
        violations = _foreign_key_violations(connection)
        if violations:
            raise DatabaseIntegrityError(
                "Foreign-key violations must be resolved before upgrading: "
                + _format_foreign_key_violations(violations)
            )
    else:
        _check_json_documents(connection, skip=validated_json)
        _check_game_categories(connection, required=True)

    if _table_exists(connection, "game_participants"):
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='game_participants'"
        ):
            raise DatabaseIntegrityError(
                f"game_participants has operator trigger {row[0]!r}; remove or export it "
                "before the obsolete table can be reconstructed"
            )

    validate_reconstruction_layouts(connection)
    validate_reconstruction_indexes(connection)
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
    verify_hardened_schema(connection)
