export type TeamId = 'A' | 'B';
export type TeamStatus = 'waiting' | 'countdown' | 'active' | 'completed' | 'cancelled';

export interface TeamPlayer {
  id: string;
  team: TeamId;
  slot: number;
  display_name: string;
  is_guest: boolean;
  player_code: string | null;
  avatar_style?: string | null;
  avatar_seed?: string | null;
  is_host: boolean;
  ready: boolean;
  /** Seconds since Ready was pressed (null when not ready). Unlocks the emergency exit at 30. */
  ready_age?: number | null;
  forfeited: boolean;
  left_results: boolean;
  connected: boolean;
  final_wpm: number | null;
  final_accuracy: number | null;
  final_progress: number | null;
  final_score: number | null;
  finished: boolean;
  is_me: boolean;
}

export interface TeamSwap {
  id: string;
  requester_id: string;
  target_id: string;
  created_at: string;
}

export interface TeamMatch {
  id: string;
  room_code: string;
  mode: '2v2' | '1v2';
  identity_kind: 'registered' | 'guest';
  difficulty: 'easy' | 'hard';
  passage_key: string | null;
  text_seed: number | null;
  status: TeamStatus;
  duration_seconds: number;
  started_at: string | null;
  ended_at: string | null;
  winner_team: 'A' | 'B' | 'draw' | null;
  team_a_score: number | null;
  team_b_score: number | null;
  end_reason: 'completed' | 'forfeit' | 'timeout' | null;
  rematch_match_id: string | null;
  capacity: number;
  spectator_count?: number;
}

export interface TeamState {
  match: TeamMatch;
  players: TeamPlayer[];
  swaps: TeamSwap[];
  me: string | null;
  server_now: string;
}

export interface TeamSnapshot {
  player_id: string;
  wpm: number;
  accuracy: number;
  progress: number;
}

export const TEAM_NAME: Record<TeamId, string> = { A: 'Team A', B: 'Team B' };
