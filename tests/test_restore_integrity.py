"""Restore-candidate validation without importing the HTTP application."""

import sqlite3
from pathlib import Path

import pytest

from hnefatafl.deployment import Deployment, DeploymentError
from hnefatafl.storage import SCHEMA_VERSION, Store


class RestoreDeployment(Deployment):
    def __init__(self, root: Path):
        super().__init__(
            {"port": 8000, "public_url": "https://example.test"},
            base=root / "opt",
            data=root / "data",
            etc=root / "etc",
            unit_file=root / "unit.service",
        )
        self.base.mkdir(parents=True)
        self.data.mkdir()
        self.etc.mkdir()
        self.store = Store(self.data / "hnefatafl.sqlite3")
        with self.store.connection() as connection:
            connection.execute(
                "INSERT INTO accounts(id,username,email,password_hash,role,active,created_at) "
                "VALUES('account','account','account@example.test','hash','ADMIN',1,1)"
            )


@pytest.fixture
def deployment(tmp_path):
    return RestoreDeployment(tmp_path)


def candidate_copy(deployment, destination: Path) -> Path:
    with (
        sqlite3.connect(deployment.store.path) as source,
        sqlite3.connect(destination) as target,
    ):
        source.backup(target)
    return destination


def test_valid_restore_candidate_passes_final_integrity_validation(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION


def test_restore_candidate_rejects_foreign_key_violations(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
            "VALUES('orphan-candidate',0,'now','{}','missing-account','local')"
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*foreign-key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with deployment.store.connection() as connection:
        assert not connection.execute("SELECT 1 FROM games WHERE id='orphan-candidate'").fetchone()


def test_restore_candidate_rejects_malformed_json(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("DROP TRIGGER jobs_data_json_insert_guard")
        raw.execute("DROP INDEX jobs_status")
        raw.execute("INSERT INTO jobs(id,created_at,data) VALUES('bad-candidate','now','not-json')")
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*jobs.data"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with deployment.store.connection() as connection:
        assert not connection.execute("SELECT 1 FROM jobs WHERE id='bad-candidate'").fetchone()


def test_restore_candidate_rejects_accounts_removed_by_live_replacement(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute(
            "INSERT INTO accounts(id,username,email,password_hash,role,active,created_at) "
            "VALUES('snapshot-only','snapshot-only','snapshot-only@example.test','hash','USER',1,1)"
        )
        raw.execute(
            "INSERT INTO games(id,version,created_at,data,owner_account_id,category) "
            "VALUES('snapshot-only-game',0,'now','{}','snapshot-only','local')"
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*foreign-key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with deployment.store.connection() as connection:
        assert not connection.execute("SELECT 1 FROM accounts WHERE id='snapshot-only'").fetchone()
        assert not connection.execute(
            "SELECT 1 FROM games WHERE id='snapshot-only-game'"
        ).fetchone()


def test_snapshot_only_restore_candidate_is_validated_before_publication(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("DROP TRIGGER jobs_data_json_insert_guard")
        raw.execute("DROP INDEX jobs_status")
        raw.execute(
            "INSERT INTO jobs(id,created_at,data) VALUES('bad-snapshot-only','now','not-json')"
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*jobs.data"):
        deployment._prepare_restore_database(tmp_path / "missing-live.sqlite3", candidate)
    with sqlite3.connect(candidate) as connection:
        assert (
            connection.execute("SELECT data FROM jobs WHERE id='bad-snapshot-only'").fetchone()[0]
            == "not-json"
        )


@pytest.mark.parametrize("action", ["CASCADE", "SET NULL", "SET DEFAULT"])
def test_restore_rejects_custom_cascading_account_relationships(deployment, tmp_path, action):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute(
            f"""CREATE TABLE operator_account_refs (
            id TEXT PRIMARY KEY, account_id TEXT REFERENCES accounts(id) ON DELETE {action})"""
        )
        raw.execute("INSERT INTO operator_account_refs VALUES('ref','account')")
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*unsafe"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert (
            connection.execute(
                "SELECT account_id FROM operator_account_refs WHERE id='ref'"
            ).fetchone()[0]
            == "account"
        )
    with deployment.store.connection() as connection:
        assert (
            connection.execute("SELECT COUNT(*) FROM accounts WHERE id='account'").fetchone()[0]
            == 1
        )


def test_restore_rejects_custom_cleanup_triggers(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE operator_cleanup_audit(value TEXT)")
        raw.execute(
            """CREATE TRIGGER operator_token_cleanup AFTER DELETE ON account_tokens
            BEGIN INSERT INTO operator_cleanup_audit VALUES('deleted'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*unsafe"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='operator_token_cleanup'"
        ).fetchone()


def test_restore_rejects_noncanonical_cleanup_trigger_name(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("DROP TRIGGER training_workers_data_json_update_guard")
        raw.execute(
            """CREATE TRIGGER training_workers_data_json_update_guard
            BEFORE UPDATE OF data ON training_workers WHEN 0
            BEGIN SELECT RAISE(ABORT,'disabled'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*not canonical"):
        deployment._prepare_restore_database(deployment.store.path, candidate)


def test_restore_rejects_unusable_operator_trigger(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE cleanup_audit(value TEXT)")
        raw.execute(
            """CREATE TRIGGER operator_bad_trigger AFTER UPDATE ON accounts
            BEGIN INSERT INTO cleanup_audit VALUES(OLD.nonexistent); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*operator_bad_trigger"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='operator_bad_trigger'"
        ).fetchone()


def _insert_online_game(
    connection,
    *,
    reference="online_games",
    action="CASCADE",
    with_child=True,
    with_child_table=True,
):
    connection.execute(
        "INSERT OR IGNORE INTO accounts(id,username,email,password_hash,role,active,created_at) "
        "VALUES('opponent','opponent','opponent@example.test','hash','USER',1,1)"
    )
    connection.execute(
        """INSERT INTO online_matches(
        id,creator_id,opponent_id,side_selection,mode,ruleset,ruleset_version,
        time_per_move,created_at,activated_at,first_creator_side)
        VALUES('operator-match','account','opponent','random','single','brandubh','1',
        60,1,1,'attackers')"""
    )
    connection.execute(
        """INSERT INTO online_games(
        id,creation_request,match_id,leg,creator_id,creator_side,attackers_id,
        ruleset,ruleset_version,time_per_move,status,version,created_at,updated_at,position)
        VALUES('operator-game','operator-request','operator-match',1,'account','attackers',
        'account','brandubh','1',60,'voided',0,1,1,'{}')"""
    )
    if with_child_table:
        connection.execute(
            f"""CREATE TABLE operator_online_ref (
            id TEXT PRIMARY KEY, game_id TEXT REFERENCES {reference}(id) ON DELETE {action})"""
        )
        if with_child:
            connection.execute("INSERT INTO operator_online_ref VALUES('ref','operator-game')")


@pytest.mark.parametrize("reference", ["online_games", "ONLINE_GAMES", '"Online_Games"'])
@pytest.mark.parametrize("action", ["CASCADE", "SET NULL", "SET DEFAULT"])
def test_restore_rejects_custom_online_relationships(deployment, tmp_path, reference, action):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        _insert_online_game(raw, reference=reference, action=action)
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*incoming foreign key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert (
            connection.execute("SELECT game_id FROM operator_online_ref WHERE id='ref'").fetchone()[
                0
            ]
            == "operator-game"
        )
        assert connection.execute(
            "SELECT id,status FROM online_games WHERE id='operator-game'"
        ).fetchone() == ("operator-game", "voided")
    with deployment.store.connection() as connection:
        assert not connection.execute(
            "SELECT 1 FROM online_games WHERE id='operator-game'"
        ).fetchone()


@pytest.mark.parametrize(
    "reference",
    ["league_games(game_id)", "LEAGUE_GAMES(game_id)", "player_tournament_matches(id)"],
)
def test_restore_rejects_custom_league_and_tournament_relationships(
    deployment, tmp_path, reference
):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        parent, column = reference.rsplit("(", 1)
        raw.execute(
            f"""CREATE TABLE operator_authority_ref (
            id TEXT PRIMARY KEY,
            parent_id TEXT REFERENCES {parent}({column} ON DELETE CASCADE)"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*incoming foreign key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)


def test_restore_rejects_operator_triggers_on_replaced_online_tables(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        _insert_online_game(raw, with_child_table=False)
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute(
            """CREATE TRIGGER operator_online_delete AFTER DELETE ON ONLINE_GAMES
            BEGIN INSERT INTO operator_audit VALUES('deleted'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*operator trigger"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert (
            connection.execute("SELECT id FROM online_games WHERE id='operator-game'").fetchone()[0]
            == "operator-game"
        )


def test_snapshot_only_restore_rejects_operator_trigger_on_gate(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute(
            """CREATE TRIGGER operator_gate_update AFTER UPDATE ON ONLINE_TIMEOUT_GATE
            BEGIN INSERT INTO operator_audit VALUES('touched'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*operator trigger"):
        deployment._prepare_restore_database(tmp_path / "missing-live.sqlite3", candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert tuple(
            connection.execute(
                "SELECT enabled,version FROM online_timeout_gate WHERE id=1"
            ).fetchone()
        ) == (1, 0)


@pytest.mark.parametrize("reference", ["accounts", "ACCOUNTS", '"Accounts"'])
def test_restore_rejects_case_variant_account_relationship(deployment, tmp_path, reference):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute(
            f"""CREATE TABLE operator_account_ref (
            id TEXT PRIMARY KEY, account_id TEXT REFERENCES {reference}(id) ON DELETE CASCADE)"""
        )
        raw.execute("INSERT INTO operator_account_ref VALUES('ref','account')")
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*incoming foreign key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)


def test_snapshot_only_restore_rejects_operator_trigger_on_gate_audit(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute(
            """CREATE TRIGGER operator_gate_audit_after_insert
            AFTER INSERT ON ONLINE_GATE_AUDIT
            BEGIN INSERT INTO operator_audit VALUES('inserted'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*operator trigger"):
        deployment._prepare_restore_database(tmp_path / "missing-live.sqlite3", candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM online_gate_audit").fetchone()[0] == 1


def test_restore_rejects_noncanonical_trigger_using_canonical_name(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        _insert_online_game(raw, with_child_table=False)
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute("DROP TRIGGER online_configuration_immutable")
        raw.execute(
            """CREATE TRIGGER online_configuration_immutable
            AFTER DELETE ON online_games
            BEGIN INSERT INTO operator_audit VALUES('deleted'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*not canonical"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert (
            connection.execute("SELECT id FROM online_games WHERE id='operator-game'").fetchone()[0]
            == "operator-game"
        )


def test_snapshot_only_rejects_noncanonical_gate_audit_trigger(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute("DROP TRIGGER online_gate_audit_delete_immutable")
        raw.execute(
            """CREATE TRIGGER online_gate_audit_delete_immutable
            AFTER DELETE ON online_gate_audit
            BEGIN INSERT INTO operator_audit VALUES('deleted'); END"""
        )
        raw.commit()
    finally:
        raw.close()

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*not canonical"):
        deployment._prepare_restore_database(tmp_path / "missing-live.sqlite3", candidate)
    with sqlite3.connect(candidate) as connection:
        assert connection.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM online_gate_audit").fetchone()[0] == 1


def _metrics(connection):
    return {
        row[0]: tuple(row[1:])
        for row in connection.execute(
            "SELECT reason,denials,last_denied_at,last_logged_at "
            "FROM online_creation_metrics ORDER BY reason"
        )
    }


def test_restore_retains_canonical_online_creation_metrics(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    with deployment.store.connection() as connection:
        connection.execute(
            "UPDATE online_creation_metrics SET denials=7,last_denied_at=11,last_logged_at=12 "
            "WHERE reason='waiting_limit'"
        )
    deployment._prepare_restore_database(deployment.store.path, candidate)
    with deployment.store.connection() as live:
        expected = _metrics(live)
    with sqlite3.connect(candidate) as restored:
        assert _metrics(restored) == expected


@pytest.mark.parametrize("event", ["UPDATE", "INSERT"])
def test_restore_rejects_operator_triggers_on_creation_metrics(deployment, tmp_path, event):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("CREATE TABLE operator_audit(value TEXT)")
        raw.execute(
            f"""CREATE TRIGGER operator_metrics_{event.lower()}
            AFTER {event} ON ONLINE_CREATION_METRICS
            BEGIN INSERT INTO operator_audit VALUES('touched'); END"""
        )
        raw.commit()
    finally:
        raw.close()
    with deployment.store.connection() as connection:
        live_metrics = _metrics(connection)

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*operator trigger"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as restored:
        assert restored.execute("SELECT COUNT(*) FROM operator_audit").fetchone()[0] == 0
        assert _metrics(restored) == live_metrics
    with deployment.store.connection() as connection:
        assert _metrics(connection) == live_metrics
        assert connection.execute("SELECT COUNT(*) FROM accounts").fetchone()[0] == 1


@pytest.mark.parametrize("action", ["CASCADE", "SET NULL", "SET DEFAULT"])
def test_restore_rejects_incoming_relationship_to_creation_metrics(deployment, tmp_path, action):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    raw = sqlite3.connect(candidate)
    try:
        raw.execute(
            f"""CREATE TABLE operator_metrics_ref (
            id TEXT PRIMARY KEY,
            reason TEXT REFERENCES ONLINE_CREATION_METRICS(reason) ON DELETE {action})"""
        )
        raw.execute("INSERT INTO operator_metrics_ref VALUES('ref','waiting_limit')")
        raw.execute("UPDATE online_creation_metrics SET denials=5 WHERE reason='creation_rate'")
        raw.commit()
    finally:
        raw.close()
    with deployment.store.connection() as connection:
        live_metrics = _metrics(connection)

    with pytest.raises(DeploymentError, match="Restore candidate rejected.*incoming foreign key"):
        deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as restored:
        assert (
            restored.execute("SELECT reason FROM operator_metrics_ref WHERE id='ref'").fetchone()[0]
            == "waiting_limit"
        )
        assert _metrics(restored)["creation_rate"][0] == 5
    with deployment.store.connection() as connection:
        assert _metrics(connection) == live_metrics


def test_restore_tolerates_missing_optional_creation_metrics_table(deployment, tmp_path):
    candidate = candidate_copy(deployment, tmp_path / "candidate.sqlite3")
    with deployment.store.connection() as connection:
        connection.execute(
            "UPDATE online_creation_metrics SET denials=9,last_denied_at=21,last_logged_at=22 "
            "WHERE reason='creation_rate'"
        )
        expected = _metrics(connection)
    raw = sqlite3.connect(candidate)
    try:
        raw.execute("DROP TABLE online_creation_metrics")
        raw.commit()
    finally:
        raw.close()

    deployment._prepare_restore_database(deployment.store.path, candidate)
    with sqlite3.connect(candidate) as restored:
        assert _metrics(restored) == expected
