'use client';

import React, { useState, forwardRef, useImperativeHandle } from 'react';
import Avatar from '@/components/Avatar';

export interface OpponentStatsBoardRef {
  updateStats: (wpm: number, accuracy: number, progress: number) => void;
}

interface OpponentStatsBoardProps {
  opponentName: string;
  isGuest: boolean;
  isOnline: boolean;
  avatarStyle?: string | null;
  avatarSeed?: string | null;
}

const OpponentStatsBoard = forwardRef<OpponentStatsBoardRef, OpponentStatsBoardProps>(function OpponentStatsBoard(
  { opponentName, isGuest, isOnline, avatarStyle, avatarSeed },
  ref
) {
  const [stats, setStats] = useState({ wpm: 0, accuracy: 100, progress: 0 });

  useImperativeHandle(ref, () => ({
    updateStats: (wpm, accuracy, progress) => {
      setStats({ wpm, accuracy, progress });
    }
  }));

  const { wpm, accuracy, progress } = stats;

  return (
    <div className="flex flex-col gap-3 rounded-xl p-5" style={{ background: '#2c2e31' }}>
      {/* Opponent Info Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Avatar style={avatarStyle} seed={avatarSeed} name={opponentName} size={40} />
          <div className="flex flex-col">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              {opponentName}
            </h2>
            <div className="flex gap-2 mt-0.5">
              {isGuest && <span className="text-[9px] text-white/30 uppercase tracking-widest font-bold">Guest</span>}
              <span className={`text-[9px] uppercase tracking-widest font-bold ${isOnline ? 'text-green-400/70' : 'text-red-400/70'}`}>
                {isOnline ? 'Connected' : 'Disconnected'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Opponent Stats Row */}
      <div className="flex items-center justify-between gap-4 mt-2">
        <StatPill label="WPM" value={String(wpm)} color="#e2b714" />
        <StatPill
          label="ACC"
          value={`${accuracy}%`}
          color={accuracy >= 90 ? '#e2b714' : accuracy >= 70 ? '#d1d0c5' : '#ca4754'}
        />
        {/* Progress */}
        <div className="flex flex-col items-center gap-1 flex-1 px-2">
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
    <div className="flex flex-col items-center gap-0.5 min-w-[48px]">
      <span className="text-[10px] font-bold uppercase tracking-widest text-white/40">
        {label}
      </span>
      <span className="text-xl font-black tabular-nums" style={{ color }}>
        {value}
      </span>
    </div>
  );
}

export default OpponentStatsBoard;
