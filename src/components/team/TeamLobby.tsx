'use client';

import { useState } from 'react';
import { MdContentCopy, MdShare, MdCheck, MdExitToApp } from 'react-icons/md';
import Avatar from '@/components/Avatar';
import { TEAM_NAME, type TeamId, type TeamPlayer, type TeamState } from './teamTypes';

interface Props {
  state: TeamState;
  busy: boolean;
  countdown: number | null;
  onReady: (ready: boolean) => void;
  onRequestSwap: (targetId: string) => void;
  onRespondSwap: (requestId: string, accept: boolean) => void;
  onCancelSwap: (requestId: string) => void;
  onLeave: () => void;
  /** Leave although Ready (allowed 30 s after pressing Ready). */
  onEmergencyLeave: () => void;
  onForfeit: () => void;
  /** Host only: put a player into a seat (swaps with its occupant). */
  onHostMove: (playerId: string, team: TeamId, slot: number) => void;
}

const EMERGENCY_AFTER_S = 30;

const TEAM_TONE: Record<TeamId, { border: string; bg: string; accent: string }> = {
  A: { border: 'rgba(226,183,20,0.35)', bg: 'rgba(226,183,20,0.06)', accent: '#e2b714' },
  B: { border: 'rgba(103,178,214,0.35)', bg: 'rgba(103,178,214,0.06)', accent: '#67b2d6' },
};

export default function TeamLobby({
  state, busy, countdown, onReady, onRequestSwap, onRespondSwap, onCancelSwap, onLeave, onEmergencyLeave, onForfeit, onHostMove,
}: Props) {
  const { match, players, swaps } = state;
  const me = players.find((p) => p.is_me) ?? null;
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);
  // Host drag-and-drop: the dragged player and the seat currently hovered ("A-1").
  const [dragId, setDragId] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const hostCanMove = !!me?.is_host && match.status === 'waiting' && !busy;
  const movingId = dragId;
  const finishMove = (team: TeamId, slot: number) => {
    const id = movingId;
    setDragId(null);
    setOverKey(null);
    if (id && hostCanMove) onHostMove(id, team, slot);
  };

  const seatsFor = (team: TeamId) => {
    // 2v2: A1 A2 / B1 B2. 1v2: A1 solo / B1 B2.
    const n = match.mode === '1v2' && team === 'A' ? 1 : 2;
    return Array.from({ length: n }, (_, i) => players.find((p) => p.team === team && p.slot === i + 1) ?? null);
  };

  const incoming = me ? swaps.find((s) => s.target_id === me.id) : undefined;
  const outgoing = me ? swaps.find((s) => s.requester_id === me.id) : undefined;
  const nameOf = (id: string) => players.find((p) => p.id === id)?.display_name ?? 'a player';
  const involvedInSwap = (id: string) => swaps.some((s) => s.requester_id === id || s.target_id === id);

  const joined = players.length;
  const allJoined = joined === match.capacity;
  const readyCount = players.filter((p) => p.ready).length;
  const inCountdown = match.status === 'countdown';
  const iAmReady = !!me?.ready;
  const emergencyOpen = iAmReady && !inCountdown && (me?.ready_age ?? 0) >= EMERGENCY_AFTER_S;

  const shareLink = typeof window !== 'undefined' ? `${window.location.origin}/2v2?code=${match.room_code}` : '';

  const copy = async (what: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(what === 'code' ? match.room_code : shareLink);
      setCopied(what);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  const share = async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title: 'multitype team battle', text: `Join my ${match.mode} room: ${match.room_code}`, url: shareLink });
        return;
      } catch {
        /* cancelled */
      }
    }
    await copy('link');
  };

  return (
    <div className="relative z-10 flex w-full max-w-5xl flex-col items-center gap-6 px-4 py-8">
      {/* Leave / Forfeit sits top-left, where people instinctively look for it. */}
      <button
        type="button"
        disabled={busy || (iAmReady && !inCountdown && !emergencyOpen)}
        onClick={inCountdown ? onForfeit : iAmReady ? onEmergencyLeave : onLeave}
        title={iAmReady && !inCountdown && !emergencyOpen ? 'You are ready, so you cannot leave. An emergency exit unlocks 30 seconds after pressing Ready.' : undefined}
        className="fixed left-[84px] top-5 z-30 flex items-center gap-2 rounded-lg bg-red-400/10 px-4 py-2 text-xs font-bold text-red-400 transition-colors hover:bg-red-400/20 disabled:opacity-50 md:left-[204px]"
      >
        <MdExitToApp size={16} />
        {inCountdown ? 'Forfeit' : iAmReady ? (emergencyOpen ? 'Emergency exit' : 'Ready — locked in') : 'Leave room'}
      </button>

      {/* Header + invite */}
      <div className="flex w-full flex-col items-center gap-3 text-center">
        <p className="text-xs font-bold uppercase tracking-widest text-white/50">
          {match.mode === '2v2' ? '2v2 Battle' : '1v2 Battle'} · {match.difficulty === 'easy' ? 'Easy' : 'Hard'} · {match.duration_seconds}s
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <div className="rounded-xl border border-white/15 bg-black/60 px-5 py-2 font-mono text-3xl font-black tracking-[0.3em] text-white">
            {match.room_code}
          </div>
          <button
            type="button"
            onClick={() => copy('code')}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-black/60 px-3 py-2 text-xs font-bold text-white/80 hover:bg-black/80"
          >
            {copied === 'code' ? <MdCheck size={15} /> : <MdContentCopy size={15} />} Copy code
          </button>
          <button
            type="button"
            onClick={share}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-black/60 px-3 py-2 text-xs font-bold text-white/80 hover:bg-black/80"
          >
            {copied === 'link' ? <MdCheck size={15} /> : <MdShare size={15} />} Share invite
          </button>
        </div>
        <p className="text-xs text-white/50">
          {allJoined
            ? `${readyCount}/${match.capacity} ready — the match starts when everyone is ready.`
            : `${joined}/${match.capacity} players joined — share the code to fill the room.`}
        </p>
        {hostCanMove && joined > 1 && (
          <p className="text-[11px] font-bold uppercase tracking-widest text-yellow-300/70">
            Host: drag a player onto another seat to swap places (everyone must press Ready again)
          </p>
        )}
        {(match.spectator_count ?? 0) > 0 && (
          <p className="text-[11px] text-white/40">{match.spectator_count} watching</p>
        )}
      </div>

      {/* Swap banners */}
      {incoming && (
        <div role="alert" className="flex w-full max-w-2xl flex-wrap items-center justify-between gap-3 rounded-xl border border-yellow-400/40 bg-black/70 px-4 py-3">
          <p className="text-sm text-white">
            <b>{nameOf(incoming.requester_id)}</b> wants to swap places with you
            {' '}({TEAM_NAME[players.find((p) => p.id === incoming.requester_id)?.team ?? 'A']} ⇄ {TEAM_NAME[me!.team]}).
          </p>
          <div className="flex gap-2">
            <button disabled={busy} onClick={() => onRespondSwap(incoming.id, true)}
              className="rounded-lg bg-yellow-400 px-4 py-1.5 text-xs font-black text-[#323437] disabled:opacity-50">Accept</button>
            <button disabled={busy} onClick={() => onRespondSwap(incoming.id, false)}
              className="rounded-lg border border-white/20 bg-white/10 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Decline</button>
          </div>
        </div>
      )}
      {outgoing && (
        <div className="flex w-full max-w-2xl flex-wrap items-center justify-between gap-3 rounded-xl border border-white/15 bg-black/60 px-4 py-3">
          <p className="text-sm text-white/80">Waiting for <b>{nameOf(outgoing.target_id)}</b> to answer your swap request…</p>
          <button disabled={busy} onClick={() => onCancelSwap(outgoing.id)}
            className="rounded-lg border border-white/20 bg-white/10 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Cancel request</button>
        </div>
      )}

      {/* Teams */}
      <div className="relative grid w-full grid-cols-1 gap-6 md:grid-cols-2">
        {(['A', 'B'] as TeamId[]).map((team) => (
          <section
            key={team}
            aria-label={TEAM_NAME[team]}
            className="rounded-2xl p-4"
            style={{ border: `1px solid ${TEAM_TONE[team].border}`, background: `linear-gradient(${TEAM_TONE[team].bg}, rgba(0,0,0,0.55))` }}
          >
            <h2 className="mb-3 text-sm font-black uppercase tracking-widest" style={{ color: TEAM_TONE[team].accent }}>
              {TEAM_NAME[team]}{match.mode === '1v2' && team === 'A' ? ' · Solo' : ''}
            </h2>
            <div className="flex flex-col gap-3">
              {seatsFor(team).map((p, i) => {
                const slot = i + 1;
                const key = `${team}-${slot}`;
                const isOver = overKey === key && !!movingId && movingId !== p?.id;
                const dragged = movingId ? players.find((x) => x.id === movingId) : null;
                return (
                  <div
                    key={p ? p.id : `empty-${key}`}
                    onDragOver={hostCanMove ? (e) => { if (movingId) { e.preventDefault(); setOverKey(key); } } : undefined}
                    onDragLeave={hostCanMove ? () => setOverKey((k) => (k === key ? null : k)) : undefined}
                    onDrop={hostCanMove ? (e) => { e.preventDefault(); finishMove(team, slot); } : undefined}
                    className="relative rounded-xl transition"
                    style={isOver ? { outline: `2px dashed ${TEAM_TONE[team].accent}`, outlineOffset: 3 } : undefined}
                  >
                    {p ? (
                      <PlayerCard
                        player={p}
                        seat={slot}
                        accent={TEAM_TONE[team].accent}
                        canSwap={
                          !!me && !p.is_me && p.team !== me.team && match.status === 'waiting' &&
                          !me.ready && !p.ready && !involvedInSwap(me.id) && !involvedInSwap(p.id)
                        }
                        busy={busy}
                        onSwap={() => onRequestSwap(p.id)}
                        draggable={hostCanMove}
                        onDragStart={() => setDragId(p.id)}
                        onDragEnd={() => { setDragId(null); setOverKey(null); }}
                      />
                    ) : (
                      <div className="flex min-h-[132px] items-center justify-center rounded-xl border border-dashed border-white/15 bg-black/30 text-xs font-bold uppercase tracking-widest text-white/35">
                        Open slot — invite with code {match.room_code}
                      </div>
                    )}
                    {isOver && dragged && (
                      <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
                        <span className="rounded-full bg-black/85 px-3 py-1 text-[11px] font-black uppercase tracking-widest" style={{ color: TEAM_TONE[team].accent }}>
                          {p ? `Swap ${dragged.display_name} ⇄ ${p.display_name}` : `Move ${dragged.display_name} here`}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}

        {inCountdown && countdown !== null && (
          <div className="absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-black/75 backdrop-blur-sm">
            <div className="text-[96px] font-black leading-none text-white">{countdown}</div>
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          disabled={busy || !me || inCountdown || iAmReady}
          onClick={() => onReady(true)}
          title={iAmReady ? 'Ready cannot be withdrawn' : undefined}
          className="rounded-xl px-8 py-3 text-sm font-black transition disabled:opacity-60"
          style={{ background: iAmReady ? 'rgba(255,255,255,0.1)' : '#e2b714', color: iAmReady ? '#fff' : '#323437' }}
        >
          {iAmReady ? 'Ready ✓' : 'Ready'}
        </button>
      </div>
    </div>
  );
}

function PlayerCard({
  player, seat, accent, canSwap, busy, onSwap, draggable, onDragStart, onDragEnd,
}: {
  player: TeamPlayer; seat: number; accent: string; canSwap: boolean; busy: boolean; onSwap: () => void;
  draggable?: boolean; onDragStart?: () => void; onDragEnd?: () => void;
}) {
  return (
    <div
      draggable={draggable}
      onDragStart={draggable ? (e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', player.id); onDragStart?.(); } : undefined}
      onDragEnd={draggable ? onDragEnd : undefined}
      className={`flex min-h-[132px] flex-col justify-between rounded-xl border bg-black/60 p-4 ${draggable ? 'cursor-grab active:cursor-grabbing' : ''}`}
      style={{ borderColor: player.is_me ? accent : 'rgba(255,255,255,0.1)' }}
    >
      <div className="flex items-start justify-between gap-2">
        <Avatar style={player.avatar_style} seed={player.avatar_seed} name={player.display_name} size={44} />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Slot {seat}</p>
          <p className="truncate text-base font-bold text-white">
            {player.display_name}
            {player.is_me && <span className="ml-2 rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-bold uppercase text-white/60">You</span>}
          </p>
          <p className="mt-0.5 font-mono text-xs tracking-widest text-white/40">
            {player.is_guest ? 'Guest' : `#${player.player_code ?? '----'}`}
            {player.is_host && <span className="ml-2 font-sans font-bold uppercase text-yellow-300/80">Host</span>}
          </p>
        </div>
        <span
          className="shrink-0 rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-widest"
          style={{
            background: player.ready ? 'rgba(226,183,20,0.18)' : 'rgba(255,255,255,0.06)',
            color: player.ready ? '#e2b714' : 'rgba(255,255,255,0.45)',
          }}
        >
          {player.ready ? 'Ready' : 'Not ready'}
        </span>
      </div>
      <div className="mt-3 flex items-center justify-between">
        <span className={`text-[10px] font-bold uppercase tracking-widest ${player.connected ? 'text-green-400/70' : 'text-red-400/70'}`}>
          {player.connected ? 'Connected' : 'Disconnected'}
        </span>
        {canSwap && (
          <button
            type="button"
            disabled={busy}
            onClick={onSwap}
            className="rounded-lg border border-white/20 bg-white/10 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-white/20 disabled:opacity-50"
          >
            Request swap
          </button>
        )}
      </div>
    </div>
  );
}
