'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { MdArrowBack, MdLogin, MdKeyboardAlt, MdPersonAdd } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';
import SiteFooter from '@/components/SiteFooter';

export default function LoginForm() {
  const router = useRouter();
  const supabase = createClient();
  
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    if (isLogin) {
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      if (error) {
        setError(error.message);
        setLoading(false);
      } else {
        router.push('/profile');
        router.refresh();
      }
    } else {
      const { error } = await supabase.auth.signUp({
        email,
        password,
      });
      if (error) {
        setError(error.message);
        setLoading(false);
      } else {
        router.push('/profile');
        router.refresh();
      }
    }
  };

  return (
    <main
      className="relative flex min-h-screen w-full items-center justify-center bg-cover bg-center bg-no-repeat"
      style={{ backgroundImage: "url('/wallpapers/login_signup.jpg')" }}
    >
      {/* Dark overlay */}
      <div className="absolute inset-0 bg-black/55" aria-hidden="true" />

      {/* Back to home */}
      <Link
        href="/"
        id="btn-back-home-login"
        className="absolute left-6 top-6 z-20 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white/60 transition-all hover:bg-white/10 hover:text-white"
        style={{ backdropFilter: 'blur(8px)' }}
      >
        <MdArrowBack size={15} />
        Home
      </Link>

      {/* Login card */}
      <div
        className="relative z-10 flex w-full max-w-sm flex-col items-center gap-6 rounded-2xl px-8 py-10"
        style={{
          background: 'rgba(0, 0, 0, 0.5)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
          border: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 16px 56px rgba(0,0,0,0.6)',
        }}
      >
        {/* Brand */}
        <div className="flex flex-col items-center gap-2">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-xl"
            style={{ background: '#2b2d31', border: '1px solid rgba(255,255,255,0.15)' }}
          >
            <MdKeyboardAlt size={24} className="text-white" />
          </div>
          <h1 className="text-xl font-black tracking-tight text-white">
            multi<span style={{ color: 'rgba(255,255,255,0.6)' }}>type</span>
          </h1>
          <p className="text-xs text-white/40">
            {isLogin ? 'Sign in to save your stats & ranking' : 'Create an account to join the arena'}
          </p>
        </div>

        {/* Divider */}
        <div className="h-px w-full" style={{ background: 'rgba(255,255,255,0.07)' }} />

        {error && (
          <div className="w-full rounded-xl bg-red-500/10 border border-red-500/20 px-4 py-3 text-xs text-red-400">
            {error}
          </div>
        )}

        {/* Email form */}
        <form onSubmit={handleSubmit} className="flex w-full flex-col gap-3">
          <input
            id="input-email"
            type="email"
            placeholder="Email address"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-xl bg-white/5 px-4 py-3 text-sm text-white placeholder-white/25 outline-none transition-all focus:bg-white/8 focus:ring-1 focus:ring-white/30"
            style={{ border: '1px solid rgba(255,255,255,0.08)' }}
          />
          <input
            id="input-password"
            type="password"
            placeholder="Password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-xl bg-white/5 px-4 py-3 text-sm text-white placeholder-white/25 outline-none transition-all focus:bg-white/8 focus:ring-1 focus:ring-white/30"
            style={{ border: '1px solid rgba(255,255,255,0.08)' }}
          />

          <button
            id="btn-login-email"
            type="submit"
            disabled={loading}
            className="group relative flex w-full items-center justify-center gap-2 overflow-hidden rounded-xl py-3 mt-2 text-sm font-bold text-white transition-all hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none"
            style={{ background: '#2b2d31', border: '1px solid rgba(255,255,255,0.15)' }}
          >
            <div className="pointer-events-none absolute inset-0 -translate-x-full skew-x-12 bg-white/20 transition-transform duration-700 group-hover:translate-x-full" />
            {isLogin ? <MdLogin size={17} className="relative z-10" /> : <MdPersonAdd size={17} className="relative z-10" />}
            <span className="relative z-10">
              {loading ? 'Processing...' : isLogin ? 'Sign In' : 'Sign Up'}
            </span>
          </button>
        </form>

        {/* Switcher & Footer note */}
        <div className="flex flex-col items-center gap-3 w-full">
          <button
            onClick={() => {
              setIsLogin(!isLogin);
              setError(null);
            }}
            className="text-xs text-white/50 hover:text-white transition-colors"
          >
            {isLogin ? "Don't have an account? Sign Up" : 'Already have an account? Sign In'}
          </button>

          <p className="text-center text-[11px] text-white/25">
            <Link href="/" id="link-play-no-login" className="text-white/60 hover:text-white transition-colors">
              Play without login
            </Link>
          </p>
        </div>
      </div>

      <div className="absolute bottom-0 left-0 z-10 w-full">
        <SiteFooter />
      </div>
    </main>
  );
}
