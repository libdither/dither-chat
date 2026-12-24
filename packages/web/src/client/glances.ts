import type * as P from '@dither-chat/protocol';
import { SYNC_VERSION } from '@dither-chat/protocol';
import { pageGeneration, persistSoon } from '../snapshot.ts';
import { discardTimeline, readKept, readMessages, reconcileRooms } from './history.ts';
import { arrivedInto, stripArrived } from '../arrived.ts';
import { timelineChanged } from '../versions.ts';
import { api } from '../api.ts';
import { absorbIdentities, db, timelines, type Timeline } from '../store.ts';
import { link, socketOpen } from './connection.ts';
import { absorbQuotes, showKept } from './quotes.ts';
import { applyTimeline, byPages, confirmPage, loadTimeline, missedGlance, timelineRequest, underWay } from './timelines.ts';

/**
 * Prefetch multiple chat timelines in one `POST /api/sync?ahead=1` round trip instead of N sequential page fetches.
 * Kept pages with matching sync epoch send a delta cursor; cold timelines send `seq: -1` so the hub returns their
 * newest page with deduplicated identities and quoted messages across the whole batch.
 */
export async function glanceBatch(keys: readonly string[]): Promise<void> {
  const chatKeys: string[] = [];
  const fallbackKeys: string[] = [];
  for (const key of keys) {
    if (timelines.has(key)) continue;
    if (byPages(key)) fallbackKeys.push(key);
    else chatKeys.push(key);
  }
  const generation = pageGeneration;
  async function fallback(keys: string[]) {
    for (const k of keys) {
      if (generation !== pageGeneration) return;
      if (!timelines.has(k)) await loadTimeline(k, false, { glance: true }).catch(() => {});
    }
  }
  const syncPos = db.sync;
  if (!syncPos || syncPos.v !== SYNC_VERSION || chatKeys.length <= 1) return fallback([...chatKeys, ...fallbackKeys]);
  const active: { key: string; t: Timeline; from?: P.SyncPosition; answered?: boolean; over: () => void; req: P.SyncTimelineRequest }[] = [];
  for (const key of chatKeys) {
    if (timelines.has(key)) continue;
    const read = readKept(key);
    const c = read instanceof Promise ? await read : read;
    if (c === null) continue;
    if (generation !== pageGeneration) break;
    if (timelines.has(key)) continue;
    const t: Timeline = {
      key,
      messages: c?.messages ?? [],
      ...(c?.elsewhere ? { elsewhere: c.elsewhere } : {}),
      hasMore: true,
      loading: true,
      glance: true,
      ...(c ? { kept: true } : {}),
      conversationIds: c?.conversationIds,
      from: c?.sync,
    };
    if (c) t.withdrawQuotes = showKept(c);
    timelines.set(key, t);
    arrivedInto(t);
    const over = underWay.begin(key);
    const canDelta = !!c?.sync && t.messages.length > 0 && c.sync.v === SYNC_VERSION && c.sync.epoch === syncPos.epoch;
    const req: P.SyncTimelineRequest = canDelta ? timelineRequest(t, c!.sync!.seq) : { key, seq: -1, newest: 0, oldest: 0 };
    active.push({ key, t, from: t.from, over, req });
  }
  if (active.length) {
    let signal: AbortSignal | undefined;
    // Release the whole batch synchronously when its socket goes away. Reconnect
    // can then ask for these pages together, even if the old response is buffered.
    const finish = () => {
      for (const a of active) {
        // An overlapping sync may have pinned an earlier cursor. Keep the earliest
        // requirement (-1 for a missing first page) and retire its pending single-page check.
        if (signal?.aborted) {
          const seq = Math.min(a.req.seq, a.t.from?.seq ?? syncPos.seq);
          a.t.from = { ...syncPos, seq };
          if (!a.from) a.t.fetchedAt = undefined;
        } else if (!a.answered) missedGlance(a.t, a.from);
        a.t.loading = false;
        a.over();
        timelineChanged(a.key);
      }
      active.length = 0;
      persistSoon();
    };
    try {
      await socketOpen();
      if (generation !== pageGeneration) return;
      signal = link.signal;
      if (signal.aborted) return;
      signal.addEventListener('abort', finish, { once: true });
      const now = Date.now();
      for (const a of active) a.t.fetchedAt = now;
      const requests = active.map((a) => a.req);
      const result = await readMessages(api<P.SyncResponse>('/api/sync?ahead=1', {
        signal,
        body: { v: SYNC_VERSION, epoch: syncPos.epoch, timelines: requests } satisfies P.SyncRequest,
      }));
      if (generation !== pageGeneration || signal.aborted) return;
      const { page: r } = result;
      if (r.full) {
        // Detach every refused page before releasing opens waiting on this batch. An open can
        // then take over a later key while the first fallback request is still in flight.
        for (const { key, t } of active) {
          if (timelines.get(key) !== t) continue;
          discardTimeline(key);
          fallbackKeys.push(key);
        }
      } else {
        absorbIdentities(r.identities, { quietUnasked: true });
        absorbQuotes([r], { requests, read: result, quiet: true });
        const byKey = new Map(r.timelines.map((tl) => [tl.key, tl]));
        for (const a of active) {
          const tl = byKey.get(a.key);
          if (tl && timelines.get(a.key) === a.t) {
            reconcileRooms(a.t, tl, result);
            applyTimeline(a.t, tl, r.sync.seq, true);
            stripArrived(a.t);
            if (a.t.from === a.from) confirmPage(a.t);
            a.answered = true;
            if (a.t.messages.length && a.t.glance) a.t.hasMore = true;
          }
        }
      }
    } catch (e) {
      if (signal?.aborted) return;
      console.warn('glanceBatch failed', e);
    } finally {
      signal?.removeEventListener('abort', finish);
      if (active.length) finish();
    }
  }
  return fallback(fallbackKeys);
}
