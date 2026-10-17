/**
 * mtEngine.ts — word-based typing engine for the Practice page (framework free, no DOM).
 *
 * Behaviour follows the Monkeytype input model so that the same keystrokes give the same score:
 *  - the text is a list of words; each target word carries a trailing space (the last word has none)
 *  - Space commits the word. Pressed in the middle of a word it is an INCORRECT keystroke and the rest of the word is missed
 *  - a leading Space (empty input) is ignored; extra letters can be typed past the end of a word (max word length + 20)
 *  - Backspace deletes a letter; on an empty input it returns to the previous word, but only if that word was NOT typed
 *    correctly and is still on screen (view.canReturnTo); Ctrl/Alt+Backspace clears the word
 *  - every input is appended to an event log (mtStats.ts computes all numbers from it)
 *  - the clock starts with the first accepted keystroke and is drift corrected: tick n fires at start + n * 1000 ms
 *
 * The engine knows nothing about React or the DOM; the view subscribes through the `hooks` object.
 */
import { calculateWpm, getChars, type InputEventData, type MtEvent, type MtEventLog } from './mtStats';

/** Physical keys that count as keypresses for key spacing / AFK (the reference's keysToTrack). */
const TRACKED_CODES = new Set<string>([
  'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadDecimal', 'NumpadEqual', 'NumpadDivide',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0',
  'Minus', 'Equal', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP',
  'BracketLeft', 'BracketRight', 'Backslash', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL',
  'Semicolon', 'Quote', 'IntlBackslash', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM',
  'Comma', 'Period', 'Slash', 'Space', 'Enter', 'Tab', 'NoCode',
]);

export interface MtHooks {
  /** A letter was typed or deleted in the active word. `input` has any trailing commit space removed. */
  onInput?: (info: { wordIndex: number; input: string; kind: 'insert' | 'delete' }) => void;
  /** The active word changed (forward on commit, back on Backspace). `committedWordIndex` / `committedCorrect` set going forward. */
  onWordChange?: (info: {
    direction: 'forward' | 'back';
    from: number;
    to: number;
    input: string;
    committedCorrect?: boolean;
  }) => void;
  onStart?: () => void;
  /** Whole seconds elapsed on the (drift corrected) clock. */
  onTick?: (secondsElapsed: number) => void;
  onFinish?: (log: MtEventLog) => void;
  /** Whether the previous word is still rendered (lines that scrolled away cannot be returned to). */
  canReturnTo?: (wordIndex: number) => boolean;
}

export type MtPhase = 'idle' | 'running' | 'finished';

const isSpace = (c: string): boolean => c === ' ' || c === ' ' || c === '　';

export class MtEngine {
  private words: string[] = []; // target words WITH commit space (last word without)
  private committed: string[] = []; // input of each committed word (with its trailing space)
  private activeWordIndex = 0;
  private input = '';
  private phase: MtPhase = 'idle';

  private keydowns: Array<{ ms: number; code: string }> = [];
  private inputs: Array<{ ms: number; data: InputEventData }> = [];
  private startMs: number | null = null;
  private startDate = 0;
  private endMs: number | null = null;

  private timeout: ReturnType<typeof setTimeout> | null = null;
  private emittedTicks = 0;
  /** Keystroke tallies behind the accuracy (kept incrementally for cheap live stats). */
  private keysCorrect = 0;
  private keysIncorrect = 0;
  /** The test ended because the last word was typed (not because the clock ran out). */
  private finishedByText = false;

  constructor(
    private hooks: MtHooks = {},
    private cfg: { timed: boolean; limitSeconds: number } = { timed: true, limitSeconds: 30 },
  ) {}

  // ── setup ──────────────────────────────────────────────────────────────────
  /** `words` are the display words (no spaces). */
  load(words: string[], cfg?: { timed: boolean; limitSeconds: number }): void {
    this.stopClock();
    if (cfg) this.cfg = cfg;
    this.words = words.map((w, i) => (i === words.length - 1 ? w : `${w} `));
    this.committed = [];
    this.activeWordIndex = 0;
    this.input = '';
    this.phase = 'idle';
    this.keydowns = [];
    this.inputs = [];
    this.startMs = null;
    this.endMs = null;
    this.emittedTicks = 0;
    this.keysCorrect = 0;
    this.keysIncorrect = 0;
    this.finishedByText = false;
  }

  reset(): void {
    this.load(this.words.map((w, i) => (i === this.words.length - 1 ? w : w.slice(0, -1))));
  }

  setHooks(hooks: MtHooks): void {
    this.hooks = hooks;
  }

  getPhase(): MtPhase {
    return this.phase;
  }
  getActiveWordIndex(): number {
    return this.activeWordIndex;
  }
  getInput(): string {
    return this.input;
  }
  isStarted(): boolean {
    return this.startMs !== null;
  }
  getStartMs(): number | null {
    return this.startMs;
  }
  getTargetWords(): string[] {
    return this.words;
  }

  // ── keyboard entry point ───────────────────────────────────────────────────
  /** Returns true when the key was consumed (the caller should preventDefault). */
  handleKey(e: { key: string; code: string; repeat?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }): boolean {
    if (this.phase === 'finished') return false;
    if (e.repeat) return true;
    const now = performance.now();

    // log physical key presses (reference: onKeydown logs before any input handling)
    if (TRACKED_CODES.has(e.code) || e.code === '' || e.code === undefined) {
      this.keydowns.push({ ms: now, code: e.code || 'NoCode' });
    }

    if (e.metaKey) return false;
    if (e.key === 'Backspace') {
      this.onDelete(e.ctrlKey === true || e.altKey === true ? 'deleteWordBackward' : 'deleteContentBackward', now);
      return true;
    }
    if (e.ctrlKey || e.altKey) return false;
    if (e.key.length !== 1) return false; // Shift, Arrows, Tab, Enter... are not typed text
    this.onInsert(e.key, now);
    return true;
  }

  // ── insert ─────────────────────────────────────────────────────────────────
  private onInsert(rawData: string, now: number): void {
    const data = isSpace(rawData) ? ' ' : rawData;
    const currentWord = this.words[this.activeWordIndex] ?? '';
    const input = this.input;
    const lastWordIndex = this.words.length - 1;

    // onBeforeInsertText: a leading separator is ignored, words can only grow by 20 extra letters
    if (data === ' ' && input === '') return;
    const goingToNextWord = data === ' ';
    if (input.length >= currentWord.length + 20 && !goingToNextWord) return;

    if (this.phase === 'idle') this.start(now);

    const correct = currentWord[input.length] === data;
    if (correct) this.keysCorrect++;
    else this.keysIncorrect++;
    const newInput = input + data;
    this.input = newInput;

    this.inputs.push({
      ms: now,
      data: {
        inputType: 'insertText',
        data,
        correct,
        wordIndex: this.activeWordIndex,
        charIndex: input.length,
        inputValue: newInput,
        commitsWord: goingToNextWord ? true : undefined,
        lastWord: this.activeWordIndex === lastWordIndex ? true : undefined,
      },
    });

    const wordIndex = this.activeWordIndex;
    this.hooks.onInput?.({ wordIndex, input: goingToNextWord ? newInput.replace(/ $/, '') : newInput, kind: 'insert' });

    if (goingToNextWord) {
      this.committed[wordIndex] = newInput;
      if (wordIndex < lastWordIndex) {
        this.activeWordIndex = wordIndex + 1;
        this.input = '';
        this.hooks.onWordChange?.({
          direction: 'forward',
          from: wordIndex,
          to: wordIndex + 1,
          input: '',
          committedCorrect: newInput === currentWord,
        });
      }
    }

    // checkIfFinished: all words are generated, the last word is typed correctly or committed
    const allWordsTyped = wordIndex >= lastWordIndex;
    if (allWordsTyped && (newInput === currentWord || goingToNextWord)) {
      this.finishedByText = true;
      this.finish(performance.now());
    }
  }

  // ── delete ─────────────────────────────────────────────────────────────────
  private onDelete(type: 'deleteContentBackward' | 'deleteWordBackward', now: number): void {
    if (this.phase !== 'running') return;
    const inputIsEmpty = this.input === '';

    if (inputIsEmpty) {
      const prev = this.activeWordIndex - 1;
      if (prev < 0) return;
      if (this.hooks.canReturnTo && !this.hooks.canReturnTo(prev)) return; // scrolled off screen
      const previousWordCorrect = this.committed[prev] === this.words[prev];
      if (previousWordCorrect) return; // a word typed correctly cannot be re-entered (confidence: off)

      const from = this.activeWordIndex;
      this.activeWordIndex = prev;
      const prevInput = this.committed[prev] ?? '';
      let restored: string;
      if (type === 'deleteWordBackward') restored = '';
      else restored = prevInput.endsWith(' ') ? prevInput.slice(0, -1) : prevInput;
      this.input = restored;
      this.inputs.push({
        ms: now,
        data: { inputType: type, wordIndex: prev, charIndex: restored.length, inputValue: restored },
      });
      this.hooks.onWordChange?.({ direction: 'back', from, to: prev, input: restored });
      this.hooks.onInput?.({ wordIndex: prev, input: restored, kind: 'delete' });
      return;
    }

    const before = this.input;
    const after = type === 'deleteWordBackward' ? '' : before.slice(0, -1);
    this.input = after;
    this.inputs.push({
      ms: now,
      data: { inputType: type, wordIndex: this.activeWordIndex, charIndex: before.length, inputValue: after },
    });
    this.hooks.onInput?.({ wordIndex: this.activeWordIndex, input: after, kind: 'delete' });
  }

  // ── clock ──────────────────────────────────────────────────────────────────
  private start(now: number): void {
    this.phase = 'running';
    this.startMs = now;
    this.startDate = Date.now();
    this.emittedTicks = 0;
    this.hooks.onStart?.();
    if (this.cfg.timed) this.scheduleNextTick();
  }

  /**
   * Multiplayer: start the clock at an agreed moment (the match's synchronised start, expressed on this page's
   * performance.now() timeline) instead of at the first keystroke. Ticks that are already due are caught up.
   * Everything else (input model, log, scoring) is identical to Practice.
   */
  beginAt(startPerfMs: number): void {
    if (this.phase !== 'idle') return;
    this.phase = 'running';
    this.startMs = startPerfMs;
    this.startDate = Date.now() - (performance.now() - startPerfMs);
    this.emittedTicks = 0;
    this.hooks.onStart?.();
    if (this.cfg.timed) {
      const now = performance.now();
      if (now >= startPerfMs + this.cfg.limitSeconds * 1000) this.finish(now);
      else this.fire(startPerfMs + 1000); // schedules the first tick, or catches up the ticks that are already due
    }
  }

  /** Live numbers for HUDs / broadcasts (cheap: tallies + one pass over the inputs). */
  getLive(now = performance.now()): {
    wpm: number;
    accuracy: number;
    progress: number;
    elapsedSeconds: number;
    totalTyped: number;
    correctChars: number;
  } {
    const start = this.startMs;
    const elapsed = start === null ? 0 : Math.max(0, (now - start) / 1000);
    let correctWord = 0;
    if (start !== null && this.inputs.length > 0) {
      const log: MtEventLog = {
        events: this.inputs.map((i) => ({ type: 'input', testMs: i.ms - start, data: i.data }) as MtEvent),
        context: { targetWords: this.words, timed: this.cfg.timed },
      };
      correctWord = getChars(log, true).correctWord;
    }
    const total = this.keysCorrect + this.keysIncorrect;
    return {
      wpm: Math.round(calculateWpm(correctWord, elapsed)),
      accuracy: total === 0 ? 100 : Math.floor((this.keysCorrect / total) * 100),
      progress: this.getProgress(),
      elapsedSeconds: Math.floor(elapsed),
      totalTyped: total,
      correctChars: correctWord,
    };
  }

  /** 0-100: share of the text that has been typed (committed words + the current word). 100 once the text is finished. */
  getProgress(): number {
    if (this.finishedByText) return 100;
    let done = 0;
    for (let i = 0; i < this.activeWordIndex; i++) done += (this.words[i] ?? '').length;
    done += Math.min(this.input.length, (this.words[this.activeWordIndex] ?? '').length);
    const total = this.words.reduce((a, w) => a + w.length, 0);
    return total === 0 ? 0 : Math.min(100, Math.round((done / total) * 100));
  }

  getKeystrokeTallies(): { correct: number; incorrect: number } {
    return { correct: this.keysCorrect, incorrect: this.keysIncorrect };
  }

  /** Self-adjusting: every tick is aimed at start + n * 1000 ms instead of "1 s after the previous tick". */
  private scheduleNextTick(): void {
    if (this.startMs === null) return;
    const expected = this.startMs + (this.emittedTicks + 1) * 1000;
    const delay = Math.max(0, expected - performance.now());
    this.timeout = setTimeout(() => this.fire(expected), delay);
  }

  private fire(expected: number): void {
    if (this.phase !== 'running' || this.startMs === null) return;
    const now = performance.now();
    if (now < expected) {
      // fired early: wait for the remainder
      this.timeout = setTimeout(() => this.fire(expected), expected - now);
      return;
    }
    // catch up ticks missed during a stall
    const ticksDue = Math.floor((now - this.startMs) / 1000);
    while (this.phase === 'running' && this.emittedTicks + 1 < ticksDue) this.step();
    if (this.phase === 'running') this.step();
    if (this.phase === 'running') this.scheduleNextTick();
  }

  private step(): void {
    this.emittedTicks++;
    this.hooks.onTick?.(this.emittedTicks);
    if (this.cfg.timed && this.emittedTicks >= this.cfg.limitSeconds) this.finish(performance.now());
  }

  private stopClock(): void {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
  }

  /** End the test now (time is up, or the text is finished). */
  finish(now: number): void {
    if (this.phase === 'finished') return;
    this.phase = 'finished';
    this.stopClock();
    this.endMs = now;
    this.hooks.onFinish?.(this.buildEventLog());
  }

  /** Abandon the running test without producing a result. */
  abort(): void {
    this.stopClock();
    this.phase = 'finished';
  }

  // ── event log ──────────────────────────────────────────────────────────────
  buildEventLog(): MtEventLog {
    const start = this.startMs ?? 0;
    const end = this.endMs;
    const events: Array<{ ms: number; rank: number; ev: MtEvent }> = [];

    // cleanupData(): keep only the last keydown before the start; drop everything after the end
    let lastPreStart: { ms: number; code: string } | undefined;
    for (const k of this.keydowns) {
      if (k.ms < start) lastPreStart = k;
      else break;
    }
    for (const k of this.keydowns) {
      if (k.ms < start && k !== lastPreStart) continue;
      if (end !== null && k.ms > end) continue;
      events.push({ ms: k.ms, rank: 1, ev: { type: 'keydown', testMs: 0, data: { code: k.code } } });
    }
    for (const i of this.inputs) {
      if (end !== null && i.ms > end) continue;
      events.push({ ms: i.ms, rank: 2, ev: { type: 'input', testMs: 0, data: i.data } });
    }
    events.push({ ms: start, rank: 3, ev: { type: 'timer', testMs: 0, data: { event: 'start', date: this.startDate } } });
    if (end !== null) {
      events.push({ ms: end, rank: 3, ev: { type: 'timer', testMs: 0, data: { event: 'end', date: Date.now() } } });
    }
    events.sort((a, b) => a.ms - b.ms || a.rank - b.rank);
    return {
      events: events.map(({ ms, ev }) => ({ ...ev, testMs: Math.round((ms - start) * 100) / 100 }) as MtEvent),
      context: { targetWords: this.words, timed: this.cfg.timed },
    };
  }
}
