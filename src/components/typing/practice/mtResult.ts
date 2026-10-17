/**
 * mtResult.ts — turns an event log into the data the Practice result screen shows.
 *
 * Displayed values are rounded the way the reference formats them (utils/format.ts):
 *   wpm / raw / consistency -> Math.round, accuracy -> Math.floor, time -> Math.round(seconds)
 * and the exact values (2 decimals) are kept for tooltips.
 */
import { buildResult, getTimerBoundaries, roundTo2, type MtEventLog } from './mtStats';
import type { PracticeResultData, SeriesPoint } from '../practiceStats';

export function toPracticeResult(
  log: MtEventLog,
  meta: { testType: string; testDetail: string },
): PracticeResultData {
  const r = buildResult(log);
  const boundaries = getTimerBoundaries(log);

  // one point per timer boundary (1 s grid; a fractional tail boundary for non-timed tests), like the reference chart labels
  const series: SeriesPoint[] = boundaries.map((b, i) => ({
    t: i === boundaries.length - 1 && Math.abs(b - (i + 1) * 1000) > 100 ? roundTo2(b / 1000) : i + 1,
    wpm: r.chartData.wpm[i] ?? 0,
    raw: r.chartData.raw[i] ?? 0,
    burst: r.chartData.burst[i] ?? 0,
    errors: r.chartData.err[i] ?? 0,
  }));

  const afkPercent = roundTo2((r.afkDuration / r.testDuration) * 100 || 0);
  return {
    wpm: Math.round(r.wpm),
    accuracy: r.acc === 100 ? 100 : Math.floor(r.acc),
    raw: Math.round(r.rawWpm),
    consistency: Math.round(r.consistency),
    time: r.testDuration,
    correct: r.charStats[0],
    incorrect: r.charStats[1],
    extra: r.charStats[2],
    missed: r.charStats[3],
    testType: meta.testType,
    testDetail: meta.testDetail,
    series,
    exact: {
      wpm: r.wpm,
      raw: r.rawWpm,
      acc: r.acc,
      consistency: r.consistency,
      keyConsistency: r.keyConsistency,
      time: r.testDuration,
    },
    keystrokes: { correct: r.accCorrect, incorrect: r.accIncorrect },
    afkPercent,
  };
}
