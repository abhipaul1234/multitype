'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { MdArrowBack, MdVisibility } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';
import Avatar from '@/components/Avatar';

/**
 * Read-only view of a live 1v1 / team room. A spectator never occupies a seat: everything here comes from
 * `spectate_get_state` (polled; it doubles as the heartbeat) and from listen-only Realtime broadcasts
 * (live WPM / accuracy / progress). There is no control that sends anything to the room.
 */

type Kind = 'team' | '1v1';

interface SpecPlayer {
  id: string;
  team?: 'A' | 'B';
  slot: number;
  display_name: string;
  is_guest: boolean;
  is_host: boolean;
  ready: boolean;
  connected: boolean;
  forfeited?: boolean;
  avatar_style?: string | null;
  avatar_seed?: string | null;
  live_id?: string; // 1v1: id used by the live broadcasts
  final_wpm: number | null;
  final_accuracy: number | null;
  final_progress: number | null;
  final_score: number | null;
  finished: boolean;
}

interface SpecState {
  match: {
    id: string;
    room_code: string;
    status: 'waiting' | 'ready' | 'countdown' | 'active' | 'completed' | 'cancelled';
    mode: string;
    difficulty: 'easy' | 'hard';
    duration_seconds: number;
    started_at: string | null;
    winner_team?: 'A' | 'B' | 'draw' | null;
    team_a_score?: number | null;
    team_b_score?: number | null;
    winner_player_id?: string | null;
    end_reason?: string | null;
  };
  players: SpecPlayer[];
  spectator_count: number;
  server_now: string;
}

interface Live { wpm: number; accuracy: number; progress: number }

const POLL_MS = 2000;
const TONE = { A: '#e2b714', B: '#67b2d6', P: '#a5b4fc' } as const;

export default function SpectatorRoom({ kind, matchId }: { kind: Kind; matchId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const code = params.get('code');
  const supabase = useMemo(() => createClient(), []);

  const [state, setState] = useState<SpecState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, Live>>({});
  const [tick, setTick] = useState(0);
  const offsetRef = useRef(0);
  const rejoinedRef = useRef(false);
  const mountedRef = useRef(true);
  const leftRef = useRef(false);

  const fetchState = useCallback(async () => {
    const { data, error: e } = await supabase.rpc('spectate_get_state', { p_kind: kind, p_match_id: matchId });
    if (e) {
      // Expired spectator seat (refresh / long disconnect): take it again once, if there is still a place.
      if (/not spectating/i.test(e.message) && code && !rejoinedRef.current) {
        rejoinedRef.current = true;
        const { data: j, error: je } = await supabase.rpc('spectate_join', { p_kind: kind, p_room_code: code, p_display_name: 'Spectator' });
        if (je) { setError(je.message); return; }
        if (j?.match_id === matchId) { rejoinedRef.current = false; void fetchState(); return; }
      }
      setError(e.message);
      return;
    }
    setError(null);
    offsetRef.current = Date.parse((data as SpecState).server_now) - Date.now();
    setState(data as SpecState);
  }, [supabase, kind, matchId, code]);

  useEffect(() => {
    void fetchState();
    const t = setInterval(() => void fetchState(), POLL_MS);
    return () => clearInterval(t);
  }, [fetchState]);

  // Listen-only live channel
  useEffect(() => {
    const topic = kind === 'team' ? `team:${matchId}` : `room:${matchId}`;
    const channel = supabase.channel(topic, { config: { private: true } });
    const onSnap = (msg: { payload: any }) => {
      const p = msg.payload;
      if (!p?.player_id) return;
      setLive((cur) => ({ ...cur, [p.player_id]: { wpm: p.wpm ?? 0, accuracy: p.accuracy ?? 100, progress: p.progress ?? 0 } }));
    };
    channel
      .on('broadcast', { event: kind === 'team' ? 'team_snapshot' : 'gameplay_snapshot' }, onSnap)
      .on('broadcast', { event: kind === 'team' ? 'team_changed' : 'match_status_changed' }, () => void fetchState())
      .on('broadcast', { event: 'player_state_changed' }, () => void fetchState())
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [supabase, kind, matchId, fetchState]);

  // Free the spectator seat when the page is really closed (deferred so a Strict Mode remount cancels it).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setTimeout(() => {
        if (mountedRef.current || leftRef.current) return;
        leftRef.current = true;
        supabase.rpc('spectate_leave', { p_kind: kind, p_match_id: matchId }).then(() => undefined);
      }, 400);
    };
  }, [supabase, kind, matchId]);

  const status = state?.match.status;
  useEffect(() => {
    if (status !== 'countdown' && status !== 'active') return;
    const t = setInterval(() => setTick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [status]);

  const stop = async () => {
    leftRef.current = true;
    await supabase.rpc('spectate_leave', { p_kind: kind, p_match_id: matchId });
    router.push(kind === 'team' ? '/2v2' : '/1v1');
  };

  const backHref = kind === 'team' ? '/2v2' : '/1v1';

  if (error && !state) {
    return (
      <Frame>
        <div className="rounded-2xl border border-white/10 bg-black/60 p-8 text-center text-white">
          <p className="mb-4 font-bold">{error}</p>
          <Link href={backHref} className="rounded-xl bg-white/10 px-5 py-2 text-sm font-bold hover:bg-white/20">Back</Link>
        </div>
      </Frame>
    );
  }
  if (!state) {
    return (
      <Frame>
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-yellow-400 border-t-transparent" />
      </Frame>
    );
  }

  void tick;
  const { match, players } = state;
  const nowMs = Date.now() + offsetRef.current;
  const startMs = match.started_at ? Date.parse(match.started_at) : null;
  const toStart = startMs !== null ? Math.ceil((startMs - nowMs) / 1000) : null;
  const remaining = startMs !== null ? Math.max(0, Math.ceil((startMs + match.duration_seconds * 1000 - nowMs) / 1000)) : match.duration_seconds;
  const finished = match.status === 'completed';

  const groups: { key: string; title: string; tone: string; members: SpecPlayer[] }[] =
    kind === 'team'
      ? (['A', 'B'] as const).map((t) => ({
          key: t, title: `Team ${t}`, tone: TONE[t],
          members: players.filter((p) => p.team === t).sort((a, b) => a.slot - b.slot),
        }))
      : players.map((p) => ({ key: p.id, title: `Player ${p.slot}`, tone: TONE.P, members: [p] }));

  const liveOf = (p: SpecPlayer): Live | null => live[kind === 'team' ? p.id : (p.live_id ?? '')] ?? null;

  const headline =
    match.status === 'waiting' || match.status === 'ready' ? 'Waiting in the lobby'
    : match.status === 'countdown' ? `Starting in ${Math.max(0, toStart ?? 0)}`
    : match.status === 'active' ? `${remaining}s left`
    : match.status === 'cancelled' ? 'This room was closed'
    : resultLine(kind, match, players);

  return (
    <Frame>
      <div className="flex w-full max-w-5xl flex-col items-center gap-6 px-4 py-10 text-white">
        <div className="fixed left-4 top-4 z-30 flex items-center gap-2">
          <button type="button" onClick={() => void stop()}
            className="flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-2 text-xs font-bold text-white/70 hover:bg-white/20">
            <MdArrowBack size={15} /> Stop watching
          </button>
        </div>

        <div className="flex flex-col items-center gap-2 text-center">
          <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-white/50">
            <MdVisibility size={15} /> Spectating · {kind === 'team' ? match.mode : '1v1'} · {match.difficulty === 'easy' ? 'Easy' : 'Hard'} · {match.duration_seconds}s
          </p>
          <div className="rounded-xl border border-white/15 bg-black/50 px-5 py-1.5 font-mono text-2xl font-black tracking-[0.3em]">{match.room_code}</div>
          <p className="text-[11px] text-white/40">{state.spectator_count} watching</p>
          <p className="mt-2 text-3xl font-black tabular-nums" style={{ color: match.status === 'active' && remaining <= 10 ? '#ca4754' : '#e2b714' }}>{headline}</p>
        </div>

        <div className={`grid w-full gap-5 ${kind === 'team' ? 'md:grid-cols-2' : 'md:grid-cols-2'}`}>
          {groups.map((g) => (
            <section key={g.key} className="rounded-2xl p-4" style={{ border: `1px solid ${g.tone}55`, background: 'rgba(0,0,0,0.45)' }}>
              <h2 className="mb-3 text-sm font-black uppercase tracking-widest" style={{ color: g.tone }}>
                {g.title}
                {finished && kind === 'team' && (
                  <span className="ml-2 font-mono text-white/70">{(g.key === 'A' ? match.team_a_score : match.team_b_score) ?? 0}</span>
                )}
              </h2>
              <div className="flex flex-col gap-3">
                {g.members.length === 0 && <p className="py-6 text-center text-xs font-bold uppercase tracking-widest text-white/30">Open slot</p>}
                {g.members.map((p) => (
                  <PlayerRow key={p.id} p={p} live={liveOf(p)} status={match.status} accent={g.tone} />
                ))}
              </div>
            </section>
          ))}
        </div>

        <p className="text-center text-xs text-white/30">
          You are watching only: spectators cannot type, ready up, swap seats or change the result.
        </p>
      </div>
    </Frame>
  );
}

function resultLine(kind: Kind, m: SpecState['match'], players: SpecPlayer[]): string {
  if (kind === 'team') {
    return m.winner_team === 'draw' ? 'Draw' : m.winner_team ? `Team ${m.winner_team} wins` : 'Finished';
  }
  const w = players.find((p) => p.id === m.winner_player_id);
  return w ? `${w.display_name} wins` : 'Draw';
}

function PlayerRow({ p, live, status, accent }: { p: SpecPlayer; live: Live | null; status: string; accent: string }) {
  const done = status === 'completed';
  const wpm = done ? p.final_wpm : live?.wpm;
  const acc = done ? p.final_accuracy : live?.accuracy;
  const progress = done ? p.final_progress : live?.progress;
  const showStats = status === 'active' || done;
  return (
    <div className="rounded-xl border border-white/10 bg-black/50 p-4">
      <div className="flex items-center gap-3">
        <Avatar style={p.avatar_style} seed={p.avatar_seed} name={p.display_name} size={40} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-bold">{p.display_name}{p.is_host && <span className="ml-2 text-[10px] font-bold uppercase text-yellow-300/80">Host</span>}</p>
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">
            {p.is_guest ? 'Guest' : 'Registered'} · <span className={p.connected ? 'text-green-400/80' : 'text-red-400/80'}>{p.connected ? 'Connected' : 'Disconnected'}</span>
            {p.forfeited ? ' · Forfeited' : ''}
          </p>
        </div>
        {(status === 'waiting' || status === 'ready') && (
          <span className="rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-widest"
            style={{ background: p.ready ? 'rgba(226,183,20,0.18)' : 'rgba(255,255,255,0.06)', color: p.ready ? '#e2b714' : 'rgba(255,255,255,0.45)' }}>
            {p.ready ? 'Ready' : 'Not ready'}
          </span>
        )}
      </div>
      {showStats && (
        <div className="mt-3">
          <div className="flex items-baseline gap-6">
            <Stat label="WPM" value={wpm == null ? '–' : String(Math.round(wpm * 10) / 10)} color="#e2b714" />
            <Stat label="ACC" value={acc == null ? '–' : `${Math.round(acc * 10) / 10}%`} color="#fff" />
            {done && p.final_score != null && <Stat label="Score" value={String(p.final_score)} color="#a5b4fc" />}
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div className="h-full rounded-full transition-all duration-300" style={{ width: `${Math.min(100, progress ?? 0)}%`, background: accent }} />
          </div>
          <p className="mt-1 text-right text-[10px] text-white/40">{Math.round(progress ?? 0)}%</p>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">{label}</p>
      <p className="text-2xl font-black tabular-nums" style={{ color }}>{value}</p>
    </div>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <main className="flex min-h-screen w-full items-center justify-center" style={{ background: '#323437' }}>{children}</main>;
}
