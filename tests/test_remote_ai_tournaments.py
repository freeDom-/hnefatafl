"""Worker claims and durable result publication for AI Testing."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
import threading
import time

import pytest

from auth_support import AuthenticatedClient
from hnefatafl.ai import tournament
from hnefatafl.remote_worker import (
    Lease,
    TournamentRunner,
    WorkerAPIError,
    _read_json,
    _write_private,
)
from hnefatafl.server import create_app
from test_remote_api import claim, queue, worker


@pytest.fixture
def client(tmp_path):
    with AuthenticatedClient(create_app(tmp_path / "server")) as session:
        yield session


def capable(client, capacity=2):
    enrolled, headers = worker(client, capacity)
    response = client.post(
        "/api/worker/heartbeat",
        headers=headers,
        json={
            "capabilities": {
                "package_version": client.app.version,
                "ai_tournaments": True,
                "ai_tournament_protocol": 2,
                "inference_backends": ["pytorch"],
                "training_symmetry_modes": ["off", "random_d4"],
            }
        },
    )
    assert response.status_code == 200, response.text
    return enrolled, headers


def request(worker_id, **changes):
    return {
        "name": "Remote comparison",
        "worker_id": worker_id,
        "players": [{"config": {"algorithm": "baseline"}}] * 2,
        "games": 4,
        "max_plies": 3,
        "seed": 5,
        "randomize_start_positions": True,
        "execution": {"mode": "sequential"},
        **changes,
    }


def report(client, headers, lease, sequence, **body):
    return client.post(
        f"/api/worker/tournaments/{lease['id']}/report",
        headers=headers,
        json={"lease_token": lease["lease_token"], "sequence": sequence, **body},
    )


def finish(client, headers, lease, status):
    return client.post(
        f"/api/worker/tournaments/{lease['id']}/finish",
        headers=headers,
        json={"lease_token": lease["lease_token"], "status": status},
    )


class LocalTransport:
    timeout = 2

    def __init__(self, client, headers):
        self.client = client
        self.headers = headers
        self.token = headers["Authorization"].removeprefix("Bearer ")

    def request(self, route, payload):
        reply = self.client.post(route, headers=self.headers, json=payload)
        if reply.status_code >= 400:
            raise WorkerAPIError(reply.text, reply.status_code)
        return reply.json()

    def download_checkpoint(self, route, lease_token, path, *, require_digest, should_stop=None):
        reply = self.client.get(route, headers={**self.headers, "X-Lease-Token": lease_token})
        assert reply.status_code == 200, reply.text
        assert (
            require_digest
            and hashlib.sha256(reply.content).hexdigest() == reply.headers["X-Checkpoint-SHA256"]
        )
        path.write_bytes(reply.content)

    def redact(self, message, token):
        return message.replace(token, "[redacted]")


def spool_entries(result):
    return [
        {key: game[key] for key in ("game_index", "moves", "total_decision_time", "diagnostics")}
        for game in result["games"]
    ]


def test_slot_exclusivity_idempotent_out_of_order_publication_and_replay(client):
    enrolled, headers = capable(client)
    legacy, _ = worker(client)
    assert client.post("/api/tournaments", json=request(legacy["id"])).status_code == 409
    saved = client.post("/api/tournaments", json=request(enrolled["id"]))
    assert saved.status_code == 201, saved.text
    assert saved.json()["executor"]["queued"]
    identifier = saved.json()["id"]
    lease = claim(client, headers)
    assert lease["id"] == identifier and lease["kind"] == "tournament"
    assert claim(client, headers) == lease
    training = queue(client, worker_id=enrolled["id"])
    assert claim(client, headers, "training-next") is None

    result = tournament(lease["config"])
    games = [
        {key: game[key] for key in ("game_index", "moves", "total_decision_time", "diagnostics")}
        for game in result["games"]
    ]
    body = {"games": [games[3]], "execution": result["execution"]}
    assert report(client, headers, lease, 0, **body).status_code == 200
    assert report(client, headers, lease, 0, **body).status_code == 200
    assert report(client, headers, lease, 0, **{**body, "games": games[:1]}).status_code == 409
    replay = f"/api/tournaments/{identifier}/games"
    assert client.get(f"{replay}/3/replay").json()["validated"]
    assert client.get(f"{replay}/0/replay").status_code == 404
    assert finish(client, headers, lease, "completed").status_code == 409

    forged = {**games[0], "moves": [{"source": 0, "target": 1}]}
    assert report(client, headers, lease, 1, games=[forged]).status_code == 400
    assert report(client, headers, lease, 1, games=games[:3]).status_code == 200
    assert report(client, headers, lease, 0, **body).status_code == 409
    assert finish(client, headers, lease, "completed").json()["status"] == "completed"
    assert finish(client, headers, lease, "completed").json()["status"] == "completed"
    assert report(client, headers, lease, 2).status_code == 409

    stored = client.get(f"/api/tournaments/{identifier}").json()
    assert stored["progress"]["completed_games"] == 4
    assert stored["performance"]["active_games"] == 0
    assert stored["result"]["scores"] == result["scores"]
    assert stored["result"]["by_ruleset"] == result["by_ruleset"]
    assert [item["game_index"] for item in stored["result"]["games"]] == [0, 1, 2, 3]
    assert "lease_hash" not in str(stored)
    exported = client.get(f"/api/tournaments/{identifier}/export").json()
    assert exported["execution"]["mode"] == "sequential"
    assert "worker_id" not in exported
    assert claim(client, headers, "training-next")["id"] == training["id"]


def test_remote_cancel_holds_the_slot_until_ack_and_revoked_reports_fail(client):
    enrolled, headers = capable(client)
    identifier = client.post("/api/tournaments", json=request(enrolled["id"])).json()["id"]
    lease = claim(client, headers)
    stopped = client.post(f"/api/tournaments/{identifier}/cancel").json()
    assert stopped["executor"]["stopping"]
    assert report(client, headers, lease, 0).json()["cancel_requested"]
    assert finish(client, headers, lease, "cancelled").json()["status"] == "cancelled"
    next_id = client.post("/api/tournaments", json=request(enrolled["id"])).json()["id"]
    next_lease = claim(client, headers, "new-series")
    assert next_lease["id"] == next_id
    client.delete(f"/api/training/workers/{enrolled['id']}")
    assert report(client, headers, next_lease, 0).status_code == 403
    assert client.get(f"/api/tournaments/{next_id}").json()["status"] == "failed"


def test_expired_or_wrong_leases_cannot_write(client):
    enrolled, headers = capable(client)
    _, other = capable(client)
    created = client.post("/api/tournaments", json=request(enrolled["id"])).json()
    lease = claim(client, headers)
    assert report(client, other, lease, 0).status_code == 403
    store = client.app.state.store
    record = store.get_tournament(created["id"])
    assert record is not None
    store.update_tournament(record["id"], {"remote": {**record["remote"], "expires": 0}})
    assert report(client, headers, lease, 0).status_code == 409
    assert client.get(f"/api/tournaments/{created['id']}").json()["status"] == "failed"


@pytest.mark.parametrize(
    "execution",
    [
        {"concurrent_games": True},
        {"inference_batch_size": 65},
        {"search_workers": -1},
        {"cpu_threads": 0},
        {"mode": "parallel"},
        {"inference_backend": "openvino", "inference_device": "cuda"},
        {"_model": {"path": "/"}},
    ],
)
def test_execution_configuration_rejects_invalid_and_internal_fields(client, execution):
    response = client.post("/api/tournaments", json={**request(None), "execution": execution})
    assert response.status_code == 422


def test_real_worker_subprocess_downloads_checkpoint_runs_and_reports(client, tmp_path):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    enrolled, headers = capable(client)
    checkpoint = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
    with checkpoint.open("rb") as data:
        response = client.post("/api/models/import", files={"file": ("model.pt", data)})
    assert response.status_code in (200, 201), response.text
    model_id = response.json()["id"]
    response = client.post(
        "/api/tournaments",
        json=request(
            enrolled["id"],
            players=[{"config": {"algorithm": "neural", "model_id": model_id, "iterations": 2}}]
            * 2,
            execution={"mode": "batched", "concurrent_games": 4, "cpu_threads": 1},
        ),
    )
    assert response.status_code == 201, response.text
    lease = claim(client, headers)
    directory = tmp_path / "worker"
    directory.mkdir()

    status = TournamentRunner(
        LocalTransport(client, headers), Lease(lease, 0.05, 120), directory, threading.Event()
    ).run()
    assert status["status"] == "completed", (status, (directory / "worker.log").read_text())
    stored = client.get(f"/api/tournaments/{lease['id']}").json()
    assert stored["progress"]["completed_games"] == 4
    assert stored["performance"]["inference_batch_size_average"] > 1
    assert not list(directory.glob("*.pt"))


@pytest.mark.parametrize("failure", ["lost_ack", "crash_saving_ack"])
def test_unacknowledged_report_is_replayed_after_restart(client, tmp_path, monkeypatch, failure):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    spool = tmp_path / "games.jsonl"
    spool.write_text(json.dumps(games[0]) + "\n")
    _write_private(
        tmp_path / "progress.json", {"execution": result["execution"], "elapsed_seconds": 1}
    )
    sent = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            sent.append(payload)
            reply = super().request(route, payload)
            if len(sent) == 1 and failure == "lost_ack":
                raise WorkerAPIError("Lost acknowledgement")
            return reply

    transport = Transport(client, headers)
    first = TournamentRunner(transport, lease, tmp_path, threading.Event())
    if failure == "crash_saving_ack":

        def save(path, value):
            if value.get("sequence") == 1:
                raise OSError("Stopped before acknowledgement was saved")
            _write_private(path, value)

        monkeypatch.setattr("hnefatafl.remote_worker._write_private", save)

    with pytest.raises((WorkerAPIError, OSError)):
        first._publish_tournament()
    assert _read_json(tmp_path / "lease.json")["pending_tournament_report"]["payload"] == sent[0]
    assert "tournament_offset" not in _read_json(tmp_path / "lease.json")
    with spool.open("a") as stream:
        for game in games[1:]:
            stream.write(json.dumps(game) + "\n")
    _write_private(
        tmp_path / "progress.json", {"execution": result["execution"], "elapsed_seconds": 2}
    )

    monkeypatch.setattr("hnefatafl.remote_worker._write_private", _write_private)
    recovered = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    recovered._recover_process()
    assert recovered._publish_tournament() == (False, 1)
    assert sent[0] == sent[1]
    assert recovered._publish_tournament() == (False, 3)
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert [game["game_index"] for game in detail["result"]["games"]] == [0, 1, 2, 3]
    assert finish(client, headers, lease.job, "completed").json()["status"] == "completed"


@pytest.mark.parametrize("stop", [None, "cancel", "revoke"])
def test_tournament_lease_renews_during_slow_checkpoint_transfer(tmp_path, monkeypatch, stop):
    from hnefatafl.models import PolicyValueNet, save_checkpoint
    from hnefatafl.remote_training import RemoteTraining

    original = RemoteTraining.__init__

    def shortened(self, *args, **kwargs):
        original(self, *args, **kwargs)
        self.lease_seconds = 0.8

    monkeypatch.setattr(RemoteTraining, "__init__", shortened)
    with AuthenticatedClient(create_app(tmp_path / "server")) as client:
        path = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
        with path.open("rb") as source:
            model = client.post("/api/models/import", files={"file": ("model.pt", source)}).json()
        enrolled, headers = capable(client)
        setup = request(
            enrolled["id"],
            players=[
                {
                    "config": {
                        "algorithm": "neural",
                        "search_wrapper": "none",
                        "model_id": model["id"],
                    }
                }
            ]
            * 2,
        )
        created = client.post("/api/tournaments", json=setup)
        assert created.status_code == 201, created.text
        lease = claim(client, headers)
        identifier = lease["id"]
        directory = tmp_path / "worker"
        directory.mkdir()
        entered = threading.Event()
        renewals = []
        transfers = []

        class SlowTransport(LocalTransport):
            def request(self, route, payload):
                reply = super().request(route, payload)
                if route.endswith("/renew") and not reply["terminal"]:
                    renewals.append(time.monotonic())
                return reply

            def download_checkpoint(self, route, lease_token, path, *, require_digest, should_stop):
                transfers.append(path)
                if not stop and len(transfers) == 1:
                    raise WorkerAPIError("Interrupted checkpoint transfer")
                entered.set()
                deadline = time.monotonic() + 1.1
                while time.monotonic() < deadline:
                    if should_stop():
                        raise InterruptedError("Transfer stopped")
                    time.sleep(0.02)
                super().download_checkpoint(route, lease_token, path, require_digest=require_digest)

        runner = TournamentRunner(
            SlowTransport(client, headers), Lease(lease, 0.07, 0.8), directory, threading.Event()
        )
        with ThreadPoolExecutor(1) as pool:
            result = pool.submit(runner.run)
            assert entered.wait(5)
            if stop == "cancel":
                assert client.post(f"/api/tournaments/{identifier}/cancel").status_code == 200
            elif stop == "revoke":
                assert client.delete(f"/api/training/workers/{enrolled['id']}").status_code == 200
            expected = {None: "completed", "cancel": "cancelled", "revoke": "failed"}[stop]
            assert result.result(timeout=15)["status"] == expected
        assert client.get(f"/api/tournaments/{identifier}").json()["status"] == expected
        assert not list(directory.glob("*.pt"))
        if not stop:
            assert len(transfers) == 2 and len(renewals) > 3
        else:
            assert not (directory / "worker.log").exists()


@pytest.mark.parametrize(
    "patch",
    [
        {"decisions": 999},
        {"total_cutoffs": 1.5},
        {"total_cutoffs": True},
        {"depth_cap_reached_fraction": 1.01},
        {"arbitrary_counter": 4},
        {"configured_simulations": 1, "simulation_decisions": 1},
    ],
)
def test_invalid_diagnostics_cannot_change_the_saved_result(client, patch):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = claim(client, headers)
    result = tournament(lease["config"])
    game = spool_entries(result)[0]
    malformed = {
        **game,
        "diagnostics": {
            **game["diagnostics"],
            "attackers": {**game["diagnostics"]["attackers"], **patch},
        },
    }
    assert report(
        client, headers, lease, 0, games=[malformed], execution=result["execution"]
    ).status_code in (400, 422)
    assert (
        report(client, headers, lease, 0, games=[game], execution=result["execution"]).status_code
        == 200
    )


def test_worker_shutdown_drains_completed_games_before_finishing(client, tmp_path, monkeypatch):
    from types import SimpleNamespace

    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = claim(client, headers)
    stop = threading.Event()
    result = tournament(lease["config"])
    runner = TournamentRunner(
        LocalTransport(client, headers), Lease(lease, 0.05, 120), tmp_path, stop
    )

    def start(_checkpoints):
        runner.process = SimpleNamespace(poll=lambda: None)
        (tmp_path / "games.jsonl").write_text(json.dumps(spool_entries(result)[2]) + "\n")
        _write_private(tmp_path / "progress.json", {"execution": result["execution"]})
        stop.set()
        return True

    monkeypatch.setattr(runner, "_start_tournament", start)
    monkeypatch.setattr(runner, "_signal_child", lambda: None)
    monkeypatch.setattr(runner, "_reap", lambda: None)
    assert runner.run()["status"] == "cancelled"
    stored = client.get(f"/api/tournaments/{lease['id']}").json()
    assert [game["game_index"] for game in stored["result"]["games"]] == [2]
    assert stored["performance"]["active_games"] == 0
    assert stored["performance"]["pending_games"] == 3


def test_remote_standings_rebuild_from_committed_replays_on_server_restart(client):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = claim(client, headers)
    result = tournament(lease["config"])
    games = spool_entries(result)
    assert (
        report(
            client, headers, lease, 0, games=games[2:], execution=result["execution"]
        ).status_code
        == 200
    )
    with AuthenticatedClient(create_app(client.app.state.data_dir)) as restarted:
        assert report(restarted, headers, lease, 1, games=games[:2]).status_code == 200
        assert finish(restarted, headers, lease, "completed").json()["status"] == "completed"
        saved = restarted.get(f"/api/tournaments/{lease['id']}").json()["result"]
        assert [game["game_index"] for game in saved["games"]] == list(range(4))
        assert saved["scores"] == result["scores"]
        assert saved["by_ruleset"] == result["by_ruleset"]


def test_executor_capabilities_and_offline_selection(client):
    capable_worker, _ = capable(client)
    store = client.app.state.store
    record = store.get_worker(capable_worker["id"])
    record["last_seen_epoch"] = 0
    store.save_worker(record)
    executors = client.get("/api/tournaments/executors?include_devices=true").json()
    assert executors[0]["id"] == "" and "capabilities" in executors[0]
    assert executors[1]["status"] == "offline"
    assert client.post("/api/tournaments", json=request(capable_worker["id"])).status_code == 409


def test_malformed_tournament_report_does_not_echo_nonfinite_values_or_tokens(client):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = claim(client, headers)
    endpoint = f"/api/worker/tournaments/{lease['id']}/report"
    body = json.dumps(
        {"lease_token": lease["lease_token"], "sequence": 0, "elapsed_seconds": 123.456}
    )
    result = client.post(
        endpoint,
        headers={**headers, "Content-Type": "application/json"},
        content=body.replace("123.456", "1e999"),
    )
    assert result.status_code == 422
    assert lease["lease_token"] not in result.text
    oversized = client.post(endpoint, headers=headers, content=b" " * 512_001)
    assert oversized.status_code == 413
    assert report(client, headers, lease, 0).status_code == 200
