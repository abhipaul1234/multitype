'use client';

/**
 * MtTypingArea.tsx — React host for the Practice typing area.
 *
 * Owns an MtEngine (input model + event log + drift-corrected clock) and an MtView (imperative DOM, glide caret) and wires
 * them together. React never re-renders while typing: all per-keystroke work happens inside the engine/view.
 *
 * Keyboard capture is a document `keydown` listener (as the previous Practice page did); it ignores events from inputs and
 * textareas so other form fields are never affected.
 */

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { MtEngine } from './mtEngine';
import { MtView, MT_VIEW_CSS } from './mtView';
import type { MtEventLog } from './mtStats';

export interface MtTypingAreaApi {
  /** Start a fresh test with these display words. */
  load: (words: string[], cfg: { timed: boolean; limitSeconds: number }) => void;
  /** Stop everything (unmount / mode switch). */
  abort: () => void;
  /** Re-measure after layout changes. */
  refresh: () => void;
  /** Multiplayer: start the clock at an agreed moment (on this page's performance.now() timeline). */
  beginAt: (startPerfMs: number) => void;
  /** Live numbers (wpm, accuracy, progress...) for HUDs and broadcasts. */
  getLive: () => ReturnType<MtEngine['getLive']>;
}

interface Props {
  onStart: () => void;
  onTick: (secondsElapsed: number) => void;
  /** `progress` is 0-100 (100 when the whole text was typed). */
  onFinish: (log: MtEventLog, progress: number) => void;
  /** Mouse moved: the page chrome comes back (the caret blinks again). */
  onMouseMoved?: () => void;
}

const MtTypingArea = forwardRef<MtTypingAreaApi, Props>(function MtTypingArea(props, ref) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<MtEngine | null>(null);
  const viewRef = useRef<MtView | null>(null);
  const propsRef = useRef(props);
  /** The latest test handed in. Re-applied when the engine/view are re-created (React Strict Mode remounts effects). */
  const lastLoadRef = useRef<{ words: string[]; cfg: { timed: boolean; limitSeconds: number } } | null>(null);
  /** Multiplayer start moment of the loaded test (re-applied together with lastLoadRef). */
  const lastBeginRef = useRef<number | null>(null);
  propsRef.current = props;

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const view = new MtView(wrap, { caretDurationMs: 100 });
    viewRef.current = view;

    const engine = new MtEngine({
      onInput: ({ wordIndex, input }) => {
        view.renderWord(wordIndex, input);
        view.stopBlink();
        view.moveCaret(wordIndex, Array.from(input).length);
      },
      onWordChange: ({ direction, from, to, input, committedCorrect }) => {
        if (direction === 'forward' && committedCorrect === false) view.highlightBadWord(from);
        view.setCaretTarget(to, Array.from(input).length);
        view.setActiveWord(to, direction);
        view.moveCaret(to, Array.from(input).length);
      },
      onStart: () => propsRef.current.onStart(),
      onTick: (s) => propsRef.current.onTick(s),
      onFinish: (log) => {
        view.hideCaret();
        propsRef.current.onFinish(log, engineRef.current?.getProgress() ?? 0);
      },
      canReturnTo: (i) => view.isWordRendered(i),
    });
    engineRef.current = engine;

    if (lastLoadRef.current) {
      engine.load(lastLoadRef.current.words, lastLoadRef.current.cfg);
      view.setWords(lastLoadRef.current.words);
      view.setCaretTarget(0, 0);
      if (lastBeginRef.current !== null) engine.beginAt(lastBeginRef.current);
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      if (e.target instanceof HTMLElement && e.target.isContentEditable) return;
      // keep the page from scrolling / moving focus while typing
      if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'ArrowDown' || e.code === 'Tab') e.preventDefault();
      if (engine.handleKey(e)) e.preventDefault();
    };

    let lastX = -1;
    let lastY = -1;
    const onMouseMove = (e: MouseEvent) => {
      if (Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY) > 12) {
        if (engine.getPhase() === 'running') view.startBlink();
        propsRef.current.onMouseMoved?.();
      }
      lastX = e.clientX;
      lastY = e.clientY;
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousemove', onMouseMove);
    // fonts / layout may settle after first paint
    const settle = setTimeout(() => view.refresh(), 200);
    return () => {
      clearTimeout(settle);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousemove', onMouseMove);
      engine.abort();
      view.destroy();
      engineRef.current = null;
      viewRef.current = null;
    };
  }, []);

  useImperativeHandle(ref, () => ({
    load: (words, cfg) => {
      lastLoadRef.current = { words, cfg };
      lastBeginRef.current = null;
      const engine = engineRef.current;
      const view = viewRef.current;
      if (!engine || !view) return;
      engine.load(words, cfg);
      view.showCaret();
      view.startBlink();
      view.setWords(words);
      view.setCaretTarget(0, 0);
    },
    abort: () => engineRef.current?.abort(),
    beginAt: (startPerfMs) => {
      lastBeginRef.current = startPerfMs;
      engineRef.current?.beginAt(startPerfMs);
    },
    getLive: () =>
      engineRef.current?.getLive() ?? { wpm: 0, accuracy: 100, progress: 0, elapsedSeconds: 0, totalTyped: 0, correctChars: 0 },
    refresh: () => viewRef.current?.refresh(),
  }));

  return (
    <>
      <style>{MT_VIEW_CSS}</style>
      <div ref={wrapRef} className="mt-wrap" role="textbox" aria-readonly="true" aria-label="Typing passage" />
    </>
  );
});

export default MtTypingArea;
