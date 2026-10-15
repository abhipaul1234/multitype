/**
 * serverClock.ts
 * Measures how far this browser's clock is from the database clock so countdowns and match timers
 * (which are anchored to the server-set `started_at`) run on server time. Offset = serverTime - localTime.
 *
 * Several round trips are sampled and the one with the smallest latency wins (its midpoint estimate
 * is the most accurate). If the RPC is unavailable (migration 019 not applied) the offset stays 0,
 * i.e. the previous behaviour.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

let offsetMs = 0;
let inflight: Promise<number> | null = null;

/** Current offset in ms: add it to Date.now() to get server time (subtract it from a server timestamp to get local time). */
export function serverOffsetMs(): number {
  return offsetMs;
}

/** Convert a server timestamp (ISO string) to the equivalent local Date.now() value. */
export function serverTimeToLocalMs(iso: string): number {
  return new Date(iso).getTime() - offsetMs;
}

export function syncServerClock(supabase: SupabaseClient, samples = 4): Promise<number> {
  if (inflight) return inflight;
  inflight = (async () => {
    let bestRtt = Infinity;
    let bestOffset = offsetMs;
    for (let i = 0; i < samples; i++) {
      const t0 = Date.now();
      const { data, error } = await supabase.rpc('get_server_time');
      const t1 = Date.now();
      if (error || typeof data !== 'string') break; // not available: keep the current offset
      const rtt = t1 - t0;
      if (rtt < bestRtt) {
        bestRtt = rtt;
        bestOffset = new Date(data).getTime() - (t0 + rtt / 2);
      }
    }
    offsetMs = bestOffset;
    return offsetMs;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
