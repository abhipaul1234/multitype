'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { MdArrowBack, MdGroup } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';
import CreateRoomLoader from '@/components/CreateRoomLoader';
import AppSidebar from '@/components/AppSidebar';
import { DURATION_OPTIONS, DEFAULT_DIFFICULTY, DEFAULT_MATCH_DURATION, type DurationSeconds } from '@/components/typing/textSources';

type Mode = '2v2' | '1v2';
type Difficulty = 'easy' | 'hard';

const MODES: { id: Mode; title: string; blurb: string }[] = [
  { id: '2v2', title: '2v2 Battle', blurb: 'Two teams of two players.' },
  { id: '1v2', title: '1v2 Battle', blurb: 'One solo player against a team of two.' },
];

export default function TeamBattleClient() {
  const router = useRouter();
  const params = useSearchParams();
  const supabase = useMemo(() => createClient(), []);

  const [mode, setMode] = useState<Mode>('2v2');
  const [difficulty, setDifficulty] = useState<Difficulty>(DEFAULT_DIFFICULTY);
  const [duration, setDuration] = useState<DurationSeconds>(DEFAULT_MATCH_DURATION);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Invite links look like /2v2?code=1234
  useEffect(() => {
    const c = params.get('code');
    if (c && /^\d{4}$/.test(c)) setCode(c);
  }, [params]);

  /** Ensures a session (guest if needed) and returns the display name. */
  const ensureIdentity = async (): Promise<string> => {
    let { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
      const { data, error: e } = await supabase.auth.signInAnonymously();
      if (e) throw e;
      session = data.session;
    }
    if (!session?.access_token) throw new Error('Could not establish a session. Please try again.');
    const { data: { user } } = await supabase.auth.getUser();
    return user?.user_metadata?.username || 'Guest';
  };

  const create = async () => {
    if (busy) return;
    setBusy(true);
    setCreating(true);
    setError(null);
    try {
      const name = await ensureIdentity();
      const { data, error: e } = await supabase.rpc('team_create_room', {
        p_display_name: name, p_mode: mode, p_difficulty: difficulty, p_duration_seconds: duration,
      });
      if (e) throw e;
      router.push(`/2v2/lobby/${data.match_id}`);
    } catch (e: any) {
      setError(e?.message || 'Could not create the room.');
      setCreating(false);
      setBusy(false);
    }
  };

  const join = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (!/^\d{4}$/.test(code)) {
      setError('Room code must be 4 digits.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const name = await ensureIdentity();
      const { data, error: e } = await supabase.rpc('team_join_room', { p_room_code: code, p_display_name: name });
      if (e) throw e;
      router.push(`/2v2/lobby/${data.match_id}`);
    } catch (e: any) {
      setError(e?.message || 'Could not join the room.');
      setBusy(false);
    }
  };

  /** Watch a live room without playing (up to 5 spectators per room). */
  const watch = async () => {
    if (busy) return;
    if (!/^\d{4}$/.test(code)) {
      setError('Room code must be 4 digits.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const name = await ensureIdentity();
      const { data, error: e } = await supabase.rpc('spectate_join', { p_kind: 'team', p_room_code: code, p_display_name: name });
      if (e) throw e;
      router.push(`/spectate/team/${data.match_id}?code=${code}`);
    } catch (e: any) {
      setError(e?.message || 'Could not open the room as a spectator.');
      setBusy(false);
    }
  };

  return (
    <main
      className="relative flex min-h-screen w-full items-center justify-center bg-cover bg-center bg-no-repeat pl-[72px] md:pl-48"
      style={{ backgroundImage: "url('/wallpapers/2v2_page.jpg')" }}
    >
      <AppSidebar />
      {creating && <CreateRoomLoader message="Creating your team room…" />}
      <div className="absolute inset-0 bg-black/60" aria-hidden="true" />

      <Link
        href="/"
        id="btn-back-home-2v2"
        className="absolute left-[84px] md:left-[204px] top-6 z-20 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white/60 transition-all hover:bg-white/10 hover:text-white"
        style={{ backdropFilter: 'blur(8px)' }}
      >
        <MdArrowBack size={15} /> Home
      </Link>

      <div
        className="relative z-10 mx-4 flex w-full max-w-lg flex-col items-center gap-6 rounded-2xl px-8 py-10 text-center"
        style={{
          background: 'rgba(0,0,0,0.55)',
          backdropFilter: 'blur(18px)',
          WebkitBackdropFilter: 'blur(18px)',
          border: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 12px 48px rgba(0,0,0,0.5)',
        }}
      >
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/15 bg-black/60">
          <MdGroup size={26} className="text-white/80" />
        </div>
        <div>
          <p className="mb-1 text-xs font-bold uppercase tracking-widest text-yellow-400">Team Battle</p>
          <h1 className="text-3xl font-black tracking-tight text-white">Choose your battle</h1>
          <p className="mt-2 text-sm text-white/50">Team score is the average of each player&apos;s score (WPM × accuracy).</p>
        </div>

        {error && (
          <div role="alert" className="w-full rounded border border-red-500/30 bg-red-500/20 p-3 text-sm text-red-200">{error}</div>
        )}

        <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Battle mode">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              id={`btn-team-mode-${m.id}`}
              onClick={() => setMode(m.id)}
              className="rounded-xl border px-4 py-4 text-left transition"
              style={{
                borderColor: mode === m.id ? '#e2b714' : 'rgba(255,255,255,0.12)',
                background: mode === m.id ? 'rgba(226,183,20,0.12)' : 'rgba(0,0,0,0.4)',
              }}
            >
              <div className="text-base font-black text-white">{m.title}</div>
              <div className="mt-1 text-xs text-white/50">{m.blurb}</div>
            </button>
          ))}
        </div>

        <div className="flex w-full flex-col gap-2">
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Difficulty</p>
          <div className="flex w-full overflow-hidden rounded-xl border border-white/15" role="group" aria-label="Difficulty">
            {(['easy', 'hard'] as Difficulty[]).map((d) => (
              <button
                key={d}
                type="button"
                id={`btn-team-difficulty-${d}`}
                aria-pressed={difficulty === d}
                onClick={() => setDifficulty(d)}
                className="flex-1 px-3 py-2 text-xs font-black uppercase tracking-widest transition"
                style={{
                  background: difficulty === d ? 'rgba(226,183,20,0.22)' : 'rgba(0,0,0,0.3)',
                  color: difficulty === d ? '#fff' : 'rgba(255,255,255,0.45)',
                }}
              >
                {d === 'easy' ? 'Easy · words' : 'Hard · paragraphs'}
              </button>
            ))}
          </div>
        </div>

        <div className="flex w-full flex-col gap-2">
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Round length</p>
          <div className="flex w-full overflow-hidden rounded-xl border border-white/15" role="group" aria-label="Round length">
            {DURATION_OPTIONS.map((d) => (
              <button
                key={d}
                type="button"
                id={`btn-team-duration-${d}`}
                aria-pressed={duration === d}
                onClick={() => setDuration(d)}
                className="flex-1 px-3 py-2 text-xs font-black tracking-widest transition"
                style={{
                  background: duration === d ? 'rgba(226,183,20,0.22)' : 'rgba(0,0,0,0.3)',
                  color: duration === d ? '#fff' : 'rgba(255,255,255,0.45)',
                }}
              >
                {d}s
              </button>
            ))}
          </div>
        </div>

        <button
          id="btn-team-create"
          type="button"
          onClick={create}
          disabled={busy}
          className="w-full rounded-xl px-6 py-3.5 text-sm font-black transition hover:scale-[1.01] disabled:opacity-50"
          style={{ background: '#e2b714', color: '#323437' }}
        >
          Create {mode} room
        </button>

        <div className="flex w-full items-center gap-3">
          <div className="h-px w-full bg-white/10" />
          <span className="text-xs font-bold uppercase text-white/30">or</span>
          <div className="h-px w-full bg-white/10" />
        </div>

        <form onSubmit={join} className="flex w-full gap-2">
          <input
            id="input-team-code"
            type="text"
            inputMode="numeric"
            placeholder="4-digit invite code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
            disabled={busy}
            className="w-full rounded-xl border border-white/10 bg-black/50 px-4 py-3 text-center font-mono text-lg tracking-widest text-white outline-none placeholder:text-white/25 focus:border-white/30"
          />
          <button
            id="btn-team-join"
            type="submit"
            disabled={busy || code.length !== 4}
            className="rounded-xl border border-white/15 bg-black/70 px-6 py-3 font-bold text-white transition hover:bg-black/90 disabled:opacity-50"
          >
            Join
          </button>
          <button
            id="btn-team-watch"
            type="button"
            onClick={() => void watch()}
            disabled={busy || code.length !== 4}
            title="Watch this room without playing"
            className="rounded-xl border border-white/10 bg-black/40 px-4 py-3 text-sm font-bold text-white/70 transition hover:bg-black/70 disabled:opacity-50"
          >
            Watch
          </button>
        </form>
      </div>
    </main>
  );
}
