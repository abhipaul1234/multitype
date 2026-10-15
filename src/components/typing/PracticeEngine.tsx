'use client';

/**
 * PracticeEngine.tsx
 * Wires together: passage loading, mode selection, typing engine, stats, result screen.
 * Handles the 60-second countdown for Timed Mode independently of the engine.
 *
 * This component is the only "smart" layer — it knows about practice modes.
 * The underlying useTypingEngine knows nothing about modes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchPassages, calcAccuracy, calcWpm } from './typingUtils';
import {
  DURATION_OPTIONS,
  DEFAULT_DURATION,
  easyLengthFor,
  generateEasyText,
  loadEasyVocab,
  pickPassageIndex,
  randomSeed,
  WORDFREQ_ATTRIBUTION,
  type Difficulty,
  type DurationSeconds,
} from './textSources';
import { useTypingEngine, type TypingEngineStore } from './useTypingEngine';
import TypingTextRenderer from './TypingTextRenderer';
import PracticeResults from './PracticeResults';
import {
  buildSeries,
  consistencyOf,
  type KeyEvent,
  type PracticeResultData,
} from './practiceStats';
import { MdRestartAlt, MdTimer, MdMenuBook, MdErrorOutline } from 'react-icons/md';

export type PracticeMode = 'timed' | 'passage';


/** Fades the page chrome (sidebar, header, back link) via a body attribute read by practice/page.tsx CSS. */
function setFocusMode(on: boolean) {
  if (typeof document === 'undefined') return;
  if (on) document.body.dataset.practiceTyping = 'true';
  else delete document.body.dataset.practiceTyping;
}

/** The only live element while typing: countdown (timed) or elapsed seconds (passage). */
function TypingTimer({
  store,
  timed,
  remaining,
}: {
  store: TypingEngineStore;
  timed: boolean;
  remaining: number;
}) {
  const [elapsed, setElapsed] = useState(store.getStats().elapsedSeconds);
  useEffect(() => {
    setElapsed(store.getStats().elapsedSeconds);
    return store.subscribeStats((st) => setElapsed(st.elapsedSeconds));
  }, [store]);
  const value = timed ? Math.max(0, remaining) : elapsed;
  const warn = timed && remaining <= 10;
  return (
    <div
      className="h-10 text-3xl font-bold leading-10 tabular-nums"
      style={{ color: warn ? '#ca4754' : '#e2b714' }}
    >
      {value}
    </div>
  );
}

export default function PracticeEngine() {
  // ── Passage state ──────────────────────────────────────────────────────────
  const [passages, setPassages] = useState<string[]>([]);
  const [passage, setPassage] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // ── Mode state ─────────────────────────────────────────────────────────────
  const [mode, setMode] = useState<PracticeMode>('timed');
  const modeRef = useRef<PracticeMode>('timed');

  // ── Difficulty: Easy = random lowercase words, Hard = existing paragraphs ──
  const [difficulty, setDifficulty] = useState<Difficulty>('hard');
  const difficultyRef = useRef<Difficulty>('hard');
  const lastPassageIdx = useRef<number | null>(null);

  // ── Timed-mode countdown (managed separately from the engine) ──────────────
  const [duration, setDuration] = useState<DurationSeconds>(DEFAULT_DURATION);
  const durationRef = useRef<DurationSeconds>(DEFAULT_DURATION);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(DEFAULT_DURATION);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timerStartedRef = useRef(false);

  // ── Typing engine ──────────────────────────────────────────────────────────
  const [{ phase }, store, engineActions] = useTypingEngine(passage);

  // ── Keystroke log for the result graph (observes the engine; never changes its behaviour) ──
  const sessionRef = useRef<{ t0: number | null; events: KeyEvent[] }>({ t0: null, events: [] });
  const [result, setResult] = useState<PracticeResultData | null>(null);

  // ── Keyboard capture ───────────────────────────────────────────────────────
  const containerRef = useRef<HTMLDivElement>(null);

  // ── Load passages on mount ─────────────────────────────────────────────────
  useEffect(() => {
    setLoading(true);
    fetchPassages()
      .then((list) => {
        setPassages(list);
        const idx = pickPassageIndex(list.length, null);
        lastPassageIdx.current = idx;
        const p = list[idx] ?? '';
        setPassage(p);
        engineActions.reset(p);
        setLoading(false);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unknown error loading passages';
        setLoadError(msg);
        setLoading(false);
      });
  }, [engineActions]);

  // ── Start the 60s countdown when the engine transitions to 'running' ──────
  useEffect(() => {
    if (modeRef.current !== 'timed') return;
    if (phase === 'running' && !timerStartedRef.current) {
      timerStartedRef.current = true;
      setRemainingSeconds(durationRef.current);
      countdownRef.current = setInterval(() => {
        setRemainingSeconds((prev) => {
          if (prev <= 1) {
            clearInterval(countdownRef.current!);
            engineActions.forceFinish();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }
    if (phase === 'finished') {
      if (countdownRef.current) clearInterval(countdownRef.current);
    }
  }, [phase, engineActions]);

  // ── Global keydown listener ───────────────────────────────────────────────
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // Do not capture if typing in an input (e.g. if we add chat later)
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      
      // Prevent page scroll on Space/Arrow keys during typing
      if (['Space', 'ArrowUp', 'ArrowDown', 'Tab'].includes(e.code)) {
        e.preventDefault();
      }
      const before = engineActions.getSnapshot();
      engineActions.onKey(e.key);
      const after = engineActions.getSnapshot();

      // Record keystrokes that changed the totals (one entry per counted key press).
      const dTyped = after.totalTyped - before.totalTyped;
      const dCorrect = after.correctChars - before.correctChars;
      if (dTyped !== 0 || dCorrect !== 0) {
        const now = Date.now();
        const s = sessionRef.current;
        if (s.t0 === null) s.t0 = now;
        s.events.push({
          t: (now - s.t0) / 1000,
          total: after.totalTyped,
          correct: after.correctChars,
          errs: dTyped > 0 ? Math.max(0, dTyped - Math.max(0, dCorrect)) : 0,
        });
      }

      // Focus mode: while typing, the surrounding chrome (sidebar, header, links) fades out.
      if (after.totalTyped > 0 && !after.finished) setFocusMode(true);
    };

    // Moving the mouse brings the chrome back until the next key press.
    let lastX = -1;
    let lastY = -1;
    const handleMouseMove = (e: MouseEvent) => {
      if (Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY) > 12) setFocusMode(false);
      lastX = e.clientX;
      lastY = e.clientY;
    };

    document.addEventListener('keydown', handleGlobalKeyDown);
    document.addEventListener('mousemove', handleMouseMove);
    return () => {
      document.removeEventListener('keydown', handleGlobalKeyDown);
      document.removeEventListener('mousemove', handleMouseMove);
      setFocusMode(false);
    };
  }, [engineActions]);

  // ── Build the result (graph + summary) once, at the moment the test finishes ──
  useEffect(() => {
    if (phase !== 'finished') return;
    setFocusMode(false);
    const { t0, events } = sessionRef.current;
    const snap = engineActions.getSnapshot();
    const elapsed = t0 === null ? 0 : (Date.now() - t0) / 1000;
    // A timed test that ran its full course is exactly its chosen duration long.
    const timeTaken =
      modeRef.current === 'timed' && elapsed > durationRef.current - 1 ? durationRef.current : Math.max(elapsed, 0.1);
    const series = buildSeries(events, timeTaken);
    let incorrect = 0;
    for (let i = 0; i < passage.length; i++) if (store.getCharState(i) === 'incorrect') incorrect++;
    setResult({
      wpm: calcWpm(snap.correctChars, timeTaken),
      accuracy: calcAccuracy(snap.correctChars, snap.totalTyped),
      raw: calcWpm(snap.totalTyped, timeTaken),
      consistency: consistencyOf(series.map((p) => p.burst)),
      time: timeTaken,
      correct: snap.correctChars,
      incorrect,
      testType: modeRef.current === 'timed' ? `time ${durationRef.current}` : 'passage',
      testDetail: difficultyRef.current === 'easy' ? 'easy · words' : 'hard · paragraphs',
      series,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // ── New test ──────────────────────────────────────────────────────────────
  const startNewTest = useCallback(
    (newMode?: PracticeMode, newDifficulty?: Difficulty, newDuration?: DurationSeconds) => {
      const m = newMode ?? modeRef.current;
      const d = newDifficulty ?? difficultyRef.current;
      const secs = newDuration ?? durationRef.current;
      modeRef.current = m;
      difficultyRef.current = d;
      durationRef.current = secs;
      setMode(m);
      setDifficulty(d);
      setDuration(secs);
      if (countdownRef.current) clearInterval(countdownRef.current);
      timerStartedRef.current = false;
      setRemainingSeconds(secs);
      sessionRef.current = { t0: null, events: [] };
      setResult(null);
      setFocusMode(false);

      const apply = (text: string) => {
        setPassage(text);
        engineActions.reset(text);
        setLoading(false);
      };

      if (d === 'easy') {
        // Fresh random word sequence every attempt. Shorter in Passage mode.
        setLoading(true);
        loadEasyVocab()
          .then((vocab) => apply(generateEasyText(vocab, randomSeed(), m === 'passage' ? 300 : easyLengthFor(secs))))
          .catch((err: unknown) => {
            setLoadError(err instanceof Error ? err.message : 'Could not load the word list.');
            setLoading(false);
          });
        return;
      }

      // Hard: existing paragraphs, a new one each attempt, never the same one twice in a row.
      const idx = pickPassageIndex(passages.length, lastPassageIdx.current);
      lastPassageIdx.current = idx;
      let text = passages[idx] ?? '';
      // Longer timed rounds (90 / 120 s) chain extra paragraphs so a fast typist does not run out of text.
      if (m === 'timed' && secs > 60) {
        const target = secs * 10;
        const used = new Set<number>([idx]);
        while (text.length < target && used.size < passages.length) {
          let j = Math.floor(Math.random() * passages.length);
          while (used.has(j)) j = (j + 1) % passages.length;
          used.add(j);
          text += ' ' + passages[j];
        }
      }
      apply(text);
    },
    [passages, engineActions],
  );

  const switchDifficulty = useCallback(
    (d: Difficulty) => {
      if (d === difficultyRef.current) return;
      startNewTest(undefined, d);
    },
    [startNewTest],
  );

  const switchMode = useCallback(
    (newMode: PracticeMode, newDuration?: DurationSeconds) => {
      startNewTest(newMode, undefined, newDuration);
    },
    [startNewTest],
  );

  // ── Cleanup on unmount ────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  }, []);

  // ── Render: error ─────────────────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 p-8 text-center">
        <MdErrorOutline size={40} className="text-red-400" />
        <p className="text-white/70 text-sm max-w-xs">
          Could not load passages: <span className="text-red-400">{loadError}</span>
        </p>
        <button
          onClick={() => window.location.reload()}
          className="rounded-lg px-4 py-2 text-xs font-bold text-white"
          style={{ background: 'rgba(226,183,20,0.22)', border: '1px solid rgba(226,183,20,0.45)' }}
        >
          Retry
        </button>
      </div>
    );
  }

  // ── Render: loading ────────────────────────────────────────────────────────
  if (loading || !passage) {
    return (
      <div className="flex items-center justify-center p-8">
        <div
          className="h-6 w-6 rounded-full border-2 border-yellow-400 border-t-transparent"
          style={{ animation: 'spin 0.8s linear infinite' }}
        />
      </div>
    );
  }

  // ── Render: result screen ─────────────────────────────────────────────────
  if (phase === 'finished' && !result) return <div className="h-64" />; // result is built in an effect right after finish
  if (phase === 'finished' && result) {
    return (
      <PracticeResults
        result={result}
        timed={mode === 'timed'}
        onNewTest={() => startNewTest()}
        onSwitchMode={() => switchMode(mode === 'timed' ? 'passage' : 'timed')}
      />
    );
  }

  // ── Render: main typing interface ─────────────────────────────────────────
  // While a test is running only the timer and the text stay visible (no distractions).
  const typing = phase === 'running';
  const fade: React.CSSProperties = {
    opacity: typing ? 0 : 1,
    pointerEvents: typing ? 'none' : 'auto',
    transition: 'opacity 200ms ease',
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Difficulty */}
      <div className="flex flex-col items-center gap-1.5" style={fade}>
        <div
          className="flex w-full max-w-sm rounded-xl overflow-hidden"
          style={{ border: '1px solid rgba(255,255,255,0.12)' }}
          role="group"
          aria-label="Difficulty"
        >
          {(['easy', 'hard'] as Difficulty[]).map((d) => (
            <button
              key={d}
              id={`btn-difficulty-${d}`}
              onClick={() => switchDifficulty(d)}
              aria-pressed={difficulty === d}
              className="flex flex-1 flex-col items-center px-3 py-2 transition-all"
              style={{
                background: difficulty === d ? 'rgba(226,183,20,0.35)' : 'transparent',
                color: difficulty === d ? '#fff' : 'rgba(255,255,255,0.45)',
              }}
            >
              <span className="text-xs font-black uppercase tracking-widest">{d === 'easy' ? 'Easy' : 'Hard'}</span>
              <span className="text-[10px] font-medium opacity-70">
                {d === 'easy' ? 'Random words' : 'Paragraphs'}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Mode switcher + reset */}
      <div className="flex items-center justify-between" style={fade}>
        <div
          className="flex rounded-xl overflow-hidden"
          style={{ border: '1px solid rgba(255,255,255,0.1)' }}
        >
          {DURATION_OPTIONS.map((secs) => {
            const active = mode === 'timed' && duration === secs;
            return (
              <button
                key={secs}
                id={`btn-duration-${secs}`}
                onClick={() => switchMode('timed', secs)}
                aria-pressed={active}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition-all"
                style={{
                  background: active ? 'rgba(226,183,20,0.22)' : 'transparent',
                  color: active ? '#fff' : 'rgba(255,255,255,0.4)',
                }}
              >
                {secs === DURATION_OPTIONS[0] && <MdTimer size={13} />}
                {secs}s
              </button>
            );
          })}
          <button
            id="btn-mode-passage"
            onClick={() => switchMode('passage')}
            aria-pressed={mode === 'passage'}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition-all"
            style={{
              background: mode === 'passage' ? 'rgba(226,183,20,0.22)' : 'transparent',
              color: mode === 'passage' ? '#fff' : 'rgba(255,255,255,0.4)',
            }}
          >
            <MdMenuBook size={13} />
            Passage
          </button>
        </div>

        <button
          id="btn-new-passage"
          onClick={() => startNewTest()}
          className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold text-white/50 transition-all hover:text-white"
          style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.08)' }}
          title="New random passage"
        >
          <MdRestartAlt size={14} />
          New
        </button>
      </div>

      {/* Timer (the only live number while typing) */}
      <TypingTimer store={store} timed={mode === 'timed'} remaining={remainingSeconds} />

      {/* Typing area */}
      <div
        ref={containerRef}
        className="rounded-xl outline-none px-5 py-4 cursor-text"
        style={{
          background: 'rgba(0,0,0,0.35)',
          border: `1px solid ${phase === 'running' ? 'rgba(226,183,20,0.35)' : 'rgba(255,255,255,0.08)'}`,
          // Subtle ring when active
          boxShadow: phase === 'running' ? '0 0 0 2px rgba(226,183,20,0.12)' : 'none',
        }}
        aria-label="Typing area — click here and start typing"
      >
        {/* Click-to-focus hint */}
        <p 
          className="text-xs text-white/30 mb-2 text-center select-none transition-opacity duration-200"
          style={{ opacity: phase === 'idle' ? 1 : 0 }}
        >
          Click here and start typing
        </p>
        <TypingTextRenderer
          passage={passage}
          store={store}
          finished={false}
          smoothCaret
        />
      </div>

      {/* Hint row */}
      <div className="flex items-center justify-between text-[11px] text-white/25 select-none" style={fade}>
        <span>
          Backspace to correct · Space jumps to the next word
          {difficulty === 'easy' && (
            <>
              {' '}· Words:{' '}
              <a
                href={WORDFREQ_ATTRIBUTION.url}
                target="_blank"
                rel="noopener noreferrer"
                className="underline hover:text-white/60"
              >
                {WORDFREQ_ATTRIBUTION.name}
              </a>{' '}
              ({WORDFREQ_ATTRIBUTION.license})
            </>
          )}
        </span>
        {phase === 'idle' && (
          <span>
            {mode === 'timed' ? `${duration} second test` : 'Complete the passage'}
          </span>
        )}
      </div>
    </div>
  );
}
