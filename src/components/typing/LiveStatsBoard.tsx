'use client';

/**
 * LiveStatsBoard.tsx
 * Displays live WPM, Accuracy, Timer, and Progress.
 * Subscribes directly to TypingEngineStore to prevent parent re-renders.
 */

import React, { useEffect, useState } from 'react';
import type { TypingEngineStore } from './useTypingEngine';

/** Only these two members are used, so any live store (old engine or the Practice-style match typing) works. */
type LiveStore = Pick<TypingEngineStore, 'getStats' | 'subscribeStats'>;

interface Props {
  store: LiveStore;
  /** Remaining seconds for timed mode; undefined means passage mode */
  remainingSeconds?: number;
  mode: 'timed' | 'passage';
  phase: 'idle' | 'running' | 'finished';
}

const LiveStatsBoard = React.memo(function LiveStatsBoard({
  store,
  remainingSeconds,
  mode,
  phase,
}: Props) {
  const [stats, setStats] = useState(store.getStats());

  useEffect(() => {
    // Sync initially and subscribe
    setStats(store.getStats());
    return store.subscribeStats(setStats);
  }, [store]);

  const { wpm, accuracy, elapsedSeconds, progress } = stats;

  const fmt = (n: number) => String(n).padStart(2, '0');
  const displayTime =
    mode === 'timed' && remainingSeconds !== undefined
      ? `${fmt(Math.max(0, remainingSeconds))}s`
      : `${fmt(Math.floor(elapsedSeconds / 60))}:${fmt(elapsedSeconds % 60)}`;

  const timeLabel = mode === 'timed' ? 'TIME LEFT' : 'ELAPSED';
  const timeColor =
    mode === 'timed' && (remainingSeconds ?? 60) <= 10
      ? '#ca4754'   // red when ≤10s left
      : '#e2b714';

  return (
    <div className="flex items-center justify-between gap-4 text-center">
      {/* WPM */}
      <StatPill label="WPM" value={phase === 'idle' ? '—' : String(wpm)} color="#e2b714" />

      {/* Accuracy */}
      <StatPill
        label="ACC"
        value={phase === 'idle' ? '—' : `${accuracy}%`}
        color={accuracy >= 90 ? '#e2b714' : accuracy >= 70 ? '#d1d0c5' : '#ca4754'}
      />

      {/* Timer */}
      <StatPill label={timeLabel} value={phase === 'idle' && mode !== 'timed' ? '—' : displayTime} color={timeColor} />

      {/* Progress */}
      <div className="flex flex-col items-center gap-1 flex-1">
        <span className="text-[10px] font-bold uppercase tracking-widest text-white/40">
          PROGRESS
        </span>
        <div className="w-full rounded-full bg-white/10" style={{ height: '4px' }}>
          <div
            className="rounded-full"
            style={{
              height: '4px',
              width: `${progress}%`,
              background: '#e2b714',
              transition: 'width 0.3s linear',
            }}
          />
        </div>
        <span className="text-xs font-semibold text-white/60">{progress}%</span>
      </div>
    </div>
  );
});

function StatPill({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color: string;
}) {
  return (
    <div className="flex flex-col items-center gap-0.5 min-w-[56px]">
      <span className="text-[10px] font-bold uppercase tracking-widest text-white/40">
        {label}
      </span>
      <span className="text-2xl font-black tabular-nums" style={{ color }}>
        {value}
      </span>
    </div>
  );
}

export default LiveStatsBoard;
