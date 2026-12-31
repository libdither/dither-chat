/**
 * What pushes brought while the app was closed, shown before the hub answers (docs/notifications.md, "A copy in the
 * push"). The service worker (src/worker/sw.ts), or the Android app (Arrived.kt), keeps each push's copy of its message
 * and each read elsewhere; a start from the snapshot lays them over it, so tapping a notification opens a chat that
 * already has the message, offline too.
 *
 * It is a layer, never data: nothing of it is saved (the snapshot is not written while it shows), and it is taken
 * away whole right before the hub's own answer is applied (state.ts `resync`, `bootstrap`), in the same task, so the
 * hub's state replaces it without a flicker and nothing is counted twice. Each conversation it changed gets its
 * object from before back, unless something else replaced it meanwhile; its messages leave the timelines and the
 * inbox, unless the hub's copy replaced them already. Kept pages never see it: their catch-up asks from their newest
 * message the hub sent (`heldEnds`), not from a copy.
 *
 * Only what is newer than the snapshot is shown, and nothing kept longer than KEEP_MS.
 * The timeline uses `isArrivedCopy` to mark possible gaps above groups of push copies.
 */
import { signal } from '@preact/signals';
import type { ArrivedRecord, FromWorker } from './worker/messages.ts';
import type * as P from '@dither-chat/protocol';
import { db, inbox, notificationMessage, notificationTapSeq, route, setConversationLocal, timelines, type Timeline } from './store.ts';
import { conversationMetaChanged, firstHeld, mergeInbox, messageOrder, pushCopies as copies, upsertInto } from './syncmodel.ts';
import { changed, timelineChanged } from './versions.ts';

export type { ArrivedRecord };

interface ConvState {
  lastMessage: P.MessagePreview | null;
  lastMessageAt: number | null;
  vantages: P.VantageView[];
}

interface OverlayPlan {
  /** Each conversation's row as the newest push left it. */
  convs: Map<string, ConvState>;
  /** The messages to show, oldest first. */
  messages: P.MessageView[];
  before: Map<string, P.MessageView[]>;
}

const isRecord = (r: any): r is ArrivedRecord =>
  !!r && typeof r.key === 'string' && typeof r.at === 'number' && typeof r.conv === 'string' && (r.kind === 'clear' || (r.kind === 'message' && typeof r.arrived?.message?.id === 'string' && r.arrived.message.conversationId === r.conv && Array.isArray(r.arrived.vantages)));

/** As long as the worker and the Android app keep a record. */
const KEEP_MS = 3 * 24 * 3600 * 1000;

const readAll = (v: P.VantageView[], upTo: number | undefined): P.VantageView[] => v.map((x) => ({ ...x, unread: 0, mentions: 0, lastReadTs: upTo === undefined ? x.lastReadTs : Math.max(x.lastReadTs ?? 0, upTo) }));

/**
 * What to show over the snapshot (pure). `conv` is the conversation as the snapshot has it. A message no newer than
 * the snapshot's last one is left out; a conversation's row takes the newest push's state when it is newer than the
 * snapshot's. A read elsewhere that came after that push, up to or past its last message, leaves it read; a clear without
 * `upTo` is not a read (the hub took a phone-list row back) and changes nothing.
 */
export function planOverlay(records: unknown[], conv: (id: string) => P.ConversationView | undefined, now = Date.now()): OverlayPlan {
  const convs = new Map<string, ConvState>();
  const messages: P.MessageView[] = [];
  const before = new Map<string, P.MessageView[]>();
  const valid = records.filter((r): r is ArrivedRecord => isRecord(r) && now - r.at <= KEEP_MS).sort((a, b) => a.at - b.at);
  const newest = new Map<string, { at: number; s: ConvState }>();
  for (const r of valid) {
    const c = conv(r.conv);
    if (!c || r.kind !== 'message') continue;
    const a = r.arrived;
    const m = a.message;
    const known = c.lastMessageAt ?? -Infinity;
    if (m.ts < known || (m.ts === known && c.lastMessage?.id === m.id)) continue;
    const body = a.cut ? `${m.body}…` : m.body;
    messages.push(a.cut ? { ...m, body } : m);
    if (Array.isArray(a.before)) {
      before.set(m.id, a.before.filter(x => x?.conversationId === r.conv && !x.deleted && x.ts >= known && x.id !== m.id && messageOrder(x, m) < 0));
    }
    // The hub leaves out the preview's text when it is the message's body (hub arrived.ts).
    const lastMessage = a.lastMessage?.id === m.id && !a.lastMessage.text && body ? { ...a.lastMessage, text: body } : a.lastMessage;
    const prior = newest.get(r.conv)?.s;
    const latest = prior?.lastMessage;
    if ((a.lastMessageAt ?? -Infinity) > known && (lastMessage && latest
        ? messageOrder(lastMessage, latest) >= 0
        : a.lastMessageAt! >= (prior?.lastMessageAt ?? -Infinity)))
      newest.set(r.conv, { at: r.at, s: { lastMessage, lastMessageAt: a.lastMessageAt, vantages: a.vantages } });
  }
  for (const [id, n] of newest) convs.set(id, n.s);
  for (const r of valid) {
    if (r.kind !== 'clear' || r.upTo === undefined) continue;
    const c = conv(r.conv);
    if (!c) continue;
    const n = newest.get(r.conv);
    const state = convs.get(r.conv) ?? { lastMessage: c.lastMessage, lastMessageAt: c.lastMessageAt, vantages: c.vantages };
    // A read from before the newest push, or up to a time before its last message, leaves that message unread.
    if (n && r.at < n.at) continue;
    if (state.lastMessageAt !== null && r.upTo < state.lastMessageAt) continue;
    convs.set(r.conv, { ...state, vantages: readAll(state.vantages, r.upTo) });
  }
  // One copy per message, oldest first.
  const seen = new Set<string>();
  const out = messages.reverse().filter((m) => !seen.has(m.id) && !!seen.add(m.id)).reverse();
  out.sort(messageOrder);
  return { convs, messages: out, before };
}

// ------------------------------------------------------------------ the layer

type Phase = 'waiting' | 'open' | 'closed';
let phase: Phase = 'waiting';
/** Every record this start was given; each batch plans again from all of them. */
let records: unknown[] = [];
/** Each conversation it changed: the object before, and the one it put in. */
const swapped = new Map<string, { before: P.ConversationView; put: P.ConversationView }>();
/** Conversations the hub's own row replaced while the layer showed: it leaves them alone from then on. */
const yielded = new Set<string>();
let shown: P.MessageView[] = [];
/** What the copies pushed off the end of a full inbox, put back when they go. */
let bumped: P.MessageView[] = [];

// Neither preview belongs in a timeline, inbox, read receipt or sync cursor. Only the tapped visit draws it.
export const preceding = new WeakMap<P.MessageView, P.MessageView[]>();
export interface TapContext {
  messages: P.MessageView[];
  hasNewer?: boolean;
  cached?: boolean;
}

export const tapContext = signal<TapContext | null>(null);
notificationTapSeq.subscribe(() => { tapContext.value = null; });
notificationMessage.subscribe(() => { tapContext.value = null; });

/** Android may beat the page to the hub, or answer after another notification or navigation. */
export function receiveTapContext(id: string, messages: P.MessageView[], hasNewer?: boolean, cached = false) {
  const r = route.peek();
  if (r.view !== 'inbox' || !r.conv || notificationMessage.peek() !== id || !Array.isArray(messages)) return;
  if (cached && tapContext.peek()?.cached === false) return;
  if (messages.every(m => m?.conversationId === r.conv) && messages.some(m => m.id === id && !m.deleted))
    tapContext.value = { messages, hasNewer, cached };
}

/** A message on screen that is a push's copy, not yet the hub's. */
export const isArrivedCopy = (m: P.MessageView) => copies.has(m);

/** Whether push copies are currently laid over local state (snapshot.ts skips persisting while true). */
export const hasArrivedOverlay = () => phase === 'open' && (swapped.size > 0 || shown.length > 0);

/** A copy changed in place (a reaction, a mark: state.ts patchMessage) is still a copy. */
export function carryArrived(from: P.MessageView, to: P.MessageView) {
  if (copies.has(from)) copies.add(to);
  const before = preceding.get(from);
  if (before) preceding.set(to, before);
}

/** Records came (the worker's store, or the Android app's hello): shown if the snapshot is up and the hub is not. */
export function addArrived(more: unknown[]) {
  if (phase === 'closed' || !more.length) return;
  records.push(...more);
  if (phase === 'open') apply();
}

/** The snapshot is on screen (main.tsx): what came so far shows; or there is none, and nothing will. */
export function openArrived(fromSnapshot: boolean) {
  if (phase !== 'waiting') return;
  if (!fromSnapshot) return void close();
  phase = 'open';
  apply();
}

/**
 * The live socket dropped on an already-open page (state.ts dropped): accept push copies again while disconnected so
 * tapping a notification shows the pushed message immediately before reconnect finishes. Taken away whole on the next
 * resync/bootstrap (`dropArrived`).
 */
export function reopenArrived() {
  if (phase !== 'closed') return;
  phase = 'open';
  records = [];
}

function apply() {
  const before = (id: string) => swapped.get(id)?.before ?? db.conversations.get(id);
  const plan = planOverlay(records, before);
  /** The conversations put or put back: only their last messages and counts change (versions.ts `changed`), or null. */
  let touched: Set<string> | null = new Set();
  const swap = (id: string, from: P.ConversationView, to: P.ConversationView) => {
    setConversationLocal(id, to);
    if (conversationMetaChanged(from, to)) touched = null;
    else touched?.add(id);
  };
  // Rows: as the plan says now, and those it no longer changes as they were. One the hub replaced meanwhile (frames
  // released after a failed catch-up) is the hub's from then on.
  for (const [id, { before: b, put }] of swapped) {
    const now = db.conversations.get(id);
    if (now !== put) yielded.add(id);
    else if (!plan.convs.has(id)) swap(id, put, b);
    else continue;
    swapped.delete(id);
  }
  for (const [id, st] of plan.convs) {
    if (yielded.has(id)) continue;
    const b = before(id);
    if (!b) continue;
    const put = { ...b, ...st };
    swap(id, db.conversations.get(id) ?? b, put);
    swapped.set(id, { before: b, put });
  }
  const fresh = plan.messages.filter((m) => !shown.some((x) => x.id === m.id));
  for (const m of fresh) {
    copies.add(m);
    const before = plan.before.get(m.id);
    if (before?.length) {
      for (const x of before) copies.add(x);
      preceding.set(m, before);
    }
  }
  shown = [...shown, ...fresh];
  // Not over a copy the inbox already has from the hub.
  const inboxed = fresh.filter((m) => !inbox.value.some((x) => x.id === m.id));
  if (inboxed.length) {
    // Only the overlay changes here. Expiry belongs to the live inbox after the hub answers.
    const next = mergeInbox(inbox.value, inboxed, -Infinity);
    bumped.push(...inbox.value.filter((m) => !next.includes(m)));
    inbox.value = next;
  }
  for (const t of timelines.values()) arrivedInto(t);
  changed('list', touched ?? undefined);
}

/** The copies that belong in a timeline, put in it: one opened while the layer shows (state.ts fillTimeline). */
export function arrivedInto(t: Timeline) {
  if (phase !== 'open' || !shown.length || t.detached) return;
  const convIds = t.key.startsWith('c:')
    ? [t.key.slice(2)]
    : t.key.startsWith('k:')
      ? [t.key.slice(2), ...(db.threads.get(t.key.slice(2)) ?? [])]
      : (t.conversationIds ?? [...db.conversations.values()].filter((c) => c.shape === 'direct' && `p:${c.peerPersonId}` === t.key).map((c) => c.id));
  let added = false;
  for (const m of shown) {
    if (!convIds.includes(m.conversationId) || t.messages.some((x) => x.id === m.id)) continue;
    upsertInto(t.messages, m);
    added = true;
  }
  if (added) timelineChanged(t.key);
}

/**
 * The hub's answer is about to be applied: the layer goes, in this same task. A timeline still loading its own page
 * (the chat a notification opened) keeps its copies until that page comes (`stripArrived`), so the message does not
 * leave and come back.
 */
export function dropArrived() {
  if (phase === 'closed') return;
  close();
  const restored = new Set<string>();
  for (const [id, { before, put }] of swapped) if (db.conversations.get(id) === put) (setConversationLocal(id, before), restored.add(id));
  swapped.clear();
  yielded.clear();
  if (shown.length || restored.size) {
    for (const t of timelines.values()) if (!t.loading) stripArrived(t);
    if (inbox.value.some((m) => copies.has(m)) || bumped.length) inbox.value = mergeInbox(inbox.value.filter((m) => !copies.has(m)), bumped, -Infinity);
    changed('list', restored.size ? restored : undefined);
  }
  shown = [];
  bumped = [];
}

/** A timeline's copies leave, once the layer is gone and its page from the hub came (state.ts fillTimeline). */
export function stripArrived(t: Timeline) {
  if (phase !== 'closed') return;
  const n = t.messages.length;
  t.messages = t.messages.filter((m) => !copies.has(m));
  if (t.messages.length !== n) timelineChanged(t.key);
}

function close() {
  phase = 'closed';
  records = [];
}

/** The newest and oldest of a timeline's messages that came from the hub, not from a push (state.ts timelineRequest). */
export function heldEnds(messages: P.MessageView[]) {
  let i = messages.length - 1;
  while (i >= 0 && copies.has(messages[i])) i--;
  const first = firstHeld(messages);
  return { newest: messages[i]?.ts ?? 0, newestId: messages[i]?.id, oldest: first?.ts ?? 0, oldestId: first?.id };
}

// ------------------------------------------------------------------ where they are kept

const DB = 'dither-arrived';

/** What the worker kept (src/worker/sw.ts), and what it keeps from now on while this page is open (main.tsx). */
export function listenArrived() {
  void readKept().then(addArrived);
  navigator.serviceWorker?.addEventListener('message', (e: MessageEvent<FromWorker>) => {
    if (e.data?.t === 'arrived' && Array.isArray(e.data.records)) addArrived(e.data.records);
  });
}

function readKept(): Promise<unknown[]> {
  if (typeof indexedDB === 'undefined') return Promise.resolve([]);
  return new Promise((resolve) => {
    const q = indexedDB.open(DB, 1);
    q.onupgradeneeded = () => q.result.createObjectStore('arrived');
    q.onerror = q.onblocked = () => resolve([]);
    q.onsuccess = () => {
      const d = q.result;
      try {
        const r = d.transaction('arrived', 'readonly').objectStore('arrived').getAll();
        r.onsuccess = () => (d.close(), resolve(r.result));
        r.onerror = () => (d.close(), resolve([]));
      } catch {
        d.close();
        resolve([]);
      }
    };
  });
}

let tellApp: ((upTo: number) => void) | null = null;
/** The Android app keeps its own records (android.ts): it is told which go. */
export function onArrivedDone(fn: (upTo: number) => void) {
  tellApp = fn;
}

/**
 * The hub caught this copy up, from a request made at `upTo` (this device's clock): the records kept before then go,
 * from the worker's store and the Android app's (`android` sends `arrived.done`). One that came while it was asking
 * stays for the next start, which leaves it out as no newer than its snapshot.
 */
export function doneArrived(upTo: number) {
  tellApp?.(upTo);
  if (typeof indexedDB === 'undefined') return;
  const q = indexedDB.open(DB, 1);
  q.onupgradeneeded = () => q.result.createObjectStore('arrived');
  q.onsuccess = () => {
    const d = q.result;
    try {
      const t = d.transaction('arrived', 'readwrite');
      const st = t.objectStore('arrived');
      const c = st.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        if ((cur.value as { at?: number })?.at !== undefined && (cur.value as { at: number }).at <= upTo) cur.delete();
        cur.continue();
      };
      t.oncomplete = t.onerror = t.onabort = () => d.close();
    } catch {
      d.close();
    }
  };
}

/** Signing out (login.ts): none of it outlives the session. */
export function forgetArrived() {
  tapContext.value = null;
  tellApp?.(Number.MAX_SAFE_INTEGER);
  try {
    indexedDB.deleteDatabase(DB);
  } catch {}
}

/** For tests: back to a fresh start. */
export function resetArrived() {
  phase = 'waiting';
  records = [];
  swapped.clear();
  yielded.clear();
  shown = [];
  bumped = [];
}
