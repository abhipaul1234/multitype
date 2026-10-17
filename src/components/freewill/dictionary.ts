/**
 * dictionary.ts
 * Offline spelling lookup for Free Will mode. The dictionary is the static file
 * public/datasets/scowl-en-70/words.txt (SCOWL / English Speller Database, see its README).
 * Lookup is a Set membership test: no network call per word.
 *
 * This module only decides "is this token a recognised English word?". It knows nothing
 * about grammar, meaning or repetition.
 */

export const DICTIONARY_URL = '/datasets/scowl-en-70/words.txt';

export type WordSet = ReadonlySet<string>;

let dictPromise: Promise<WordSet> | null = null;

/** Loads (once) and indexes the dictionary. Retries are allowed after a failure. */
export function loadDictionary(): Promise<WordSet> {
  if (!dictPromise) {
    dictPromise = fetch(DICTIONARY_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load dictionary (HTTP ${res.status})`);
        return res.text();
      })
      .then((text) => {
        const set = new Set(text.split('\n').filter(Boolean));
        if (set.size < 1000) throw new Error('Dictionary file looks incomplete.');
        return set as WordSet;
      })
      .catch((err) => {
        dictPromise = null;
        throw err;
      });
  }
  return dictPromise;
}

/** 'valid' = recognised; 'invalid' = possibly misspelled; 'ignored' = numbers / symbols only (neither). */
export type TokenKind = 'valid' | 'invalid' | 'ignored';

export interface ClassifiedToken {
  /** The token exactly as typed. */
  raw: string;
  /** Normalised key (lowercase, accents and outer punctuation removed, hyphen-joined); '' if ignored. */
  key: string;
  kind: TokenKind;
}

/**
 * Normalises one whitespace-delimited token.
 *  - case-insensitive, curly apostrophes become ', accents are removed
 *  - leading / trailing punctuation is stripped ("Hello," -> "hello", "(cat)" -> "cat")
 *  - hyphens, dashes and slashes split the token into parts that are checked separately
 *  - tokens containing digits, or no letters at all, are ignored (not counted as valid or invalid)
 * Returns the parts, or null when the token is ignored.
 */
export function normalizeParts(raw: string): string[] | null {
  const s = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ`´]/g, "'")
    .toLowerCase();
  if (/[0-9]/.test(s)) return null;
  if (!/[a-z]/.test(s)) return null;
  const parts = s
    .split(/[^a-z']+/)
    .map((p) => p.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
  return parts.length ? parts : null;
}

function partIsWord(part: string, dict: WordSet): boolean {
  if (dict.has(part)) return true;
  // Possessive of a recognised word ("Paul's"): the dictionary lists possessives only for some words.
  if (part.endsWith("'s") && dict.has(part.slice(0, -2))) return true;
  return false;
}

export function classifyToken(raw: string, dict: WordSet): ClassifiedToken {
  const parts = normalizeParts(raw);
  if (!parts) return { raw, key: '', kind: 'ignored' };
  const key = parts.join('-');
  // Single letters are only accepted as a part of a hyphenated word that also has a real word in it
  // ("e-mail", "t-shirt", "x-ray"); the dictionary itself contains only a, i, o.
  const hyphenated = parts.length > 1 && parts.some((p) => p.length > 1 && partIsWord(p, dict));
  const ok = parts.every((p) => partIsWord(p, dict) || (hyphenated && /^[a-z]$/.test(p)));
  return { raw, key, kind: ok ? 'valid' : 'invalid' };
}

/**
 * Splits typed text into word tokens. A word counts as completed only once whitespace follows it,
 * so the word currently being typed (or corrected) is never judged early. With `includeTrailing`
 * the last, unfinished token is returned too (callers normally leave it out).
 */
export function tokenize(text: string, includeTrailing = false): string[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!includeTrailing && tokens.length > 0 && !/\s$/.test(text)) tokens.pop();
  return tokens;
}
