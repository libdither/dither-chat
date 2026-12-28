/**
 * A message heard late (`late` on a message event, protocol attention.ts): one that concerns you, which the network's
 * own list told of after the fact (Discord's recent mentions, for places its client had not loaded). It goes in as
 * backfill does, unread; and while it is younger than LATE_NEWS_MS by its own time it is triaged as a live one, so a
 * true mention found a minute late still reaches you, and one found an hour late never buzzes.
 */
import type * as P from '@dither-chat/protocol';
import { LATE_NEWS_MS } from '@dither-chat/protocol';

/** Real epoch timestamps (ms since 1970, post-2001): smaller values are synthetic test clocks. */
const EPOCH_MS_FLOOR = 1_000_000_000_000;
/** A live message older than this by its own timestamp (e.g. a Discord MESSAGE_UPDATE on an archived thread) is not fresh news. */
export const STALE_LIVE_MS = 24 * 3_600_000;
/** A live message older than this (e.g. delivered after an adapter reconnect) may show silently but never sounds. */
export const STALE_SOUND_MS = 30 * 60_000;

export function lateNews(ev: Extract<P.AdapterEvent, { t: 'message' }>, now = Date.now()): boolean {
  if (ev.live || ev.late !== true) return false;
  const ts = ev.message?.ts;
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= now - LATE_NEWS_MS && ts <= now + LATE_NEWS_MS;
}

/** Whether a message timestamp is recent enough to be treated as live news rather than stale history. */
export function isFreshLive(ts: number | null | undefined, now = Date.now(), maxAgeMs = STALE_LIVE_MS): boolean {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return true;
  if (ts < EPOCH_MS_FLOOR) return true;
  return now - ts <= maxAgeMs;
}
