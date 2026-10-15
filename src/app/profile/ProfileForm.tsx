'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { MdSave } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';

export default function ProfileForm({ initialUsername }: { initialUsername: string }) {
  const router = useRouter();
  const supabase = createClient();
  const [username, setUsername] = useState(initialUsername);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setSuccess(false);

    if (!username.trim()) {
      setError('Username cannot be empty');
      setLoading(false);
      return;
    }

    const { error } = await supabase.auth.updateUser({
      data: { username: username.trim() }
    });

    if (error) {
      setError(error.message);
    } else {
      setSuccess(true);
      router.refresh();
      // Reset success message after 3 seconds
      setTimeout(() => setSuccess(false), 3000);
    }
    
    setLoading(false);
  };

  return (
    <form onSubmit={handleSave} className="flex flex-col gap-4">
      {error && (
        <div className="w-full rounded-xl bg-red-500/10 border border-red-500/20 px-4 py-3 text-xs text-red-400">
          {error}
        </div>
      )}
      
      {success && (
        <div className="w-full rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-4 py-3 text-xs text-emerald-400">
          Username updated successfully!
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor="username" className="text-[10px] font-bold uppercase tracking-widest text-white/40">
          Username
        </label>
        <input
          id="username"
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Enter a username"
          maxLength={20}
          className="w-full rounded-xl bg-white/5 px-4 py-3 text-sm text-white placeholder-white/25 outline-none transition-all focus:bg-white/8 focus:ring-1 focus:ring-white/30"
          style={{ border: '1px solid rgba(255,255,255,0.08)' }}
        />
        {!initialUsername && !username && (
          <p className="text-[10px] text-white/60 mt-1">Please set a username to be recognised in matches.</p>
        )}
      </div>

      <button
        type="submit"
        disabled={loading || (username.trim() === initialUsername && initialUsername !== '')}
        className="group relative flex w-full items-center justify-center gap-2 overflow-hidden rounded-xl py-3 mt-2 text-sm font-bold text-white transition-all hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none"
        style={{ background: '#2b2d31', border: '1px solid rgba(255,255,255,0.12)' }}
      >
        <div className="pointer-events-none absolute inset-0 -translate-x-full skew-x-12 bg-white/20 transition-transform duration-700 group-hover:translate-x-full" />
        <MdSave size={17} className="relative z-10" />
        <span className="relative z-10">
          {loading ? 'Saving...' : 'Save Profile'}
        </span>
      </button>
    </form>
  );
}
