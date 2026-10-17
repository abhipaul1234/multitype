/**
 * mtStats.ts — Practice scoring, a TypeScript port of the formulas used by Monkeytype (the standard open
 * typing-test scoring the product owner chose to match; permission obtained by the owner).
 *
 * Everything is derived from an EVENT LOG (every input keystroke + timer start/end), never from running counters:
 *
 *   wpm      = roundTo2( calculateWpm(correctWord, duration) )                         correctWord = chars of fully correct words
 *                                                                                      (+ partial credit for the last word of a timed test)
 *   raw      = roundTo2( calculateWpm(allCorrect + incorrect + extra, duration) )
 *   calculateWpm(chars, seconds) = chars / 5 / (seconds / 60)
 *   accuracy = correct keystrokes / (correct + incorrect keystrokes) * 100             (keystroke based: corrected mistakes still count)
 *   duration = timer "end" time, rounded: roundTo2(end / 1000) * 1000                  (so a 15 s test is ~15.01 s)
 *   consistency = roundTo2( kogasa( stdDev(burst per second) / mean(...) ) )
 *   kogasa(cov) = 100 * (1 - tanh(cov + cov^3 / 3 + cov^5 / 5))
 *
 * Per word, countChars(input, target, creditPartial) classifies characters (target includes the trailing space):
 *   equal char                       -> allCorrect (an equal space of a word that is NOT fully correct counts as extra)
 *   missing char (input too short)   -> missed (only when not creditPartial)
 *   char past the target / typed in place of the word-ending space -> extra
 *   anything else                    -> incorrect
 *
 * Ported from the reference's test/events/stats.ts, utils/strings.ts (countChars), utils/numbers.ts and
 * packages/util/src/numbers.ts. Korean/IME/zen/bail-out branches are not needed here and are omitted.
 */

// ── numbers ──────────────────────────────────────────────────────────────────
export function roundTo2(num: number): number {
  return Math.round((num + Number.EPSILON) * 100) / 100;
}
export function mean(array: number[]): number {
  if (array.length === 0) return 0;
  return array.reduce((a, b) => a + b, 0) / array.length;
}
export function stdDev(array: number[]): number {
  if (array.length === 0) return 0;
  const m = mean(array);
  return Math.sqrt(array.map((x) => Math.pow(x - m, 2)).reduce((a, b) => a + b, 0) / array.length);
}
export function kogasa(cov: number): number {
  return 100 * (1 - Math.tanh(cov + Math.pow(cov, 3) / 3 + Math.pow(cov, 5) / 5));
}
export function calculateWpm(charCount: number, durationSeconds: number): number {
  if (durationSeconds <= 0) return 0;
  return charCount / 5 / (durationSeconds / 60);
}

// ── event log types ──────────────────────────────────────────────────────────
export interface InputEventData {
  inputType: 'insertText' | 'deleteContentBackward' | 'deleteWordBackward';
  wordIndex: number;
  charIndex: number;
  /** The active word's input right after this event (before moving to the next word). */
  inputValue: string;
  data?: string;
  correct?: boolean;
  commitsWord?: true;
  lastWord?: true;
  /** Destination event of a Ctrl+Backspace that crossed back over a word with leftover content. */
  clearedNextWord?: true;
}
export type MtEvent =
  | { type: 'keydown'; testMs: number; data: { code: string } }
  | { type: 'input'; testMs: number; data: InputEventData }
  | { type: 'timer'; testMs: number; data: { event: 'start' | 'end' | 'step'; date?: number } };

export interface MtEventLog {
  events: MtEvent[];
  context: {
    /** Target words INCLUDING the trailing commit space (the last word has none). */
    targetWords: string[];
    /** Timed test (the clock ends it) vs passage test (finishing the text ends it). */
    timed: boolean;
  };
}

function isInput(e: MtEvent): e is Extract<MtEvent, { type: 'input' }> {
  return e.type === 'input';
}

// ── countChars ───────────────────────────────────────────────────────────────
export interface CharCounts {
  allCorrect: number;
  correctWord: number;
  incorrect: number;
  extra: number;
  missed: number;
}

export function countChars(inputWord: string, targetWord: string, creditPartial: boolean): CharCounts {
  let allCorrect = 0;
  let correctWord = 0;
  let incorrect = 0;
  let extra = 0;
  let missed = 0;

  const wordCorrect = inputWord === targetWord;
  const wordPartiallyCorrect = targetWord.startsWith(inputWord);

  for (let i = 0; i < Math.max(inputWord.length, targetWord.length); i++) {
    const inputChar = inputWord[i];
    const targetChar = targetWord[i];

    if (inputChar === targetChar) {
      if (targetChar === ' ' && !wordCorrect) {
        extra += 1;
      } else {
        allCorrect += 1;
      }
      if (wordCorrect || (creditPartial && wordPartiallyCorrect)) {
        correctWord += 1;
      }
    } else if (inputChar === undefined) {
      // missed char
      if (!creditPartial) missed += 1;
    } else if (
      targetChar === undefined ||
      (targetChar === ' ' && inputChar !== ' ' && !inputWord.includes(' '))
    ) {
      // extra char (past target, or typed in place of word-ending space)
      extra += 1;
    } else {
      incorrect += 1;
    }
  }
  return { allCorrect, correctWord, incorrect, extra, missed };
}

// ── per-word helpers ─────────────────────────────────────────────────────────
export function getEventsPerWord(events: MtEvent[], testMsLimit?: number): Map<number, MtEvent[]> {
  const map = new Map<number, MtEvent[]>();
  for (const event of events) {
    if (!isInput(event)) continue;
    if (testMsLimit !== undefined && event.testMs > testMsLimit) break;
    const list = map.get(event.data.wordIndex) ?? [];
    list.push(event);
    map.set(event.data.wordIndex, list);
  }
  return map;
}

/** The word's input as it was after its last event (an incorrect space on the last word is not counted at all). */
export function getInputFromEvents(events: MtEvent[]): string {
  let last: Extract<MtEvent, { type: 'input' }> | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e !== undefined && isInput(e)) {
      last = e;
      break;
    }
  }
  if (last === undefined) return '';
  const d = last.data;
  if (d.inputType === 'insertText' && d.data === ' ' && d.lastWord && d.commitsWord && !d.correct) {
    return d.inputValue.trimEnd();
  }
  return d.inputValue;
}

function countCharsForWordIndex(
  log: MtEventLog,
  wordIndex: number,
  wordEvents: MtEvent[],
  lastWord: boolean,
  countPartial: boolean,
): CharCounts {
  const simulatedInput = getInputFromEvents(wordEvents);
  const targetWord = log.context.targetWords[wordIndex] ?? simulatedInput;
  return countChars(simulatedInput, targetWord, lastWord && countPartial);
}

function inferActiveWordIndex(eventsPerWord: Map<number, MtEvent[]>): number {
  let maxWordIndex = -1;
  let lastWordEvents: MtEvent[] | undefined;
  for (const [k, wordEvents] of eventsPerWord) {
    if (getInputFromEvents(wordEvents).length > 0 && k > maxWordIndex) {
      maxWordIndex = k;
      lastWordEvents = wordEvents;
    }
  }
  if (lastWordEvents === undefined) return 0;
  const lastEvt = lastWordEvents[lastWordEvents.length - 1];
  // committed trailing space -> cursor advanced to the next word
  if (lastEvt !== undefined && isInput(lastEvt) && lastEvt.data.inputType === 'insertText' && lastEvt.data.data === ' ') {
    return maxWordIndex + 1;
  }
  return maxWordIndex;
}

export function getChars(log: MtEventLog, countPartialLastWord = false, testMs?: number): CharCounts {
  const eventsPerWord = getEventsPerWord(log.events, testMs);
  const lastWordIndex = inferActiveWordIndex(eventsPerWord);
  const countPartial = log.context.timed || countPartialLastWord;

  const acc: CharCounts = { allCorrect: 0, correctWord: 0, incorrect: 0, extra: 0, missed: 0 };
  for (const [wordIndex, wordEvents] of eventsPerWord) {
    const lastWord = wordIndex === lastWordIndex;
    const c = countCharsForWordIndex(log, wordIndex, wordEvents, lastWord, countPartial);
    acc.allCorrect += c.allCorrect;
    acc.correctWord += c.correctWord;
    acc.incorrect += c.incorrect;
    acc.extra += c.extra;
    acc.missed += c.missed;
    if (lastWord) break;
  }
  return acc;
}

export function getInputHistory(log: MtEventLog): string[] {
  const perWord = getEventsPerWord(log.events);
  const history: string[] = [];
  for (const [wordIndex, events] of perWord) {
    const lastEvent = events[events.length - 1];
    if (lastEvent === undefined) {
      history.push('');
      continue;
    }
    const previousWord = perWord.get(wordIndex - 1) ?? [];
    const abandoned = previousWord.some(
      (e) => e.testMs > lastEvent.testMs && isInput(e) && e.data.clearedNextWord === true,
    );
    history.push(abandoned ? '' : getInputFromEvents(events));
  }
  return history;
}

// ── accuracy ─────────────────────────────────────────────────────────────────
export function getAccuracy(log: MtEventLog, testMs?: number): { correct: number; incorrect: number; percentage: number } {
  let correct = 0;
  let incorrect = 0;
  for (const event of log.events) {
    if (testMs !== undefined && event.testMs > testMs) break;
    if (!isInput(event)) continue;
    if (event.data.correct === undefined) continue;
    if (event.data.correct) correct++;
    else incorrect++;
  }
  const total = correct + incorrect;
  return { correct, incorrect, percentage: total === 0 ? 0 : (correct / total) * 100 };
}

// ── time axis ────────────────────────────────────────────────────────────────
export function getTimerBoundaries(log: MtEventLog): number[] {
  let endMs: number | undefined;
  let tickCount = 0;
  for (const event of log.events) {
    if (event.type !== 'timer') continue;
    if (event.data.event === 'end') {
      endMs = event.testMs;
      tickCount = Math.floor(endMs / 1000);
    }
  }
  if (endMs === undefined) return [];
  const boundaries: number[] = [];
  for (let i = 1; i <= tickCount; i++) boundaries.push(i * 1000);
  // fractional tail boundary for non-timed tests with a .5s+ remainder
  if (!log.context.timed && Math.round(roundTo2(endMs / 1000) % 1) >= 0.5) boundaries.push(endMs);
  return boundaries;
}

export function getTestDurationMs(log: MtEventLog): number {
  let end: number | undefined;
  for (let i = log.events.length - 1; i >= 0; i--) {
    const e = log.events[i];
    if (e !== undefined && e.type === 'timer' && e.data.event === 'end') {
      end = e.testMs;
      break;
    }
  }
  if (end === undefined) return 0;
  return roundTo2(end / 1000) * 1000;
}

function countPerInterval(log: MtEventLog, predicate: (e: MtEvent) => boolean): { counts: number[]; boundaries: number[] } {
  const boundaries = getTimerBoundaries(log);
  const counts: number[] = [];
  let eventIndex = 0;
  for (const boundary of boundaries) {
    let count = 0;
    while (eventIndex < log.events.length) {
      const event = log.events[eventIndex];
      if (event === undefined) break;
      if (event.testMs > boundary) break;
      if (predicate(event)) count++;
      eventIndex++;
    }
    counts.push(count);
  }
  return { counts, boundaries };
}

export function getKeypressesPerSecond(log: MtEventLog): number[] {
  return countPerInterval(log, (e) => isInput(e) && e.data.inputType === 'insertText').counts;
}

export function getBurstHistory(log: MtEventLog): number[] {
  const { counts, boundaries } = countPerInterval(log, (e) => isInput(e) && e.data.inputType === 'insertText');
  let prevBoundary = 0;
  return counts.map((kps, i) => {
    const boundary = boundaries[i] as number;
    const intervalSeconds = (boundary - prevBoundary) / 1000;
    prevBoundary = boundary;
    return Math.round(calculateWpm(kps, intervalSeconds));
  });
}

export function getErrorCountHistory(log: MtEventLog): number[] {
  return countPerInterval(log, (e) => isInput(e) && e.data.inputType === 'insertText' && e.data.correct === false).counts;
}

export function getAfkDuration(log: MtEventLog): number {
  const { counts } = countPerInterval(log, (e) => e.type === 'keydown' || e.type === 'input');
  return counts.reduce((total, c) => total + (c === 0 ? 1 : 0), 0);
}

function historyOf(log: MtEventLog, valueOf: (c: CharCounts) => number): number[] {
  const boundaries = getTimerBoundaries(log);
  if (boundaries.length === 0) return [];

  const eventsPerWord = new Map<number, MtEvent[]>();
  const cachedIfLast = new Map<number, number>();
  const cachedIfNotLast = new Map<number, number>();
  const dirty = new Set<number>();
  const out: number[] = [];
  let eventIdx = 0;

  for (const boundary of boundaries) {
    while (eventIdx < log.events.length) {
      const event = log.events[eventIdx];
      if (event === undefined || event.testMs > boundary) break;
      if (isInput(event)) {
        const wi = event.data.wordIndex;
        let list = eventsPerWord.get(wi);
        if (list === undefined) {
          list = [];
          eventsPerWord.set(wi, list);
        }
        list.push(event);
        dirty.add(wi);
      }
      eventIdx++;
    }
    for (const wi of dirty) {
      const wordEvents = eventsPerWord.get(wi);
      if (wordEvents === undefined) continue;
      cachedIfNotLast.set(wi, valueOf(countCharsForWordIndex(log, wi, wordEvents, false, true)));
      cachedIfLast.set(wi, valueOf(countCharsForWordIndex(log, wi, wordEvents, true, true)));
    }
    dirty.clear();

    const lastWordIndex = inferActiveWordIndex(eventsPerWord);
    let total = 0;
    for (const wi of eventsPerWord.keys()) {
      if (wi === lastWordIndex) {
        total += cachedIfLast.get(wi) ?? 0;
        break;
      }
      total += cachedIfNotLast.get(wi) ?? 0;
    }
    out.push(Math.round(calculateWpm(total, boundary / 1000)));
  }
  return out;
}

export const getWpmHistory = (log: MtEventLog): number[] => historyOf(log, (c) => c.correctWord);
export const getRawHistory = (log: MtEventLog): number[] => historyOf(log, (c) => c.allCorrect + c.extra + c.incorrect);

export function getKeypressSpacing(log: MtEventLog): number[] {
  const spacings: number[] = [];
  let lastKeydownTime: number | undefined;
  for (const event of log.events) {
    if (event.type === 'keydown') {
      if (lastKeydownTime !== undefined) spacings.push(event.testMs - lastKeydownTime);
      // clamp to 0 so a pre-start keydown matches the start of the test
      lastKeydownTime = Math.max(0, event.testMs);
    }
  }
  return spacings;
}

// ── the final result ─────────────────────────────────────────────────────────
export interface MtResult {
  wpm: number;
  rawWpm: number;
  acc: number;
  /** correct / incorrect inputs behind `acc`. */
  accCorrect: number;
  accIncorrect: number;
  /** Characters of the final inputs that matched (equal chars, incl. the space of a correct word). */
  allCorrect: number;
  /** [correctWord, incorrect, extra, missed] */
  charStats: [number, number, number, number];
  charTotal: number;
  consistency: number;
  keyConsistency: number;
  wpmConsistency: number;
  /** Seconds, already rounded the Monkeytype way. */
  testDuration: number;
  afkDuration: number;
  chartData: { wpm: number[]; raw: number[]; burst: number[]; err: number[] };
}

export function buildResult(log: MtEventLog): MtResult {
  const chars = getChars(log);
  const duration = getTestDurationMs(log) / 1000;

  const burst = getBurstHistory(log);
  let consistency = roundTo2(kogasa(stdDev(burst) / mean(burst)));
  if (!consistency || isNaN(consistency)) consistency = 0;

  let keySpacing = getKeypressSpacing(log);
  if (keySpacing.length > 0) keySpacing = keySpacing.slice(0, keySpacing.length - 1);
  let keyConsistency = roundTo2(kogasa(stdDev(keySpacing) / mean(keySpacing)));
  if (!keyConsistency || isNaN(keyConsistency)) keyConsistency = 0;

  const wpmHistory = getWpmHistory(log);
  const wpmCons = roundTo2(kogasa(stdDev(wpmHistory) / mean(wpmHistory)));
  const wpmConsistency = isNaN(wpmCons) ? 0 : wpmCons;

  const acc = getAccuracy(log);
  return {
    wpm: roundTo2(calculateWpm(chars.correctWord, duration)),
    rawWpm: roundTo2(calculateWpm(chars.allCorrect + chars.incorrect + chars.extra, duration)),
    acc: roundTo2(acc.percentage),
    accCorrect: acc.correct,
    accIncorrect: acc.incorrect,
    allCorrect: chars.allCorrect,
    charStats: [chars.correctWord, chars.incorrect, chars.extra, chars.missed],
    charTotal: chars.allCorrect + chars.incorrect + chars.extra,
    consistency,
    keyConsistency,
    wpmConsistency,
    testDuration: duration,
    afkDuration: getAfkDuration(log),
    chartData: { wpm: wpmHistory, raw: getRawHistory(log), burst, err: getErrorCountHistory(log) },
  };
}
