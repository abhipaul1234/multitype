import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import LoaderLink from '@/components/LoaderLink';
import LeaderboardClient from './LeaderboardClient';
import SiteFooter from '@/components/SiteFooter';
import AppSidebar from '@/components/AppSidebar';

export const metadata: Metadata = {
  title: 'multitype',
  description: 'A private leaderboard of you and your friends, ranked by points.',
};

export default async function LeaderboardPage() {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user || user.is_anonymous) {
    redirect('/login');
  }

  return (
    <main
      className="relative flex min-h-screen w-full flex-col items-center bg-cover bg-center bg-no-repeat px-4 pb-10 pt-28 pl-[72px] md:pl-48"
      style={{ backgroundImage: "url('/wallpapers/leaderboard.jpg')" }}
    >
      <AppSidebar />
      <div className="absolute inset-0 bg-black/60" aria-hidden="true" />
      <LoaderLink
        href="/"
        id="btn-back-home"
        message="Going home…"
        className="absolute left-[84px] md:left-[204px] top-5 z-20 rounded-xl border border-white/10 bg-black/55 px-4 py-2 text-xs font-semibold text-white/70 backdrop-blur transition hover:bg-white/10 hover:text-white"
      >
        ← Back to Home
      </LoaderLink>
      <LeaderboardClient />
      <div className="mt-auto w-full">
        <SiteFooter />
      </div>
    </main>
  );
}
