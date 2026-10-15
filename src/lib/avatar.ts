/**
 * DiceBear avatar helpers. Only built-in DiceBear styles are used (no uploads).
 * Docs: https://www.dicebear.com/how-to-use/http-api/ — URL pattern
 *   https://api.dicebear.com/<version>/<style>/svg?seed=<seed>
 * The style list is fetched from the official API root (`GET https://api.dicebear.com/10.x`
 * returns { styles: [...] }); STYLE_FALLBACK is only used when that request fails.
 */

export const DICEBEAR_VERSION = '10.x';
export const DICEBEAR_BASE = `https://api.dicebear.com/${DICEBEAR_VERSION}`;

/** Used when a user has not chosen an avatar (illustrated, not childish). */
export const DEFAULT_AVATAR_STYLE = 'notionists-neutral';

/** Snapshot of the official catalogue (api.dicebear.com/10.x, 61 styles). Fallback only. */
export const STYLE_FALLBACK: string[] = [
  'adventurer', 'adventurer-neutral', 'avataaars', 'avataaars-neutral', 'big-ears', 'big-ears-neutral',
  'big-smile', 'blobs', 'bottts', 'bottts-neutral', 'cameo', 'clay', 'constellation', 'critters',
  'croodles', 'croodles-neutral', 'cutouts', 'disco', 'dylan', 'fun-emoji', 'gaze', 'glass', 'glyphs',
  'icons', 'identicon', 'initial-face', 'initials', 'landscape', 'line-face', 'loops', 'lorelei',
  'lorelei-neutral', 'marbles', 'micah', 'miniavs', 'moods', 'notionists', 'notionists-neutral',
  'open-peeps', 'patchwork', 'personas', 'pixel-art', 'pixel-art-neutral', 'pixelbot', 'planets',
  'rings', 'shadows', 'shape-grid', 'shapes', 'slice', 'sprouts', 'squircles', 'stack', 'stripes',
  'thumbs', 'toon-head', 'triangles', 'voxel-art', 'voxel-bot', 'waves', 'weave',
];

/** Licence info from https://www.dicebear.com/styles/ — attribution is shown for non-CC0 styles. */
const CC0 = { license: 'CC0 1.0', creator: 'DiceBear' };
const CC_BY = (creator: string) => ({ license: 'CC BY 4.0', creator });
const FREE = { license: 'Free for personal and commercial use', creator: 'Pablo Stanley' };

export const STYLE_LICENSE: Record<string, { license: string; creator: string }> = {
  glyphs: CC_BY('Matt Houser'),
  icons: { license: 'MIT', creator: 'The Bootstrap Authors' },
  adventurer: CC_BY('Lisa Wischofsky'),
  'adventurer-neutral': CC_BY('Lisa Wischofsky'),
  avataaars: FREE,
  'avataaars-neutral': FREE,
  'big-ears': CC_BY('The Visual Team'),
  'big-ears-neutral': CC_BY('The Visual Team'),
  'big-smile': CC_BY('Ashley Seo'),
  bottts: FREE,
  'bottts-neutral': FREE,
  croodles: CC_BY('vijay verma'),
  'croodles-neutral': CC_BY('vijay verma'),
  dylan: CC_BY('Natalia Spivak'),
  'fun-emoji': CC_BY('Davis Uche'),
  lorelei: { license: 'CC0 1.0', creator: 'Lisa Wischofsky' },
  'lorelei-neutral': { license: 'CC0 1.0', creator: 'Lisa Wischofsky' },
  micah: CC_BY('Micah Lanier'),
  miniavs: CC_BY('Webpixels'),
  notionists: { license: 'CC0 1.0', creator: 'Zoish' },
  'notionists-neutral': { license: 'CC0 1.0', creator: 'Zoish' },
  'open-peeps': { license: 'CC0 1.0', creator: 'Pablo Stanley' },
  personas: CC_BY('Draftbit'),
  'toon-head': CC_BY('Johan Melin'),
};

export function licenseOf(style: string) {
  return STYLE_LICENSE[style] ?? CC0;
}

/** Styles whose licence requires attribution (everything that is not CC0). */
export function attributionStyles(): { style: string; license: string; creator: string }[] {
  return Object.entries(STYLE_LICENSE)
    .filter(([, v]) => v.license !== 'CC0 1.0')
    .map(([style, v]) => ({ style, ...v }));
}

export function isValidStyleSlug(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z0-9-]{1,40}$/.test(s);
}

export function avatarUrl(style: string, seed: string): string {
  const safeStyle = isValidStyleSlug(style) ? style : DEFAULT_AVATAR_STYLE;
  return `${DICEBEAR_BASE}/${safeStyle}/svg?seed=${encodeURIComponent(seed || 'multitype')}`;
}

/** Resolve what to draw for a person; `fallbackSeed` makes the default stable per person. */
export function resolveAvatar(
  style: string | null | undefined,
  seed: string | null | undefined,
  fallbackSeed: string,
): { style: string; seed: string } {
  if (isValidStyleSlug(style) && seed) return { style, seed };
  return { style: DEFAULT_AVATAR_STYLE, seed: fallbackSeed || 'multitype' };
}

export function randomAvatarSeed(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Shown first in the gallery (every official style is still available). */
export const FEATURED_STYLES = ['pixelbot', 'planets', 'rings', 'shadows', 'toon-head', 'moods'];

/** Featured styles first, then the rest in the official order. */
export function orderStyles(list: string[]): string[] {
  const featured = FEATURED_STYLES.filter((s) => list.includes(s));
  return [...featured, ...list.filter((s) => !featured.includes(s))];
}

let stylesPromise: Promise<string[]> | null = null;

/** Official style list from the DiceBear API (cached); falls back to the bundled snapshot. */
export function loadAvatarStyles(): Promise<string[]> {
  if (!stylesPromise) {
    stylesPromise = fetch(DICEBEAR_BASE)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j) => {
        const list = Array.isArray(j?.styles) ? j.styles.filter(isValidStyleSlug) : [];
        return list.length ? (list as string[]) : STYLE_FALLBACK;
      })
      .catch(() => STYLE_FALLBACK);
  }
  return stylesPromise;
}

export const AVATAR_CHANGED_EVENT = 'multitype:avatar-changed';
