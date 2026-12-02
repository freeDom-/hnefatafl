"""Game independence, resource limits and shared inference in AI Testing."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import threading
import time

import pytest

from hnefatafl import ai
from hnefatafl.engine import Move, apply_move, legal_moves, new_game
from hnefatafl.tournament_execution import (
    InferenceQueue,
    TournamentExecution,
    _run_concurrent,
    effective_execution,
)
from hnefatafl.tournament_schedule import TournamentResults, TournamentSchedule


def replay(game):
    state = new_game(game["ruleset"])
    for move in game["moves"]:
        state = apply_move(state, Move(**move))
    assert state.to_dict() == game["state"]


def signature(game):
    return tuple(
        game[key]
        for key in (
            "game_index",
            "seed",
            "ruleset",
            "winner",
            "moves",
            "attacker_player",
            "defender_player",
        )
    )


@pytest.mark.parametrize("pairing", ["round_robin", "fixed_roles"])
def test_seeded_classical_series_matches_sequential_with_spawned_workers(monkeypatch, pairing):
    monkeypatch.setattr("hnefatafl.tournament_execution._available_threads", lambda: 2)
    config = {
        "mode": pairing,
        "rulesets": ["brandubh", "tablut", "copenhagen"]
        if pairing == "round_robin"
        else ["tablut"],
        "players": [
            {"algorithm": "alpha_beta", "depth": 1},
            {"algorithm": "mcts", "iterations": 4, "rollout_depth": 1, "time_limit": 5},
        ],
        "games": 4,
        "max_plies": 4,
        "seed": 42,
        "randomize_start_positions": True,
    }
    original = ai.tournament(config)
    parallel = ai.tournament({**config, "execution": {"mode": "batched", "concurrent_games": 4}})
    assert parallel["execution"]["search_workers"] == 2
    assert list(map(signature, parallel["games"])) == list(map(signature, original["games"]))
    assert parallel["scores"] == original["scores"]
    assert parallel["by_ruleset"] == original["by_ruleset"]
    for game in parallel["games"]:
        replay(game)


def test_replacement_starts_before_a_slow_game_finishes(monkeypatch):
    replaced = threading.Event()
    schedule = TournamentSchedule({"rulesets": ["brandubh"], "players": [{}, {}], "games": 4})
    results = TournamentResults(schedule)
    publications = []

    def play(game, *args):
        if game.index == 0:
            assert replaced.wait(3)
        if game.index == 2:
            replaced.set()
        return {"winner": None, "plies": 1, "total_decision_time": 0.1}

    monkeypatch.setattr("hnefatafl.tournament_execution._play", play)
    _run_concurrent(
        iter(schedule.openings(None)),
        schedule,
        schedule.players,
        {"concurrent_games": 2, "search_workers": 0},
        lambda: False,
        lambda active: publications.append((active, tuple(results.games))),
        results,
        None,
        stop=threading.Event(),
    )
    assert publications[0] == (2, ())
    assert any(1 in saved and 0 not in saved for _, saved in publications)
    assert list(results.games)[0] == 1
    assert [game["game_index"] for game in results.snapshot()["games"]] == list(range(4))
    with pytest.raises(ValueError, match="already has a result"):
        results.add(schedule.game(0), results.games[0])


@pytest.mark.parametrize("processes", [0, 2])
def test_concurrent_shutdown_keeps_completed_future(monkeypatch, processes):
    schedule = TournamentSchedule(
        {"rulesets": ["brandubh"], "players": [{}, {}], "games": 6, "max_plies": 1}
    )
    results = TournamentResults(schedule)
    stop = threading.Event()
    expected = []

    def stop_after_future(waiting, **kwargs):
        completed = next(iter(waiting))
        completed.result(timeout=10)
        expected.append(waiting[completed].index)
        stop.set()
        # Cancellation wins the wait race. The acknowledged future remains in
        # the executor and must still reach the result publisher.
        return set(), set(waiting)

    monkeypatch.setattr("hnefatafl.tournament_execution.wait", stop_after_future)
    _run_concurrent(
        iter(schedule.openings(None)),
        schedule,
        schedule.players,
        {"concurrent_games": 2, "search_workers": processes},
        stop.is_set,
        lambda active: None,
        results,
        None,
        stop=threading.Event(),
    )
    assert expected[0] in results.games
    assert 0 < len(results.games) <= 2


def test_concurrent_failure_drains_another_successful_game(monkeypatch):
    schedule = TournamentSchedule(
        {"rulesets": ["brandubh"], "players": [{}, {}], "games": 6, "max_plies": 1}
    )
    results = TournamentResults(schedule)
    failed = threading.Event()
    good = {"winner": None, "plies": 1, "total_decision_time": 0.1}

    def play(game, *args):
        if game.index == 0:
            failed.set()
            raise ValueError("Injected game failure")
        assert failed.wait(2)
        return good

    def singleton(waiting, **kwargs):
        first = next(iter(waiting))
        assert first.exception(timeout=5)
        for future in set(waiting) - {first}:
            assert future.result(timeout=5) == good
        return {first}, set(waiting) - {first}

    monkeypatch.setattr("hnefatafl.tournament_execution._play", play)
    monkeypatch.setattr("hnefatafl.tournament_execution.wait", singleton)
    with pytest.raises(ValueError, match="Injected game failure"):
        _run_concurrent(
            iter(schedule.openings(None)),
            schedule,
            schedule.players,
            {"concurrent_games": 2, "search_workers": 0},
            lambda: False,
            lambda active: None,
            results,
            None,
            stop=threading.Event(),
        )
    assert list(results.games) == [1]
    assert results.failures == 1


def test_fatal_neural_game_stops_running_classical_search_without_cpu_processes(
    tmp_path, monkeypatch
):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    model = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
    classical_started = threading.Event()
    classical_stopped = threading.Event()
    reported = []

    def choose(_state, config, *, diagnostics, should_stop):
        if config["algorithm"] == "neural":
            assert classical_started.wait(3)
            raise MemoryError("Failed neural move")
        classical_started.set()
        deadline = time.monotonic() + 1
        while not should_stop() and time.monotonic() < deadline:
            time.sleep(0.01)
        if should_stop():
            classical_stopped.set()
            raise InterruptedError
        raise TimeoutError("Classical search never received the stop signal")

    monkeypatch.setattr("hnefatafl.ai.choose_move", choose)
    with pytest.raises(MemoryError, match="Failed neural move"):
        ai.tournament(
            {
                "rulesets": ["brandubh"],
                "players": [
                    {"algorithm": "neural", "model_path": str(model), "iterations": 2},
                    {"algorithm": "alpha_beta", "depth": 2},
                ],
                "games": 6,
                "max_plies": 8,
                "execution": {"mode": "batched", "concurrent_games": 2, "search_workers": 0},
            },
            reported.append,
            report_interval=30,
        )
    assert classical_stopped.is_set()
    assert reported[-1]["games"] == []
    assert reported[-1]["truncated"] == 0
    assert reported[-1]["performance"]["failed_games"] == 1
    assert reported[-1]["performance"]["pending_games"] == 5


def test_final_report_failure_surfaces_when_caller_is_handling_another_error():
    def report(result):
        if result["games"]:
            raise OSError("Final publication failed")

    try:
        raise ValueError("An unrelated error in the caller")
    except ValueError:
        with pytest.raises(OSError, match="Final publication failed"):
            ai.tournament(
                {
                    "rulesets": ["brandubh"],
                    "players": [{}, {}],
                    "games": 2,
                    "max_plies": 1,
                    "execution": {"mode": "sequential"},
                },
                report,
                report_interval=30,
            )


def _play_until_sibling_fails(game, opening, attackers, defenders, max_plies):
    from hnefatafl.tournament_execution import _cpu_stop

    finished = Path(attackers["finished"])
    if game.index == 0:
        deadline = time.monotonic() + 10
        while not finished.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert finished.exists()
        raise ValueError("Spawned game failed")
    outcome = ai.play_game(game.ruleset, seed=game.seed, max_plies=max_plies)
    finished.touch()
    assert _cpu_stop.wait(10)
    return outcome


def test_cpu_result_is_retained_when_sent_during_failure_cleanup(tmp_path, monkeypatch):
    schedule = TournamentSchedule(
        {
            "rulesets": ["brandubh"],
            "players": [{"finished": str(tmp_path / "completed")}] * 2,
            "games": 6,
            "max_plies": 1,
        }
    )
    results = TournamentResults(schedule)
    monkeypatch.setattr("hnefatafl.tournament_execution._cpu_game", _play_until_sibling_fails)
    with pytest.raises(ValueError, match="Spawned game failed"):
        _run_concurrent(
            iter(schedule.openings(None)),
            schedule,
            schedule.players,
            {"concurrent_games": 2, "search_workers": 2},
            None,
            lambda active: None,
            results,
            None,
            stop=threading.Event(),
        )
    assert list(results.games) == [1]
    assert results.failures == 1
    replay(results.games[1])


def test_bounded_queue_dispatches_partial_batches_and_routes_by_identity():
    state = new_game("brandubh")
    following = apply_move(state, legal_moves(state)[0])
    calls = []

    def evaluate(identity, states):
        calls.append((identity, [item.ply for item in states]))
        return [({}, identity * 10 + item.ply) for item in states]

    queue = InferenceQueue(
        evaluate, capacity=4, batch_size=2, should_stop=lambda: False, gather_seconds=0.01
    )
    try:
        assert queue.request(2, following) == ({}, 21)
        jobs = [(0, following), (1, state), (0, state), (1, following)]
        with ThreadPoolExecutor(4) as pool:
            futures = [pool.submit(queue.request, identity, item) for identity, item in jobs]
            assert [future.result(timeout=2)[1] for future in futures] == [1, 10, 0, 11]
        assert calls[0] == (2, [1])
        assert all(0 < len(plies) <= 2 for _, plies in calls)
    finally:
        queue.close()
    assert not queue.thread.is_alive()


@pytest.mark.parametrize("cancel", [True, False])
def test_inference_failure_or_cancel_releases_queued_games(cancel):
    state = new_game("brandubh")
    entered = threading.Event()
    release = threading.Event()

    def evaluate(identity, states):
        entered.set()
        assert release.wait(3)
        if cancel:
            return [({}, 0)] * len(states)
        raise RuntimeError("device forward failed")

    queue = InferenceQueue(
        evaluate, capacity=1, batch_size=1, should_stop=lambda: False, gather_seconds=0
    )
    error = InterruptedError if cancel else RuntimeError
    with ThreadPoolExecutor(3) as pool:
        first = pool.submit(queue.request, 0, state)
        assert entered.wait(2)
        backlog = [pool.submit(queue.request, 0, state) for _ in range(2)]
        with queue.condition:
            assert queue.condition.wait_for(lambda: len(queue.requests) == 1, timeout=2)
        try:
            if cancel:
                queue.stop()
                # The native inference call still owns the model until it
                # returns. Games must be released without waiting for it.
                for future in [first, *backlog]:
                    with pytest.raises(InterruptedError):
                        future.result(timeout=0.5)
        finally:
            release.set()
        for future in [first, *backlog]:
            with pytest.raises(error):
                future.result(timeout=2)
    queue.close()


def test_inference_wait_counts_towards_mcts_deadline():
    state = new_game("brandubh")
    details = {}

    def evaluate(position):
        time.sleep(0.02)
        return ai.policy_value(position)

    ai.choose_move(
        state,
        {
            "algorithm": "neural",
            "model_path": "provided-by-broker",
            "_policy_value": evaluate,
            "iterations": 8,
            "time_limit": 0.01,
        },
        diagnostics=details,
    )
    assert details["simulations"] == 1  # Legacy MCTS always permits its first simulation.
    assert details["deadline_cutoffs"] == 1


@pytest.mark.parametrize("different", [False, True])
def test_policy_value_and_neural_mcts_use_one_session_per_revision(tmp_path, different):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    first = save_checkpoint(tmp_path / "first.pt", PolicyValueNet("brandubh", 4, 0), {})
    second = (
        save_checkpoint(tmp_path / "second.pt", PolicyValueNet("brandubh", 4, 1), {})
        if different
        else first
    )
    config = {
        "players": [
            {"algorithm": "neural", "model_path": str(first), "iterations": 2, "time_limit": 8},
            {"algorithm": "neural", "model_path": str(second), "iterations": 5, "time_limit": 8},
        ],
        "rulesets": ["brandubh"],
        "games": 4,
        "max_plies": 4,
        "seed": 1,
        "randomize_start_positions": True,
        "execution": {
            "mode": "batched",
            "concurrent_games": 4,
            "inference_batch_size": 3,
            "cpu_threads": 1,
            "search_workers": 0,
        },
    }
    outcome = ai.tournament(config)
    assert len(outcome["execution"]["models"]) == (2 if different else 1)
    assert 1 < outcome["performance"]["inference_batch_size_max"] <= 3
    assert [s["diagnostics"]["configured_simulations"] for s in outcome["standings"]] == [2, 5]
    assert all(s["diagnostics"]["budget_reached_fraction"] == 1 for s in outcome["standings"])
    for game in outcome["games"]:
        replay(game)
    reference = ai.tournament(
        {**config, "execution": {**config["execution"], "mode": "sequential"}}
    )
    assert list(map(signature, outcome["games"])) == list(map(signature, reference["games"]))


def test_alpha_beta_and_policy_wrappers_share_inference_without_changing_agents(tmp_path):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    model = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
    alpha = {
        "algorithm": "neural",
        "search_wrapper": "alpha_beta",
        "model_path": str(model),
        "depth": 1,
        "time_limit": 5,
    }
    policy = {"algorithm": "neural", "search_wrapper": "none", "model_path": str(model)}
    result = ai.tournament(
        {
            "players": [alpha, policy],
            "rulesets": ["brandubh"],
            "games": 4,
            "max_plies": 4,
            "execution": {"mode": "batched", "concurrent_games": 4, "cpu_threads": 1},
        }
    )
    assert len(result["execution"]["models"]) == 1
    assert result["standings"][0]["diagnostics"]["mean_completed_depth"] == 1
    assert result["standings"][1]["diagnostics"]["mean_completed_depth"] is None
    for game in result["games"]:
        replay(game)


def test_auto_keeps_cpu_neural_sequential_and_partitions_mixed_cpu_capacity():
    auto = TournamentExecution()
    assert effective_execution(auto, 40, [True, True], "cpu", 8)["mode"] == "sequential"
    assert effective_execution(auto, 40, [True, True], "mps", 8)["mode"] == "sequential"
    assert effective_execution(auto, 40, [True, True], "cuda:0", 8)["mode"] == "batched"
    mixed = effective_execution(auto, 40, [True, False], "cuda:0", 2)
    assert mixed["inference_threads"] == mixed["search_workers"] == 1
    assert mixed["inference_batch_size"] == 8
    one = TournamentExecution(mode="batched", concurrent_games=1, inference_batch_size=16)
    effective = effective_execution(one, 40, [True, True], "cpu", 2)
    assert effective["concurrent_games"] == effective["inference_batch_size"] == 1


@pytest.mark.parametrize("same", [False, True])
def test_neural_actors_preserve_work_and_use_more_game_slots_than_workers(
    tmp_path, monkeypatch, same
):
    import torch
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    monkeypatch.setattr("hnefatafl.tournament_execution._available_threads", lambda: 2)
    torch.manual_seed(3)
    first = save_checkpoint(tmp_path / "first.pt", PolicyValueNet("brandubh", 4, 0), {})
    second = (
        first
        if same
        else save_checkpoint(tmp_path / "second.pt", PolicyValueNet("brandubh", 4, 1), {})
    )
    players = [
        {"algorithm": "neural", "model_path": str(path), "iterations": visits, "time_limit": 10}
        for path, visits in ((first, 4), (second, 8))
    ]
    config = {
        "players": players,
        "games": 12,
        "rulesets": ["brandubh"],
        "max_plies": 6,
        "randomize_start_positions": True,
        "seed": 8,
    }
    execution = {
        "mode": "batched",
        "concurrent_games": 8,
        "inference_batch_size": 3,
        "cpu_threads": 2,
        "search_workers": 2,
        "inference_cache_mode": "exact",
    }
    batched = ai.tournament({**config, "execution": execution})
    reference = ai.tournament({**config, "execution": {**execution, "search_workers": 0}})
    assert batched["execution"]["strategy"] == "cpu_actors"
    assert batched["execution"]["inference_threads"] == 1
    assert batched["performance"]["search_processes"] == 2
    assert batched["performance"]["search_worker_peak_active"] == [4, 4]
    assert len(batched["performance"]["inference_by_model"]) == (1 if same else 2)
    assert all(
        1 < model["inference_batch_size_max"] <= 3
        for model in batched["performance"]["inference_by_model"]
    )
    assert batched["performance"]["inference_cache_entries"] <= 4096
    assert [signature(game) for game in batched["games"]] == [
        signature(game) for game in reference["games"]
    ]
    assert [
        standing["diagnostics"]["configured_simulations"] for standing in batched["standings"]
    ] == [4, 8]
    assert all(
        standing["diagnostics"]["budget_reached_fraction"] == 1 for standing in batched["standings"]
    )
    for game in batched["games"]:
        replay(game)


@pytest.mark.parametrize("workers", [0, 2])
def test_cancelling_neural_tournament_retains_completed_games(tmp_path, monkeypatch, workers):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    monkeypatch.setattr("hnefatafl.tournament_execution._available_threads", lambda: 2)
    model = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
    stop = threading.Event()
    received = set()

    def report(result):
        received.update(game["game_index"] for game in result["games"])
        if received:
            stop.set()

    result = ai.tournament(
        {
            "rulesets": ["brandubh"],
            "games": 20,
            "max_plies": 3,
            "players": [{"algorithm": "neural", "model_path": str(model), "iterations": 2}] * 2,
            "execution": {"mode": "batched", "concurrent_games": 6, "search_workers": workers},
        },
        report,
        stop.is_set,
    )
    assert 0 < len(received) <= len(result["games"]) < 20
    assert received <= {game["game_index"] for game in result["games"]}
    assert result["performance"]["active_games"] == 0


def test_cooperative_inference_failure_keeps_finished_games(monkeypatch, tmp_path):
    from hnefatafl.models import PolicyValueNet, save_checkpoint

    model = save_checkpoint(tmp_path / "model.pt", PolicyValueNet("brandubh", 4, 0), {})
    reports = []
    calls = 0

    def evaluate(_self, _identity, states):
        nonlocal calls
        calls += 1
        if calls > 1:
            raise MemoryError("Failed cooperative forward")
        return [({legal_moves(state)[0]: 1.0}, 0.0) for state in states]

    monkeypatch.setattr("hnefatafl.tournament_execution._Inference.evaluate", evaluate)
    with pytest.raises(MemoryError, match="Failed cooperative forward"):
        ai.tournament(
            {
                "rulesets": ["brandubh"],
                "players": [
                    {"algorithm": "neural", "model_path": str(model), "search_wrapper": "none"}
                ]
                * 2,
                "games": 4,
                "max_plies": 1,
                "execution": {
                    "mode": "batched",
                    "concurrent_games": 2,
                    "inference_batch_size": 1,
                    "search_workers": 0,
                },
            },
            reports.append,
            report_interval=30,
        )
    assert calls == 2
    result = reports[-1]
    assert result["performance"]["active_games"] == 0
    assert result["performance"]["pending_games"] == 3
    assert [game["game_index"] for game in result["games"]] == [0]
    replay(result["games"][0])


@pytest.mark.parametrize("failure", [MemoryError, BrokenPipeError])
def test_actor_pool_routes_two_models_to_shared_inference_owner_and_cleans_up(failure):
    import os
    from hnefatafl.models import PolicyValueNet
    from hnefatafl.parallel_search import SearchPool, TournamentPhase

    schedule = TournamentSchedule(
        {
            "rulesets": ["brandubh"],
            "games": 12,
            "max_plies": 2,
            "players": [{"algorithm": "neural", "search_wrapper": "none"}] * 2,
        }
    )
    results = TournamentResults(schedule)
    owner = os.getpid()
    evaluated = {0: [], 1: []}

    def evaluate(identity, states):
        assert os.getpid() == owner
        evaluated[identity].append(len(states))
        if len(results.games) >= 1:
            raise failure("Simulated shared inference failure")
        return [
            (
                {
                    (legal_moves(state) if identity == 0 else list(reversed(legal_moves(state))))[
                        0
                    ]: 1.0
                },
                0.0,
            )
            for state in states
        ]

    phase = TournamentPhase(
        models=[PolicyValueNet("brandubh", 4, 0), PolicyValueNet("brandubh", 4, 1)],
        entries=iter(schedule.openings(None)),
        context={"players": schedule.players, "identities": {0: 0, 1: 1}, "max_plies": 2},
        count=schedule.total,
        concurrency=8,
        batch_size=8,
        complete=lambda index, game: results.add(schedule.game(index), game),
        progress=lambda active: None,
        ready=lambda: None,
        evaluate=evaluate,
    )
    with SearchPool(2, inference="parent") as pool:
        with pytest.raises(failure, match="shared inference"):
            list(pool.games("tournament", None, {}, seed=0, tournament=phase))
    assert pool.closed and all(not process.is_alive() for process in pool.processes)
    assert all(max(sizes) >= 4 for sizes in evaluated.values())
    assert results.games
    for game in results.games.values():
        replay(game)


def _actor_crashes_with_completed_sibling(connection, cancel):
    import os

    from hnefatafl.inference import InferenceMetrics

    assert connection.recv()[0] == "bind"
    connection.send(("bound",))
    command, spec = connection.recv()
    assert command == "run"
    game, _ = spec["indices"][0]
    completed = Path(spec["context"]["completed"])
    if game.index == 0:
        deadline = time.monotonic() + 10
        while not completed.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert completed.exists()
        os._exit(17)
    outcome = ai.play_game(game.ruleset, seed=game.seed, max_plies=1)
    completed.touch()
    assert cancel.wait(10)
    connection.send(("done", game.index, outcome, [InferenceMetrics()], 0))
    connection.send(("finished", [InferenceMetrics()], 1))


def test_search_actor_exit_keeps_late_completions_from_its_sibling(tmp_path, monkeypatch):
    from hnefatafl.models import PolicyValueNet
    from hnefatafl.parallel_search import SearchPool, TournamentPhase

    monkeypatch.setattr("hnefatafl.parallel_search._actor", _actor_crashes_with_completed_sibling)
    schedule = TournamentSchedule(
        {"rulesets": ["brandubh"], "players": [{}, {}], "games": 6, "max_plies": 1}
    )
    results = TournamentResults(schedule)
    phase = TournamentPhase(
        models=[PolicyValueNet("brandubh", 4, 0)],
        entries=iter(schedule.openings(None)),
        context={"completed": str(tmp_path / "completed")},
        count=schedule.total,
        concurrency=4,
        batch_size=4,
        complete=lambda index, game: results.add(schedule.game(index), game),
        progress=lambda active: None,
        ready=lambda: None,
    )
    with SearchPool(2, inference="parent") as pool:
        with pytest.raises(
            RuntimeError, match="Search actor (connection closed|exited unexpectedly)"
        ):
            list(pool.games("tournament", None, {}, seed=0, tournament=phase))
    assert all(not process.is_alive() for process in pool.processes)
    assert list(results.games) == [1]
    replay(results.games[1])


@pytest.mark.parametrize("when", ["grant", "inference"])
def test_shared_inference_phase_handles_cancel_during_ipc_or_a_forward(monkeypatch, when):
    from hnefatafl.models import PolicyValueNet
    from hnefatafl.parallel_search import SearchPool, TournamentPhase

    stop = threading.Event()
    schedule = TournamentSchedule(
        {
            "rulesets": ["brandubh"],
            "players": [{"algorithm": "neural", "search_wrapper": "none"}] * 2,
            "games": 4,
        }
    )
    evaluated = []

    def evaluate(_identity, states):
        stop.set()
        evaluated.extend(states)
        return [({legal_moves(state)[0]: 1.0}, 0.0) for state in states]

    phase = TournamentPhase(
        models=[PolicyValueNet("brandubh", 4, 0)],
        entries=iter(schedule.openings(None)),
        context={"players": schedule.players, "identities": {0: 0, 1: 0}, "max_plies": 1},
        count=schedule.total,
        concurrency=2,
        batch_size=2,
        complete=lambda index, game: pytest.fail("A cancelled game produced a result"),
        progress=lambda active: None,
        ready=lambda: None,
        evaluate=evaluate,
    )
    with SearchPool(1, inference="parent") as pool:
        if when == "grant":
            pool._ensure(1)
            send = pool.connections[0].send

            def cancel_on_grant(message):
                if message[0] == "run":
                    stop.set()
                    raise BrokenPipeError("The cancelling actor disconnected")
                send(message)

            monkeypatch.setattr(pool.connections[0], "send", cancel_on_grant)
        with pytest.raises(InterruptedError, match="cancelled"):
            list(
                pool.games(
                    "tournament", None, {}, seed=0, should_stop=stop.is_set, tournament=phase
                )
            )
    assert len(evaluated) == (2 if when == "inference" else 0)
    assert all(not process.is_alive() for process in pool.processes)


def test_classical_thread_fallback_never_runs_two_searches_at_once(monkeypatch):
    schedule = TournamentSchedule(
        {"rulesets": ["brandubh"], "players": [{}, {}], "games": 6, "max_plies": 2}
    )
    results = TournamentResults(schedule)
    active = threading.Lock()

    def choose(state, *args, **kwargs):
        assert active.acquire(blocking=False)
        try:
            time.sleep(0.002)
            return legal_moves(state)[0]
        finally:
            active.release()

    monkeypatch.setattr(ai, "choose_move", choose)
    _run_concurrent(
        iter(schedule.openings(None)),
        schedule,
        schedule.players,
        {"concurrent_games": 4, "search_workers": 0},
        lambda: False,
        lambda active: None,
        results,
        None,
        stop=threading.Event(),
    )
    assert len(results.games) == 6


def test_actor_mcts_deadline_includes_shared_inference_wait():
    from hnefatafl.models import PolicyValueNet
    from hnefatafl.parallel_search import SearchPool, TournamentPhase

    players = [{"algorithm": "neural", "iterations": 8, "time_limit": 0.01}] * 2
    schedule = TournamentSchedule(
        {"rulesets": ["brandubh"], "players": players, "games": 4, "max_plies": 1}
    )
    results = TournamentResults(schedule)

    def evaluate(identity, states):
        time.sleep(0.025)
        return [ai.policy_value(state) for state in states]

    with SearchPool(2, inference="parent") as pool:
        phase = TournamentPhase(
            models=[PolicyValueNet("brandubh", 4, 0), PolicyValueNet("brandubh", 4, 1)],
            entries=iter(schedule.openings(None)),
            context={"players": players, "identities": {0: 0, 1: 1}, "max_plies": 1},
            count=4,
            concurrency=4,
            batch_size=4,
            complete=lambda index, game: results.add(schedule.game(index), game),
            progress=lambda active: None,
            ready=lambda: None,
            evaluate=evaluate,
        )
        list(pool.games("tournament", None, {}, seed=0, tournament=phase))
    for game in results.games.values():
        details = game["diagnostics"]["attackers"]
        assert details["configured_simulations"] == 8
        assert details["mean_simulations"] == 1
        assert details["deadline_cutoffs"] == 1
        replay(game)
