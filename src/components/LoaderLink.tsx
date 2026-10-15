'use client';

/**
 * LoaderLink.tsx
 * A next/link that shows the shared action-level loader (CreateRoomLoader) while the
 * client-side navigation is in flight. Used only where explicitly wanted (homepage
 * "Create Room or Join Room", navbar "Practice"); other links are untouched.
 *
 * Safety:
 *  - repeat clicks while pending are ignored (no duplicate navigation);
 *  - the overlay only appears after SHOW_DELAY_MS, so near-instant transitions don't flash;
 *  - it disappears when the page unmounts (navigation done), on bfcache restore
 *    (`pageshow`), and after MAX_PENDING_MS no matter what, so it can never stay stuck;
 *  - it is rendered through a portal because the navbar's backdrop-filter would
 *    otherwise confine a `position: fixed` overlay to the navbar.
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import CreateRoomLoader from './CreateRoomLoader';

const SHOW_DELAY_MS = 150;
const MAX_PENDING_MS = 10000;
const NOTICE_MS = 6000;

type LoaderLinkProps = Omit<React.ComponentProps<typeof Link>, 'onClick'> & {
  /** Text shown under the loader animation. */
  message: string;
  /** Extra click handler (e.g. closing a menu); runs before navigation. */
  onNavigate?: () => void;
  /** Optional: render a custom trigger (e.g. a button) instead of the anchor; it receives the shared click handler. */
  renderTrigger?: (props: { onClick: (e: React.MouseEvent<HTMLElement>) => void }) => React.ReactNode;
};

export default function LoaderLink({ message, onNavigate, href, children, renderTrigger, ...rest }: LoaderLinkProps) {
  const router = useRouter();
  const [visible, setVisible] = useState(false);
  // Shown if the destination never opened, so a real failure is reported, not hidden.
  const [notice, setNotice] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reset = (failed = false) => {
    pendingRef.current = false;
    if (failed) {
      setNotice('That page is taking too long to open. Check your connection and try again.');
      setTimeout(() => setNotice(null), NOTICE_MS);
    }
    if (showTimer.current) clearTimeout(showTimer.current);
    if (maxTimer.current) clearTimeout(maxTimer.current);
    showTimer.current = null;
    maxTimer.current = null;
    setVisible(false);
  };

  useEffect(() => {
    // Back/forward cache can restore this page with the overlay still "pending".
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) reset(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pageshow', onPageShow);
      if (showTimer.current) clearTimeout(showTimer.current);
      if (maxTimer.current) clearTimeout(maxTimer.current);
    };
  }, []);

  const handleClick = (e: React.MouseEvent<HTMLElement>) => {
    // Let the browser handle new-tab / modified clicks normally.
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    e.preventDefault();
    onNavigate?.();
    if (pendingRef.current) return; // already navigating

    pendingRef.current = true;
    showTimer.current = setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    maxTimer.current = setTimeout(() => reset(true), MAX_PENDING_MS);
    setNotice(null);

    try {
      router.push(typeof href === 'string' ? href : (href as { pathname?: string }).pathname ?? '/');
    } catch {
      reset(true);
    }
  };

  return (
    <>
      {renderTrigger ? (
        renderTrigger({ onClick: handleClick })
      ) : (
        <Link href={href} onClick={handleClick} {...rest}>
          {children}
        </Link>
      )}
      {visible && typeof document !== 'undefined' && createPortal(<CreateRoomLoader message={message} />, document.body)}
      {notice &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="alert"
            className="fixed bottom-6 left-1/2 z-[110] -translate-x-1/2 rounded-xl border border-red-400/30 bg-black/85 px-4 py-3 text-xs font-semibold text-red-200 shadow-2xl"
          >
            {notice}
          </div>,
          document.body,
        )}
    </>
  );
}
