import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import ProfileForm from './ProfileForm';
import { MdPerson } from 'react-icons/md';
import LoaderLink from '@/components/LoaderLink';
import SiteFooter from '@/components/SiteFooter';
import AvatarPicker from './AvatarPicker';
import LogoutButton from '@/components/LogoutButton';
import AppSidebar from '@/components/AppSidebar';

export const metadata: Metadata = {
  title: 'multitype',
  description: 'Manage your profile and username.',
};

export default async function ProfilePage() {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    redirect('/login');
  }

  // Short display-only Player ID (the Auth UUID stays internal). Created once, then persisted.
  let playerCode: string | null = null;
  if (!user.is_anonymous) {
    const { data: code, error: codeError } = await supabase.rpc('get_or_create_player_code');
    if (!codeError && typeof code === 'string') playerCode = code;
  }

  return (
    <main
      className="relative flex min-h-screen w-full flex-col pl-[72px] md:pl-48 bg-cover bg-center bg-no-repeat"
      style={{ backgroundImage: "url('/wallpapers/profile.jpg')" }}
    >
      <AppSidebar />
      <div className="fixed right-5 top-5 z-30">
        <LogoutButton />
      </div>
      <div className="absolute inset-0 bg-black/60" aria-hidden="true" />
      <LoaderLink
        href="/"
        id="btn-back-home"
        message="Going home…"
        className="absolute left-[84px] md:left-[204px] top-5 z-20 rounded-xl border border-white/10 bg-black/55 px-4 py-2 text-xs font-semibold text-white/70 backdrop-blur transition hover:bg-white/10 hover:text-white"
      >
        ← Back to Home
      </LoaderLink>

      <div className="relative z-10 flex w-full flex-1 flex-col items-center gap-6 px-4 pb-6 pt-20">
      <div
        className="relative z-10 flex w-full max-w-md flex-col gap-6 rounded-2xl px-8 py-10"
        style={{
          background: 'rgba(0, 0, 0, 0.45)',
          backdropFilter: 'blur(16px)',
          WebkitBackdropFilter: 'blur(16px)',
          border: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 16px 56px rgba(0,0,0,0.6)',
        }}
      >
        <div className="flex items-center gap-3 mb-2">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-full"
            style={{ background: '#2b2d31', border: '1px solid rgba(255,255,255,0.12)' }}
          >
            <MdPerson size={24} className="text-white" />
          </div>
          <div>
            <h1 className="text-xl font-black tracking-tight text-white uppercase">
              Your Profile
            </h1>
            <p className="text-xs text-white/50">Manage your multitype identity</p>
          </div>
        </div>

        <div className="h-px w-full" style={{ background: 'rgba(255,255,255,0.07)' }} />

        <div className="flex flex-col gap-1">
          <label className="text-[10px] font-bold uppercase tracking-widest text-white/40">
            Player ID (Read-only)
          </label>
          <div className="rounded-xl bg-white/5 px-4 py-3 text-sm text-white/70 font-mono tracking-widest"
               style={{ border: '1px solid rgba(255,255,255,0.04)' }}>
            {playerCode ?? 'Unavailable'}
          </div>
        </div>

        <ProfileForm initialUsername={user.user_metadata?.username || ''} />
      </div>
      <div className="w-full max-w-2xl">
        <AvatarPicker
          initialStyle={user.user_metadata?.avatar_style ?? null}
          initialSeed={user.user_metadata?.avatar_seed ?? null}
          username={user.user_metadata?.username || ''}
        />
      </div>
      </div>
      <SiteFooter />
    </main>
  );
}
