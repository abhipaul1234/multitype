/**
 * typingUtils.ts
 * Pure utility functions for the KeyFury typing engine.
 * Reusable by practice, 1v1, and future multiplayer pages.
 */

// ─── Passage Loading ────────────────────────────────────────────────────────

/**
 * Fetch and parse public/passages/passages.txt.
 * Passages are separated by markers like "--- PASSAGE 01 ---".
 * Returns an array of trimmed passage strings.
 */
export async function fetchPassages(): Promise<string[]> {
  const response = await fetch('/passages/passages.txt');
  if (!response.ok) {
    throw new Error(`Failed to load passages (HTTP ${response.status})`);
  }
  const raw = await response.text();
  return parsePassages(raw);
}

/**
 * Parse raw passage text into individual passage strings.
 * Splits on lines matching the pattern "--- PASSAGE XX ---".
 */
export function parsePassages(raw: string): string[] {
  const segments = raw.split(/^---\s*PASSAGE\s+\d+\s*---$/m);
  return segments
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Pick a random passage from an array of passages.
 */
export function pickRandomPassage(passages: string[]): string {
  if (passages.length === 0) return '';
  const idx = Math.floor(Math.random() * passages.length);
  return passages[idx];
}

/**
 * Get a specific passage by its database key (e.g., 'PASSAGE 01').
 */
export function getPassageByKey(passages: string[], key: string): string {
  if (passages.length === 0) return '';
  const match = key.match(/PASSAGE\s+(\d+)/);
  if (match) {
    const idx = parseInt(match[1], 10) - 1;
    if (idx >= 0 && idx < passages.length) {
      return passages[idx];
    }
  }
  return passages[0]; // fallback
}

// ─── Statistics ──────────────────────────────────────────────────────────────

/**
 * Calculate Words Per Minute.
 * WPM = (correct characters typed / 5) / elapsed minutes
 * Standard definition: 5 chars = 1 word.
 */
export function calcWpm(correctChars: number, elapsedSeconds: number): number {
  if (elapsedSeconds <= 0) return 0;
  const minutes = elapsedSeconds / 60;
  return Math.round(correctChars / 5 / minutes);
}

/**
 * Calculate accuracy as a percentage.
 * accuracy = (correct chars / total chars typed) * 100
 */
export function calcAccuracy(correctChars: number, totalTyped: number): number {
  if (totalTyped === 0) return 100;
  return Math.round((correctChars / totalTyped) * 100);
}

/**
 * Calculate progress through the passage (0–100).
 */
export function calcProgress(position: number, total: number): number {
  if (total === 0) return 0;
  return Math.min(100, Math.round((position / total) * 100));
}

// ─── Shared Types (consumed by multiplayer layer later) ──────────────────────

export interface TypingSnapshot {
  /** Current cursor position in the passage */
  position: number;
  /** Total characters typed (including errors) */
  totalTyped: number;
  /** Correct characters typed */
  correctChars: number;
  /** Live WPM */
  wpm: number;
  /** Live accuracy 0-100 */
  accuracy: number;
  /** Elapsed seconds since first keystroke */
  elapsedSeconds: number;
  /** Progress 0-100 */
  progress: number;
  /** Whether the test has completed */
  finished: boolean;
}
