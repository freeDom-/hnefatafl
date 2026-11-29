"""Version-one seasonal progress policy; official winners remain online-owned.

Pure calendar/scoring functions shared by league projections and ledger replay.
No HTTP, SQLite, engine mutation, Elo changes or client-derived rewards.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Literal

POLICY_VERSION = 1
QUEUE_SECONDS = 600
CLOCK_SECONDS = 600
INCREMENT_SECONDS = 5
FINISHING_GRACE_SECONDS = 86400
RATING_WINDOW_INITIAL = 200
RATING_WINDOW_STEP = 100
RATING_WINDOW_MAX = 600
RATING_WINDOW_INTERVAL_SECONDS = 60
PAIR_DAILY_LIMIT = 3  # Per unordered opponent pair, ruleset and UTC day.
REQUESTS_PER_MINUTE = 10
REQUESTS_PER_UTC_DAY = 100
REQUEST_WINDOW_SECONDS = 60
QUALIFYING_RESULTS = 3
WIN_POINTS = 3
DRAW_POINTS = 1
LOSS_POINTS = -1
TIERS = (
    ("midgard", "Midgard", 0),
    ("nidavellir", "Nidavellir", 6),
    ("alfheim", "Alfheim", 15),
    ("asgard", "Asgard", 30),
    ("valhalla", "Valhalla", 50),
)
Outcome = Literal["win", "draw", "loss"]


def utc(moment: datetime) -> datetime:
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("League instants must have an explicit timezone")
    return moment.astimezone(timezone.utc)


@dataclass(frozen=True)
class Season:
    identifier: str
    start: datetime
    end: datetime

    @property
    def grace_end(self) -> datetime:
        return self.end + timedelta(seconds=FINISHING_GRACE_SECONDS)

    def contains_pairing(self, moment: datetime) -> bool:
        return self.start <= utc(moment) < self.end

    def accepts_completion(self, moment: datetime) -> bool:
        return self.start <= utc(moment) < self.grace_end


def season_for(moment: datetime) -> Season:
    now = utc(moment)
    start = datetime(now.year, now.month, 1, tzinfo=timezone.utc)
    end = datetime(now.year + (now.month == 12), now.month % 12 + 1, 1, tzinfo=timezone.utc)
    return Season(start.strftime("%Y-%m"), start, end)


def rating_window(wait_seconds: float) -> int:
    """Each player's wait bounds the mutually accepted pairing window."""
    return min(
        RATING_WINDOW_MAX,
        RATING_WINDOW_INITIAL
        + RATING_WINDOW_STEP * (max(0, int(wait_seconds)) // RATING_WINDOW_INTERVAL_SECONDS),
    )


def compatible_ratings(first: float, second: float, first_wait: float, second_wait: float) -> bool:
    return abs(first - second) <= min(rating_window(first_wait), rating_window(second_wait))


@dataclass(frozen=True)
class Contribution:
    game_id: str
    sequence: int
    outcome: Outcome


@dataclass(frozen=True)
class Standing:
    points: int = 0
    wins: int = 0
    draws: int = 0
    losses: int = 0

    @property
    def played(self) -> int:
        return self.wins + self.draws + self.losses

    @property
    def qualified(self) -> bool:
        return self.played >= QUALIFYING_RESULTS

    @property
    def tier(self) -> str:
        return next(
            identifier for identifier, _, minimum in reversed(TIERS) if self.points >= minimum
        )

    def apply(self, outcome: Outcome) -> "Standing":
        if outcome == "win":
            return Standing(self.points + WIN_POINTS, self.wins + 1, self.draws, self.losses)
        if outcome == "draw":
            return Standing(self.points + DRAW_POINTS, self.wins, self.draws + 1, self.losses)
        if outcome == "loss":
            return Standing(
                max(0, self.points + LOSS_POINTS), self.wins, self.draws, self.losses + 1
            )
        raise ValueError("Unknown league outcome")


def tier_rank(identifier: str | None) -> int:
    """One-based position in the authoritative tier order, or zero when absent."""
    return next(
        (rank for rank, (tier_id, _, _) in enumerate(TIERS, 1) if tier_id == identifier),
        0,
    )


def tier_for_rank(rank: int | None) -> str | None:
    return TIERS[rank - 1][0] if rank and 1 <= rank <= len(TIERS) else None


@dataclass(frozen=True)
class Progress:
    """Final standing plus the highest qualified tier seen in result order.

    Ordinary appends can evaluate only the new final standing because earlier
    peaks are already durable. Replacements, out-of-order results, migration and
    administrative recovery fold this helper over the complete ordered evidence.
    """

    standing: Standing = Standing()
    highest_tier: str | None = None

    def apply(self, outcome: Outcome) -> "Progress":
        standing = self.standing.apply(outcome)
        highest = self.highest_tier
        if standing.qualified and tier_rank(standing.tier) > tier_rank(highest):
            highest = standing.tier
        return Progress(standing, highest)


def fold_progress(contributions: list[Contribution]) -> Progress:
    """Rebuild after revisions/voids; subtraction cannot undo a zero floor.

    Callers supply the effective, eligible contribution at most once per game.
    Stable authoritative result sequence determines order, never browser order.
    """
    game_ids = set()
    sequences = set()
    progress = Progress()
    for item in sorted(contributions, key=lambda row: row.sequence):
        if item.game_id in game_ids or item.sequence in sequences:
            raise ValueError("Duplicate game or authoritative result sequence")
        if not item.game_id or type(item.sequence) is not int or item.sequence < 1:
            raise ValueError("A contribution requires a game and positive ledger sequence")
        game_ids.add(item.game_id)
        sequences.add(item.sequence)
        progress = progress.apply(item.outcome)
    return progress


def fold_contributions(contributions: list[Contribution]) -> Standing:
    return fold_progress(contributions).standing
