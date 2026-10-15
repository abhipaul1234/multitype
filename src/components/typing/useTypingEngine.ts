/**
 * useTypingEngine.ts
 * High-performance typing engine using a pub/sub architecture.
 * Completely decouples high-frequency state (keystrokes, timers) from React re-renders.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { calcAccuracy, calcProgress, calcWpm, type TypingSnapshot } from './typingUtils';

export type TestPhase = 'idle' | 'running' | 'finished';

export interface TypingEngineStore {
  subscribeStats: (cb: (stats: TypingSnapshot) => void) => () => void;
  getStats: () => TypingSnapshot;
  
  subscribeChar: (idx: number, cb: (state: 'correct' | 'incorrect' | 'untyped') => void) => () => void;
  getCharState: (idx: number) => 'correct' | 'incorrect' | 'untyped';
  
  subscribeCursor: (cb: (position: number) => void) => () => void;
  getCursor: () => number;
}

export interface TypingEngineActions {
  onKey: (key: string) => void;
  reset: (passage: string) => void;
  forceFinish: () => void;
  getSnapshot: () => TypingSnapshot;
  startNow: (startTimeMs: number) => void;
}

export function useTypingEngine(
  passage: string,
  options?: {
    onFinish?: (snapshot: TypingSnapshot) => void;
    manualStartOnly?: boolean;
  },
): [{ phase: TestPhase; correctChars: number }, TypingEngineStore, TypingEngineActions] {
  // Only phase and correctChars (for the result screen) trigger host renders
  const [phase, setPhase] = useState<TestPhase>('idle');
  const [correctCharsFinished, setCorrectCharsFinished] = useState(0);

  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  // Mutable refs for everything else
  const passageRef = useRef(passage);
  const phaseRef = useRef<TestPhase>('idle');
  const startTimeRef = useRef<number | null>(null);
  const positionRef = useRef(0);
  const correctCharsRef = useRef(0);
  const totalTypedRef = useRef(0);
  const charStatesRef = useRef<Array<'correct' | 'incorrect' | 'untyped'>>([]);
  const statsIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Pub/Sub listeners
  const statsListeners = useRef(new Set<(stats: TypingSnapshot) => void>());
  const cursorListeners = useRef(new Set<(pos: number) => void>());
  const charListeners = useRef(new Map<number, Set<(s: 'correct' | 'incorrect' | 'untyped') => void>>());

  // ── Pub/Sub APIs ───────────────────────────────────────────────────────────
  const getSnapshot = useCallback((): TypingSnapshot => {
    const elapsed = startTimeRef.current ? (Date.now() - startTimeRef.current) / 1000 : 0;
    return {
      position: positionRef.current,
      totalTyped: totalTypedRef.current,
      correctChars: correctCharsRef.current,
      wpm: calcWpm(correctCharsRef.current, elapsed),
      accuracy: calcAccuracy(correctCharsRef.current, totalTypedRef.current),
      elapsedSeconds: Math.floor(elapsed),
      progress: calcProgress(positionRef.current, passageRef.current.length),
      finished: phaseRef.current === 'finished',
    };
  }, []);

  const store = useMemo<TypingEngineStore>(() => ({
    subscribeStats: (cb: (stats: TypingSnapshot) => void) => {
      statsListeners.current.add(cb);
      return () => statsListeners.current.delete(cb);
    },
    getStats: getSnapshot,
    
    subscribeChar: (idx: number, cb: (state: 'correct' | 'incorrect' | 'untyped') => void) => {
      let set = charListeners.current.get(idx);
      if (!set) {
        set = new Set();
        charListeners.current.set(idx, set);
      }
      set.add(cb);
      return () => set?.delete(cb);
    },
    getCharState: (idx: number) => charStatesRef.current[idx] ?? 'untyped',
    
    subscribeCursor: (cb: (position: number) => void) => {
      cursorListeners.current.add(cb);
      return () => cursorListeners.current.delete(cb);
    },
    getCursor: () => positionRef.current,
  }), [getSnapshot]);

  // ── Engine Internals ───────────────────────────────────────────────────────
  const broadcastStats = useCallback(() => {
    const snap = getSnapshot();
    statsListeners.current.forEach(cb => cb(snap));
  }, [getSnapshot]);

  const setCursor = useCallback((pos: number) => {
    positionRef.current = pos;
    cursorListeners.current.forEach(cb => cb(pos));
  }, []);

  const setCharState = useCallback((idx: number, state: 'correct' | 'incorrect' | 'untyped') => {
    charStatesRef.current[idx] = state;
    charListeners.current.get(idx)?.forEach(cb => cb(state));
  }, []);

  const initCharStates = useCallback((p: string) => {
    charStatesRef.current = Array(p.length).fill('untyped');
    // Notify any active listeners of the reset
    charListeners.current.forEach((set, idx) => {
      set.forEach(cb => cb('untyped'));
    });
  }, []);

  useEffect(() => {
    if (passage) {
      initCharStates(passage);
      passageRef.current = passage;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startStatsTicker = useCallback(() => {
    if (statsIntervalRef.current) clearInterval(statsIntervalRef.current);
    statsIntervalRef.current = setInterval(broadcastStats, 300);
  }, [broadcastStats]);

  const stopStatsTicker = useCallback(() => {
    if (statsIntervalRef.current) {
      clearInterval(statsIntervalRef.current);
      statsIntervalRef.current = null;
    }
  }, []);

  const finalise = useCallback(() => {
    if (phaseRef.current === 'finished') return;
    phaseRef.current = 'finished';
    stopStatsTicker();
    
    setCorrectCharsFinished(correctCharsRef.current);
    setPhase('finished');
    
    const snap = getSnapshot();
    broadcastStats();
    optionsRef.current?.onFinish?.(snap);
  }, [stopStatsTicker, getSnapshot, broadcastStats]);

  const onKey = useCallback((key: string) => {
    if (phaseRef.current === 'finished') return;
    const p = passageRef.current;
    if (!p.length) return;

    if (key === 'Backspace') {
      if (positionRef.current === 0) return;
      const prev = positionRef.current - 1;
      if (charStatesRef.current[prev] === 'correct') {
        correctCharsRef.current = Math.max(0, correctCharsRef.current - 1);
      }
      setCharState(prev, 'untyped');
      setCursor(prev);
      return;
    }

    if (key.length !== 1) return;
    if (positionRef.current >= p.length) return;

    // ── Space mid-word: jump to the first character of the next word ─────────
    // (Space where a space is expected is a normal keystroke and falls through.)
    if (key === ' ' && p[positionRef.current] !== ' ') {
      const pos = positionRef.current;

      // Leading / repeated space at the start of a word: ignore it. Without this an extra
      // space would skip a whole word.
      if (pos === 0 || p[pos - 1] === ' ') return;

      const wordEnd = p.indexOf(' ', pos);
      // Last word of the text: there is no next word to jump to.
      if (wordEnd === -1) return;

      // The untyped remainder of the word counts as errors: shown red, added to the
      // typed total, never to the correct total. WPM therefore gets no credit for it.
      for (let i = pos; i < wordEnd; i++) setCharState(i, 'incorrect');
      totalTypedRef.current += wordEnd - pos;

      // The space itself is a correct keystroke.
      totalTypedRef.current += 1;
      correctCharsRef.current += 1;
      setCharState(wordEnd, 'correct');

      const afterSpace = wordEnd + 1;
      setCursor(afterSpace);
      if (afterSpace >= p.length) finalise();
      return;
    }

    if (phaseRef.current === 'idle') {
      if (optionsRef.current?.manualStartOnly) return; // Wait for startNow to be called

      phaseRef.current = 'running';
      startTimeRef.current = Date.now();
      setPhase('running');
      startStatsTicker();
    }

    const expected = p[positionRef.current];
    const isCorrect = key === expected;
    totalTypedRef.current += 1;
    if (isCorrect) correctCharsRef.current += 1;
    
    setCharState(positionRef.current, isCorrect ? 'correct' : 'incorrect');
    
    const next = positionRef.current + 1;
    setCursor(next);

    if (next >= p.length) {
      finalise();
    }
  }, [startStatsTicker, finalise, setCharState, setCursor]);

  const reset = useCallback((newPassage: string) => {
    stopStatsTicker();
    passageRef.current = newPassage;
    phaseRef.current = 'idle';
    positionRef.current = 0;
    correctCharsRef.current = 0;
    totalTypedRef.current = 0;
    startTimeRef.current = null;
    initCharStates(newPassage);
    setPhase('idle');
    setCursor(0);
    broadcastStats();
  }, [stopStatsTicker, initCharStates, setCursor, broadcastStats]);

  const forceFinish = useCallback(() => finalise(), [finalise]);

  const startNow = useCallback((startTimeMs: number) => {
    if (phaseRef.current === 'finished') return;
    phaseRef.current = 'running';
    startTimeRef.current = startTimeMs;
    setPhase('running');
    startStatsTicker();
  }, [startStatsTicker]);

  useEffect(() => stopStatsTicker, [stopStatsTicker]);

  const actions = useMemo<TypingEngineActions>(() => ({
    onKey, reset, forceFinish, getSnapshot, startNow
  }), [onKey, reset, forceFinish, getSnapshot, startNow]);

  return [{ phase, correctChars: correctCharsFinished }, store, actions];
}
