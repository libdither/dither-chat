import type * as P from '@dither-chat/protocol';
import type { LiveTimeline } from '../keptpages.ts';
import { cachedTimeline, cachedTimelineAsync, forgetRooms, pageGeneration, pagesReady, touchTimeline } from '../snapshot.ts';
import { db, quoted, timelines, type Timeline } from '../store.ts';
import { mergeMessages, pageCovers } from '../syncmodel.ts';
import { timelineChanged } from '../versions.ts';
import { waitDone } from '../waits.ts';

export type FramePosition = Pick<P.SyncPosition, 'seq'>;

/** A delayed answer may name a message's previous thread, before it moved into a purged room. */
class Removed {
  readonly rooms = new Set<string>();
  readonly ids = new Set<string>();

  has(m: P.MessageView) {
    return this.rooms.has(m.conversationId) || this.ids.has(m.id);
  }

  activity(e: P.ElsewhereView) {
    return this.rooms.has(e.place) || this.ids.has(e.messageId);
  }
}

const none = new Removed();
type Purge = { at: FramePosition; removed: Removed };

// Share each purge across only the reads already in flight. A request begun after
// rejoining must see the new history, even when the same IDs are reused.
type Joins = Set<() => void>;
const readers = new Map<number, { purges: Purge[]; joins?: Joins }>();

/** A page in flight may be the first one to mention a hidden pin. Keep the
 * pre-join cursor until it can decide whether it needs that refresh. */
export function noteJoin(refresh: () => void) {
  for (const { joins } of readers.values()) joins?.add(refresh);
}

let nextRead = 0;
type Live = { message: P.MessageView; at: FramePosition; through: number };
const destinations = new Map<string, Live>();

/** A move into a closed room leaves no open timeline to tell us which message was purged.
 * Remember the last destination until all reads that could predate the move have finished. */
export function noteDestination(m: P.MessageView, at: FramePosition) {
  if (!readers.size) return;
  destinations.delete(m.id); // insertion order tracks the last change
  destinations.set(m.id, { message: m, at, through: nextRead });
}

export async function pageRead<T>(request: Promise<T>, position?: (page: T) => number, joins?: Joins) {
  const during: Purge[] = [];
  const read = ++nextRead;
  readers.set(read, { purges: during, joins });
  try {
    const page = await request;
    const seq = position?.(page) ?? -1;
    // The usual case needs no copies, even with many reads spanning one large purge.
    if (during.length <= 1) {
      const p = during[0];
      return { page, gone: p && p.at.seq > seq ? p.removed : none, purged: p?.removed.rooms ?? none.rooms };
    }
    const purged = new Set<string>();
    const gone = new Removed();
    for (const { at, removed } of during) {
      for (const room of removed.rooms) purged.add(room);
      if (at.seq <= seq) continue;
      for (const room of removed.rooms) gone.rooms.add(room);
      for (const id of removed.ids) gone.ids.add(id);
    }
    return { page, gone, purged };
  } finally {
    readers.delete(read);
    // Continuous overlapping reads need never reach zero. Expire the prefix
    // that predates every remaining request, even while another one runs.
    const oldest = readers.keys().next().value;
    if (oldest === undefined) destinations.clear();
    else for (const [id, { through }] of destinations) {
      if (through >= oldest) break;
      destinations.delete(id);
    }
  }
}

/** An initial page may be the first time we learn that a live message was a
 * quote. Keep its newer copy even if the quote cache was empty during the frame. */
export async function readMessages<T extends P.SyncResponse | P.MessagePage>(request: Promise<T>) {
  const before = nextRead;
  const started = db.sync;
  const live = new Map<string, Live>();
  const joins: Joins = new Set();
  const result = await pageRead(request, (r) => {
    if ('full' in r && r.full) return -1;
    const seq = 'sync' in r ? r.sync.seq : r.seq ?? -1;
    if (!destinations.size) return seq;
    const remember = (id: string) => {
      const d = destinations.get(id);
      if (d && d.through > before && d.at.seq > seq) live.set(id, d);
    };
    for (const m of r.quoted ?? []) remember(m.id);
    if ('sync' in r) {
      for (const m of r.inbox ?? []) remember(m.id);
      for (const tl of r.timelines) for (const m of tl.messages) remember(m.id);
    } else for (const m of r.messages) remember(m.id);
    for (const id of r.removedQuotes ?? []) remember(id);
    if (r.hiddenNoticeQuotes) for (const id of Object.keys(r.hiddenNoticeQuotes)) remember(id);
    return seq;
  }, joins);
  return { ...result, live, started, joins };
}

/** Keep memory hits synchronous. A room that disappeared during the read cancels the open. */
export function readKept(key: string) {
  const hit = cachedTimeline(key);
  if (hit || pagesReady()) return hit;
  const generation = pageGeneration;
  return pageRead(cachedTimelineAsync(key)).then(({ page, gone }) => {
    const id = key.slice(2);
    if (!key.startsWith('p:') && gone.rooms.has(id)) return db.conversations.has(id) ? undefined : null;
    if (generation !== pageGeneration || !page) return;
    if (gone.rooms.size && (
      page.conversationIds?.some((id) => gone.rooms.has(id)) || page.elsewhere?.some((e) => gone.activity(e)) ||
      page.messages.some((m) => gone.has(m)) || page.quoted?.some((m) => gone.has(m))
    )) return;
    return page;
  });
}

/** Apply the same exclusions to held windows and to late answers, without disturbing other rooms. */
export function stripRooms(t: LiveTimeline, gone: Removed, activityOnly = false) {
  if (!gone.rooms.size) return;
  if (!activityOnly) {
    if (t.messages.some((m) => gone.has(m))) t.messages = t.messages.filter((m) => !gone.has(m));
    if (t.conversationIds?.some((id) => gone.rooms.has(id))) t.conversationIds = t.conversationIds.filter((id) => !gone.rooms.has(id));
  }
  if (t.elsewhere?.some((e) => gone.activity(e))) t.elsewhere = t.elsewhere.filter((e) => !gone.activity(e));
}

/** A reply from before the purge contains stale rows. One between purge and rejoin
 * omits the room entirely. In both cases the live page holds only its new messages. */
export function reconcileRooms(t: Timeline, tl: LiveTimeline & { replace?: boolean }, { gone, purged }: { gone: Removed; purged: Set<string> }) {
  if (!purged.size) return;
  stripRooms(tl, gone);
  if (t.key.startsWith('c:')) return;
  const rooms = new Set(tl.conversationIds);
  const fresh = t.messages.filter((m) => purged.has(m.conversationId) && !rooms.has(m.conversationId));
  if (tl.replace) mergeMessages(tl.messages, fresh);
  for (const m of fresh) rooms.add(m.conversationId);
  if (tl.conversationIds && fresh.length) tl.conversationIds = [...rooms];
}

/** A removed window gives up any saved quotes the hub has yet to confirm. */
export function discardTimeline(key: string, replacement?: Timeline) {
  const old = timelines.get(key);
  if (replacement) timelines.set(key, replacement);
  else timelines.delete(key);
  old?.withdrawQuotes?.();
}

export function sharedTimeline(room: P.ConversationView) {
  const key = room.shape === 'thread' && room.parentId ? 'k:' + room.parentId
    : room.shape === 'direct' && room.peerPersonId ? 'p:' + room.peerPersonId : undefined;
  return key ? timelines.get(key) : undefined;
}

/** A space can take thousands of rooms with it. Process the whole frame as one batch. */
export function retireRooms(events: P.ClientEvent[], at: FramePosition) {
  if (!events.some((e) => e.t === 'conversation.removed')) return;
  const removed = new Removed();
  const gone = removed.rooms;
  const back = new Map<string, P.ConversationView>();
  for (const ev of events) {
    if (ev.t === 'conversation.removed') {
      gone.add(ev.id);
      back.delete(ev.id);
    }
    if (ev.t === 'conversation' && gone.has(ev.conversation.id)) back.set(ev.conversation.id, ev.conversation);
  }
  forgetRooms(gone);
  const purge = { at, removed };
  for (const read of readers.values()) read.purges.push(purge);
  for (const [id, { message }] of destinations) {
    if (gone.has(message.conversationId)) {
      removed.ids.add(id);
      destinations.delete(id);
    }
  }
  // A move may also have arrived in another page's reply. Collect the full
  // set before filtering any surviving pages, including their activity rows.
  const needIds = readers.size || [...timelines.values()].some((t) => t.elsewhere?.length);
  if (needIds) for (const [key, t] of timelines) {
    if (pageCovers(t, at.seq) || (key.startsWith('c:') && !gone.has(key.slice(2)))) continue;
    for (const m of t.messages) if (gone.has(m.conversationId)) removed.ids.add(m.id);
  }
  // A later reconnect batch may already have a post-rejoin copy. Withdraw
  // older quotes at the purge position so live messages can fill them again.
  for (const [id, m] of quoted.peekEntries()) if (gone.has(m.conversationId)) {
    if (quoted.live(id, undefined, at) && needIds) removed.ids.add(id);
  }
  const affected = new Map<Timeline, Timeline>();
  // An initial load can still be waiting for its first row and room list.
  // The rejoined room already tells us which shared page must check again.
  for (const room of back.values()) {
    const t = sharedTimeline(room);
    if (t && !pageCovers(t, at.seq)) affected.set(t, t);
  }
  for (const [key, t] of timelines) {
    const id = key.slice(2);
    const single = key.startsWith('c:');
    const own = !key.startsWith('p:') && gone.has(id);
    // A later batch can already contain the room's new history. Even then
    // the separate activity rows were not part of the replacement.
    if (pageCovers(t, at.seq)) {
      if (own) t.elsewhere = undefined;
      else stripRooms(t, removed, true);
      continue;
    }
    if (!own) {
      const { messages, conversationIds } = t;
      stripRooms(t, removed, single);
      if (t.messages !== messages || t.conversationIds !== conversationIds) affected.set(t, t);
      continue;
    }
    // Detach the object that existing requests belong to. If the same frame also
    // reintroduces the room, let its new messages and replacement page land on a new one.
    waitDone(key, false);
    if (back.has(id)) {
      const fresh: Timeline = { key, messages: [], loading: false, hasMore: true, glance: t.glance, fetchedAt: Date.now() };
      discardTimeline(key, fresh);
      affected.set(t, fresh);
      if (!t.glance) touchTimeline(key);
    } else discardTimeline(key);
  }
  timelineChanged();
  return affected;
}
