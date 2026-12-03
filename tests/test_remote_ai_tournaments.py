"""Worker claims and durable result publication for AI Testing."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
import threading
import time
from types import SimpleNamespace

import pytest

from auth_support import AuthenticatedClient
from hnefatafl.ai import tournament
from hnefatafl.remote_worker import (
    Lease,
    TournamentRunner,
    WorkerAPIError,
    _read_json,
    _write_private,
    run_worker,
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


def append_spool(directory, games):
    with (directory / "games.jsonl").open("ab") as stream:
        for game in games:
            stream.write(json.dumps(game).encode() + b"\n")
        return stream.tell()


def stopped_spool(directory, result, games, status):
    offset = append_spool(directory, games)
    _write_private(
        directory / "progress.json",
        {"spool_offset": offset, "execution": result["execution"], "elapsed_seconds": 9},
    )
    _write_private(directory / "result.json", {"status": status})
    return offset


@pytest.fixture
def exhaust_normal_retry(monkeypatch):
    # Treat a failed first request as exhaustion of the ordinary retry window.
    # The additional recovery loop and lease-renewal thread run normally.
    monkeypatch.setattr(TournamentRunner, "_exchange", lambda self, operation: operation())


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
    "terminal", ["finish", "cancel", "failed", "failed_after_cancel", "revoke", "expire"]
)
def test_remote_terminal_progress_agrees_with_the_retained_replays(client, terminal):
    enrolled, headers = capable(client)
    created = client.post("/api/tournaments", json=request(enrolled["id"])).json()
    lease = claim(client, headers)
    result = tournament(lease["config"])
    games = spool_entries(result)
    retained = games if terminal == "finish" else games[1:2]
    reply = report(
        client,
        headers,
        lease,
        0,
        games=retained,
        execution=result["execution"],
        active_games=1,
        failed_games=int(terminal != "finish"),
        elapsed_seconds=2,
    )
    assert reply.status_code == 200, reply.text
    identifier = created["id"]
    store = client.app.state.store
    if terminal == "finish":
        assert finish(client, headers, lease, "completed").status_code == 200
    elif terminal == "cancel":
        assert client.post(f"/api/tournaments/{identifier}/cancel").status_code == 200
        assert finish(client, headers, lease, "cancelled").status_code == 200
    elif terminal in ("failed", "failed_after_cancel"):
        if terminal == "failed_after_cancel":
            assert client.post(f"/api/tournaments/{identifier}/cancel").status_code == 200
        assert finish(client, headers, lease, "failed").status_code == 200
    elif terminal == "revoke":
        assert client.delete(f"/api/training/workers/{enrolled['id']}").status_code == 200
    else:
        record = store.get_tournament(identifier)
        store.update_tournament(identifier, {"remote": {**record["remote"], "expires": 0}})

    record = client.get(f"/api/tournaments/{identifier}").json()
    expected_status = {"finish": "completed", "cancel": "cancelled"}.get(terminal, "failed")
    assert record["status"] == expected_status
    assert record["progress"] == {"completed_games": len(retained), "total_games": 4}
    for stats in (record["performance"], record["result"]["performance"]):
        assert stats["active_games"] == 0
        assert stats["eta_seconds"] is None
        assert stats["failed_games"] == (0 if terminal == "finish" else 1)
        assert stats["pending_games"] == (0 if terminal == "finish" else 2)
        assert stats["unfinished_games"] == record["result"]["truncated"]
    assert record["performance"]["execution"] == record["result"]["execution"]
    assert record["config"]["execution"]["mode"] == "sequential"
    assert [game["game_index"] for game in record["result"]["games"]] == [
        game["game_index"] for game in retained
    ]
    for game in retained:
        replay = client.get(f"/api/tournaments/{identifier}/games/{game['game_index']}/replay")
        assert replay.json()["validated"]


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
    assert (
        _read_json(directory / "lease.json")["tournament_offset"]
        == _read_json(directory / "progress.json")["spool_offset"]
        == (directory / "games.jsonl").stat().st_size
    )
    assert not list(directory.glob("*.pt"))


@pytest.mark.parametrize("failure", ["lost_ack", "crash_saving_ack"])
def test_unacknowledged_report_is_replayed_after_restart(client, tmp_path, monkeypatch, failure):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    _write_private(
        tmp_path / "progress.json",
        {
            "spool_offset": append_spool(tmp_path, games[:1]),
            "execution": result["execution"],
            "elapsed_seconds": 1,
        },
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
    _write_private(
        tmp_path / "progress.json",
        {
            "spool_offset": append_spool(tmp_path, games[1:]),
            "execution": result["execution"],
            "elapsed_seconds": 2,
        },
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


@pytest.mark.parametrize(
    "interruption", ["lost_ack", "restart", "cancellation", "failure_during_shutdown"]
)
def test_final_drain_retries_an_empty_report_before_publishing_all_games(
    client, tmp_path, monkeypatch, interruption
):
    from types import SimpleNamespace

    enrolled, headers = capable(client)
    assert (
        client.post("/api/tournaments", json=request(enrolled["id"], games=20)).status_code == 201
    )
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)[::-1]
    shutting_down = interruption in ("cancellation", "failure_during_shutdown")
    expected = {
        "cancellation": "cancelled",
        "failure_during_shutdown": "failed",
    }.get(interruption, "completed")
    if shutting_down:
        games.pop()
    stop = threading.Event()
    sent = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            reply = super().request(route, payload)
            if not route.endswith("/report"):
                return reply
            sent.append(payload)
            if len(sent) == 2:
                # The executor finishes after the server accepts the empty
                # periodic report and before the supervisor receives its ACK.
                assert payload["games"] == []
                offset = append_spool(tmp_path, games)
                _write_private(
                    tmp_path / "progress.json",
                    {
                        "spool_offset": offset,
                        "execution": result["execution"],
                        "elapsed_seconds": 9,
                    },
                )
                with (tmp_path / "games.jsonl").open("ab") as stream:
                    stream.write(b'{"game_index":')
                _write_private(tmp_path / "result.json", {"status": expected})
                if shutting_down:
                    stop.set()
                if interruption != "restart":
                    raise WorkerAPIError("Lost acknowledgement")
            return reply

    transport = Transport(client, headers)
    runner = TournamentRunner(transport, lease, tmp_path, stop)
    polls = iter([None, 0])

    def start(_checkpoints):
        runner.process = SimpleNamespace(poll=lambda: next(polls, 0), wait=lambda **_: 0)
        return True

    monkeypatch.setattr(runner, "_start_tournament", start)
    if interruption == "restart":

        def save(path, value):
            if value.get("sequence") == 2:
                raise OSError("Stopped before acknowledgement was saved")
            _write_private(path, value)

        with monkeypatch.context() as patch:
            patch.setattr("hnefatafl.remote_worker._write_private", save)
            assert runner.run()["status"] == "failed"
        pending = _read_json(tmp_path / "lease.json")["pending_tournament_report"]
        assert pending["payload"] == sent[1]
        assert pending["end_offset"] == 0
        runner = TournamentRunner(transport, lease, tmp_path, stop, recover=True)

    assert runner.run()["status"] == expected
    assert sent[1] == sent[2]
    assert [len(payload["games"]) for payload in sent[3:] if payload["games"]] == [
        8,
        8,
        len(games) - 16,
    ]
    assert sent[-1]["elapsed_seconds"] == 9
    assert all("spool_offset" not in payload for payload in sent)
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert detail["status"] == expected
    assert detail["performance"]["elapsed_seconds"] == 9
    assert [game["game_index"] for game in detail["result"]["games"]] == sorted(
        game["game_index"] for game in games
    )
    saved = _read_json(tmp_path / "lease.json")
    assert saved["pending_tournament_report"] is None
    assert saved["tournament_offset"] == _read_json(tmp_path / "progress.json")["spool_offset"]


def test_recovery_acknowledges_final_metadata_even_at_the_same_spool_offset(client, tmp_path):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    snapshot = {
        "execution": result["execution"],
        "spool_offset": append_spool(tmp_path, spool_entries(result)),
    }
    _write_private(tmp_path / "progress.json", {**snapshot, "elapsed_seconds": 1})
    sent = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            reply = super().request(route, payload)
            if route.endswith("/report"):
                sent.append(payload)
                if len(sent) == 1:
                    raise WorkerAPIError("Lost acknowledgement")
            return reply

    transport = Transport(client, headers)
    runner = TournamentRunner(transport, lease, tmp_path, threading.Event())
    with pytest.raises(WorkerAPIError):
        runner._publish_tournament()
    _write_private(tmp_path / "progress.json", {**snapshot, "elapsed_seconds": 6})
    _write_private(tmp_path / "result.json", {"status": "completed"})
    recovered = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    assert recovered.run()["status"] == "completed"
    assert sent[0] == sent[1]
    assert sent[2]["games"] == []
    assert sent[2]["elapsed_seconds"] == 6
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert detail["performance"]["elapsed_seconds"] == 6
    assert detail["progress"]["completed_games"] == 4


@pytest.mark.parametrize("existing", [0, 1])
def test_remote_report_reads_games_only_from_its_selected_snapshot(
    client, tmp_path, monkeypatch, existing
):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    progress = tmp_path / "progress.json"
    _write_private(
        progress,
        {
            "spool_offset": append_spool(tmp_path, games[:existing]),
            "execution": result["execution"] if existing else None,
            "elapsed_seconds": existing,
        },
    )
    runner = TournamentRunner(LocalTransport(client, headers), lease, tmp_path, threading.Event())

    def read_then_publish(path):
        snapshot = _read_json(path)
        if path == progress:
            _write_private(
                path,
                {
                    "spool_offset": append_spool(tmp_path, games[existing : existing + 1]),
                    "execution": result["execution"],
                    "elapsed_seconds": 2,
                },
            )
        return snapshot

    with monkeypatch.context() as patch:
        patch.setattr("hnefatafl.remote_worker._read_json", read_then_publish)
        assert runner._publish_tournament() == (False, existing)
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert detail["progress"]["completed_games"] == existing
    assert runner._publish_tournament() == (False, 1)
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert detail["progress"]["completed_games"] == existing + 1
    assert detail["performance"]["execution"] == result["execution"]


@pytest.mark.parametrize("legacy", [False, True])
def test_recovery_drains_only_the_committed_prefix_or_complete_legacy_records(
    client, tmp_path, legacy
):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    first = append_spool(tmp_path, games[:1])
    progress = {"execution": result["execution"], "elapsed_seconds": 1}
    if not legacy:
        progress["spool_offset"] = first
    _write_private(tmp_path / "progress.json", progress)

    # The executor stops after its spool writes and before replacing progress.
    append_spool(tmp_path, games[1:3])
    with (tmp_path / "games.jsonl").open("ab") as stream:
        stream.write(b'{"game_index":')
    transport = LocalTransport(client, headers)
    runner = TournamentRunner(transport, lease, tmp_path, threading.Event())
    assert runner._publish_tournament() == (False, 0 if legacy else 1)

    recovered = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    assert recovered.run()["status"] == "failed"
    detail = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert detail["status"] == "failed"
    assert [game["game_index"] for game in detail["result"]["games"]] == (
        [0, 1, 2] if legacy else [0]
    )


@pytest.mark.parametrize("finish_accepted", [False, True])
def test_legacy_finishing_phase_recovers_without_reopening_a_completed_lease(
    client, tmp_path, finish_accepted
):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    transport = LocalTransport(client, headers)
    runner = TournamentRunner(transport, lease, tmp_path, threading.Event())
    offset = append_spool(tmp_path, games)
    _write_private(tmp_path / "progress.json", {"execution": result["execution"]})
    if finish_accepted:
        assert (
            report(
                client, headers, lease.job, 0, games=games, execution=result["execution"]
            ).status_code
            == 200
        )
        assert finish(client, headers, lease.job, "completed").status_code == 200
    runner._save(
        phase="finishing",
        status="completed",
        sequence=int(finish_accepted),
        tournament_offset=offset if finish_accepted else 0,
    )
    recovered = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    assert recovered.run()["status"] == "completed"
    saved = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert [game["game_index"] for game in saved["result"]["games"]] == list(range(4))


@pytest.mark.parametrize("requested", ["completed", "cancelled", "failed"])
@pytest.mark.parametrize("accepted", [False, True])
def test_exhausted_finish_retries_preserve_requested_status_across_restart(
    client, tmp_path, monkeypatch, exhaust_normal_retry, requested, accepted
):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    if requested != "completed":
        games = games[:1]
    offset = stopped_spool(tmp_path, result, games, requested)
    sent = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            if route.endswith("/finish"):
                manifest = _read_json(tmp_path / "lease.json")
                assert manifest["phase"] == "finishing"
                assert manifest["status"] == payload["status"]
                sent.append(payload)
                if len(sent) == 1:
                    if accepted:
                        super().request(route, payload)
                    raise WorkerAPIError(
                        f"Lost finish acknowledgement {tmp_path} {payload['lease_token']}"
                    )
            return super().request(route, payload)

    monkeypatch.setattr(
        "hnefatafl.remote_worker.TOURNAMENT_PUBLICATION_RECOVERY_SECONDS", 0, raising=False
    )
    transport = Transport(client, headers)
    first = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    first._save(phase="reporting")
    failure = first.run()
    assert failure["status"] == "failed"
    saved = _read_json(tmp_path / "lease.json")
    assert saved["phase"] == "finishing"
    assert saved["status"] == requested
    assert saved["tournament_offset"] == offset
    assert "Lost finish acknowledgement" in saved["publication_error"]
    assert str(tmp_path) not in failure["error"]
    assert lease.job["lease_token"] not in failure["error"]
    before = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert before["status"] == (requested if accepted else "running")

    recovered = TournamentRunner(transport, lease, tmp_path, threading.Event(), recover=True)
    assert recovered.run()["status"] == requested
    assert sent[0] == sent[1]
    after = client.get(f"/api/tournaments/{lease.job['id']}").json()
    assert after["result"]["games"] == before["result"]["games"]
    assert after["status"] == requested
    assert _read_json(tmp_path / "lease.json")["phase"] == "finished"


def test_lost_finish_ack_retries_the_original_request_through_cancellation_race(client, tmp_path):
    enrolled, headers = capable(client)
    assert client.post("/api/tournaments", json=request(enrolled["id"])).status_code == 201
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    stopped_spool(tmp_path, result, spool_entries(result), "completed")
    sent = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            if route.endswith("/finish"):
                sent.append(payload)
                if len(sent) == 1:
                    assert (
                        client.post(f"/api/tournaments/{lease.job['id']}/cancel").status_code == 200
                    )
                    reply = super().request(route, payload)
                    assert reply["status"] == "cancelled"
                    raise WorkerAPIError("Lost finish acknowledgement")
            return super().request(route, payload)

    runner = TournamentRunner(
        Transport(client, headers), lease, tmp_path, threading.Event(), recover=True
    )
    runner._save(phase="reporting")
    assert runner.run()["status"] == "cancelled"
    assert len(sent) == 2 and sent[0] == sent[1]
    assert sent[0]["status"] == "completed"
    saved = _read_json(tmp_path / "lease.json")
    assert saved["phase"] == "finished" and saved["status"] == "cancelled"
    assert (
        client.get(f"/api/tournaments/{lease.job['id']}").json()["progress"]["completed_games"] == 4
    )


@pytest.mark.parametrize("reason", ["expired", "revoked"])
def test_finish_recovery_stops_when_its_lease_is_lost(client, tmp_path, reason):
    enrolled, headers = capable(client)
    created = client.post("/api/tournaments", json=request(enrolled["id"])).json()
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    assert (
        report(
            client,
            headers,
            lease.job,
            0,
            games=spool_entries(result),
            execution=result["execution"],
        ).status_code
        == 200
    )
    identifier = created["id"]
    before = client.get(f"/api/tournaments/{identifier}").json()["result"]["games"]
    runner = TournamentRunner(
        LocalTransport(client, headers), lease, tmp_path, threading.Event(), recover=True
    )
    runner._save(phase="finishing", status="completed", tournament_final_reported=True)
    if reason == "revoked":
        assert client.delete(f"/api/training/workers/{enrolled['id']}").status_code == 200
    else:
        store = client.app.state.store
        record = store.get_tournament(identifier)
        store.update_tournament(identifier, {"remote": {**record["remote"], "expires": 0}})

    outcome = runner.run()
    assert outcome["status"] == "failed" and not outcome["publication_pending"]
    saved = _read_json(tmp_path / "lease.json")
    assert saved["phase"] == "abandoned" and saved["status"] == "completed"
    detail = client.get(f"/api/tournaments/{identifier}").json()
    assert detail["status"] == "failed"
    assert detail["result"]["games"] == before


@pytest.mark.parametrize("action", ["restore", "cancel", "shutdown"])
def test_worker_recovers_a_final_report_outage_without_restarting_executor(
    client, tmp_path, monkeypatch, exhaust_normal_retry, action
):
    enrolled, headers = capable(client)
    response = client.post("/api/tournaments", json=request(enrolled["id"], games=12))
    assert response.status_code == 201, response.text
    identifier = response.json()["id"]
    stop = threading.Event()
    available = threading.Event()
    recovering = threading.Event()
    renewed = threading.Event()
    launches = []
    reports = []
    claims = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            if route.endswith("/claim"):
                claims.append(payload)
            if route.endswith("/report") and payload["games"]:
                reports.append(payload)
                if len(reports) > 1:
                    recovering.set()
                if not available.is_set():
                    raise WorkerAPIError("Publication temporarily unavailable", 503)
            reply = super().request(route, payload)
            if route.endswith("/claim"):
                reply["heartbeat_interval"] = 0.05
            if route.endswith("/renew") and recovering.is_set() and not reply["terminal"]:
                renewed.set()
            return reply

    transport = Transport(client, headers)
    monkeypatch.setattr("hnefatafl.remote_worker.WorkerAPI", lambda *_: transport)

    def launch(runner, _checkpoints):
        launches.append(runner.job_id)
        result = tournament(runner.job["config"])
        stopped_spool(runner.directory, result, spool_entries(result)[::-1], "completed")
        runner.process = SimpleNamespace(poll=lambda: 0, wait=lambda **_: 0)
        return True

    monkeypatch.setattr(TournamentRunner, "_start_tournament", launch)

    def supervisor(stopping):
        return run_worker(
            "http://testserver",
            transport.token,
            tmp_path,
            concurrency=2,
            once=True,
            should_stop=stopping,
            emit=lambda event: None,
        )["jobs"][0]

    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(supervisor, stop)
        try:
            assert recovering.wait(5)
            assert renewed.wait(5)
            assert not future.done()
            assert len(claims) == 1
            assert client.get(f"/api/tournaments/{identifier}").json()["status"] == "running"
            if action == "cancel":
                assert client.post(f"/api/tournaments/{identifier}/cancel").status_code == 200
            if action == "shutdown":
                stop.set()
            else:
                available.set()
            outcome = future.result(timeout=10)
        finally:
            available.set()
            stop.set()

    manifest_path = tmp_path / "jobs" / identifier / "lease.json"
    expected = "cancelled" if action == "cancel" else "completed"
    if action == "shutdown":
        assert outcome["status"] == "failed" and outcome["publication_pending"]
        saved = _read_json(manifest_path)
        assert saved["phase"] == "reporting"
        assert saved["pending_tournament_report"]["payload"] == reports[0]
        assert saved["tournament_offset"] == 0
        assert supervisor(threading.Event())["status"] == "completed"
    else:
        assert outcome["status"] == expected
        assert len(claims) == 2  # The worker may claim again after the finish is acknowledged.
    assert launches == [identifier]
    assert all(payload == reports[0] for payload in reports if payload["sequence"] == 1)
    detail = client.get(f"/api/tournaments/{identifier}").json()
    assert detail["status"] == expected
    assert detail["performance"]["elapsed_seconds"] == 9
    assert [game["game_index"] for game in detail["result"]["games"]] == list(range(12))
    assert _read_json(manifest_path)["pending_tournament_report"] is None


@pytest.mark.parametrize("failure", ["deadline", "revoked", "invalid"])
def test_final_report_recovery_stops_and_keeps_acknowledged_games(
    client, tmp_path, monkeypatch, exhaust_normal_retry, failure
):
    enrolled, headers = capable(client)
    created = client.post("/api/tournaments", json=request(enrolled["id"])).json()
    identifier = created["id"]
    lease = Lease(claim(client, headers), 0.05, 120)
    result = tournament(lease.job["config"])
    games = spool_entries(result)
    offset = stopped_spool(tmp_path, result, games[:1], "completed")
    stop = threading.Event()
    recovering = threading.Event()
    attempts = []
    sent_finishes = []

    class Transport(LocalTransport):
        def request(self, route, payload):
            if route.endswith("/report") and payload["sequence"] > 0:
                attempts.append(payload)
                if len(attempts) > 1:
                    recovering.set()
                if failure != "invalid":
                    raise WorkerAPIError("Publication temporarily unavailable", 503)
            if route.endswith("/finish"):
                manifest = _read_json(tmp_path / "lease.json")
                assert manifest["phase"] == "finishing"
                assert manifest["status"] == "failed"
                sent_finishes.append(payload)
            return super().request(route, payload)

    transport = Transport(client, headers)
    first = TournamentRunner(transport, lease, tmp_path, stop)
    assert first._publish_tournament() == (False, 1)
    before = client.get(f"/api/tournaments/{identifier}").json()["result"]["games"]
    if failure == "invalid":
        games[1]["diagnostics"]["attackers"]["decisions"] = 99999
    stopped_spool(tmp_path, result, games[1:], "completed")
    if failure == "deadline":
        monkeypatch.setattr("hnefatafl.remote_worker.TOURNAMENT_PUBLICATION_RECOVERY_SECONDS", 0.05)

    runner = TournamentRunner(transport, lease, tmp_path, stop, recover=True)
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(runner.run)
        try:
            if failure == "revoked":
                assert recovering.wait(5)
                assert client.delete(f"/api/training/workers/{enrolled['id']}").status_code == 200
            outcome = future.result(timeout=5)
        finally:
            stop.set()

    assert outcome["status"] == "failed"
    saved = _read_json(tmp_path / "lease.json")
    assert saved["tournament_offset"] == offset
    assert all(payload == attempts[0] for payload in attempts)
    if failure == "deadline":
        assert outcome["publication_pending"]
        assert saved["phase"] == "reporting" and runner.report_stop.is_set()
        assert not sent_finishes
        assert 1 <= len(attempts) <= 2
        waiting = queue(client, worker_id=enrolled["id"])
        assert claim(client, headers, "while-tournament-leased") is None
        # Renewal has stopped. Once the remaining lease expires, the worker can claim again.
        store = client.app.state.store
        record = store.get_tournament(identifier)
        store.update_tournament(identifier, {"remote": {**record["remote"], "expires": 0}})
        assert claim(client, headers, "after-tournament-expiry")["id"] == waiting["id"]
    elif failure == "revoked":
        assert saved["phase"] == "abandoned" and not outcome["publication_pending"]
        assert not sent_finishes
    else:
        assert saved["phase"] == "finished"
        assert len(attempts) == len(sent_finishes) == 1
    detail = client.get(f"/api/tournaments/{identifier}").json()
    assert detail["status"] == "failed"
    assert detail["result"]["games"] == before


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
        _write_private(
            tmp_path / "progress.json",
            {
                "spool_offset": append_spool(tmp_path, spool_entries(result)[2:3]),
                "execution": result["execution"],
            },
        )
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
