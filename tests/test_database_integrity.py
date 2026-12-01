"""Real-SQLite integrity, trigger and hardening-migration coverage."""

import json
import logging
import sqlite3

import pytest

from hnefatafl.database_integrity import (
    ACCOUNT_MAIL_HARDENED_SQL,
    ACCOUNT_TOKENS_HARDENED_SQL,
    APPEND_ONLY_TABLES,
    GAME_CATEGORIES,
    GAMES_HARDENED_SQL,
    DatabaseIntegrityError,
    _normalise_schema_sql,
    append_only_trigger_sql,
    configure_connection,
    json_guard_sql,
    validate_restore_candidate,
    verify_hardened_schema,
)
from hnefatafl.online_migrations import SCHEMA_VERSION
from hnefatafl.storage import Store

JSON_TRIGGERS = (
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
    "player_tournament_audit_details_json_insert_guard",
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
        with pytest.raises(sqlite3.IntegrityError, match="CHECK constraint"):
            connection.execute(
                "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
                "VALUES('bad-json',0,'now','not-json','account','local')"
            )
        # Arrays are syntactically JSON but not a game document.
        with pytest.raises(sqlite3.IntegrityError, match="CHECK constraint"):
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
        triggers = {
            row[0]
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='trigger'")
        }
        for table in APPEND_ONLY_TABLES:
            assert f"{table}_update_immutable" in triggers
            assert f"{table}_delete_immutable" in triggers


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


def test_games_uses_only_the_table_json_check(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        triggers = {
            row[0]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='games'"
            )
        }
    assert not any(name.startswith("games_data_json_") for name in triggers)


def test_schema_27_reconstruction_is_not_repeated_by_a_future_version(tmp_path, monkeypatch):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    Store(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute("ALTER TABLE games ADD COLUMN future_marker TEXT")
        insert_account(connection)
        connection.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id,category,future_marker) "
            "VALUES('future',0,'now','{}','account','local','kept')"
        )
        connection.commit()
    finally:
        connection.close()

    def fail_rebuild(_connection):
        raise AssertionError("schema-27 reconstruction ran again")

    monkeypatch.setattr("hnefatafl.database_integrity._rebuild_games", fail_rebuild)
    monkeypatch.setattr("hnefatafl.storage.SCHEMA_VERSION", 28)
    upgraded = Store(path)
    with upgraded.connection() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 28
        assert tuple(
            connection.execute(
                "SELECT future_marker,category,data FROM games WHERE id='future'"
            ).fetchone()
        ) == ("kept", "local", "{}")


def test_rebuild_preserves_views_and_cross_table_triggers(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection)
        connection.execute("CREATE VIEW game_categories AS SELECT id,category FROM games")
        connection.execute(
            """CREATE TRIGGER account_with_games_immutable BEFORE DELETE ON accounts
            WHEN EXISTS(SELECT 1 FROM games WHERE owner_account_id=OLD.id)
            BEGIN SELECT RAISE(ABORT,'account still owns games'); END"""
        )
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        assert tuple(connection.execute("SELECT id,category FROM game_categories").fetchone()) == (
            "game",
            "account-single-player",
        )
        with pytest.raises(sqlite3.IntegrityError, match="still owns games"):
            connection.execute("DELETE FROM accounts WHERE id='account'")
        connection.rollback()


def test_multi_level_views_are_recreated_before_validation(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "view-game")
        # Alphabetical order (a_middle, m_top, z_base) is not dependency order.
        connection.execute("CREATE VIEW z_base AS SELECT id,category FROM games")
        connection.execute("CREATE VIEW a_middle AS SELECT id FROM z_base")
        connection.execute("CREATE VIEW m_top AS SELECT id FROM a_middle")
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        assert connection.execute("SELECT id FROM m_top").fetchone()[0] == "view-game"
        assert connection.execute("SELECT id FROM a_middle").fetchone()[0] == "view-game"
        assert connection.execute("SELECT id FROM z_base").fetchone()[0] == "view-game"


def test_recreated_trigger_referencing_removed_table_rolls_back(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection)
        connection.execute(
            """CREATE TRIGGER operator_removed_table_trigger AFTER INSERT ON accounts
            BEGIN INSERT INTO game_participants(game_id,side,account_id)
            VALUES('game','attackers',NEW.id); END"""
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="operator_removed_table_trigger"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' "
            "AND name='operator_removed_table_trigger'"
        ).fetchone()
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='game_participants'"
        ).fetchone()


def test_recreated_trigger_with_missing_column_rolls_back(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute("CREATE TABLE cleanup_audit(value TEXT)")
        connection.execute(
            """CREATE TRIGGER operator_bad_column_trigger AFTER UPDATE ON accounts
            BEGIN INSERT INTO cleanup_audit VALUES(OLD.nonexistent); END"""
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="operator_bad_column_trigger"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' "
            "AND name='operator_bad_column_trigger'"
        ).fetchone()


def test_multiple_triggers_keep_creation_order(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute("CREATE TABLE trigger_order(value TEXT)")
        # Names sort opposite to creation order; rowid order must be preserved.
        connection.execute(
            """CREATE TRIGGER zzz_first AFTER UPDATE ON accounts
            BEGIN INSERT INTO trigger_order VALUES('first'); END"""
        )
        connection.execute(
            """CREATE TRIGGER aaa_second AFTER UPDATE ON accounts
            BEGIN INSERT INTO trigger_order VALUES('second'); END"""
        )
        connection.execute("UPDATE accounts SET last_login=2 WHERE id='account'")
        before = [row[0] for row in connection.execute("SELECT value FROM trigger_order")]
        connection.execute("DELETE FROM trigger_order")
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        connection.execute("UPDATE accounts SET last_login=3 WHERE id='account'")
        after = [row[0] for row in connection.execute("SELECT value FROM trigger_order")]
    assert after == before


def test_instead_of_view_trigger_is_validated_and_preserved(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute("CREATE VIEW account_view AS SELECT id,username FROM accounts")
        connection.execute(
            """CREATE TRIGGER account_view_update INSTEAD OF UPDATE ON account_view
            BEGIN UPDATE accounts SET username=NEW.username WHERE id=OLD.id; END"""
        )
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        connection.execute("UPDATE account_view SET username='Renamed' WHERE id='account'")
        assert (
            connection.execute("SELECT username FROM accounts WHERE id='account'").fetchone()[0]
            == "Renamed"
        )


def test_unsupported_dependency_rolls_back_without_losing_schema_or_data(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection)
        connection.execute("CREATE VIEW obsolete_participants AS SELECT * FROM game_participants")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="obsolete_participants"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='view' AND name='obsolete_participants'"
        ).fetchone()
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='game_participants'"
        ).fetchone()


def test_preflight_accepts_an_older_schema_lacking_newer_tables_and_columns(tmp_path):
    path = tmp_path / "legacy8.sqlite3"
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            "CREATE TABLE accounts(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE COLLATE NOCASE,"
            "email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,"
            "active INTEGER NOT NULL DEFAULT 1,created_at REAL NOT NULL,last_login REAL,"
            "display_name TEXT)"
        )
        connection.execute(
            "INSERT INTO accounts VALUES('one','Admin','admin@example.test','hash','ADMIN',1,1,NULL,NULL)"
        )
        connection.execute(
            "CREATE TABLE games(id TEXT PRIMARY KEY,version INTEGER NOT NULL,"
            "created_at TEXT NOT NULL,data TEXT NOT NULL)"
        )
        connection.execute(
            "ALTER TABLE games ADD COLUMN owner_account_id TEXT REFERENCES accounts(id)"
        )
        connection.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id) "
            "VALUES('game',0,'before','{}','one')"
        )
        connection.execute("PRAGMA user_version=8")
        connection.commit()
    finally:
        connection.close()

    store = Store(path)
    with store.connection() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM online_games").fetchone()[0] == 0
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_malformed_jobs_block_before_the_expression_index_is_created(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute("DROP INDEX jobs_status")
        connection.execute(
            "INSERT INTO jobs(id,created_at,data) VALUES('bad-job','now','not-json')"
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="jobs.data"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT data FROM jobs").fetchone()[0] == "not-json"
        assert not connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='jobs_status'"
        ).fetchone()


def test_malformed_game_document_blocks_before_historical_backfill(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
            "VALUES('bad-game',0,'now','not-json',NULL,'local')"
        )
        connection.execute("PRAGMA user_version=20")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="games.data"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 20
        assert (
            connection.execute("SELECT data FROM games WHERE id='bad-game'").fetchone()[0]
            == "not-json"
        )


def test_missing_json_functionality_fails_before_schema_changes(tmp_path, monkeypatch):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)

    def unavailable(_connection):
        raise DatabaseIntegrityError("SQLite JSON1 support is required")

    monkeypatch.setattr("hnefatafl.database_integrity._require_json1", unavailable)
    with pytest.raises(DatabaseIntegrityError, match="JSON1"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM game_participants").fetchone()[0] == 0


# (name, insert SQL, update SQL, upsert SQL or None, nullable, setup SQL)
JSON_GUARD_CASES = (
    (
        "jobs",
        "INSERT INTO jobs(id,created_at,data) VALUES('doc','now',?)",
        "UPDATE jobs SET data=? WHERE id='doc'",
        "INSERT INTO jobs(id,created_at,data) VALUES('doc','now',?) "
        "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "model_history",
        "INSERT INTO model_history(id,data) VALUES('doc',?)",
        "UPDATE model_history SET data=? WHERE id='doc'",
        "INSERT INTO model_history(id,data) VALUES('doc',?) "
        "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "tournaments",
        "INSERT INTO tournaments(id,created_at,data) VALUES('doc','now',?)",
        "UPDATE tournaments SET data=? WHERE id='doc'",
        "INSERT INTO tournaments(id,created_at,data) VALUES('doc','now',?) "
        "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "training_workers",
        "INSERT INTO training_workers(id,token_hash,data) VALUES('doc','token',?)",
        "UPDATE training_workers SET data=? WHERE id='doc'",
        "INSERT INTO training_workers(id,token_hash,data) VALUES('doc','token',?) "
        "ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "game_analysis",
        "INSERT INTO game_analysis(game_id,position_key,data) VALUES('g','key',?)",
        "UPDATE game_analysis SET data=? WHERE game_id='g' AND position_key='key'",
        "INSERT INTO game_analysis(game_id,position_key,data) VALUES('g','key',?) "
        "ON CONFLICT(game_id,position_key) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "game_analytics",
        "INSERT INTO game_analytics(game_id,data) VALUES('g',?)",
        "UPDATE game_analytics SET data=? WHERE game_id='g'",
        "INSERT INTO game_analytics(game_id,data) VALUES('g',?) "
        "ON CONFLICT(game_id) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "advisor_analysis",
        "INSERT INTO advisor_analysis(game_id,position_key,revision,data) VALUES('g','key',0,?)",
        "UPDATE advisor_analysis SET data=? WHERE game_id='g' AND position_key='key' AND revision=0",
        "INSERT INTO advisor_analysis(game_id,position_key,revision,data) VALUES('g','key',0,?) "
        "ON CONFLICT(game_id,position_key,revision) DO UPDATE SET data=excluded.data",
        False,
        (),
    ),
    (
        "league_audit",
        "INSERT INTO league_audit(actor_id,action,season_id,at,reason,details) "
        "VALUES(NULL,'test',NULL,1,'reason',?)",
        "UPDATE league_audit SET details=? WHERE action='test'",
        None,
        False,
        (),
    ),
    (
        "player_tournament_audit",
        "INSERT INTO player_tournament_audit"
        "(tournament_id,actor_id,action,note,details,at) "
        "VALUES('tournament',NULL,'test',NULL,?,1)",
        "UPDATE player_tournament_audit SET details=? WHERE action='test'",
        None,
        True,
        (
            "INSERT INTO player_tournaments"
            "(id,name,ruleset,format,status,review_state,capacity,match_legs,"
            "time_per_move,created_by,created_at,version) "
            "VALUES('tournament','Test','brandubh','double_elimination','registration',"
            "'ok',2,1,60,'account',1,0)",
        ),
    ),
)


@pytest.mark.parametrize("case", JSON_GUARD_CASES, ids=[case[0] for case in JSON_GUARD_CASES])
def test_json_guards_cover_insert_update_upsert_null_and_types(tmp_path, case):
    _name, insert_sql, update_sql, upsert_sql, nullable, setup = case
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection)
        for statement in setup:
            connection.execute(statement)

        connection.execute(insert_sql, ('{"retained":true}',))
        assert connection.execute(f"SELECT COUNT(*) FROM {_name}").fetchone()[0] == 1

        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(insert_sql, ("not-json",))
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(insert_sql, ("[]",))

        if _name in APPEND_ONLY_TABLES:
            connection.execute(insert_sql, ("null",))
            if nullable:
                connection.execute(insert_sql, (None,))
            return

        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(update_sql, ("not-json",))
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute(update_sql, ("[]",))
        if upsert_sql is not None:
            with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
                connection.execute(upsert_sql, ("not-json",))
            connection.execute(upsert_sql, ('{"upserted":true}',))


def test_restore_candidate_validation_accepts_a_valid_schema(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        insert_account(connection)
        insert_game(connection)
    with store.connection() as connection:
        validate_restore_candidate(connection, target_version=SCHEMA_VERSION)


def test_restore_candidate_validation_rejects_orphans_and_missing_guards(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        connection.execute("DROP TRIGGER online_moves_delete_immutable")
    with store.connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="online_moves_delete_immutable"):
            validate_restore_candidate(connection, target_version=SCHEMA_VERSION)
    with store.connection() as connection:
        connection.execute(
            "CREATE TRIGGER online_moves_delete_immutable BEFORE DELETE ON online_moves "
            "BEGIN SELECT RAISE(ABORT,'immutable'); END"
        )
        insert_account(connection)
    raw = sqlite3.connect(store.path)
    try:
        raw.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
            "VALUES('orphan',0,'now','{}','missing','local')"
        )
        raw.commit()
    finally:
        raw.close()
    with store.connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="foreign-key"):
            validate_restore_candidate(connection, target_version=SCHEMA_VERSION)


def test_restore_candidate_validation_rejects_malformed_json(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        connection.execute("DROP TRIGGER jobs_data_json_insert_guard")
        connection.execute("DROP INDEX jobs_status")
        connection.execute("INSERT INTO jobs(id,created_at,data) VALUES('bad','now','not-json')")
    with store.connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs.data"):
            validate_restore_candidate(connection, target_version=SCHEMA_VERSION)


def test_restore_candidate_validation_rejects_a_newer_schema(tmp_path):
    store = Store(tmp_path / "db.sqlite3")
    with store.connection() as connection:
        connection.execute(f"PRAGMA user_version={SCHEMA_VERSION + 1}")
    with store.connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="newer"):
            validate_restore_candidate(connection, target_version=SCHEMA_VERSION)


@pytest.mark.parametrize("table", ["games", "account_tokens", "account_mail"])
def test_reconstruction_rejects_additional_populated_columns(tmp_path, table):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "retained-game")
        connection.execute(f"ALTER TABLE {table} ADD COLUMN operator_note TEXT")
        if table == "account_tokens":
            connection.execute(
                "INSERT INTO account_tokens VALUES('account','verify','digest',1,'address',1,2,NULL,'note')"
            )
        elif table == "account_mail":
            connection.execute(
                "INSERT INTO account_mail VALUES"
                "('account','verify','generation',1,'address','pending',0,1,1,NULL,NULL,'note')"
            )
        else:
            connection.execute("UPDATE games SET operator_note='note'")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match=f"Table {table}.*additional columns"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert "operator_note" in {
            row[1] for row in connection.execute(f"PRAGMA table_info({table})")
        }
        if table == "games":
            assert (
                connection.execute(
                    "SELECT operator_note,data FROM games WHERE id='retained-game'"
                ).fetchone()[0]
                == "note"
            )
        else:
            assert connection.execute(f"SELECT operator_note FROM {table}").fetchone()[0] == "note"


def test_reconstruction_rejects_generated_columns(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            "ALTER TABLE games ADD COLUMN generated_name TEXT "
            "GENERATED ALWAYS AS (upper(id)) VIRTUAL"
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(
        DatabaseIntegrityError, match="Table games.*generated/hidden columns: generated_name"
    ):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        columns = {row[1]: row[6] for row in connection.execute("PRAGMA table_xinfo(games)")}
        assert columns["generated_name"] != 0


def test_reconstruction_rejects_additional_table_constraints(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection)
        connection.execute(
            """CREATE TABLE games_modified (
            id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at TEXT NOT NULL,
            data TEXT NOT NULL, owner_account_id TEXT REFERENCES accounts(id),
            category TEXT NOT NULL DEFAULT 'account-single-player',
            CHECK(version>=0), UNIQUE(created_at))"""
        )
        connection.execute(
            "INSERT INTO games_modified SELECT "
            "id,version,created_at,data,owner_account_id,category FROM games"
        )
        connection.execute("DROP TABLE games")
        connection.execute("ALTER TABLE games_modified RENAME TO games")
        connection.execute("CREATE INDEX games_owner ON games(owner_account_id)")
        connection.execute(
            "CREATE INDEX games_category_owner ON games(category,owner_account_id,created_at DESC)"
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Table games has unsupported constraints"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert (
            "UNIQUE"
            in connection.execute("SELECT sql FROM sqlite_master WHERE name='games'").fetchone()[0]
        )


@pytest.mark.parametrize("action", ["CASCADE", "SET NULL", "SET DEFAULT", "NO ACTION"])
def test_reconstruction_rejects_custom_incoming_game_relationships(tmp_path, action):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "referenced-game")
        connection.execute(
            f"""CREATE TABLE operator_game_refs (
            id TEXT PRIMARY KEY, game_id TEXT REFERENCES games(id) ON DELETE {action})"""
        )
        connection.execute("INSERT INTO operator_game_refs VALUES('ref','referenced-game')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Unsupported incoming foreign key"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute("SELECT COUNT(*) FROM games").fetchone()[0] == 1
        assert (
            connection.execute("SELECT game_id FROM operator_game_refs WHERE id='ref'").fetchone()[
                0
            ]
            == "referenced-game"
        )


@pytest.mark.parametrize("table", ["account_tokens", "account_mail"])
def test_reconstruction_rejects_custom_incoming_account_state_relationships(tmp_path, table):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute(
            "INSERT INTO account_tokens VALUES('account','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('account','verify','generation',1,'address','pending',0,1,1,NULL,NULL)"
        )
        connection.execute(
            f"""CREATE TABLE operator_{table}_refs (
            id TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL,
            FOREIGN KEY(account_id,purpose) REFERENCES {table}(account_id,purpose)
                ON DELETE CASCADE)"""
        )
        connection.execute(f"INSERT INTO operator_{table}_refs VALUES('ref','account','verify')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Unsupported incoming foreign key"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 1
        assert (
            connection.execute(
                f"SELECT account_id FROM operator_{table}_refs WHERE id='ref'"
            ).fetchone()[0]
            == "account"
        )


@pytest.mark.parametrize("table", ["sessions", "account_tokens", "account_mail"])
def test_orphan_cleanup_rejects_operator_triggers(tmp_path, table):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute("CREATE TABLE cleanup_audit(value TEXT)")
        connection.execute(
            f"""CREATE TRIGGER operator_cleanup_trigger AFTER DELETE ON {table}
            BEGIN INSERT INTO cleanup_audit VALUES('deleted'); END"""
        )
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Automatic cleanup.*operator trigger"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='operator_cleanup_trigger'"
        ).fetchone()


def _replace_trigger(path, name, sql):
    connection = sqlite3.connect(path)
    try:
        connection.execute(f"DROP TRIGGER {name}")
        connection.execute(sql)
        connection.commit()
    finally:
        connection.close()


def test_schema_verification_rejects_always_false_json_guard(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    _replace_trigger(
        path,
        "jobs_data_json_insert_guard",
        """CREATE TRIGGER jobs_data_json_insert_guard BEFORE INSERT ON jobs
        WHEN 0
        BEGIN SELECT RAISE(ABORT,'jobs.data must contain valid JSON'); END""",
    )
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_permissive_json_type_guard(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    _replace_trigger(
        path,
        "jobs_data_json_insert_guard",
        json_guard_sql("jobs", "data", False, ("object", "array"), "insert"),
    )
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_wrong_json_nullability(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    original = json_guard_sql(
        "player_tournament_audit", "details", True, ("object", "null"), "insert"
    )
    weakened = original.replace("NEW.details IS NOT NULL AND (", "(")
    assert weakened != original
    _replace_trigger(path, "player_tournament_audit_details_json_insert_guard", weakened)
    with Store(path).connection() as connection:
        with pytest.raises(
            DatabaseIntegrityError, match="player_tournament_audit_details_json_insert_guard"
        ):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_wrong_trigger_event(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    wrong = json_guard_sql("jobs", "data", False, ("object",), "insert").replace(
        "BEFORE INSERT ON jobs", "BEFORE UPDATE OF data ON jobs"
    )
    _replace_trigger(path, "jobs_data_json_insert_guard", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_conditional_append_only_trigger(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    wrong = append_only_trigger_sql("online_moves", "update").replace(
        "BEFORE UPDATE ON online_moves\n", "BEFORE UPDATE ON online_moves\n WHEN 0\n"
    )
    _replace_trigger(path, "online_moves_update_immutable", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="online_moves_update_immutable"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_wrong_required_index(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    connection = sqlite3.connect(path)
    try:
        connection.execute("DROP INDEX games_owner")
        connection.execute("CREATE INDEX games_owner ON games(created_at)")
        connection.commit()
    finally:
        connection.close()
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="games_owner"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_games_with_extra_check(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
        insert_game(connection, "kept")
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            GAMES_HARDENED_SQL.replace("CREATE TABLE games", "CREATE TABLE games_wrong", 1).replace(
                "id TEXT PRIMARY KEY", "id TEXT PRIMARY KEY"
            )
        )
        # Add an extra CHECK after the canonical definition was created.
        connection.execute("DROP TABLE games_wrong")
        connection.execute(
            GAMES_HARDENED_SQL.replace("CREATE TABLE games", "CREATE TABLE games_wrong", 1).replace(
                "category TEXT NOT NULL DEFAULT 'account-single-player'",
                "category TEXT NOT NULL DEFAULT 'account-single-player', CHECK(version>=0)",
            )
        )
        connection.execute(
            "INSERT INTO games_wrong(id,version,created_at,data,owner_account_id,category) "
            "SELECT id,version,created_at,data,owner_account_id,category FROM games"
        )
        connection.execute("DROP TABLE games")
        connection.execute("ALTER TABLE games_wrong RENAME TO games")
        connection.execute("CREATE INDEX games_owner ON games(owner_account_id)")
        connection.execute(
            "CREATE INDEX games_category_owner ON games(category,owner_account_id,created_at DESC)"
        )
        connection.commit()
    finally:
        connection.close()
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="table 'games'|Table games|games"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_wrong_account_foreign_key(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
    connection = sqlite3.connect(path)
    try:
        connection.execute(
            ACCOUNT_TOKENS_HARDENED_SQL.replace(
                "CREATE TABLE account_tokens", "CREATE TABLE account_tokens_wrong", 1
            ).replace("ON DELETE CASCADE", "ON DELETE SET NULL")
        )
        connection.execute(
            "INSERT INTO account_tokens_wrong "
            "SELECT account_id,purpose,token_hash,email_version,address_hash,"
            "created_at,expires,consumed_at FROM account_tokens"
        )
        connection.execute("DROP TABLE account_tokens")
        connection.execute("ALTER TABLE account_tokens_wrong RENAME TO account_tokens")
        connection.execute("CREATE INDEX account_token_expiry ON account_tokens(expires)")
        connection.commit()
    finally:
        connection.close()
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="account_tokens"):
            verify_hardened_schema(connection)


def test_migration_avoids_duplicate_full_validation_scans(tmp_path, monkeypatch):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    from hnefatafl import database_integrity as integrity

    counts = {"integrity": 0, "cleanup": 0, "foreign_keys": 0}
    originals = {
        "integrity": integrity._integrity_check,
        "cleanup": integrity._remove_orphaned_ephemeral_rows,
        "foreign_keys": integrity._foreign_key_violations,
    }

    def integrity_check(connection, stage):
        counts["integrity"] += 1
        return originals["integrity"](connection, stage)

    def cleanup(connection):
        counts["cleanup"] += 1
        return originals["cleanup"](connection)

    def foreign_keys(connection):
        counts["foreign_keys"] += 1
        return originals["foreign_keys"](connection)

    monkeypatch.setattr(integrity, "_integrity_check", integrity_check)
    monkeypatch.setattr(integrity, "_remove_orphaned_ephemeral_rows", cleanup)
    monkeypatch.setattr(integrity, "_foreign_key_violations", foreign_keys)

    Store(path)
    assert counts == {"integrity": 2, "cleanup": 1, "foreign_keys": 2}


def test_reconstruction_rejects_canonical_index_name_with_wrong_definition(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection)
        connection.execute("DROP INDEX games_owner")
        connection.execute("CREATE INDEX games_owner ON games(created_at)")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Index 'games_owner'"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert (
            connection.execute(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name='games_owner'"
            ).fetchone()[0]
            == "CREATE INDEX games_owner ON games(created_at)"
        )


def test_schema_verification_rejects_trigger_on_wrong_table(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    wrong = json_guard_sql("jobs", "data", False, ("object",), "insert").replace(
        "BEFORE INSERT ON jobs", "BEFORE INSERT ON accounts"
    )
    _replace_trigger(path, "jobs_data_json_insert_guard", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


@pytest.mark.parametrize(
    "reference",
    ["games", "GAMES", '"Games"', "[GAMES]", "`GaMeS`"],
)
def test_incoming_game_foreign_keys_are_identifier_case_insensitive(tmp_path, reference):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "case-game")
        connection.execute(
            f"""CREATE TABLE operator_case_ref (
            id TEXT PRIMARY KEY,
            game_id TEXT REFERENCES {reference}(id) ON DELETE CASCADE)"""
        )
        connection.execute("INSERT INTO operator_case_ref VALUES('ref','case-game')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Unsupported incoming foreign key"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert (
            connection.execute("SELECT game_id FROM operator_case_ref WHERE id='ref'").fetchone()[0]
            == "case-game"
        )
        assert (
            connection.execute("SELECT COUNT(*) FROM games WHERE id='case-game'").fetchone()[0] == 1
        )


@pytest.mark.parametrize(
    ("table", "reference"),
    [
        ("account_tokens", "ACCOUNT_TOKENS"),
        ("account_tokens", '"Account_Tokens"'),
        ("account_mail", "ACCOUNT_MAIL"),
        ("account_mail", "`Account_Mail`"),
    ],
)
def test_incoming_account_state_foreign_keys_are_identifier_case_insensitive(
    tmp_path, table, reference
):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        connection.execute(
            "INSERT INTO account_tokens VALUES('account','verify','digest',1,'address',1,2,NULL)"
        )
        connection.execute(
            "INSERT INTO account_mail VALUES"
            "('account','verify','generation',1,'address','pending',0,1,1,NULL,NULL)"
        )
        connection.execute(
            f"""CREATE TABLE operator_state_ref (
            id TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL,
            FOREIGN KEY(account_id,purpose) REFERENCES {reference}(account_id,purpose)
                ON DELETE CASCADE)"""
        )
        connection.execute("INSERT INTO operator_state_ref VALUES('ref','account','verify')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Unsupported incoming foreign key"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert (
            connection.execute(
                "SELECT account_id FROM operator_state_ref WHERE id='ref'"
            ).fetchone()[0]
            == "account"
        )


def test_sqliteX_user_table_is_included_in_foreign_key_inventory(tmp_path):
    path = tmp_path / "db.sqlite3"
    pre_hardening(path)
    connection = sqlite3.connect(path)
    try:
        insert_account(connection)
        insert_game(connection, "prefixed-game")
        # The previous LIKE 'sqlite_%' filter treated '_' as a wildcard and would
        # have excluded this user table (X matching '_').
        connection.execute(
            """CREATE TABLE sqliteX_operator_ref (
            id TEXT PRIMARY KEY, game_id TEXT REFERENCES GAMES(id) ON DELETE CASCADE)"""
        )
        connection.execute("INSERT INTO sqliteX_operator_ref VALUES('ref','prefixed-game')")
        connection.commit()
    finally:
        connection.close()

    with pytest.raises(DatabaseIntegrityError, match="Unsupported incoming foreign key"):
        Store(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 26
        assert (
            connection.execute(
                "SELECT game_id FROM sqliteX_operator_ref WHERE id='ref'"
            ).fetchone()[0]
            == "prefixed-game"
        )


def test_retained_canonical_trigger_inventory_matches_fresh_schema(tmp_path):
    from hnefatafl.online_migrations import (
        ONLINE_TABLES,
        RESTORE_MUTATED_TABLES,
        RETAINED_CANONICAL_TRIGGERS,
    )

    assert set(RESTORE_MUTATED_TABLES) == set(ONLINE_TABLES) | {"online_creation_metrics"}
    assert "online_creation_metrics" not in ONLINE_TABLES
    store = Store(tmp_path / "db.sqlite3")
    placeholders = ",".join("?" for _ in RESTORE_MUTATED_TABLES)
    with store.connection() as connection:
        actual = {
            row[0]: row[1]
            for row in connection.execute(
                f"SELECT name,sql FROM sqlite_master WHERE type='trigger' "
                f"AND tbl_name COLLATE NOCASE IN ({placeholders})",
                RESTORE_MUTATED_TABLES,
            )
        }
    assert set(actual) == set(RETAINED_CANONICAL_TRIGGERS)
    for name, expected in RETAINED_CANONICAL_TRIGGERS.items():
        assert _normalise_schema_sql(actual[name]) == _normalise_schema_sql(expected)


def _replace_table(path, table, sql):
    connection = sqlite3.connect(path)
    try:
        connection.execute(f"ALTER TABLE {table} RENAME TO {table}_original")
        connection.execute(sql.replace(f"CREATE TABLE {table}", f"CREATE TABLE {table}_wrong", 1))
        columns = [row[1] for row in connection.execute(f"PRAGMA table_info({table}_original)")]
        selected = ",".join(columns)
        connection.execute(
            f"INSERT INTO {table}_wrong({selected}) SELECT {selected} FROM {table}_original"
        )
        connection.execute(f"DROP TABLE {table}_original")
        connection.execute(f"ALTER TABLE {table}_wrong RENAME TO {table}")
        if table == "games":
            connection.execute("CREATE INDEX games_owner ON games(owner_account_id)")
            connection.execute(
                "CREATE INDEX games_category_owner "
                "ON games(category,owner_account_id,created_at DESC)"
            )
        elif table == "account_tokens":
            connection.execute("CREATE INDEX account_token_expiry ON account_tokens(expires)")
        elif table == "account_mail":
            connection.execute("CREATE INDEX account_mail_due ON account_mail(status,next_attempt)")
        connection.commit()
    finally:
        connection.close()


def test_schema_verification_preserves_string_literal_case(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    wrong = json_guard_sql("jobs", "data", False, ("object",), "insert").replace(
        "IN ('object')", "IN ('OBJECT')"
    )
    _replace_trigger(path, "jobs_data_json_insert_guard", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


def test_schema_verification_preserves_string_literal_whitespace(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path)
    wrong = json_guard_sql("jobs", "data", False, ("object",), "insert").replace(
        "IN ('object')", "IN ('ob ject')"
    )
    _replace_trigger(path, "jobs_data_json_insert_guard", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="jobs_data_json_insert_guard"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_changed_category_literal(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
        insert_game(connection)
    wrong = GAMES_HARDENED_SQL.replace(
        "CHECK(category IN ('account-single-player', 'local'))",
        "CHECK(category IN ('account-single-player', 'LOCAL'))",
    )
    assert wrong != GAMES_HARDENED_SQL
    _replace_table(path, "games", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="games"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_changed_purpose_literals(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
    wrong = ACCOUNT_TOKENS_HARDENED_SQL.replace(
        "CHECK(purpose IN ('verify','reset'))",
        "CHECK(purpose IN ('VERIFY','reset'))",
    )
    assert wrong != ACCOUNT_TOKENS_HARDENED_SQL
    _replace_table(path, "account_tokens", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="account_tokens"):
            verify_hardened_schema(connection)


def test_schema_verification_rejects_changed_default_string(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
    wrong = ACCOUNT_MAIL_HARDENED_SQL.replace(
        "attempts INTEGER NOT NULL DEFAULT 0",
        "attempts INTEGER NOT NULL DEFAULT 1",
    )
    assert wrong != ACCOUNT_MAIL_HARDENED_SQL
    _replace_table(path, "account_mail", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="account_mail"):
            verify_hardened_schema(connection)


def test_schema_normalisation_preserves_literal_and_identifier_boundaries():
    assert _normalise_schema_sql("SELECT 'a b'") != _normalise_schema_sql("SELECT 'ab'")
    assert _normalise_schema_sql("SELECT 'A'") != _normalise_schema_sql("SELECT 'a'")
    assert _normalise_schema_sql("SELECT 'a''b'") != _normalise_schema_sql("SELECT 'a b'")
    assert _normalise_schema_sql("SELECT '[]'") != _normalise_schema_sql("SELECT '()'")
    assert _normalise_schema_sql('SELECT "a b"') != _normalise_schema_sql("SELECT a b")
    assert _normalise_schema_sql('SELECT "a b"') == _normalise_schema_sql('SELECT "A B"')
    assert _normalise_schema_sql("SELECT a b") != _normalise_schema_sql("SELECT ab")
    assert _normalise_schema_sql("SELECT 1.2") != _normalise_schema_sql("SELECT 1 . 2")


def test_schema_verification_rejects_changed_default_string_literal(tmp_path):
    path = tmp_path / "db.sqlite3"
    store = Store(path)
    with store.connection() as connection:
        insert_account(connection)
        insert_game(connection)
    wrong = GAMES_HARDENED_SQL.replace(
        "DEFAULT 'account-single-player'",
        "DEFAULT 'ACCOUNT-SINGLE-PLAYER'",
    )
    assert wrong != GAMES_HARDENED_SQL
    _replace_table(path, "games", wrong)
    with Store(path).connection() as connection:
        with pytest.raises(DatabaseIntegrityError, match="games"):
            verify_hardened_schema(connection)


def test_rejected_case_variant_json_guard_enforces_different_semantics():
    connection = sqlite3.connect(":memory:")
    try:
        connection.execute("CREATE TABLE jobs(id TEXT PRIMARY KEY, created_at TEXT, data TEXT)")
        connection.execute(
            json_guard_sql("jobs", "data", False, ("object",), "insert").replace(
                "IN ('object')", "IN ('OBJECT')"
            )
        )
        with pytest.raises(sqlite3.IntegrityError, match="valid JSON"):
            connection.execute("INSERT INTO jobs VALUES('g','now','{}')")
    finally:
        connection.close()
