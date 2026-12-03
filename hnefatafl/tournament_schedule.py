"""Schedule and score independent AI Testing games in canonical order."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import Callable, Iterator

from .ai import _finalise_diagnostics, _merge_diagnostics, validate_fixed_role_players
from .ai import validate_fixed_role_rulesets
from .engine import RULESETS
from .openings import Opening, generate_opening, opening_seed
from .symmetry import BoardKey
from .tournament_statistics import record_standing, standing


@dataclass(frozen=True)
class ScheduledGame:
    index: int
    ruleset: str
    attacker: int
    defender: int
    seed: int
    opening_seed: int | None

    def identify(self, game: dict) -> dict:
        return {
            **game,
            "game_index": self.index,
            "ruleset": self.ruleset,
            "attacker_player": self.attacker,
            "defender_player": self.defender,
            "seed": self.seed,
        }


class TournamentSchedule:
    def __init__(self, config: dict):
        mode = config.get("mode", "round_robin")
        if mode not in ("round_robin", "fixed_roles"):
            raise ValueError("Unknown tournament mode")
        self.fixed = mode == "fixed_roles"
        self.randomize = config.get("randomize_start_positions", False)
        if type(self.randomize) is not bool:
            raise ValueError("randomize_start_positions must be a boolean")
        self.players = config.get(
            "players", [{"algorithm": "baseline"}, {"algorithm": "mcts", "iterations": 20}]
        )
        if not isinstance(self.players, list) or not 2 <= len(self.players) <= 4:
            raise ValueError("A tournament compares between two and four profiles")
        self.games_per_pair = int(config.get("games", 2))
        if self.fixed:
            validate_fixed_role_players(self.players)
            validate_fixed_role_rulesets(config.get("rulesets"))
            if not 1 <= self.games_per_pair <= 10000:
                raise ValueError("Use between 1 and 10000 games for a fixed-role comparison")
        elif not 2 <= self.games_per_pair <= 10000 or self.games_per_pair % 2:
            raise ValueError("Use an even number of games (2–10000) to alternate sides fairly")
        self.rulesets = config.get("rulesets", ["tablut", "brandubh", "copenhagen"])
        if (
            not isinstance(self.rulesets, list)
            or not self.rulesets
            or any(
                not isinstance(ruleset, str) or ruleset not in RULESETS for ruleset in self.rulesets
            )
            or len(set(self.rulesets)) != len(self.rulesets)
        ):
            raise ValueError("Select distinct supported tournament battlefields")
        self.seed = int(config.get("seed", 0))
        self.max_plies = int(config.get("max_plies", 300))
        if not 1 <= self.max_plies <= 5000:
            raise ValueError("max_plies must be between 1 and 5000")
        self.pairings = list(combinations(range(len(self.players)), 2))
        self.games_per_ruleset = len(self.pairings) * self.games_per_pair
        self.total = len(self.rulesets) * self.games_per_ruleset

    def game(self, index: int) -> ScheduledGame:
        if not 0 <= index < self.total:
            raise ValueError("Unknown scheduled tournament game")
        battlefield, offset = divmod(index, self.games_per_ruleset)
        pair, number = divmod(offset, self.games_per_pair)
        first, second = self.pairings[pair]
        ruleset = self.rulesets[battlefield]
        attacker, defender = (first, second) if self.fixed or number % 2 == 0 else (second, first)
        # Two-seat round robins historically repeat the game seeds across rulesets.
        seed = self.seed + (number if len(self.players) == 2 and not self.fixed else index)
        opening = (
            opening_seed(self.seed, ruleset, (first, second), number if self.fixed else number // 2)
            if self.randomize
            else None
        )
        return ScheduledGame(index, ruleset, attacker, defender, seed, opening)

    def openings(
        self, should_stop: Callable[[], bool] | None
    ) -> Iterator[tuple[ScheduledGame, Opening | None]]:
        seen: set[BoardKey] = set()
        opening = None
        for index in range(self.total):
            if should_stop and should_stop():
                raise InterruptedError("Tournament stopped before starting a game")
            game = self.game(index)
            if index % self.games_per_ruleset == 0:
                seen.clear()
                opening = None
            if game.opening_seed is not None and (
                opening is None or self.fixed or (index % self.games_per_pair) % 2 == 0
            ):
                opening = generate_opening(game.ruleset, game.opening_seed, seen, should_stop)
            yield game, opening


class TournamentResults:
    """A single publisher aggregates each scheduled game at most once."""

    def __init__(self, schedule: TournamentSchedule):
        self.schedule = schedule
        self.games: dict[int, dict] = {}
        count = len(schedule.players)
        self.scores = [0.0] * count
        self.standings = [standing(index) for index in range(count)]
        self.diagnostics: list[dict] = [{} for _ in range(count)]
        self.by_ruleset: dict = {}
        self.total_plies = self.total_agent_plies = self.truncated = 0
        self.total_decision_time = 0.0
        self.failures = 0

    def add(self, spec: ScheduledGame, game: dict) -> None:
        if spec.index in self.games:
            raise ValueError("A scheduled tournament game already has a result")
        result = spec.identify(game)
        self.games[spec.index] = result
        if spec.ruleset not in self.by_ruleset:
            count = len(self.standings)
            self.by_ruleset[spec.ruleset] = {
                "wins": [0] * count,
                "draws": 0,
                "truncated": 0,
                "games": 0,
                "standings": [standing(index) for index in range(count)],
            }
        stats = self.by_ruleset[spec.ruleset]
        self.total_plies += result["plies"]
        self.total_agent_plies += result.get("agent_plies", result["plies"])
        self.total_decision_time += result["total_decision_time"]
        for player, side in ((spec.attacker, "attackers"), (spec.defender, "defenders")):
            _merge_diagnostics(
                self.diagnostics[player], result.get("diagnostics", {}).get(side, {})
            )
            record_standing(self.standings[player], result["winner"], side)
            record_standing(stats["standings"][player], result["winner"], side)
        stats["games"] += 1
        if result["winner"] == "draw":
            self.scores[spec.attacker] += 0.5
            self.scores[spec.defender] += 0.5
            stats["draws"] += 1
        elif result["winner"] is None:
            self.truncated += 1
            stats["truncated"] += 1
        else:
            winner = spec.attacker if result["winner"] == "attackers" else spec.defender
            self.scores[winner] += 1
            stats["wins"][winner] += 1

    def snapshot(self) -> dict:
        standings = []
        for index, row in enumerate(self.standings):
            summary = _finalise_diagnostics(self.diagnostics[index])
            standings.append(
                {
                    **row,
                    "score": self.scores[index],
                    **({"diagnostics": summary} if summary.get("decisions") else {}),
                }
            )
        return {
            "players": self.schedule.players,
            "scores": self.scores,
            "standings": standings,
            "by_ruleset": {
                key: self.by_ruleset[key]
                for key in self.schedule.rulesets
                if key in self.by_ruleset
            },
            "games": [self.games[index] for index in sorted(self.games)],
            "truncated": self.truncated,
            "average_game_length": self.total_plies / max(1, len(self.games)),
            "average_decision_time": self.total_decision_time / max(1, self.total_agent_plies),
            "seed": self.schedule.seed,
            "randomize_start_positions": self.schedule.randomize,
        }
