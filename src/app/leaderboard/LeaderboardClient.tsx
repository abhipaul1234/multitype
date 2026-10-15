'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import Avatar from '@/components/Avatar';

type Entry = { rank: number; code: string | null; username: string; points: number; is_me: boolean; avatar_style?: string | null; avatar_seed?: string | null };

export default function LeaderboardClient() {
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    createClient()
      .rpc('friends_leaderboard')
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) setError(error.message);
        else setRows(((data ?? []) as Entry[]).map((r) => ({ ...r, rank: Number(r.rank), points: Number(r.points) })));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div
      className="relative z-10 h-fit w-full max-w-2xl rounded-2xl px-6 py-5"
      style={{
        background: 'rgba(0, 0, 0, 0.5)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border: '1px solid rgba(255,255,255,0.08)',
      }}
    >
      <h1 className="text-xl font-black uppercase tracking-tight text-white">Leaderboard</h1>
      <p className="mt-1 text-xs text-white/50">You and your friends, ranked by points. Ties are ordered by Player ID.</p>

      {error && <p className="mt-4 text-xs font-semibold text-red-300">Could not load the leaderboard: {error}</p>}
      {!error && rows === null && <p className="mt-4 text-xs text-white/50">Loading leaderboard…</p>}

      {rows && (
        <>
          <ul className="mt-4 flex flex-col gap-2">
            {rows.map((r) => (
              <li
                key={`${r.rank}-${r.code}`}
                className={`flex items-center gap-4 rounded-xl px-4 py-3 ${r.is_me ? 'bg-indigo-500/20' : 'bg-white/5'}`}
              >
                <span className="w-8 text-center text-sm font-black text-white/70">{r.rank}</span>
                <Avatar style={r.avatar_style} seed={r.avatar_seed} name={r.username} size={36} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-white">
                    {r.username}
                    {r.is_me && <span className="ml-2 text-[10px] font-bold uppercase text-indigo-300">You</span>}
                  </div>
                  <div className="font-mono text-xs tracking-widest text-white/40">#{r.code ?? '----'}</div>
                </div>
                <span className="text-sm font-bold text-white">{r.points} pts</span>
              </li>
            ))}
          </ul>
          {rows.length <= 1 && (
            <p className="mt-4 text-xs text-white/50">
              You have no friends yet.{' '}
              <Link href="/friends" className="font-semibold text-indigo-300 underline">Add friends</Link> to compete with them here.
            </p>
          )}
        </>
      )}
    </div>
  );
}
