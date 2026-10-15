'use client';

/**
 * AppSidebar — vertical left navigation shared by Practice, Friends, Leaderboard, Profile,
 * /1v1 and /2v2 (+ its lobbies). Icon-only on small screens, icons + labels from `md` up.
 * "Match" is an expandable group (1v1, 2v2) mirroring the homepage Match menu.
 * Uses the shared action-level loader (LoaderLink). Pages reserve its width with SIDEBAR_PAD.
 */

import { useState } from 'react';
import { usePathname } from 'next/navigation';
import { MdHome, MdSportsEsports, MdPeople, MdLeaderboard, MdPerson, MdGroup, MdKeyboardArrowDown } from 'react-icons/md';
import { TbSwords } from 'react-icons/tb';
import LoaderLink from '@/components/LoaderLink';
import VsIcon from '@/components/icons/VsIcon';

/** Left padding classes pages add so content never sits under the sidebar. */
export const SIDEBAR_PAD = 'pl-[72px] md:pl-48';
/** Left offset for the existing Back buttons so they stay clear of the sidebar. */
export const SIDEBAR_BACK_LEFT = 'left-[84px] md:left-[204px]';

const TOP_BEFORE = [
  { href: '/', label: 'Home', message: 'Going home…', icon: <MdHome size={20} /> },
  { href: '/practice', label: 'Practice', message: 'Loading Practice…', icon: <MdSportsEsports size={20} /> },
];
const MATCH_CHILDREN = [
  { href: '/1v1', label: '1v1', message: 'Opening 1v1 Duel…', icon: <VsIcon size={18} /> },
  { href: '/2v2', label: '2v2', message: 'Opening Team Battle…', icon: <MdGroup size={18} /> },
];
const TOP_AFTER = [
  { href: '/friends', label: 'Friends', message: 'Loading Friends…', icon: <MdPeople size={20} /> },
  { href: '/leaderboard', label: 'Leaderboard', message: 'Loading Leaderboard…', icon: <MdLeaderboard size={20} /> },
  { href: '/profile', label: 'Profile', message: 'Loading Profile…', icon: <MdPerson size={20} /> },
];

const ROW = 'flex items-center justify-center gap-3 rounded-xl px-2 py-2.5 text-[13px] font-semibold transition-all md:justify-start md:px-3';

export default function AppSidebar() {
  const pathname = usePathname();
  const inMatch = pathname.startsWith('/1v1') || pathname.startsWith('/2v2');
  const [open, setOpen] = useState(inMatch);
  const expanded = open;

  const activeFor = (href: string) => (href === '/' ? pathname === '/' : pathname.startsWith(href));

  const link = (item: { href: string; label: string; message: string; icon: React.ReactNode }, child = false) => {
    const active = activeFor(item.href);
    return (
      <LoaderLink
        key={item.href}
        href={item.href}
        message={item.message}
        title={item.label}
        aria-current={active ? 'page' : undefined}
        className={`${ROW} ${child ? 'md:pl-8' : ''} ${
          active ? 'bg-white/10 text-white' : 'text-white/55 hover:bg-white/8 hover:text-white'
        }`}
      >
        {item.icon}
        <span className="hidden md:inline">{item.label}</span>
      </LoaderLink>
    );
  };

  return (
    <aside
      aria-label="Sidebar navigation"
      className="fixed left-0 top-0 z-40 flex h-screen w-[60px] flex-col gap-1 overflow-y-auto border-r border-white/5 px-2 py-5 md:w-44"
      style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)' }}
    >
      <div className="mb-4 hidden px-2 text-sm font-semibold tracking-tight text-white/80 md:block">multitype</div>
      <nav className="flex flex-col gap-1">
        {TOP_BEFORE.map((i) => link(i))}

        {/* Match group */}
        <button
          type="button"
          id="sidebar-match"
          aria-expanded={expanded}
          aria-controls="sidebar-match-children"
          onClick={() => setOpen((v) => !v)}
          className={`${ROW} w-full ${inMatch ? 'text-white' : 'text-white/55 hover:bg-white/8 hover:text-white'}`}
        >
          <TbSwords size={20} />
          <span className="hidden flex-1 text-left md:inline">Match</span>
          <MdKeyboardArrowDown
            size={16}
            className={`hidden transition-transform duration-200 md:block ${expanded ? 'rotate-180' : ''}`}
          />
        </button>
        {expanded && (
          <div id="sidebar-match-children" className="flex flex-col gap-1">
            {MATCH_CHILDREN.map((i) => link(i, true))}
          </div>
        )}

        {TOP_AFTER.map((i) => link(i))}
      </nav>
    </aside>
  );
}
