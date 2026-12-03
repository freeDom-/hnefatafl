"""Small, transactional SQLite repository. JSON payloads retain ruleset versions.

The compare-and-swap update is authoritative: concurrent moves cannot silently
replace each other, including moves computed by an AI outside the transaction.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager, nullcontext
from pathlib import Path
from threading import Lock
from typing import Iterable, Iterator

from .identities import rune_for_ordinal
from .account_policy import public_account_name
from .security_context import owner_scope, principal
from .account_migrations import migrate_accounts
from .database_integrity import (
    configure_connection,
    integrity_migration_required,
    migrate_database_integrity,
    validate_pre_migration,
)
from .profile_migrations import migrate_profiles
from .online_migrations import SCHEMA_VERSION, migrate_online
from .tournament_statistics import terminal_game_counts

SQLITE_BUSY_MS = 15_000
MAX_IDLE_ONLINE_WRITERS = 4


class ConflictError(ValueError):
    """A client attempted to update an old game version."""


def usable_advisor_entry(entry: dict) -> bool:
    return (
        entry.get("agent_id") == "advisor"
        and entry.get("source") not in (None, "unavailable")
        and not entry.get("unavailable_reason")
    )


class Store:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._writer_lock = Lock()
        self._idle_writers: list[sqlite3.Connection] = []
        self._writer_identity: tuple[int, int] | None = None
        self._writer_generation = 0
        self._writer_cache_open = True
        with self.connection() as connection:
            connection.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS games (
                    id TEXT PRIMARY KEY,
                    version INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS players (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS model_history (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
            """)
            # An additive, transactional migration preserves identities and
            # embedded game-history snapshots from the original schema.
            connection.execute("BEGIN IMMEDIATE")
            schema = connection.execute("PRAGMA user_version").fetchone()[0]
            if schema > SCHEMA_VERSION:
                raise ValueError("This database uses a newer unsupported schema")
            # Schema-27 validation must precede expression indexes and historical
            # backfills that decode JSON or depend on valid relationships.
            integrity_required = integrity_migration_required(connection)
            validated_json: frozenset[tuple[str, str]] = frozenset()
            if integrity_required:
                validated_json = frozenset(validate_pre_migration(connection))
            connection.execute(
                "CREATE INDEX IF NOT EXISTS jobs_status ON jobs(json_extract(data, '$.status'))"
            )
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(players)")}
            if "deleted_at" not in columns:
                connection.execute("ALTER TABLE players ADD COLUMN deleted_at TEXT")
            connection.execute("""
                CREATE TABLE IF NOT EXISTS tournaments (
                    id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    data TEXT NOT NULL
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS game_analysis (
                    game_id TEXT NOT NULL,
                    position_key TEXT NOT NULL,
                    data TEXT NOT NULL,
                    PRIMARY KEY (game_id, position_key)
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS entity_runes (
                    entity_key TEXT PRIMARY KEY,
                    ordinal INTEGER NOT NULL UNIQUE,
                    rune TEXT NOT NULL UNIQUE
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS training_workers (
                    id TEXT PRIMARY KEY,
                    token_hash TEXT NOT NULL UNIQUE,
                    data TEXT NOT NULL
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS game_analytics (
                    game_id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS advisor_analysis (
                    game_id TEXT NOT NULL,
                    position_key TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    data TEXT NOT NULL,
                    PRIMARY KEY (game_id, position_key, revision)
                )
            """)
            # Schema 8 separates login accounts from local/historical players.
            # NULL ownership intentionally leaves historical records admin-only.
            for statement in (
                "CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL, last_login REAL, display_name TEXT)",
                "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires REAL NOT NULL, csrf_hash TEXT NOT NULL)",
                "CREATE INDEX IF NOT EXISTS session_account ON sessions(account_id)",
                "CREATE TABLE IF NOT EXISTS auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, started REAL NOT NULL, attempts INTEGER NOT NULL)",
            ):
                connection.execute(statement)
            for table in ("games", "players"):
                columns = {r["name"] for r in connection.execute(f"PRAGMA table_info({table})")}
                if "owner_account_id" not in columns:
                    connection.execute(
                        f"ALTER TABLE {table} ADD COLUMN owner_account_id TEXT REFERENCES accounts(id)"
                    )
                connection.execute(
                    f"CREATE INDEX IF NOT EXISTS {table}_owner ON {table}(owner_account_id)"
                )
            migrate_accounts(connection)
            migrate_online(connection)
            migrate_profiles(connection)
            # Version 27 validates existing data, rebuilds only the tables that
            # need new constraints, and verifies the result before the schema
            # version is published.
            migrate_database_integrity(
                connection,
                preflight_complete=integrity_required,
                validated_json=validated_json,
            )
            connection.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        # Reserve historical humans, including tombstones, in a stable order.
        # Saved game JSON and model/checkpoint bytes are never rewritten.
        with self.connection() as connection:
            player_keys = [
                f"player:{row['id']}"
                for row in connection.execute("SELECT id FROM players ORDER BY id")
            ]
        self.runes(player_keys)

    @contextmanager
    def connection(
        self, *, reuse_writer: bool = False, wait_ms: int = SQLITE_BUSY_MS
    ) -> Iterator[sqlite3.Connection]:
        """Lease an online transaction writer or a fresh general-purpose connection."""
        generation = None
        connection = None
        if reuse_writer:
            disk = self.path.stat()
            identity = (disk.st_dev, disk.st_ino)
            stale = []
            with self._writer_lock:
                if self._writer_identity != identity:
                    stale, self._idle_writers = self._idle_writers, []
                    self._writer_identity = identity
                    self._writer_generation += 1
                if self._writer_cache_open:
                    generation = self._writer_generation
                    if self._idle_writers:
                        connection = self._idle_writers.pop()
            for saved in stale:
                saved.close()
        if connection is None:
            connection = sqlite3.connect(
                self.path, timeout=wait_ms / 1000, check_same_thread=not reuse_writer
            )
            connection.row_factory = sqlite3.Row
            connection.create_function(
                "public_account_name", 3, public_account_name, deterministic=True
            )
        reusable = False
        try:
            # Apply the shared settings on every lease. The writer is reused, so
            # a previous lease (or a test/tool) may have changed them; fresh
            # connections still need the same verified enforcement. Foreign keys
            # are enabled before the caller can start a transaction.
            configure_connection(connection, wait_ms=wait_ms, apply_busy_timeout=reuse_writer)
            yield connection
            connection.commit()
            reusable = True
        except BaseException as error:
            try:
                connection.rollback()
            except sqlite3.Error:
                # The failed lease is closed even when SQLite cannot roll back.
                pass
            else:
                reusable = isinstance(error, Exception) and not isinstance(error, sqlite3.Error)
            raise
        finally:
            try:
                if (
                    reusable
                    and generation is not None
                    and not connection.in_transaction
                    and connection.isolation_level == ""
                    and getattr(connection, "autocommit", None)
                    == getattr(sqlite3, "LEGACY_TRANSACTION_CONTROL", None)
                ):
                    connection.set_trace_callback(None)
                    connection.set_progress_handler(None, 0)
                    connection.set_authorizer(None)
                    connection.row_factory = sqlite3.Row
                    connection.text_factory = str
                    with self._writer_lock:
                        if (
                            generation == self._writer_generation
                            and len(self._idle_writers) < MAX_IDLE_ONLINE_WRITERS
                        ):
                            self._idle_writers.append(connection)
                            connection = None
            finally:
                if connection is not None:
                    connection.close()

    def open_online_writers(self) -> None:
        with self._writer_lock:
            self._writer_cache_open = True

    def close_online_writers(self) -> None:
        with self._writer_lock:
            self._writer_cache_open = False
            self._writer_generation += 1
            connections, self._idle_writers = self._idle_writers, []
        for connection in connections:
            connection.close()

    def create_game(self, game: dict) -> None:
        account = principal.get()
        owner = account["id"] if account else None
        with self.connection() as connection:
            connection.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id) VALUES(?,?,?,?,?)",
                (game["id"], game["version"], game["created_at"], json.dumps(game), owner),
            )

    def runes(self, entity_keys: Iterable[str]) -> dict[str, str]:
        """Reserve globally unique, non-recycled presentation runes atomically."""
        keys = list(dict.fromkeys(entity_keys))
        if not keys:
            return {}
        result = {}
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            next_ordinal = connection.execute(
                "SELECT COALESCE(MAX(ordinal), -1) + 1 FROM entity_runes"
            ).fetchone()[0]
            for key in keys:
                row = connection.execute(
                    "SELECT rune FROM entity_runes WHERE entity_key=?", (key,)
                ).fetchone()
                if row is not None:
                    result[key] = row["rune"]
                    continue
                rune = rune_for_ordinal(next_ordinal)
                connection.execute(
                    "INSERT INTO entity_runes(entity_key,ordinal,rune) VALUES(?,?,?)",
                    (key, next_ordinal, rune),
                )
                result[key] = rune
                next_ordinal += 1
        return result

    def rune(self, entity_key: str) -> str:
        return self.runes([entity_key])[entity_key]

    def get_game(self, game_id: str) -> dict | None:
        owner = owner_scope()
        with self.connection() as connection:
            row = connection.execute(
                "SELECT data FROM games WHERE id=?" + (" AND owner_account_id=?" if owner else ""),
                (game_id, owner) if owner else (game_id,),
            ).fetchone()
        return json.loads(row["data"]) if row else None

    def game_version(self, game_id: str, connection: sqlite3.Connection) -> int | None:
        """Read the version with the same visibility as the owned game."""
        owner = owner_scope()
        row = connection.execute(
            "SELECT version FROM games WHERE id=?" + (" AND owner_account_id=?" if owner else ""),
            (game_id, owner) if owner else (game_id,),
        ).fetchone()
        return row["version"] if row else None

    def game_owner(self, game_id: str) -> str | None:
        """Trusted creating-account lookup, independent of the caller's owner scope."""
        with self.connection() as connection:
            row = connection.execute(
                "SELECT owner_account_id FROM games WHERE id=?", (game_id,)
            ).fetchone()
        return row["owner_account_id"] if row else None

    def online_game_exists(self, game_id: str) -> bool:
        with self.connection() as connection:
            return (
                connection.execute("SELECT 1 FROM online_games WHERE id=?", (game_id,)).fetchone()
                is not None
            )

    def list_games(
        self,
        *,
        category: str | None = None,
        exclude_category: str | None = None,
    ) -> list[dict]:
        """Return owned games, optionally filtered by the persisted category column.

        The category lives in its own ``games.category`` column, not the JSON
        payload, so callers that exclude a category never fetch or deserialize
        its rows. Legacy rows predate the column and read as the historical
        single-player category.
        """
        owner = owner_scope()
        conditions: list[str] = []
        values: list[str] = []
        if owner:
            conditions.append("owner_account_id=?")
            values.append(owner)
        if category is not None:
            # Schema 16 declares `category` NOT NULL, so a plain equality both
            # matches migrated legacy rows (defaulted to the single-player
            # category) and lets SQLite use the games_category_owner index
            # instead of scanning every owned game.
            conditions.append("category=?")
            values.append(category)
        if exclude_category is not None:
            conditions.append("category<>?")
            values.append(exclude_category)
        where = "WHERE " + " AND ".join(conditions) + " " if conditions else ""
        with self.connection() as connection:
            rows = connection.execute(
                "SELECT data FROM games " + where + "ORDER BY created_at DESC,id",
                tuple(values),
            ).fetchall()
        return [json.loads(row["data"]) for row in rows]

    def update_game(self, game: dict, expected_version: int, analysis: dict | None = None) -> None:
        game["version"] = expected_version + 1
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            previous = connection.execute(
                "SELECT data,owner_account_id FROM games WHERE id=?", (game["id"],)
            ).fetchone()
            cursor = connection.execute(
                "UPDATE games SET data=?,version=? WHERE id=? AND version=?",
                (json.dumps(game), game["version"], game["id"], expected_version),
            )
            if cursor.rowcount != 1:
                raise ConflictError("This game changed. Reload it before moving again.")
            if analysis is not None:
                row = connection.execute(
                    "SELECT data FROM game_analysis WHERE game_id=? AND position_key=?",
                    (game["id"], analysis["position_key"]),
                ).fetchone()
                retained = json.loads(row["data"]) if row else {**analysis, "evaluations": []}
                actual_roles = {entry["agent_id"] for entry in analysis["evaluations"]}
                retained["evaluations"] = [
                    entry
                    for entry in retained["evaluations"]
                    if entry["agent_id"] not in actual_roles
                ] + analysis["evaluations"]
                connection.execute(
                    "INSERT INTO game_analysis(game_id,position_key,data) VALUES(?,?,?) "
                    "ON CONFLICT(game_id,position_key) DO UPDATE SET data=excluded.data",
                    (game["id"], analysis["position_key"], json.dumps(retained, allow_nan=False)),
                )

            if (
                (game.get("recorded_result") or {}).get("winner")
                and previous
                and not (json.loads(previous["data"]).get("recorded_result") or {}).get("winner")
                and previous["owner_account_id"]
            ):
                from .progression import LOCAL_CRITERIA, award_achievements
                import time

                award_achievements(
                    connection,
                    (previous["owner_account_id"],),
                    int(time.time() * 1_000_000),
                    LOCAL_CRITERIA,
                )

    def game_analysis(
        self, game_id: str, position_key: str, *, connection: sqlite3.Connection | None = None
    ) -> dict | None:
        with nullcontext(connection) if connection is not None else self.connection() as c:
            row = c.execute(
                "SELECT data FROM game_analysis WHERE game_id=? AND position_key=?",
                (game_id, position_key),
            ).fetchone()
        return json.loads(row["data"]) if row else None

    def save_game_analysis(self, game_id: str, expected_version: int, snapshot: dict) -> dict:
        """Attach the first analysis without changing the gameplay version.

        The writer lock and version check make deletion, replay seeks and moves
        invalidate late computations. A duplicate computation returns the first
        retained snapshot, never overwriting the historical estimate.
        """
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT version FROM games WHERE id=?", (game_id,)).fetchone()
            if row is None or row["version"] != expected_version:
                raise ConflictError("This game changed. Reload it before analyzing again.")
            connection.execute(
                "INSERT OR IGNORE INTO game_analysis(game_id,position_key,data) VALUES(?,?,?)",
                (game_id, snapshot["position_key"], json.dumps(snapshot, allow_nan=False)),
            )
            retained = connection.execute(
                "SELECT data FROM game_analysis WHERE game_id=? AND position_key=?",
                (game_id, snapshot["position_key"]),
            ).fetchone()
            return json.loads(retained["data"])

    def analytics(
        self, game_id: str, *, connection: sqlite3.Connection | None = None
    ) -> dict | None:
        with nullcontext(connection) if connection is not None else self.connection() as c:
            row = c.execute(
                "SELECT data FROM game_analytics WHERE game_id=?", (game_id,)
            ).fetchone()
        return json.loads(row["data"]) if row else None

    def save_analytics(self, game_id: str, settings: dict, *, allow_online=False) -> dict:
        """Preferences use their own revision, independently of gameplay moves."""
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            exists = connection.execute("SELECT 1 FROM games WHERE id=?", (game_id,)).fetchone()
            if exists is None and allow_online:
                exists = connection.execute(
                    "SELECT 1 FROM online_games WHERE id=?", (game_id,)
                ).fetchone()
            if exists is None:
                raise ConflictError("Game not found.")
            row = connection.execute(
                "SELECT data FROM game_analytics WHERE game_id=?", (game_id,)
            ).fetchone()
            previous = json.loads(row["data"]) if row else None
            previous_values = (
                {key: value for key, value in previous.items() if key != "revision"}
                if previous
                else None
            )
            revision = previous.get("revision", 0) if previous else 0
            result = {**settings, "revision": revision + (previous_values != settings)}
            connection.execute(
                "INSERT INTO game_analytics(game_id,data) VALUES(?,?) "
                "ON CONFLICT(game_id) DO UPDATE SET data=excluded.data",
                (game_id, json.dumps(result, allow_nan=False)),
            )
            return result

    def advisor_analysis(
        self, game_id: str, key: str, revision: int, *, connection: sqlite3.Connection | None = None
    ) -> dict | None:
        with nullcontext(connection) if connection is not None else self.connection() as c:
            row = c.execute(
                "SELECT data FROM advisor_analysis WHERE game_id=? AND position_key=? AND revision=?",
                (game_id, key, revision),
            ).fetchone()
        return json.loads(row["data"]) if row else None

    @staticmethod
    def _replay_category(c: sqlite3.Connection, game: dict, account_id: str) -> str | None:
        if not (game.get("recorded_result") or {}).get("winner"):
            return None
        if game.get("online"):
            row = c.execute(
                "SELECT status FROM online_games WHERE id=? AND (attackers_id=? OR defenders_id=?)",
                (game["id"], account_id, account_id),
            ).fetchone()
            return "online" if row and row["status"] == "completed" else None
        row = c.execute(
            "SELECT category,data FROM games WHERE id=? AND owner_account_id=?",
            (game["id"], account_id),
        ).fetchone()
        return (
            row["category"]
            if row and (json.loads(row["data"]).get("recorded_result") or {}).get("winner")
            else None
        )

    def replay_requester(self, game: dict) -> str | None:
        """Validate the trusted request actor before registering shared work."""
        account_id = game.get("_analysis_account_id")
        if not account_id or not (game.get("recorded_result") or {}).get("winner"):
            return None
        with self.connection() as c:
            return account_id if self._replay_category(c, game, account_id) else None

    @staticmethod
    def _successful_replay_report(game: dict, report: dict | None) -> bool:
        return bool(
            (game.get("recorded_result") or {}).get("winner")
            and report
            and not report.get("partial")
            and any(usable_advisor_entry(entry) for entry in report.get("evaluations", []))
        )

    def _record_replay_analysis(
        self, c: sqlite3.Connection, game: dict, report: dict | None, account_ids: Iterable[str]
    ) -> None:
        if not self._successful_replay_report(game, report):
            return
        added = []
        for account_id in dict.fromkeys(account_ids):
            category = self._replay_category(c, game, account_id)
            if category:
                inserted = c.execute(
                    "INSERT OR IGNORE INTO replay_analysis_completions(account_id,category,game_id) VALUES(?,?,?)",
                    (account_id, category, game["id"]),
                ).rowcount
                if inserted:
                    added.append(account_id)
        if added:
            import time
            from .progression import award_achievements

            award_achievements(
                c, added, int(time.time() * 1_000_000), frozenset({"analyzed_replays"})
            )

    def record_replay_analysis(
        self, game: dict, report: dict | None, account_id: str | None
    ) -> None:
        """Cached reports: existing receipts are a read-only fast path.

        New receipts recheck authorization/completion under the writer lock and
        commit their automatic rewards atomically. Duplicate insertions are safe.
        """
        if not account_id or not self._successful_replay_report(game, report):
            return
        with self.connection() as c:
            category = self._replay_category(c, game, account_id)
            if not category:
                return
            if c.execute(
                "SELECT 1 FROM replay_analysis_completions WHERE account_id=? AND category=? AND game_id=?",
                (account_id, category, game["id"]),
            ).fetchone():
                return
            c.execute("BEGIN IMMEDIATE")
            self._record_replay_analysis(c, game, report, (account_id,))

    def save_analysis_entry(
        self,
        original: dict,
        snapshot: dict,
        entry: dict,
        *,
        advisor_revision: int | None = None,
        partial: bool = False,
        retry: bool = False,
        online: bool = False,
        requester_ids: Iterable[str] = (),
    ) -> dict:
        """Save late work only while the exact searched line remains retained.

        Moving or seeking does not destroy an opinion about a retained position.
        Deletion, a shortened branch and changed analytics preferences reject late
        writes. Player opinions are immutable per role once completed; advisor
        progress occupies a separate, revisioned collection.
        """
        game_id, key, cursor = original["id"], snapshot["position_key"], snapshot["cursor"]
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if online:
                # Online games are terminal and immutable here, so the retained
                # line cannot change; only confirm the record still exists.
                if (
                    connection.execute(
                        "SELECT 1 FROM online_games WHERE id=?", (game_id,)
                    ).fetchone()
                    is None
                ):
                    raise ConflictError("Game no longer exists.")
            else:
                row = connection.execute("SELECT data FROM games WHERE id=?", (game_id,)).fetchone()
                if row is None:
                    raise ConflictError("Game no longer exists.")
                current = json.loads(row["data"])
                if (
                    current.get("seed") != original.get("seed")
                    or current.get("ruleset") != original.get("ruleset")
                    or len(current["moves"]) < cursor
                    or current["moves"][:cursor] != original["moves"][:cursor]
                ):
                    raise ConflictError("The analyzed line is no longer retained.")
            if advisor_revision is not None:
                preferences = connection.execute(
                    "SELECT data FROM game_analytics WHERE game_id=?", (game_id,)
                ).fetchone()
                revision = json.loads(preferences["data"])["revision"] if preferences else 0
                if revision != advisor_revision:
                    raise ConflictError("The move advisor changed.")
                retained = connection.execute(
                    "SELECT data FROM advisor_analysis WHERE game_id=? AND position_key=? AND revision=?",
                    (game_id, key, advisor_revision),
                ).fetchone()
                report = {**snapshot, "evaluations": [entry], "partial": partial}
                report["hint"] = (
                    {"agent_id": "advisor", "move": entry["best_move"]}
                    if entry.get("best_move")
                    else None
                )
                if retained is not None:
                    completed = json.loads(retained["data"])
                    checkpoint = completed.get("partial")
                    if not checkpoint or completed.get("retired_partial"):
                        previous: dict = next(iter(completed["evaluations"]), {})
                        if not retry or (not checkpoint and usable_advisor_entry(previous)):
                            # Successful evaluations are immutable across attempts.
                            self._record_replay_analysis(
                                connection, original, completed, requester_ids
                            )
                            return completed
                        if not usable_advisor_entry(entry):
                            return completed
                        if partial:
                            work = ("completed_depth", "simulations", "searched_moves")
                            if checkpoint and tuple(entry.get(k) or 0 for k in work) <= tuple(
                                previous.get(k) or 0 for k in work
                            ):
                                return completed
                            # Activity is tracked by the executor while retrying.
                            # The saved checkpoint stays usable after interruption.
                            report["retired_partial"] = True
                    elif not partial and not usable_advisor_entry(entry):
                        # Keep the last usable checkpoint and stop background polls
                        # from rescheduling a search that has already failed.
                        report = {**completed, "retired_partial": True}
                connection.execute(
                    "INSERT INTO advisor_analysis(game_id,position_key,revision,data) VALUES(?,?,?,?) "
                    "ON CONFLICT(game_id,position_key,revision) DO UPDATE SET data=excluded.data",
                    (game_id, key, advisor_revision, json.dumps(report, allow_nan=False)),
                )
                self._record_replay_analysis(connection, original, report, requester_ids)
                return report
            row = connection.execute(
                "SELECT data FROM game_analysis WHERE game_id=? AND position_key=?", (game_id, key)
            ).fetchone()
            report = (
                json.loads(row["data"]) if row else {**snapshot, "evaluations": [], "hint": None}
            )
            if not any(item["agent_id"] == entry["agent_id"] for item in report["evaluations"]):
                report["evaluations"].append(entry)
                connection.execute(
                    "INSERT INTO game_analysis(game_id,position_key,data) VALUES(?,?,?) "
                    "ON CONFLICT(game_id,position_key) DO UPDATE SET data=excluded.data",
                    (game_id, key, json.dumps(report, allow_nan=False)),
                )
            return report

    @contextmanager
    def discard_games(
        self, versions: dict[str, int], *, archived_model: dict | None = None
    ) -> Iterator[None]:
        """Commit removals together, rolling back if a related catalog change fails.

        The caller may remove a registry file inside this transaction. Holding
        the writer lock prevents a replay seek or concurrent move from changing
        the selected records between consent validation and their removal.
        """
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            for game_id, expected_version in versions.items():
                cursor = connection.execute(
                    "DELETE FROM games WHERE id=? AND version=?", (game_id, expected_version)
                )
                if cursor.rowcount != 1:
                    raise ConflictError("This game changed. Reload it before deleting it.")
                connection.execute("DELETE FROM game_analysis WHERE game_id=?", (game_id,))
                connection.execute("DELETE FROM game_analytics WHERE game_id=?", (game_id,))
                connection.execute("DELETE FROM advisor_analysis WHERE game_id=?", (game_id,))
            if archived_model is not None:
                connection.execute(
                    "INSERT OR IGNORE INTO model_history(id,data) VALUES(?,?)",
                    (archived_model["id"], json.dumps(archived_model)),
                )
            yield

    def delete_game(self, game_id: str, expected_version: int) -> None:
        with self.discard_games({game_id: expected_version}):
            pass

    def players(self, *, include_deleted: bool = False) -> list[dict]:
        owner = owner_scope()
        with self.connection() as connection:
            result = [
                dict(row)
                for row in connection.execute(
                    "SELECT * FROM players "
                    + "WHERE 1=1 "
                    + ("" if include_deleted else "AND deleted_at IS NULL ")
                    + ("AND owner_account_id=? " if owner else "")
                    + "ORDER BY name,id",
                    (owner,) if owner else (),
                )
            ]
        runes = self.runes(f"player:{player['id']}" for player in result)
        return [{**player, "rune": runes[f"player:{player['id']}"]} for player in result]

    def archive_model(self, metadata: dict) -> None:
        """Retain display provenance for pre-snapshot games, never model weights."""
        with self.connection() as connection:
            connection.execute(
                "INSERT OR IGNORE INTO model_history(id,data) VALUES(?,?)",
                (metadata["id"], json.dumps(metadata)),
            )

    def historical_models(self) -> list[dict]:
        with self.connection() as connection:
            rows = connection.execute("SELECT data FROM model_history").fetchall()
        return [json.loads(row["data"]) for row in rows]

    def save_job(self, job: dict) -> None:
        with self.connection() as connection:
            connection.execute(
                "INSERT INTO jobs(id,created_at,data) VALUES(?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                (job["id"], job["created_at"], json.dumps(job)),
            )

    def get_job(self, job_id: str) -> dict | None:
        with self.connection() as connection:
            row = connection.execute("SELECT data FROM jobs WHERE id=?", (job_id,)).fetchone()
        return json.loads(row["data"]) if row else None

    @contextmanager
    def discard_job(self, job_id: str) -> Iterator[None]:
        """Remove a job only if its related filesystem cleanup also succeeds."""
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            cursor = connection.execute("DELETE FROM jobs WHERE id=?", (job_id,))
            if cursor.rowcount != 1:
                raise ConflictError("Training job not found.")
            yield

    def job_ids(self) -> set[str]:
        with self.connection() as connection:
            return {row["id"] for row in connection.execute("SELECT id FROM jobs")}

    @contextmanager
    def discard_jobs(self, job_ids: list[str]) -> Iterator[None]:
        """Commit all study participants together, after directory staging."""
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            for identifier in job_ids:
                if connection.execute("DELETE FROM jobs WHERE id=?", (identifier,)).rowcount != 1:
                    raise ConflictError(
                        "A participating training job changed; refresh the study preview."
                    )
            yield

    def jobs(self, *, statuses: tuple[str, ...] | None = None, summary: bool = False) -> list[dict]:
        if statuses is not None and not statuses:
            return []
        # Avoid decoding archived histories merely to render the navigator or
        # find active leases. This projection never changes the retained row.
        column = (
            "json_remove(data, '$.progress.history', '$.progress.trial_progress.history', "
            "'$.progress.metrics.self_play', '$.progress.metrics.evaluation.games', "
            "'$.result.trials', '$.progress.trials', '$.progress.experiment_identity', "
            "'$.result.history', '$.result.metrics.self_play', '$.logs')"
            if summary
            else "data"
        )
        if summary:
            # New imports retain their full original documents but cache every
            # large report/metadata projection. Replace those fields in SQLite
            # before Python decoding; later renames still come from the live row.
            column = (
                "CASE WHEN json_type(data, '$._import_reports.metrics')='object' THEN "
                "json_patch(json_remove(data, '$.progress', '$.result', '$.metrics', "
                "'$.provenance', '$.software', '$.logs', '$._import_reports'), "
                "json_extract(data, '$._import_reports')) ELSE " + column + " END"
            )
        where = (
            f"WHERE json_extract(data, '$.status') IN ({','.join('?' for _ in statuses)})"
            if statuses is not None
            else ""
        )
        with self.connection() as connection:
            rows = connection.execute(
                f"SELECT {column} AS data FROM jobs {where} ORDER BY created_at DESC,id",
                statuses or (),
            ).fetchall()
        return [json.loads(row["data"]) for row in rows]

    def active_worker_jobs(self) -> dict[str, int]:
        with self.connection() as connection:
            rows = connection.execute(
                "SELECT worker_id, count(*) AS active FROM ("
                "SELECT json_extract(data, '$.worker_id') AS worker_id FROM jobs "
                "WHERE json_extract(data, '$.status') IN ('running','cancelling') "
                "UNION ALL SELECT json_extract(data, '$.remote.worker_id') FROM tournaments "
                "WHERE json_extract(data, '$.status') = 'running' "
                "AND json_extract(data, '$.remote.expires') > unixepoch('now')) "
                "WHERE worker_id IS NOT NULL GROUP BY worker_id"
            ).fetchall()
        return {row["worker_id"]: row["active"] for row in rows if row["worker_id"] is not None}

    def create_worker(self, worker: dict, token_hash: str) -> None:
        with self.connection() as connection:
            connection.execute(
                "INSERT INTO training_workers(id,token_hash,data) VALUES(?,?,?)",
                (worker["id"], token_hash, json.dumps(worker)),
            )

    def save_worker(self, worker: dict) -> None:
        with self.connection() as connection:
            connection.execute(
                "UPDATE training_workers SET data=? WHERE id=?",
                (json.dumps(worker), worker["id"]),
            )

    def get_worker(self, worker_id: str) -> dict | None:
        with self.connection() as connection:
            row = connection.execute(
                "SELECT data FROM training_workers WHERE id=?", (worker_id,)
            ).fetchone()
        return json.loads(row["data"]) if row else None

    def worker_for_token(self, token_hash: str) -> dict | None:
        with self.connection() as connection:
            row = connection.execute(
                "SELECT data FROM training_workers WHERE token_hash=?", (token_hash,)
            ).fetchone()
        return json.loads(row["data"]) if row else None

    def workers(self) -> list[dict]:
        with self.connection() as connection:
            rows = connection.execute("SELECT data FROM training_workers ORDER BY id").fetchall()
        return [json.loads(row["data"]) for row in rows]

    def save_tournament(self, tournament: dict) -> None:
        with self.connection() as connection:
            connection.execute(
                "INSERT INTO tournaments(id,created_at,data) VALUES(?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                (tournament["id"], tournament["created_at"], json.dumps(tournament)),
            )

    def get_tournament(self, tournament_id: str, *, summary: bool = False) -> dict | None:
        column = "json_remove(data, '$.result')" if summary else "data"
        with self.connection() as connection:
            row = connection.execute(
                f"SELECT {column} FROM tournaments WHERE id=?", (tournament_id,)
            ).fetchone()
        return json.loads(row[0]) if row else None

    def renew_tournament_lease(self, tournament_id: str, expires: float) -> None:
        with self.connection() as connection:
            connection.execute(
                "UPDATE tournaments SET data=json_set(data, '$.remote.expires', ?) "
                "WHERE id=? AND json_extract(data, '$.status')='running'",
                (expires, tournament_id),
            )

    def tournaments(self, *, summary: bool = False) -> list[dict]:
        # Avoid decoding retained match histories merely to render the navigator
        # or find an active worker. The projection never changes the stored row.
        column = "json_remove(data, '$.result')" if summary else "data"
        with self.connection() as connection:
            rows = connection.execute(
                f"SELECT {column} AS data FROM tournaments ORDER BY created_at DESC,id"
            ).fetchall()
        return [json.loads(row["data"]) for row in rows]

    def remote_tournaments(self, worker_id: str | None = None) -> list[dict]:
        """Read lease metadata without decoding retained replays on worker polls."""
        if worker_id is None:
            where = "json_type(data, '$.remote') = 'object' AND json_extract(data, '$.status') = 'running'"
            params: tuple = ()
        else:
            where = "json_extract(data, '$.remote.target_worker_id') = ?"
            params = (worker_id,)
        with self.connection() as connection:
            rows = connection.execute(
                f"SELECT json_remove(data, '$.result') FROM tournaments WHERE {where} ORDER BY created_at,id",
                params,
            )
            return [json.loads(row[0]) for row in rows]

    def update_tournament(
        self,
        tournament_id: str,
        changes: dict,
        *,
        running: bool = False,
        result_fields: dict | None = None,
    ) -> None:
        """Merge fields transactionally; never resurrect a deleted or stopped run."""
        with self.connection() as connection:
            self._merge_tournament(
                connection, tournament_id, changes, running=running, result_fields=result_fields
            )

    @staticmethod
    def _merge_tournament(connection, tournament_id, changes, *, running, result_fields):
        fields = [(f"$.{key}", value) for key, value in changes.items()]
        fields.extend((f"$.result.{key}", value) for key, value in (result_fields or {}).items())
        if not fields:
            return
        arguments = ", ".join("?, json(?)" for _ in fields)
        values = [
            item
            for key, value in fields
            for item in (key, json.dumps(value, separators=(",", ":"), allow_nan=False))
        ]
        guard = " AND json_extract(data, '$.status')='running'" if running else ""
        connection.execute(
            f"UPDATE tournaments SET data=json_set(data, {arguments}) WHERE id=?{guard}",
            (*values, tournament_id),
        )

    def settle_tournament(
        self,
        tournament_id: str,
        *,
        status: str,
        ended_at: str,
        error: str | None = None,
        honor_cancel: bool = False,
        remote_fields: dict | None = None,
    ) -> dict | None:
        """Settle both progress copies from the last committed result.

        The guarded transaction preserves any terminal state that already won
        the race. It returns a summary without decoding the retained replays.
        """
        with self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT json_remove(data, '$.result') AS data, "
                "json_type(data, '$.result')='object' AS has_result, "
                "json_extract(data, '$.result.performance') AS performance, "
                "json_extract(data, '$.result.truncated') AS truncated "
                "FROM tournaments WHERE id=?",
                (tournament_id,),
            ).fetchone()
            if row is None:
                return None
            record = json.loads(row["data"])
            if record["status"] != "running":
                return record
            remote = record.get("remote", {})
            if honor_cancel and remote.get("cancel_requested"):
                status, error = "cancelled", None
            changes: dict = {"status": status, "ended_at": ended_at, "error": error}
            if remote_fields:
                changes["remote"] = {**remote, **remote_fields}
            progress = record.get("progress", {})
            performance = json.loads(row["performance"] or "null") or {}
            counts = terminal_game_counts(progress, performance, row["truncated"])
            result_fields = None
            if counts:
                changes["progress"] = {**progress, **counts}
                if row["has_result"]:
                    result_fields = {"performance": {**performance, **counts}}
            self._merge_tournament(
                connection, tournament_id, changes, running=True, result_fields=result_fields
            )
        return {**record, **changes}

    def fail_running_tournament(
        self, tournament_id: str, *, ended_at: str, error: str
    ) -> dict | None:
        """Reconcile a lost executor while honoring a pending remote stop."""
        return self.settle_tournament(
            tournament_id,
            status="failed",
            ended_at=ended_at,
            error=error,
            honor_cancel=True,
        )

    def delete_tournament(self, tournament_id: str) -> bool:
        with self.connection() as connection:
            cursor = connection.execute("DELETE FROM tournaments WHERE id=?", (tournament_id,))
        return cursor.rowcount == 1
