/**
 * textSources.ts
 * Where typing text comes from, for Practice and 1v1.
 *
 *  - Hard: the existing paragraph passages (public/passages/passages.txt), untouched.
 *  - Easy: lowercase random words drawn from public/datasets/wordfreq-en-25000-log.json,
 *    frequency-weighted, generated from an integer seed with a deterministic PRNG so that
 *    every client given the same seed renders exactly the same text.
 *
 * Dataset: "wordfreq-en-25000" by Adam Parrish, https://github.com/aparrish/wordfreq-en-25000,
 * licensed CC BY-SA 4.0. The words are filtered/subsetted here (an adaptation) — see
 * public/datasets/README-wordfreq-en-25000.md.
 */

import { fetchPassages, getPassageByKey } from './typingUtils';

export type Difficulty = 'easy' | 'hard';

export const WORDFREQ_ATTRIBUTION = {
  name: 'wordfreq-en-25000',
  author: 'Adam Parrish',
  url: 'https://github.com/aparrish/wordfreq-en-25000',
  license: 'CC BY-SA 4.0',
};

/** 60 s at 300 WPM is ~1500 characters; this leaves headroom for very fast typists. */
export const EASY_TEXT_LENGTH = 1500;

/** Selectable round lengths (seconds), used by Practice, 1v1 and team battles. */
export const DURATION_OPTIONS = [10, 15, 30, 60, 90, 120] as const;
export type DurationSeconds = (typeof DURATION_OPTIONS)[number];
/** Reference round length: the Easy text length (EASY_TEXT_LENGTH) is defined for it. Not the UI default. */
export const DEFAULT_DURATION: DurationSeconds = 60;
/** Default selection in Practice, 1v1, 2v2 and 1v2. */
export const DEFAULT_MATCH_DURATION: DurationSeconds = 30;
/** Default difficulty in Practice, 1v1, 2v2 and 1v2. */
export const DEFAULT_DIFFICULTY: Difficulty = 'easy';
/** Round lengths offered by Free Will (unchanged by the 10 s / 15 s additions). */
export const FREE_WILL_DURATION_OPTIONS = [30, 60, 90, 120] as const;

/** Easy text length scales with the round so long rounds do not run out of text (60 s keeps 1500). */
export function easyLengthFor(durationSeconds?: number | null): number {
  const d = durationSeconds && durationSeconds > 0 ? durationSeconds : DEFAULT_DURATION;
  // never shorter than 400 characters: a 10 s round at 350 WPM is ~290 characters
  return Math.max(400, Math.round(d * (EASY_TEXT_LENGTH / DEFAULT_DURATION)));
}

const DATASET_URL = '/datasets/wordfreq-en-25000-log.json';
const VOCAB_SIZE = 2000; // most common usable words
const FREQUENCY_DAMPING = 0.3; // weight = frequency^0.3: common words still dominate, but with real variety

// Two-letter words worth keeping; every other 1-2 letter token in the data is an
// abbreviation or fragment (mr, tv, uk, ii, ...).
const SHORT_WORD_WHITELIST = new Set([
  'a', 'i', 'of', 'to', 'in', 'is', 'it', 'on', 'be', 'as', 'at', 'he', 'by', 'my', 'an',
  'or', 'me', 'so', 'we', 'if', 'up', 'do', 'no', 'go', 'us', 'am', 'oh', 'hi',
]);
// Web-corpus noise and explicit words that should not show up in a typing game.
const EXCLUDED = new Set([
  'http', 'https', 'www', 'com', 'net', 'org', 'html', 'blog', 'email',
  'shit', 'fuck', 'fucking', 'fucked', 'bullshit', 'bitch', 'dick', 'sex', 'sexual', 'damn', 'suicide',
]);

export interface EasyVocab {
  words: string[];
  /** cumulative integer weights, same length as words */
  cumulative: number[];
  total: number;
}

let vocabPromise: Promise<EasyVocab> | null = null;

/** Parse the dataset ([[word, log10Frequency], ...], most frequent first). */
export function buildVocab(raw: unknown): EasyVocab {
  if (!Array.isArray(raw)) throw new Error('Unexpected word list format.');

  const words: string[] = [];
  const cumulative: number[] = [];
  let total = 0;

  for (const entry of raw) {
    if (words.length >= VOCAB_SIZE) break;
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number') continue;

    const word = entry[0];
    if (!/^[a-z]+$/.test(word)) continue;
    if (word.length < 3 && !SHORT_WORD_WHITELIST.has(word)) continue;
    if (EXCLUDED.has(word)) continue;

    // log10 frequency -> damped, integer weight (integers keep selection reproducible)
    const weight = Math.max(1, Math.round(Math.pow(10, entry[1] * FREQUENCY_DAMPING) * 1e6));
    total += weight;
    words.push(word);
    cumulative.push(total);
  }

  if (words.length < 100) throw new Error('Word list is too small to use.');
  return { words, cumulative, total };
}

export function loadEasyVocab(): Promise<EasyVocab> {
  if (!vocabPromise) {
    vocabPromise = fetch(DATASET_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load word list (HTTP ${res.status})`);
        return res.json();
      })
      .then(buildVocab)
      .catch((err) => {
        vocabPromise = null; // allow a retry
        throw err;
      });
  }
  return vocabPromise;
}

/** mulberry32: small, fast, integer-based PRNG (stable across browsers). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Easy text for a seed: lowercase words, single spaces, no punctuation,
 * about `length` characters. Same vocab + same seed => identical string everywhere.
 */
export function generateEasyText(vocab: EasyVocab, seed: number, length = EASY_TEXT_LENGTH): string {
  const rand = mulberry32(seed);
  const { words, cumulative, total } = vocab;

  const out: string[] = [];
  let chars = 0;
  let prev = -1;
  let prevPrev = -1;

  while (chars < length) {
    const r = Math.floor(rand() * total);
    // first cumulative weight greater than r
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] > r) hi = mid;
      else lo = mid + 1;
    }
    // no immediate repeats ("the the")
    if (lo === prev || lo === prevPrev) continue;

    out.push(words[lo]);
    chars += words[lo].length + 1;
    prevPrev = prev;
    prev = lo;
  }

  return out.join(' ');
}

export async function getEasyText(seed: number, length?: number): Promise<string> {
  const vocab = await loadEasyVocab();
  return generateEasyText(vocab, seed, length);
}

/** A fresh non-negative 31-bit integer seed (Practice; 1v1 seeds come from the database). */
export function randomSeed(): number {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] & 0x7fffffff;
  }
  return Math.floor(Math.random() * 0x7fffffff);
}

/**
 * Random Hard passage index that differs from the previous one whenever possible.
 */
export function pickPassageIndex(count: number, previous: number | null): number {
  if (count <= 0) return 0;
  if (count === 1) return 0;
  let idx = Math.floor(Math.random() * count);
  if (previous !== null && idx === previous) idx = (idx + 1 + Math.floor(Math.random() * (count - 1))) % count;
  return idx;
}

/**
 * The text of a 1v1 match, from its persisted identity:
 *  - easy: generated from the stored seed
 *  - hard: the stored passage key ("PASSAGE 01" ... "PASSAGE 10")
 */
export async function getMatchText(params: {
  difficulty?: string | null;
  passageKey?: string | null;
  textSeed?: number | null;
  durationSeconds?: number | null;
}): Promise<string> {
  if (params.difficulty === 'easy') {
    if (params.textSeed === null || params.textSeed === undefined) {
      throw new Error('This room has no text seed.');
    }
    return getEasyText(Number(params.textSeed), easyLengthFor(params.durationSeconds));
  }
  const passages = await fetchPassages();
  return getPassageByKey(passages, params.passageKey || 'PASSAGE 01');
}
