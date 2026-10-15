'use client';

import { useEffect, useState } from 'react';
import { avatarUrl, resolveAvatar } from '@/lib/avatar';

interface AvatarProps {
  /** Chosen DiceBear style / seed (null → stable default derived from `name`). */
  style?: string | null;
  seed?: string | null;
  /** Display name: default seed and letter fallback. */
  name: string;
  size?: number;
  className?: string;
}

/** Single avatar renderer used app-wide so one person looks the same everywhere. */
export default function Avatar({ style, seed, name, size = 40, className = '' }: AvatarProps) {
  const r = resolveAvatar(style, seed, name);
  const url = avatarUrl(r.style, r.seed);
  const [failed, setFailed] = useState(false);

  useEffect(() => setFailed(false), [url]);

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-white/15 bg-white/10 ${className}`}
      style={{ width: size, height: size }}
    >
      {failed ? (
        <span className="font-black text-white/70" style={{ fontSize: size * 0.45 }}>
          {(name || '?').charAt(0).toUpperCase()}
        </span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      )}
    </span>
  );
}
