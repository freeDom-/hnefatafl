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
