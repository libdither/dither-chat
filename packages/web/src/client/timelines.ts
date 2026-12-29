import type * as P from '@dither-chat/protocol';
import { SYNC_VERSION } from '@dither-chat/protocol';
import { pageGeneration, persistSoon, touchTimeline } from '../snapshot.ts';
import { absorbQuotes, noticeTargets, showKept } from './quotes.ts';
import { discardTimeline, noteJoin, pageRead, readKept, readMessages, reconcileRooms, stripRooms, type FramePosition } from './history.ts';
import { waitDone, waitOn } from '../waits.ts';
import { LoadsUnderWay } from '../underway.ts';
import { arrivedInto, carryArrived, heldEnds, isArrivedCopy, stripArrived } from '../arrived.ts';
import { applyTimelineDelta, externalQuoteSources, receiveMessage, firstHeld, leaveOtherTimelines, pageCovers, mergeMessages, messageCursor, messageOrder, streamChannelOf, upsertInto } from '../syncmodel.ts';
import { evictTimelineRev, timelineChanged } from '../versions.ts';
import { api } from '../api.ts';
import { absorbIdentities, db, quoted, timelines, type Timeline, connected, unreachable } from '../store.ts';
import { withMailMarks } from '../mail/feedback.ts';
import { holdsMail as byPages, isMailPlace, mailPageUrl } from '../mail/chats.ts';
import { sized } from '../perf.ts';
import { visibleTimelines } from './banners.ts';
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

/** Only the first colon belongs to the timeline key. Email route ids contain the account and address. */
export function timelineSource(key: string) {
  const kind = key[0];
  const id = key.slice(2);
  const mail = kind === 'c' && isMailPlace(id);
  const url = mail ? mailPageUrl(id) : kind === 'c' ? `/api/conversations/${id}/messages` : kind === 'k' ? `/api/conversations/${id}/stream` : `/api/chats/person:${id}/messages`;
  return { kind, id, mail, url };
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

/** The journal can update the chat portion of a loaded person page, but
 * a chat-only answer cannot complete a missing chat and mail preview. */
function needsMailPage(t: Timeline) {
  return (t.key.startsWith('c:') || (t.glance && !t.fetchedAt)) && byPages(t.key);
}

/** The request time matters to reconnect while a preview loads. After a miss
 * only the original saved cursor vouches for history. Keep live arrivals visible
 * but ask for the whole first page behind them on open or reconnect. */
export function missedGlance(t: Timeline, saved?: P.SyncPosition) {
  if (timelines.get(t.key) !== t) return;
  t.fetchedAt = undefined;
  stripArrived(t);
  if (saved) return;
  if (!t.messages.length) discardTimeline(t.key);
  else t.from = db.sync && !needsMailPage(t) ? { ...db.sync, seq: -1 } : undefined;
}

async function fillTimeline(key: string, older: boolean, o: { glance?: boolean; prefetch?: boolean }, pending?: Timeline): Promise<void> {
  let t = pending ? undefined : timelines.get(key);
  if (t?.loading) {
    // User reached the top edge while a silent prefetch was already in flight: surface the loading indicator now.
    if (older && t.prefetch && !o.prefetch) {
      t.prefetch = false;
      timelineChanged(key);
    }
    return underWay.whenDone(key);
  }
  const { kind, id, mail, url } = timelineSource(key);
  if (t && !older) {
    if (o.glance) return;
    const missed = t.glance && !t.fetchedAt;
    if (t.glance) {
      servedFrom(key, t.kept ? 'kept' : missed ? 'hub' : 'glance');
      t.glance = t.kept = false;
      touchTimeline(key);
      if (!missed && kind === 'c' && !mail) {
        waitOn(key, 'network', { network: db.conversations.get(id)?.network, steps: ['network'] });
        void latest(t, id);
      }
    } else servedFrom(key, 'memory');
    if (!missed) {
      if (t.from && !mail) await resumePage(t);
      return;
    }
  }
  if (pending) {
    // Detach an in-flight request on refresh, keeping the saved cursor and quotes.
    t = { ...pending, messages: pending.messages.slice() };
    timelines.set(key, t);
  }
  // A missed preview can still hold a saved window or just live arrivals.
  let stale = !older && t?.withdrawQuotes ? new Set(t.messages) : null;
  if (!t) {
    // Show what this device kept at once. A newer quote here can also update another open page.
    const read = readKept(key);
    const c = read instanceof Promise ? await read : read;
    if (c === null) return;
    // Another load won the storage race. Join it so a real open still promotes a preview.
    if (timelines.has(key)) return loadTimeline(key, older, o);
    t = { key, messages: c?.messages ?? [], ...(c?.elsewhere ? { elsewhere: c.elsewhere } : {}), hasMore: true, loading: false, conversationIds: c?.conversationIds, from: c?.sync, ...(c && o.glance ? { kept: true } : {}) };
    if (c) {
      stale = new Set(c.messages);
      t.withdrawQuotes = showKept(c);
    }
    timelines.set(key, t);
    // What pushes brought since, while the hub has not answered (arrived.ts).
    arrivedInto(t);
    if (!o.glance && !older) servedFrom(key, c ? 'kept' : 'hub');
    if (o.glance) t.glance = true;
    else touchTimeline(key);
  }
  if (older && !t.hasMore) return;
  const silentPrefetch = older && !!o.prefetch;
  t.loading = true;
  t.older = older;
  t.prefetch = silentPrefetch;
  const over = underWay.begin(key);
  // Opening it, step by step, for the bar over the message box (waits.ts): the hub, then the network's latest where
  // the hub asks it. A look ahead (a glance) or older messages are not an open.
  const opening = !older && !o.glance;
  const room = kind === 'c' && !mail;
  // The network's step ends on its own, after this open's page is shown.
  let behind = false;
  let finished = false;
  const saved = t.from;
  let got: number | null = null;
  // Opening on an already-open page whose socket is reconnecting online: fetch over HTTP in parallel with the
  // socket instead of serializing behind the handshake, then let resync/catchUp close any gap once the socket opens.
  const parallelHttp = opening && everConnected && !isNavOffline() && !unreachable.peek();
  const hadSocket = ws?.readyState === WebSocket.OPEN;
  let beforeSocket = parallelHttp && !hadSocket;
  if (opening) {
    const network = room || (kind === 'k' && ownMessages(id)) ? db.conversations.get(id)?.network : undefined;
    const linked = hadSocket || parallelHttp;
    waitOn(key, linked ? 'hub' : 'link', { network, steps: [...(linked ? [] : ['link' as const]), 'hub', ...(network ? ['network' as const] : [])] });
  }
  if (!silentPrefetch) timelineChanged(key);
  // Even one conversation can have more than a page of messages with the same time.
  const oldest = older ? firstHeld(t.messages) : undefined;
  const before = oldest && (t.before ?? messageCursor(oldest));
  // A full bootstrap can replace this timeline while either the HTTP request or the socket is pending.
  const current = () => timelines.get(key) === t;
  const fetchOnce = async (): Promise<number | null> => {
    // A kept copy needs only what changed since it was kept: messages after its newest, and edits inside it.
    const from = t.from;
    // A combined page also needs the mail endpoint. Check its saved chat
    // notices against the journal before retaining any beyond the new window.
    const pages = byPages(key);
    const check = !older && t.messages.length && ((!pages && from) || (stale && t.messages.some(m => m.kind === 'system' || m.blast)));
    const caught = check && from ? await syncTimeline(t, from) : 'refused';
    if (caught === 'failed' || !current()) return null;
    let got = t.messages.length;
    if (caught === 'refused' || pages) {
      const replace = check && caught === 'refused';
      const request = api<P.MessagePage & { conversationIds?: string[] }>(`${url}?limit=60${before ? `&before=${before}` : ''}`);
      const result = await readMessages(mail || kind === 'p' ? withMailMarks(request) : request);
      const { page } = result;
      if (!current()) return null;
      // A glance or an older page: people the client did not know yet go in without moving `metaRev`, which would
      // otherwise re-render every mounted message and sidebar row mid-scroll. One it knew and that changed still does.
      const quietIds = t.glance || older;
      absorbIdentities(page.identities, quietIds ? { quietUnasked: true } : undefined);
      // Until the replacement arrives, the saved replies and their quotes still
      // belong together. A failed or superseded fetch may leave both in use.
      if (replace) t.withdrawQuotes?.();
      absorbQuotes([page], { key: t.key, read: result, quiet: true });
      reconcileRooms(t, page, result);
      const first = page.messages[0];
      if (stale) {
        // Keep live arrivals. A refused delta invalidates the entire saved page. Other page loads
        // replace just the returned range. mergeMessages puts the hub's current copies back below.
        t.messages = t.messages.filter((m) => !stale!.has(m) || (!replace && page.hasMore && (!first || messageOrder(m, first) < 0)));
      }
      if (!older && !t.messages.length) t.pageSeq = page.seq;
      mergeMessages(t.messages, page.messages);
      if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
      t.hasMore = page.hasMore;
      t.before = first && page.hasMore && messageOrder(firstHeld(t.messages)!, first) < 0 ? messageCursor(first) : undefined;
      got = page.messages.length;
      if (page.conversationIds) t.conversationIds = page.conversationIds;
    }
    // Keep the saved cursor across a failed fallback fetch. Only a successful answer covers the page.
    if (!older && t.from === from) confirmPage(t);
    return got;
  };
  try {
    // After the socket (unless fetching in parallel while reconnecting), so nothing falls between page and live events.
    if (!older) {
      if (!connected.peek()) nudge('action');
      if (!parallelHttp) await socketOpen();
      if (!current()) return;
      if (opening) waitOn(key, 'hub');
      t.fetchedAt = Date.now();
    }
    try {
      got = await fetchOnce();
    } catch (e) {
      if (!beforeSocket || !(e instanceof TypeError)) throw e;
    }
    if (!current()) return;
    if (beforeSocket && got === null) {
      // HTTP couldn't reach the hub. Wait for this socket before asking for the page again.
      beforeSocket = false;
      waitOn(key, 'link');
      await socketOpen();
      if (!current()) return;
      waitOn(key, 'hub');
      t.fetchedAt = Date.now();
      got = await fetchOnce();
      if (!current()) return;
    }
    // No network: what is shown stays, and the sync after the next connection brings it up to date, or a try of its
    // own when the socket outlived the blip.
    if (got === null) return void retryKept(t);
    // The hub's page came: pushes' copies left here while it loaded go, if the hub has caught up (arrived.ts).
    stripArrived(t);
    // Ask the network only for a room or for the room's own messages in a stream. Mail pages
    // already go through the mail server. A stream fetch also re-reads its threads (fromNetwork).
    if (room || (kind === 'k' && ownMessages(id))) {
      if (older) {
        if (!t.hasMore) t.hasMore = await fromNetwork(t, id, firstHeld(t.messages));
      } else {
        // Large servers may only push new messages for open rooms. Show the stored page while we
        // check for newer messages. A glance asks only when the hub has nothing for the room.
        if (opening) waitOn(key, 'network');
        if (room && !got) t.hasMore = await fromNetwork(t, id);
        else {
          if (room) t.hasMore = true;
          if (opening) {
            behind = true;
            void latest(t, id);
          }
        }
      }
    }
    finished = true;
  } catch (e) {
    // The page did not come (the network, most likely): the timeline keeps what it shows and catches up later.
    console.warn('timeline not loaded', key, e);
  } finally {
    if (o.glance && !older && got === null) missedGlance(t, saved);
    if (opening && !behind && current()) waitDone(key, finished);
    t.loading = false;
    t.prefetch = false;
    over();
    timelineChanged(key);
    // Kept pages store only the newest messages, so paging older history needs no snapshot write mid-scroll.
    if (!older) persistSoon();
    // Fetched over HTTP before the socket finished opening: if resync() did not already cover it, catch up once live.
    if (finished && beforeSocket) {
      void socketOpen()
        .then(syncSettled)
        .then(() => {
          if (!current()) return;
          if (mail) mailMoved([key]);
          else if (!t.loading && (t.fetchedAt ?? 0) < openedAt) void catchUp(key);
        });
    }
  }
}

/** A channel that takes messages of its own (a Matrix room, a Discord text channel): not a forum of threads. */
const ownMessages = (id: string) => {
  const c = db.conversations.get(id);
  return !!c && c.variant !== 'forum' && c.variant !== 'media';
};

async function latest(t: Timeline, id: string) {
  await fromNetwork(t, id);
  if (timelines.get(t.key) !== t) return;
  waitDone(t.key);
  timelineChanged(t.key);
}

/** Ask the network for the room's history, then page the hub's conversation or stream from the exact boundary. */
async function fromNetwork(t: Timeline, id: string, before?: P.MessageView): Promise<boolean> {
  const r = await api<{ count?: number; done?: boolean }>(`/api/conversations/${id}/history`, { body: { beforeTs: before?.ts, limit: 50 } }).catch(() => null);
  if (!r?.count || timelines.get(t.key) !== t) return false;
  const path = t.key.startsWith('k:') ? 'stream' : 'messages';
  const result = await readMessages(api<P.MessagePage>(`/api/conversations/${id}/${path}?limit=60${before ? `&before=${messageCursor(before)}` : ''}`)).catch(() => null);
  if (result && timelines.get(t.key) === t) {
    const { page, gone } = result;
    stripRooms(page, gone);
    absorbIdentities(page.identities, before ? { quietUnasked: true } : undefined);
    absorbQuotes([page], { key: t.key, read: result, quiet: true });
    mergeMessages(t.messages, page.messages);
  }
  return !r.done || !!result?.page.hasMore;
}

export async function loadNewer(key: string) {
  const t = timelines.get(key);
  const last = t?.messages.at(-1);
  if (!t?.detached || t.loading || !last) return;
  t.loading = true;
  const over = underWay.begin(key);
  const { kind, mail, url } = timelineSource(key);
  try {
    const req = api<P.MessagePage & { conversationIds?: string[] }>(`${url}?after=${messageCursor(last)}&limit=60`);
    const result = await readMessages(mail || kind === 'p' ? withMailMarks(req) : req);
    const { page, gone } = result;
    if (timelines.get(key) !== t) return;
    stripRooms(page, gone);
    absorbIdentities(page.identities);
    absorbQuotes([page], { key: t.key, read: result, quiet: true });
    mergeMessages(t.messages, page.messages);
    if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
    if (page.conversationIds) t.conversationIds = page.conversationIds;
    t.detached = page.hasMore;
  } finally {
    t.loading = false;
    over();
    timelineChanged(key);
  }
}

/** Back to the live end of a conversation. */
export function toLatest(key: string) {
  discardTimeline(key);
  return loadTimeline(key);
}

/**
 * A timeline whose pages carry mail, which the hub's sync of timelines does not. Non-mail DMs keep their `elsewhere`
 * rows in keptpages.ts so relaunches catch up through syncTimeline without a redundant full-page re-render.
 */
export { byPages };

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
async function refreshMail(t: Timeline) {
  const { key } = t;
  while (t.loading && timelines.get(key) === t) {
    const done = underWay.whenDone(key);
    if (!done) return;
    await done;
  }
  if (timelines.get(key) !== t || t.detached) return;
  const { url } = timelineSource(key);
  const result = await readMessages(withMailMarks(api<P.MessagePage & { conversationIds?: string[] }>(`${url}?limit=60`))).catch(() => null);
  const page = result?.page;
  if (!page || timelines.get(key) !== t) return;
  absorbIdentities(page.identities);
  absorbQuotes([page], { key: t.key, read: result, quiet: true });
  reconcileRooms(t, page, result);
  if (page.conversationIds) t.conversationIds = page.conversationIds;
  for (const m of page.messages) upsertInto(t.messages, m);
  if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
  timelineChanged(key);
}

/** Timelines to bring up to date once a burst of mail events is over. */
const mailStale = new Set<string>();
let mailStaleTimer: ReturnType<typeof setTimeout> | undefined;
export function mailMoved(keys: string[]) {
  const affected = new Set(keys);
  // Older hubs replay mail.threads without mail.chats. Include open email filters even
  // for a new thread that wasn't in the route's list before the disconnect.
  for (const key of timelines.keys()) {
    if (!key.startsWith('c:email:')) continue;
    const route = db.mail.chats.get(key.slice(2));
    if (route && (affected.has('p:' + route.personId) || route.threadIds.some((id) => affected.has('c:' + id)))) affected.add(key);
  }
  for (const k of affected) {
    const t = timelines.get(k);
    if (!t) continue;
    mailStale.add(k);
    // A refresh covers only the newest page. A read thread also clears stale flags in older
    // pages we still hold, up to the last message covered by this summary.
    let changed = false;
    for (let i = 0; i < t.messages.length; i++) {
      const m = t.messages[i];
      if (!m.mail || m.mail.seen) continue;
      const thread = db.mail.threads.get(m.mail.threadId);
      if (thread?.unread === 0 && m.ts <= thread.lastAt) {
        t.messages[i] = { ...m, mail: { ...m.mail, seen: true } };
        changed = true;
      }
    }
    if (changed) timelineChanged(k);
  }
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
  const generation = pageGeneration;
  const t = timelines.get(key);
  if (!t) return Promise.resolve();
  if (!reset && t.withdrawQuotes) return fillTimeline(key, false, { glance: t.glance }, t);
  discardTimeline(key);
  // A glance stays one: only opening it asks the network.
  return pageRead(loadTimeline(key, false, { glance: t.glance })).then(({ gone }) => {
    const fresh = timelines.get(key);
    if (fresh && !reset && generation === pageGeneration) {
      const history = t.messages.filter((m) => !isArrivedCopy(m) && !gone.has(m));
      // A merged window is only as current as its older rows.
      if (history.length && fresh.pageSeq !== undefined) fresh.pageSeq = Math.min(fresh.pageSeq, t.pageSeq ?? -1);
      mergeMessages(history, fresh.messages);
      fresh.messages = history;
      timelineChanged(key);
    }
  });
}

/** Once the hub confirms a page its quotes can no longer be withdrawn by a retry. */
export function confirmPage(t: Timeline) {
  t.from = undefined;
  t.withdrawQuotes?.(t.messages);
  t.withdrawQuotes = undefined;
}

/**
 * A kept copy whose catch-up got no answer (fillTimeline), tried again a few times, waiting longer each time,
 * unless a reconnect's sync caught it up first (that clears `from`). Where the hub cannot say, it loads afresh.
 */
function retryKept(t: Timeline, wait = 2000) {
  setTimeout(async () => {
    if (timelines.get(t.key) !== t || !t.from || t.loading) return;
    const result = await resumePage(t);
    if (result === 'failed' && wait < 30_000) retryKept(t, wait * 2);
  }, wait);
}

// A fresh object invalidates an in-flight read even at the same position.
// Always cover the oldest gap, including a requested full reload (seq -1).
function resumeFrom(t: Timeline, from: P.SyncPosition) {
  t.from = { ...from, seq: Math.min(from.seq, t.from?.seq ?? from.seq) };
}

/** A request for older or newer history doesn't cover the rest of the page. Ask once its edges are known. */
async function resumeAfterLoad(t: Timeline) {
  const from = t.from;
  // The inbox and the frames held during this reconnect may change the page again.
  await syncSettled();
  while (timelines.get(t.key) === t && t.from === from) {
    if (!t.loading) {
      if (await resumePage(t) === 'failed') retryKept(t);
      return;
    }
    const done = underWay.whenDone(t.key);
    if (!done) return;
    await done;
  }
}

/** A saved page has its own cursor until either a retry or a normal catch-up succeeds. */
async function resumePage(t: Timeline) {
  if (needsMailPage(t)) return;
  const from = t.from;
  const pos = from ?? db.sync;
  const result = pos ? await syncTimeline(t, pos) : 'refused';
  if (timelines.get(t.key) !== t || t.from !== from) return;
  if (result === 'ok' && from) {
    confirmPage(t);
    t.fetchedAt = Date.now();
    persistSoon();
  } else if (result === 'refused') {
    await reload(t.key, true);
  }
  return result;
}

// Ordinary mail hints share the pending refresh. A rejoin needs a page
// requested after the room came back, even when the earlier request succeeds.
const refreshingMail = new WeakMap<Timeline, boolean>();
/** A timeline missed something (a message stored without a live event): ask for what is newer than it holds. */
export async function catchUp(key: string, firstPage = false) {
  const t = timelines.get(key);
  if (!t) return;
  if (!byPages(key)) {
    if (firstPage && db.sync) {
      // A returning thread can predate both edges. Check the whole page
      // after any older load, even if the socket already passed the purge.
      t.from = { ...db.sync, seq: -1 };
      return resumeAfterLoad(t);
    }
    await resumePage(t);
    return;
  }
  if (refreshingMail.has(t)) {
    if (firstPage) refreshingMail.set(t, true);
    return;
  }
  try {
    do {
      refreshingMail.set(t, false);
      await refreshMail(t);
    } while (refreshingMail.get(t) && timelines.get(key) === t);
  } finally {
    refreshingMail.delete(t);
  }
}

// A timeline can gain older rows while a reconnect is in flight. Only
// the targets and observers in the request or its answer were checked.
export type ConfirmedNotices = WeakMap<Timeline, {
  held?: P.SyncTimelineRequest['noticeQuoteAccounts'];
  incoming: P.OriginalSources;
}>;

// A live join can make a moved target reachable without touching the message.
// Use the cursor before the join and the page that actually observed the notice.
export function refreshHiddenTargets(accounts: Set<string>, from: P.SyncPosition, confirmed?: ConfirmedNotices) {
  const refresh = () => {
    if (db.sync?.epoch !== from.epoch) return;
    for (const t of timelines.values()) {
      const checked = confirmed?.get(t);
      for (const [id, via] of noticeTargets(t.messages)) {
        const held = checked?.held?.[id];
        // A mixed reply and notice requested the original for all observers.
        if (!via || held?.length === 0) continue;
        const incoming = checked?.incoming.get(id);
        if (![...via].some(a => accounts.has(a) && !held?.includes(a) && !incoming?.has(a) && quoted.needsNoticeRefresh(id, a))) continue;
        // In-page originals travel as timeline rows. A quote request for
        // this page cannot return them, even if their observer is missing.
        if (t.messages.some(m => m.id === id && !isArrivedCopy(m))) continue;
        resumeFrom(t, from);
        void resumeAfterLoad(t);
        break;
      }
    }
  };
  noteJoin(refresh);
  refresh();
}

export function timelineRequest(t: Timeline, seq: number): P.SyncTimelineRequest {
  const refs = externalQuoteSources(t.messages, isArrivedCopy);
  let noticeQuoteAccounts: Record<string, string[]> | undefined;
  if (refs.size) for (const id of noticeTargets(t.messages).keys()) {
    if (refs.has(id)) (noticeQuoteAccounts ??= {})[id] = [...(refs.get(id) ?? [])];
  }
  // A push's copy (arrived.ts) is not what the timeline holds: the hub is asked from the newest it sent.
  return {
    key: t.key,
    seq,
    ...heldEnds(t.messages),
    quoteIds: refs.size ? [...refs.keys()] : undefined,
    noticeQuoteAccounts,
    newer: t.detached ? false : undefined,
    conversationIds: t.key.startsWith('p:') || t.key.startsWith('k:') ? t.conversationIds ?? [] : undefined,
  };
}

/**
 * Capture the pages a reconnect can vouch for. Until a page gets its own answer, a newer inbox
 * position says nothing about edits in that page. Keep its old cursor for the next open or save.
 */
export function timelineResume(pos: P.SyncPosition) {
  const generation = pageGeneration;
  const pending = new Map<string, { t: Timeline; from: P.SyncPosition; request?: P.SyncTimelineRequest }>();
  const reset: Timeline[] = [];
  const visible = visibleTimelines();
  const first: P.SyncTimelineRequest[] = [];
  const rest: P.SyncTimelineRequest[] = [];
  function capture(t: Timeline, deferred: boolean) {
    const saved = t.from ?? pos;
    if (saved.v !== pos.v || saved.epoch !== pos.epoch) return void reset.push(t);
    // The inbox and pages are saved separately. The page must cover every purge
    // replayed by the inbox, even when the page was saved more recently.
    const from = saved.seq < pos.seq ? saved : pos;
    const request = deferred ? undefined : timelineRequest(t, from.seq);
    pending.set(t.key, { t, from, request });
    if (request) (visible.has(t.key) ? first : rest).push(request);
  }
  for (const t of timelines.values()) {
    if (!(t.fetchedAt || t.from) || needsMailPage(t)) continue;
    capture(t, t.loading);
  }
  // Side requests can see a newer journal position than the inbox. Keep each
  // batch intact until the entire reconnect succeeds.
  const requests = first.concat(rest);
  const batches: Extract<P.SyncResponse, { sync: unknown }>[] = [];
  function apply(r: Extract<P.SyncResponse, { sync: unknown }>, affected?: Map<Timeline, Timeline>) {
    if (generation !== pageGeneration) return;
    // A page opened after the request can already contain post-rejoin rows. If
    // the inbox purge removed them, ask for that page after the reconnect.
    if (affected) for (const [original, t] of affected) {
      if (pending.get(t.key)?.t !== original) capture(t, true);
    }
    const now = Date.now();
    const confirmed: ConfirmedNotices = new WeakMap();
    const answers = [r, ...batches];
    absorbQuotes(answers, { requests });
    for (const answer of answers) {
      for (const tl of answer.timelines) {
        const page = pending.get(tl.key);
        if (!page?.request || page.t.loading) continue;
        // Only a full replacement covers the room that came back under the old ID.
        if (tl.replace) page.t = affected?.get(page.t) ?? page.t;
        if (timelines.get(tl.key) !== page.t) continue;
        // A page already current before the drop has no saved cursor to invalidate.
        // Supersede any earlier request even when both cursors are undefined.
        syncing.delete(page.t);
        applyTimeline(page.t, tl, answer.sync.seq);
        confirmPage(page.t);
        if (answer.sync.seq >= r.sync.seq) confirmed.set(page.t, {
          held: tl.replace ? undefined : page.request.noticeQuoteAccounts,
          incoming: noticeTargets(tl.messages),
        });
        page.t.fetchedAt = now;
        pending.delete(tl.key);
      }
    }
    for (const t of reset) if (timelines.get(t.key) === t) void reload(t.key, true);
    for (const { t: original, from, request } of pending.values()) {
      const t = affected?.get(original) ?? original;
      if (timelines.get(t.key) !== t || needsMailPage(t)) continue;
      // Give this sync its own cursor. A preview missed in the meantime can
      // have asked for a full first page even if the inbox is further ahead.
      resumeFrom(t, from);
      if (affected?.has(original) || !request || t.loading) void resumeAfterLoad(t);
    }
    return confirmed;
  }
  return { requests, batches, apply };
}

/** A replacement verifies only the replies in its new window. All callers have
 * already installed their targets, so release any remaining saved-only copies. */
export function applyTimeline(t: Timeline, tl: P.SyncTimeline, seq: number, quiet = false) {
  applyTimelineDelta(t, tl, tl.replace && t.key.startsWith('p:') && byPages(t.key));
  if (tl.replace) {
    t.pageSeq = seq;
    t.withdrawQuotes?.();
  }
  if (!quiet) timelineChanged(t.key);
  // A topic move can affect other open pages, including ones outside this batch.
  if (tl.key.startsWith('c:') || tl.key.startsWith('k:')) {
    for (const m of tl.messages) for (const k of leaveOtherTimelines(timelines.values(), m, streamChannelOf(db, m.conversationId), seq)) timelineChanged(k);
  }
}

type PageResult = 'ok' | 'refused' | 'failed';
type PageChanges = Map<string, { at: FramePosition; message?: P.MessageView }>;
const syncing = new WeakMap<Timeline, { from?: P.SyncPosition; changes: PageChanges; result: Promise<PageResult> }>();

/** Unlike a reconnect, a single-page request doesn't hold socket frames. Retain just the latest
 * change per affected message until the answer arrives. A move out leaves no message here. */
export function liveMessage(t: Timeline, m: P.MessageView, at: FramePosition, left = false) {
  if (pageCovers(t, at.seq)) return;
  if (!left) {
    const previous = t.messages.at(-1)?.id;
    receive(t, m);
    if (m.kind === 'system') for (const id of noticeTargets([m]).keys()) quoted.watchNotice(id);
    if (previous !== m.id && t.messages.at(-1)?.id === m.id) t.liveTail = m.id;
  }
  syncing.get(t)?.changes.set(m.id, { at, message: left ? undefined : m });
  timelineChanged(t.key);
}

function receive(t: Timeline, m: P.MessageView) {
  receiveMessage(t, m);
  if (t.key.startsWith('k:') && t.conversationIds && !t.conversationIds.includes(m.conversationId)) {
    t.conversationIds = [...t.conversationIds, m.conversationId];
  }
}

/** An open, a history load and a live hint for the same copy can share the same request. */
function syncTimeline(t: Timeline, pos: P.SyncPosition): Promise<PageResult> {
  const pending = syncing.get(t);
  if (pending && pending.from === t.from) return pending.result;
  const changes: PageChanges = new Map();
  const result = requestTimeline(t, pos, changes).finally(() => {
    if (syncing.get(t)?.changes === changes) syncing.delete(t);
  });
  syncing.set(t, { from: t.from, changes, result });
  return result;
}

async function requestTimeline(t: Timeline, { v, epoch, seq }: P.SyncPosition, changes: PageChanges): Promise<PageResult> {
  if (v !== SYNC_VERSION) return 'refused';
  const generation = pageGeneration;
  const cursor = t.from;
  const body = { v, epoch, timelines: [timelineRequest(t, seq)] } satisfies P.SyncRequest;
  const result = await readMessages(api<P.SyncResponse>('/api/sync', { body })).catch((e) =>
    e instanceof TypeError ? 'failed' as const : 'refused' as const);
  if (generation !== pageGeneration || timelines.get(t.key) !== t || t.from !== cursor || (db.sync && epoch !== db.sync.epoch)) return 'failed';
  if (syncing.get(t)?.changes !== changes) return 'failed';
  if (typeof result === 'string') return result;
  const { page: r, gone } = result;
  if (r.full) return 'refused';
  const tl = r.timelines.find((answer) => answer.key === t.key);
  if (!tl) return 'failed';
  absorbIdentities(r.identities);
  absorbQuotes([r], { read: result, requests: body.timelines, quiet: t.glance });
  // A move supersedes the old copy even if its destination was subsequently purged.
  // Filter the answer first, then recover rejoined rooms only from the live page.
  for (const [id, { at }] of changes) if (at.seq <= r.sync.seq) changes.delete(id);
  if (changes.size) tl.messages = tl.messages.filter((m) => !changes.has(m.id));
  reconcileRooms(t, tl, result);
  applyTimeline(t, tl, r.sync.seq);
  if (tl.replace || tl.conversationIds) {
    for (const { message } of changes.values()) if (message && !gone.rooms.has(message.conversationId)) receive(t, message);
  }
  return 'ok';
}

/** Drop a timeline fetched ahead (and its scoped signal) when not currently loading. */
export function dropGlanceTimeline(key: string): boolean {
  const t = timelines.get(key);
  if (!t) return true;
  if (!t.glance || t.loading) return false;
  discardTimeline(key);
  evictTimelineRev(key);
  return true;
}

sized('loadsUnderWay', () => underWay.size);
