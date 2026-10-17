'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import MtTypingArea from '@/components/typing/practice/MtTypingArea';
import { useMatchTyping, type LiveSnapshot } from '@/components/typing/practice/useMatchTyping';
import type { MatchResultPayload } from '@/components/typing/practice/mtMatch';
import LiveStatsBoard from '@/components/typing/LiveStatsBoard';
import { getMatchText } from '@/components/typing/textSources';
import Avatar from '@/components/Avatar';
import type { TeamPlayer, TeamSnapshot, TeamState } from './teamTypes';

interface Props {
  supabase: SupabaseClient;
  matchId: string;
  difficulty: string;
  passageKey: string | null;
  textSeed: number | null;
  /** Authoritative start time converted to this browser's clock. */
  startMs: number;
  durationSeconds: number;
  myPlayerId: string;
  meInfo?: { name: string; avatarStyle?: string | null; avatarSeed?: string | null };
  others: TeamPlayer[];
  subscribeSnapshots: (fn: (s: TeamSnapshot) => void) => () => void;
  sendSnapshot: (s: TeamSnapshot) => void;
  onState: (state: TeamState) => void;
  onForfeit: () => void;
}

export default function TeamArena({
  supabase, matchId, difficulty, passageKey, textSeed, startMs, durationSeconds,
  myPlayerId, meInfo, others, subscribeSnapshots, sendSnapshot, onState, onForfeit,
}: Props) {
  const [passage, setPassage] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitStatus, setSubmitStatus] = useState<string | null>(null);
  const submittedRef = useRef(false);
  const retriesRef = useRef(0);

  // Practice scoring: headline numbers + the tallies they come from; the server re-computes and checks them.
  const submit = useCallback(async (snap: MatchResultPayload) => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    sendSnapshot({ player_id: myPlayerId, wpm: Math.round(snap.wpm), accuracy: Math.floor(snap.accuracy), progress: snap.progress });
    setSubmitStatus('Submitting results…');

    const retry = (msg: string) => {
      setSubmitStatus(msg);
      if (retriesRef.current < 100) {
        retriesRef.current++;
        submittedRef.current = false;
        setTimeout(() => void submit(snap), 1500);
      } else {
        setSubmitStatus('Failed to submit results.');
      }
    };

    try {
      const { data, error: rpcError } = await supabase.rpc('team_submit_result', {
        p_match_id: matchId,
        p_wpm: snap.wpm,
        p_accuracy: snap.accuracy,
        p_progress: snap.progress,
        p_stats: snap.stats,
      });
      if (rpcError) return retry(`Error: ${rpcError.message}. Retrying…`);
      if (data && data.ok === false) return retry('Syncing with the server clock…');
      setSubmitStatus('Waiting for the other players to finish…');
      if (data?.match) onState(data as TeamState);
    } catch (e: any) {
      retry(`Error: ${e?.message ?? 'unknown'}. Retrying…`);
    }
  }, [matchId, myPlayerId, onState, sendSnapshot, supabase]);

  // Practice typing engine, started at the synchronised match start.
  const broadcast = useCallback(
    (s: LiveSnapshot) => sendSnapshot({ player_id: myPlayerId, wpm: s.wpm, accuracy: s.accuracy, progress: s.progress }),
    [myPlayerId, sendSnapshot],
  );
  const { areaRef, phase, remaining, store, handlers } = useMatchTyping({
    passage,
    startMs,
    durationSeconds,
    onResult: submit,
    onSnapshot: broadcast,
  });

  // Shared text from the persisted match identity.
  useEffect(() => {
    let active = true;
    getMatchText({ difficulty, passageKey, textSeed, durationSeconds })
      .then((text) => {
        if (!active) return;
        setPassage(text);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setError('Failed to load the match text.');
        setLoading(false);
      });
    return () => { active = false; };
  }, [difficulty, passageKey, textSeed, durationSeconds]);

  if (loading) return <div className="animate-pulse text-sm font-bold uppercase tracking-widest text-white/50">Loading arena…</div>;
  if (error) return <div className="font-bold text-red-400">{error}</div>;

  return (
    <div className="flex w-full max-w-6xl flex-col gap-5">
      {/* Hidden while typing (kept mounted so live snapshots keep flowing in) */}
      <div className={phase === 'running' ? 'hidden' : ''}>
        <OthersPanel others={others} subscribeSnapshots={subscribeSnapshots} />
      </div>

      <div className="relative flex flex-col gap-3 overflow-hidden rounded-xl p-5" style={{ background: '#2c2e31' }}>
        {phase === 'finished' && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/60 backdrop-blur-sm">
            <span className="text-2xl font-black uppercase tracking-widest text-white">Finished</span>
            {submitStatus && <span className="animate-pulse text-xs font-bold uppercase tracking-widest text-yellow-300">{submitStatus}</span>}
          </div>
        )}
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-white/50">
            {meInfo && <Avatar style={meInfo.avatarStyle} seed={meInfo.avatarSeed} name={meInfo.name} size={28} />}
            Your stats
          </span>
          <button type="button" onClick={onForfeit}
            className="rounded-lg border border-white/15 px-3 py-1 text-[11px] font-bold text-white/60 hover:bg-white/10 hover:text-white">
            Forfeit
          </button>
        </div>
        <LiveStatsBoard store={store} remainingSeconds={remaining} mode="timed" phase={phase} />
      </div>

      <div className="relative cursor-text px-2 py-6">
        <MtTypingArea ref={areaRef} onStart={handlers.onStart} onTick={handlers.onTick} onFinish={handlers.onFinish} />
      </div>
    </div>
  );
}

/** Compact live panel for the other participants; owns its own state so typing never re-renders. */
const OthersPanel = React.memo(function OthersPanel({
  others, subscribeSnapshots,
}: { others: TeamPlayer[]; subscribeSnapshots: Props['subscribeSnapshots'] }) {
  const [stats, setStats] = useState<Record<string, TeamSnapshot>>({});

  useEffect(() => {
    const ids = new Set(others.map((o) => o.id));
    return subscribeSnapshots((s) => {
      if (!ids.has(s.player_id)) return;
      setStats((prev) => ({ ...prev, [s.player_id]: s }));
    });
  }, [others, subscribeSnapshots]);

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-label="Other players">
      {others.map((o) => {
        const s = stats[o.id];
        const wpm = s?.wpm ?? 0;
        const acc = s?.accuracy ?? 100;
        const prog = s?.progress ?? 0;
        return (
          <div key={o.id} className="rounded-xl p-3" style={{ background: '#2c2e31' }}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 truncate text-xs font-bold text-white">
                <Avatar style={o.avatar_style} seed={o.avatar_seed} name={o.display_name} size={22} />
                {o.display_name}
                <span className="ml-1.5 text-[10px] font-semibold uppercase text-white/35">Team {o.team}</span>
              </span>
              <span className={`text-[9px] font-bold uppercase tracking-widest ${o.connected ? 'text-green-400/70' : 'text-red-400/70'}`}>
                {o.connected ? 'Live' : 'Offline'}
              </span>
            </div>
            <div className="flex items-end justify-between text-white">
              <div><div className="text-[9px] uppercase tracking-widest text-white/40">WPM</div><div className="text-lg font-black tabular-nums" style={{ color: '#e2b714' }}>{wpm}</div></div>
              <div><div className="text-[9px] uppercase tracking-widest text-white/40">ACC</div><div className="text-lg font-black tabular-nums">{acc}%</div></div>
              <div><div className="text-[9px] uppercase tracking-widest text-white/40">PROG</div><div className="text-lg font-black tabular-nums">{prog}%</div></div>
            </div>
            <div className="mt-2 h-1 w-full rounded-full bg-white/10">
              <div className="h-1 rounded-full" style={{ width: `${prog}%`, background: '#e2b714', transition: 'width .3s linear' }} />
            </div>
          </div>
        );
      })}
    </div>
  );
});
