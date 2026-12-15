"""Production browser bridge: explicit algorithm and bounded settings contract."""

import json

import pytest

from hnefatafl import browser_bridge
from hnefatafl.engine import new_game


def _dispatch(payload):
    return json.loads(browser_bridge.dispatch(json.dumps(payload)))


def test_explicit_algorithm_is_required_and_unknown_or_neural_is_rejected():
    with pytest.raises(ValueError, match="explicit analysis algorithm"):
        browser_bridge.analysis_config({})
    with pytest.raises(ValueError, match="classical"):
        browser_bridge.analysis_config({"algorithm": "unknown"})
    with pytest.raises(ValueError, match="classical"):
        browser_bridge.analysis_config({"algorithm": "neural"})
    assert browser_bridge.analysis_config({"algorithm": "alpha_beta"})["algorithm"] == "alpha_beta"


def test_classical_budgets_are_bounded_consistently():
    for config in (
        {"algorithm": "alpha_beta", "depth": 6},
        {"algorithm": "alpha_beta", "time_limit": 5.5},
        {"algorithm": "alpha_beta", "time_limit": 0},
    ):
        with pytest.raises(ValueError):
            browser_bridge.analysis_config(config)
    accepted = browser_bridge.analysis_config(
        {"algorithm": "alpha_beta", "depth": 5, "time_limit": 5.0}
    )
    assert accepted["depth"] == 5 and accepted["time_limit"] == 5.0


def test_nested_search_configuration_is_strictly_validated():
    for search in ({"unknown": True}, {"transposition": "yes"}, {"table_capacity": 0}):
        with pytest.raises(ValueError):
            browser_bridge.analysis_config({"algorithm": "alpha_beta", "search": search})
    accepted = browser_bridge.analysis_config(
        {"algorithm": "alpha_beta", "search": {"table_capacity": 1024}}
    )
    assert accepted["search"]["table_capacity"] == 1024


def test_nonzero_temperature_and_unknown_fields_are_rejected():
    assert (
        browser_bridge.analysis_config({"algorithm": "alpha_beta", "temperature": 0})["temperature"]
        == 0
    )
    with pytest.raises(ValueError, match="temperature 0"):
        browser_bridge.analysis_config({"algorithm": "alpha_beta", "temperature": 0.5})
    with pytest.raises(ValueError, match="Unsupported local analysis settings"):
        browser_bridge.analysis_config({"algorithm": "alpha_beta", "unknown": 1})


def test_dispatch_analysis_and_illegal_move_contracts():
    state = new_game("brandubh").to_dict()
    result = _dispatch(
        {
            "action": "analysis",
            "state": state,
            "config": {"algorithm": "alpha_beta", "depth": 1, "time_limit": 0.05},
        }
    )
    assert result["ok"] is True
    assert result["event"]["settings"]["algorithm"] == "alpha_beta"
    assert result["event"]["analysis"]["completed_depth"] >= 0
    illegal = _dispatch(
        {
            "action": "move",
            "state": state,
            "move": {"source": 0, "target": 0},
        }
    )
    assert illegal["ok"] is False
    missing = _dispatch({"action": "analysis", "state": state, "config": {}})
    assert missing["ok"] is False


@pytest.mark.parametrize("ruleset", ["brandubh", "tablut", "copenhagen"])
@pytest.mark.parametrize("algorithm", ["baseline", "shield_maiden", "mcts"])
def test_classical_advisors_use_the_selected_engine_without_substitution(ruleset, algorithm):
    from hnefatafl.ai import analyze_position
    from hnefatafl.engine import legal_moves

    state = new_game(ruleset)
    config = dict(algorithm=algorithm, seed=55, time_limit=5)
    if algorithm == "shield_maiden":
        config["heuristic_version"] = 1
    if algorithm == "mcts":
        config.update(
            heuristic="shield_bearer", iterations=3, rollout_depth=1, temperature=0, exploration=1.4
        )
    result = _dispatch({"action": "analysis", "state": state.to_dict(), "config": config})
    assert result["ok"], result
    assert result["event"]["settings"] == config
    actual = result["event"]["analysis"]
    assert actual == analyze_position(state, config)
    assert actual["best_move"] in [move.to_dict() for move in legal_moves(state)]
    assert -1 <= actual["value"] <= 1


def test_seer_preset_and_standalone_heuristic_version_are_bounded():
    assert (
        browser_bridge.analysis_config({"algorithm": "mcts", "iterations": 5000})["iterations"]
        == 5000
    )
    for config in (
        {"algorithm": "mcts", "iterations": 5001},
        {"algorithm": "baseline", "heuristic_version": 1},
        {"algorithm": "shield_maiden", "heuristic_version": 2},
        {"algorithm": "shield_maiden", "heuristic_version": True},
        {"algorithm": "baseline", "model_id": "x"},
    ):
        with pytest.raises(ValueError):
            browser_bridge.analysis_config(config)
