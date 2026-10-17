'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { MdExitToApp, MdRestartAlt, MdInfoOutline, MdStars } from 'react-icons/md';
import Avatar from '@/components/Avatar';

interface MatchResultsProps {
  supabase: SupabaseClient;
  matchId: string;
  myId: string;
  /** Existing private room channel; used only as a "refresh now" hint for rematch state. */
  channel?: RealtimeChannel | null;
}

interface FinalPlayerState {
  id: string;
  user_id: string | null;
  guest_id: string | null;
  display_name: string;
  final_wpm: number | null;
  final_accuracy: number | null;
  final_progress: number | null;
  left_at: string | null;
  forfeited_at: string | null;
}

interface RematchState {
  status: 'none' | 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  request_id?: string;
  requester_is_me?: boolean;
  requester_name?: string;
  new_match_id?: string | null;
  /** false once someone left Results / the opponent is gone (server-decided). */
  available?: boolean;
  unavailable_reason?: 'you_left' | 'opponent_left' | 'opponent_disconnected' | null;
}

const UNAVAILABLE_TEXT: Record<string, string> = {
  opponent_left: 'Your opponent left the results screen. A rematch is no longer available.',
  opponent_disconnected: 'Your opponent appears to be disconnected. A rematch is unavailable.',
  you_left: 'You left this results screen, so a rematch is no longer available.',
};

const REMATCH_POLL_MS = 2500;

/**
 * Display-only Final Score. Identical to the database rule
 * ROUND(wpm * (accuracy / 100), 2): wpm * accuracy / 100 rounded to 2 decimals
 * equals round(wpm * accuracy) / 100.
 */
function finalScoreOf(wpm: number, accuracy: number): string {
  return (Math.round(wpm * accuracy) / 100).toFixed(2);
}

export default function MatchResults({ supabase, matchId, myId, channel }: MatchResultsProps) {
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [winnerId, setWinnerId] = useState<string | null>(null);
  const [me, setMe] = useState<FinalPlayerState | null>(null);
  const [opponent, setOpponent] = useState<FinalPlayerState | null>(null);
  const [pointsAwarded, setPointsAwarded] = useState<number | null>(null);

  const [rematch, setRematch] = useState<RematchState>({ status: 'none' });
  const [rematchBusy, setRematchBusy] = useState(false);
  const [rematchError, setRematchError] = useState<string | null>(null);
  const [declinedNotice, setDeclinedNotice] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const navigatedRef = useRef(false);
  const prevStatusRef = useRef<string>('none');

  // ── Authoritative result data ─────────────────────────────────────────────
  useEffect(() => {
    let active = true;

    async function fetchResults() {
      const { data: matchData } = await supabase
        .from('matches')
        .select('winner_player_id')
        .eq('id', matchId)
        .single();

      const { data: playersData } = await supabase
        .from('match_players')
        .select('*')
        .eq('match_id', matchId);

      if (!active) return;

      if (matchData) setWinnerId(matchData.winner_player_id);

      let myRecord: FinalPlayerState | null = null;
      if (playersData) {
        // Prefer the active participant row if a player re-joined the lobby earlier.
        const rows = playersData as FinalPlayerState[];
        const mine = rows.filter((p) => p.user_id === myId || p.guest_id === myId);
        const theirs = rows.filter((p) => p.user_id !== myId && p.guest_id !== myId);
        myRecord = mine.find((p) => p.left_at === null) ?? mine[0] ?? null;
        setMe(myRecord);
        setOpponent(theirs.find((p) => p.left_at === null) ?? theirs[0] ?? null);
      }

      // Points are shown only if the ledger really contains the award.
      if (myRecord?.user_id) {
        const { data: pts } = await supabase
          .from('point_transactions')
          .select('points')
          .eq('match_id', matchId)
          .eq('user_id', myRecord.user_id)
          .eq('reason', 'opponent_forfeited')
          .maybeSingle();
        if (active && pts && typeof pts.points === 'number') setPointsAwarded(pts.points);
      }

      if (active) setLoading(false);
    }

    void fetchResults();
    return () => {
      active = false;
    };
  }, [supabase, matchId, myId]);

  // Chosen avatars of both players (server-provided; guests get the default).
  const [avatars, setAvatars] = useState<Record<string, { style: string | null; seed: string | null }>>({});
  useEffect(() => {
    let on = true;
    supabase.rpc('get_match_avatars', { p_match_id: matchId }).then(({ data, error }) => {
      if (!on || error || !Array.isArray(data)) return;
      setAvatars(Object.fromEntries(data.map((r: any) => [r.player_id, { style: r.avatar_style, seed: r.avatar_seed }])));
    });
    return () => { on = false; };
  }, [supabase, matchId]);

  // ── Rematch state: persisted in DB, refreshed by poll + broadcast hint ─────
  const refreshRematch = useCallback(async () => {
    const { data, error } = await supabase.rpc('get_rematch_state', { p_match_id: matchId });
    if (error || !data) return;
    setRematch(data as RematchState);
  }, [supabase, matchId]);

  useEffect(() => {
    void refreshRematch();
    const interval = setInterval(() => void refreshRematch(), REMATCH_POLL_MS);
    return () => clearInterval(interval);
  }, [refreshRematch]);

  const refreshRef = useRef(refreshRematch);
  useEffect(() => {
    refreshRef.current = refreshRematch;
  }, [refreshRematch]);

  useEffect(() => {
    if (!channel) return;
    // Registered once per channel; the handler always calls the latest refresh.
    channel.on('broadcast', { event: 'rematch_updated' }, () => {
      void refreshRef.current();
    });
  }, [channel]);

  // Navigate both players into the new lobby exactly once.
  useEffect(() => {
    if (rematch.status === 'accepted' && rematch.new_match_id && !navigatedRef.current) {
      navigatedRef.current = true;
      router.push(`/1v1/lobby/${rematch.new_match_id}`);
    }
  }, [rematch, router]);

  // Tell the requester when their request was declined (once per transition).
  useEffect(() => {
    if (prevStatusRef.current === 'pending' && rematch.status === 'declined' && rematch.requester_is_me) {
      setDeclinedNotice(true);
    }
    if (prevStatusRef.current === 'pending' && rematch.status === 'cancelled' && rematch.requester_is_me) {
      setCancelledNotice(true);
    }
    if (rematch.status === 'pending') {
      setDeclinedNotice(false);
      setCancelledNotice(false);
    }
    prevStatusRef.current = rematch.status;
  }, [rematch]);

  const hintOpponent = useCallback(() => {
    channel?.send({ type: 'broadcast', event: 'rematch_updated', payload: {} });
  }, [channel]);

  const handlePlayAgain = async () => {
    if (rematchBusy) return;
    setRematchBusy(true);
    setRematchError(null);
    setDeclinedNotice(false);
    try {
      const { data, error } = await supabase.rpc('request_rematch', { p_match_id: matchId });
      if (error) throw error;
      if (data) setRematch(data as RematchState);
      hintOpponent();
    } catch (err: any) {
      const msg: string = err?.message || '';
      if (msg.includes('REMATCH_UNAVAILABLE')) {
        // The server says no: adopt its state instead of showing a raw error.
        await refreshRematch();
      } else {
        setRematchError(msg || 'Could not request a rematch.');
      }
    } finally {
      setRematchBusy(false);
    }
  };

  const handleRespond = async (accept: boolean) => {
    if (rematchBusy || !rematch.request_id) return;
    setRematchBusy(true);
    setRematchError(null);
    try {
      const { data, error } = await supabase.rpc('respond_rematch', {
        p_request_id: rematch.request_id,
        p_accept: accept,
      });
      if (error) throw error;
      if (data) setRematch(data as RematchState);
      hintOpponent();
    } catch (err: any) {
      setRematchError(err?.message || 'Could not respond to the rematch.');
    } finally {
      setRematchBusy(false);
    }
  };

  const handleCancelRequest = async () => {
    try {
      await supabase.rpc('cancel_rematch_request', { p_match_id: matchId });
      hintOpponent();
      await refreshRematch();
    } catch (err) {
      console.error(err);
    }
  };

  const handleExit = async () => {
    // Explicit exit only (this button). Re-renders / remounts never call this.
    // The server records it, cancels any pending request and makes the rematch
    // unavailable for the other player; the broadcast is just a fast hint.
    try {
      await supabase.rpc('leave_results_screen', { p_match_id: matchId });
      if (channel) {
        await Promise.race([
          channel.send({ type: 'broadcast', event: 'rematch_updated', payload: {} }),
          new Promise((resolve) => setTimeout(resolve, 600)),
        ]);
      }
    } catch (err) {
      console.error(err);
    }
    router.push('/');
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 h-64">
        <div className="h-8 w-8 rounded-full border-4 border-indigo-500 border-t-transparent animate-spin" />
        <p className="text-white/40 font-bold tracking-widest text-xs uppercase">Fetching Official Results...</p>
      </div>
    );
  }

  // Interpretation only — the winner itself is whatever the database persisted.
  const amIWinner = !!me && winnerId === me.id;
  const isDraw = winnerId === null;
  const someoneForfeited = !!me?.forfeited_at || !!opponent?.forfeited_at;
  const iForfeited = !!me?.forfeited_at;
  const opponentName = opponent?.display_name ?? 'Opponent';

  const serverUnavailable = rematch.available === false && rematch.status !== 'accepted';
  const opponentGone = !opponent || opponent.left_at !== null || serverUnavailable;
  const unavailableText =
    (rematch.unavailable_reason && UNAVAILABLE_TEXT[rematch.unavailable_reason]) ||
    'Your opponent has left the match.';
  const iRequested =
    rematch.status === 'pending' && rematch.requester_is_me === true && rematch.available !== false;
  const opponentRequested =
    rematch.status === 'pending' && rematch.requester_is_me === false && rematch.available !== false;
  const starting = rematch.status === 'accepted';

  return (
    <div className="w-full max-w-4xl flex flex-col items-center gap-10 animate-fade-in-up">

      {/* Incoming rematch popup */}
      {opponentRequested && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-6" role="dialog" aria-modal="true">
          <div className="w-full max-w-sm rounded-3xl border border-white/10 bg-black/80 p-8 text-center shadow-2xl">
            <h2 className="text-2xl font-black text-white">
              {rematch.requester_name || opponentName} wants a rematch!
            </h2>
            <p className="mt-2 text-sm text-white/50">Play another round together?</p>
            {rematchError && <p className="mt-3 text-xs text-red-300">{rematchError}</p>}
            <div className="mt-6 flex gap-3">
              <button
                onClick={() => handleRespond(true)}
                disabled={rematchBusy}
                className="flex-1 rounded-xl bg-indigo-500 py-3 text-sm font-bold text-white transition-all hover:bg-indigo-600 disabled:opacity-50"
              >
                Accept
              </button>
              <button
                onClick={() => handleRespond(false)}
                disabled={rematchBusy}
                className="flex-1 rounded-xl border border-white/10 bg-white/10 py-3 text-sm font-bold text-white transition-all hover:bg-white/20 disabled:opacity-50"
              >
                Decline
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Victory graffiti (winner only, ~2s, never blocks clicks) */}
      {amIWinner && !isDraw && <VictoryGraffiti />}

      {/* Title */}
      <div className="flex flex-col items-center gap-2">
        {isDraw ? (
          <h1 className="text-5xl font-black text-amber-400">DRAW</h1>
        ) : amIWinner ? (
          <div className="relative flex items-center justify-center">
            <h1 className="text-5xl font-black text-white relative z-10 opacity-0" style={{ animation: 'fade-in 0.5s ease-out 1s forwards' }}>YOU WON</h1>
          </div>
        ) : (
          <h1 className="text-5xl font-black text-red-500">YOU LOST</h1>
        )}

        {isDraw && (
          <p className="text-amber-400/70 text-sm font-bold mt-1">Both players finished with the same Final Score.</p>
        )}
        {!isDraw && someoneForfeited && amIWinner && (
          <p className="text-green-300/80 text-sm font-bold mt-1">{opponentName} forfeited the match.</p>
        )}
        {!isDraw && someoneForfeited && iForfeited && (
          <p className="text-red-300/80 text-sm font-bold mt-1">You forfeited the match. {opponentName} wins.</p>
        )}
      </div>

      {/* Forfeit compensation — shown only if the ledger confirms it */}
      {pointsAwarded !== null && (
        <div className="flex items-center gap-3 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-5 py-3">
          <MdStars size={22} className="text-amber-300" />
          <div className="text-left">
            <p className="text-sm font-black text-amber-300">+{pointsAwarded} points</p>
            <p className="text-xs text-white/60">You earned {pointsAwarded} points because your opponent forfeited the match.</p>
          </div>
        </div>
      )}

      {/* Players Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-8 w-full">
        <ResultCard
          player={me}
          isWinner={amIWinner}
          isMe={true}
          isDraw={isDraw}
          avatar={me ? avatars[me.id] : undefined}
        />
        <ResultCard
          player={opponent}
          isWinner={opponent ? winnerId === opponent.id : false}
          isMe={false}
          isDraw={isDraw}
          avatar={opponent ? avatars[opponent.id] : undefined}
        />
      </div>

      {/* Rematch / Exit */}
      <div className="flex flex-col items-center gap-3 mt-2">
        <div className="flex gap-4">
          <button
            onClick={handlePlayAgain}
            disabled={rematchBusy || iRequested || opponentRequested || starting || opponentGone}
            className="flex items-center gap-2 px-8 py-3 rounded-xl bg-indigo-500 hover:bg-indigo-600 text-white font-bold transition-all disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <MdRestartAlt size={20} />
            {starting
              ? 'Starting rematch...'
              : iRequested
                ? 'Waiting for opponent...'
                : opponentRequested
                  ? 'Rematch requested'
                  : 'Play Again'}
          </button>
          <button
            onClick={handleExit}
            className="flex items-center gap-2 px-8 py-3 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold transition-all border border-white/5"
          >
            <MdExitToApp size={18} />
            Exit
          </button>
        </div>

        {iRequested && (
          <button onClick={handleCancelRequest} className="text-xs font-semibold text-white/40 hover:text-white/70 underline">
            Cancel request
          </button>
        )}
        {declinedNotice && (
          <p className="text-xs font-bold text-amber-300/80">{opponentName} declined the rematch.</p>
        )}
        {!declinedNotice && rematch.status === 'expired' && (
          <p className="text-xs font-semibold text-white/40">The rematch request expired. You can ask again.</p>
        )}
        {cancelledNotice && opponentGone && (
          <p className="text-xs font-bold text-amber-300/80">Rematch cancelled: {unavailableText}</p>
        )}
        {opponentGone && !(cancelledNotice) && (
          <p className="text-xs font-semibold text-white/40">{unavailableText}</p>
        )}
        {rematchError && !opponentRequested && (
          <p className="text-xs text-red-300">{rematchError}</p>
        )}
      </div>

      <ScoreExplainer />
    </div>
  );
}

const VICTORY_MS = 2000;

/** Fixed, click-through graffiti overlay that removes itself after ~2 seconds. */
function VictoryGraffiti() {
  const [show, setShow] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setShow(false), VICTORY_MS);
    return () => clearTimeout(t);
  }, []);
  if (!show) return null;

  const splats = [
    { c: '#f472b6', s: 'left-[12%] top-[22%] h-40 w-40', d: '0.05s' },
    { c: '#22d3ee', s: 'right-[10%] top-[18%] h-48 w-48', d: '0.12s' },
    { c: '#facc15', s: 'left-[20%] bottom-[18%] h-44 w-44', d: '0.2s' },
    { c: '#a855f7', s: 'right-[18%] bottom-[22%] h-36 w-36', d: '0.28s' },
  ];

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[60] flex items-center justify-center overflow-hidden"
      style={{ animation: `kf-graffiti-fade ${VICTORY_MS}ms linear forwards` }}
    >
      {splats.map((p, i) => (
        <div
          key={i}
          className={`absolute rounded-full blur-[2px] ${p.s}`}
          style={{
            background: `radial-gradient(circle, ${p.c} 0%, ${p.c}99 45%, transparent 70%)`,
            animation: `kf-graffiti-splat ${VICTORY_MS}ms ease-out ${p.d} both`,
          }}
        />
      ))}
      <div className="relative" style={{ animation: `kf-graffiti-slam ${VICTORY_MS}ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both` }}>
        <span
          className="block select-none text-[5.5rem] font-black uppercase leading-none tracking-tight sm:text-[8rem]"
          style={{
            color: '#facc15',
            WebkitTextStroke: '5px #0b0b14',
            paintOrder: 'stroke fill',
            textShadow: '6px 6px 0 #ec4899, 12px 12px 0 #6366f1, 0 0 60px rgba(236,72,153,0.7)',
            fontFamily: 'Impact, "Arial Black", sans-serif',
          }}
        >
          YOU WON!
        </span>
        {[8, 30, 55, 78].map((l, i) => (
          <span
            key={l}
            className="absolute top-[88%] w-2 origin-top rounded-b-full"
            style={{
              left: `${l}%`,
              height: `${28 + (i % 2) * 26}px`,
              background: i % 2 ? '#ec4899' : '#facc15',
              animation: `kf-graffiti-drip ${VICTORY_MS}ms ease-in ${0.35 + i * 0.08}s both`,
            }}
          />
        ))}
      </div>
    </div>
  );
}

function ScoreExplainer() {
  const examples: Array<[number, number]> = [
    [100, 95],
    [120, 60],
    [85, 96],
  ];

  return (
    <div className="w-full max-w-xl rounded-2xl border border-white/10 bg-white/[0.04] p-5 backdrop-blur-md">
      <div className="flex items-center gap-2 text-white/70">
        <MdInfoOutline size={16} className="text-indigo-300" />
        <h3 className="text-xs font-black uppercase tracking-widest">How your score works</h3>
      </div>

      <p className="mt-3 text-center font-mono text-sm font-bold text-white">
        Final Score = WPM &times; (Accuracy &divide; 100)
      </p>

      <p className="mt-2 text-center text-xs text-white/50">
        Higher Final Score wins. Progress is shown for reference but does not affect the Final Score.
      </p>

      <p className="mt-3 text-center text-[11px] leading-relaxed text-white/40">
        WPM (correct characters &divide; 5 per minute) and accuracy (correct keystrokes &divide; all keystrokes) are calculated
        with the same formulas as Monkeytype, so a Practice score and a match score are directly comparable. Those formulas
        are credited to Monkeytype (monkeytype.com); the Final Score above is this site&apos;s own tie-breaker.
      </p>

      <ul className="mt-4 flex flex-col gap-1.5 border-t border-white/5 pt-3">
        {examples.map(([wpm, acc]) => (
          <li key={`${wpm}-${acc}`} className="flex items-center justify-between text-xs text-white/60">
            <span>
              {wpm} WPM &times; {acc}% accuracy
            </span>
            <span className="font-mono font-bold text-indigo-200">= {finalScoreOf(wpm, acc)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ResultCard({ player, isWinner, isMe, isDraw, avatar }: { player: FinalPlayerState | null; isWinner: boolean; isMe: boolean; isDraw: boolean; avatar?: { style: string | null; seed: string | null } }) {
  if (!player) {
    return (
      <div className="flex items-center justify-center rounded-3xl border border-white/5 bg-white/[0.02] h-64 border-dashed text-white/30 uppercase tracking-widest text-xs font-bold">
        Opponent Missing
      </div>
    );
  }

  const didFinish = player.final_wpm !== null && player.final_accuracy !== null;
  const forfeited = player.forfeited_at !== null;
  const abandoned = player.left_at !== null;

  return (
    <div className={`relative flex flex-col items-center gap-6 p-8 rounded-3xl border ${isWinner ? 'border-green-500/50 bg-green-900/20' : isDraw ? 'border-amber-500/30 bg-amber-900/10' : 'border-white/10 bg-black/40'}`}>

      {isWinner && (
        <div className="absolute -top-4 bg-green-500 text-black px-4 py-1 rounded-full text-[10px] font-black tracking-widest uppercase">
          Winner
        </div>
      )}

      {/* Profile */}
      <div className="flex flex-col items-center gap-2">
        <Avatar style={avatar?.style} seed={avatar?.seed} name={player.display_name} size={64} className={isWinner ? 'ring-2 ring-green-500' : ''} />
        <div className="text-center">
          <h2 className="text-xl font-bold text-white flex items-center gap-2 justify-center">
            {player.display_name}
            {isMe && <span className="text-[10px] bg-white/10 text-white/50 px-2 py-0.5 rounded-full uppercase">You</span>}
          </h2>
          {forfeited ? (
            <span className="text-red-400 text-xs font-bold mt-1">Forfeited</span>
          ) : (
            abandoned && <span className="text-red-400 text-xs font-bold mt-1">Disconnected</span>
          )}
        </div>
      </div>

      {/* Stats */}
      {didFinish ? (
        <div className="flex flex-col gap-6 w-full">
          <div className="flex justify-center mb-2">
            <div className="flex flex-col items-center">
              <span className="text-[10px] font-bold uppercase tracking-widest text-indigo-300 mb-1">Final Score</span>
              <span className="text-4xl font-black text-white" style={{ textShadow: '0 0 20px rgba(99,102,241,0.5)' }}>
                {finalScoreOf(player.final_wpm!, player.final_accuracy!)}
              </span>
              <span className="mt-1 text-[10px] font-mono text-white/30">
                {player.final_wpm} &times; {player.final_accuracy}% &divide; 100
              </span>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-6 w-full px-4 border-t border-white/5 pt-6">
            <ResultStat label="WPM" value={player.final_wpm} color={isWinner ? '#4ade80' : '#fff'} />
            <ResultStat label="ACC" value={`${player.final_accuracy}%`} color="#fff" />
            <ResultStat label="PROG" value={`${player.final_progress}%`} color="#fff" />
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-center text-white/30 text-xs uppercase tracking-widest font-bold mt-4 h-12 text-center">
          {forfeited ? 'Forfeited — no result recorded' : abandoned ? 'Forfeited' : 'No result recorded'}
        </div>
      )}
    </div>
  );
}

function ResultStat({ label, value, color }: { label: string; value: string | number | null; color: string }) {
  return (
    <div className="flex flex-col items-center text-center">
      <span className="text-[10px] font-bold uppercase tracking-widest text-white/40 mb-1">{label}</span>
      <span className="text-2xl font-black" style={{ color }}>{value}</span>
    </div>
  );
}
