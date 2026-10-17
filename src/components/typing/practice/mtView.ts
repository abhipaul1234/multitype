/**
 * mtView.ts — imperative DOM view for the Practice typing area (no React state per character).
 *
 * Ported from the Monkeytype typing UI so the text *feels* the same:
 *  - words are `.mt-word` blocks of `<letter>` elements; a word is re-rendered only for the keystroke that changed it, batched
 *    per animation frame (requestDebouncedAnimationFrame): rapid typing never queues stale renders
 *  - wrong letters show the TARGET letter in red, extra letters are appended in dark red, a committed wrong word is underlined
 *  - ONE caret element that glides to the next letter: 100 ms, easing inOut(1.25) (anime.js: t<.5 ? x(2t)/2 : 1-x(2-2t)/2, x = t^1.25).
 *    A new keystroke during a glide starts the next glide from where the caret currently is, so it never jumps or stalls
 *  - a three line window: when the active word moves to a new line the lines above the one just finished are removed
 *    (instant, like the reference's default smoothLineScroll: off) and the caret glides up to the new line
 *
 * The caret blinks (smooth fade, 1 s) only while idle; any input stops the blinking (opacity 1), like the reference.
 */

export interface MtViewOptions {
  /** Caret glide duration in ms (reference smoothCaret "medium" = 100). */
  caretDurationMs?: number;
}

const CARET_COLOR = '#e2b714';

/** anime.js inOut(1.25): ease-in-out built from a power curve. */
export function inOutPower(power: number): (t: number) => number {
  const f = (x: number): number => Math.pow(x, power);
  return (t) => (t < 0.5 ? f(2 * t) / 2 : 1 - f(-2 * t + 2) / 2);
}
const caretEase = inOutPower(1.25);

export class MtView {
  private wrap: HTMLDivElement;
  private wordsEl: HTMLDivElement;
  private caretEl: HTMLDivElement;
  private words: string[] = [];
  private active = 0;
  private currentLine = 0;
  private pending = new Map<string, number>();
  private pendingInput = new Map<number, string>();
  private destroyed = false;

  // caret tween state
  private caretX = 0;
  private caretY = 0;
  private tween: { fromX: number; fromY: number; toX: number; toY: number; t0: number; dur: number } | null = null;
  private tweenRaf = 0;
  private caretReady = false;
  private duration: number;

  constructor(wrap: HTMLDivElement, opts: MtViewOptions = {}) {
    this.wrap = wrap;
    this.duration = opts.caretDurationMs ?? 100;
    this.wordsEl = document.createElement('div');
    this.wordsEl.className = 'mt-words';
    this.caretEl = document.createElement('div');
    this.caretEl.className = 'mt-caret mt-caret-blink';
    this.caretEl.setAttribute('aria-hidden', 'true');
    this.wrap.appendChild(this.caretEl);
    this.wrap.appendChild(this.wordsEl);
    window.addEventListener('resize', this.onResize);
  }

  destroy(): void {
    this.destroyed = true;
    window.removeEventListener('resize', this.onResize);
    for (const id of this.pending.values()) cancelAnimationFrame(id);
    this.pending.clear();
    cancelAnimationFrame(this.tweenRaf);
    this.wrap.replaceChildren();
  }

  private onResize = (): void => {
    this.centerActiveLine();
    this.updateWrapperHeight();
    this.placeCaret(true);
  };

  // ── requestDebouncedAnimationFrame ─────────────────────────────────────────
  private raf(id: string, cb: () => void): void {
    const old = this.pending.get(id);
    if (old !== undefined) cancelAnimationFrame(old);
    const handle = requestAnimationFrame(() => {
      this.pending.delete(id);
      if (!this.destroyed) cb();
    });
    this.pending.set(id, handle);
  }

  // ── building ───────────────────────────────────────────────────────────────
  /** `words` are display words (no trailing spaces). */
  setWords(words: string[]): void {
    this.words = words;
    this.active = 0;
    this.currentLine = 0;
    for (const id of this.pending.values()) cancelAnimationFrame(id);
    this.pending.clear();
    this.pendingInput.clear();
    this.wordsEl.style.marginTop = '0';
    let html = '';
    words.forEach((w, i) => {
      html += `<div class="mt-word" data-wordindex="${i}">`;
      for (const ch of Array.from(w)) html += `<letter>${escapeHtml(ch)}</letter>`;
      html += '</div>';
    });
    this.wordsEl.innerHTML = html;
    this.caretReady = false;
    this.markActive(0, true);
    this.raf('layout', () => {
      this.updateWrapperHeight();
      this.centerActiveLine();
      this.placeCaret(true);
    });
  }

  private word(i: number): HTMLElement | null {
    return this.wordsEl.querySelector(`.mt-word[data-wordindex="${i}"]`);
  }
  isWordRendered(i: number): boolean {
    return this.word(i) !== null;
  }
  /** Pending (not yet rendered) input of a word, so overflow checks can see it. */
  getPendingInput(i: number): string | undefined {
    return this.pendingInput.get(i);
  }

  // ── letters ────────────────────────────────────────────────────────────────
  /** Re-render one word for its current input (rAF-debounced per word). `input` has no trailing commit space. */
  renderWord(wordIndex: number, input: string): void {
    this.pendingInput.set(wordIndex, input);
    this.raf(`word.${wordIndex}`, () => {
      this.pendingInput.delete(wordIndex);
      const target = this.words[wordIndex];
      const el = this.word(wordIndex);
      if (target === undefined || el === null) return;
      const inputChars = Array.from(input);
      const targetChars = Array.from(target);
      let html = '';
      for (let i = 0; i < inputChars.length; i++) {
        const t = targetChars[i];
        if (t === inputChars[i]) {
          html += `<letter class="correct">${escapeHtml(t as string)}</letter>`;
        } else if (t === undefined) {
          html += `<letter class="incorrect extra">${escapeHtml(inputChars[i] === ' ' ? '_' : (inputChars[i] as string))}</letter>`;
        } else {
          html += `<letter class="incorrect">${escapeHtml(t)}</letter>`;
        }
      }
      for (let i = inputChars.length; i < targetChars.length; i++) html += `<letter>${escapeHtml(targetChars[i] as string)}</letter>`;
      el.innerHTML = html;
    });
  }

  /** A word was committed with mistakes: underline it. */
  highlightBadWord(wordIndex: number): void {
    this.raf(`bad.${wordIndex}`, () => this.word(wordIndex)?.classList.add('error'));
  }

  // ── active word, line jump ─────────────────────────────────────────────────
  private markActive(index: number, initial: boolean): void {
    this.active = index;
    const el = this.word(index);
    if (!el) return;
    el.classList.add('active');
    el.classList.remove('error', 'typed');
    void initial;
  }

  /** Mirrors updateActiveElement + lineJump. */
  setActiveWord(index: number, direction: 'forward' | 'back'): void {
    this.raf('active', () => {
      const previous = this.wordsEl.querySelector('.mt-word.active') as HTMLElement | null;
      let previousTop: number | null = null;
      if (previous) {
        if (direction === 'forward') previous.classList.add('typed');
        previous.classList.remove('active');
        previousTop = previous.offsetTop;
      }
      this.markActive(index, false);
      const el = this.word(index);
      if (el && previousTop !== null && el.offsetTop > previousTop) this.lineJump(previousTop);
      // several lines passed between two frames (page was in the background): catch up in one go
      if (el && el.offsetTop > this.wrap.clientHeight - el.offsetHeight) this.centerActiveLine();
      this.placeCaret(false);
    });
  }

  private lineJump(currentTop: number, force = false): void {
    if (this.currentLine > 0 || force) {
      const activeEl = this.word(this.active);
      if (!activeEl) return;
      const children = Array.from(this.wordsEl.children) as HTMLElement[];
      const activeIdx = children.indexOf(activeEl);
      let lastToRemove: number | undefined;
      for (let i = activeIdx - 1; i >= 0; i--) {
        const child = children[i] as HTMLElement;
        if (Math.floor(child.offsetTop) < currentTop) {
          lastToRemove = i;
          break;
        }
      }
      if (lastToRemove === undefined) {
        this.currentLine++;
        this.updateWrapperHeight();
        return;
      }
      for (let i = lastToRemove; i >= 0; i--) {
        const child = children[i];
        if (child && child.isConnected) child.remove();
      }
    }
    this.currentLine++;
    this.updateWrapperHeight();
  }

  /** On load / resize: if the active word is not on the first line, drop the lines above the previous one. */
  private centerActiveLine(): void {
    const activeEl = this.word(this.active);
    if (!activeEl) return;
    const currentTop = activeEl.offsetTop;
    let previousLineTop = currentTop;
    for (let i = this.active - 1; i >= 0; i--) {
      const w = this.word(i);
      if (!w) break;
      previousLineTop = w.offsetTop;
      if (previousLineTop < currentTop) {
        this.lineJump(previousLineTop, true);
        return;
      }
    }
  }

  /** Height of three lines (first three distinct tops, margins included), exactly like updateWordsWrapperHeight. */
  private updateWrapperHeight(): void {
    const first = this.wordsEl.querySelector('.mt-word') as HTMLElement | null;
    if (!first) return;
    const cs = getComputedStyle(first);
    const margin = parseInt(cs.marginTop) + parseInt(cs.marginBottom);
    const els = Array.from(this.wordsEl.querySelectorAll('.mt-word')) as HTMLElement[];
    let lines = 0;
    let lastTop = 0;
    let height = 0;
    for (const w of els) {
      const top = w.offsetTop;
      if (top > lastTop) {
        lines++;
        height += w.offsetHeight + margin;
        lastTop = top;
      }
      if (lines >= 3) break;
    }
    if (lines < 3 && lines > 0) height = height * (3 / lines);
    if (height > 0) this.wrap.style.height = `${height}px`;
  }

  // ── caret ──────────────────────────────────────────────────────────────────
  /** Glide the caret to (wordIndex, letterIndex). Position is computed in the next animation frame. */
  moveCaret(wordIndex: number, letterIndex: number, animate = true): void {
    this.raf('caret', () => this.goTo(wordIndex, letterIndex, animate));
  }
  private lastCaretTarget = { word: 0, letter: 0 };
  private placeCaret(noAnim: boolean): void {
    this.goTo(this.lastCaretTarget.word, this.lastCaretTarget.letter, !noAnim && this.caretReady);
  }
  /** Keep the (word, letter) target in sync before placeCaret() is used by line jumps. */
  setCaretTarget(wordIndex: number, letterIndex: number): void {
    this.lastCaretTarget = { word: wordIndex, letter: letterIndex };
  }

  private goTo(wordIndex: number, letterIndexIn: number, animate: boolean): void {
    this.lastCaretTarget = { word: wordIndex, letter: letterIndexIn };
    const word = this.word(wordIndex);
    if (!word) return;
    const letters = word.querySelectorAll('letter');
    if (letters.length === 0) return;
    const wordLen = Array.from(this.words[wordIndex] ?? '').length;

    // caret sits left of the target letter, but right of the last letter once the word is complete (or has extras)
    let letterIndex = letterIndexIn;
    let after = false;
    if (letterIndex >= wordLen) {
      after = true;
      letterIndex -= 1;
    }
    if (letterIndex < 0) letterIndex = 0;
    const letter = (letters[letterIndex] ?? letters[letters.length - 1]) as HTMLElement;

    const caretH = this.caretEl.offsetHeight;
    const caretW = this.caretEl.offsetWidth;
    let left = letter.offsetLeft + word.offsetLeft;
    if (after) left += letter.offsetWidth;
    const top = letter.offsetTop + word.offsetTop + (letter.offsetHeight - caretH) / 2;
    left -= caretW / 2; // centre the bar on the edge

    this.caretEl.style.opacity = '';
    if (!animate || !this.caretReady) {
      this.setCaret(left, top);
      this.caretReady = true;
      return;
    }
    this.glide(left, top);
  }

  private setCaret(x: number, y: number): void {
    cancelAnimationFrame(this.tweenRaf);
    this.tween = null;
    this.caretX = x;
    this.caretY = y;
    this.caretEl.style.transform = `translate(${x}px, ${y}px)`;
  }

  /** Start a glide from the caret's CURRENT visual position (like animating the current inline left/top). */
  private glide(toX: number, toY: number): void {
    const t = performance.now();
    // where is the caret right now (mid glide)?
    if (this.tween) {
      const p = Math.min(1, (t - this.tween.t0) / this.tween.dur);
      const e = caretEase(p);
      this.caretX = this.tween.fromX + (this.tween.toX - this.tween.fromX) * e;
      this.caretY = this.tween.fromY + (this.tween.toY - this.tween.fromY) * e;
    }
    if (Math.abs(toX - this.caretX) < 0.01 && Math.abs(toY - this.caretY) < 0.01) {
      this.setCaret(toX, toY);
      return;
    }
    this.tween = { fromX: this.caretX, fromY: this.caretY, toX, toY, t0: t, dur: this.duration };
    cancelAnimationFrame(this.tweenRaf);
    const step = (now: number): void => {
      const tw = this.tween;
      if (!tw || this.destroyed) return;
      const p = Math.min(1, (now - tw.t0) / tw.dur);
      const e = caretEase(p);
      const x = tw.fromX + (tw.toX - tw.fromX) * e;
      const y = tw.fromY + (tw.toY - tw.fromY) * e;
      this.caretEl.style.transform = `translate(${x}px, ${y}px)`;
      if (p < 1) {
        this.tweenRaf = requestAnimationFrame(step);
      } else {
        this.caretX = tw.toX;
        this.caretY = tw.toY;
        this.tween = null;
      }
    };
    this.tweenRaf = requestAnimationFrame(step);
  }

  stopBlink(): void {
    this.caretEl.classList.remove('mt-caret-blink');
    this.caretEl.style.opacity = '1';
  }
  startBlink(): void {
    this.caretEl.classList.add('mt-caret-blink');
    this.caretEl.style.opacity = '';
  }
  hideCaret(): void {
    this.caretEl.style.display = 'none';
  }
  showCaret(): void {
    this.caretEl.style.display = '';
  }
  /** Re-measure and re-place (fonts loaded, container resized). */
  refresh(): void {
    this.updateWrapperHeight();
    this.placeCaret(true);
  }
  /** The caret's colour for external consumers. */
  static readonly caretColor = CARET_COLOR;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}

/** Stylesheet for the typing area (kept next to the view that needs it). */
export const MT_VIEW_CSS = `
.mt-wrap{position:relative;overflow:hidden;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:2rem;user-select:none}
.mt-words{display:flex;flex-wrap:wrap;width:100%;align-content:flex-start;padding-bottom:.5em}
.mt-word{position:relative;font-size:1em;line-height:1em;margin:.25em .3em;font-variant:no-common-ligatures;border-bottom:2px solid transparent}
.mt-word letter{display:inline-block;color:#646669;border-bottom:.05em solid transparent;white-space:pre}
.mt-word letter.correct{color:#d1d0c5}
.mt-word letter.incorrect{color:#ca4754}
.mt-word letter.incorrect.extra{color:#7e2a33}
.mt-word.error{border-bottom:2px solid #ca4754;text-shadow:1px 0 0 #323437,-1px 0 0 #323437,0 1px 0 #323437,1px 1px 0 #323437,-1px 1px 0 #323437}
.mt-caret{position:absolute;left:0;top:0;width:.1em;height:1.2em;background:${CARET_COLOR};border-radius:.5rem;pointer-events:none;transform-origin:top left;will-change:transform;z-index:1}
.mt-caret-blink{animation:mt-caret-flash 1s infinite}
@keyframes mt-caret-flash{0%,100%{opacity:0}50%{opacity:1}}
`;
