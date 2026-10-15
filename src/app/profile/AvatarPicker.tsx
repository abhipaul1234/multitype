'use client';

import { useEffect, useMemo, useState } from 'react';
import { MdCasino, MdCheck } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';
import Avatar from '@/components/Avatar';
import {
  AVATAR_CHANGED_EVENT, DEFAULT_AVATAR_STYLE, STYLE_FALLBACK, attributionStyles,
  licenseOf, loadAvatarStyles, orderStyles, randomAvatarSeed,
} from '@/lib/avatar';

const PAGE = 18;

const label = (slug: string) =>
  slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

export default function AvatarPicker({
  initialStyle, initialSeed, username,
}: { initialStyle: string | null; initialSeed: string | null; username: string }) {
  const supabase = useMemo(() => createClient(), []);
  const defaultSeed = username || 'multitype';

  const [styles, setStyles] = useState<string[] | null>(null);
  const [savedStyle, setSavedStyle] = useState(initialStyle || DEFAULT_AVATAR_STYLE);
  const [savedSeed, setSavedSeed] = useState(initialSeed || defaultSeed);
  const [style, setStyle] = useState(savedStyle);
  const [seed, setSeed] = useState(savedSeed);
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void loadAvatarStyles().then((l) => active && setStyles(l));
    return () => { active = false; };
  }, []);

  const list = useMemo(() => orderStyles(styles ?? STYLE_FALLBACK), [styles]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? list.filter((s) => s.includes(q) || label(s).toLowerCase().includes(q)) : list;
  }, [list, query]);

  const dirty = style !== savedStyle || seed !== savedSeed;
  const lic = licenseOf(style);

  const save = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setMessage(null);
    const { error } = await supabase.auth.updateUser({ data: { avatar_style: style, avatar_seed: seed } });
    setSaving(false);
    if (error) {
      setMessage({ ok: false, text: error.message });
      return;
    }
    setSavedStyle(style);
    setSavedSeed(seed);
    setMessage({ ok: true, text: 'Avatar saved.' });
    window.dispatchEvent(new Event(AVATAR_CHANGED_EVENT));
  };

  return (
    <section
      aria-label="Avatar"
      className="relative z-10 flex w-full flex-col gap-5 rounded-2xl px-8 py-8"
      style={{
        background: 'rgba(0, 0, 0, 0.45)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border: '1px solid rgba(255,255,255,0.08)',
        boxShadow: '0 16px 56px rgba(0,0,0,0.6)',
      }}
    >
      <div className="flex flex-wrap items-center gap-4">
        <Avatar style={style} seed={seed} name={username || 'You'} size={72} />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-black uppercase tracking-widest text-white">Avatar</h2>
          <p className="text-xs text-white/50">
            {label(style)} · {lic.license}{lic.creator !== 'DiceBear' ? ` · ${lic.creator}` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSeed(randomAvatarSeed())}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-xs font-bold text-white/80 hover:bg-white/10"
          >
            <MdCasino size={15} /> New look
          </button>
          <button
            type="button"
            id="btn-save-avatar"
            disabled={saving || !dirty}
            onClick={save}
            className="flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-black disabled:opacity-40"
            style={{ background: '#2b2d31', border: '1px solid rgba(255,255,255,0.18)', color: '#fff' }}
          >
            <MdCheck size={15} /> {saving ? 'Saving…' : 'Save avatar'}
          </button>
        </div>
      </div>

      {message && (
        <p role="status" className={`text-xs font-semibold ${message.ok ? 'text-emerald-300' : 'text-red-300'}`}>{message.text}</p>
      )}

      <input
        type="search"
        value={query}
        onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }}
        placeholder={`Search ${list.length} styles…`}
        aria-label="Search avatar styles"
        className="w-full rounded-xl bg-white/5 px-4 py-2.5 text-sm text-white outline-none placeholder:text-white/30 focus:ring-1 focus:ring-white/30"
        style={{ border: '1px solid rgba(255,255,255,0.08)' }}
      />

      {styles === null && <p className="text-xs text-white/40">Loading the official style catalogue…</p>}

      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6" role="listbox" aria-label="Avatar styles">
        {filtered.slice(0, shown).map((s) => {
          const selected = s === style;
          return (
            <button
              key={s}
              type="button"
              role="option"
              aria-selected={selected}
              title={`${label(s)} — ${licenseOf(s).license}`}
              onClick={() => setStyle(s)}
              className="flex flex-col items-center gap-1.5 rounded-xl p-2 transition"
              style={{
                background: selected ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.04)',
                border: selected ? '2px solid #ffffff' : '2px solid transparent',
              }}
            >
              <Avatar style={s} seed={seed} name={label(s)} size={56} />
              <span className="w-full truncate text-center text-[10px] font-semibold text-white/70">{label(s)}</span>
            </button>
          );
        })}
      </div>

      {filtered.length === 0 && <p className="text-xs text-white/40">No styles match “{query}”.</p>}

      {shown < filtered.length && (
        <button
          type="button"
          onClick={() => setShown((n) => n + PAGE)}
          className="self-center rounded-xl border border-white/15 bg-white/5 px-5 py-2 text-xs font-bold text-white/80 hover:bg-white/10"
        >
          Show more ({filtered.length - shown} more)
        </button>
      )}

      <details className="text-[11px] text-white/45">
        <summary className="cursor-pointer font-semibold text-white/60">Avatar credits &amp; licences</summary>
        <p className="mt-2">
          Avatars are generated by{' '}
          <a className="underline" href="https://www.dicebear.com" target="_blank" rel="noopener noreferrer">DiceBear</a>.
          Styles are licensed by their authors; most are CC0. Attribution for the others:
        </p>
        <ul className="mt-2 grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
          {attributionStyles().map((a) => (
            <li key={a.style}>{label(a.style)} — {a.creator} ({a.license})</li>
          ))}
        </ul>
      </details>
    </section>
  );
}
