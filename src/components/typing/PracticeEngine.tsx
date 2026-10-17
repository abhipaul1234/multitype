'use client';

/**
 * PracticeEngine.tsx
 * Wires together: passage loading, mode selection, the Practice typing area, the countdown and the result screen.
 *
 * Practice uses its own word-based engine/view (./practice/*): the Monkeytype input model, glide caret and scoring formulas
 * (see practice/mtStats.ts). The shared useTypingEngine / TypingTextRenderer are NOT used here any more; 1v1 and team battles
 * still use them unchanged.
 *
 * This component is the only "smart" layer — it knows about practice modes (timed / passage, difficulty, Free Will).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchPassages } from './typingUtils';
import {
  DURATION_OPTIONS,
  DEFAULT_DIFFICULTY,
  DEFAULT_MATCH_DURATION,
  easyLengthFor,
  generateEasyText,
  loadEasyVocab,
  pickPassageIndex,
  randomSeed,
  WORDFREQ_ATTRIBUTION,
  type Difficulty,
  type DurationSeconds,
} from './textSources';
import PracticeResults from './PracticeResults';
import MtTypingArea, { type MtTypingAreaApi } from './practice/MtTypingArea';
import { toPracticeResult } from './practice/mtResult';
import type { MtEventLog } from './practice/mtStats';
import type { PracticeResultData } from './practiceStats';
import { MdRestartAlt, MdTimer, MdMenuBook, MdErrorOutline, MdEdit } from 'react-icons/md';
import FreeWillPractice from '../freewill/FreeWillPractice';

export type PracticeMode = 'timed' | 'passage';

type Phase = 'idle' | 'running' | 'finished';

/** Fades the page chrome (sidebar, header, back link) via a body attribute read by practice/page.tsx CSS. */
function setFocusMode(on: boolean) {
  if (typeof document === 'undefined') return;
  if (on) document.body.dataset.practiceTyping = 'true';
  else delete document.body.dataset.practiceTyping;
}

/** The only live element while typing: countdown (timed) or elapsed seconds (passage). */
function TypingTimer({ value, warn }: { value: number; warn: boolean }) {
  return (
    <div
      className="h-10 text-3xl font-bold leading-10 tabular-nums"
      style={{ color: warn ? '#ca4754' : '#e2b714' }}
    >
      {value}
    </div>
  );
}

/** Passage text -> display words (the Practice engine types word by word). */
function toWords(text: string): string[] {
  return text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
}

/** Practice entry point: the classic passage modes, or Free Will (typing from your own mind). */
export default function PracticeEngine() {
  const [freeWill, setFreeWill] = useState(false);
  if (freeWill) return <FreeWillPractice onExit={() => setFreeWill(false)} />;
  return <ClassicPractice onSelectFreeWill={() => setFreeWill(true)} />;
}

function ClassicPractice({ onSelectFreeWill }: { onSelectFreeWill: () => void }) {
  // ── Passage state ──────────────────────────────────────────────────────────
  const [passages, setPassages] = useState<string[]>([]);
  const [passage, setPassage] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** Bumped for every new test so the same text can be loaded again. */
  const [testKey, setTestKey] = useState(0);

  // ── Mode state ─────────────────────────────────────────────────────────────
  const [mode, setMode] = useState<PracticeMode>('timed');
  const modeRef = useRef<PracticeMode>('timed');

  // ── Difficulty: Easy = random lowercase words, Hard = existing paragraphs ──
  const [difficulty, setDifficulty] = useState<Difficulty>(DEFAULT_DIFFICULTY);
  const difficultyRef = useRef<Difficulty>(DEFAULT_DIFFICULTY);
  const lastPassageIdx = useRef<number | null>(null);

  // ── Timed-mode countdown (driven by the engine's drift-corrected clock) ────
  const [duration, setDuration] = useState<DurationSeconds>(DEFAULT_MATCH_DURATION);
  const durationRef = useRef<DurationSeconds>(DEFAULT_MATCH_DURATION);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(DEFAULT_MATCH_DURATION);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // ── Test phase / result ────────────────────────────────────────────────────
  const [phase, setPhase] = useState<Phase>('idle');
  const [result, setResult] = useState<PracticeResultData | null>(null);

  const areaRef = useRef<MtTypingAreaApi>(null);

  // ── Load passages on mount ─────────────────────────────────────────────────
  useEffect(() => {
    setLoading(true);
    fetchPassages()
      .then((list) => {
        setPassages(list);
        const idx = pickPassageIndex(list.length, null);
        lastPassageIdx.current = idx;
        if (difficultyRef.current === 'easy') {
          // Default difficulty is Easy: random words for the default round length.
          return loadEasyVocab().then((vocab) => {
            setPassage(generateEasyText(vocab, randomSeed(), easyLengthFor(durationRef.current)));
            setTestKey((k) => k + 1);
            setLoading(false);
          });
        }
        setPassage(list[idx] ?? '');
        setTestKey((k) => k + 1);
        setLoading(false);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unknown error loading passages';
        setLoadError(msg);
        setLoading(false);
      });
  }, []);

  // ── Hand the text to the typing area whenever a new test starts ───────────
  useEffect(() => {
    if (loading || !passage || phase === 'finished') return;
    areaRef.current?.load(toWords(passage), {
      timed: modeRef.current === 'timed',
      limitSeconds: durationRef.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testKey, loading, passage]);

  // ── Engine callbacks ───────────────────────────────────────────────────────
  const onStart = useCallback(() => {
    setPhase('running');
    setFocusMode(true);
  }, []);

  const onTick = useCallback((seconds: number) => {
    if (modeRef.current === 'timed') setRemainingSeconds(Math.max(0, durationRef.current - seconds));
    else setElapsedSeconds(seconds);
  }, []);

  const onFinish = useCallback((log: MtEventLog) => {
    setFocusMode(false);
    setResult(
      toPracticeResult(log, {
        testType: modeRef.current === 'timed' ? `time ${durationRef.current}` : 'passage',
        testDetail: difficultyRef.current === 'easy' ? 'easy · words' : 'hard · paragraphs',
      }),
    );
    setPhase('finished');
  }, []);

  // Moving the mouse brings the chrome back until the next key press.
  const onMouseMoved = useCallback(() => setFocusMode(false), []);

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
      setRemainingSeconds(secs);
      setElapsedSeconds(0);
      setResult(null);
      setPhase('idle');
      setFocusMode(false);

      const apply = (text: string) => {
        setPassage(text);
        setTestKey((k) => k + 1);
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
    [passages],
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

  // ── Restart shortcut: Tab, then Enter ─────────────────────────────────────
  // Practice only. Tab "arms" the shortcut, the very next key decides: Enter restarts with the selected settings, any
  // other key (or a click / losing focus) disarms. Enter alone does nothing. Tab is only intercepted while no control has
  // keyboard focus (the page body / typing area), so normal Tab navigation between buttons keeps working.
  const restartRef = useRef<() => void>(() => undefined);
  restartRef.current = () => {
    areaRef.current?.abort(); // stop the running clock now; the new text replaces everything via load()
    startNewTest();
  };
  useEffect(() => {
    let armed = false;
    const isFormTarget = (t: EventTarget | null) =>
      t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable);
    const controlFocused = () => {
      const a = document.activeElement;
      return !!a && a !== document.body && a instanceof HTMLElement && /^(BUTTON|A|SUMMARY)$/.test(a.tagName);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || isFormTarget(e.target)) return;
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (controlFocused()) { armed = false; return; } // keyboard user moving between controls
        armed = true;
        e.preventDefault();
        return;
      }
      if (e.key === 'Enter' && armed) {
        armed = false;
        e.preventDefault();
        restartRef.current();
        return;
      }
      if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Alt' && e.key !== 'Meta') armed = false;
    };
    const disarm = () => { armed = false; };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', disarm);
    window.addEventListener('blur', disarm);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', disarm);
      window.removeEventListener('blur', disarm);
    };
  }, []);
  // A mouse click on a control must not leave it focused (that would make the shortcut look like keyboard navigation).
  const releaseClickFocus = useCallback((e: React.MouseEvent) => {
    if (e.detail > 0) (e.target as HTMLElement).closest('button')?.blur();
  }, []);

  // ── Cleanup on unmount ────────────────────────────────────────────────────
  useEffect(() => {
    return () => setFocusMode(false);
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
  if (phase === 'finished' && result) {
    return (
      <div onClick={releaseClickFocus}>
        <PracticeResults
          result={result}
          timed={mode === 'timed'}
          onNewTest={() => startNewTest()}
          onSwitchMode={() => switchMode(mode === 'timed' ? 'passage' : 'timed')}
        />
      </div>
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
    <div className="flex flex-col gap-5" onClick={releaseClickFocus}>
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
          <button
            id="btn-mode-freewill"
            onClick={onSelectFreeWill}
            aria-pressed={false}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition-all"
            style={{ background: 'transparent', color: 'rgba(255,255,255,0.4)' }}
          >
            <MdEdit size={13} />
            Free Will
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
      <TypingTimer
        value={mode === 'timed' ? Math.max(0, remainingSeconds) : elapsedSeconds}
        warn={mode === 'timed' && typing && remainingSeconds <= 10}
      />

      {/* Typing area */}
      <div className="outline-none cursor-text" aria-label="Typing area — start typing">
        {/* Click-to-focus hint */}
        <p
          className="text-xs text-white/30 mb-4 text-center select-none transition-opacity duration-200"
          style={{ opacity: phase === 'idle' ? 1 : 0 }}
        >
          Start typing to begin
        </p>
        <MtTypingArea
          ref={areaRef}
          onStart={onStart}
          onTick={onTick}
          onFinish={onFinish}
          onMouseMoved={onMouseMoved}
        />
      </div>

      {/* Hint row */}
      <div className="flex items-center justify-between text-[11px] text-white/25 select-none" style={fade}>
        <span>
          Backspace to correct · Space ends the word · Tab then Enter restarts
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
