'use client';

/**
 * HomeLoader.tsx
 * Homepage loading screen (adapted from the supplied styled-components loader; the
 * styles live in globals.css as plain CSS so no extra dependency is required).
 *
 * Behaviour
 *  - Rendered in the server HTML, so it covers the page from the very first paint.
 *  - Hides once the WebGL wallpaper has drawn its first frame
 *    (AnimatedBackground dispatches `keyfury:wallpaper-ready`).
 *  - Minimum visible time on the first visit of a tab session so it never just flashes;
 *    later visits hide as soon as the wallpaper is ready.
 *  - Hard timeout: it can never get stuck behind a failed/slow WebGL init.
 *  - Fades out, then unmounts, so it cannot intercept clicks afterwards.
 */

import { useEffect, useState } from 'react';
import { Poppins } from 'next/font/google';

const poppins = Poppins({ subsets: ['latin'], weight: '600', display: 'swap' });

const LETTERS = ['m', 'u', 'l', 't', 'i', 't', 'y', 'p', 'e'];

const MIN_VISIBLE_MS = 900;
const MAX_VISIBLE_MS = 4000;
const FADE_MS = 400;
const SEEN_KEY = 'kf_home_loader_seen';

export default function HomeLoader() {
  const [leaving, setLeaving] = useState(false);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    const start = performance.now();

    let seen = false;
    try {
      seen = window.sessionStorage.getItem(SEEN_KEY) === '1';
    } catch {
      /* storage unavailable: treat as first visit */
    }
    const minMs = seen ? 0 : MIN_VISIBLE_MS;

    let finished = false;
    let minTimer: ReturnType<typeof setTimeout> | undefined;
    let fadeTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        window.sessionStorage.setItem(SEEN_KEY, '1');
      } catch {
        /* ignore */
      }
      setLeaving(true);
      fadeTimer = setTimeout(() => setGone(true), FADE_MS);
    };

    const onReady = () => {
      const wait = Math.max(0, minMs - (performance.now() - start));
      minTimer = setTimeout(finish, wait);
    };

    const w = window as unknown as { __kfWallpaperReady?: boolean };
    if (w.__kfWallpaperReady) {
      onReady();
    } else {
      window.addEventListener('keyfury:wallpaper-ready', onReady, { once: true });
    }

    const maxTimer = setTimeout(finish, MAX_VISIBLE_MS);

    return () => {
      window.removeEventListener('keyfury:wallpaper-ready', onReady);
      clearTimeout(maxTimer);
      if (minTimer) clearTimeout(minTimer);
      if (fadeTimer) clearTimeout(fadeTimer);
    };
  }, []);

  if (gone) return null;

  return (
    <div
      role="status"
      aria-label="Loading multitype"
      className={`fixed inset-0 z-[100] flex items-center justify-center bg-[#05050f] transition-opacity ${
        leaving ? 'pointer-events-none opacity-0' : 'opacity-100'
      }`}
      style={{ transitionDuration: `${FADE_MS}ms` }}
    >
      <div className={`kf-loader-wrapper ${poppins.className}`} aria-hidden="true">
        {LETTERS.map((letter, i) => (
          <span key={i} className="kf-loader-letter">
            {letter}
          </span>
        ))}
        <div className="kf-loader" />
      </div>
    </div>
  );
}
