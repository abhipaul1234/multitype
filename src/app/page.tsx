import type { Metadata } from 'next';
import AnimatedBackground from '@/components/AnimatedBackground';
import NavBar from '@/components/NavBar';
import HomeLoader from '@/components/HomeLoader';
import HomeCreateRoomButton from '@/components/HomeCreateRoomButton';
import { Caveat } from 'next/font/google';
import HomeLoginButton from '@/components/HomeLoginButton';
import SiteFooter from '@/components/SiteFooter';
import { createClient } from '@/lib/supabase/server';

const caveat = Caveat({ subsets: ['latin'], display: 'swap' });

export const metadata: Metadata = {
  title: 'multitype',
  description:
    'Real-time competitive typing battles. 1v1 duels, 2v2 team matches, zero lag. No account needed — create a room and start typing.',
};

export default async function HomePage() {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const isRegistered = user && !user.is_anonymous;

  return (
    <main className="relative min-h-screen flex flex-col overflow-hidden">

      {/* ── Loading screen — covers the page until the wallpaper has drawn ── */}
      <HomeLoader />

      {/* ── Animated Background — absolute back layer, non-interactive ── */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0">
        <AnimatedBackground
          colors={['#A6C8FF', '#5227FF', '#FF9FFC']}
          backgroundColor="#0A29FF"
          speed={0.5}
          streakCount={2}
          streakWidth={1}
          streakLength={1}
          glow={1}
          density={0.6}
          twinkle={1}
          zoom={3}
          backgroundGlow={0.5}
          opacity={1}
          mouseInteraction
          mouseStrength={0.5}
          mouseRadius={1}
        />
      </div>

      {/* ── Navigation ── */}
      <NavBar />

      {/* ── Action Center — dead center of the page ── */}
      <section
        id="arena"
        aria-labelledby="arena-heading"
        className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center"
      >
        {/* Heading */}
        <h1
          id="arena-heading"
          className={`${caveat.className} text-5xl font-bold tracking-tight sm:text-6xl md:text-7xl`}
          style={{
            background: 'linear-gradient(135deg, var(--color-primary), rgb(241 99 99))',
            WebkitTextFillColor: 'transparent',
            backgroundClip: 'text',
            WebkitBackgroundClip: 'text',
            filter: 'drop-shadow(0 2px 24px rgba(0,0,0,0.5))',
          }}
        >
          Enter the Arena
        </h1>

        {/* Subtle rule */}
        <div
          className="mt-5 h-px w-16 rounded-full"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(99,102,241,0.6), transparent)' }}
        />

        {/* Action buttons */}
        <div className="mt-8 flex flex-col items-center gap-3 sm:flex-row sm:gap-4">

          {/* Login — hidden for registered users (server value, re-checked on the client) */}
          <HomeLoginButton initialRegistered={!!isRegistered} />

          {/* Create Room — primary CTA */}
          <HomeCreateRoomButton showNoLogin={!isRegistered} />

        </div>
      </section>

      <SiteFooter />

    </main>
  );
}
