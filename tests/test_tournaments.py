"""Real tournament workers, retained results, safe deletion and deterministic replay."""

from copy import deepcopy
from contextlib import suppress
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import threading
import time

import pytest
from auth_support import AuthenticatedClient as TestClient
from record_fixtures import stored_player, retired_player, historical_player

from hnefatafl.engine import Move, apply_move, new_game
from hnefatafl.server import create_app
from hnefatafl.storage import SCHEMA_VERSION, Store


def configuration(**changes):
    return {
        "name": "Ravens at the king's table",
        "rulesets": ["brandubh"],
        "players": [
            {"name": "Hugin", "config": {"algorithm": "baseline", "time_limit": 0.01}},
            {"name": "Munin", "config": {"algorithm": "baseline", "time_limit": 0.01}},
        ],
        "games": 2,
        "max_plies": 2,
        "seed": 3,
        **changes,
    }


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def launch(client, config=None):
    response = client.post("/api/tournaments", json=config or configuration())
    assert response.status_code == 201, response.text
    record = response.json()
    assert record["status"] == "running"
    player_count = len(record["config"]["players"])
    assert record["progress"]["total_games"] == (
        record["config"]["games"]
        * len(record["config"]["rulesets"])
        * player_count
        * (player_count - 1)
        // 2
    )
    return record


def wait_for(client, identifier, predicate, *, timeout=20):
    deadline = time.monotonic() + timeout
    record = None
    while time.monotonic() < deadline:
        response = client.get(f"/api/tournaments/{identifier}")
        assert response.status_code == 200, response.text
        record = response.json()
        if predicate(record):
            return record
        assert record["status"] not in {"failed", "cancelled"}, record
        time.sleep(0.03)
    pytest.fail(f"Tournament did not reach the requested state: {record}")


def test_real_balanced_tournament_retains_truncations_and_legal_replay(client):
    record = launch(client, configuration(rulesets=["brandubh", "tablut", "copenhagen"]))
    record = wait_for(client, record["id"], lambda row: row["status"] == "completed")
    assert record["progress"] == {"completed_games": 6, "total_games": 6}
    assert record["created_at"] and record["ended_at"]
    result = record["result"]
    assert result["scores"] == [0.0, 0.0]
    assert result["truncated"] == 6
    assert [row["games"] for row in result["standings"]] == [6, 6]
    assert all(row["draws"] == 0 and row["truncated"] == 6 for row in result["standings"])
    assert result["average_game_length"] == 2
    assert result["average_decision_time"] > 0
    assert [row["attacker_player"] for row in result["games"]] == [0, 1, 0, 1, 0, 1]
    assert all(row["truncated"] == 2 for row in result["by_ruleset"].values())
    for index, match in enumerate(result["games"]):
        assert match["winner"] is None
        assert match["outcome"] == "truncated"
        assert match["reason"] == "experiment_ply_limit"
        state = new_game(match["ruleset"])
        for move in match["moves"]:
            state = apply_move(state, Move(**move))
        assert state.to_dict() == match["state"]
        replay = client.get(f"/api/tournaments/{record['id']}/games/{index}/replay")
        assert replay.status_code == 200, replay.text
        assert replay.json()["validated"]
        assert len(replay.json()["states"]) == 3
        assert replay.json()["states"][-1] == match["state"]
    assert client.get(f"/api/tournaments/{record['id']}/games/6/replay").status_code == 404
    assert client.get("/api/tournaments/missing").status_code == 404


def test_tournament_records_distinct_alpha_beta_search_configs(client):
    created = launch(
        client,
        configuration(
            players=[
                {
                    "name": "Legacy",
                    "config": {
                        "algorithm": "alpha_beta",
                        "depth": 1,
                        "time_limit": 0.05,
                        "search": {"legacy": True},
                    },
                },
                {
                    "name": "Full symmetry",
                    "config": {
                        "algorithm": "alpha_beta",
                        "depth": 1,
                        "time_limit": 0.05,
                        "search": {
                            "legacy": False,
                            "transposition": True,
                            "move_ordering": True,
                            "symmetry_transposition": True,
                            "symmetry_pruning": True,
                        },
                    },
                },
            ],
            games=2,
            max_plies=4,
        ),
    )
    record = wait_for(client, created["id"], lambda row: row["status"] == "completed")
    players = record["config"]["players"]
    assert players[0]["config"]["search"] == {
        "legacy": True,
        "transposition": True,
        "move_ordering": True,
        "symmetry_transposition": False,
        "symmetry_pruning": False,
        "table_capacity": 100_000,
    }
    assert players[1]["config"]["search"]["symmetry_pruning"] is True
    assert players[0]["variant_id"] != players[1]["variant_id"]
    assert players[0]["agent_rune"] != players[1]["agent_rune"]


@pytest.mark.parametrize(
    "search",
    [
        {"unknown": True},
        {"transposition": 1},
        {"move_ordering": "yes"},
        {"table_capacity": 0},
        {"table_capacity": True},
        {"symmetry_pruning": True, "table_capacity": 1.5},
    ],
)
def test_tournament_rejects_malformed_alpha_beta_search_configs(client, search):
    response = client.post(
        "/api/tournaments",
        json=configuration(
            players=[
                {
                    "name": "Legacy",
                    "config": {"algorithm": "alpha_beta", "depth": 1, "search": search},
                },
                {"name": "Shield bearer", "config": {"algorithm": "baseline", "time_limit": 0.01}},
            ]
        ),
    )
    assert response.status_code == 400, response.text


def test_tournament_rejects_search_config_for_non_alpha_beta_algorithms(client):
    for algorithm in ("baseline", "shield_maiden", "mcts"):
        response = client.post(
            "/api/tournaments",
            json=configuration(
                players=[
                    {
                        "name": "Opponent",
                        "config": {"algorithm": algorithm, "search": {"legacy": True}},
                    },
                    {
                        "name": "Shield bearer",
                        "config": {"algorithm": "baseline", "time_limit": 0.01},
                    },
                ]
            ),
        )
        assert response.status_code == 400, response.text


def test_tournament_records_the_selected_shield_evaluator(client):
    created = launch(
        client,
        configuration(
            players=[
                {
                    "name": "Jarl",
                    "config": {
                        "algorithm": "alpha_beta",
                        "depth": 1,
                        "time_limit": 0.05,
                        "heuristic": "shield_bearer",
                    },
                },
                {
                    "name": "Seer",
                    "config": {
                        "algorithm": "mcts",
                        "iterations": 2,
                        "time_limit": 0.05,
                        "heuristic": "shield_bearer",
                    },
                },
            ],
            games=2,
            max_plies=4,
        ),
    )
    record = wait_for(client, created["id"], lambda row: row["status"] == "completed")
    assert [row["config"]["heuristic"] for row in record["config"]["players"]] == [
        "shield_bearer",
        "shield_bearer",
    ]
    for config in (
        {"algorithm": "baseline", "heuristic": "shield_maiden"},
        {"algorithm": "shield_maiden", "heuristic": "shield_maiden"},
        {"algorithm": "alpha_beta", "heuristic": "unknown"},
    ):
        response = client.post(
            "/api/tournaments",
            json=configuration(
                players=[
                    {"name": "Opponent", "config": config},
                    {
                        "name": "Shield bearer",
                        "config": {"algorithm": "baseline", "time_limit": 0.01},
                    },
                ]
            ),
        )
        assert response.status_code == 400, response.text


def test_saved_results_survive_restart_and_delete_only_the_tournament(tmp_path):
    with TestClient(create_app(tmp_path)) as first:
        player = historical_player(first, "Astrid")
        game = first.post("/api/games", json={"ruleset": "brandubh"}).json()
        created = launch(first)
        saved = wait_for(first, created["id"], lambda row: row["status"] == "completed")
        other = launch(first, configuration(name="Keep this separate tournament"))
        other = wait_for(first, other["id"], lambda row: row["status"] == "completed")
    with TestClient(create_app(tmp_path)) as second:
        unrelated = tmp_path / "tournaments" / "keep.txt"
        unrelated.write_text("Retain unrelated files")
        detail = second.get(f"/api/tournaments/{created['id']}")
        assert detail.status_code == 200
        assert detail.json() == saved
        summaries = second.get("/api/tournaments").json()
        assert {row["id"] for row in summaries} == {created["id"], other["id"]}
        assert next(row for row in summaries if row["id"] == created["id"])["progress"] == {
            "completed_games": 2,
            "total_games": 2,
        }
        deleted = second.delete(f"/api/tournaments/{created['id']}")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json() == {"deleted": True, "id": created["id"]}
        assert not (tmp_path / "tournaments" / created["id"]).exists()
        assert (tmp_path / "tournaments" / other["id"]).is_dir()
        assert unrelated.read_text() == "Retain unrelated files"
        assert second.get(f"/api/tournaments/{created['id']}").status_code == 404
        assert second.delete(f"/api/tournaments/{created['id']}").status_code == 404
        assert second.get(f"/api/tournaments/{created['id']}/games/0/replay").status_code == 404
        assert second.get(f"/api/tournaments/{other['id']}").json() == other
        assert second.get(f"/api/games/{game['id']}").json() == game
        assert any(row["id"] == player["id"] for row in second.app.state.store.players())


def test_completed_rule_outcomes_update_named_opponent_standings(client):
    config = configuration(max_plies=100)
    for player in config["players"]:
        player["config"]["time_limit"] = 0.1
    created = launch(client, config)
    completed = wait_for(client, created["id"], lambda row: row["status"] == "completed")
    assert [row["name"] for row in completed["config"]["players"]] == ["Shield bearer"] * 2
    result = completed["result"]
    assert result["truncated"] == 0
    assert all(match["outcome"] == "completed" for match in result["games"])
    expected_scores = [0.0, 0.0]
    for match in result["games"]:
        if match["winner"] == "draw":
            expected_scores = [value + 0.5 for value in expected_scores]
        else:
            winner = (
                match["attacker_player"]
                if match["winner"] == "attackers"
                else 1 - match["attacker_player"]
            )
            expected_scores[winner] += 1
    assert result["scores"] == expected_scores
    assert [row["score"] for row in result["standings"]] == expected_scores
    assert all(row["wins"] + row["losses"] + row["draws"] == 2 for row in result["standings"])


@pytest.mark.parametrize(
    "changes",
    [
        {"name": "   "},
        {"name": "x" * 81},
        {"rulesets": []},
        {"rulesets": ["brandubh", "brandubh"]},
        {"rulesets": ["../../outside"]},
        {"games": 3},
        {"games": 0},
        {"games": 102},
        {"games": True},
        {"max_plies": 0},
        {"max_plies": 1001},
        {"max_plies": 1.5},
        {"seed": -1},
        {"seed": True},
        {"players": []},
        {"players": [{"name": "Alone", "config": {"algorithm": "baseline"}}]},
        {"players": [{"config": {}}] * 5},
        {"output": "/tmp/unsafe-output"},
    ],
)
def test_invalid_tournament_setup_is_rejected_before_creating_data(client, changes):
    response = client.post("/api/tournaments", json=configuration(**changes))
    assert response.status_code in {400, 422}, response.text
    assert client.get("/api/tournaments").json() == []


@pytest.mark.parametrize(
    "player",
    [
        {"name": "Raven", "config": {"algorithm": "unknown"}},
        {"name": "Raven", "config": {"algorithm": "baseline", "time_limit": 0}},
        {"name": "Raven", "config": {"algorithm": "baseline", "model_path": "/etc/passwd"}},
        {"name": "Raven", "config": {"algorithm": "mcts", "iterations": True}},
        {"name": "Raven", "config": {"algorithm": "neural"}},
        {"name": "Raven", "profile_id": "nonexistent", "config": {}},
    ],
)
def test_invalid_opponent_config_is_rejected(client, player):
    config = configuration()
    config["players"][0] = player
    response = client.post("/api/tournaments", json=config)
    assert response.status_code in {400, 422}, response.text
    assert client.get("/api/tournaments").json() == []


def test_active_tournament_stops_keeps_partial_results_and_can_then_be_deleted(client):
    players = [
        {
            "name": name,
            "config": {"algorithm": "alpha_beta", "depth": 5, "time_limit": 0.05},
        }
        for name in ("Hugin", "Munin")
    ]
    created = launch(client, configuration(players=players, games=100, max_plies=2))
    assert client.get("/api/health").status_code == 200
    assert client.post("/api/tournaments", json=configuration()).status_code == 409
    refused = client.delete(f"/api/tournaments/{created['id']}")
    assert refused.status_code == 409, refused.text
    partial = wait_for(client, created["id"], lambda row: row["progress"]["completed_games"] >= 1)
    assert partial["status"] == "running"
    stopped = client.post(f"/api/tournaments/{created['id']}/cancel")
    assert stopped.status_code == 200, stopped.text
    cancelled = stopped.json()
    assert cancelled["status"] == "cancelled"
    assert 1 <= cancelled["progress"]["completed_games"] < 100
    assert len(cancelled["result"]["games"]) == cancelled["progress"]["completed_games"]
    assert cancelled["ended_at"]
    assert client.get(f"/api/tournaments/{created['id']}/games/0/replay").json()["validated"]
    retained = client.get(f"/api/tournaments/{created['id']}").json()
    assert retained == cancelled
    deleted = client.delete(f"/api/tournaments/{created['id']}")
    assert deleted.status_code == 200
    next_run = launch(client)
    wait_for(client, next_run["id"], lambda row: row["status"] == "completed")


def test_registered_model_is_protected_while_running_and_snapshot_survives_deletion(
    client, tmp_path
):
    from hnefatafl.models import ModelRegistry, PolicyValueNet, save_checkpoint

    checkpoint = save_checkpoint(
        tmp_path / "training-original.pt",
        PolicyValueNet("brandubh", 4, 0),
        {
            "name": "Eir",
            "iteration": 3,
            "training_config": {
                "iterations": 5,
                "games": 4,
                "mcts_iterations": 16,
                "seed": 42,
                "output_dir": str(tmp_path),
                "resume": str(tmp_path / "secret.pt"),
            },
        },
    )
    model = ModelRegistry(client.app.state.data_dir / "models").register(checkpoint)
    config = configuration()
    config["players"][0] = {
        "name": "Eir's champion",
        "profile_id": "neural",
        "config": {"model_id": model["id"], "iterations": 1, "time_limit": 0.01},
    }
    wrong_rules = deepcopy(config)
    wrong_rules["rulesets"] = ["brandubh", "tablut"]
    assert client.post("/api/tournaments", json=wrong_rules).status_code == 400
    running = launch(client, {**config, "games": 100, "max_plies": 1000})
    refused = client.delete(f"/api/models/{model['id']}")
    assert refused.status_code == 409
    assert "tournament" in refused.json()["detail"].lower()
    assert client.post(f"/api/tournaments/{running['id']}/cancel").status_code == 200
    completed = launch(client, config)
    completed = wait_for(client, completed["id"], lambda row: row["status"] == "completed")
    opponent = completed["config"]["players"][0]
    assert opponent["name"] == opponent["model_name"] == "Eir"
    assert opponent["rune"] == opponent["agent_rune"] == client.get("/api/models").json()[0]["rune"]
    assert opponent["model"]["architecture"]["channels"] == 4
    assert opponent["model"]["iteration"] == 3
    assert opponent["model"]["training_config"] == {
        "iterations": 5,
        "games": 4,
        "mcts_iterations": 16,
        "seed": 42,
    }
    renamed = client.patch(f"/api/models/{model['id']}", json={"name": "Eir renamed"})
    assert renamed.status_code == 200
    assert client.get(f"/api/tournaments/{completed['id']}").json() == completed
    assert opponent["config"]["model_id"] == model["id"]
    assert opponent["config"]["algorithm"] == "neural"
    assert opponent["variant_id"].startswith("ai:")
    # API documents never reveal the worker's resolved checkpoint path.
    assert "model_path" not in json.dumps(completed)
    assert str(tmp_path) not in json.dumps(completed)
    assert client.delete(f"/api/models/{model['id']}").status_code == 200
    assert checkpoint.exists()
    assert client.get(f"/api/tournaments/{completed['id']}").json() == completed
    replay = client.get(f"/api/tournaments/{completed['id']}/games/0/replay")
    assert replay.status_code == 200 and replay.json()["validated"]


def test_immediate_cancel_retains_structured_zero_game_results(client):
    config = configuration(games=100, max_plies=1000)
    config["players"][0]["config"] = {
        "algorithm": "alpha_beta",
        "depth": 5,
        "time_limit": 1,
    }
    created = launch(client, config)
    response = client.post(f"/api/tournaments/{created['id']}/cancel")
    assert response.status_code == 200, response.text
    stopped = response.json()
    assert stopped["status"] == "cancelled"
    assert stopped["progress"] == {"completed_games": 0, "total_games": 100}
    assert stopped["result"]["games"] == []
    assert stopped["result"]["scores"] == [0, 0]
    assert all(row["games"] == 0 for row in stopped["result"]["standings"])
    assert client.get(f"/api/tournaments/{created['id']}/games/0/replay").status_code == 404


def test_worker_failure_keeps_results_and_hides_checkpoint_details(client, tmp_path):
    from hnefatafl.models import ModelRegistry, PolicyValueNet, save_checkpoint

    checkpoint = save_checkpoint(
        tmp_path / "original.pt", PolicyValueNet("brandubh", 4, 0), {"name": "Broken raven"}
    )
    model = ModelRegistry(client.app.state.data_dir / "models").register(checkpoint)
    Path(model["path"]).write_bytes(b"Not a tensor checkpoint")
    config = configuration(execution={"mode": "sequential"})
    config["players"][0] = {
        "name": "Unavailable champion",
        "profile_id": "neural",
        "config": {"model_id": model["id"], "iterations": 1, "time_limit": 0.01},
    }
    created = launch(client, config)
    failed = wait_for(client, created["id"], lambda row: row["status"] == "failed")
    assert failed["error"]
    assert failed["ended_at"]
    assert failed["progress"]["completed_games"] == 0
    assert failed["result"]["games"] == []
    for stats in (failed["performance"], failed["result"]["performance"]):
        assert stats["active_games"] == 0
        assert stats["eta_seconds"] is None
        assert stats["pending_games"] == 2
    assert "model_path" not in json.dumps(failed)
    assert str(tmp_path) not in json.dumps(failed)
    assert "Traceback" not in json.dumps(failed)
    assert client.delete(f"/api/tournaments/{created['id']}").status_code == 200


def test_server_shutdown_stops_its_worker_and_retains_the_tournament(tmp_path):
    config = configuration(games=100, max_plies=1000)
    config["players"][0]["config"] = {
        "algorithm": "alpha_beta",
        "depth": 5,
        "time_limit": 1,
    }
    with TestClient(create_app(tmp_path)) as first:
        created = launch(first, config)
    with TestClient(create_app(tmp_path)) as second:
        record = second.get(f"/api/tournaments/{created['id']}").json()
        assert record["status"] == "cancelled"
        assert record["progress"]["completed_games"] == 0
        assert record["result"]["games"] == []
        assert record["ended_at"]


@pytest.mark.parametrize("stop", ["cancel", "shutdown", "lost", "existing_terminal"])
def test_local_terminal_progress_and_replay_survive_executor_loss(client, tmp_path, stop):
    from hnefatafl.ai import tournament
    from hnefatafl.tournaments import TournamentManager, tournament_progress

    identifier = "a" * 32
    config = configuration(games=4, execution={"mode": "sequential"})
    complete = threading.Event()
    retained = tournament(
        {**config, "players": [player["config"] for player in config["players"]]},
        lambda outcome: complete.set(),
        complete.is_set,
    )
    live = {"active_games": 2, "pending_games": 0, "failed_games": 1, "eta_seconds": 9}
    retained["performance"].update(live)
    store = client.app.state.store
    original = {
        "id": identifier,
        "name": config["name"],
        "status": "cancelled" if stop == "existing_terminal" else "running",
        "created_at": "2026-01-01T00:00:00Z",
        "config": config,
        "progress": tournament_progress(retained, 4),
        "result": retained,
        "pid": 2147483647,
    }
    store.save_tournament(original)
    if stop in ("cancel", "shutdown"):
        manager = TournamentManager(store, client.app.state.data_dir)
        child_pid_path = tmp_path / "child.pid"
        coordinator = subprocess.Popen(
            [
                sys.executable,
                "-c",
                """import signal, subprocess, sys
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
Path(sys.argv[1]).write_text(str(child.pid))
signal.pause()
""",
                str(child_pid_path),
            ],
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 5
            while not child_pid_path.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            child_pid = int(child_pid_path.read_text())
            manager.processes[identifier] = coordinator
            if stop == "shutdown":
                manager.shutdown()
            else:
                manager.cancel(identifier)
            assert coordinator.returncode == -signal.SIGKILL
            assert identifier not in manager.processes
            child_status = Path(f"/proc/{child_pid}/status")
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                try:
                    if "State:\tZ" in child_status.read_text():
                        break
                except FileNotFoundError:
                    break
                time.sleep(0.01)
            else:
                pytest.fail("The coordinator's child is still running")
        finally:
            with suppress(ProcessLookupError):
                os.killpg(coordinator.pid, signal.SIGKILL)
            coordinator.wait(timeout=5)

    record = client.get(f"/api/tournaments/{identifier}").json()
    assert record["status"] == ("failed" if stop == "lost" else "cancelled")
    assert record["progress"] == {"completed_games": 1, "total_games": 4}
    copies = [record["performance"], record["result"]["performance"]]
    saved = store.get_tournament(identifier)
    if stop == "existing_terminal":
        assert saved == original
    else:
        copies.extend([saved["progress"], saved["result"]["performance"]])
    for stats in copies:
        assert stats["active_games"] == 0
        assert stats["eta_seconds"] is None
        assert stats["pending_games"] == 2
        assert stats["failed_games"] == 1
        assert stats["unfinished_games"] == 1
    assert record["performance"]["execution"] == retained["execution"]
    assert record["result"]["games"] == retained["games"]
    assert client.get(f"/api/tournaments/{identifier}/games/0/replay").json()["validated"]


def test_schema_two_upgrade_keeps_existing_history_and_archived_metadata(tmp_path):
    database = tmp_path / "history.sqlite3"
    store = Store(database)
    game = {"id": "history", "version": 0, "created_at": "2026-01-01", "moves": []}
    store.create_game(game)
    stored_player(store, {"id": "retired", "name": "Freya", "created_at": "2026-01-01"})
    retired_player(store, "retired", "2026-01-02")
    store.archive_model({"id": "old-model", "name": "Eir"})
    with sqlite3.connect(database) as connection:
        connection.execute("DROP TABLE tournaments")
        connection.execute("PRAGMA user_version=2")
    upgraded = Store(database)
    assert upgraded.get_game("history") == game
    assert upgraded.players() == []
    assert upgraded.players(include_deleted=True)[0]["deleted_at"] == "2026-01-02"
    assert upgraded.historical_models() == [{"id": "old-model", "name": "Eir"}]
    with sqlite3.connect(database) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION


def test_interrupted_worker_is_reported_without_losing_retained_data(tmp_path):
    store = Store(tmp_path / "hnefatafl.sqlite3")
    interrupted = {
        "id": "a" * 32,
        "name": "Interrupted saga",
        "status": "running",
        "created_at": "2026-01-01T00:00:00Z",
        "config": configuration(),
        "progress": {"completed_games": 0, "total_games": 2},
        "pid": 2147483647,
    }
    store.save_tournament(interrupted)
    with TestClient(create_app(tmp_path)) as session:
        record = session.get(f"/api/tournaments/{interrupted['id']}").json()
        assert record["status"] == "failed"
        assert record["ended_at"]
        assert record["error"]
        cleaned = deepcopy(record["config"])
        for player in cleaned["players"]:
            assert player.pop("rune")
            assert player.pop("agent_rune")
        assert cleaned == interrupted["config"]
        assert store.get_tournament(interrupted["id"])["config"] == interrupted["config"]
        assert record["progress"] == interrupted["progress"]
        assert session.delete(f"/api/tournaments/{interrupted['id']}").status_code == 200


def test_tournament_names_come_from_profiles_without_client_aliases(client):
    config = configuration()
    config["players"] = [
        {"profile_id": "baseline", "config": {"time_limit": 0.01}},
        {
            "name": "This alias is ignored",
            "profile_id": "alpha_beta",
            "config": {"time_limit": 0.01, "depth": 1},
        },
    ]
    created = launch(client, config)
    players = created["config"]["players"]
    assert [player["name"] for player in players] == ["Shield bearer", "Jarl"]
    assert all(player["name"] == player["profile_name"] for player in players)
    wait_for(client, created["id"], lambda row: row["status"] == "completed")


@pytest.mark.parametrize(
    ("profile_id", "expected"),
    [
        ("baseline", {"algorithm": "baseline", "time_limit": 1.0}),
        ("alpha_beta", {"algorithm": "alpha_beta", "depth": 5, "time_limit": 2.0}),
        (
            "mcts",
            {
                "algorithm": "mcts",
                "iterations": 5000,
                "temperature": 0.0,
                "exploration": 1.4,
                "time_limit": 2.0,
            },
        ),
    ],
)
def test_tournament_named_presets_have_fixed_budgets(client, monkeypatch, profile_id, expected):
    from hnefatafl.tournaments import TournamentManager

    monkeypatch.setattr(
        TournamentManager, "launch", lambda _manager, _name, config: {"config": config}
    )
    response = client.post(
        "/api/tournaments",
        json=configuration(
            players=[
                {
                    "profile_id": profile_id,
                    "config": {
                        "algorithm": "baseline",
                        "depth": 1,
                        "iterations": 2,
                        "time_limit": 0.01,
                        "temperature": 1,
                        "exploration": 0.2,
                        "heuristic": "shield_bearer",
                    },
                },
                {"config": {"algorithm": "alpha_beta", "depth": 3, "time_limit": 0.2}},
                {"config": {"algorithm": "baseline", "time_limit": 0.03}},
            ]
        ),
    )
    assert response.status_code == 201, response.text
    players = response.json()["config"]["players"]
    for key, value in expected.items():
        assert players[0]["config"][key] == value
    # A named preset is authoritative: its recorded evaluator replaces the one
    # supplied beside it, which is why the setup form no longer offers the
    # heuristic selector for a fixed preset.
    if profile_id == "baseline":
        assert "heuristic" not in players[0]["config"]
    else:
        assert players[0]["config"]["heuristic"] == "shield_maiden"
    assert players[1]["config"]["algorithm"] == "alpha_beta"
    assert players[1]["config"]["depth"] == 3
    assert players[1]["config"]["time_limit"] == 0.2
    assert players[2]["config"]["algorithm"] == "baseline"
    assert players[2]["config"]["time_limit"] == 0.03


def test_tournament_export_contains_configuration_and_results_without_server_metadata(
    client, monkeypatch
):
    from hnefatafl.tournaments import TournamentManager

    record = launch(client, configuration())
    record = wait_for(client, record["id"], lambda row: row["status"] == "completed")
    response = client.get(f"/api/tournaments/{record['id']}/export")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/json")
    assert "attachment" in response.headers["content-disposition"]
    document = response.json()
    assert document["format"] == "hnefatafl-tournament-configuration"
    assert document["format_version"] == 1
    assert document["name"] == record["name"]
    assert document["rulesets"] == record["config"]["rulesets"]
    assert document["games"] == record["config"]["games"]
    assert document["max_plies"] == record["config"]["max_plies"]
    assert document["seed"] == record["config"]["seed"]
    for player in document["players"]:
        assert set(player) <= {"profile_id", "config"}
        assert player["config"]["algorithm"]
    assert document["results"]["status"] == "completed"
    assert document["results"]["result"]["games"]
    # Server-managed identifiers, worker PID and runes never leak into the export.
    serialized = json.dumps(document)
    assert record["id"] not in serialized
    assert '"pid"' not in serialized and "agent_rune" not in serialized
    # The exported configuration round-trips as a fresh, valid request.
    body = {
        key: document[key] for key in ("name", "rulesets", "players", "games", "max_plies", "seed")
    }
    monkeypatch.setattr(
        TournamentManager, "launch", lambda _manager, name, config: {"name": name, "config": config}
    )
    recreated = client.post("/api/tournaments", json=body)
    assert recreated.status_code == 201, recreated.text


def test_custom_tournament_mcts_keeps_explicit_budget(client, monkeypatch):
    from hnefatafl.tournaments import TournamentManager

    monkeypatch.setattr(
        TournamentManager, "launch", lambda _manager, _name, config: {"config": config}
    )
    response = client.post(
        "/api/tournaments",
        json=configuration(
            players=[
                {"config": {"algorithm": "mcts", "iterations": 33, "time_limit": 7.5}},
                {"config": {"algorithm": "baseline", "time_limit": 0.03}},
            ]
        ),
    )
    assert response.status_code == 201, response.text
    players = response.json()["config"]["players"]
    assert players[0]["config"]["algorithm"] == "mcts"
    assert players[0]["config"]["iterations"] == 33
    assert players[0]["config"]["time_limit"] == 7.5


@pytest.mark.parametrize("algorithm", ["mcts", "alpha_beta", "neural"])
def test_model_backed_opponents_keep_their_registered_model(client, tmp_path, algorithm):
    from hnefatafl.models import ModelRegistry, PolicyValueNet, save_checkpoint

    checkpoint = save_checkpoint(
        tmp_path / "backed.pt", PolicyValueNet("brandubh", 4, 0), {"name": "Backed"}
    )
    model = ModelRegistry(client.app.state.data_dir / "models").register(checkpoint)
    config = configuration(max_plies=2)
    config["players"][0] = {
        "name": "Backed",
        "config": {"algorithm": algorithm, "model_id": model["id"], "time_limit": 0.01},
    }
    created = launch(client, config)
    stored = created["config"]["players"][0]["config"]
    # The server infers neural evaluation from a recorded model for every
    # algorithm that supports one; the browser importer mirrors this contract.
    assert stored["algorithm"] == algorithm
    assert stored["model_id"] == model["id"]
    assert stored["evaluation"] == "neural"
    wait_for(client, created["id"], lambda row: row["status"] == "completed")


def test_api_rejects_neural_symmetry_reuse_for_a_model_backed_search(client, tmp_path):
    from hnefatafl.models import ModelRegistry, PolicyValueNet, save_checkpoint

    checkpoint = save_checkpoint(
        tmp_path / "symmetry.pt", PolicyValueNet("brandubh", 4, 0), {"name": "Symmetry"}
    )
    model = ModelRegistry(client.app.state.data_dir / "models").register(checkpoint)
    for search in ({"symmetry_pruning": True}, {"symmetry_transposition": True}):
        config = configuration()
        config["players"][0] = {
            "config": {
                "algorithm": "alpha_beta",
                "model_id": model["id"],
                "time_limit": 0.01,
                "search": search,
            }
        }
        response = client.post("/api/tournaments", json=config)
        assert response.status_code == 400, response.text
    assert client.get("/api/tournaments").json() == []
