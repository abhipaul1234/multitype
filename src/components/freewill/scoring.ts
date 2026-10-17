/**
 * scoring.ts
 * Free Will scoring. Deterministic and independent of the passage-based Practice scoring.
 *
 *   Final Score = Raw WPM x Valid-Word Rate x Repetition Factor
 *
 * Raw WPM        = (characters in the final text, trailing whitespace removed) / 5 / minutes elapsed.
 *                  Corrections lower it naturally because deleted characters are no longer in the text.
 *                  Pasted / bulk-inserted text never reaches the text (it is rejected on input).
 *                  Minutes elapsed = time since the first keystroke (the full duration when the timer ran out).
 * Valid-Word Rate = valid completed words / (valid + invalid completed words), in [0, 1].
 *                  A word is completed once whitespace follows it. The unfinished last word is not judged.
 *                  Tokens that are only numbers or symbols are ignored (neither valid nor invalid).
 *                  Hyphenated tokens are valid when every part is a word. 0 when no word was judged.
 * Repetition Factor = see repetition.ts, in [0, 1], computed over all completed, non-ignored words
 *                  (valid and invalid) so misspelled filler cannot dodge the repetition check.
 */

import { classifyToken, tokenize, type WordSet } from './dictionary';
import { analyzeRepetition, type RepetitionResult } from './repetition';

export interface FreeWillResult {
  score: number;
  rawWpm: number;
  validRate: number;
  repetitionFactor: number;
  characters: number;
  elapsedSeconds: number;
  completedWords: number;
  validWords: number;
  invalidWords: number;
  /** Distinct invalid tokens in the order first typed (lowercased key). */
  invalidList: string[];
  repetition: RepetitionResult;
}

export interface LiveWordStats {
  validWords: number;
  invalidWords: number;
  invalidList: string[];
  keys: string[];
}

/** Classifies the completed words of `text`. Cheap enough to run on every input. */
export function judgeWords(text: string, dict: WordSet): LiveWordStats {
  let validWords = 0;
  let invalidWords = 0;
  const invalidList: string[] = [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of tokenize(text)) {
    const t = classifyToken(raw, dict);
    if (t.kind === 'ignored') continue;
    keys.push(t.key);
    if (t.kind === 'valid') validWords++;
    else {
      invalidWords++;
      if (!seen.has(t.key)) {
        seen.add(t.key);
        invalidList.push(t.key);
      }
    }
  }
  return { validWords, invalidWords, invalidList, keys };
}

export function rawWpmOf(characters: number, elapsedSeconds: number): number {
  if (elapsedSeconds <= 0) return 0;
  return characters / 5 / (elapsedSeconds / 60);
}

export function computeFreeWillResult(text: string, elapsedSeconds: number, dict: WordSet): FreeWillResult {
  const characters = text.trimEnd().length;
  const { validWords, invalidWords, invalidList, keys } = judgeWords(text, dict);
  const completedWords = validWords + invalidWords;
  const validRate = completedWords > 0 ? validWords / completedWords : 0;
  const repetition = analyzeRepetition(keys);
  const rawWpm = rawWpmOf(characters, elapsedSeconds);
  const score = rawWpm * validRate * repetition.factor;
  return {
    score: Math.round(score * 100) / 100,
    rawWpm: Math.round(rawWpm * 100) / 100,
    validRate,
    repetitionFactor: repetition.factor,
    characters,
    elapsedSeconds,
    completedWords,
    validWords,
    invalidWords,
    invalidList,
    repetition,
  };
}
