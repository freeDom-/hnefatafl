"""Real-SQLite integrity, trigger and hardening-migration coverage."""

import json
import logging
import sqlite3

import pytest

from hnefatafl.database_integrity import (
    GAME_CATEGORIES,
    DatabaseIntegrityError,
    configure_connection,
)
from hnefatafl.online_migrations import SCHEMA_VERSION
from hnefatafl.storage import Store

JSON_TRIGGERS = (
    "games_data_json_insert_guard",
    "games_data_json_update_guard",
    "jobs_data_json_insert_guard",
    "jobs_data_json_update_guard",
    "model_history_data_json_insert_guard",
    "model_history_data_json_update_guard",
    "tournaments_data_json_insert_guard",
    "tournaments_data_json_update_guard",
    "training_workers_data_json_insert_guard",
    "training_workers_data_json_update_guard",
    "game_analysis_data_json_insert_guard",
    "game_analysis_data_json_update_guard",
    "game_analytics_data_json_insert_guard",
    "game_analytics_data_json_update_guard",
    "advisor_analysis_data_json_insert_guard",
    "advisor_analysis_data_json_update_guard",
    "league_audit_details_json_insert_guard",
    "league_audit_details_json_update_guard",
    "player_tournament_audit_details_json_insert_guard",
    "player_tournament_audit_details_json_update_guard",
)


def insert_account(connection, identifier="account", role="USER"):
    connection.execute(
        "INSERT INTO accounts(id,username,email,password_hash,role,active,created_at) "
        "VALUES(?,?,?,?,?,1,1)",
        (identifier, identifier, f"{identifier}@example.test", "hash", role),
    )


def insert_game(
    connection,
    identifier="game",
    *,
    owner="account",
    category="account-single-player",
    data=None,
):
    connection.execute(
        "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
        "VALUES(?,0,'now',?,?,?)",
        (
            identifier,
            json.dumps({"id": identifier} if data is None else data),
            owner,
            category,
        ),
    )


def pre_hardening(path):
    """Create a representative schema-26 database through the current store.

    The hardening migration is then reverted on a raw connection so upgrade
    tests exercise the actual table-reconstruction path rather than an empty
    database. Raw SQLite connections intentionally leave foreign keys off, which
    also lets tests seed the historical inconsistencies the preflight must find.
    """
    Store(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute("PRAGMA foreign_keys=OFF")
        for trigger in JSON_TRIGGERS:
            connection.execute(f"DROP TRIGGER IF EXISTS {trigger}")
        connection.execute(
            """CREATE TABLE account_tokens_old_style (
                account_id TEXT NOT NULL,
                purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
                token_hash TEXT NOT NULL UNIQUE, email_version INTEGER NOT NULL,
                address_hash TEXT NOT NULL, created_at REAL NOT NULL, expires REAL NOT NULL,
                consumed_at REAL, PRIMARY KEY(account_id,purpose))"""
        )
        connection.execute(
            """INSERT INTO account_tokens_old_style
               SELECT account_id,purpose,token_hash,email_version,address_hash,
                      created_at,expires,consumed_at FROM account_tokens"""
        )
        connection.execute("DROP TABLE account_tokens")
        connection.execute("ALTER TABLE account_tokens_old_style RENAME TO account_tokens")
        connection.execute("CREATE INDEX account_token_expiry ON account_tokens(expires)")
        connection.execute(
            """CREATE TABLE account_mail_old_style (
                account_id TEXT NOT NULL,
                purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
                generation TEXT NOT NULL, email_version INTEGER NOT NULL,
                address_hash TEXT NOT NULL, status TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL,
                next_attempt REAL NOT NULL, lease_id TEXT, lease_until REAL,
                PRIMARY KEY(account_id,purpose))"""
        )
        connection.execute(
            """INSERT INTO account_mail_old_style
               SELECT account_id,purpose,generation,email_version,address_hash,status,
                      attempts,created_at,next_attempt,lease_id,lease_until FROM account_mail"""
        )
        connection.execute("DROP TABLE account_mail")
        connection.execute("ALTER TABLE account_mail_old_style RENAME TO account_mail")
        connection.execute("CREATE INDEX account_mail_due ON account_mail(status,next_attempt)")
        connection.execute(
            """CREATE TABLE games_old_style (
                id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at TEXT NOT NULL,
                data TEXT NOT NULL, owner_account_id TEXT REFERENCES accounts(id),
                category TEXT NOT NULL DEFAULT 'account-single-player')"""
        )
        connection.execute(
            """INSERT INTO games_old_style
               SELECT id,version,created_at,data,owner_account_id,category FROM games"""
        )
        connection.execute("DROP TABLE games")
        connection.execute("ALTER TABLE games_old_style RENAME TO games")
        connection.execute("CREATE INDEX games_owner ON games(owner_account_id)")
        connection.execute(
            "CREATE INDEX games_category_owner ON games(category,owner_account_id,created_at DESC)"
        )
        connection.execute(
            "CREATE TABLE IF NOT EXISTS game_participants ("
            "game_id TEXT NOT NULL REFERENCES games(id), side TEXT NOT NULL, "
            "account_id TEXT NOT NULL REFERENCES accounts(id), PRIMARY KEY(game_id,side))"
        )
        connection.execute("PRAGMA user_version=26")
        connection.commit()
    finally:
        connection.close()


def schema_snapshot(path):
    connection = sqlite3.connect(path)
    try:
        rows = connection.execute(
            "SELECT type,name,sql FROM sqlite_master "
            "WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
        ).fetchall()
        return [(kind, name, sql) for kind, name, sql in rows]
    finally:
        connection.close()


def test_every_application_connection_enforces_foreign_keys(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    for reuse_writer in (False, True, False, True):
        with store.connection(reuse_writer=reuse_writer) as connection:
            assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    # A separately configured raw connection has the same verified contract.
    connection = sqlite3.connect(tmp_path / "db.sqlite3")
    try:
        configure_connection(connection, wait_ms=250)
        assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        connection.close()


def test_invalid_foreign_keys_are_rejected_and_valid_relationships_work(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection)
        insert_game(connection)
        connection.execute(
            "INSERT INTO account_tokens VALUES('account','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('account','verify','generation',1,'address','pending',0,1,1,NULL,NULL)"
        )
        assert connection.execute("SELECT COUNT(*) FROM account_tokens").fetchone()[0] == 1
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            connection.execute("INSERT INTO sessions VALUES('session','missing',999,'csrf')")
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            connection.execute(
                "INSERT INTO account_tokens VALUES('missing','reset','other',1,'address',1,2,NULL)"
            )
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            connection.execute(
                "INSERT INTO account_mail VALUES"
                "('missing','reset','generation',1,'address','pending',0,1,1,NULL,NULL)"
            )
        connection.rollback()


def test_account_token_and_mail_rows_cascade_with_their_account(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection, "removed")
        connection.execute(
            "INSERT INTO account_tokens VALUES('removed','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('removed','verify','generation',1,'address','sent',1,1,1,NULL,NULL)"
        )
        connection.execute("DELETE FROM accounts WHERE id='removed'")
        assert connection.execute("SELECT COUNT(*) FROM account_tokens").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM account_mail").fetchone()[0] == 0


def test_games_category_and_json_are_enforced_by_sqlite(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection)
        for category in GAME_CATEGORIES:
            insert_game(connection, f"game-{category}", category=category)
        with pytest.raises(sqlite3.IntegrityError, match="category"):
            insert_game(connection, "unsupported", category="player-tournament")
        with pytest.raises(sqlite3.IntegrityError, match="JSON"):
            connection.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('bad-json',0,'now','not-json','account','local')"
            )
        # Arrays are syntactically JSON but not a game document.
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('legacy-json',0,'now','[]','account','local')"
            )


def test_stored_category_check_matches_the_application_definition(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        sql = connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='games'"
        ).fetchone()[0]
    allowed = ", ".join(repr(value) for value in GAME_CATEGORIES)
    assert f"CHECK(category IN ({allowed}))" in sql
    # Online games have their own table and never duplicate a games row.
    with store.connection() as connection:
        online_sql = connection.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='online_games'"
        ).fetchone()[0]
    assert "CHECK(category='online')" in online_sql


def test_json_document_triggers_reject_malformed_values(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection)
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute("INSERT INTO jobs(id,created_at,data) VALUES('job','now','nope')")
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute("INSERT INTO model_history(id,data) VALUES('model','[not-json')")
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(
                "INSERT INTO game_analysis(game_id,position_key,data) VALUES('game','key','')"
            )
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(
                "INSERT INTO league_audit(actor_id,action,season_id,at,reason,details) "
                "VALUES(NULL,'test',NULL,1,'reason','not-json')"
            )
        connection.execute("INSERT INTO jobs(id,created_at,data) VALUES('valid','now','{}')")
        connection.execute(
            "INSERT INTO league_audit(actor_id,action,season_id,at,reason,details) "
            "VALUES(NULL,'test',NULL,1,'reason','null')"
        )


def test_migration_preserves_populated_legacy_rows(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "retained", category="local")
        connection.execute(
            "INSERT INTO jobs(id,created_at,data) VALUES('job','now',?)",
            (json.dumps({"id": "job", "status": "completed"}),),
        )
        connection.execute(
            "INSERT INTO account_tokens VALUES('account','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('account','verify','generation',1,'address','pending',0,1,1,NULL,NULL)"
        )
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert tuple(connection.execute("SELECT id,category FROM games").fetchone()) == (
            "retained",
            "local",
        )
        assert json.loads(connection.execute("SELECT data FROM jobs").fetchone()[0])["id"] == "job"
        assert connection.execute("SELECT COUNT(*) FROM account_tokens").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM account_mail").fetchone()[0] == 1
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert not connection.execute(
            "SELECT 1 FROM sqlite_master WHERE name='game_participants'"
        ).fetchone()
        token_fks = {
            row[2] for row in connection.execute("PRAGMA foreign_key_list(account_tokens)")
        }
        assert token_fks == {"accounts"}
        assert (
            connection.execute("SELECT sql FROM sqlite_master WHERE name='games'")
            .fetchone()[0]
            .count("CHECK(category IN")
            == 1
        )


def test_fresh_and_migrated_schemas_are_equivalent(tmp_path):
    migrated = tmp_path / "migrated.sqlite3"
    fresh = tmp_path / "fresh.sqlite3"
    pre_hardening(migrated)
    Store(migrated)
    Store(fresh)
    assert schema_snapshot(migrated) == schema_snapshot(fresh)


def test_rebuild_preserves_additional_indexes_and_triggers(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute("CREATE INDEX games_by_version ON games(version)")
        connection.execute(
            """CREATE TRIGGER games_positive_version BEFORE INSERT ON games
            WHEN NEW.version<0 BEGIN SELECT RAISE(ABORT,'negative version'); END"""
        )
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='games_by_version'"
        ).fetchone()
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='games_positive_version'"
        ).fetchone()
        insert_game(connection, "valid")
        with pytest.raises(sqlite3.IntegrityError, match="negative version"):
            connection.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('invalid',-1,'now','{}','account','local')"
            )


def test_reopening_a_migrated_database_does_not_reapply_migration(tmp_path, monkeypatch):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    Store(path)
    before = schema_snapshot(path)

    def fail_rebuild(_connection):
        raise AssertionError("migration rebuild ran again")

    monkeypatch.setattr("hnefatafl.database_integrity._rebuild_games", fail_rebuild)
    Store(path)
    assert schema_snapshot(path) == before
    with Store(path).connection() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION


@pytest.mark.parametrize(
    "mutate,message",
    [
        (
            lambda c: c.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('orphan',0,'now','{}','missing','account-single-player')"
            ),
            "Foreign-key violations",
        ),
        (
            lambda c: c.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('bad-category',0,'now','{}',NULL,'legacy-mode')"
            ),
            "unsupported values",
        ),
        (
            lambda c: c.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('bad-json',0,'now','not-json',NULL,'local')"
            ),
            "malformed JSON",
        ),
    ],
)
def test_ambiguous_integrity_failures_block_migration_and_preserve_data(tmp_path, mutate, message):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        mutate(connection)
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match=message):
        Store(path)

    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM game_participants").fetchone()[0] == 0


def test_populated_game_participants_blocks_without_discarding_rows(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection, "first")
        insert_game(connection, "game", owner="first")
        connection.execute("INSERT INTO game_participants VALUES('game','attackers','first')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="game_participants contains 1"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute(
            "SELECT game_id,side,account_id FROM game_participants"
        ).fetchone() == ("game", "attackers", "first")


def test_orphaned_ephemeral_account_state_is_removed_and_reported(tmp_path, caplog):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute("INSERT INTO sessions VALUES('orphan-session','missing',999,'csrf')")
        connection.execute(
            "INSERT INTO account_tokens VALUES('missing','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('missing','verify','generation',1,'address','pending',0,1,1,NULL,NULL)"
        )
        connection.commit()
    finally:
        connection.close()

    with caplog.at_level(logging.WARNING, logger="hnefatafl.database_integrity"):
        Store(path)
    assert "account_mail=1" in caplog.text
    assert "account_tokens=1" in caplog.text
    assert "sessions=1" in caplog.text
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        for table in ("sessions", "account_tokens", "account_mail"):
            assert connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0


def test_failed_rebuild_rolls_back_the_whole_migration(tmp_path, monkeypatch):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "retained")
        connection.commit()
    finally:
        connection.close()

    def fail(_connection):
        raise RuntimeError("injected rebuild failure")

    monkeypatch.setattr("hnefatafl.database_integrity._rebuild_games", fail)
    with pytest.raises(RuntimeError, match="injected rebuild failure"):
        Store(path)

    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE name='game_participants'"
        ).fetchone()
        # The rejected transaction did not leave the new ledger constraint behind.
        token_fks = connection.execute("PRAGMA foreign_key_list(account_tokens)").fetchall()
        assert token_fks == []


def test_connection_is_usable_after_constraint_failure(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection(reuse_writer=True) as connection:
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute("INSERT INTO sessions VALUES('session','missing',999,'csrf')")
    with store.connection(reuse_writer=True) as connection:
        assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        insert_account(connection)
        connection.execute("INSERT INTO sessions VALUES('session','account',999,'csrf')")
