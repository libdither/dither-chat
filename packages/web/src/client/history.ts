import type * as P from '@dither-chat/protocol';
import { includesRoom, type LiveTimeline } from '../keptpages.ts';
import { cachedTimeline, cachedTimelineAsync, forgetRooms, pageGeneration, pagesReady, touchTimeline } from '../snapshot.ts';
import { quoted, timelines, type Timeline } from '../store.ts';
import { timelineChanged } from '../versions.ts';
import { waitDone } from '../waits.ts';

// Only reads already in flight can return the old room. A new read of the same ID
// after rejoining must see the new history. No list of past removals survives the reads.
const readers = new Set<Set<string>>();
export async function pageRead<T>(request: Promise<T>) {
  const gone = new Set<string>();
  readers.add(gone);
  try {
    return { page: await request, gone };
  } finally {
    readers.delete(gone);
  }
}

/** Keep memory hits synchronous. A room that disappeared during the read cancels the open. */
export function readKept(key: string) {
  const hit = cachedTimeline(key);
  if (hit || pagesReady()) return hit;
  const generation = pageGeneration;
  return pageRead(cachedTimelineAsync(key)).then(({ page, gone }) => {
    if (gone.has(key.slice(2))) return null;
    if (generation === pageGeneration && page && (!gone.size || !includesRoom(page, gone))) return page;
  });
}

/** Apply the same exclusions to held windows and to late answers, without disturbing other rooms. */
export function stripRooms(t: LiveTimeline, gone: Set<string>) {
  if (!gone.size || !includesRoom(t, gone)) return;
  t.messages = t.messages.filter((m) => !gone.has(m.conversationId));
  if (t.conversationIds) t.conversationIds = t.conversationIds.filter((id) => !gone.has(id));
  if (t.elsewhere) t.elsewhere = t.elsewhere.filter((e) => !gone.has(e.place));
}

/** A space can take thousands of rooms with it. Walk the held and saved pages once per frame. */
export function retireRooms(events: P.ClientEvent[]) {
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
  for (const read of readers) for (const id of gone) read.add(id);
  const rejoined = new Map<Timeline, Timeline>();
  for (const [key, t] of timelines) {
    const id = key.slice(2);
    if (key.startsWith('p:') || !gone.has(id)) {
      if (!key.startsWith('c:')) stripRooms(t, gone);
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
