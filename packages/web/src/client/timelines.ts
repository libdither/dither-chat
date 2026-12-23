import type * as P from '@dither-chat/protocol';
import { SYNC_VERSION } from '@dither-chat/protocol';
import { cachedTimeline, cachedTimelineAsync, pagesReady, persistSoon, touchTimeline } from '../snapshot.ts';
import { waitDone, waitOn } from '../waits.ts';
import { LoadsUnderWay } from '../underway.ts';
import { arrivedInto, carryArrived, heldEnds, isArrivedCopy, stripArrived } from '../arrived.ts';
import { applyTimelineDelta, leaveOtherTimelines, mergeMessages, streamChannelOf, upsertInto } from '../syncmodel.ts';
import { evictTimelineRev, timelineChanged } from '../versions.ts';
import { api } from '../api.ts';
import { absorbIdentities, db, quoted, timelines, type Timeline, connected, unreachable } from '../store.ts';
import { holdsMail, isMailPlace, mailPageUrl } from '../mail/chats.ts';
import { sized } from '../perf.ts';
import { ws, isNavOffline, everConnected, openedAt, socketOpen, syncSettled, nudge } from './connection.ts';

/** Change every copy of a message the client holds. */
export function patchMessage(id: string, patch: (m: P.MessageView) => P.MessageView) {
  for (const t of timelines.values()) {
    const i = t.messages.findIndex((x) => x.id === id);
    if (i >= 0) {
      const next = patch(t.messages[i]);
      carryArrived(t.messages[i], next);
      t.messages[i] = next;
      timelineChanged(t.key);
    }
  }
  const q = quoted.get(id);
  if (q) {
    quoted.set(id, patch(q));
    timelineChanged();
  }
}

/** `c:` a conversation, `p:` a person's chat, `k:` a channel's stream: its own messages and every thread's. */
export function timelineKey(kind: 'c' | 'p' | 'k', id: string) {
  return `${kind}:${id}`;
}

/** Timeline loads under way, so that opening a glanced one while it (or an older page of it) loads goes on once it is in. */
export const underWay = new LoadsUnderWay();

/**
 * Where a timeline opened came from (prefetch.ts counts them): already in memory, a glance (Catch up's, or one fetched
 * ahead), a page kept on this device (keptpages.ts), or nothing until the hub answers.
 */
type OpenedFrom = 'memory' | 'glance' | 'kept' | 'hub';
export const openHooks = new Set<(key: string, from: OpenedFrom) => void>();
const servedFrom = (key: string, from: OpenedFrom) => {
  for (const h of openHooks) h(key, from);
};

/**
 * `glance`: for a look at the newest messages without opening it (Catch up's cards): what the hub stored, not asking
 * the network for more, and not a timeline this device keeps for its next start. Opening it later does both.
 * `prefetch`: silent background fetch of an older page ahead of upward scroll; emits no loading redraw until the page
 * lands (unless promoted to a visible load by a non-prefetch call).
 */
export function loadTimeline(key: string, older = false, o: { glance?: boolean; prefetch?: boolean } = {}): Promise<void> {
  const t = timelines.get(key);
  if (t?.loading && t.glance && !o.glance && !older) {
    // Opening it while a glance, or an older page of the glanced timeline (ScrollStream), is still loading: once that
    // is in. Only on the load itself: retrying at once would find it loading again, in a microtask loop that never
    // lets its answer in (the page froze, its heap growing by the second).
    const loading = underWay.whenDone(key);
    if (loading) return loading.then(() => loadTimeline(key));
  }
  return fillTimeline(key, older, o);
}

async function fillTimeline(key: string, older: boolean, o: { glance?: boolean; prefetch?: boolean }): Promise<void> {
  let t = timelines.get(key);
  if (t?.loading) {
    // User reached the top edge while a silent prefetch was already in flight: surface the loading indicator now.
    if (older && t.prefetch && !o.prefetch) {
      t.prefetch = false;
      timelineChanged(key);
    }
    return;
  }
  if (t && !older) {
    if (!o.glance) servedFrom(key, t.glance ? (t.kept ? 'kept' : 'glance') : 'memory');
    if (t.glance && !o.glance) {
      t.glance = false;
      t.kept = false;
      touchTimeline(key);
      if (key.startsWith('c:')) {
        const id = key.slice(2);
        waitOn(key, 'network', { network: db.conversations.get(id)?.network, steps: ['network'] });
        void fromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      }
    }
    return;
  }
  let stale: Set<string> | null = null;
  if (!t) {
    // What this device kept from last time shows at once; the hub brings it up to date. Who wrote it and what it
    // quotes come along where the client holds no copies of its own, without moving `metaRev`: only this timeline
    // shows them, and it draws again below.
    let c = cachedTimeline(key);
    if (!c && !pagesReady()) {
      c = await cachedTimelineAsync(key);
      // Another call may have created the timeline while we awaited single-key IDB lookup.
      t = timelines.get(key);
      if (t) {
        if (t.loading || !older) return;
      }
    }
    if (!t) {
      stale = c ? new Set(c.messages.map((m) => m.id)) : null;
      if (c) {
        absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
        for (const m of c.quoted ?? []) if (!quoted.has(m.id)) quoted.set(m.id, m);
      }
      t = { key, messages: c?.messages ?? [], ...(c?.elsewhere ? { elsewhere: c.elsewhere } : {}), hasMore: true, loading: false, conversationIds: c?.conversationIds, from: c?.sync, ...(c && o.glance ? { kept: true } : {}) };
      timelines.set(key, t);
      // What pushes brought since, while the hub has not answered (arrived.ts).
      arrivedInto(t);
      if (!o.glance && !older) servedFrom(key, c ? 'kept' : 'hub');
      if (o.glance) t.glance = true;
      else touchTimeline(key);
    }
  }
  if (older && !t.hasMore) return;
  const silentPrefetch = older && !!o.prefetch;
  t.loading = true;
  t.older = older;
  t.prefetch = silentPrefetch;
  const over = underWay.begin(key);
  const [kind, id] = key.split(':') as ['c' | 'p' | 'k', string];
  // Opening it, step by step, for the bar over the message box (waits.ts): the hub, then the network's latest where
  // the hub asks it. A look ahead (a glance) or older messages are not an open.
  const opening = !older && !o.glance;
  // The network's step ends on its own, after this open's page is shown.
  let behind = false;
  let finished = false;
  // Opening on an already-open page whose socket is reconnecting online: fetch over HTTP in parallel with the
  // socket instead of serializing behind the handshake, then let resync/catchUp close any gap once the socket opens.
  const parallelHttp = !older && opening && everConnected && !isNavOffline() && !unreachable.peek();
  const hadSocket = ws?.readyState === WebSocket.OPEN;
  let needPostSocketCatchUp = false;
  if (opening) {
    const network = kind === 'c' && !isMailPlace(id) ? db.conversations.get(id)?.network : kind === 'k' && ownMessages(id) ? db.conversations.get(id)?.network : undefined;
    const linked = hadSocket || parallelHttp;
    waitOn(key, linked ? 'hub' : 'link', { network, steps: [...(linked ? [] : ['link' as const]), 'hub', ...(network ? ['network' as const] : [])] });
  }
  if (!silentPrefetch) timelineChanged(key);
  // A person's timeline and a channel's stream span conversations, where two messages can share a time: their cursor
  // names the message too.
  const oldest = older ? t.messages[0] : undefined;
  // Mail as chats (mail/chats.ts): an email route or a thread pages from the hub's mail, by time and id as a person's.
  const mail = kind === 'c' && isMailPlace(id);
  const before = oldest ? (kind !== 'c' || mail ? `${oldest.ts}:${encodeURIComponent(oldest.id)}` : oldest.ts) : undefined;
  const url = mail ? mailPageUrl(id) : kind === 'c' ? `/api/conversations/${id}/messages` : kind === 'k' ? `/api/conversations/${id}/stream` : `/api/chats/person:${id}/messages`;
  const fetchOnce = async (): Promise<{ status: 'ok' | 'failed'; got: number }> => {
    // A kept copy needs only what changed since it was kept: messages after its newest, and edits inside it.
    const from = t.from;
    // The hub's sync of timelines knows chat only: one with mail or their groups is asked for again.
    const caught = !older && !!from && t.messages.length > 0 && !byPages(key) ? await syncTimelines([t], () => from) : 'refused';
    if (caught === 'failed') return { status: 'failed', got: t.messages.length };
    if (!older) t.from = undefined;
    let got = t.messages.length;
    if (caught === 'refused') {
      const page = await api<P.MessagePage & { quoted?: P.MessageView[]; conversationIds?: string[] }>(`${url}?limit=60${before ? `&before=${before}` : ''}`);
      if (timelines.get(key) !== t) return { status: 'failed', got: 0 };
      // A glance or an older page: people the client did not know yet go in without moving `metaRev`, which would
      // otherwise re-render every mounted message and sidebar row mid-scroll. One it knew and that changed still does.
      const quietIds = t.glance || older;
      absorbIdentities(page.identities, quietIds ? { quietUnasked: true } : undefined);
      if (page.quoted?.length) {
        let updated = false;
        for (const m of page.quoted) {
          if (quoted.has(m.id)) updated = true;
          quoted.set(m.id, m);
        }
        if (updated) timelineChanged();
      }
      if (stale) {
        // Kept messages the hub no longer has in this range were deleted meanwhile.
        const gotIds = new Set(page.messages.map((m) => m.id));
        const cutoff = page.hasMore ? (page.messages[0]?.ts ?? Infinity) : -Infinity;
        t.messages = t.messages.filter((m) => !stale!.has(m.id) || gotIds.has(m.id) || m.ts < cutoff);
      }
      mergeMessages(t.messages, page.messages);
      if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
      t.hasMore = page.hasMore;
      got = page.messages.length;
      if (page.conversationIds) t.conversationIds = page.conversationIds;
    }
    return { status: 'ok', got };
  };
  try {
    // After the socket (unless fetching in parallel while reconnecting), so nothing falls between page and live events.
    if (!older) {
      if (!connected.peek()) nudge('action');
      if (!parallelHttp) await socketOpen();
      if (opening) waitOn(key, 'hub');
      t.fetchedAt = Date.now();
    }
    let result: { status: 'ok' | 'failed'; got: number };
    try {
      result = await fetchOnce();
    } catch (e) {
      if (!(parallelHttp && !hadSocket && e instanceof TypeError)) throw e;
      result = { status: 'failed', got: t.messages.length };
    }
    if (result.status === 'failed' && parallelHttp && !hadSocket) {
      // Hub unreachable while disconnected: fall back to waiting on socketOpen(), then load once connected.
      if (opening) waitOn(key, 'link');
      await socketOpen();
      if (opening) waitOn(key, 'hub');
      t.fetchedAt = Date.now();
      result = await fetchOnce();
    } else if (result.status === 'ok' && parallelHttp && !hadSocket) {
      needPostSocketCatchUp = true;
    }
    // No network: what is shown stays, and the sync after the next connection brings it up to date, or a try of its
    // own when the socket outlived the blip.
    if (result.status === 'failed') return void retryKept(key);
    const got = result.got;
    // The hub's page came: pushes' copies left here while it loaded go, if the hub has caught up (arrived.ts).
    stripArrived(t);
    if (mail) {
      // Mail has no network to ask for more: the hub holds it, or asks its server itself.
    } else if (kind === 'c' && older) {
      // Stored messages ran out, which is not the start of the conversation: Discord and Matrix can backfill.
      if (!t.hasMore) t.hasMore = await fromNetwork(t, id, t.messages[0]?.ts);
    } else if (kind === 'c') {
      // Large Discord servers push live messages only for channels open in the client, so what is stored may be
      // stale: ask for the latest on open. Show what we have meanwhile, unless that is nothing. A glance asks only
      // when nothing is stored.
      if (opening) waitOn(key, 'network');
      if (got && t.glance) t.hasMore = true;
      else if (got) {
        t.hasMore = true;
        behind = true;
        void fromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      } else t.hasMore = await fromNetwork(t, id);
    } else if (kind === 'k' && ownMessages(id)) {
      // A Matrix room's stream: the room's own latest from the network, as the room alone asks (above), then the
      // stream's own page again, so what is held stays one unbroken span of every thread. Its threads' come with the
      // room's sync; a Zulip channel has none of its own.
      if (older && !t.hasMore) t.hasMore = await streamFromNetwork(t, id, t.messages[0]);
      else if (opening) {
        waitOn(key, 'network');
        behind = true;
        void streamFromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      }
    }
    finished = true;
  } catch (e) {
    // The page did not come (the network, most likely): the timeline keeps what it shows and catches up later.
    console.warn('timeline not loaded', key, e);
  } finally {
    if (opening && !behind) waitDone(key, finished);
    t.loading = false;
    t.prefetch = false;
    over();
    timelineChanged(key);
    // Kept pages store only the newest messages, so paging older history needs no snapshot write mid-scroll.
    if (!older) persistSoon();
    // Fetched over HTTP before the socket finished opening: if resync() did not already cover it, catch up once live.
    if (finished && needPostSocketCatchUp) {
      void socketOpen()
        .then(syncSettled)
        .then(() => {
          if (timelines.get(key) === t && !t.loading && (t.fetchedAt ?? 0) < openedAt) void catchUp(key);
        });
    }
  }
}

/** A channel that takes messages of its own (a Matrix room, a Discord text channel): not a forum of threads. */
const ownMessages = (id: string) => {
  const c = db.conversations.get(id);
  return !!c && c.variant !== 'forum' && c.variant !== 'media';
};

/** Ask the conversation's network for messages, then show what the hub stored. Returns whether there may be older ones. */
async function fromNetwork(t: Timeline, conversationId: string, beforeTs?: number): Promise<boolean> {
  const r = await api<{ count?: number; done?: boolean }>(`/api/conversations/${conversationId}/history`, { body: { beforeTs, limit: 50 } }).catch(() => null);
  if (!r?.count) return false;
  const page = await api<P.MessagePage>(`/api/conversations/${conversationId}/messages?limit=60${beforeTs ? `&before=${beforeTs}` : ''}`).catch(() => null);
  if (page) absorbIdentities(page.identities, beforeTs !== undefined ? { quietUnasked: true } : undefined);
  if (page?.messages.length) mergeMessages(t.messages, page.messages);
  return !r.done;
}

/**
 * A stream's room asked of its network (`before`: the oldest held, for older ones), then the stream's page from there:
 * the room's page alone could reach further back than the threads' messages held. Whether there may be older ones.
 */
async function streamFromNetwork(t: Timeline, channelId: string, before?: P.MessageView): Promise<boolean> {
  const r = await api<{ count?: number; done?: boolean }>(`/api/conversations/${channelId}/history`, { body: { beforeTs: before?.ts, limit: 50 } }).catch(() => null);
  if (!r?.count) return false;
  const cursor = before ? `&before=${before.ts}:${encodeURIComponent(before.id)}` : '';
  const page = await api<P.MessagePage>(`/api/conversations/${channelId}/stream?limit=60${cursor}`).catch(() => null);
  if (page) absorbIdentities(page.identities, before ? { quietUnasked: true } : undefined);
  if (page?.messages.length) mergeMessages(t.messages, page.messages);
  return !r.done || !!page?.hasMore;
}

export async function loadNewer(key: string) {
  const t = timelines.get(key);
  const lastTs = t?.messages[t.messages.length - 1]?.ts;
  if (!t?.detached || t.loading || lastTs === undefined) return;
  t.loading = true;
  const id = key.slice(2);
  try {
    const page = await api<P.MessagePage>(`/api/conversations/${id}/messages?after=${lastTs}&limit=60`);
    absorbIdentities(page.identities);
    for (const m of page.messages) upsertInto(t.messages, m);
    t.detached = page.hasMore;
  } finally {
    t.loading = false;
    timelineChanged(key);
  }
}

/** Back to the live end of a conversation. */
export function toLatest(key: string) {
  timelines.delete(key);
  return loadTimeline(key);
}

/**
 * A timeline whose pages carry mail, which the hub's sync of timelines does not. Non-mail DMs keep their `elsewhere`
 * rows in keptpages.ts so relaunches catch up through syncTimelines without a redundant full-page re-render.
 */
export function byPages(key: string): boolean {
  return holdsMail(key);
}

/** What they wrote elsewhere, by message: newer copies replace older ones. */
function mergeElsewhere(had: P.ElsewhereView[] | undefined, got: P.ElsewhereView[]): P.ElsewhereView[] {
  const by = new Map((had ?? []).map((e) => [e.messageId, e]));
  for (const e of got) by.set(e.messageId, e);
  return [...by.values()].sort((a, b) => a.ts - b.ts);
}

/**
 * A timeline with mail or elsewhere rows, brought up to date by its newest page laid over what it holds, so nothing it
 * shows goes away meanwhile.
 */
async function refreshMail(key: string) {
  const t = timelines.get(key);
  if (!t || t.loading || t.detached) return;
  const [kind, id] = [key.slice(0, 1), key.slice(2)];
  const url = kind === 'p' ? `/api/chats/person:${id}/messages` : isMailPlace(id) ? mailPageUrl(id) : `/api/conversations/${id}/messages`;
  const page = await api<P.MessagePage>(`${url}?limit=60`).catch(() => null);
  if (!page || timelines.get(key) !== t) return;
  absorbIdentities(page.identities);
  for (const m of page.messages) upsertInto(t.messages, m);
  if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
  timelineChanged(key);
}

/** Timelines to bring up to date once a burst of mail events is over. */
const mailStale = new Set<string>();
let mailStaleTimer: ReturnType<typeof setTimeout> | undefined;
export function mailMoved(keys: string[]) {
  for (const k of keys) if (timelines.has(k)) mailStale.add(k);
  if (!mailStale.size || mailStaleTimer) return;
  mailStaleTimer = setTimeout(() => {
    mailStaleTimer = undefined;
    const ks = [...mailStale];
    mailStale.clear();
    for (const k of ks) void catchUp(k);
  }, 150);
}

/** Keep older history only while the same journal still vouches for it. */
export function reload(key: string, reset = false) {
  const epoch = db.sync?.epoch;
  const t = timelines.get(key);
  if (!t) return Promise.resolve();
  timelines.delete(key);
  // A glance stays one: only opening it asks the network.
  return loadTimeline(key, false, { glance: t.glance }).then(() => {
    const fresh = timelines.get(key);
    if (fresh && !reset && epoch === db.sync?.epoch) for (const m of t.messages) if (!isArrivedCopy(m) && !fresh.messages.some((x) => x.id === m.id)) upsertInto(fresh.messages, m);
    timelineChanged(key);
  });
}

/**
 * A kept copy whose catch-up got no answer (fillTimeline), tried again a few times, waiting longer each time,
 * unless a reconnect's sync caught it up first (that clears `from`). Where the hub cannot say, it loads afresh.
 */
function retryKept(key: string, wait = 2000) {
  setTimeout(async () => {
    const t = timelines.get(key);
    const from = t?.from;
    if (!t || !from || t.loading) return;
    const r = await syncTimelines([t], () => from);
    if (r === 'ok') {
      if (t.from === from) t.from = undefined;
      timelineChanged(key);
      persistSoon();
    } else if (r === 'refused') {
      timelines.delete(key);
      void loadTimeline(key);
    } else if (wait < 30_000) retryKept(key, wait * 2);
  }, wait);
}

const catching = new Set<string>();
/** A timeline missed something (a message stored without a live event): ask for what is newer than it holds. */
export async function catchUp(key: string) {
  const t = timelines.get(key);
  const pos = db.sync;
  if (!t || catching.has(key)) return;
  catching.add(key);
  try {
    if (byPages(key)) await refreshMail(key);
    else if (!pos || (await syncTimelines([t], () => pos)) === 'refused') await reload(key);
  } finally {
    catching.delete(key);
    timelineChanged(key);
  }
}

export function timelineRequest(t: Timeline, seq: number): P.SyncTimelineRequest {
  // A push's copy (arrived.ts) is not what the timeline holds: the hub is asked from the newest it sent.
  const { newest, oldest } = heldEnds(t.messages);
  return {
    key: t.key,
    seq,
    newest,
    oldest,
    ...(t.detached ? { newer: false } : {}),
    ...(t.key.startsWith('p:') || t.key.startsWith('k:') ? { conversationIds: t.conversationIds ?? [] } : {}),
  };
}

/** What a sync answer says about timelines: new and changed messages, or a fresh page where the held one was too far behind. */
export function applyTimelines(r: Extract<P.SyncResponse, { sync: unknown }>) {
  absorbIdentities(r.identities);
  r.quoted.forEach((m) => quoted.set(m.id, m));
  if (r.quoted.length) timelineChanged();
  for (const tl of r.timelines) {
    const t = timelines.get(tl.key);
    if (t) {
      applyTimelineDelta(t, tl);
      timelineChanged(t.key);
    }
    // One that moved here while away goes from the timeline that held it before.
    if (tl.key.startsWith('c:') || tl.key.startsWith('k:')) for (const m of tl.messages) for (const k of leaveOtherTimelines(timelines.values(), m, streamChannelOf(db, m.conversationId))) timelineChanged(k);
  }
}

/**
 * Bring timelines up to date from the journal position each is current to. 'refused' when the hub cannot say
 * (another epoch, too old, an old hub): the caller loads them afresh. 'failed' when there was no answer.
 */
async function syncTimelines(list: Timeline[], posOf: (t: Timeline) => P.SyncPosition): Promise<'ok' | 'refused' | 'failed'> {
  const byEpoch = new Map<string, Timeline[]>();
  for (const t of list) {
    const p = posOf(t);
    if (p.v !== SYNC_VERSION) return 'refused';
    (byEpoch.get(p.epoch) ?? byEpoch.set(p.epoch, []).get(p.epoch)!).push(t);
  }
  for (const [epoch, ts] of byEpoch) {
    let r: P.SyncResponse;
    try {
      r = await api<P.SyncResponse>('/api/sync', { body: { v: SYNC_VERSION, epoch, timelines: ts.map((t) => timelineRequest(t, posOf(t).seq)) } satisfies P.SyncRequest });
    } catch (e) {
      return e instanceof TypeError ? 'failed' : 'refused';
    }
    if (db.sync && epoch !== db.sync.epoch) return 'failed';
    if (r.full) return 'refused';
    applyTimelines(r);
  }
  return 'ok';
}

/** Drop a timeline fetched ahead (and its scoped signal) when not currently loading. */
export function dropGlanceTimeline(key: string): boolean {
  const t = timelines.get(key);
  if (!t) return true;
  if (!t.glance || t.loading) return false;
  timelines.delete(key);
  evictTimelineRev(key);
  return true;
}

sized('loadsUnderWay', () => underWay.size);
