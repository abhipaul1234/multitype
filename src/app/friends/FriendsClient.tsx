'use client';

import { useCallback, useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import Avatar from '@/components/Avatar';

type Row = { id: string; kind: 'friend' | 'incoming' | 'outgoing'; code: string | null; username: string; avatar_style?: string | null; avatar_seed?: string | null };
type SearchResult = { code: string; username: string; relation: 'none' | 'self' | 'friends' | 'outgoing' | 'incoming'; request_id: string | null; avatar_style?: string | null; avatar_seed?: string | null };

const card = {
  background: 'rgba(0, 0, 0, 0.5)',
  backdropFilter: 'blur(16px)',
  WebkitBackdropFilter: 'blur(16px)',
  border: '1px solid rgba(255,255,255,0.08)',
} as const;

const btn = 'rounded-lg px-3 py-1.5 text-xs font-bold transition disabled:opacity-40';

export default function FriendsClient({ myCode }: { myCode: string | null }) {
  const supabase = createClient();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('friends_overview');
    if (error) {
      setLoadError(error.message);
      return;
    }
    setLoadError(null);
    setRows((data ?? []) as Row[]);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  const flash = (type: 'ok' | 'err', text: string) => setMessage({ type, text });

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    setResult(null);
    setSearched(false);
    const c = code.trim();
    if (!/^\d{4}$/.test(c)) {
      flash('err', 'Enter a 4-digit Player ID.');
      return;
    }
    setSearching(true);
    const { data, error } = await supabase.rpc('friends_search', { p_code: c });
    setSearching(false);
    if (error) {
      flash('err', error.message);
      return;
    }
    setSearched(true);
    setResult(((data ?? []) as SearchResult[])[0] ?? null);
  };

  const run = async (key: string, fn: string, args: Record<string, unknown>, okText: (r: string) => string) => {
    if (busy) return;
    setBusy(key);
    setMessage(null);
    const { data, error } = await supabase.rpc(fn, args);
    setBusy(null);
    if (error) {
      flash('err', error.message);
    } else {
      flash('ok', okText(String(data)));
    }
    await load();
    // Refresh the search card so its relation reflects the new state.
    if (result) {
      const { data: s } = await supabase.rpc('friends_search', { p_code: result.code });
      setResult(((s ?? []) as SearchResult[])[0] ?? null);
    }
  };

  const sendText = (r: string) =>
    r === 'sent' ? 'Friend request sent.'
    : r === 'accepted' ? 'You are now friends.'
    : r === 'already_friends' ? 'You are already friends.'
    : r === 'already_requested' ? 'Request already sent.'
    : 'Done.';

  const friends = (rows ?? []).filter((r) => r.kind === 'friend');
  const incoming = (rows ?? []).filter((r) => r.kind === 'incoming');
  const outgoing = (rows ?? []).filter((r) => r.kind === 'outgoing');

  const label = (r: { username: string; code: string | null; avatar_style?: string | null; avatar_seed?: string | null }) => (
    <div className="flex min-w-0 items-center gap-3">
      <Avatar style={r.avatar_style} seed={r.avatar_seed} name={r.username} size={40} />
      <div className="min-w-0">
        <div className="truncate text-sm font-semibold text-white">{r.username}</div>
        <div className="font-mono text-xs tracking-widest text-white/40">#{r.code ?? '----'}</div>
      </div>
    </div>
  );

  return (
    <div className="relative z-10 flex w-full max-w-2xl flex-col gap-5">
      <div className="rounded-2xl px-6 py-5" style={card}>
        <h1 className="text-xl font-black uppercase tracking-tight text-white">Friends</h1>
        <p className="mt-1 text-xs text-white/50">
          Your Player ID: <span className="font-mono tracking-widest text-white/80">{myCode ?? 'Unavailable'}</span>
        </p>

        <form onSubmit={search} className="mt-4 flex gap-2">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
            inputMode="numeric"
            placeholder="Find a player by 4-digit ID"
            aria-label="Player ID"
            className="flex-1 rounded-xl bg-white/5 px-4 py-2.5 font-mono text-sm tracking-widest text-white outline-none placeholder:font-sans placeholder:tracking-normal placeholder:text-white/30"
            style={{ border: '1px solid rgba(255,255,255,0.08)' }}
          />
          <button type="submit" disabled={searching} className={`${btn} bg-indigo-500 text-white hover:bg-indigo-400`}>
            {searching ? 'Searching…' : 'Search'}
          </button>
        </form>

        {message && (
          <p role="status" className={`mt-3 text-xs font-semibold ${message.type === 'ok' ? 'text-emerald-300' : 'text-red-300'}`}>
            {message.text}
          </p>
        )}

        {searched && !result && <p className="mt-3 text-xs text-white/50">No registered player has that ID.</p>}

        {result && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-white/5 px-4 py-3">
            {label(result)}
            {result.relation === 'self' && <span className="text-xs text-white/40">This is you</span>}
            {result.relation === 'friends' && <span className="text-xs text-emerald-300">Already friends</span>}
            {result.relation === 'outgoing' && <span className="text-xs text-white/50">Request pending</span>}
            {result.relation === 'incoming' && (
              <button
                disabled={!!busy}
                onClick={() => run('s', 'friends_respond', { p_request_id: result.request_id, p_accept: true }, () => 'You are now friends.')}
                className={`${btn} bg-emerald-500 text-white hover:bg-emerald-400`}
              >
                Accept
              </button>
            )}
            {result.relation === 'none' && (
              <button
                disabled={!!busy}
                onClick={() => run('s', 'friends_send_request', { p_code: result.code }, sendText)}
                className={`${btn} bg-indigo-500 text-white hover:bg-indigo-400`}
              >
                {busy === 's' ? 'Sending…' : 'Add friend'}
              </button>
            )}
          </div>
        )}
      </div>

      {loadError && <p className="text-xs font-semibold text-red-300">Could not load friends: {loadError}</p>}
      {rows === null && !loadError && <p className="text-xs text-white/50">Loading friends…</p>}

      {rows !== null && (
        <>
          <section className="rounded-2xl px-6 py-5" style={card}>
            <h2 className="text-xs font-bold uppercase tracking-widest text-white/40">Incoming requests ({incoming.length})</h2>
            {incoming.length === 0 && <p className="mt-2 text-xs text-white/40">No incoming requests.</p>}
            <ul className="mt-2 flex flex-col gap-2">
              {incoming.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 rounded-xl bg-white/5 px-4 py-3">
                  {label(r)}
                  <div className="flex gap-2">
                    <button disabled={!!busy} onClick={() => run(r.id, 'friends_respond', { p_request_id: r.id, p_accept: true }, () => 'Friend request accepted.')} className={`${btn} bg-emerald-500 text-white hover:bg-emerald-400`}>Accept</button>
                    <button disabled={!!busy} onClick={() => run(r.id, 'friends_respond', { p_request_id: r.id, p_accept: false }, () => 'Friend request declined.')} className={`${btn} bg-white/10 text-white hover:bg-white/20`}>Decline</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-2xl px-6 py-5" style={card}>
            <h2 className="text-xs font-bold uppercase tracking-widest text-white/40">Sent requests ({outgoing.length})</h2>
            {outgoing.length === 0 && <p className="mt-2 text-xs text-white/40">No pending requests.</p>}
            <ul className="mt-2 flex flex-col gap-2">
              {outgoing.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 rounded-xl bg-white/5 px-4 py-3">
                  {label(r)}
                  <button disabled={!!busy} onClick={() => run(r.id, 'friends_cancel', { p_request_id: r.id }, () => 'Request cancelled.')} className={`${btn} bg-white/10 text-white hover:bg-white/20`}>Cancel</button>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-2xl px-6 py-5" style={card}>
            <h2 className="text-xs font-bold uppercase tracking-widest text-white/40">Friends ({friends.length})</h2>
            {friends.length === 0 && <p className="mt-2 text-xs text-white/40">No friends yet. Search for a player by Player ID to add one.</p>}
            <ul className="mt-2 flex flex-col gap-2">
              {friends.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 rounded-xl bg-white/5 px-4 py-3">
                  {label(r)}
                  <button
                    disabled={!!busy}
                    onClick={() => {
                      if (window.confirm(`Remove ${r.username} from your friends?`)) {
                        run(r.id, 'friends_remove', { p_friendship_id: r.id }, () => 'Friend removed.');
                      }
                    }}
                    className={`${btn} bg-red-500/20 text-red-200 hover:bg-red-500/30`}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
