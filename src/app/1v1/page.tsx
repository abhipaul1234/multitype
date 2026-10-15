'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { MdArrowBack, MdSportsEsports, MdLogin } from 'react-icons/md';
import VsIcon from '@/components/icons/VsIcon';
import { createClient } from '@/lib/supabase/client';
import type { User } from '@supabase/supabase-js';
import CreateRoomLoader from '@/components/CreateRoomLoader';
import AppSidebar from '@/components/AppSidebar';
import { DURATION_OPTIONS, DEFAULT_DURATION, type Difficulty, type DurationSeconds } from '@/components/typing/textSources';

const DIFFICULTY_LABEL: Record<Difficulty, string> = {
  easy: 'Easy (random words)',
  hard: 'Hard (paragraphs)',
};

// PostgREST says this when an RPC from a not-yet-applied migration is called.
const isMissingFunction = (err: { code?: string; message?: string } | null) =>
  !!err && (err.code === 'PGRST202' || /schema cache|could not find the function/i.test(err.message || ''));

export default function OneVsOnePage() {
  const [roomCode, setRoomCode] = useState('');
  const [loading, setLoading] = useState(false);
  // Dedicated Create Room loading screen. Stays up until navigation or until creation fails.
  const [creating, setCreating] = useState(false);
  const [difficulty, setDifficulty] = useState<Difficulty>('hard');
  const [duration, setDuration] = useState<DurationSeconds>(DEFAULT_DURATION);
  // Set when the typed room code belongs to a room whose difficulty differs from the selection.
  const [mismatch, setMismatch] = useState<{ code: string; roomDifficulty: Difficulty; roomDuration: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const router = useRouter();
  const supabase = createClient();

  useEffect(() => {
    let active = true;

    const restoreSession = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!active) return;

        setUser(session?.user ?? null);
      } finally {
        if (active) setIsInitializing(false);
      }
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!active) return;
      setUser(session?.user ?? null);
    });

    restoreSession();

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [supabase.auth]);

  useEffect(() => {
    if (!creating) return;
    const t = setTimeout(() => setCreating(false), 20000);
    return () => clearTimeout(t);
  }, [creating]);

  /** Resolves true when the action completed, false when it failed (error already shown). */
  const handleAuthAndExecute = async (action: (currentUser: User) => Promise<void>): Promise<boolean> => {
    setLoading(true);
    setError(null);
    try {
      // React state is only for display. Always resolve the current persisted
      // session immediately before an RPC so its JWT is attached to the call.
      let { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;

      if (!session?.access_token) {
        const { data, error: signInError } = await supabase.auth.signInAnonymously();
        if (signInError) {
          if (signInError.message.toLowerCase().includes('anonymous sign-ins are disabled')) {
            throw new Error(
              `Guest sign-in is disabled in this Supabase project. Enable Anonymous Sign-Ins in Supabase Auth before using guest rooms. (${signInError.message})`
            );
          }
          throw signInError;
        }
        session = data.session;
      }

      if (!session?.access_token) {
        throw new Error('Supabase did not establish a session. Please try again.');
      }

      // Validate the session with Auth before relying on it. The RPC still
      // authorizes independently from the JWT sent by this browser client.
      const { data: { user: currentUser }, error: userError } = await supabase.auth.getUser();
      if (userError) throw userError;
      if (!currentUser) throw new Error('Supabase could not verify your session. Please try again.');

      setUser(currentUser);
      await action(currentUser);
      return true;
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An unexpected error occurred.');
      return false;
    } finally {
      setLoading(false);
    }
  };

  const handleCreateRoom = () => {
    if (loading || creating) return; // no duplicate clicks while pending
    setCreating(true);
    void handleAuthAndExecute(async (currentUser) => {
      const displayName = currentUser?.user_metadata?.username || 'Guest';

      let { data, error } = await supabase.rpc('create_1v1_room_v2', {
        p_display_name: displayName,
        p_difficulty: difficulty,
        p_duration_seconds: duration,
      });

      if (isMissingFunction(error)) {
        // Duration migration (020) not applied yet.
        if (duration !== DEFAULT_DURATION) {
          throw new Error('Choosing a round length needs database migration 020. Apply it in Supabase, then try again.');
        }
        if (difficulty === 'easy') {
          throw new Error('Easy mode needs database migration 013 (create_1v1_room_v2). Apply it in Supabase, then try again.');
        }
        const keys = Array.from({ length: 10 }, (_, i) => `PASSAGE ${String(i + 1).padStart(2, '0')}`);
        ({ data, error } = await supabase.rpc('create_1v1_room', {
          p_display_name: displayName,
          p_passage_key: keys[Math.floor(Math.random() * keys.length)],
        }));
      }

      if (error) throw error;
      
      if (!data || !data.match_id) {
        throw new Error('Room could not be created. Please try again.');
      }

      // Keep the loading screen up: this page unmounts once the lobby route takes over.
      router.push(`/1v1/lobby/${data.match_id}`);
    }).then((ok) => {
      if (!ok) setCreating(false); // failure: remove the overlay so the error is visible
    });
  };

  const doJoin = (code: string) => {
    setMismatch(null);
    void handleAuthAndExecute(async (currentUser) => {
      const displayName = currentUser?.user_metadata?.username || 'Guest';

      const { data, error } = await supabase.rpc('join_1v1_room', {
        p_room_code: code,
        p_display_name: displayName,
      });

      if (error) throw error;

      if (data && data.match_id) {
        router.push(`/1v1/lobby/${data.match_id}`);
      }
    });
  };

  const handleJoinRoom = (e: React.FormEvent) => {
    e.preventDefault();
    if (roomCode.length !== 4) {
      setError('Room code must be 4 digits.');
      return;
    }
    if (loading) return;

    // The room's stored difficulty is authoritative. If it differs from the selection, say so
    // and let the player decide before anything changes.
    void handleAuthAndExecute(async () => {
      const { data, error } = await supabase.rpc('get_room_difficulty', { p_room_code: roomCode });
      if (error && !isMissingFunction(error)) throw error;

      const roomDifficulty = data?.found ? (data.difficulty as Difficulty) : null;
      const roomDuration: number = data?.found ? (data.duration_seconds ?? DEFAULT_DURATION) : DEFAULT_DURATION;
      if (roomDifficulty && (roomDifficulty !== difficulty || roomDuration !== duration)) {
        setMismatch({ code: roomCode, roomDifficulty, roomDuration });
        return;
      }
      doJoin(roomCode);
    });
  };

  if (isInitializing) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-black text-white">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
      </main>
    );
  }

  return (
    <main
      className="relative flex min-h-screen w-full items-center justify-center bg-cover bg-center bg-no-repeat pl-[72px] md:pl-48"
      style={{ backgroundImage: "url('/wallpapers/1v1_v2.png'), url('/wallpapers/1v1_new.png')" }}
    >
      <AppSidebar />
      {creating && <CreateRoomLoader />}

      <div className="absolute inset-0 bg-black/50" aria-hidden="true" />

      <Link
        href="/"
        className="absolute left-[84px] md:left-[204px] top-6 z-20 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white/60 transition-all hover:bg-white/10 hover:text-white"
        style={{ backdropFilter: 'blur(8px)' }}
      >
        <MdArrowBack size={15} />
        Home
      </Link>

      <div
        className="relative z-10 flex w-full max-w-md flex-col items-center gap-6 rounded-2xl px-8 py-10 text-center mx-4"
        style={{
          background: 'rgba(0, 0, 0, 0.45)',
          backdropFilter: 'blur(18px)',
          border: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 12px 48px rgba(0,0,0,0.5)',
        }}
      >
        <div
          className="flex h-14 w-14 items-center justify-center rounded-2xl"
          style={{ background: 'rgba(0,0,0,0.55)', border: '1px solid rgba(255,255,255,0.15)' }}
        >
          <VsIcon size={26} className="text-white/80" />
        </div>

        <div>
          <h1 className="text-3xl font-black tracking-tight text-white sm:text-4xl">
            1v1 Arena
          </h1>
          <p className="mt-2 text-sm text-white/50">
            Head-to-head typing duel. Highest Final Score (WPM × accuracy) wins.
          </p>
        </div>

        {error && (
          <div className="w-full rounded bg-red-500/20 p-3 text-sm text-red-200 border border-red-500/30">
            {error}
          </div>
        )}

        <div className="w-full flex flex-col gap-2">
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Difficulty</p>
          <div
            className="flex w-full overflow-hidden rounded-xl"
            style={{ border: '1px solid rgba(255,255,255,0.12)' }}
            role="group"
            aria-label="Difficulty"
          >
            {(['easy', 'hard'] as Difficulty[]).map((d) => (
              <button
                key={d}
                type="button"
                id={`btn-1v1-difficulty-${d}`}
                onClick={() => {
                  setDifficulty(d);
                  setMismatch(null);
                }}
                aria-pressed={difficulty === d}
                className="flex flex-1 flex-col items-center px-3 py-2 transition-all"
                style={{
                  background: difficulty === d ? '#ffffff' : 'rgba(0,0,0,0.35)',
                  color: difficulty === d ? '#111113' : 'rgba(255,255,255,0.5)',
                }}
              >
                <span className="text-xs font-black uppercase tracking-widest">{d === 'easy' ? 'Easy' : 'Hard'}</span>
                <span className="text-[10px] font-medium opacity-70">{d === 'easy' ? 'Random words' : 'Paragraphs'}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="w-full flex flex-col gap-2">
          <p className="text-[10px] font-bold uppercase tracking-widest text-white/40">Round length</p>
          <div
            className="flex w-full overflow-hidden rounded-xl"
            style={{ border: '1px solid rgba(255,255,255,0.12)' }}
            role="group"
            aria-label="Round length"
          >
            {DURATION_OPTIONS.map((d) => (
              <button
                key={d}
                type="button"
                id={`btn-1v1-duration-${d}`}
                onClick={() => {
                  setDuration(d);
                  setMismatch(null);
                }}
                aria-pressed={duration === d}
                className="flex-1 px-3 py-2 text-xs font-black tracking-widest transition-all"
                style={{
                  background: duration === d ? '#ffffff' : 'rgba(0,0,0,0.35)',
                  color: duration === d ? '#111113' : 'rgba(255,255,255,0.5)',
                }}
              >
                {d}s
              </button>
            ))}
          </div>
        </div>

        <div className="w-full flex flex-col gap-4">
          <button
            onClick={handleCreateRoom}
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-xl px-6 py-3.5 text-sm font-bold text-white transition-all hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ background: 'rgba(12,12,14,0.92)', border: '1px solid rgba(255,255,255,0.18)' }}
          >
            <MdSportsEsports size={18} />
            {loading ? 'Creating...' : (!user || user.is_anonymous ? 'Create Room (as Guest)' : 'Create Room')}
          </button>

          <div className="flex items-center gap-3">
            <div className="h-px w-full bg-white/10" />
            <span className="text-xs font-bold uppercase text-white/30">or</span>
            <div className="h-px w-full bg-white/10" />
          </div>

          <form onSubmit={handleJoinRoom} className="flex gap-2">
            <input
              type="text"
              placeholder="4-digit code"
              value={roomCode}
              onChange={(e) => setRoomCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
              disabled={loading}
              className="w-full rounded-xl bg-black/40 px-4 py-3 text-center text-lg font-mono tracking-widest text-white placeholder-white/20 outline-none border border-white/10 focus:border-indigo-500/50"
            />
            <button
              type="submit"
              disabled={loading || roomCode.length !== 4}
              className="rounded-xl border border-white/15 bg-black/70 px-6 py-3 font-bold text-white transition-all hover:bg-black/90 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Join
            </button>
          </form>

          {mismatch && (
            <div
              role="alert"
              className="w-full rounded-xl border border-amber-400/30 bg-amber-400/10 p-4 text-left text-sm text-amber-100"
            >
              <p className="font-bold">
                Room {mismatch.code} uses {DIFFICULTY_LABEL[mismatch.roomDifficulty]}, {mismatch.roomDuration}s.
              </p>
              <p className="mt-1 text-xs text-amber-100/70">
                You selected {DIFFICULTY_LABEL[difficulty]}, {duration}s. A room&apos;s settings are fixed by its creator,
                so you would play {DIFFICULTY_LABEL[mismatch.roomDifficulty]}, {mismatch.roomDuration}s.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => doJoin(mismatch.code)}
                  disabled={loading}
                  className="flex-1 rounded-lg border border-white/15 bg-black/80 py-2 text-xs font-bold text-white hover:bg-black disabled:opacity-50"
                >
                  Join this room
                </button>
                <button
                  type="button"
                  onClick={() => setMismatch(null)}
                  className="flex-1 rounded-lg border border-white/10 bg-white/10 py-2 text-xs font-bold text-white hover:bg-white/20"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        {(!user || user.is_anonymous) && (
          <p className="mt-4 text-xs text-white/40">
            You are playing as a Guest. To earn points and save match history,{' '}
            <Link href="/login" className="text-indigo-400 hover:underline">
              log in
            </Link>.
          </p>
        )}
      </div>
    </main>
  );
}
