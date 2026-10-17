/**
 * mtMatch.ts — what a multiplayer client sends to the server and shows live.
 *
 * Multiplayer uses exactly the Practice scoring (mtStats.buildResult). The server receives the headline numbers AND the
 * raw tallies they were computed from, recomputes WPM and accuracy from the tallies with the same formulas
 * (supabase/migrations/20260907000021_practice_scoring.sql) and refuses a result whose numbers do not follow from its tallies.
 *
 *   wpm      = roundTo2( correct_word / 5 / (duration_ms / 60000) )
 *   accuracy = roundTo2( keys_correct * 100 / (keys_correct + keys_incorrect) )
 *
 * Elapsed-time semantics in multiplayer: the clock starts at the match's synchronised start (not at the first keystroke) and
 * ends when the round timer expires or the last word is typed; duration_ms is rounded like Practice (roundTo2(end/1000)*1000).
 */
import { buildResult, getTestDurationMs, type MtEventLog } from './mtStats';

export interface MatchStatsPayload {
  duration_ms: number;
  correct_word: number;
  all_correct: number;
  incorrect: number;
  extra: number;
  missed: number;
  keys_correct: number;
  keys_incorrect: number;
  /** Informational (not validated): raw WPM and consistency exactly as Practice shows them. */
  raw_wpm: number;
  consistency: number;
  key_consistency: number;
}

export interface MatchResultPayload {
  wpm: number;
  accuracy: number;
  progress: number;
  stats: MatchStatsPayload;
}

export function buildMatchPayload(log: MtEventLog, progress: number): MatchResultPayload {
  const r = buildResult(log);
  return {
    wpm: r.wpm,
    accuracy: r.acc,
    progress: Math.max(0, Math.min(100, Math.round(progress))),
    stats: {
      duration_ms: Math.round(getTestDurationMs(log)),
      correct_word: r.charStats[0],
      all_correct: r.allCorrect,
      incorrect: r.charStats[1],
      extra: r.charStats[2],
      missed: r.charStats[3],
      keys_correct: r.accCorrect,
      keys_incorrect: r.accIncorrect,
      raw_wpm: r.rawWpm,
      consistency: r.consistency,
      key_consistency: r.keyConsistency,
    },
  };
}
