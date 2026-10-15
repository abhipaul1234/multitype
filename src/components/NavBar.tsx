'use client';

import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import LoaderLink from '@/components/LoaderLink';
import { HoverBorderGradient } from '@/components/ui/hover-border-gradient';
import Avatar from '@/components/Avatar';
import {
  MdKeyboardAlt,
  MdSportsEsports,
  MdPeople,
  MdLeaderboard,
  MdKeyboardArrowDown,
  MdPerson,
  MdGroup,
  MdLogin,
  MdLogout,
} from 'react-icons/md';
import { TbSwords } from 'react-icons/tb';
import { createClient } from '@/lib/supabase/client';
import { type User } from '@supabase/supabase-js';

const NAV_LINKS = [
  {
    id: 'practice',
    label: 'Practice',
    icon: <MdSportsEsports size={18} />,
    href: '/practice',
  },
  {
    id: 'match',
    label: 'Match',
    icon: <TbSwords size={18} />,
    dropdown: [
      { id: '1v1', label: '1v1 Duel', icon: <MdPerson size={17} />, href: '/1v1' },
      { id: '2v2', label: '2v2 Team', icon: <MdGroup size={17} />, href: '/2v2' },
    ],
  },
  {
    id: 'friends',
    label: 'Friends',
    icon: <MdPeople size={18} />,
    href: '/friends',
  },
  {
    id: 'leaderboard',
    label: 'Leaderboard',
    icon: <MdLeaderboard size={18} />,
    href: '/leaderboard',
  },
];

export default function NavBar() {
  const [matchOpen, setMatchOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const supabase = createClient();

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setMatchOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Track auth state
  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => {
      setUser(user);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
    });

    return () => subscription.unsubscribe();
  }, [supabase.auth]);

  const handleLogout = async () => {
    await supabase.auth.signOut();
    // Redirect handled by state change or optionally window.location
    window.location.href = '/login';
  };

  return (
    <>
    {/* ── Brand: top-left corner ── */}
    <div className="fixed left-5 top-5 z-50">
      <HoverBorderGradient
        as={Link}
        href="/"
        id="nav-logo"
        aria-label="multitype Home"
        containerClassName="rounded-full"
        className="dark:bg-black bg-white text-black dark:text-white flex items-center space-x-2"
      >
        <MdKeyboardAlt size={18} />
        <span className="text-sm font-semibold">multitype</span>
      </HoverBorderGradient>
    </div>

    <nav
      aria-label="Main navigation"
      className="fixed top-5 left-1/2 z-50 w-max max-w-[calc(100vw-1rem)] -translate-x-1/2"
    >
      <div
        className="flex items-center gap-1 rounded-2xl px-3 py-2.5"
        style={{
          background: 'rgba(0, 0, 0, 0.55)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
          border: '1px solid rgba(255,255,255,0.07)',
          boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
        }}
      >
        {/* ── Nav Links ── */}
        {NAV_LINKS.map((link) => {
          // Match dropdown
          if (link.dropdown) {
            return (
              <div key={link.id} className="relative" ref={dropdownRef}>
                <button
                  id={`nav-${link.id}`}
                  aria-haspopup="true"
                  aria-expanded={matchOpen}
                  onClick={() => setMatchOpen((v) => !v)}
                  className="flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold text-white/60 transition-all hover:text-white"
                  style={{ background: matchOpen ? 'rgba(255,255,255,0.08)' : undefined }}
                >
                  {link.icon}
                  {link.label}
                  <MdKeyboardArrowDown
                    size={16}
                    className={`transition-transform duration-200 ${matchOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {/* Dropdown panel */}
                {/* Kept mounted (hidden) so the 1v1 LoaderLink's loader survives closing the menu. */}
                {(
                  <div
                    role="menu"
                    hidden={!matchOpen}
                    className="animate-dropdown absolute left-1/2 top-full mt-2 w-44 overflow-hidden rounded-xl py-1"
                    style={{
                      background: 'rgba(0,0,0,0.75)',
                      backdropFilter: 'blur(20px)',
                      WebkitBackdropFilter: 'blur(20px)',
                      border: '1px solid rgba(255,255,255,0.08)',
                      boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
                    }}
                  >
                    {link.dropdown.map((item) => item.id === '1v1' || item.id === '2v2' ? (
                      <LoaderLink
                        key={item.id}
                        href={item.href}
                        id={`nav-${item.id}`}
                        role="menuitem"
                        message={item.id === '1v1' ? 'Opening 1v1 Duel…' : 'Opening Team Battle…'}
                        onNavigate={() => setMatchOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-3 text-sm font-semibold text-white/60 transition-colors hover:bg-white/8 hover:text-white"
                      >
                        <span className="text-indigo-400">{item.icon}</span>
                        {item.label}
                      </LoaderLink>
                    ) : (
                      <Link
                        key={item.id}
                        href={item.href}
                        id={`nav-${item.id}`}
                        role="menuitem"
                        onClick={() => setMatchOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-3 text-sm font-semibold text-white/60 transition-colors hover:bg-white/8 hover:text-white"
                      >
                        <span className="text-indigo-400">{item.icon}</span>
                        {item.label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          }

          // Practice / Friends / Leaderboard show the shared action loader while the page opens
          const loaderMessages: Record<string, string> = {
            practice: 'Loading Practice…',
            friends: 'Loading Friends…',
            leaderboard: 'Loading Leaderboard…',
          };
          if (loaderMessages[link.id]) {
            return (
              <LoaderLink
                key={link.id}
                href={link.href!}
                id={`nav-${link.id}`}
                message={loaderMessages[link.id]}
                className="flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold text-white/60 transition-all hover:bg-white/8 hover:text-white"
              >
                {link.icon}
                {link.label}
              </LoaderLink>
            );
          }

          // Standard link
          return (
            <Link
              key={link.id}
              href={link.href!}
              id={`nav-${link.id}`}
              className="flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold text-white/60 transition-all hover:bg-white/8 hover:text-white"
            >
              {link.icon}
              {link.label}
            </Link>
          );
        })}

        {/* ── Log In (logged-out only; the account block lives top-right) ── */}
        {user !== undefined && !(user && !user.is_anonymous) && (
          <>
            <div className="mx-1 h-6 w-px bg-white/10" />
            <Link
              href="/login"
              id="btn-nav-login"
              className="flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold text-white/60 transition-all hover:bg-white/8 hover:text-white"
            >
              <MdLogin size={18} />
              Log In
            </Link>
          </>
        )}
      </div>
    </nav>

    {/* ── Account: top-right corner, profile on top, log out below ── */}
    {user && !user.is_anonymous && (
      <div className="fixed right-5 top-5 z-50 flex flex-col items-end gap-2">
        <LoaderLink
          href="/profile"
          id="btn-nav-profile"
          message="Loading Profile…"
          className="flex max-w-[220px] items-center gap-2 rounded-2xl py-1.5 pl-1.5 pr-4 text-[13px] font-semibold text-white/80 transition-all hover:text-white"
          style={{
            background: 'rgba(0, 0, 0, 0.55)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
            border: '1px solid rgba(255,255,255,0.07)',
            boxShadow: '0 8px 32px rgba(0,0,0,0.4)',
          }}
        >
          <Avatar
            style={user.user_metadata?.avatar_style}
            seed={user.user_metadata?.avatar_seed}
            name={user.user_metadata?.username || 'Profile'}
            size={32}
          />
          <span className="truncate whitespace-nowrap">{user.user_metadata?.username || 'Profile'}</span>
        </LoaderLink>
        <button
          onClick={handleLogout}
          className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold text-white/60 transition-all hover:text-white"
          style={{
            background: 'rgba(0, 0, 0, 0.55)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
            border: '1px solid rgba(255,255,255,0.07)',
          }}
          title="Log Out"
        >
          <MdLogout size={16} />
          Log out
        </button>
      </div>
    )}
    </>
  );
}
