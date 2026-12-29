/**
 * What the last screen needs, kept on this device so the app paints before the hub answers.
 *
 * Without it nothing can show until the live socket opens and /api/bootstrap comes back over the tailnet: on a
 * phone that is seconds. With it, the start is a read from IndexedDB and a JSON.parse, and the hub's answer
 * replaces it a moment later (applyBootstrap replaces the whole `db`, and open timelines are fetched as before).
 *
 * Kept: the bootstrap (every list in the sidebar, unread counts, last messages) and the inbox, in one store, and the
 * newest messages of the conversations opened most recently or fetched ahead, a record each in another (keptpages.ts).
 * Capped, see the limits below and there. The hub stays the only source of truth: nothing here is ever sent back.
 *
 * A snapshot is only read by a build of the same SNAPSHOT_VERSION, so a deploy that changes what it holds in a way
 * older data would break starts once from the network instead of from data the new code does not expect. It used to be
 * a hash of packages/protocol, which threw every device's snapshot away at a quarter of all merges, for a comment or an
 * added field the code reads as optional anyway (docs/sync.md "The snapshot's version").
 */
import type * as P from '@dither-chat/protocol';
import { messageOrder } from './syncmodel.ts';
import { restoreInbox } from './client/inbox.ts';
import { hasArrivedOverlay } from './arrived.ts';
import { afterContent } from './boot.ts';
import { openAppDb, PAGES_STORE as PAGES, resetAppDbForTest, SNAPSHOT_STORE as STORE } from './idb.ts';
import { INDEX_KEY, MAX_PAGES, PageCache, type IndexRecord, type KeptPage, type PageRecord, type PageWrites } from './keptpages.ts';
import { db, inbox, loaded, mailTriage, quoted, timelines } from './store.ts';
import { calendarLink } from './plans.ts';
import { changed, dataVersion, flush, mailChanged, mailDataVersion, timelineChanged } from './versions.ts';
import { bodies as mailBodies, details as mailDetails } from './mail/held.ts';
import { sized } from './perf.ts';

/**
 * Raise it when a change makes a snapshot an older build wrote wrong for this one to read: a field of the bootstrap,
 * the inbox or a kept page renamed or removed, given a new meaning, or newly read as always there. Not for an added
 * field the code takes as optional (an older hub leaves it out too) or anything the catch-up brings again.
 */
// A v1 message's seenVia can include backup-only observers. An empty
// catch-up would never replace those stored notice targets.
const SNAPSHOT_VERSION = 2;
const SCHEMA = `v${SNAPSHOT_VERSION}`;

/**
 * Past this the bootstrap is not written again: what is stored stays, and is caught up from its own position. Reading
 * it back is one JSON.parse, the same the hub's answer costs, so the cap is only against filling the device: the live
 * hub's is 12 MB, and the 12 M cap there had every reload start from the network.
 */
const MAX_BOOTSTRAP_CHARS = 48_000_000;
const MAX_INBOX = 100;
/** Mail the reader opened last (docs/mail.md): its threads and bodies, so they open offline too. */
const MAX_MAIL_THREADS = 20;
export const MAX_MAIL_BODIES = 50;
export const MAX_MAIL_CHARS = 600_000;
/** Threads the bootstrap keeps of mail, newest first. */
const MAX_MAIL_WINDOW = 300;

/** A kept page as a snapshot from before the page store held it (keptpages.ts). */
interface LegacyTimeline {
  key: string;
  messages: P.MessageView[];
  conversationIds?: string[];
  sync?: P.SyncPosition;
}

/** Everything but the bootstrap. */
interface SnapshotRest {
  inbox: P.MessageView[];
  /** Only in a snapshot of an older build: kept pages are records of their own now (keptpages.ts). */
  timelines?: LegacyTimeline[];
  /** Authors and reactors of the messages above, which the bootstrap may not have. */
  identities: P.IdentityView[];
  /** Messages the ones above reply to, when they are not loaded themselves. */
  quoted: P.MessageView[];
  /** Journal positions alongside the inbox quotes, which can come from different saved pages. */
  quoteSeq?: (number | null)[];
  /** The last mail threads and bodies the reader opened. */
  mail?: { details: P.MailThreadDetail[]; bodies: P.MailBodyView[] };
  /** The week's mail decisions (How it sorts' mail), newest first (slice 9). */
  mailTriage?: P.MailTriageItem[];
}

interface Snapshot {
  schema: string;
  savedAt: number;
  /** JSON text. Parsing text is faster than structured clone for this many small objects. */
  bootstrap: string;
  rest: string;
  /** When the rest was written, where it is newer than the bootstrap (readSnapshot). */
  restAt?: number;
}

// ------------------------------------------------------------------ building (pure, tested)

export function buildRest(input: {
  inbox: P.MessageView[];
  identities: Map<string, P.IdentityView>;
  quoted: Map<string, P.MessageView> & { sequence?(id: string): number | undefined };
  mail?: { details: P.MailThreadDetail[]; bodies: P.MailBodyView[] };
  mailTriage?: P.MailTriageItem[];
}): string {
  const out: SnapshotRest = { inbox: input.inbox.slice(0, MAX_INBOX), identities: [], quoted: [] };
  const msgs = out.inbox;
  const have = new Set(msgs.map((m) => m.id));
  const people = new Set<string>();
  for (const m of msgs) {
    if (m.authorId) people.add(m.authorId);
    for (const r of m.reactions) for (const i of r.identityIds) people.add(i);
    const q = m.replyToId && !have.has(m.replyToId) ? input.quoted.get(m.replyToId) : undefined;
    if (q) {
      have.add(q.id);
      out.quoted.push(q);
      if (q.authorId) people.add(q.authorId);
    }
  }
  for (const id of people) {
    const i = input.identities.get(id);
    if (i) out.identities.push(i);
  }
  if (out.quoted.length) out.quoteSeq = out.quoted.map((m) => input.quoted.sequence?.(m.id) ?? null);
  if (input.mail) out.mail = mailRest(input.mail);
  if (input.mailTriage?.length) out.mailTriage = input.mailTriage.slice(0, MAX_INBOX);
  return JSON.stringify(out);
}

/** Cached JSON character length for immutable mail details/bodies so mailRest avoids double-serializing them. */
const mailJsonLen = new WeakMap<object, number>();
function jsonLen(v: object): number {
  let n = mailJsonLen.get(v);
  if (n === undefined) {
    n = JSON.stringify(v).length;
    mailJsonLen.set(v, n);
  }
  return n;
}

/** The newest of what the reader opened, within the caps: the most recent last in, first kept. */
export function mailRest(m: { details: P.MailThreadDetail[]; bodies: P.MailBodyView[] }): { details: P.MailThreadDetail[]; bodies: P.MailBodyView[] } {
  const out = { details: [] as P.MailThreadDetail[], bodies: [] as P.MailBodyView[] };
  let size = 0;
  for (const d of m.details.slice(-MAX_MAIL_THREADS).reverse()) {
    const n = jsonLen(d);
    if (size + n > MAX_MAIL_CHARS / 3) break;
    size += n;
    out.details.push(d);
  }
  for (const b of m.bodies.slice(-MAX_MAIL_BODIES).reverse()) {
    const n = jsonLen(b);
    if (size + n > MAX_MAIL_CHARS) continue;
    size += n;
    out.bodies.push(b);
  }
  return out;
}

/**
 * Edges as the hub sends them with `?edges=spaces` (syncmodel.ts indexEdges reads both forms): each conversation's to
 * the places in its spaceIds as positions beside it, by its index in `conversations`. Written out as edges they were
 * the bootstrap's largest part after conversations, a conversation's id again for each place it is in.
 */
export function compactEdges(conversations: P.ConversationView[], parents: Map<string, P.SpaceEdgeView[]>, children: Map<string, P.SpaceEdgeView[]>): Pick<P.Bootstrap, 'edges' | 'conversationEdges'> {
  const edges: P.SpaceEdgeView[] = [];
  for (const es of children.values()) for (const e of es) if (e.childKind !== 'conversation') edges.push(e);
  const conversationEdges = conversations.map((c) => {
    const es = (parents.get(c.id) ?? []).filter((e) => e.childKind === 'conversation');
    // One to a place not in its spaceIds (a moment between two events) goes as an edge, so nothing is lost.
    for (const e of es) if (!c.spaceIds.includes(e.parentId)) edges.push(e);
    return c.spaceIds.map((sid) => es.find((e) => e.parentId === sid)?.position ?? null);
  });
  return { edges, conversationEdges };
}

/** The bootstrap again, from what the client holds now: newer than the one it started from. */
function currentBootstrap(): P.Bootstrap {
  const conversations = [...db.conversations.values()];
  return {
    selfPersonId: db.selfPersonId,
    accounts: [...db.accounts.values()],
    persons: [...db.persons.values()],
    identities: [...db.identities.values()],
    spaces: [...db.spaces.values()],
    ...compactEdges(conversations, db.parents, db.children),
    conversations,
    folders: db.folders,
    placePrefs: [...db.placePrefs.values()],
    categories: db.categories,
    placeCategories: [...db.placeCategories.values()].flat(),
    categoryProvider: db.categoryProvider,
    ...(db.accountsManager ? { accountsManager: db.accountsManager } : {}),
    rules: db.rules,
    devices: db.devices,
    reactionUsage: db.reactionUsage,
    attention: [...db.attention.values()],
    presence: [...db.presence.values()],
    requests: db.requests,
    ...(calendarLink.value ? { calendar: calendarLink.value } : {}),
    now: Date.now(),
    ...(db.sync ? { sync: db.sync } : {}),
    ...(db.mail.access.state !== 'off' || db.mail.accounts.size
      ? {
          mail: {
            access: db.mail.access,
            accounts: [...db.mail.accounts.values()],
            mailboxes: [...db.mail.mailboxes.values()],
            threads: [...db.mail.threads.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX_MAIL_WINDOW),
            // Start with the saved email routes and display choices. The journal supplies later changes.
            chats: [...db.mail.chats.values()],
            rungs: [...db.mail.rungs.values()],
          },
        }
      : {}),
  };
}

// ------------------------------------------------------------------ IndexedDB

const KEY = 'last';
/** The rest alone, written while the app stays open; newer than KEY's rest when its savedAt is. */
const REST_KEY = 'rest';
interface RestRecord {
  schema: string;
  savedAt: number;
  rest: string;
}

const idb = openAppDb;

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return idb().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        // Every request is in: commit without waiting for their answers to come back (one round trip fewer to lose
        // to a page going away).
        if (mode === 'readwrite') t.commit?.();
        t.oncomplete = () => resolve(req.result);
        t.onerror = t.onabort = () => reject(t.error);
      }),
  );
}

/** The kept message pages (keptpages.ts): read with the snapshot, opened from here. */
export const pages = new PageCache(SCHEMA);

// What the app holds, for verify-memory.ts (docs/perf.md "Memory"): read under ?perf=1 only.
sized('timelines', () => timelines.size);
sized('messagesHeld', () => [...timelines.values()].reduce((s, t) => s + t.messages.length, 0));
sized('quoted', () => quoted.size);
sized('keptPages', () => pages.count);
sized('identities', () => db.identities.size);
sized('mailBodies', () => mailBodies.size);
sized('mailDetails', () => mailDetails.size);

// Until hydration finishes, a record read before the removal can still arrive from IndexedDB.
const earlyRemovals = new Set<string>();

export function forgetRooms(ids: Set<string>) {
  if (!pagesHydrated) for (const id of ids) earlyRemovals.add(id);
  pages.forgetRooms(ids);
  // A pending bootstrap can include the old last message. Save the current one instead.
  pending = null;
  bootstrapAt = 0;
  persistSoon();
}

/** Whether all kept pages from IndexedDB have been adopted into `pages`. */
let pagesHydrated = false;
/** Discard storage and network reads begun before a reset, even if the journal epoch stayed the same. */
export let pageGeneration = 0;
let pagesHydratePromise: Promise<void> | null = null;
/** Keys already taken or read individually before the background `PAGES.getAll()` finishes. */
const earlyTakenPages = new Set<string>();

export const pagesReady = () => pagesHydrated;

// The startup script, an individual open and the full read can finish in any order.
// Once the full read wins, no earlier record may be adopted, even after a purge.
function adoptRead(records: (PageRecord | IndexRecord)[], complete = false) {
  if (pagesHydrated) return;
  pages.adopt(records.filter((r) => 'at' in r || !earlyTakenPages.has(r.key)), earlyRemovals);
  if (complete) {
    pagesHydrated = true;
    earlyTakenPages.clear();
    earlyRemovals.clear();
  }
}

// One key for an early open, or every record for background hydration. Both can race a clear.
async function adoptPages(key?: string) {
  const generation = pageGeneration;
  const kept = await idb()
    .then(
      (d) =>
        new Promise<(PageRecord | IndexRecord)[]>((resolve, reject) => {
          const t = d.transaction(PAGES, 'readonly');
          const req = t.objectStore(PAGES).getAll(key);
          t.oncomplete = () => resolve(req.result);
          t.onerror = t.onabort = () => reject(t.error);
        }),
    )
    .catch(() => []);
  if (generation === pageGeneration) adoptRead(kept, key === undefined);
}

function hydratePages(): Promise<void> {
  if (typeof indexedDB === 'undefined') pagesHydrated = true;
  if (pagesHydrated) return Promise.resolve();
  return (pagesHydratePromise ??= adoptPages());
}

/** The snapshot, if one of this schema is kept; kept pages hydrate in the background without blocking first paint. */
export async function readSnapshot(): Promise<Snapshot | null> {
  if (typeof indexedDB === 'undefined') return null;
  const generation = pageGeneration;
  type EarlySnap = { s?: Snapshot; r?: RestRecord; page?: PageRecord };
  const earlyHost = (globalThis as { __ditherEarly?: { snap?: Promise<EarlySnap | null> | null } }).__ditherEarly;
  let s: Snapshot | undefined;
  let r: RestRecord | undefined;
  let earlyPage: PageRecord | undefined;
  const earlySnap = earlyHost?.snap ?? null;
  if (earlyHost) earlyHost.snap = null;
  if (earlySnap) {
    const got = await earlySnap.catch(() => null);
    if (got) ({ s, r, page: earlyPage } = got);
  }
  if (!s && !earlySnap) {
    const hm = typeof location !== 'undefined' ? location.hash.match(/(?:^|\/)(cnv_[^/?#]+|per_[^/?#]+)/) : null;
    const pk = hm ? `${hm[1][0] === 'p' ? 'p' : 'c'}:${hm[1]}` : null;
    [s, r, earlyPage] = await idb()
      .then(
        (d) =>
          new Promise<[Snapshot | undefined, RestRecord | undefined, PageRecord | undefined]>((resolve, reject) => {
            const t = d.transaction(pk ? [STORE, PAGES] : [STORE], 'readonly');
            const a = t.objectStore(STORE).get(KEY);
            const b = t.objectStore(STORE).get(REST_KEY);
            const p = pk ? t.objectStore(PAGES).get(pk) : null;
            t.oncomplete = () => resolve([a.result, b.result, p?.result]);
            t.onerror = t.onabort = () => reject(t.error);
          }),
      )
      .catch(() => [undefined, undefined, undefined] as const);
  }
  if (generation !== pageGeneration) return null;
  if (earlyPage && !('at' in earlyPage)) adoptRead([earlyPage]);
  // Hydrate all kept pages strictly after first content paint so relaunch paints without competing IDB getAll() traffic.
  afterContent(() => void hydratePages());
  if (!s || s.schema !== SCHEMA) return null;
  // savedAt stays the bootstrap's; restAt says how recent the copy is.
  return r && r.schema === SCHEMA && r.savedAt > s.savedAt ? { ...s, rest: r.rest, restAt: r.savedAt } : s;
}

export const dropSnapshot = () => (
  keepSyncFrom(null),
  tx('readwrite', (st) => {
    st.delete(REST_KEY);
    return st.delete(KEY);
  }).catch(() => {})
);

/** Every kept page too: what a start that could not render drops (main.tsx), or Settings → Clear cached data. */
export const dropPages = () => {
  pageGeneration++;
  pagesHydrated = true;
  earlyTakenPages.clear();
  earlyRemovals.clear();
  pages.clear();
  lastIndex = '';
  return idb()
    .then(
      (d) =>
        new Promise<void>((resolve, reject) => {
          const t = d.transaction(PAGES, 'readwrite');
          t.objectStore(PAGES).clear();
          t.oncomplete = () => resolve();
          t.onerror = t.onabort = () => reject(t.error);
        }),
    )
    .catch(() => {});
};

/** Stored kept-page counts and character size (for Settings → Storage). */
export function keptPagesStats(): { count: number; bytes: number } {
  const s = pages.stats();
  return { count: s.count, bytes: s.chars };
}

// ------------------------------------------------------------------ restoring

/** Set while what is on screen came from this device, not yet from the hub. */
export let fromSnapshot = false;
/** When the copy shown was written, while it came from this device's snapshot: "saved 8:02" (ui/InboxStatus.tsx). */
export let copyAt = 0;

/** The kept end of a conversation, given once, to show while its first page loads. */
export function cachedTimeline(key: string): KeptPage | undefined {
  const page = pages.take(key);
  if (page && !pagesHydrated) earlyTakenPages.add(key);
  // Another tab may have saved a page from its own earlier copy of the journal.
  if (page?.sync && db.sync && page.sync.epoch !== db.sync.epoch) {
    pages.forget(key);
    return undefined;
  }
  // Older clients kept equal-time messages in insertion order.
  page?.messages.sort(messageOrder);
  return page;
}

/** Single-key IDB lookup when a conversation is opened before background `hydratePages()` finishes. */
export async function cachedTimelineAsync(key: string): Promise<KeptPage | undefined> {
  const already = cachedTimeline(key);
  if (already || pagesHydrated || typeof indexedDB === 'undefined') return already;
  await adoptPages(key);
  return cachedTimeline(key);
}

/** A timeline was opened: it goes first in what is kept. */
export function touchTimeline(key: string) {
  pages.touch(key);
}

/**
 * Show the last snapshot, unless the hub got here first. `apply` is state.ts's applyBootstrap, `putIdentities` adds
 * to its identity index. Returns whether anything was shown.
 */
export function restore(s: Snapshot, apply: (b: P.Bootstrap) => void, putIdentities: (i: P.IdentityView[]) => void): boolean {
  if (loaded.value) return false;
  const rest = JSON.parse(s.rest) as SnapshotRest;
  if (rest.timelines?.length) pages.adoptLegacy(legacyPages(rest));
  bootstrapAt = s.savedAt;
  copyAt = Math.max(s.savedAt, s.restAt ?? 0);
  apply(JSON.parse(s.bootstrap) as P.Bootstrap);
  putIdentities(rest.identities);
  rest.quoted.forEach((m, i) => {
    // Legacy previews written separately have no known journal position.
    const seq = rest.quoteSeq ? rest.quoteSeq[i] : s.restAt ? undefined : db.sync?.seq;
    if (seq == null) quoted.set(m.id, m);
    else quoted.apply(m.id, m, { seq });
  });
  restoreInbox(rest.inbox);
  mailTriage.value = rest.mailTriage ?? [];
  for (const d of rest.mail?.details ?? []) mailDetails.set(d.thread.id, d);
  for (const b of rest.mail?.bodies ?? []) mailBodies.set(b.messageId, b);
  fromSnapshot = true;
  changed('meta');
  mailChanged();
  timelineChanged();
  // Flush synchronously before the initial render so the first paint happens once with current signals (relaunch.renders = 1).
  flush();
  return true;
}

/** An older build's rest kept its pages inside it, with one list of people and quoted messages for all of them. */
function legacyPages(rest: SnapshotRest): KeptPage[] {
  const ids = new Map(rest.identities.map((i) => [i.id, i]));
  const qs = new Map(rest.quoted.map((m) => [m.id, m]));
  return (rest.timelines ?? []).map((t) => {
    const people = new Set(t.messages.flatMap((m) => [m.authorId, ...m.reactions.flatMap((r) => r.identityIds)]));
    const quotedHere = t.messages.map((m) => (m.replyToId ? qs.get(m.replyToId) : undefined)).filter((m): m is P.MessageView => !!m);
    for (const q of quotedHere) people.add(q.authorId);
    return { ...t, identities: [...people].map((p) => (p ? ids.get(p) : undefined)).filter((i): i is P.IdentityView => !!i), quoted: quotedHere };
  });
}

/** The hub's own bootstrap is in. */
export function freshFromHub() {
  fromSnapshot = false;
}

// ------------------------------------------------------------------ saving

/** The data version (versions.ts) the stored bootstrap reflects, and when it was written. */
let savedRev = -1;
let bootstrapAt = 0;
/** How old the stored bootstrap gets while the app stays in sight before a quiet moment writes it again. */
const BOOTSTRAP_EVERY_MS = 10 * 60_000;
let pending: { text: string; rev: number; sync: P.SyncPosition | null } | null = null;

/**
 * The stored bootstrap's journal position, where index.html reads it before the app's script has come, to have the
 * live socket bring the catch-up from it (docs/sync.md "On the socket"). Written once the bootstrap is stored, so it is
 * never ahead of it; state.ts checks it against the snapshot all the same.
 */
const SYNC_FROM_KEY = 'dither-chat:sync-from';
function keepSyncFrom(sync: P.SyncPosition | null) {
  try {
    if (sync) localStorage.setItem(SYNC_FROM_KEY, JSON.stringify({ v: sync.v, epoch: sync.epoch, seq: sync.seq }));
    else localStorage.removeItem(SYNC_FROM_KEY);
  } catch {}
}
let timer: ReturnType<typeof setTimeout> | undefined;
/** When the first save not yet written was asked for. */
let askedAt = 0;
/** The hub's first answer on a device that keeps nothing yet is waiting to be written: no later ask delays it. */
let urgent = false;
/** However often things keep changing (a run of chats fetched ahead), a save asked for is written within this. */
export const SAVE_WITHIN_MS = 5000;
/** And the hub's first answer on a device that keeps nothing yet, within this, at its first idle moment. */
const FIRST_WITHIN_MS = 1000;

/**
 * How long a save asked for now waits: `ms` after the last ask, but never past SAVE_WITHIN_MS after the first one not
 * yet written; at once for the hub's first answer on a device that keeps nothing yet (a first start, or a deploy that
 * changed the protocol), since until it is written an offline start has nothing to show.
 */
export function saveDelay(o: { now: number; askedAt: number; ms: number; first: boolean }): number {
  if (o.first) return 0;
  return Math.max(0, Math.min(o.ms, o.askedAt + SAVE_WITHIN_MS - o.now));
}

/**
 * Save once things settle. `bootstrapText` is the hub's own answer, which costs nothing to keep; without it the
 * bootstrap is serialized again from `db`, which is what happens when the app goes out of sight.
 */
export function persistSoon(bootstrapText?: string, ms = 1500) {
  if (bootstrapText) pending = { text: bootstrapText, rev: dataVersion(), sync: db.sync };
  if (bootstrapText && !bootstrapAt) urgent = true;
  const now = Date.now();
  if (timer === undefined) askedAt = now;
  clearTimeout(timer);
  timer = setTimeout(
    () => {
      timer = undefined;
      const idle = (globalThis as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => void) | undefined;
      // The first answer is written within a second (until it is written an offline start has nothing to show), but at
      // the first idle moment in it: storing the 4–5 MB text holds the main thread for about 60 ms at 4× CPU, and right
      // after the answer comes the list is still being drawn (docs/perf.md "The first snapshot").
      if (idle) idle(() => void persistNow(false), { timeout: urgent ? FIRST_WITHIN_MS : 3000 });
      else void persistNow(false);
    },
    saveDelay({ now, askedAt, ms, first: urgent }),
  );
}

let persistInFlight: Promise<void> | null = null;
let persistFull = false;
let rerunFull = false;

/**
 * Single-flight snapshot persist so back-to-back `visibilitychange` + `pagehide` events cannot trigger
 * duplicate synchronous JSON.stringify runs. If a full save is requested while a partial save is in flight,
 * one full save runs as soon as the partial save completes.
 */
export function persistNow(full = true): Promise<void> {
  if (persistInFlight) {
    if (full && !persistFull) rerunFull = true;
    return persistInFlight;
  }
  persistFull = full;
  const run = runPersist(full).finally(() => {
    persistInFlight = null;
    persistFull = false;
    if (rerunFull) {
      rerunFull = false;
      void persistNow(true);
    }
  });
  persistInFlight = run;
  return run;
}

let lastRestKey = '';
function currentRestKey(): string {
  const inb = inbox.value;
  const mt = mailTriage.value;
  return `${inb.length}:${inb[0]?.id ?? ''}:${inb[0]?.ts ?? 0}:${mt.length}:${mt[0]?.id ?? ''}:${quoted.peekVersion}:${mailDetails.size}:${mailBodies.size}:${mailDataVersion()}`;
}

/**
 * `full`: the bootstrap is written again from `db` if anything changed since it was stored, as when the app goes out of
 * sight. Otherwise (the save after a conversation opens) the stored one stays unless it is old, and only the rest is
 * written: serializing and storing a 4–5 MB bootstrap after every open took a few hundred milliseconds of a phone's
 * main thread (docs/perf.md). The stored bootstrap carries its own sync position, so an older one is caught up as
 * any snapshot is.
 */
async function runPersist(full = true) {
  clearTimeout(timer);
  timer = undefined;
  urgent = false;
  if (!loaded.value || fromSnapshot || hasArrivedOverlay()) return;
  let text: string | null = null;
  /** The position of the bootstrap stored here. */
  let sync: P.SyncPosition | null = null;
  if (pending) {
    // What the hub sent, as it sent it. Anything since is caught by the save when the app goes out of sight.
    ({ text, rev: savedRev, sync } = pending);
    pending = null;
  } else if (savedRev !== dataVersion() && (full || Date.now() - bootstrapAt > BOOTSTRAP_EVERY_MS)) {
    savedRev = dataVersion();
    sync = db.sync;
    text = JSON.stringify(currentBootstrap());
  }
  // Both writes are on their way before anything is awaited: on pagehide the page can be gone before one finishes.
  const pagesSaved = savePages();
  const restKey = currentRestKey();
  if (text === null && restKey === lastRestKey) return void (await pagesSaved);
  const mail = { details: [...mailDetails.values()].filter((d) => !d.loading && !d.error && d.messages.length), bodies: [...mailBodies.values()] };
  const rest = buildRest({ inbox: inbox.value, identities: db.identities, quoted, mail, mailTriage: mailTriage.value });
  lastRestKey = restKey;
  if (text === null || text.length > MAX_BOOTSTRAP_CHARS) {
    // The stored bootstrap stays, with the rest beside it. It catches up from its own position.
    if (text !== null) console.warn(`snapshot: the bootstrap is ${text.length} characters, over ${MAX_BOOTSTRAP_CHARS}; the stored one stays`);
    return void (await Promise.all([pagesSaved, patchRest(rest)]));
  }
  const s: Snapshot = { schema: SCHEMA, savedAt: Date.now(), bootstrap: text, rest };
  bootstrapAt = s.savedAt;
  await Promise.all([
    pagesSaved,
    tx('readwrite', (st) => {
      st.delete(REST_KEY);
      return st.put(s, KEY);
    }).then(
      () => keepSyncFrom(sync),
      (e) => console.warn('snapshot not saved', e),
    ),
  ]);
}

let pageBudgetBytes: number | null = null;

/** Called lazily by storage/prefetch once loaded or when the per-device cache limit changes. */
export function applyPagesBudget(bytes: number): void {
  pageBudgetBytes = bytes;
  void savePages();
}

let lastIndex = '';
/** The kept pages that changed, and those that go (keptpages.ts). */
async function savePages() {
  // Ensure existing stored pages are adopted before saving so an early persist cannot evict unadopted records.
  if (!pagesHydrated) await hydratePages();
  const maxChars = pageBudgetBytes ?? undefined;
  const maxPages = pageBudgetBytes !== null ? Math.max(MAX_PAGES, Math.min(300, Math.floor(pageBudgetBytes / 50_000))) : undefined;
  const w: PageWrites = pages.save({
    // What a timeline is current to: its own position until caught up, then the client's.
    live: (k) => {
      const t = timelines.get(k);
      return t ? { ...t, sync: t.from ?? (t.fetchedAt && !t.loading ? (db.sync ?? undefined) : undefined) } : undefined;
    },
    exists: (k) => (k.startsWith('c:') || k.startsWith('k:') ? db.conversations.has(k.slice(2)) : k.startsWith('p:') && db.persons.has(k.slice(2))),
    identities: db.identities,
    quoted,
    maxChars,
    maxPages,
  });
  const index = JSON.stringify(w.index);
  if (!w.put.length && !w.del.length && index === lastIndex) return;
  lastIndex = index;
  await idb()
    .then(
      (d) =>
        new Promise<void>((resolve, reject) => {
          const t = d.transaction(PAGES, 'readwrite');
          const st = t.objectStore(PAGES);
          for (const k of w.del) st.delete(k);
          for (const r of w.put) st.put(r, r.key);
          st.put(w.index, INDEX_KEY);
          t.commit?.();
          t.oncomplete = () => resolve();
          t.onerror = t.onabort = () => reject(t.error);
        }),
    )
    .catch((e) => {
      lastIndex = '';
      if (e && typeof e === 'object' && 'name' in e && (e as { name: string }).name === 'QuotaExceededError') {
        void import('./storage.ts').then((m) => {
          const next = m.noteQuotaPressure();
          pageBudgetBytes = next.pagesBytes;
        });
      }
      console.warn('kept pages not saved', e);
    });
}

/** Only the inbox changed: the stored bootstrap stays, unread and unwritten. */
async function patchRest(rest: string) {
  if (!bootstrapAt) return;
  const r: RestRecord = { schema: SCHEMA, savedAt: Date.now(), rest };
  await tx('readwrite', (st) => st.put(r, REST_KEY)).catch(() => {});
}

/** Reset module-level snapshot state (pending text, timers, in-flight save, open IDB handle) between tests. */
export async function resetSnapshotForTest(): Promise<void> {
  clearTimeout(timer);
  timer = undefined;
  rerunFull = false;
  pending = null;
  askedAt = 0;
  urgent = false;
  if (persistInFlight) {
    try {
      await persistInFlight;
    } catch {}
  }
  clearTimeout(timer);
  timer = undefined;
  pending = null;
  savedRev = -1;
  bootstrapAt = 0;
  askedAt = 0;
  urgent = false;
  fromSnapshot = false;
  copyAt = 0;
  persistFull = false;
  rerunFull = false;
  lastIndex = '';
  lastRestKey = '';
  pageGeneration++;
  pagesHydrated = false;
  pagesHydratePromise = null;
  earlyTakenPages.clear();
  earlyRemovals.clear();
  await resetAppDbForTest();
}

if (typeof document !== 'undefined') {
  // Leaving the app is the moment that matters: the next start shows what was on screen now.
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void persistNow());
  addEventListener('pagehide', () => void persistNow());
}
