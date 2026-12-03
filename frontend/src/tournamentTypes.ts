import type { Config, DeviceInfo, Model, Move, Side } from './types';

export type TournamentMode = 'round_robin' | 'fixed_roles';

export interface TournamentExecution {
  mode: 'auto' | 'sequential' | 'batched';
  concurrent_games: number;
  inference_batch_size: number;
  cpu_threads: number;
  search_workers: number;
  inference_backend: 'pytorch' | 'openvino';
  inference_device: string;
  inference_cache_mode: 'off' | 'exact';
}

export interface EffectiveTournamentExecution
  extends Omit<TournamentExecution, 'mode' | 'inference_backend' | 'inference_device'> {
  mode: 'sequential' | 'batched';
  strategy?:
    | 'sequential'
    | 'cooperative'
    | 'parallel_games'
    | 'cpu_actors'
    | 'shared_inference_actors';
  inference_backend?: TournamentExecution['inference_backend'] | null;
  inference_device?: string | null;
  inference_threads?: number;
  precision?: string | null;
  shared_time_limits: boolean;
}

export interface TournamentRunPerformance {
  active_games?: number;
  pending_games?: number;
  unfinished_games?: number;
  failed_games?: number;
  elapsed_seconds?: number;
  eta_seconds?: number | null;
  games_per_hour?: number;
  inference_batch_size_average?: number;
  neural_evaluations_per_second?: number;
  mean_inference_queue_seconds?: number;
  inference_cache_hit_rate?: number;
  execution?: EffectiveTournamentExecution;
}

export interface TournamentExecutor {
  id: string;
  name: string;
  status?: 'online' | 'offline';
  capabilities?: DeviceInfo;
}

export interface TournamentPlayer {
  name: string;
  rune?: string;
  agent_rune?: string;
  profile_id?: string;
  profile_name?: string;
  model_name?: string;
  model?: Model;
  variant_id?: string;
  config: Config;
}
export interface TournamentConfig {
  players: TournamentPlayer[];
  rulesets: string[];
  games: number;
  max_plies: number;
  seed: number;
  mode?: TournamentMode;
  randomize_start_positions?: boolean;
  execution?: TournamentExecution;
}
export interface TournamentDiagnostics {
  decisions: number;
  mean_completed_depth?: number | null;
  mean_decision_time?: number | null;
  mean_nodes?: number | null;
  mean_evaluations?: number | null;
  mean_simulations?: number | null;
  total_cutoffs?: number;
  transposition_cutoffs?: number;
  symmetry_moves_skipped?: number;
  depth_cap_reached_fraction?: number | null;
  /** Effective MCTS budget recorded by the participant's search settings. */
  configured_simulations?: number | null;
  /** Decisions where an MCTS simulation budget applied. */
  simulation_decisions?: number;
  /**
   * MCTS decisions that actually searched, excluding immediate winning moves.
   * Its presence marks a `budget_reached_fraction` that uses this denominator;
   * older records lack it and must not be reinterpreted.
   */
  eligible_simulation_decisions?: number;
  /**
   * Share of eligible decisions that completed the configured budget, or null
   * when no eligible search existed.
   */
  budget_reached_fraction?: number | null;
  /** Decisions stopped by the MCTS deadline, never inferred from a low count. */
  deadline_cutoffs?: number;
  deadline_cutoff_fraction?: number | null;
  /** Root moves that returned an immediate tactical win before searching. */
  immediate_win_shortcuts?: number;
}
export interface TournamentGame {
  game_index?: number;
  seed?: number;
  ruleset: string;
  winner: Side | 'draw' | null;
  outcome: 'completed' | 'truncated';
  reason: string;
  plies: number;
  moves: Move[];
  attacker_player: number;
  defender_player?: number;
  average_decision_time: number;
  total_decision_time: number;
  diagnostics?: { attackers?: TournamentDiagnostics; defenders?: TournamentDiagnostics };
  agent_plies?: number;
  opening_seed?: number;
  opening_version?: number;
  opening_plies?: number;
  opening_unique?: boolean;
}
export interface TournamentPerformance {
  wins: number;
  losses: number;
  draws: number;
  truncated: number;
  games: number;
  completed?: number;
  win_rate?: number | null;
  score_rate?: number | null;
}
export interface TournamentStanding extends TournamentPerformance {
  player: number;
  score: number;
  roles?: Record<Side, TournamentPerformance>;
  diagnostics?: TournamentDiagnostics;
}
export interface TournamentResult {
  scores: number[];
  standings: TournamentStanding[];
  by_ruleset: Record<
    string,
    {
      wins: number[];
      draws: number;
      truncated: number;
      games: number;
      standings?: TournamentStanding[];
    }
  >;
  games: TournamentGame[];
  truncated: number;
  average_game_length: number;
  average_decision_time: number;
}
export interface Tournament {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  created_at: string;
  ended_at?: string;
  config: TournamentConfig;
  progress: { completed_games: number; total_games: number };
  performance?: TournamentRunPerformance;
  executor?: { worker_id: string; worker_name: string; queued?: boolean; stopping?: boolean };
  /** Present on the collection endpoint; the match history is fetched separately. */
  summary?: boolean;
  mode?: TournamentMode;
  result?: TournamentResult;
  error?: string;
}
export interface TournamentReplay {
  validated: boolean;
  opening_plies?: number;
  opening_seed?: number | null;
  states: {
    ruleset: string;
    board: string[];
    turn: Side;
    ply: number;
    winner: Side | 'draw' | null;
    reason: string | null;
  }[];
}
