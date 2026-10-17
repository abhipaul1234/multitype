/**
 * practiceStats.ts
 * Pure helpers that turn the keystroke log recorded by PracticeEngine into the per-second series
 * and summary numbers shown on the Practice result screen. No React, no engine internals.
 */

/** One keystroke that changed the typed / correct totals (cumulative values after the keystroke). */
export interface KeyEvent {
  /** Seconds since the first counted keystroke. */
  t: number;
  /** Cumulative characters typed (including errors). */
  total: number;
  /** Cumulative correct characters. */
  correct: number;
  /** Errors produced by this keystroke (a Space-skip can produce several). */
  errs: number;
}

export interface SeriesPoint {
  /** Second mark shown on the x axis (the final point may be fractional). */
  t: number;
  /** Cumulative WPM up to this second (correct chars / 5 per minute). */
  wpm: number;
  /** Cumulative raw WPM (all typed chars / 5 per minute). */
  raw: number;
  /** Instantaneous speed during this second (chars typed in it, as WPM). */
  burst: number;
  /** Errors made during this second. */
  errors: number;
}

export interface PracticeResultData {
  wpm: number;
  accuracy: number;
  raw: number;
  consistency: number;
  time: number;
  correct: number;
  incorrect: number;
  testType: string;
  testDetail: string;
  series: SeriesPoint[];
  /** Monkeytype-style extras (see practice/mtStats.ts). Optional so older callers keep working. */
  extra?: number;
  missed?: number;
  /** Unrounded values for tooltips: wpm / raw with 2 decimals, accuracy with 2 decimals. */
  exact?: { wpm: number; raw: number; acc: number; consistency: number; keyConsistency: number; time: number };
  /** Keystrokes behind the accuracy: correct / incorrect inputs. */
  keystrokes?: { correct: number; incorrect: number };
  /** Share of the test with no typing at all, in percent. */
  afkPercent?: number;
}

/** Cumulative totals at time `t` (last event at or before it). */
function totalsAt(events: KeyEvent[], t: number): { total: number; correct: number } {
  let total = 0;
  let correct = 0;
  for (const e of events) {
    if (e.t > t + 1e-9) break;
    total = e.total;
    correct = e.correct;
  }
  return { total, correct };
}

export function buildSeries(events: KeyEvent[], totalSeconds: number): SeriesPoint[] {
  if (totalSeconds <= 0) return [];
  const points: SeriesPoint[] = [];
  const buckets = Math.ceil(totalSeconds - 1e-9);
  let prevT = 0;
  let prevTotal = 0;
  for (let s = 1; s <= buckets; s++) {
    const t = Math.min(s, totalSeconds);
    const span = t - prevT;
    if (span <= 0) continue;
    const { total, correct } = totalsAt(events, t);
    let errors = 0;
    for (const e of events) {
      if (e.t > prevT + 1e-9 && e.t <= t + 1e-9) errors += e.errs;
    }
    points.push({
      t,
      wpm: correct / 5 / (t / 60),
      raw: total / 5 / (t / 60),
      burst: Math.max(0, ((total - prevTotal) / 5) * (60 / span)),
      errors,
    });
    prevT = t;
    prevTotal = total;
  }
  return points;
}

/**
 * Consistency 0-100 from the per-second raw speeds: 100 means perfectly even typing.
 * Same shape of formula Monkeytype uses: 100 * (1 - tanh(cov + cov^3/3 + cov^5/5)), cov = sd / mean.
 */
export function consistencyOf(values: number[]): number {
  if (values.length < 2) return values.length === 1 && values[0] > 0 ? 100 : 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean <= 0) return 0;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  const cov = Math.sqrt(variance) / mean;
  const x = cov + cov ** 3 / 3 + cov ** 5 / 5;
  return Math.round(100 * (1 - Math.tanh(x)));
}
