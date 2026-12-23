import type * as P from '@dither-chat/protocol';
import { roomsOf, type LiveTimeline } from '../keptpages.ts';
import { cachedTimeline, cachedTimelineAsync, forgetRooms, pageGeneration, pagesReady, touchTimeline } from '../snapshot.ts';
import { db, quoted, timelines, type Timeline } from '../store.ts';
import { mergeMessages } from '../syncmodel.ts';
import { timelineChanged } from '../versions.ts';
import { waitDone } from '../waits.ts';

export type FramePosition = Pick<P.SyncPosition, 'seq'>;
type Purges = Map<string, FramePosition>;

// Only reads already in flight can return the old room. A new read of the same ID
// after rejoining must see the new history. No list of past removals survives the reads.
const readers = new Set<Purges>();
export async function pageRead<T>(request: Promise<T>, position?: (page: T) => number) {
  const purged: Purges = new Map();
  readers.add(purged);
  try {
    const page = await request;
    const gone = new Set<string>();
    const seq = position?.(page) ?? -1;
    for (const [id, at] of purged) if (at.seq > seq) gone.add(id);
    return { page, gone, purged };
  } finally {
    readers.delete(purged);
  }
}

// A sync answer can already include a purge and the new room, even if the request predates both.
export function readSync(request: Promise<P.SyncResponse>) {
  return pageRead(request, (r) => r.full ? -1 : r.sync.seq);
}

/** Keep memory hits synchronous. A room that disappeared during the read cancels the open. */
export function readKept(key: string) {
  const hit = cachedTimeline(key);
  if (hit || pagesReady()) return hit;
  const generation = pageGeneration;
  return pageRead(cachedTimelineAsync(key)).then(({ page, gone }) => {
    const id = key.slice(2);
    if (!key.startsWith('p:') && gone.has(id)) return db.conversations.has(id) ? undefined : null;
    if (generation === pageGeneration && page && (!gone.size || !roomsOf(page).some((id) => gone.has(id)))) return page;
  });
}

/** Apply the same exclusions to held windows and to late answers, without disturbing other rooms. */
export function stripRooms(t: LiveTimeline, gone: Set<string>, single = false) {
  if (!gone.size) return;
  if (!single && t.messages.some((m) => gone.has(m.conversationId))) t.messages = t.messages.filter((m) => !gone.has(m.conversationId));
  if (t.conversationIds?.some((id) => gone.has(id))) t.conversationIds = t.conversationIds.filter((id) => !gone.has(id));
  if (t.elsewhere?.some((e) => gone.has(e.place))) t.elsewhere = t.elsewhere.filter((e) => !gone.has(e.place));
}

/** A reply from before the purge contains stale rows. One between purge and rejoin
 * omits the room entirely. In both cases the live page holds only its new messages. */
export function reconcileRooms(t: Timeline, tl: LiveTimeline & { replace?: boolean }, { gone, purged }: { gone: Set<string>; purged: Purges }) {
  if (!purged.size) return;
  stripRooms(tl, gone);
  if (t.key.startsWith('c:')) return;
  const rooms = new Set(tl.conversationIds);
  const fresh = t.messages.filter((m) => purged.has(m.conversationId) && !rooms.has(m.conversationId));
  if (tl.replace) mergeMessages(tl.messages, fresh);
  for (const m of fresh) rooms.add(m.conversationId);
  if (tl.conversationIds && fresh.length) tl.conversationIds = [...rooms];
}

/** A space can take thousands of rooms with it. Walk the held and saved pages once per frame. */
export function retireRooms(events: P.ClientEvent[], at: FramePosition) {
  if (!events.some((e) => e.t === 'conversation.removed')) return;
  const gone = new Set<string>();
  const back = new Set<string>();
  for (const ev of events) {
    if (ev.t === 'conversation.removed') {
      gone.add(ev.id);
      back.delete(ev.id);
    }
    if (ev.t === 'conversation' && gone.has(ev.conversation.id)) back.add(ev.conversation.id);
  }
  forgetRooms(gone);
  for (const read of readers) for (const id of gone) read.set(id, at);
  const rejoined = new Map<Timeline, Timeline>();
  for (const [key, t] of timelines) {
    const id = key.slice(2);
    if (key.startsWith('p:') || !gone.has(id)) {
      stripRooms(t, gone, key.startsWith('c:'));
      continue;
    }
    // Detach the object that existing requests belong to. If the same frame also
    // reintroduces the room, let its new messages and replacement page land on a new one.
    waitDone(key, false);
    if (back.has(id)) {
      const fresh: Timeline = { key, messages: [], loading: false, hasMore: true, glance: t.glance, fetchedAt: Date.now() };
      timelines.set(key, fresh);
      rejoined.set(t, fresh);
      if (!t.glance) touchTimeline(key);
    } else timelines.delete(key);
  }
  for (const [id, m] of quoted) if (gone.has(m.conversationId)) quoted.delete(id);
  timelineChanged();
  return rejoined;
}
