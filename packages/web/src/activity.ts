/**
 * The activity log, on this device (docs/activity.md): one record per stay on a screen or place, how the user got
 * there, and what they did; and what became of each notification. Sent to the hub in batches, like usage.ts, and
 * kept only there. Ids, times and counts: never what was said, and never what was typed into search.
 *
 * How the user got somewhere is read from where they clicked (a capture listener: the rail, an inbox row and its
 * rank, a search result, a toast, a link in a timeline) and from history (back, forward). A notification tap
 * arrives as a hash carrying the push's id (`?n=`), from sw.js or the Android app.
 */
import { effect, signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { WATCH_EVERY } from '@dither-chat/protocol';
import { inboxKeyOf, inboxRows, rowConvs, rowMuted, type InboxRow } from './model/inbox.ts';
import { placeConv, rootCommunity } from './model/places.ts';
import { api, apiHooks, db, eventHooks, href, listUnderHooks, notificationMessage, notificationTapSeq, parseHash, route, sayLive, showsHere, socketOpenHooks, type Route } from './state.ts';
import { shownInbox } from './inbox.ts';
import { NEW_VISIT_AFTER } from './tracker.ts';
import { typedHooks } from './typing.ts';
import { deskPresent, startDeskPresence } from './deskpresence.ts';
import { inUse } from './usage.ts';
import { VisitLog, firstTap, samePlace, shadowRankOf, type Arrival, type Place } from './visits.ts';
import { viewer } from './viewer.ts';

const DEVICE_KEY = 'dither-chat:device';
const OUTBOX_KEY = 'dither-chat:activity-outbox';
/** Push ids this device already opened from (visits.ts `firstTap`). */
const TAPPED_KEY = 'dither-chat:tapped';
/** A click this recent decides how the next place was reached. */
const CLICK_WINDOW = 2000;

/** What the hub says about the log: on or off, retention, how much is kept. */
export const activityInfo = signal<P.ActivityInfo | null>(null);

// ------------------------------------------------------------------ this device

const isAndroid = () => !!(globalThis as any).DitherAndroid;
const isPhone = () => isAndroid() || /Android|iPhone|iPad|\biOS\b/i.test(navigator.userAgent);

export function deviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) localStorage.setItem(DEVICE_KEY, (id = 'dev-' + Math.random().toString(36).slice(2, 12)));
    return id;
  } catch {
    return 'dev-unknown';
  }
}

/** "Firefox on Linux", "Android app": enough to tell devices apart in an export. */
function deviceLabel(ua = navigator.userAgent): string {
  if (isAndroid()) return 'Android app';
  const browser = /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'unknown';
  return `${browser} on ${os}`;
}

// ------------------------------------------------------------------ where the user is

function convPlace(id: string): Place {
  // A mail thread, opened as a chat of its own from an inbox row, a link or a search.
  if (id.startsWith('mth_')) return { view: 'mail', conversationId: id };
  // A person's email route (mail/chats.ts): a stay on its newest thread, which is what the inbox listed.
  if (id.startsWith('email:')) {
    const ch = db.mail.chats.get(id);
    return { view: 'mail', conversationId: ch?.threadIds[0] ?? id, personId: ch?.personId ?? null };
  }
  const c0 = db.conversations.get(id);
  const c = c0 ? placeConv(c0) : null;
  const root = c?.spaceIds.length ? rootCommunity(c.spaceIds[0]) : null;
  return { view: 'conversation', conversationId: id, personId: c?.shape === 'direct' ? (c.peerPersonId ?? null) : null, spaceId: root?.id ?? c?.spaceIds[0] ?? null };
}

function placeOf(r: Route): Place {
  switch (r.view) {
    case 'inbox':
      return r.conv ? convPlace(r.conv) : { view: 'inbox' };
    case 'search':
      return r.conv ? convPlace(r.conv) : { view: 'search' };
    case 'space':
      return r.conv ? { ...convPlace(r.conv), spaceId: rootCommunity(r.space)?.id ?? r.space } : { view: 'space', spaceId: rootCommunity(r.space)?.id ?? r.space };
    case 'folder':
      return r.conv ? convPlace(r.conv) : r.person ? { view: 'person', personId: r.person } : { view: 'folder' };
    case 'people':
      return r.person ? { view: 'person', personId: r.person } : { view: 'people' };
    case 'profile':
      return r.conv ? convPlace(r.conv) : r.space ? { view: 'space', spaceId: rootCommunity(r.space)?.id ?? r.space } : { view: 'profile', personId: r.person ?? null };
    // How it sorts is triage's own page.
    case 'model':
      return { view: 'triage' };
    default:
      return { view: r.view };
  }
}

/** Full ordered inbox row keys & optional live visible-end accessor registered by InboxSidebar (even when virtualized). */
interface InboxViewAccess {
  ids: readonly string[];
  finding?: boolean;
  visibleEnd?: () => number | null;
}
let inboxView: InboxViewAccess | null = null;
let inboxIndex: Map<string, number> | null = null;

/** Register the mounted inbox list's full ordered row IDs and optional live visible-end rank accessor. */
export function setInboxView(view: InboxViewAccess | null, expected?: InboxViewAccess | null): void {
  if (expected !== undefined && inboxView !== expected) return;
  inboxView = view;
  inboxIndex = null;
}

function inboxRankOf(id: string): number | null {
  if (!inboxView) return null;
  if (!inboxIndex) {
    inboxIndex = new Map();
    const { ids } = inboxView;
    for (let i = 0; i < ids.length; i++) inboxIndex.set(ids[i], i);
  }
  return inboxIndex.get(id) ?? null;
}

/** How a click got the user somewhere, from where it landed. */
export function arrivalOf(el: Element | null): Arrival {
  if (!el) return { source: 'other' };
  if (el.closest('.toast')) return { source: 'toast' };
  if (el.closest('.rail, .tabbar')) return { source: 'rail' };
  if (el.closest('.switcher, .search-pane, .search-place, .search-inline')) return { source: 'search' };
  if (el.closest('.board')) return { source: 'triage' };
  // An item of For you: its position in the snapshot rides as the rank.
  const item = el.closest('.foryou [data-pos]');
  if (item) return { source: 'foryou', rank: Number(item.getAttribute('data-pos')) };
  if (el.closest('.foryou')) return { source: 'foryou' };
  // A thread under an open channel row (docs/inbox.md "One row per channel") counts as that row.
  const under = el.closest('[data-in-row]');
  const row = el.closest('[data-row]') ?? under?.closest('[data-row-key]')?.querySelector('[data-row]') ?? null;
  const list = row?.closest('.sidebar-inner');
  // The inbox's list: its rank counts across the sections, top to bottom.
  if (row && list?.classList.contains('inbox-side')) {
    if (inboxView?.finding) return { source: 'search' };
    const id = row.getAttribute('data-row')!;
    // A row of several conversations (a person's, a channel's) has the merge's score and need.
    const a = db.attention.get(id) ?? inboxRows().find((r) => r.key === id);
    const hasView = !!inboxView?.ids.length;
    const ids: readonly string[] = hasView ? inboxView!.ids : [...list.querySelectorAll('[data-row]')].map((r) => r.getAttribute('data-row')!);
    const rank = hasView ? (inboxRankOf(id) ?? -1) : ids.indexOf(id);
    return { source: 'inbox', rank, score: a ? Math.round(a.score * 10) / 10 : null, needs: a?.needs ?? null, shadowRank: shadowRankAt(ids, rank) };
  }
  if (row || el.closest('.sidebar')) return { source: 'list' };
  if (el.closest('.timeline-scroll, .conv-head, .details, .pane')) return { source: 'link' };
  return { source: 'other' };
}

/**
 * Where the row at `index` of the inbox's rows (`ids`, as on screen) would stand in the shadow order with mail, or
 * null when the hub works none out. A chat of several routes scores the highest of its routes, as in the order shown.
 */
function shadowRankAt(ids: readonly string[], index: number): number | null {
  if (index < 0) return null;
  let anyShadow = false;
  for (const a of db.attention.values()) {
    if (a.shadow !== undefined) {
      anyShadow = true;
      break;
    }
  }
  if (!anyShadow) return null;
  const byKey = new Map(inboxRows().map((r) => [r.key, r]));
  const scoreOf = (id: string) => db.attention.get(id);
  const rowOf = (id: string) => {
    const r: InboxRow | undefined = byKey.get(id);
    if (!r) return { shadow: scoreOf(id)?.shadow ?? null, score: scoreOf(id)?.score ?? 0, muted: false };
    const parts = r.kind === 'conv' ? rowConvs(r).map((c) => c.id) : [r.key];
    const shadows = parts.map((p) => scoreOf(p)?.shadow).filter((x): x is number => x !== undefined);
    return { shadow: shadows.length ? Math.max(...shadows) : null, score: r.score, muted: rowMuted(r) };
  };
  return shadowRankOf(ids.map(rowOf), index);
}

/**
 * The deepest inbox row on screen now (0 = top, counted as an inbox row's `rank` is), or null when the inbox's list
 * is not on screen. Numbers only: no row is named.
 */
export function inboxDepth(visible?: [string, number][]): number | null {
  if (document.visibilityState !== 'visible') return null;
  const list = document.querySelector('.sidebar-inner.inbox-side');
  const scroll = list?.querySelector('.side-scroll');
  if (!list || !scroll) return null;
  const box = scroll.getBoundingClientRect();
  const bottom = Math.min(box.bottom, window.innerHeight);
  if (box.height <= 0 || box.right <= 0 || box.left >= window.innerWidth || box.top >= bottom) return null;
  const rows = list.querySelectorAll('[data-row]');
  if (inboxView) {
    let deepest = -1;
    let lastTop = -Infinity;
    for (let i = 0; i < rows.length; i++) {
      const el = rows[i];
      if (el.hasAttribute('data-vpinned')) continue;
      const id = el.getAttribute('data-row');
      const r = id ? inboxRankOf(id) : null;
      if (r === null) continue;
      const bounds = el.getBoundingClientRect();
      lastTop = bounds.top;
      if (id && bounds.bottom > Math.max(0, box.top) && lastTop < bottom) visible?.push([id, r]);
      if (lastTop >= bottom) break;
      if (r > deepest) deepest = r;
    }
    const total = inboxView.ids.length;
    if (inboxView.visibleEnd && lastTop < bottom && (deepest < 0 || (total > 0 && deepest < total - 1))) {
      const end = inboxView.visibleEnd();
      if (end && end > 0) deepest = Math.max(deepest, total > 0 ? Math.min(total - 1, end - 1) : end - 1);
    }
    return deepest >= 0 ? deepest : null;
  }
  // Fallback when no `inboxView` is registered: the last row whose top is above the list's bottom edge.
  let lo = 0;
  let hi = rows.length - 1;
  let deepest = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().top < bottom) {
      deepest = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return deepest >= 0 ? deepest : null;
}

// ------------------------------------------------------------------ state

let log: VisitLog | null = null;
let enabled = true;
let pending: (Arrival & { at: number }) | null = null;
/** The latest in-app notification per conversation ('' for the inbox), for a toast's tap. */
const toastNid = new Map<string, string>();
/** Hashes this tab moved through, to tell back from forward. */
const trail: string[] = [];
/** Snapshots not yet on the hub, by visit id: a later snapshot replaces an earlier one. */
let outbox = new Map<string, P.VisitRecord>();
let events: P.NotificationEvent[] = [];
/** Inbox actions not yet on the hub (Mark As Read on a row owing a reply). */
let actions: P.InboxAction[] = [];
const sentIds = new Set<string>();

let saveTimer: ReturnType<typeof setTimeout> | null = null;
const flushSave = () => {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify({ visits: [...outbox.values()], events, actions }));
  } catch {}
};
const save = (immediate = false) => {
  if (immediate || typeof window === 'undefined') return flushSave();
  if (saveTimer === null) saveTimer = setTimeout(flushSave, 250);
};
function load() {
  try {
    const o = JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? 'null');
    outbox = new Map((o?.visits ?? []).map((v: P.VisitRecord) => [v.id, v]));
    events = o?.events ?? [];
    actions = o?.actions ?? [];
  } catch {}
}

/** Whether a draft waits in a conversation's message box (Timeline keeps it in localStorage). */
function draftIn(conversationId: string): boolean {
  try {
    return !!localStorage.getItem(`dither-chat:draft:${conversationId}`);
  } catch {
    return false;
  }
}

/** The reply owed at a conversation, as its inbox row has it: when it began, and whether the row shows ↩. */
function owedAt(conversationId: string): { since: number | null; shown: boolean } | null {
  const key = inboxKeyOf(conversationId);
  const row = inboxRows().find((r) => r.key === key);
  const own = db.attention.get(conversationId);
  if (!row && !own) return null;
  const since = row?.owedSince ?? own?.owedSince ?? null;
  return { since, shown: !!row?.needs && since !== null };
}

/**
 * Mark As Read on inbox rows (each route of a chat of several, or a mail thread): logged when the row showed a reply
 * you owe, since reading it there says something about whether you will answer (docs/activity.md).
 */
export function noteRowRead(kind: 'conversation' | 'mail', ids: string[]) {
  if (!log || !enabled) return;
  const at = Date.now();
  let n = 0;
  for (const id of ids) {
    // The row's ↩, and the route (or thread) whose turn it is.
    const shown = kind === 'mail' ? !!db.attention.get(id)?.needs : !!owedAt(id)?.shown;
    const since = db.attention.get(id)?.owedSince ?? null;
    if (!shown || since === null) continue;
    actions.push({ id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 10)}`, device: deviceId(), action: 'read', targetKind: kind, targetId: id, at, owedSince: since });
    n++;
  }
  if (!n) return;
  save();
  void flush();
}

/** The newest message of these conversations (a chat's routes) is on screen, at `ts`. */
export function noteSeen(conversationIds: string[], ts: number) {
  if (!log || !enabled) return;
  log.seen(conversationIds, ts);
}

// ------------------------------------------------------------------ what this page is watching

/** The chats each open timeline shows at their newest message (Timeline's `noteNewest`). */
const atNewest = new Map<object, string[]>();
let watchSaid: string | null = null;
let watchSaidAt = 0;

/**
 * A timeline shows these chats (a chat's routes) at their newest message, or (null) no longer does. The hub hears,
 * while the page is in use, so it sends no push about them (P.ClientWatching, docs/notifications.md). Not part of the
 * activity log: it holds nothing and is said even with the log off.
 */
export function noteNewest(owner: object, conversationIds: string[] | null) {
  if (conversationIds?.length) atNewest.set(owner, conversationIds);
  else atNewest.delete(owner);
  sayWatching();
}

/** Tells the hub when this page's active/present state or watched chats change, and again every WATCH_EVERY while active or present. */
function sayWatching() {
  if (typeof document === 'undefined') return;
  const active = inUse();
  const present = deskPresent(active, isPhone());
  const ids = active ? [...new Set([...atNewest.values()].flat())].sort() : [];
  const key = `${active ? 1 : 0}:${present ? 1 : 0}:${ids.join(',')}`;
  if (key === watchSaid && (!(active || present) || Date.now() - watchSaidAt < WATCH_EVERY)) return;
  const msg: P.ClientWatching = { t: 'watching', device: deviceId(), label: deviceLabel(), active, present, conversationIds: ids };
  if (!sayLive(JSON.stringify(msg))) return;
  watchSaid = key;
  watchSaidAt = Date.now();
}

function collect() {
  if (!log) return;
  for (const v of log.take()) outbox.set(v.id, v);
  save();
}

/** Launch parameters from the hash of a notification tap. */
const tapParams = (hash: string) => new URLSearchParams(hash.split('?')[1]);

/** A tap's id, if this device has not opened from that push before; a replayed launch intent gives null. */
function freshTap(id: string | null): string | null {
  if (!id) return null;
  let seen: string[] = [];
  try {
    seen = JSON.parse(localStorage.getItem(TAPPED_KEY) ?? '[]');
    if (!Array.isArray(seen)) seen = [];
  } catch {}
  const t = firstTap(seen, id);
  if (!t.fresh) return null;
  try {
    localStorage.setItem(TAPPED_KEY, JSON.stringify(t.seen));
  } catch {}
  return id;
}

function event(id: string, kind: P.NotificationEventKind, seen?: P.NotificationSeen) {
  if (!enabled) return;
  events.push({ id, event: kind, device: deviceId(), at: Date.now(), ...(seen ? { seen } : {}) });
  save();
}

/**
 * A notification was tapped and the app is about to open `hash` (sw.js's `open` message, the Android app's intent).
 * Call before navigating. Already there, the tap starts a new stay; a stay begun a moment ago by coming to the front
 * is relabelled as the tap.
 */
export function noteOpen(hash: string) {
  if (!log || !enabled) return;
  const id = tapParams(hash).get('n');
  const pushId = freshTap(id);
  // The same push again is the app replaying how it was launched, not a tap.
  if (id && !pushId) return;
  const arrival: Arrival = { source: 'notification', pushId };
  if (pushId) event(pushId, 'tapped');
  const now = Date.now();
  const place = placeOf(parseHash(hash.startsWith('#') ? hash : `#${hash}`));
  if (log.current && samePlace(log.current, place)) {
    if (!log.relabel(now, arrival, 3000)) log.restart(now, arrival, inUse());
    collect();
    return;
  }
  pending = { ...arrival, at: now };
}

function onRoute(r: Route) {
  if (!log || !enabled) return;
  const now = Date.now();
  const place = placeOf(r);
  let arrival: Arrival = pending && now - pending.at < CLICK_WINDOW ? pending : { source: 'other' };
  if (arrival.source === 'search' && place.conversationId) {
    const key = inboxKeyOf(place.conversationId);
    const rank = shownInbox('all').findIndex((row) => row.key === key);
    arrival = { ...arrival, search: { kind: 'msg' in r && r.msg ? 'message' : 'chat', originalRank: rank < 0 ? null : rank } };
  }
  if (arrival.source === 'toast') arrival = { ...arrival, pushId: toastNid.get(place.conversationId ?? '') ?? null };
  // A thread opened from the conversation it hangs off.
  const cur = log.current;
  if (cur?.conversationId && place.conversationId && cur.conversationId !== place.conversationId && db.conversations.get(place.conversationId)?.shape === 'thread') log.note('threads');
  if (log.enter(now, place, arrival, inUse())) pending = null;
  // The list as the stay begins, once it has drawn.
  afterPaint(sampleViewport);
  if (trail[trail.length - 1] !== location.hash) trail.push(location.hash);
  if (trail.length > 100) trail.splice(0, trail.length - 100);
  collect();
}

// ------------------------------------------------------------------ to the hub

let flushing = false;
async function flush(leaving = false) {
  if (!log || flushing) return;
  flushing = true;
  try {
    log.update(Date.now(), inUse());
    collect();
    const post = (path: string, body: unknown) =>
      fetch(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, keepalive: leaving }).then((r) => (r.ok ? r.json() : null));
    if (events.length) {
      const batch = events.slice(0, 200);
      const r = await post('/api/activity/notifications', { events: batch });
      if (r) events = events.filter((e) => !batch.includes(e));
      if (r?.enabled === false) stopRecording();
    }
    if (actions.length) {
      const batch = actions.slice(0, 200);
      const r = await post('/api/activity/actions', { actions: batch });
      if (r) actions = actions.filter((a) => !batch.includes(a));
      if (r?.enabled === false) stopRecording();
    }
    if (outbox.size) {
      // Keep the last, keepalive request below the browser's 64 KiB limit even with viewport samples.
      const batch: P.VisitRecord[] = [];
      let bytes = 0;
      for (const visit of outbox.values()) {
        bytes += new Blob([JSON.stringify(visit)]).size + 1;
        if (batch.length && (bytes > 60_000 || batch.length === 300)) break;
        batch.push(visit);
      }
      const r = await post('/api/activity/visits', { visits: batch });
      // What changed while this was on its way stays to go again; the hub keeps the latest of each.
      if (r) for (const v of batch) if (outbox.get(v.id) === v) outbox.delete(v.id);
      if (r?.enabled === false) stopRecording();
    }
    save();
  } catch {
    // Offline: it waits, and the hub tells a resend from news by the visits' own ids.
  } finally {
    flushing = false;
  }
}

function stopRecording() {
  enabled = false;
  outbox.clear();
  events = [];
  actions = [];
  log?.close(null);
  log?.take();
  save();
}

export async function fetchActivity(): Promise<P.ActivityInfo | null> {
  try {
    const info = await api<P.ActivityInfo>('/api/activity');
    activityInfo.value = info;
    const was = enabled;
    enabled = info.settings.enabled;
    if (!enabled && was) stopRecording();
    if (enabled && !was) onRoute(route.value);
    return info;
  } catch {
    return null;
  }
}

export async function setActivitySettings(p: Partial<P.ActivitySettings>) {
  await api('/api/activity/settings', { method: 'PUT', body: p });
  return fetchActivity();
}

export async function deleteActivity() {
  stopRecording();
  await api('/api/activity', { method: 'DELETE', body: {} });
  return fetchActivity();
}

/** Once this frame is on screen: reading where rows are before its layout made the page lay out an extra time. */
const afterPaint = (fn: () => void) => requestAnimationFrame(() => setTimeout(fn));

// Sample mounted rows only. Credit the time between snapshots to what was on screen before each change.
function sampleViewport() {
  if (!enabled || !log?.current) return;
  const now = Date.now();
  const active = inUse();
  const rows: [string, number][] = [];
  const messages: string[] = [];
  if (active && !viewer.peek()) {
    const depth = inboxDepth(rows);
    if (!inboxView?.finding) log.saw(depth);
    const pane = document.querySelector('.timeline-scroll');
    const box = pane?.getBoundingClientRect();
    if (pane && box && box.width && box.right > 0 && box.left < innerWidth) {
      for (const el of pane.querySelectorAll('.msg[id^="m-"]')) {
        const b = el.getBoundingClientRect();
        if (b.top >= Math.min(innerHeight, box.bottom)) break;
        if (b.bottom > Math.max(0, box.top)) messages.push(el.id.slice(2));
      }
    }
  }
  log.viewport(now, active, rows, messages);
}

// ------------------------------------------------------------------ wiring

/** Take the launch target before the first render. Recording the visit can wait until after paint. */
export function takeNotificationLaunch() {
  // Opened by a tap on a notification: the hash carries its id. The address bar does not keep it. The Android app made
  // again after Android stopped it starts from the hash it was first launched with: an old push's id is a start.
  const params = tapParams(location.hash);
  const hashId = params.get('n');
  const nid = freshTap(hashId);
  // Cold notification launches carry the message separately from the optional activity id.
  const opened = params.get('nm');
  const r = route.peek();
  if (opened && (nid || !hashId) && r.view === 'inbox' && r.conv) {
    notificationMessage.value = opened;
    notificationTapSeq.value++;
  }
  if (hashId || opened) history.replaceState(history.state, '', href(r));
  return nid;
}

export function startActivity(nid: string | null) {
  if (log || typeof window === 'undefined') return;
  load();
  log = new VisitLog(deviceId(), deviceLabel(), Date.now(), undefined, draftIn, owedAt);
  typedHooks.add((cid) => enabled && log?.typed(cid));
  if (nid) {
    pending = { source: 'notification', pushId: nid, at: Date.now() };
    event(nid, 'tapped');
  } else pending = { source: 'start', at: Date.now() };

  document.addEventListener('click', (e) => (pending = { ...arrivalOf(e.target as Element), at: Date.now() }), true);
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && (e.target as Element)?.closest?.('.switcher')) pending = { source: 'search', at: Date.now() };
    },
    true,
  );
  // A list put under a page in history is an entry too, so back from the page onto it counts as back.
  listUnderHooks.add((list, page) => {
    if (trail[trail.length - 1] === page) trail.splice(trail.length - 1, 0, list);
    else trail.push(list);
  });
  window.addEventListener('popstate', () => {
    const back = trail.length > 1 && trail[trail.length - 2] === location.hash;
    if (back) trail.pop();
    else trail.push(location.hash);
    pending = { source: back ? 'back' : 'forward', at: Date.now() };
  });
  effect(() => onRoute(route.value));

  // What happened during the stay, from the calls the app makes.
  apiHooks.add((path, init) => {
    if (!log || !enabled) return;
    log.update(Date.now(), inUse());
    const body = (init?.body ?? {}) as Record<string, any>;
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/api\/conversations\/([\w-]+)\/send$/))) {
      // A retry of the same send is not another message.
      if (body.clientId && sentIds.has(body.clientId)) return;
      if (body.clientId) {
        if (sentIds.size >= 2000) sentIds.delete(sentIds.values().next().value!);
        sentIds.add(body.clientId);
      }
      log.note('sent', m[1]);
    } else if (path === '/api/mail/send') {
      if (body.clientId && sentIds.has(body.clientId)) return;
      if (body.clientId) {
        if (sentIds.size >= 2000) sentIds.delete(sentIds.values().next().value!);
        sentIds.add(body.clientId);
      }
      if (typeof body.draftKey === 'string' && body.draftKey.startsWith('t:')) log.note('sent', body.draftKey.slice(2));
    } else if (/^\/api\/messages\/[\w-]+\/react$/.test(path)) {
      if (!body.remove) log.note('reactions');
    } else if ((m = path.match(/^\/api\/conversations\/([\w-]+)\/read$/))) {
      const last = db.conversations.get(m[1])?.lastMessage;
      if (last) log.read(m[1], last.id, last.ts);
    } else if (/[?&]before=/.test(path)) log.note('history');
    collect();
  });
  let viewing = false;
  effect(() => {
    const open = !!viewer.value;
    if (open && !viewing) log?.note('attachments');
    viewing = open;
  });
  document.addEventListener('click', (e) => (e.target as Element)?.closest?.('.att-file') && log?.note('attachments'), true);

  // The in-app notification, shown instead of a system one while the app is open.
  eventHooks.add((ev) => {
    if (ev.t !== 'notify' || !ev.nid || !showsHere(ev)) return;
    if (toastNid.size >= 500) toastNid.delete(toastNid.keys().next().value!);
    toastNid.set(ev.conversationId ?? '', ev.nid);
    // Where you saw it (docs/notifications.md): the app's own toast, in front.
    if (document.visibilityState === 'visible') event(ev.nid, 'inapp', { surface: 'toast', sound: 'silent', pageOpen: true });
  });

  const tick = sampleViewport;
  // How far down the inbox you looked: its list scrolled.
  let looking = false;
  document.addEventListener(
    'scroll',
    (e) => {
      if (looking || !(e.target as Element)?.closest?.('.inbox-side, .timeline-scroll')) return;
      looking = true;
      afterPaint(() => {
        looking = false;
        tick();
      });
    },
    true,
  );
  let hiddenAt: number | null = null;
  document.addEventListener('visibilitychange', () => {
    tick();
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      log?.away('hidden');
      collect();
      flushSave();
      void flush(true);
      return;
    }
    log?.away(null);
    // Back after a long time away: the place still open is a new stay.
    if (hiddenAt && Date.now() - hiddenAt > NEW_VISIT_AFTER && enabled) log?.restart(Date.now(), { source: 'resume' }, inUse());
    if (hiddenAt && Date.now() - hiddenAt > 60_000) void fetchActivity();
    hiddenAt = null;
  });
  window.addEventListener('focus', tick);
  window.addEventListener('blur', tick);
  window.addEventListener('pagehide', () => {
    log?.away('closed');
    collect();
    flushSave();
    void flush(true);
  });
  setInterval(tick, 5000);
  setInterval(() => void flush(), 60_000);
  // What this page watches: said again on a new socket, and checked as the page comes and goes, goes idle, or OS idle changes.
  startDeskPresence(isPhone(), sayWatching);
  socketOpenHooks.add(() => {
    watchSaid = null;
    sayWatching();
  });
  for (const ev of ['focus', 'blur']) window.addEventListener(ev, sayWatching);
  document.addEventListener('visibilitychange', sayWatching);
  setInterval(sayWatching, 5000);
  void fetchActivity().then(() => flush());
}
