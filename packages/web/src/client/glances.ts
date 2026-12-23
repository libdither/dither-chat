import type * as P from '@dither-chat/protocol';
import { SYNC_VERSION } from '@dither-chat/protocol';
import { cachedTimeline, cachedTimelineAsync, pagesReady, persistSoon } from '../snapshot.ts';
import { arrivedInto, stripArrived } from '../arrived.ts';
import { applyTimelineDelta, leaveOtherTimelines, streamChannelOf } from '../syncmodel.ts';
import { timelineChanged } from '../versions.ts';
import { api } from '../api.ts';
import { absorbIdentities, db, quoted, timelines, type Timeline } from '../store.ts';
import { socketOpen } from './connection.ts';
import { byPages, loadTimeline, timelineRequest, underWay } from './timelines.ts';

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
  const syncPos = db.sync;
  if (!syncPos || syncPos.v !== SYNC_VERSION || chatKeys.length <= 1) {
    for (const k of [...chatKeys, ...fallbackKeys]) await loadTimeline(k, false, { glance: true }).catch(() => {});
    return;
  }
  const active: { key: string; t: Timeline; over: () => void; req: P.SyncTimelineRequest }[] = [];
  for (const key of chatKeys) {
    if (timelines.has(key)) continue;
    let c = cachedTimeline(key);
    if (!c && !pagesReady()) c = await cachedTimelineAsync(key);
    if (db.sync?.epoch !== syncPos.epoch) break;
    if (timelines.has(key)) continue;
    if (c) {
      absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
      for (const m of c.quoted ?? []) if (!quoted.has(m.id)) quoted.set(m.id, m);
    }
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
    timelines.set(key, t);
    arrivedInto(t);
    const over = underWay.begin(key);
    const canDelta = !!c?.sync && t.messages.length > 0 && c.sync.v === SYNC_VERSION && c.sync.epoch === syncPos.epoch;
    const req: P.SyncTimelineRequest = canDelta ? timelineRequest(t, c!.sync!.seq) : { key, seq: -1, newest: 0, oldest: 0 };
    active.push({ key, t, over, req });
  }
  if (active.length) {
    let refused = false;
    try {
      await socketOpen();
      if (db.sync?.epoch !== syncPos.epoch) return;
      const now = Date.now();
      for (const a of active) a.t.fetchedAt = now;
      const r = await api<P.SyncResponse>('/api/sync?ahead=1', {
        body: { v: SYNC_VERSION, epoch: syncPos.epoch, timelines: active.map((a) => a.req) } satisfies P.SyncRequest,
      });
      if (db.sync?.epoch !== syncPos.epoch) return;
      if (r.full) {
        refused = true;
      } else {
        absorbIdentities(r.identities, { quietUnasked: true });
        if (r.quoted.length) {
          let updated = false;
          for (const m of r.quoted) {
            if (quoted.has(m.id)) updated = true;
            quoted.set(m.id, m);
          }
          if (updated) timelineChanged();
        }
        const byKey = new Map(r.timelines.map((tl) => [tl.key, tl]));
        for (const a of active) {
          const tl = byKey.get(a.key);
          if (tl) {
            applyTimelineDelta(a.t, tl);
            stripArrived(a.t);
            a.t.from = undefined;
            if (a.t.messages.length && a.t.glance) a.t.hasMore = true;
            if (tl.key.startsWith('c:') || tl.key.startsWith('k:')) {
              for (const m of tl.messages) for (const k of leaveOtherTimelines(timelines.values(), m, streamChannelOf(db, m.conversationId))) timelineChanged(k);
            }
          }
        }
      }
    } catch (e) {
      console.warn('glanceBatch failed', e);
    } finally {
      for (const a of active) {
        a.t.loading = false;
        a.over();
        timelineChanged(a.key);
      }
      persistSoon();
    }
    if (refused) {
      for (const a of active) {
        if (timelines.get(a.key) !== a.t) continue;
        timelines.delete(a.key);
        await loadTimeline(a.key, false, { glance: true }).catch(() => {});
      }
    }
  }
  for (const k of fallbackKeys) await loadTimeline(k, false, { glance: true }).catch(() => {});
}
