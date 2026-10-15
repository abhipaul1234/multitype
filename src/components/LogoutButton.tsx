'use client';

import { MdLogout } from 'react-icons/md';
import { createClient } from '@/lib/supabase/client';

/** Same sign-out behaviour as the homepage account block (sign out, then go to /login). */
export default function LogoutButton({ className = '' }: { className?: string }) {
  const logout = async () => {
    await createClient().auth.signOut();
    window.location.href = '/login';
  };

  return (
    <button
      type="button"
      onClick={logout}
      title="Log Out"
      className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold text-white/60 transition-all hover:text-white ${className}`}
      style={{
        background: 'rgba(0, 0, 0, 0.55)',
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        border: '1px solid rgba(255,255,255,0.07)',
      }}
    >
      <MdLogout size={16} />
      Log out
    </button>
  );
}
