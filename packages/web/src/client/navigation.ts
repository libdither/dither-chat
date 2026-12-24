import type { ToWorker } from '../worker/messages.ts';
import { effect, untracked } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { leaveLayerEntry, takeOverLayers } from '../phone.ts';
import { timelineChanged, timelineRev } from '../versions.ts';
import { href, parseHash, type Route } from '../routes.ts';
import { calendarAt } from '../plans.ts';
import { api } from '../api.ts';
import { pageGeneration } from '../snapshot.ts';
import { waitDone, waitOn } from '../waits.ts';
import { absorbIdentities, db, timelines, route, notificationMessage, notificationTapSeq, pref } from '../store.ts';
import { isMailPlace } from '../mail/chats.ts';
import { withMailMarks } from '../mail/feedback.ts';
import { readIn, tidyNotifications, trackNotification } from '../shade.ts';
import { dismissToastsWhere, toast } from '../toasts.ts';
import { discardTimeline, readMessages, stripRooms } from './history.ts';
import { absorbQuotes } from './quotes.ts';
import { timelineKey, timelineSource, loadTimeline } from './timelines.ts';
import { inTimeline } from './banners.ts';
import { wakeLink } from './connection.ts';

// Leave a chat and its Undo goes away. Enter a chat and its message banner goes away.
function dismissViewed(r: Route) {
  const here = 'conv' in r ? r.conv : undefined;
  dismissToastsWhere((t) => (!!t.chat && t.chat !== here) || (!!t.message && viewingNotify(r, t.message)));
}
effect(() => {
  const r = route.value;
  untracked(() => dismissViewed(r));
});
/** An old link (`#/groups/…`) shows its new address, in place. */
function canonicalHash() {
  const h = href(route.value);
  if (location.hash.startsWith('#/groups') && h !== location.hash) history.replaceState(history.state, '', h);
}
if (typeof window !== 'undefined') {
  canonicalHash();
  // The entry the app opened on. adoptOpened shapes it once the app has its data, as a page's list may need it.
  if (history.state === null) history.replaceState({ prev: null, opened: true }, '');
  window.addEventListener('hashchange', (e) => {
    // An address from outside go() (typed, or a script's) makes an entry with no state yet. It gets what go() would have
    // written: the entry before it remembered, and a page's list under it.
    if (history.state === null) write(location.hash, new URL(e.oldURL).hash || null, true, null);
    route.value = parseHash();
    canonicalHash();
  });
}

let listUnder: (to: Route, from: Route | null) => Route | null = () => null;
/** Which list to write under a page in history, going there `from` a route: App says, from pages.ts, on a phone. */
export const setListUnder = (f: (to: Route, from: Route | null) => Route | null) => void (listUnder = f);
let fill: (r: Route) => Route = (r) => r;
/** What go() adds to a route before going: App fills in a server's last channel (lastchannel.ts). */
export const setRouteFill = (f: (r: Route) => Route) => void (fill = f);
/** Told of a list entry put under page `page`, which no route change announces (activity.ts keeps a trail of entries). */
export const listUnderHooks = new Set<(list: string, page: string) => void>();
/** Called synchronously on notification open so panes and timelines begin warming before Preact renders. */
export const openRouteHooks = new Set<(r: Route) => void>();

/** One-shot timestamp for snapping the phone pager without a 280 ms slide when opened from an OS notification. */
let instantNavAt = 0;
export function consumeInstantNav(): boolean {
  if (!instantNavAt) return false;
  const fresh = performance.now() - instantNavAt < 500;
  instantNavAt = 0;
  return fresh;
}

/**
 * Open a route from an external notification click (SW postMessage or Android bridge): wake the live socket,
 * snap the phone pager immediately, navigate, and let registered warmers kick off data/chunk loads before render.
 */
export function openFromNotification(hash: string, o: { wake?: boolean } = {}) {
  if (o.wake !== false) wakeLink('wake');
  const r = parseHash(hash);
  instantNavAt = performance.now();
  go(r, false);
  if (r.view === 'inbox' && r.conv) {
    const nm = new URLSearchParams(hash.split('?')[1]).get('nm');
    notificationMessage.value = nm;
    if (nm) notificationTapSeq.value++;
  }
  for (const h of openRouteHooks) h(r);
}

/** Writes an entry for `h`, over the current one or after it, with the list it keeps under it first if it needs one. */
function write(h: string, prev: string | null, replace: boolean, from: Route | null) {
  const list = listUnder(parseHash(h), from);
  const under = list && href(list);
  if (under) {
    if (replace) history.replaceState({ prev }, '', under);
    else history.pushState({ prev }, '', under);
    for (const f of listUnderHooks) f(under, h);
    history.pushState({ prev: under }, '', h);
  } else if (replace) history.replaceState({ prev }, '', h);
  else history.pushState({ prev }, '', h);
}

/**
 * Each entry remembers the one before it, so a back button can tell going back from opening the list fresh.
 * Navigating closes any open sheet or panel, and takes over its history entry rather than stacking on it. On a
 * phone a list's page goes on top of that list, so back from it, by any way, shows the list (pages.ts).
 */
export function go(r: Route, replace = false) {
  r = fill(r);
  const h = href(r);
  const layered = takeOverLayers();
  if (h === location.hash && !replace) {
    if (layered) leaveLayerEntry();
    return void (route.value = parseHash(h));
  }
  if (replace) history.replaceState({ prev: history.state?.prev ?? null }, '', h);
  else write(h, location.hash, layered, parseHash());
  route.value = parseHash(h);
}

/**
 * The entry the app opened on (from a link or a notification), once there is data to say where its page lives: it
 * gets what go() would have written, a page's list under it. Only that entry: one an address typed in made before
 * then has no state until its hashchange, a task later, which writes it with the entry before it; written here first,
 * it would lose that, and Escape and back from it would go to its list instead of where you came from.
 */
export function adoptOpened() {
  if (history.state?.opened) write(location.hash, null, true, null);
}

/** Back where you came from, or to `fallback` when this page was opened directly. */
export function back(fallback: Route) {
  if (history.state?.prev) history.back();
  else go(fallback, true);
}

/** The route a back press would land on, when it is known. */
export const previousRoute = (): Route | null => (history.state?.prev ? parseHash(history.state.prev) : null);
// ------------------------------------------------------------------ notifications

/** Kept off this device by its own rules (docs/devices.md). The id is activity.ts's deviceId(), read here without importing it. */
function quietHere(ev: { quiet?: string[] }): boolean {
  if (!ev.quiet?.length) return false;
  try {
    return ev.quiet.includes(localStorage.getItem('dither-chat:device') ?? '');
  } catch {
    return false;
  }
}

/** Whether the page holds what a notification shows as read (shade.ts). */
export const readHere = readIn(db);

function alreadyReadHere(ev: Extract<P.ClientEvent, { t: 'notify' }>): boolean {
  if (ev.keep || ev.calendar || ev.noticeId || ev.ts === undefined) return false;
  const tag = ev.mailThreadId ?? ev.conversationId;
  return !!tag && readHere(tag, ev.ts, {}) === true;
}

/** Only push alerts appear on the page. Silent updates still move lists and badges. */
export const showsHere = (ev: Extract<P.ClientEvent, { t: 'notify' }>) => (!ev.level || ev.level === 'push') && !quietHere(ev) && !alreadyReadHere(ev);

/**
 * After each catch-up with the hub (a start, a reconnect): notices.ts checks its own. Notifications of what was read
 * while this page was away go here (shade.ts), whether this browser was closed or only offline; `dither:tidied` marks
 * when (scripts/verify-clear.ts waits for it).
 */
export const freshHooks = new Set<() => void>([() => void tidyNotifications(readHere).then(() => performance.mark('dither:tidied'))]);

/** Whether `r` already shows the conversation, person, thread, mail route, approval chat, or notices page `ev` is about. */
function viewingNotify(r: Route, ev: Pick<Extract<P.ClientEvent, { t: 'notify' }>, 'conversationId' | 'mailThreadId' | 'noticeId' | 'approvalChat'>): boolean {
  if (ev.approvalChat && r.view === 'inbox' && r.conv === ev.approvalChat) return true;
  if (ev.noticeId && !ev.approvalChat && r.view === 'notices') return true;
  if (r.view === 'profile') return false;
  const openConv = 'conv' in r ? r.conv : undefined;
  return inTimeline(ev) ?? (!!openConv && (ev.conversationId === openConv || ev.mailThreadId === openConv));
}

function dismissOnReturn() {
  dismissViewed(route.peek());
}

export function onNotify(ev: Extract<P.ClientEvent, { t: 'notify' }>) {
  if (!showsHere(ev)) return;
  const hidden = document.visibilityState !== 'visible';
  if (!hidden && viewingNotify(route.value, ev)) return;
  // A calendar reminder (docs/calendar.md) opens the calendar where it is.
  const cal = ev.calendar;
  // A notice (docs/notices.md) opens under Notices; approval notices open their own approval chat in the inbox.
  const notice = ev.noticeId;
  const approvalChat = ev.approvalChat;
  const messageId = !ev.keep && (ev.messageId?.startsWith('msg_') || ev.messageId?.startsWith('mml_')) ? ev.messageId : undefined;
  const open = cal
    ? () => go({ view: 'calendar', at: calendarAt(cal.open) })
    : approvalChat
      ? () => go({ view: 'inbox', conv: approvalChat })
      : notice
        ? () => go({ view: 'notices', notice })
        : messageId && ev.conversationId
          ? () => {
              go({ view: 'inbox', conv: ev.conversationId });
              notificationMessage.value = messageId;
              notificationTapSeq.value++;
            }
          : undefined;
  const conversationId = notice ? undefined : ev.conversationId;
  const message = conversationId && !ev.keep && !cal && !approvalChat && !ev.requestId ? ev : undefined;
  if (hidden && message) document.addEventListener('visibilitychange', dismissOnReturn, { once: true });
  const { title, body, reasons, icon, network } = ev;
  toast({ kind: 'notify', title, body, conversationId, message, reasons, icon, network, action: open }, 8000);
  if (!pref('pushEnabled') && pref('notifications') && 'Notification' in window && Notification.permission === 'granted' && hidden) {
    // A group's own picture goes over the sender's, as in a push (delivery.ts conv).
    const c = ev.conversationId ? db.conversations.get(ev.conversationId) : undefined;
    const conv = c && c.shape !== 'direct' && c.avatar ? { shape: c.shape === 'channel' || c.shape === 'thread' ? 'channel' : 'group', icon: c.avatar } : undefined;
    const ts = ev.ts ?? c?.lastMessageAt ?? undefined;
    const silent = ev.alert === false;
    const show = (reg?: ServiceWorkerRegistration) => {
      // The worker draws the picture and the network's badge, as it does for a push (sw.js).
      // `keep`: a reminder or a held summary, which no read closes (shade.ts).
      // This fallback knows where to open, but has no push tier from which to offer notification actions.
      if (reg?.active) return reg.active.postMessage({ t: 'notify', d: { title, body, conversationId: ev.conversationId, tapMessageId: messageId, inbox: !ev.conversationId && !cal, icon, network, nid: ev.nid, ...(ts !== undefined ? { ts } : {}), ...(silent ? { alert: false } : {}), ...(conv ? { conv } : {}), ...(cal ? { calendar: cal } : {}), ...(notice ? { noticeId: notice } : {}), ...(approvalChat ? { approvalChat } : {}), ...(ev.keep ? { keep: true } : {}) } } satisfies ToWorker);
      const tag = cal ? `calendar:${cal.eventKey}` : (ev.conversationId ?? 'dither-inbox');
      const data = { conversationId: ev.conversationId, messageId, inbox: !ev.conversationId && !cal, calendar: cal, notice, ...(approvalChat ? { approvalChat } : {}), ...(ts !== undefined ? { ts } : {}), ...(ev.keep ? { keep: true } : {}) };
      const opts = { body, tag, icon: conv?.icon ?? icon, silent, data };
      if (reg) reg.showNotification(title, opts);
      else {
        const n = new Notification(title, opts);
        n.onclick = () => {
          window.focus();
          if (open) {
            if (messageId) wakeLink('wake');
            instantNavAt = performance.now();
            open();
            for (const h of openRouteHooks) h(route.peek());
          } else {
            openFromNotification(href({ view: 'inbox', conv: ev.conversationId }));
          }
        };
        trackNotification(tag, n, data);
      }
    };
    // Not every browser has service workers, and none has them outside a secure context.
    if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then(show, () => show());
    else show();
  }
}

/** Single-flight deduplication for context jumps (pre-render hook + Timeline effect share one request). */
const jumpingTo = new Map<string, Promise<boolean>>();

type ContextPage = P.MessageContext & { conversationIds?: string[] };

/** Fetch a context window around `messageId` once, install it as a detached timeline, or return 'legacy' / 'missing'. */
function jumpContext(key: string, url: string, messageId: string, opts: { convId?: string; mailMarks?: boolean; allowLegacy?: boolean } = {}): Promise<'ok' | 'missing' | 'legacy'> {
  const generation = pageGeneration;
  const fetchedAt = Date.now();
  waitOn(key, 'hub', { steps: ['hub'] });
  const req = api<ContextPage>(url);
  return readMessages(opts.mailMarks ? withMailMarks(req) : req).then(
    (result) => {
      const { page, gone } = result;
      if (generation !== pageGeneration || gone.ids.has(messageId) || (opts.convId && gone.rooms.has(opts.convId))) {
        waitDone(key, false);
        return 'ok';
      }
      if (opts.allowLegacy && typeof page.hasNewer !== 'boolean') {
        waitDone(key, false);
        return 'legacy';
      }
      stripRooms(page, gone);
      absorbIdentities(page.identities);
      absorbQuotes([page], { read: result, quiet: true });
      discardTimeline(key, {
        key,
        messages: page.messages,
        hasMore: page.hasMore,
        loading: false,
        fetchedAt,
        detached: !!page.hasNewer,
        ...(page.conversationIds ? { conversationIds: page.conversationIds } : {}),
        ...(page.elsewhere ? { elsewhere: page.elsewhere } : {}),
      });
      waitDone(key, false);
      timelineChanged(key);
      return 'ok';
    },
    () => (waitDone(key, false), 'missing'),
  );
}

function dedupeJump(slot: string, run: () => Promise<boolean>): Promise<boolean> {
  const existing = jumpingTo.get(slot);
  if (existing) return existing;
  const p = run().finally(() => jumpingTo.get(slot) === p && jumpingTo.delete(slot));
  jumpingTo.set(slot, p);
  return p;
}

/** Make sure a message is loaded, replacing the window around it if it is not. */
export async function jumpTo(conversationId: string, messageId: string) {
  const key = timelineKey('c', conversationId);
  if (timelines.get(key)?.messages.some((m) => m.id === messageId)) return;
  if (isMailPlace(conversationId)) {
    if (!(await jumpInChat(key, messageId))) toast({ kind: 'error', title: 'Message not found', body: 'It may have been moved or deleted.' });
    return;
  }
  await dedupeJump(`${key}\0${messageId}`, async () => {
    const r = await jumpContext(key, `/api/messages/${messageId}/context`, messageId, { convId: conversationId });
    if (r === 'missing') toast({ kind: 'error', title: 'Message not found', body: 'It may have been deleted.' });
    return r === 'ok';
  });
}

/** Pages a fallback crawl may go back if an older hub ignores `?around=`. */
const CHAT_JUMP_PAGES = 10;

/** Once a timeline is not loading. */
function timelineIdle(key: string): Promise<void> {
  return new Promise((done) => {
    let stop: (() => void) | undefined;
    stop = effect(() => {
      timelineRev(key).value;
      if (timelines.get(key)?.loading) return;
      queueMicrotask(() => stop?.());
      done();
    });
  });
}

/**
 * Open a person's chat (`p:`), channel stream (`k:`), or mail chat (`c:`) at a message: fetches the context window
 * around the target in a single request (`?around=`), falling back to backward paging only if an older hub ignores it.
 */
export function jumpInChat(key: string, messageId: string): Promise<boolean> {
  if (timelines.get(key)?.messages.some((m) => m.id === messageId)) return Promise.resolve(true);
  return dedupeJump(`${key}\0${messageId}`, async () => {
    const { kind, mail, url } = timelineSource(key);
    const r = await jumpContext(key, `${url}?around=${encodeURIComponent(messageId)}`, messageId, { mailMarks: mail || kind === 'p', allowLegacy: true });
    if (r !== 'legacy') return r === 'ok';
    await loadTimeline(key);
    await timelineIdle(key);
    for (let i = 0; ; i++) {
      const t = timelines.get(key);
      if (t?.messages.some((m) => m.id === messageId)) return true;
      if (!t?.hasMore || i >= CHAT_JUMP_PAGES) return false;
      await loadTimeline(key, true);
      await timelineIdle(key);
    }
  });
}

/** Open a conversation at a message, warming its pane chunk and context request before Preact renders. */
export function openMessage(conversationId: string, messageId: string) {
  const r = route.value;
  go(r.view === 'search' ? { view: 'search', q: r.q, conv: conversationId, msg: messageId } : { view: 'inbox', conv: conversationId, msg: messageId });
  const next = route.peek();
  for (const h of openRouteHooks) h(next);
}
