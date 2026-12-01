"""Online migrations and schema-15 restore compatibility (automatic profile publication)."""

import sqlite3
import time

from .database_integrity import (
    APPEND_ONLY_TABLES,
    INTEGRITY_SCHEMA_VERSION as INTEGRITY_SCHEMA_VERSION,
    JSON_GUARDED_DOCUMENTS,
    append_only_trigger_sql,
    configure_connection as configure_connection,
    json_guard_sql,
    validate_restore_candidate as validate_restore_candidate,
    validate_restore_mutation_safety as _validate_restore_mutation_safety,
)
from .league_migrations import LEAGUE_TABLES, migrate_leagues
from .league_policy import TIERS
from .rating import INITIAL_RATING

SCHEMA_VERSION = 27
ONLINE_TABLES = (
    "online_matches",
    "online_games",
    "online_moves",
    "online_results",
    "online_void_audit",
    "online_timeout_gate",
    "online_gate_audit",
    # Immutable per-game start ratings are captured at activation and are
    # deliberately independent of the mutable rating ledger below.
    "online_game_start_ratings",
    # Rating state is mutable (deterministic rebuilds), so it is retained on
    # restore but never append-only. Children follow their parents.
    "rating_events",
    "rating_applications",
    "player_ratings",
    # Schema 17 progression: the code-owned catalogs are re-seeded on startup,
    # while awards, entitlements and the selected portrait are retained player
    # state that a compatible restore must keep from live authority. Children
    # follow their parents so restore deletes/inserts children-first.
    "replay_analysis_completions",
    "achievement_catalog",
    "portrait_catalog",
    "achievement_awards",
    "account_portraits",
    "account_portrait_selection",
    # Schema 18 player tournaments. Legs reference `online_games`, so the child
    # tables stay after their parent and are deleted/restored children-first.
    "player_tournaments",
    "player_tournament_entrants",
    "player_tournament_matches",
    "player_tournament_legs",
    "player_tournament_audit",
    "player_tournament_settlement_queue",
    *LEAGUE_TABLES,
)
APPEND_ONLY = APPEND_ONLY_TABLES

# Restore also rewrites this observability table separately while preserving its
# non-authoritative role and historical absence tolerance. Keep it out of
# ONLINE_TABLES/retained authority, but include it in mutation-safety validation.
RESTORE_MUTATED_TABLES = (*ONLINE_TABLES, "online_creation_metrics")
_RESTORE_TRIGGER_TABLES = frozenset(RESTORE_MUTATED_TABLES)
_RETAINED_EXPLICIT_TRIGGER_SQL = {
    "league_achievement_progress_tier_insert_guard": f"""CREATE TRIGGER league_achievement_progress_tier_insert_guard
        BEFORE INSERT ON league_achievement_reconciliation
        WHEN NEW.progress_tier IS NOT NULL
          AND (NEW.progress_tier<1 OR NEW.progress_tier>{len(TIERS)})
        BEGIN SELECT RAISE(ABORT,'Invalid league achievement progress tier'); END""",
    "league_achievement_progress_tier_update_guard": f"""CREATE TRIGGER league_achievement_progress_tier_update_guard
        BEFORE UPDATE OF progress_tier ON league_achievement_reconciliation
        WHEN NEW.progress_tier IS NOT NULL
          AND (NEW.progress_tier<1 OR NEW.progress_tier>{len(TIERS)})
        BEGIN SELECT RAISE(ABORT,'Invalid league achievement progress tier'); END""",
    "league_queue_rating_delete": f"""CREATE TRIGGER league_queue_rating_delete
        AFTER DELETE ON player_ratings
        BEGIN UPDATE league_queue SET rating={INITIAL_RATING},opponent_joined_at=NULL,opponent_account=NULL
        WHERE account_id=OLD.account_id AND ruleset=OLD.pool; END""",
    "league_queue_rating_insert": """CREATE TRIGGER league_queue_rating_insert
        AFTER INSERT ON player_ratings
        BEGIN UPDATE league_queue SET rating=NEW.rating,opponent_joined_at=NULL,opponent_account=NULL
        WHERE account_id=NEW.account_id AND ruleset=NEW.pool; END""",
    "league_queue_rating_update": """CREATE TRIGGER league_queue_rating_update
        AFTER UPDATE OF rating ON player_ratings
        WHEN NEW.rating<>OLD.rating
        BEGIN UPDATE league_queue SET rating=NEW.rating,opponent_joined_at=NULL,opponent_account=NULL
        WHERE account_id=NEW.account_id AND ruleset=NEW.pool; END""",
    "online_clock_configuration_immutable": """CREATE TRIGGER online_clock_configuration_immutable
        BEFORE UPDATE ON online_games
        WHEN NEW.time_control<>OLD.time_control OR NEW.increment_seconds<>OLD.increment_seconds
        BEGIN SELECT RAISE(ABORT,'Online time control is immutable'); END""",
    "online_configuration_immutable": """CREATE TRIGGER online_configuration_immutable
        BEFORE UPDATE ON online_games
        WHEN NEW.id<>OLD.id OR NEW.creator_id<>OLD.creator_id OR NEW.match_id<>OLD.match_id OR NEW.leg<>OLD.leg
          OR (OLD.creator_side IS NOT NULL AND NEW.creator_side IS NOT OLD.creator_side)
          OR NEW.ruleset<>OLD.ruleset OR NEW.ruleset_version<>OLD.ruleset_version
          OR NEW.creation_request<>OLD.creation_request
          OR NEW.time_per_move<>OLD.time_per_move OR NEW.category<>OLD.category
          OR NEW.rated_intent<>OLD.rated_intent OR NEW.created_at<>OLD.created_at
          OR (OLD.started_at IS NOT NULL AND (NEW.started_at IS NOT OLD.started_at
              OR NEW.creator_side IS NOT OLD.creator_side OR NEW.attackers_id IS NOT OLD.attackers_id OR NEW.defenders_id IS NOT OLD.defenders_id))
        BEGIN SELECT RAISE(ABORT,'Online configuration and activated seats are immutable'); END""",
    "online_match_immutable": """CREATE TRIGGER online_match_immutable
        BEFORE UPDATE ON online_matches
        WHEN NEW.id<>OLD.id OR NEW.creator_id<>OLD.creator_id OR NEW.side_selection<>OLD.side_selection
          OR NEW.mode<>OLD.mode OR NEW.ruleset<>OLD.ruleset OR NEW.ruleset_version<>OLD.ruleset_version
          OR NEW.time_per_move<>OLD.time_per_move OR NEW.created_at<>OLD.created_at
          OR NEW.rated<>OLD.rated
          OR NEW.time_control<>OLD.time_control OR NEW.increment_seconds<>OLD.increment_seconds
          OR (OLD.activated_at IS NOT NULL AND (NEW.activated_at IS NOT OLD.activated_at
              OR NEW.opponent_id IS NOT OLD.opponent_id OR NEW.first_creator_side IS NOT OLD.first_creator_side))
        BEGIN SELECT RAISE(ABORT,'Match configuration and admitted participants are immutable'); END""",
    "online_transition_guard": """CREATE TRIGGER online_transition_guard
        BEFORE UPDATE ON online_games
        WHEN NEW.version<>OLD.version+1 OR NEW.updated_at<OLD.updated_at OR NOT (
            (OLD.status='waiting' AND NEW.status IN ('active','cancelled','voided')) OR
            (OLD.status='active' AND NEW.status IN ('active','completed','voided')) OR
            (OLD.status IN ('completed','cancelled') AND NEW.status='voided'))
        BEGIN SELECT RAISE(ABORT,'Invalid online transition'); END""",
}
for _action in ("insert", "update"):
    _RETAINED_EXPLICIT_TRIGGER_SQL[
        f"online_clock_{_action}_guard"
    ] = f"""CREATE TRIGGER online_clock_{_action}_guard
        BEFORE {_action.upper()} ON online_games
        WHEN (NEW.time_control='total' AND NEW.started_at IS NOT NULL
              AND (NEW.attackers_remaining_us IS NULL OR NEW.defenders_remaining_us IS NULL))
          OR (NEW.time_control='per_move'
              AND (NEW.attackers_remaining_us IS NOT NULL OR NEW.defenders_remaining_us IS NOT NULL))
        BEGIN SELECT RAISE(ABORT,'Invalid online clock balances'); END"""

RETAINED_CANONICAL_TRIGGERS = {
    **{
        f"{table}_{action}_immutable": append_only_trigger_sql(table, action)
        for table in APPEND_ONLY
        for action in ("update", "delete")
    },
    **{
        f"{table}_{column}_json_{action}_guard": json_guard_sql(
            table, column, nullable, types, action
        )
        for table, column, _identifiers, nullable, types in JSON_GUARDED_DOCUMENTS
        if table in _RESTORE_TRIGGER_TABLES
        for action in (("insert", "update") if table not in APPEND_ONLY else ("insert",))
    },
    **_RETAINED_EXPLICIT_TRIGGER_SQL,
}


def validate_restore_mutation_safety(
    connection: sqlite3.Connection, *, snapshot_only: bool = False
) -> None:
    _validate_restore_mutation_safety(
        connection,
        retained_tables=RESTORE_MUTATED_TABLES,
        canonical_retained_triggers=RETAINED_CANONICAL_TRIGGERS,
        snapshot_only=snapshot_only,
    )


def migrate_online(c: sqlite3.Connection) -> None:
    # BLOB affinity deliberately prevents SQLite from coercing 60.0/'60' to an
    # integer before CHECK. Python and API boundaries also require actual ints.
    statements = (
        """CREATE TABLE IF NOT EXISTS online_matches (
            id TEXT PRIMARY KEY, creator_id TEXT NOT NULL REFERENCES accounts(id),
            opponent_id TEXT REFERENCES accounts(id),
            side_selection TEXT NOT NULL CHECK(side_selection IN ('attackers','defenders','random')),
            mode TEXT NOT NULL CHECK(mode IN ('single','simultaneous','sequential')),
            ruleset TEXT NOT NULL, ruleset_version TEXT NOT NULL,
            time_per_move BLOB NOT NULL CHECK(typeof(time_per_move)='integer' AND time_per_move BETWEEN 60 AND 1209600),
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            activated_at BLOB CHECK(activated_at IS NULL OR (typeof(activated_at)='integer' AND activated_at>=created_at)),
            first_creator_side TEXT CHECK(first_creator_side IN ('attackers','defenders')),
            CHECK(opponent_id IS NULL OR opponent_id<>creator_id),
            CHECK((activated_at IS NULL AND opponent_id IS NULL AND first_creator_side IS NULL)
               OR (activated_at IS NOT NULL AND opponent_id IS NOT NULL AND first_creator_side IS NOT NULL))
        )""",
        """CREATE TABLE IF NOT EXISTS online_games (
            id TEXT PRIMARY KEY, category TEXT NOT NULL DEFAULT 'online' CHECK(category='online'),
            creation_request TEXT NOT NULL,
            match_id TEXT NOT NULL REFERENCES online_matches(id), leg INTEGER NOT NULL CHECK(leg IN (1,2)),
            creator_id TEXT NOT NULL REFERENCES accounts(id),
            creator_side TEXT CHECK(creator_side IN ('attackers','defenders')),
            attackers_id TEXT REFERENCES accounts(id), defenders_id TEXT REFERENCES accounts(id),
            ruleset TEXT NOT NULL, ruleset_version TEXT NOT NULL CHECK(length(ruleset_version)>0),
            time_per_move BLOB NOT NULL CHECK(typeof(time_per_move)='integer' AND time_per_move BETWEEN 60 AND 1209600),
            rated_intent INTEGER NOT NULL DEFAULT 0 CHECK(rated_intent=0),
            status TEXT NOT NULL CHECK(status IN ('waiting','active','completed','cancelled','voided')),
            version INTEGER NOT NULL CHECK(version>=0),
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            updated_at BLOB NOT NULL CHECK(typeof(updated_at)='integer' AND updated_at>=created_at),
            started_at BLOB CHECK(started_at IS NULL OR (typeof(started_at)='integer' AND started_at>=created_at)),
            deadline BLOB CHECK(deadline IS NULL OR typeof(deadline)='integer'),
            completed_at BLOB CHECK(completed_at IS NULL OR (typeof(completed_at)='integer' AND completed_at>=started_at)),
            position TEXT NOT NULL CHECK(json_valid(position)), result_revision INTEGER,
            CHECK(attackers_id IS NULL OR defenders_id IS NULL OR attackers_id<>defenders_id),
            UNIQUE(creator_id,creation_request),
            UNIQUE(match_id,leg),
            CHECK((creator_side='attackers' AND attackers_id IS NOT NULL AND creator_id=attackers_id)
               OR (creator_side='defenders' AND defenders_id IS NOT NULL AND creator_id=defenders_id)
               OR (creator_side IS NULL AND started_at IS NULL AND attackers_id IS NULL AND defenders_id IS NULL)),
            CHECK((status='active' AND started_at IS NOT NULL AND deadline IS NOT NULL AND deadline>updated_at)
               OR (status<>'active' AND deadline IS NULL)),
            CHECK((started_at IS NOT NULL AND attackers_id IS NOT NULL AND defenders_id IS NOT NULL)
               OR (started_at IS NULL AND status IN ('waiting','cancelled','voided') AND
                   CASE creator_side WHEN 'attackers' THEN defenders_id ELSE attackers_id END IS NULL)),
            CHECK(started_at IS NULL OR creator_side IS NOT NULL),
            CHECK((status='completed' AND completed_at IS NOT NULL AND result_revision IS NOT NULL)
               OR (status='voided') OR (completed_at IS NULL AND result_revision IS NULL)),
            CHECK(status<>'voided' OR (started_at IS NULL AND completed_at IS NULL AND result_revision IS NULL)
               OR (started_at IS NOT NULL AND completed_at IS NOT NULL AND result_revision IS NOT NULL)),
            FOREIGN KEY(id,result_revision) REFERENCES online_results(game_id,revision) DEFERRABLE INITIALLY DEFERRED
        )""",
        "CREATE INDEX IF NOT EXISTS online_due ON online_games(deadline,id) WHERE status='active'",
        "CREATE INDEX IF NOT EXISTS online_created ON online_games(created_at DESC,id)",
        # The signed-out public index orders by online_games.updated_at (projected
        # as `order_at`) and pages by (updated_at,id). Without a matching index the
        # default listing scans and sorts the whole table and evaluates every
        # correlated rating subquery before the LIMIT applies. This index is added
        # unconditionally beside the other base indexes, so existing databases pick
        # it up on the next start without a schema-version bump.
        "CREATE INDEX IF NOT EXISTS online_updated ON online_games(updated_at DESC,id)",
        "CREATE INDEX IF NOT EXISTS online_attackers ON online_games(attackers_id)",
        "CREATE INDEX IF NOT EXISTS online_defenders ON online_games(defenders_id)",
        "CREATE INDEX IF NOT EXISTS online_waiting_creator ON online_games(creator_id) WHERE status='waiting'",
        "CREATE INDEX IF NOT EXISTS online_creation_window ON online_matches(creator_id,created_at)",
        """CREATE TABLE IF NOT EXISTS online_game_start_ratings (
            game_id TEXT NOT NULL REFERENCES online_games(id),
            account_id TEXT NOT NULL REFERENCES accounts(id),
            pool TEXT NOT NULL,
            rating REAL NOT NULL,
            captured_at BLOB NOT NULL CHECK(typeof(captured_at)='integer'),
            PRIMARY KEY(game_id,account_id)
        )""",
        "CREATE INDEX IF NOT EXISTS online_start_ratings_account ON online_game_start_ratings(account_id,pool)",
        """CREATE TABLE IF NOT EXISTS online_creation_metrics (
            reason TEXT PRIMARY KEY NOT NULL CHECK(reason IN ('waiting_limit','creation_rate')),
            denials INTEGER NOT NULL CHECK(denials>=0),
            last_denied_at BLOB CHECK(last_denied_at IS NULL OR typeof(last_denied_at)='integer'),
            last_logged_at BLOB CHECK(last_logged_at IS NULL OR typeof(last_logged_at)='integer')
        )""",
        "INSERT OR IGNORE INTO online_creation_metrics VALUES('waiting_limit',0,NULL,NULL)",
        "INSERT OR IGNORE INTO online_creation_metrics VALUES('creation_rate',0,NULL,NULL)",
        """CREATE TABLE IF NOT EXISTS online_moves (
            game_id TEXT NOT NULL REFERENCES online_games(id), ply INTEGER NOT NULL CHECK(ply>=1),
            source BLOB NOT NULL CHECK(typeof(source)='integer' AND source BETWEEN 0 AND 120),
            target BLOB NOT NULL CHECK(typeof(target)='integer' AND target BETWEEN 0 AND 120 AND target<>source),
            accepted_at BLOB NOT NULL CHECK(typeof(accepted_at)='integer'),
            game_version INTEGER NOT NULL CHECK(game_version>=1),
            PRIMARY KEY(game_id,ply), UNIQUE(game_id,game_version)
        )""",
        """CREATE TABLE IF NOT EXISTS online_results (
            game_id TEXT NOT NULL REFERENCES online_games(id), revision INTEGER NOT NULL CHECK(revision>=1),
            supersedes INTEGER, competitive_eligible INTEGER NOT NULL CHECK(competitive_eligible IN (0,1)),
            abandoned_account_id TEXT REFERENCES accounts(id),
            completed_at BLOB NOT NULL CHECK(typeof(completed_at)='integer'),
            processed_at BLOB NOT NULL CHECK(typeof(processed_at)='integer'),
            payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(game_id,revision),
            CHECK((revision=1 AND supersedes IS NULL) OR (revision>1 AND supersedes IS NOT NULL AND supersedes=revision-1)),
            FOREIGN KEY(game_id,supersedes) REFERENCES online_results(game_id,revision),
            CHECK(competitive_eligible=1 OR abandoned_account_id IS NULL)
        )""",
        """CREATE TABLE IF NOT EXISTS online_void_audit (
            game_id TEXT PRIMARY KEY REFERENCES online_games(id), actor_id TEXT NOT NULL REFERENCES accounts(id),
            at BLOB NOT NULL CHECK(typeof(at)='integer'), note TEXT NOT NULL CHECK(length(trim(note)) BETWEEN 1 AND 1000),
            previous_result_revision INTEGER, resulting_version INTEGER NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS online_timeout_gate (
            id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
            version INTEGER NOT NULL CHECK(version>=0), updated_at BLOB NOT NULL CHECK(typeof(updated_at)='integer')
        )""",
        """CREATE TABLE IF NOT EXISTS online_gate_audit (
            version INTEGER PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
            at BLOB NOT NULL CHECK(typeof(at)='integer'), actor_id TEXT REFERENCES accounts(id),
            source TEXT NOT NULL CHECK(source IN ('migration','admin','restore')),
            note TEXT NOT NULL CHECK(length(trim(note)) BETWEEN 1 AND 1000),
            CHECK(source<>'admin' OR actor_id IS NOT NULL)
        )""",
        "INSERT OR IGNORE INTO online_timeout_gate VALUES(1,1,0,0)",
        "INSERT OR IGNORE INTO online_gate_audit VALUES(0,1,0,NULL,'migration','Timeout losses are enabled by default.')",
        """CREATE TRIGGER IF NOT EXISTS online_configuration_immutable BEFORE UPDATE ON online_games
            WHEN NEW.id<>OLD.id OR NEW.creator_id<>OLD.creator_id OR NEW.match_id<>OLD.match_id OR NEW.leg<>OLD.leg
              OR (OLD.creator_side IS NOT NULL AND NEW.creator_side IS NOT OLD.creator_side)
              OR NEW.ruleset<>OLD.ruleset OR NEW.ruleset_version<>OLD.ruleset_version
              OR NEW.creation_request<>OLD.creation_request
              OR NEW.time_per_move<>OLD.time_per_move OR NEW.category<>OLD.category
              OR NEW.rated_intent<>OLD.rated_intent OR NEW.created_at<>OLD.created_at
              OR (OLD.started_at IS NOT NULL AND (NEW.started_at IS NOT OLD.started_at
                  OR NEW.creator_side IS NOT OLD.creator_side OR NEW.attackers_id IS NOT OLD.attackers_id OR NEW.defenders_id IS NOT OLD.defenders_id))
            BEGIN SELECT RAISE(ABORT,'Online configuration and activated seats are immutable'); END""",
        """CREATE TRIGGER IF NOT EXISTS online_transition_guard BEFORE UPDATE ON online_games
            WHEN NEW.version<>OLD.version+1 OR NEW.updated_at<OLD.updated_at OR NOT (
                (OLD.status='waiting' AND NEW.status IN ('active','cancelled','voided')) OR
                (OLD.status='active' AND NEW.status IN ('active','completed','voided')) OR
                (OLD.status IN ('completed','cancelled') AND NEW.status='voided'))
            BEGIN SELECT RAISE(ABORT,'Invalid online transition'); END""",
        """CREATE TABLE IF NOT EXISTS rating_events (
            game_id TEXT PRIMARY KEY REFERENCES online_games(id),
            pool TEXT NOT NULL, sequence INTEGER NOT NULL UNIQUE,
            state TEXT NOT NULL CHECK(state IN ('applied','withdrawn')),
            effective_revision INTEGER NOT NULL,
            winner TEXT NOT NULL CHECK(winner IN ('attackers','defenders','draw')),
            attackers_id TEXT NOT NULL REFERENCES accounts(id),
            defenders_id TEXT NOT NULL REFERENCES accounts(id),
            completed_at BLOB NOT NULL CHECK(typeof(completed_at)='integer'),
            policy_version INTEGER NOT NULL CHECK(policy_version>=1),
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            CHECK(attackers_id<>defenders_id)
        )""",
        "CREATE INDEX IF NOT EXISTS rating_events_pool ON rating_events(pool,sequence)",
        """CREATE TABLE IF NOT EXISTS rating_applications (
            game_id TEXT NOT NULL REFERENCES rating_events(game_id),
            account_id TEXT NOT NULL REFERENCES accounts(id), pool TEXT NOT NULL,
            sequence INTEGER NOT NULL, opponent_id TEXT NOT NULL REFERENCES accounts(id),
            rating_before REAL NOT NULL, rating_after REAL NOT NULL, delta REAL NOT NULL,
            opponent_rating REAL NOT NULL, expected REAL NOT NULL, score REAL NOT NULL,
            rated_games_after INTEGER NOT NULL CHECK(rated_games_after>=1),
            policy_version INTEGER NOT NULL CHECK(policy_version>=1),
            PRIMARY KEY(game_id,account_id)
        )""",
        "CREATE INDEX IF NOT EXISTS rating_applications_account ON rating_applications(account_id,pool)",
        """CREATE TABLE IF NOT EXISTS player_ratings (
            account_id TEXT NOT NULL REFERENCES accounts(id), pool TEXT NOT NULL,
            rating REAL NOT NULL, rated_games INTEGER NOT NULL CHECK(rated_games>=0),
            wins INTEGER NOT NULL CHECK(wins>=0), losses INTEGER NOT NULL CHECK(losses>=0),
            draws INTEGER NOT NULL CHECK(draws>=0),
            policy_version INTEGER NOT NULL CHECK(policy_version>=1),
            updated_at BLOB NOT NULL CHECK(typeof(updated_at)='integer'),
            PRIMARY KEY(account_id,pool)
        )""",
        "CREATE INDEX IF NOT EXISTS player_ratings_pool ON player_ratings(pool,rating DESC)",
        # Schema 18: human player tournaments. Schema 17 is reserved for the
        # parallel Arena v2 progression branch and is deliberately skipped here.
        # These tables never overload the AI test tournament namespace/storage.
        """CREATE TABLE IF NOT EXISTS player_tournaments (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
            ruleset TEXT NOT NULL CHECK(length(ruleset) BETWEEN 1 AND 40),
            format TEXT NOT NULL CHECK(format='double_elimination'),
            status TEXT NOT NULL CHECK(status IN ('registration','running','complete','cancelled')),
            review_state TEXT NOT NULL DEFAULT 'ok' CHECK(review_state IN ('ok','disputed')),
            capacity INTEGER NOT NULL CHECK(capacity BETWEEN 2 AND 64),
            match_legs INTEGER NOT NULL CHECK(match_legs BETWEEN 1 AND 5),
            time_per_move BLOB NOT NULL CHECK(typeof(time_per_move)='integer' AND time_per_move BETWEEN 60 AND 1209600),
            registration_deadline BLOB CHECK(registration_deadline IS NULL OR typeof(registration_deadline)='integer'),
            created_by TEXT NOT NULL REFERENCES accounts(id),
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            started_at BLOB CHECK(started_at IS NULL OR (typeof(started_at)='integer' AND started_at>=created_at)),
            completed_at BLOB CHECK(completed_at IS NULL OR (typeof(completed_at)='integer' AND completed_at>=created_at)),
            version INTEGER NOT NULL CHECK(version>=0),
            bracket_size INTEGER CHECK(bracket_size IS NULL OR (bracket_size BETWEEN 2 AND 64 AND (bracket_size & (bracket_size-1))=0)),
            official_winner TEXT REFERENCES accounts(id),
            CHECK((status='registration' AND started_at IS NULL AND bracket_size IS NULL AND official_winner IS NULL AND completed_at IS NULL)
               OR (status='running' AND started_at IS NOT NULL AND bracket_size IS NOT NULL AND official_winner IS NULL AND completed_at IS NULL)
               OR (status='complete' AND started_at IS NOT NULL AND bracket_size IS NOT NULL AND official_winner IS NOT NULL AND completed_at IS NOT NULL)
               OR status='cancelled')
        )""",
        "CREATE INDEX IF NOT EXISTS player_tournaments_status ON player_tournaments(status,created_at DESC,id)",
        "CREATE INDEX IF NOT EXISTS player_tournaments_ruleset ON player_tournaments(ruleset,created_at DESC,id)",
        """CREATE TABLE IF NOT EXISTS player_tournament_entrants (
            tournament_id TEXT NOT NULL REFERENCES player_tournaments(id),
            account_id TEXT NOT NULL REFERENCES accounts(id),
            seed INTEGER CHECK(seed IS NULL OR seed>=1),
            status TEXT NOT NULL CHECK(status IN ('registered','withdrawn')),
            registered_at BLOB NOT NULL CHECK(typeof(registered_at)='integer'),
            withdrawn_at BLOB CHECK(withdrawn_at IS NULL OR typeof(withdrawn_at)='integer'),
            PRIMARY KEY(tournament_id,account_id), UNIQUE(tournament_id,seed),
            CHECK((status='withdrawn') = (withdrawn_at IS NOT NULL))
        )""",
        "CREATE INDEX IF NOT EXISTS player_tournament_entrants_order ON player_tournament_entrants(tournament_id,seed)",
        """CREATE TABLE IF NOT EXISTS player_tournament_matches (
            id TEXT PRIMARY KEY,
            tournament_id TEXT NOT NULL REFERENCES player_tournaments(id),
            bracket TEXT NOT NULL CHECK(bracket IN ('upper','lower','grand_final','reset')),
            round INTEGER NOT NULL CHECK(round>=1),
            slot INTEGER NOT NULL CHECK(slot>=0),
            status TEXT NOT NULL CHECK(status IN ('pending','ready','complete','bye','disputed')),
            participant_a TEXT REFERENCES accounts(id),
            participant_b TEXT REFERENCES accounts(id),
            source_a TEXT NOT NULL, source_b TEXT NOT NULL,
            winner TEXT REFERENCES accounts(id),
            loser TEXT REFERENCES accounts(id),
            decided_by TEXT CHECK(decided_by IS NULL OR decided_by IN ('play','bye','higher_seed','undefeated_advantage','admin_override')),
            next_winner_match TEXT,
            next_winner_slot TEXT CHECK(next_winner_slot IS NULL OR next_winner_slot IN ('a','b')),
            next_loser_match TEXT,
            next_loser_slot TEXT CHECK(next_loser_slot IS NULL OR next_loser_slot IN ('a','b')),
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            settled_at BLOB CHECK(settled_at IS NULL OR typeof(settled_at)='integer'),
            UNIQUE(tournament_id,bracket,round,slot),
            CHECK(participant_a IS NULL OR participant_b IS NULL OR participant_a<>participant_b),
            CHECK((winner IS NULL AND loser IS NULL AND (decided_by IS NULL OR decided_by='bye'))
               OR (winner IS NOT NULL AND decided_by IS NOT NULL)),
            CHECK(winner IS NULL OR loser IS NULL OR winner<>loser)
        )""",
        "CREATE INDEX IF NOT EXISTS player_tournament_matches_order ON player_tournament_matches(tournament_id,bracket,round,slot)",
        """CREATE TABLE IF NOT EXISTS player_tournament_legs (
            match_id TEXT NOT NULL REFERENCES player_tournament_matches(id),
            leg INTEGER NOT NULL CHECK(leg>=1),
            game_id TEXT NOT NULL REFERENCES online_games(id),
            attackers_id TEXT NOT NULL REFERENCES accounts(id),
            defenders_id TEXT NOT NULL REFERENCES accounts(id),
            outcome TEXT CHECK(outcome IS NULL OR outcome IN ('a','b','draw','void')),
            result_revision INTEGER,
            created_at BLOB NOT NULL CHECK(typeof(created_at)='integer'),
            settled_at BLOB CHECK(settled_at IS NULL OR typeof(settled_at)='integer'),
            PRIMARY KEY(match_id,leg), UNIQUE(game_id),
            CHECK(attackers_id<>defenders_id),
            CHECK((outcome IS NULL) = (settled_at IS NULL))
        )""",
        """CREATE TABLE IF NOT EXISTS player_tournament_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tournament_id TEXT NOT NULL REFERENCES player_tournaments(id),
            actor_id TEXT REFERENCES accounts(id),
            action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 40),
            match_id TEXT,
            note TEXT CHECK(note IS NULL OR length(trim(note)) BETWEEN 1 AND 1000),
            details TEXT CHECK(details IS NULL OR json_valid(details)),
            at BLOB NOT NULL CHECK(typeof(at)='integer')
        )""",
        "CREATE INDEX IF NOT EXISTS player_tournament_audit_order ON player_tournament_audit(tournament_id,id)",
        """CREATE TABLE IF NOT EXISTS player_tournament_settlement_queue (
            tournament_id TEXT PRIMARY KEY REFERENCES player_tournaments(id) ON DELETE CASCADE,
            due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
            last_error TEXT
        )""",
        "CREATE INDEX IF NOT EXISTS player_tournament_settlement_due ON player_tournament_settlement_queue(due_at,tournament_id)",
    )
    for statement in statements:
        c.execute(statement)
    tournament_columns = {row[1] for row in c.execute("PRAGMA table_info(player_tournaments)")}
    if "scheduled_start_at" not in tournament_columns:
        c.execute("ALTER TABLE player_tournaments ADD COLUMN scheduled_start_at INTEGER")
    # Schema 20 keeps historical leg counts and parallel play unchanged. New
    # competitions explicitly select a mode; due work is retained on restore.
    for name, definition in (
        (
            "match_mode",
            "TEXT NOT NULL DEFAULT 'legacy' CHECK(match_mode IN ('legacy','single','sequential','simultaneous'))",
        ),
        (
            "time_control",
            "TEXT NOT NULL DEFAULT 'per_move' CHECK(time_control IN ('per_move','total'))",
        ),
        (
            "increment_seconds",
            "BLOB NOT NULL DEFAULT 0 CHECK(typeof(increment_seconds)='integer' AND increment_seconds BETWEEN 0 AND 1209600)",
        ),
        ("start_due_at", "INTEGER"),
        ("start_attempts", "INTEGER NOT NULL DEFAULT 0 CHECK(start_attempts>=0)"),
        ("start_error", "TEXT"),
    ):
        if name not in tournament_columns:
            c.execute(f"ALTER TABLE player_tournaments ADD COLUMN {name} {definition}")
            if name == "start_due_at":
                c.execute(
                    "UPDATE player_tournaments SET start_due_at=scheduled_start_at WHERE status='registration'"
                )
    # Schema 22: keep the original progression for every already-started cup.
    # Modern cups switch policy atomically at start. Reschedules have their own
    # generation so a failed writer cannot defer a newer schedule.
    for name, definition in (
        (
            "progression_policy",
            "TEXT NOT NULL DEFAULT 'independent' CHECK(progression_policy IN ('independent','synchronized'))",
        ),
        ("schedule_version", "INTEGER NOT NULL DEFAULT 0 CHECK(schedule_version>=0)"),
    ):
        if name not in tournament_columns:
            c.execute(f"ALTER TABLE player_tournaments ADD COLUMN {name} {definition}")
    c.execute(
        "CREATE INDEX IF NOT EXISTS player_tournaments_start_due ON player_tournaments(start_due_at,id) WHERE status='registration' AND start_due_at IS NOT NULL"
    )
    c.execute(
        "CREATE INDEX IF NOT EXISTS player_tournaments_creator ON player_tournaments(created_by,created_at,status)"
    )
    c.execute(
        "CREATE INDEX IF NOT EXISTS player_tournament_entrants_registered ON player_tournament_entrants(tournament_id,status,registered_at,account_id)"
    )
    # The authoritative rated/casual flag is a match-level creation property. It
    # is added to existing schema-10 databases in place; online_games.rated_intent
    # remains a legacy always-zero placeholder so no table rebuild is required.
    match_columns = {row[1] for row in c.execute("PRAGMA table_info(online_matches)")}
    if "rated" not in match_columns:
        c.execute(
            "ALTER TABLE online_matches ADD COLUMN rated INTEGER NOT NULL DEFAULT 0 CHECK(rated IN (0,1))"
        )
    for table in ("online_matches", "online_games"):
        columns = {row[1] for row in c.execute(f"PRAGMA table_info({table})")}
        for name, definition in (
            (
                "time_control",
                "TEXT NOT NULL DEFAULT 'per_move' CHECK(time_control IN ('per_move','total'))",
            ),
            (
                "increment_seconds",
                "BLOB NOT NULL DEFAULT 0 CHECK(typeof(increment_seconds)='integer' AND increment_seconds BETWEEN 0 AND 1209600)",
            ),
        ):
            if name not in columns:
                c.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    game_columns = {row[1] for row in c.execute("PRAGMA table_info(online_games)")}
    for name in ("attackers_remaining_us", "defenders_remaining_us"):
        if name not in game_columns:
            c.execute(
                f"ALTER TABLE online_games ADD COLUMN {name} BLOB CHECK({name} IS NULL OR (typeof({name})='integer' AND {name}>=0))"
            )
    c.execute("""CREATE TRIGGER IF NOT EXISTS online_clock_configuration_immutable
        BEFORE UPDATE ON online_games
        WHEN NEW.time_control<>OLD.time_control OR NEW.increment_seconds<>OLD.increment_seconds
        BEGIN SELECT RAISE(ABORT,'Online time control is immutable'); END""")
    for action in ("INSERT", "UPDATE"):
        c.execute(f"""CREATE TRIGGER IF NOT EXISTS online_clock_{action.lower()}_guard
            BEFORE {action} ON online_games
            WHEN (NEW.time_control='total' AND NEW.started_at IS NOT NULL
                  AND (NEW.attackers_remaining_us IS NULL OR NEW.defenders_remaining_us IS NULL))
              OR (NEW.time_control='per_move'
                  AND (NEW.attackers_remaining_us IS NOT NULL OR NEW.defenders_remaining_us IS NOT NULL))
            BEGIN SELECT RAISE(ABORT,'Invalid online clock balances'); END""")
    # Resume only the untouched legacy default. Explicit administrator and
    # restore pauses have a later audit version and remain paused.
    if c.execute("PRAGMA user_version").fetchone()[0] < 13:
        gate = c.execute("SELECT enabled,version FROM online_timeout_gate WHERE id=1").fetchone()
        if tuple(gate) == (0, 0):
            c.execute("UPDATE online_timeout_gate SET enabled=1,version=1 WHERE id=1")
            c.execute(
                "INSERT INTO online_gate_audit VALUES(1,1,0,NULL,'migration','Enable automatic timeout losses for the untouched legacy default.')"
            )
    c.execute("DROP TRIGGER IF EXISTS online_match_immutable")
    c.execute("""CREATE TRIGGER online_match_immutable BEFORE UPDATE ON online_matches
        WHEN NEW.id<>OLD.id OR NEW.creator_id<>OLD.creator_id OR NEW.side_selection<>OLD.side_selection
          OR NEW.mode<>OLD.mode OR NEW.ruleset<>OLD.ruleset OR NEW.ruleset_version<>OLD.ruleset_version
          OR NEW.time_per_move<>OLD.time_per_move OR NEW.created_at<>OLD.created_at
          OR NEW.rated<>OLD.rated
          OR NEW.time_control<>OLD.time_control OR NEW.increment_seconds<>OLD.increment_seconds
          OR (OLD.activated_at IS NOT NULL AND (NEW.activated_at IS NOT OLD.activated_at
              OR NEW.opponent_id IS NOT OLD.opponent_id OR NEW.first_creator_side IS NOT OLD.first_creator_side))
        BEGIN SELECT RAISE(ABORT,'Match configuration and admitted participants are immutable'); END""")
    # Schema 17: Arena v2 progression foundations. The catalogs are mirrored from
    # `progression.py` on every startup. These schema-17 table definitions do not
    # grant rewards; controlled schema-21 reconciliation follows catalog seeding.
    for statement in (
        """CREATE TABLE IF NOT EXISTS achievement_catalog (
            id TEXT PRIMARY KEY,
            catalog_version INTEGER NOT NULL CHECK(catalog_version>=1),
            ordinal INTEGER NOT NULL CHECK(ordinal>=0),
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
            description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 300),
            category TEXT NOT NULL,
            criterion TEXT NOT NULL,
            scope TEXT,
            threshold INTEGER NOT NULL CHECK(threshold>=1)
        )""",
        "CREATE INDEX IF NOT EXISTS achievement_catalog_order ON achievement_catalog(ordinal,id)",
        """CREATE TABLE IF NOT EXISTS portrait_catalog (
            id TEXT PRIMARY KEY,
            catalog_version INTEGER NOT NULL CHECK(catalog_version>=1),
            ordinal INTEGER NOT NULL CHECK(ordinal>=0),
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
            unlock_achievement_id TEXT REFERENCES achievement_catalog(id),
            retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1))
        )""",
        "CREATE INDEX IF NOT EXISTS portrait_catalog_order ON portrait_catalog(ordinal,id)",
        # At most one non-retired always-available portrait may exist, so the
        # catalog can never lose its default; a retired default is replaced
        # rather than reused.
        """CREATE UNIQUE INDEX IF NOT EXISTS portrait_catalog_default
            ON portrait_catalog((unlock_achievement_id IS NULL))
            WHERE unlock_achievement_id IS NULL AND retired=0""",
        """CREATE TABLE IF NOT EXISTS achievement_awards (
            account_id TEXT NOT NULL REFERENCES accounts(id),
            achievement_id TEXT NOT NULL REFERENCES achievement_catalog(id),
            awarded_at BLOB NOT NULL CHECK(typeof(awarded_at)='integer'),
            catalog_version INTEGER NOT NULL CHECK(catalog_version>=1),
            PRIMARY KEY(account_id,achievement_id)
        )""",
        "CREATE INDEX IF NOT EXISTS achievement_awards_account ON achievement_awards(account_id)",
        """CREATE TABLE IF NOT EXISTS account_portraits (
            account_id TEXT NOT NULL REFERENCES accounts(id),
            portrait_id TEXT NOT NULL REFERENCES portrait_catalog(id),
            granted_at BLOB NOT NULL CHECK(typeof(granted_at)='integer'),
            source_achievement_id TEXT REFERENCES achievement_catalog(id),
            PRIMARY KEY(account_id,portrait_id)
        )""",
        "CREATE INDEX IF NOT EXISTS account_portraits_account ON account_portraits(account_id)",
        """CREATE TABLE IF NOT EXISTS account_portrait_selection (
            account_id TEXT PRIMARY KEY REFERENCES accounts(id),
            portrait_id TEXT NOT NULL REFERENCES portrait_catalog(id),
            updated_at BLOB NOT NULL CHECK(typeof(updated_at)='integer')
        )""",
    ):
        c.execute(statement)
    # Schema 20: one successful server analysis
    # per account and replay identity; the primary key also indexes account reads.
    c.execute("""CREATE TABLE IF NOT EXISTS replay_analysis_completions (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        category TEXT NOT NULL, game_id TEXT NOT NULL,
        PRIMARY KEY(account_id,category,game_id)
    )""")
    # Schema 23 is additive; it does not reset accounts, games or training data.
    migrate_leagues(c)
    for table in APPEND_ONLY:
        for action in ("update", "delete"):
            c.execute(append_only_trigger_sql(table, action, if_not_exists=True))
    # Schema 16: account-owned same-device local 1v1 games share the account-game
    # engine, so they live in `games` beside single-player records. A dedicated
    # category keeps them out of single-player/vs-AI statistics and gives them
    # their own history category. Existing rows default to the single-player
    # category, so historical records keep their meaning and are never rewritten.
    if c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='games'").fetchone():
        local_columns = {row[1] for row in c.execute("PRAGMA table_info(games)")}
        if "category" not in local_columns:
            c.execute(
                "ALTER TABLE games ADD COLUMN category TEXT NOT NULL "
                "DEFAULT 'account-single-player'"
            )
        c.execute(
            "CREATE INDEX IF NOT EXISTS games_category_owner "
            "ON games(category,owner_account_id,created_at DESC)"
        )
    # Import locally: the catalog content belongs to `progression`, which must not
    # join the import graph of every `Store` user.
    from .progression import seed_catalog

    seed_catalog(c)
    user_version = c.execute("PRAGMA user_version").fetchone()[0]
    if user_version < 21:
        from .progression import reconcile_legacy_achievements

        reconcile_legacy_achievements(c, int(time.time() * 1_000_000))
    if user_version < 24:
        # A one-time, ledger-derived backfill for installations that already
        # recorded league results before league achievements existed. It never
        # derives progression from final standings alone.
        from .progression import reconstruct_league_achievements

        reconstruct_league_achievements(c, int(time.time() * 1_000_000))


def retain_online_on_restore(live: sqlite3.Connection, restored: sqlite3.Connection) -> None:
    """Stopped writers only: retain live authority, then pause timeout processing.

    This operates on the disposable restore candidate, never rewrites live audit
    history, and refuses an older/incompatible online schema before root cutover.
    """
    live_version = live.execute("PRAGMA user_version").fetchone()[0]
    copy_version = restored.execute("PRAGMA user_version").fetchone()[0]
    if max(live_version, copy_version) < 10:
        return
    if live_version != copy_version or live_version != SCHEMA_VERSION:
        raise ValueError("Online schema changed; manual recovery is required")
    columns = {}
    for table in ONLINE_TABLES:
        before = [r[1] for r in live.execute(f"PRAGMA table_info({table})")]
        after = [r[1] for r in restored.execute(f"PRAGMA table_info({table})")]
        if not before or before != after:
            raise ValueError("Online schema changed; manual recovery is required")
        columns[table] = before
    # Audit immutability applies to normal operation. Only this stopped-writer
    # restore-candidate copy replaces rows, reinstating the guards before commit.
    for table in APPEND_ONLY:
        for action in ("update", "delete"):
            restored.execute(f"DROP TRIGGER IF EXISTS {table}_{action}_immutable")
    for table in reversed(ONLINE_TABLES):
        restored.execute(f"DELETE FROM {table}")
    for table in ONLINE_TABLES:
        restored.executemany(
            f"INSERT INTO {table} VALUES({','.join('?' for _ in columns[table])})",
            live.execute(f"SELECT * FROM {table}").fetchall(),
        )
    pause_online_after_restore(
        restored, "Live online state retained; timeout finalization paused after restore."
    )
    migrate_online(restored)
    # Optional observability is not authoritative game state. Older schema-10
    # snapshots lack this table; initialize it above and retain live counters when
    # available rather than rejecting an otherwise compatible recovery.
    if live.execute("SELECT 1 FROM sqlite_master WHERE name='online_creation_metrics'").fetchone():
        for row in live.execute(
            "SELECT denials,last_denied_at,last_logged_at,reason FROM online_creation_metrics"
        ):
            restored.execute(
                "UPDATE online_creation_metrics SET denials=?,last_denied_at=?,last_logged_at=? WHERE reason=?",
                tuple(row),
            )


def pause_online_after_restore(restored: sqlite3.Connection, note: str) -> None:
    version = restored.execute("PRAGMA user_version").fetchone()[0]
    if version < 10:
        return
    if version != SCHEMA_VERSION:
        raise ValueError("Online schema changed; manual recovery is required")
    gate = restored.execute(
        "SELECT version,updated_at FROM online_timeout_gate WHERE id=1"
    ).fetchone()
    if gate is None:
        raise ValueError("Online timeout state is missing; manual recovery is required")
    latest = restored.execute("SELECT COALESCE(MAX(updated_at),0) FROM online_games").fetchone()[0]
    at = max(time.time_ns() // 1000, gate[1], latest)
    restored.execute(
        "UPDATE online_timeout_gate SET enabled=0,version=version+1,updated_at=? WHERE id=1", (at,)
    )
    restored.execute(
        "INSERT INTO online_gate_audit VALUES(?,0,?,NULL,'restore',?)",
        (gate[0] + 1, at, note),
    )
