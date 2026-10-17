'use client';

/**
 * useMatchTyping.ts — the Practice typing engine/view wired for a synchronised multiplayer round (1v1, 2v2, 1v2).
 *
 * Reused as-is from Practice: MtTypingArea (input model, event log, glide caret, three-line window) and mtStats (every number).
 * Multiplayer-specific, and only this:
 *   - the clock starts at the match's synchronised start (`startMs`, local epoch ms) and the round ends at `durationSeconds`
 *   - a live snapshot (wpm / accuracy / progress) every 250 ms for the local HUD and for the opponent broadcast
 *   - on finish, a result payload (headline numbers + the tallies the server re-checks), see mtMatch.ts
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MtTypingAreaApi } from './MtTypingArea';
import type { MtEventLog } from './mtStats';
import { buildMatchPayload, type MatchResultPayload } from './mtMatch';
import type { TypingSnapshot } from '../typingUtils';

export type MatchPhase = 'idle' | 'running' | 'finished';

/** The small part of the old TypingEngineStore that the live HUD (LiveStatsBoard) needs. */
export interface LiveStatsStore {
  getStats: () => TypingSnapshot;
  subscribeStats: (cb: (s: TypingSnapshot) => void) => () => void;
}

export interface LiveSnapshot {
  wpm: number;
  accuracy: number;
  progress: number;
}

/** Passage text -> display words (same rule as Practice). */
export function toWords(text: string): string[] {
  return text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
}

const EMPTY: TypingSnapshot = {
  position: 0,
  totalTyped: 0,
  correctChars: 0,
  wpm: 0,
  accuracy: 100,
  elapsedSeconds: 0,
  progress: 0,
  finished: false,
};

export function useMatchTyping(opts: {
  /** Match text; the round starts once it is non-empty. */
  passage: string;
  /** Synchronised start, local epoch ms (server start converted to this browser's clock). */
  startMs: number;
  durationSeconds: number;
  /** Called once with the final result when the round ends (timer or text finished). */
  onResult: (payload: MatchResultPayload) => void;
  /** Called every ~250 ms while running (broadcast to the other players). */
  onSnapshot?: (s: LiveSnapshot) => void;
}) {
  const { passage, startMs, durationSeconds } = opts;
  const areaRef = useRef<MtTypingAreaApi>(null);
  const [phase, setPhase] = useState<MatchPhase>('idle');
  const [remaining, setRemaining] = useState(durationSeconds);
  const cbRef = useRef(opts);
  cbRef.current = opts;
  // The synchronised start is read when the text is loaded and never re-applied: the team room re-bases its clock offset when
  // a state response arrives late, and reloading here would wipe what the player has already typed.
  const startMsRef = useRef(startMs);
  startMsRef.current = startMs;
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const listeners = useRef(new Set<(s: TypingSnapshot) => void>());
  const lastRef = useRef<TypingSnapshot>(EMPTY);

  const store = useMemo<LiveStatsStore>(
    () => ({
      getStats: () => lastRef.current,
      subscribeStats: (cb) => {
        listeners.current.add(cb);
        return () => listeners.current.delete(cb);
      },
    }),
    [],
  );

  const publish = useCallback((finished: boolean) => {
    const live = areaRef.current?.getLive();
    if (!live) return;
    const snap: TypingSnapshot = {
      position: 0,
      totalTyped: live.totalTyped,
      correctChars: live.correctChars,
      wpm: live.wpm,
      accuracy: live.accuracy,
      elapsedSeconds: live.elapsedSeconds,
      progress: live.progress,
      finished,
    };
    lastRef.current = snap;
    listeners.current.forEach((cb) => cb(snap));
    cbRef.current.onSnapshot?.({ wpm: snap.wpm, accuracy: snap.accuracy, progress: snap.progress });
  }, []);

  const stopInterval = useCallback(() => {
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = null;
  }, []);

  // Hand the text to the typing area and start the round at the synchronised moment.
  useEffect(() => {
    if (!passage) return;
    const area = areaRef.current;
    if (!area) return;
    lastRef.current = EMPTY;
    area.load(toWords(passage), { timed: true, limitSeconds: durationSeconds });
    const start = startMsRef.current;
    setRemaining(Math.max(0, durationSeconds - Math.floor((Date.now() - start) / 1000)));
    // start is local epoch time; the engine works on performance.now()
    area.beginAt(performance.now() - (Date.now() - start));
    return stopInterval;
  }, [passage, durationSeconds, stopInterval]);

  // Handlers for <MtTypingArea />
  const onStart = useCallback(() => {
    setPhase('running');
    stopInterval();
    intervalRef.current = setInterval(() => publish(false), 250);
  }, [publish, stopInterval]);

  const onTick = useCallback(
    (seconds: number) => setRemaining(Math.max(0, durationSeconds - seconds)),
    [durationSeconds],
  );

  const onFinish = useCallback(
    (log: MtEventLog, progress: number) => {
      stopInterval();
      setRemaining(0);
      setPhase('finished');
      publish(true);
      cbRef.current.onResult(buildMatchPayload(log, progress));
    },
    [publish, stopInterval],
  );

  useEffect(() => stopInterval, [stopInterval]);

  return { areaRef, phase, remaining, store, handlers: { onStart, onTick, onFinish } };
}
