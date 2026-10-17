/**
 * repetition.ts
 * Gradual repetition control for Free Will mode. Works on normalised word keys only: no grammar,
 * no meaning. It returns a factor in [0, 1] that multiplies the score. It cannot know intent.
 *
 * factor = clamp(1 - weightedRedundantWords / totalWords) * varietyFactor
 *
 * A word is "redundant" (weight 1) when it extends a pattern beyond a free allowance:
 *   1. consecutive identical words:       "cat cat cat cat"       (first 2 free, 3rd onward redundant)
 *   2. repeated word sequences (2-4 long): "cat dog cat dog cat dog" (first 2 repeats free)
 * Remaining occurrences count as partly redundant when a word is overused across the session:
 *   3. content words (not stop words) beyond max(4, 6% of all words) -> weight 0.5 each
 *   4. stop words (the, and, we...) beyond max(6, 15% of all words)  -> weight 0.25 each
 * Finally, overall variety: unique/sqrt(total) is compared with a target; below it the factor is
 * scaled down proportionally (only once there are >= 20 words).
 * Every threshold lives in REPETITION_CONFIG so it can be tuned.
 */

export const REPETITION_CONFIG = {
  freeRunLength: 2,
  maxPatternPeriod: 4,
  freePatternRepeats: 2,
  contentAllowanceMin: 4,
  contentAllowanceShare: 0.06,
  contentExcessWeight: 0.5,
  stopAllowanceMin: 6,
  stopAllowanceShare: 0.15,
  stopExcessWeight: 0.25,
  varietyMinWords: 20,
  /** unique words / sqrt(total words) at which variety stops mattering (natural prose is ~6-12). */
  varietyTarget: 4,
};

export type RepetitionConfig = typeof REPETITION_CONFIG;

/** Common grammatical words, treated more leniently than content words. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'a an the and or but nor so yet for of to in on at by with from as into onto over under about than then that this these those ' +
    'i me my mine we us our ours you your yours he him his she her hers it its they them their theirs ' +
    'is am are was were be been being do does did done have has had having will would can could shall should may might must ' +
    'not no yes if when while where which who whom whose what how why there here all any some each more most other such ' +
    "very just also too up out off over again once only own same both few it's i'm i've i'll i'd don't can't won't isn't " +
    "aren't wasn't weren't didn't doesn't haven't hasn't that's there's he's she's we're they're you're we've they've you've"
  ).split(/\s+/),
);

export interface RepetitionResult {
  /** 0..1 multiplier applied to the score. */
  factor: number;
  totalWords: number;
  uniqueWords: number;
  /** Words flagged by consecutive-run / repeated-sequence detection. */
  patternWords: number;
  /** Weighted excess from per-word overuse (already multiplied by the weights). */
  overuseWeight: number;
  /** 1 - weighted redundancy share, before variety. */
  redundancyFactor: number;
  varietyFactor: number;
  /** Most repeated words, most frequent first. */
  topRepeated: Array<{ word: string; count: number }>;
}

export function analyzeRepetition(keys: string[], cfg: RepetitionConfig = REPETITION_CONFIG): RepetitionResult {
  const n = keys.length;
  if (n === 0) {
    return { factor: 1, totalWords: 0, uniqueWords: 0, patternWords: 0, overuseWeight: 0, redundancyFactor: 1, varietyFactor: 1, topRepeated: [] };
  }

  // 1 + 2: consecutive runs and repeated sequences (a run is a sequence of period 1).
  const redundant = new Array<boolean>(n).fill(false);
  let i = 0;
  while (i < n) {
    let bestRed = 0;
    let bestLen = 0;
    let bestStart = 0;
    for (let p = 1; p <= cfg.maxPatternPeriod && i + 2 * p <= n; p++) {
      let k = 1;
      while (i + (k + 1) * p <= n) {
        let same = true;
        for (let j = 0; j < p; j++) {
          if (keys[i + j] !== keys[i + k * p + j]) {
            same = false;
            break;
          }
        }
        if (!same) break;
        k++;
      }
      const free = p === 1 ? cfg.freeRunLength : cfg.freePatternRepeats;
      if (k > free) {
        const red = (k - free) * p;
        if (red > bestRed) {
          bestRed = red;
          bestLen = k * p;
          bestStart = i + free * p;
        }
      }
    }
    if (bestRed > 0) {
      for (let j = bestStart; j < i + bestLen; j++) redundant[j] = true;
      i += bestLen;
    } else {
      i++;
    }
  }
  let patternWords = 0;
  for (const r of redundant) if (r) patternWords++;

  // 3 + 4: overuse across the session, counted on words not already flagged.
  const counts = new Map<string, number>();
  const all = new Map<string, number>();
  for (let j = 0; j < n; j++) {
    all.set(keys[j], (all.get(keys[j]) ?? 0) + 1);
    if (!redundant[j]) counts.set(keys[j], (counts.get(keys[j]) ?? 0) + 1);
  }
  let overuseWeight = 0;
  counts.forEach((c, w) => {
    if (STOP_WORDS.has(w)) {
      const allowed = Math.max(cfg.stopAllowanceMin, Math.ceil(cfg.stopAllowanceShare * n));
      if (c > allowed) overuseWeight += (c - allowed) * cfg.stopExcessWeight;
    } else {
      const allowed = Math.max(cfg.contentAllowanceMin, Math.ceil(cfg.contentAllowanceShare * n));
      if (c > allowed) overuseWeight += (c - allowed) * cfg.contentExcessWeight;
    }
  });

  const redundancyFactor = Math.max(0, Math.min(1, 1 - (patternWords + overuseWeight) / n));

  const uniqueWords = all.size;
  const varietyFactor =
    n >= cfg.varietyMinWords ? Math.min(1, uniqueWords / Math.sqrt(n) / cfg.varietyTarget) : 1;

  const topRepeated = Array.from(all.entries())
    .filter(([, c]) => c > 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([word, count]) => ({ word, count }));

  return {
    factor: redundancyFactor * varietyFactor,
    totalWords: n,
    uniqueWords,
    patternWords,
    overuseWeight,
    redundancyFactor,
    varietyFactor,
    topRepeated,
  };
}
