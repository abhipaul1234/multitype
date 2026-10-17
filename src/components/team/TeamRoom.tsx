'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';
import TeamLobby from './TeamLobby';
import TeamArena from './TeamArena';
import TeamResults from './TeamResults';
import AppSidebar from '@/components/AppSidebar';
import type { TeamSnapshot, TeamState } from './teamTypes';

const POLL_MS = 2000;
const HEARTBEAT_MS = 5000;

/**
 * Orchestrates one team match: authoritative state comes from `team_get_state` (polled, plus
 * Realtime "team_changed" hints); live typing stats travel over the private `team:<id>` channel.
 */
export default function TeamRoom({ matchId }: { matchId: string }) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  const [state, setState] = useState<TeamState | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  const channelRef = useRef<RealtimeChannel | null>(null);
  const listenersRef = useRef(new Set<(s: TeamSnapshot) => void>());
  const offsetRef = useRef<number | null>(null); // serverNow - localNow
  const lastKeyRef = useRef('');
  const stateRef = useRef<TeamState | null>(null);
  const mountedRef = useRef(true);
  const leftRef = useRef(false);

  const applyState = useCallback((s: TeamState) => {
    const off = Date.parse(s.server_now) - Date.now();
    if (offsetRef.current === null || Math.abs(off - offsetRef.current) > 1500) offsetRef.current = off;
    const key = JSON.stringify({ m: s.match, p: s.players, w: s.swaps, me: s.me });
    if (key !== lastKeyRef.current) {
      lastKeyRef.current = key;
      stateRef.current = s;
      setState(s);
    }
  }, []);

  const fetchState = useCallback(async () => {
    const { data, error } = await supabase.rpc('team_get_state', { p_match_id: matchId });
    if (error) {
      if (/not a participant/i.test(error.message)) setFatal('You are not part of this team match.');
      return;
    }
    if (data) applyState(data as TeamState);
  }, [supabase, matchId, applyState]);

  const hint = useCallback(() => {
    void channelRef.current?.send({ type: 'broadcast', event: 'team_changed', payload: {} });
  }, []);

  // Leaving the lobby page without pressing Leave (sidebar link, browser Back) frees the seat right away, so that starting
  // or joining another room is not refused afterwards. Skipped while Ready (the server refuses it anyway) and when the page
  // only remounts (React Strict Mode / fast refresh): the leave is deferred and cancelled by the remount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setTimeout(() => {
        if (mountedRef.current || leftRef.current) return;
        const s = stateRef.current;
        const me = s?.players.find((p) => p.is_me);
        if (s && me && !me.ready && s.match.status === 'waiting') {
          leftRef.current = true;
          supabase.rpc('team_leave', { p_match_id: matchId }).then(() => undefined);
        }
      }, 400);
    };
  }, [supabase, matchId]);

  // Initial load + polling fallback
  useEffect(() => {
    void fetchState();
    const t = setInterval(() => void fetchState(), POLL_MS);
    return () => clearInterval(t);
  }, [fetchState]);

  // Heartbeat (reconnect-safe: the same seat is kept)
  useEffect(() => {
    // rpc() builders are lazy: .then() is what actually sends the request.
    const beat = () => { supabase.rpc('team_heartbeat', { p_match_id: matchId }).then(() => undefined); };
    beat();
    const t = setInterval(beat, HEARTBEAT_MS);
    return () => clearInterval(t);
  }, [supabase, matchId]);

  // Private Realtime channel
  useEffect(() => {
    const channel = supabase.channel(`team:${matchId}`, { config: { private: true } });
    channel
      .on('broadcast', { event: 'team_changed' }, () => void fetchState())
      .on('broadcast', { event: 'team_snapshot' }, (msg) => {
        const p = msg.payload as TeamSnapshot;
        listenersRef.current.forEach((fn) => fn(p));
      })
      .subscribe();
    channelRef.current = channel;
    return () => {
      channelRef.current = null;
      void supabase.removeChannel(channel);
    };
  }, [supabase, matchId, fetchState]);

  // Countdown ticker
  const status = state?.match.status;
  useEffect(() => {
    if (status !== 'countdown' && status !== 'active') return;
    const t = setInterval(() => setTick((n) => n + 1), 200);
    return () => clearInterval(t);
  }, [status]);

  const subscribeSnapshots = useCallback((fn: (s: TeamSnapshot) => void) => {
    listenersRef.current.add(fn);
    return () => { listenersRef.current.delete(fn); };
  }, []);

  const sendSnapshot = useCallback((s: TeamSnapshot) => {
    void channelRef.current?.send({ type: 'broadcast', event: 'team_snapshot', payload: s });
  }, []);

  const act = useCallback(async (fn: () => PromiseLike<{ data: any; error: any }>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const { data, error } = await fn();
      if (error) setNotice(error.message);
      else if (data?.match) applyState(data as TeamState);
      hint();
      await fetchState();
    } finally {
      setBusy(false);
    }
  }, [busy, applyState, fetchState, hint]);

  const others = useMemo(
    () => (state ? state.players.filter((p) => !p.is_me) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state?.players.map((p) => `${p.id}:${p.connected}`).join('|')],
  );

  if (fatal) {
    return (
      <Shell wallpaper>
        <div className="relative z-10 rounded-2xl border border-white/10 bg-black/70 p-8 text-center text-white">
          <p className="mb-4 font-bold">{fatal}</p>
          <Link href="/2v2" className="rounded-xl bg-white/10 px-5 py-2 text-sm font-bold hover:bg-white/20">Back to Team Battle</Link>
        </div>
      </Shell>
    );
  }
  if (!state) {
    return (
      <Shell>
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-yellow-400 border-t-transparent" />
      </Shell>
    );
  }

  const { match } = state;
  const offset = offsetRef.current ?? 0;
  const startMs = match.started_at ? Date.parse(match.started_at) - offset : null;
  void tick;
  const msToStart = startMs !== null ? startMs - Date.now() : null;
  const countdown = msToStart !== null ? Math.max(0, Math.ceil(msToStart / 1000)) : null;
  const me = state.players.find((p) => p.is_me) ?? null;

  const inArena =
    !!me && !!startMs && (match.status === 'active' || (match.status === 'countdown' && (msToStart as number) <= 0));

  const leave = async (emergency = false) => {
    const { error } = await supabase.rpc('team_leave', { p_match_id: matchId, p_emergency: emergency });
    if (error) {
      setNotice(error.message); // e.g. Ready players cannot leave: stay in the room
      return;
    }
    leftRef.current = true;
    hint();
    router.push('/2v2');
  };

  const forfeit = () => {
    if (!window.confirm('Forfeit? Your whole team loses the match.')) return;
    void act(() => supabase.rpc('team_forfeit', { p_match_id: matchId }));
  };

  if (match.status === 'cancelled') {
    return (
      <Shell wallpaper>
        <div className="relative z-10 rounded-2xl border border-white/10 bg-black/70 p-8 text-center text-white">
          <p className="mb-4 font-bold">This room was closed.</p>
          <Link href="/2v2" className="rounded-xl bg-white/10 px-5 py-2 text-sm font-bold hover:bg-white/20">Back to Team Battle</Link>
        </div>
      </Shell>
    );
  }

  if (match.status === 'completed') {
    return (
      <Shell wallpaper>
        <div className="relative z-10 flex w-full flex-col items-center px-4 py-10">
          {notice && <p className="mb-3 text-xs font-bold text-red-300">{notice}</p>}
          <TeamResults
            state={state}
            busy={busy}
            onRematch={async () => {
              if (busy) return;
              setBusy(true);
              setNotice(null);
              const { data, error } = await supabase.rpc('team_rematch', { p_match_id: matchId });
              setBusy(false);
              if (error) setNotice(error.message);
              else if (data?.match_id) router.push(`/2v2/lobby/${data.match_id}`);
            }}
            onExit={() => void leave()}
          />
        </div>
      </Shell>
    );
  }

  if (inArena && me) {
    return (
      <Shell>
        <div className="flex min-h-[calc(100vh-4rem)] w-full items-center justify-center px-4 py-8">
          <TeamArena
            supabase={supabase}
            matchId={matchId}
            difficulty={match.difficulty}
            passageKey={match.passage_key}
            textSeed={match.text_seed}
            startMs={startMs as number}
            durationSeconds={match.duration_seconds}
            myPlayerId={me.id}
            meInfo={{ name: me.display_name, avatarStyle: me.avatar_style, avatarSeed: me.avatar_seed }}
            others={others}
            subscribeSnapshots={subscribeSnapshots}
            sendSnapshot={sendSnapshot}
            onState={applyState}
            onForfeit={forfeit}
          />
        </div>
      </Shell>
    );
  }

  return (
    <Shell wallpaper>
      <div className="relative z-10 flex w-full flex-col items-center">
        {notice && (
          <p role="alert" className="mt-4 rounded-lg border border-red-400/30 bg-black/70 px-4 py-2 text-xs font-bold text-red-200">{notice}</p>
        )}
        <TeamLobby
          state={state}
          busy={busy}
          countdown={match.status === 'countdown' ? countdown : null}
          onReady={(ready) => void act(() => supabase.rpc('team_set_ready', { p_match_id: matchId, p_ready: ready }))}
          onRequestSwap={(targetId) => void act(() => supabase.rpc('team_request_swap', { p_match_id: matchId, p_target_player_id: targetId }))}
          onRespondSwap={(id, accept) => void act(() => supabase.rpc('team_respond_swap', { p_request_id: id, p_accept: accept }))}
          onCancelSwap={(id) => void act(() => supabase.rpc('team_cancel_swap', { p_request_id: id }))}
          onLeave={() => void leave()}
          onEmergencyLeave={() => void leave(true)}
          onHostMove={(playerId, team, slot) =>
            void act(() => supabase.rpc('team_host_move', { p_match_id: matchId, p_player_id: playerId, p_team: team, p_slot: slot }))}
          onForfeit={forfeit}
        />
      </div>
    </Shell>
  );
}

/** Page frame: wallpaper for lobby/results, plain charcoal for the typing arena. */
function Shell({ children, wallpaper }: { children: React.ReactNode; wallpaper?: boolean }) {
  return (
    <main
      className={`relative flex min-h-screen w-full items-start justify-center bg-cover bg-center bg-no-repeat ${wallpaper ? 'pl-[72px] md:pl-48' : ''}`}
      style={wallpaper ? { backgroundImage: "url('/wallpapers/2v2_page.jpg')" } : { background: '#323437' }}
    >
      {wallpaper && <AppSidebar />}
      {wallpaper && <div className="absolute inset-0 bg-black/65" aria-hidden="true" />}
      {children}
    </main>
  );
}
