'use client';

/**
 * FreeWillPractice.tsx
 * Practice mode where the player types anything from their own mind. No passage to copy.
 * Words are checked against the offline SCOWL dictionary (dictionary.ts); the final score is
 * Raw WPM x Valid-Word Rate x Repetition Factor (scoring.ts / repetition.ts).
 *
 * Paste / drop / bulk insertion is rejected at the input level (see "Input guards"). This is a
 * best-effort browser measure: it cannot stop OS-level key injection or macro tools.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { MdErrorOutline, MdKeyboardAlt, MdRestartAlt, MdTimer } from 'react-icons/md';
import { DEFAULT_DURATION, FREE_WILL_DURATION_OPTIONS as DURATION_OPTIONS, type DurationSeconds } from '../typing/textSources';
import { loadDictionary, type WordSet } from './dictionary';
import { computeFreeWillResult, judgeWords, rawWpmOf, type FreeWillResult } from './scoring';

const YELLOW = '#e2b714';
const ERR = '#ca4754';

/** Input events that insert pre-made text. Blocked and counted. */
const BULK_INPUT_TYPES = new Set(['insertFromPaste', 'insertFromPasteAsQuotation', 'insertFromDrop', 'insertFromYank']);
/** Backstop: a single change that adds more characters than this (outside IME composition) is reverted. */
const MAX_SINGLE_INSERT = 12;
const MAX_TEXT_LENGTH = 20000;

function setFocusMode(on: boolean) {
  if (typeof document === 'undefined') return;
  if (on) document.body.dataset.practiceTyping = 'true';
  else delete document.body.dataset.practiceTyping;
}

interface Live {
  rawWpm: number;
  validWords: number;
  invalidWords: number;
  invalidList: string[];
}
const EMPTY_LIVE: Live = { rawWpm: 0, validWords: 0, invalidWords: 0, invalidList: [] };

function Stat({ label, value, sub, warn }: { label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <div className="flex flex-col">
      <span className="text-sm" style={{ color: '#646669' }}>{label}</span>
      <span className="whitespace-nowrap text-2xl font-bold leading-tight tabular-nums" style={{ color: warn ? ERR : YELLOW }}>{value}</span>
      {sub && <span className="text-xs" style={{ color: warn ? ERR : YELLOW, opacity: 0.8 }}>{sub}</span>}
    </div>
  );
}

const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

export default function FreeWillPractice({ onExit }: { onExit: () => void }) {
  const [dict, setDict] = useState<WordSet | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [duration, setDuration] = useState<DurationSeconds>(DEFAULT_DURATION);
  const durationRef = useRef<DurationSeconds>(DEFAULT_DURATION);
  const [phase, setPhase] = useState<'idle' | 'running' | 'finished'>('idle');
  const phaseRef = useRef<'idle' | 'running' | 'finished'>('idle');
  const [remaining, setRemaining] = useState<number>(DEFAULT_DURATION);
  const [live, setLive] = useState<Live>(EMPTY_LIVE);
  const [blocked, setBlocked] = useState(0);
  const blockedRef = useRef(0);
  const [result, setResult] = useState<FreeWillResult | null>(null);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const lastValueRef = useRef('');
  const startRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const composingRef = useRef(false);
  const dictRef = useRef<WordSet | null>(null);

  // ── dictionary (offline static file, loaded once) ────────────────────────
  const loadDict = useCallback(() => {
    setLoadError(null);
    loadDictionary()
      .then((d) => {
        dictRef.current = d;
        setDict(d);
      })
      .catch((err: unknown) => setLoadError(err instanceof Error ? err.message : 'Could not load the dictionary.'));
  }, []);
  useEffect(() => {
    loadDict();
  }, [loadDict]);

  const stopTimer = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
  };

  useEffect(
    () => () => {
      stopTimer();
      setFocusMode(false);
    },
    [],
  );

  // ── finish ───────────────────────────────────────────────────────────────
  const finish = useCallback((elapsed: number) => {
    if (phaseRef.current === 'finished' || !dictRef.current) return;
    stopTimer();
    phaseRef.current = 'finished';
    setPhase('finished');
    setFocusMode(false);
    setRemaining(0);
    setResult(computeFreeWillResult(lastValueRef.current, Math.max(elapsed, 0.1), dictRef.current));
  }, []);

  const startTimer = useCallback(() => {
    startRef.current = Date.now();
    phaseRef.current = 'running';
    setPhase('running');
    const total = durationRef.current;
    setRemaining(total);
    timerRef.current = setInterval(() => {
      const elapsed = (Date.now() - (startRef.current ?? Date.now())) / 1000;
      if (elapsed >= total) {
        finish(total); // a full-length round is exactly its chosen duration
        return;
      }
      setRemaining(Math.max(0, Math.ceil(total - elapsed)));
      const d = dictRef.current;
      if (d) {
        const text = lastValueRef.current;
        setLive((l) => ({ ...l, rawWpm: Math.round(rawWpmOf(text.trimEnd().length, Math.max(elapsed, 1))) }));
      }
    }, 250);
  }, [finish]);

  // ── reset / new round ────────────────────────────────────────────────────
  const reset = useCallback((secs?: DurationSeconds) => {
    const d = secs ?? durationRef.current;
    durationRef.current = d;
    setDuration(d);
    stopTimer();
    startRef.current = null;
    phaseRef.current = 'idle';
    setPhase('idle');
    setRemaining(d);
    setLive(EMPTY_LIVE);
    setBlocked(0);
    blockedRef.current = 0;
    setResult(null);
    lastValueRef.current = '';
    if (areaRef.current) areaRef.current.value = '';
    setFocusMode(false);
    setTimeout(() => areaRef.current?.focus(), 0);
  }, []);

  // ── Input guards ─────────────────────────────────────────────────────────
  const noteBlocked = useCallback(() => {
    blockedRef.current += 1;
    setBlocked(blockedRef.current);
  }, []);

  // `beforeinput` carries the real inputType (paste, drop, ...); React's onBeforeInput does not.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const onBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (BULK_INPUT_TYPES.has(ie.inputType) || ie.isTrusted === false) {
        e.preventDefault();
        noteBlocked();
      }
    };
    el.addEventListener('beforeinput', onBeforeInput);
    return () => el.removeEventListener('beforeinput', onBeforeInput);
  }, [noteBlocked, dict, phase]);

  const block = (e: React.SyntheticEvent) => {
    e.preventDefault();
    noteBlocked();
  };

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const prev = lastValueRef.current;
    const next = el.value;
    const native = e.nativeEvent as InputEvent;
    const bulk =
      next.length > MAX_TEXT_LENGTH ||
      (!composingRef.current && next.length - prev.length > MAX_SINGLE_INSERT) ||
      native.isTrusted === false;
    if (phaseRef.current === 'finished' || bulk) {
      el.value = prev;
      if (bulk) noteBlocked();
      return;
    }
    lastValueRef.current = next;
    if (phaseRef.current === 'idle' && next.length > 0) {
      startTimer();
      setFocusMode(true);
    }
    const d = dictRef.current;
    if (d) {
      const j = judgeWords(next, d);
      const elapsed = startRef.current ? Math.max((Date.now() - startRef.current) / 1000, 1) : 1;
      setLive({
        rawWpm: Math.round(rawWpmOf(next.trimEnd().length, elapsed)),
        validWords: j.validWords,
        invalidWords: j.invalidWords,
        invalidList: j.invalidList,
      });
    }
  };

  // Moving the mouse brings the page chrome back until the next key press.
  useEffect(() => {
    let lastX = -1;
    let lastY = -1;
    const onMove = (e: MouseEvent) => {
      if (Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY) > 12) setFocusMode(false);
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onKey = () => {
      if (phaseRef.current === 'running') setFocusMode(true);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // ── render ───────────────────────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 p-8 text-center">
        <MdErrorOutline size={40} className="text-red-400" />
        <p className="max-w-xs text-sm text-white/70">
          Could not load the dictionary: <span className="text-red-400">{loadError}</span>
        </p>
        <button
          onClick={loadDict}
          className="rounded-lg px-4 py-2 text-xs font-bold text-white"
          style={{ background: 'rgba(226,183,20,0.22)', border: '1px solid rgba(226,183,20,0.45)' }}
        >
          Retry
        </button>
      </div>
    );
  }
  if (!dict) {
    return (
      <div className="flex items-center justify-center p-8" aria-label="Loading dictionary">
        <div className="h-6 w-6 rounded-full border-2 border-yellow-400 border-t-transparent" style={{ animation: 'spin 0.8s linear infinite' }} />
      </div>
    );
  }

  if (phase === 'finished' && result) {
    const r = result;
    const rep = r.repetition;
    return (
      <div className="flex flex-col gap-6" data-testid="freewill-results">
        <div className="grid grid-cols-1 gap-6 md:grid-cols-[170px_1fr]">
          <div>
            <div className="text-2xl" style={{ color: '#646669' }}>score</div>
            <div id="freewill-score" className="text-6xl font-bold leading-none tabular-nums md:text-7xl" style={{ color: YELLOW }}>{r.score}</div>
            <div className="mt-3 text-xs leading-relaxed" style={{ color: '#646669' }}>
              raw wpm × valid-word rate × repetition factor
              <br />
              {r.rawWpm} × {pct(r.validRate)} × {Math.round(r.repetitionFactor * 1000) / 1000}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
            <Stat label="raw wpm" value={String(Math.round(r.rawWpm * 10) / 10)} sub={`${r.characters} characters`} />
            <Stat label="valid words" value={pct(r.validRate)} sub={`${r.validWords} valid / ${r.invalidWords} invalid`} warn={r.validRate < 0.8 && r.completedWords > 0} />
            <Stat
              label="repetition factor"
              value={String(Math.round(r.repetitionFactor * 1000) / 1000)}
              sub={`${rep.uniqueWords} unique of ${rep.totalWords} words`}
              warn={r.repetitionFactor < 0.8}
            />
            <Stat label="time" value={`${Math.round(r.elapsedSeconds)}s`} sub={`free will · ${durationRef.current}s`} />
            <Stat label="pattern repeats" value={String(rep.patternWords)} sub="words in cat cat / cat dog cat dog runs" warn={rep.patternWords > 0} />
            <Stat label="blocked pastes" value={String(blocked)} sub="bulk inserts rejected" warn={blocked > 0} />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 text-sm md:grid-cols-2" style={{ color: '#9a9b9e' }}>
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wider" style={{ color: '#646669' }}>Possible misspellings</div>
            {r.invalidList.length === 0 ? (
              <span>None, every completed word was recognised.</span>
            ) : (
              <span style={{ color: ERR }}>{r.invalidList.slice(0, 30).join(', ')}{r.invalidList.length > 30 ? ' …' : ''}</span>
            )}
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wider" style={{ color: '#646669' }}>Most repeated</div>
            {rep.topRepeated.length === 0 ? (
              <span>Nothing repeated notably.</span>
            ) : (
              <span>{rep.topRepeated.map((t) => `${t.word} ×${t.count}`).join(', ')}</span>
            )}
          </div>
        </div>
        <p className="text-[11px]" style={{ color: '#646669' }}>
          Only completed words (followed by a space) are judged. Spelling is checked word by word, not grammar or meaning.
        </p>

        <div className="mt-1 flex justify-center gap-3">
          <button
            id="btn-freewill-new"
            onClick={() => reset()}
            className="flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-bold transition-all hover:scale-[1.03] active:scale-[0.97]"
            style={{ background: YELLOW, color: '#323437' }}
          >
            <MdRestartAlt size={17} />
            New Test
          </button>
          <button
            id="btn-freewill-exit"
            onClick={onExit}
            className="flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold text-white/70 transition-all hover:text-white"
            style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.1)' }}
          >
            <MdKeyboardAlt size={16} />
            Classic Practice
          </button>
        </div>
      </div>
    );
  }

  const typing = phase === 'running';
  const fade: React.CSSProperties = {
    opacity: typing ? 0 : 1,
    pointerEvents: typing ? 'none' : 'auto',
    transition: 'opacity 200ms ease',
  };
  const warn = typing && remaining <= 10;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between" style={fade}>
        <div className="flex overflow-hidden rounded-xl" style={{ border: '1px solid rgba(255,255,255,0.1)' }} role="group" aria-label="Free Will duration">
          {DURATION_OPTIONS.map((secs) => {
            const active = duration === secs;
            return (
              <button
                key={secs}
                id={`btn-freewill-duration-${secs}`}
                onClick={() => reset(secs)}
                aria-pressed={active}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold uppercase tracking-wide transition-all"
                style={{ background: active ? 'rgba(226,183,20,0.22)' : 'transparent', color: active ? '#fff' : 'rgba(255,255,255,0.4)' }}
              >
                {secs === DURATION_OPTIONS[0] && <MdTimer size={13} />}
                {secs}s
              </button>
            );
          })}
        </div>
        <button
          id="btn-freewill-exit-top"
          onClick={onExit}
          className="flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold text-white/50 transition-all hover:text-white"
          style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.08)' }}
          title="Back to classic Practice modes"
        >
          <MdKeyboardAlt size={14} />
          Classic
        </button>
      </div>

      {/* Timer + live stats */}
      <div className="flex items-end justify-between">
        <div id="freewill-timer" className="h-10 text-3xl font-bold leading-10 tabular-nums" style={{ color: warn ? ERR : YELLOW }}>
          {remaining}
        </div>
        <div className="flex gap-6 text-xs tabular-nums" style={{ color: '#9a9b9e' }} aria-live="off">
          <span>
            <span id="freewill-live-wpm" className="text-base font-bold" style={{ color: YELLOW }}>{live.rawWpm}</span> wpm
          </span>
          <span>
            <span id="freewill-live-valid" className="text-base font-bold" style={{ color: YELLOW }}>{live.validWords}</span> recognised
          </span>
          <span>
            <span id="freewill-live-invalid" className="text-base font-bold" style={{ color: live.invalidWords ? ERR : YELLOW }}>{live.invalidWords}</span> unrecognised
          </span>
        </div>
      </div>

      {/* Blank typing area */}
      <div
        className="rounded-xl px-5 py-4"
        style={{
          background: 'rgba(0,0,0,0.35)',
          border: `1px solid ${typing ? 'rgba(226,183,20,0.35)' : 'rgba(255,255,255,0.08)'}`,
          boxShadow: typing ? '0 0 0 2px rgba(226,183,20,0.12)' : 'none',
        }}
      >
        <p className="mb-2 select-none text-center text-xs text-white/30 transition-opacity duration-200" style={{ opacity: phase === 'idle' ? 1 : 0 }}>
          Type anything you like. The timer starts with your first key.
        </p>
        <textarea
          id="freewill-input"
          ref={areaRef}
          autoFocus
          rows={8}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          aria-label="Free Will typing area"
          placeholder="Start typing here…"
          className="block w-full resize-none bg-transparent text-xl leading-relaxed outline-none placeholder:text-white/20"
          style={{ color: '#d1d0c5', caretColor: YELLOW }}
          onChange={onChange}
          onPaste={block}
          onDrop={block}
          onDragOver={(e) => e.preventDefault()}
          onCompositionStart={() => (composingRef.current = true)}
          onCompositionEnd={() => (composingRef.current = false)}
        />
      </div>

      {/* Possible misspellings (completed words only) */}
      <div className="min-h-[1.5rem] text-xs" style={{ color: '#9a9b9e' }}>
        {live.invalidList.length > 0 && (
          <span id="freewill-invalid-list">
            <span style={{ color: '#646669' }}>possibly misspelled: </span>
            <span style={{ color: ERR }}>{live.invalidList.slice(-10).join(', ')}</span>
          </span>
        )}
      </div>

      <div className="flex items-center justify-between select-none text-[11px] text-white/25" style={fade}>
        <span>Free Will · any words you like · spelling is checked, not meaning · pasted text is rejected</span>
        <span>
          {duration} second test · dictionary:{' '}
          <a href="https://github.com/en-wl/wordlist" target="_blank" rel="noopener noreferrer" className="underline hover:text-white/60">
            SCOWL
          </a>
        </span>
      </div>
      {blocked > 0 && phase !== 'idle' && (
        <p id="freewill-blocked-note" className="text-[11px]" style={{ color: ERR }}>
          Pasted or bulk-inserted text is not counted ({blocked} blocked).
        </p>
      )}
    </div>
  );
}
