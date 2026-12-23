/**
 * Message pages kept on this device (docs/sync.md, "Kept pages"): the newest messages of the conversations opened most
 * recently, and of those fetched ahead, so that opening one shows its messages at once, before the hub answers, even
 * right after a start. Each opened page is then caught up from the journal position it was kept at (state.ts
 * fillTimeline: what is newer, and what changed inside it), or replaced by the hub's page when that cannot be said.
 *
 * One record per timeline in IndexedDB (snapshot.ts holds the database), written when its messages or quotes change, and an
 * index of when each was last opened or fetched. Records are read at start as text and parsed only when opened. The
 * least recently used go first past MAX_PAGES or MAX_PAGES_CHARS. Nothing here is ever sent anywhere.
 */
import type * as P from '@dither-chat/protocol';

/** Pages kept, most recently used first. 60 served 80% of a week's opens in a replay, 40 77.5%, 12 60.5% (docs/perf.md). */
export const MAX_PAGES = 60;
/** The newest messages kept of each. */
export const MAX_PAGE_MESSAGES = 40;
/** All of them together, in characters of JSON. */
export const MAX_PAGES_CHARS = 3_000_000;
/** The index's key in the store; no timeline key starts with '#'. */
export const INDEX_KEY = '#index';

const UTF8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const utf8Bytes = (s: string) => (UTF8 ? UTF8.encode(s).byteLength : s.length);
const recordBytes = (text: string, rooms?: string[]) => utf8Bytes(text) + (rooms ? utf8Bytes(JSON.stringify(rooms)) : 0);

/** One kept page, as stored (its text) and as shown (parsed). */
export interface KeptPage {
  key: string;
  messages: P.MessageView[];
  elsewhere?: P.ElsewhereView[];
  conversationIds?: string[];
  /** The journal position these messages are current to: opening it asks only for what changed since (docs/sync.md). */
  sync?: P.SyncPosition;
  /** Authors and reactors of the messages, and the messages replies quote, which the bootstrap may not have. */
  identities: P.IdentityView[];
  quoted: P.MessageView[];
}
export interface PageRecord {
  /** An index of the rooms in the text. Older records build it on their first purge. */
  rooms?: string[];
  schema: string;
  key: string;
  text: string;
}
export interface IndexRecord {
  schema: string;
  /** Key and when it was last opened or fetched ahead. */
  at: [string, number][];
}

/** What the store does with a save (snapshot.ts runs it in one transaction). */
export interface PageWrites {
  put: PageRecord[];
  del: string[];
  index: IndexRecord;
}

/** A timeline as the client holds it (state.ts Timeline), with the position its messages are current to. */
export interface LiveTimeline {
  messages: P.MessageView[];
  elsewhere?: P.ElsewhereView[];
  conversationIds?: string[];
  detached?: boolean;
  before?: string;
  loading?: boolean;
  sync?: P.SyncPosition;
}

// Quotes and activity elsewhere can reference rooms outside the page's own messages.
function roomsOf(page: KeptPage): string[] {
  const ids = new Set(page.conversationIds);
  for (const m of page.messages) ids.add(m.conversationId);
  for (const q of page.quoted ?? []) ids.add(q.conversationId);
  for (const e of page.elsewhere ?? []) ids.add(e.place);
  return [...ids];
}

function referencesRoom(r: PageRecord, gone: Set<string>): boolean {
  if (!r.key.startsWith('p:') && gone.has(r.key.slice(2))) return true;
  try {
    r.rooms ??= roomsOf(JSON.parse(r.text));
    return r.rooms.some((id) => gone.has(id));
  } catch {
    return true; // A malformed record cannot vouch for its contents.
  }
}

/** One dependency per target, except where the page already carries the message. */
export function externalQuoteIds(messages: P.MessageView[], skip?: (m: P.MessageView) => boolean) {
  const ids = new Set<string>();
  for (const m of messages) if (m.replyToId && !skip?.(m)) ids.add(m.replyToId);
  if (ids.size) for (const m of messages) if (!skip?.(m)) ids.delete(m.id);
  return ids;
}

// A message trimmed off the saved tail may be a quote. Remember just those
// slots on this array so a quiet save never rescans a long scrollback.
const sources = new WeakMap<P.MessageView[], { length: number; slots: Map<string, number> }>();

function quoteSlots(all: P.MessageView[], ids: Set<string>) {
  if (!ids.size || all.length <= MAX_PAGE_MESSAGES) return;
  const prev = sources.get(all);
  if (prev && prev.length === all.length && prev.slots.size === ids.size &&
      [...prev.slots].every(([id, i]) => ids.has(id) && (i === -1 || all[i]?.id === id))) return prev.slots;
  const slots = new Map<string, number>();
  for (let i = all.length - MAX_PAGE_MESSAGES - 1; slots.size < ids.size && i >= 0; i--) {
    const id = all[i]!.id;
    if (ids.has(id)) slots.set(id, i);
  }
  for (const id of ids) if (!slots.has(id)) slots.set(id, -1);
  sources.set(all, { length: all.length, slots });
  return slots;
}

function savedTail(t: LiveTimeline, cache: Map<string, P.MessageView>) {
  const messages = t.messages.slice(-MAX_PAGE_MESSAGES);
  const ids = externalQuoteIds(messages);
  const slots = quoteSlots(t.messages, ids);
  const quoted: P.MessageView[] = [];
  for (const id of ids) {
    const i = slots?.get(id) ?? -1;
    const m = i < 0 ? cache.get(id) : t.messages[i];
    if (m) quoted.push(m);
  }
  return { messages, quoted };
}

/** The newest messages, with the people and quoted messages they name. */
function keptPage(key: string, t: LiveTimeline, identities: Map<string, P.IdentityView>, { messages, quoted }: ReturnType<typeof savedTail>): KeptPage {
  const since = messages[0]?.ts ?? 0;
  const elsewhere = t.elsewhere?.length ? t.elsewhere.filter((e) => e.ts >= since).slice(-60) : undefined;
  const people = new Set<string>();
  for (const m of messages) {
    if (m.authorId) people.add(m.authorId);
    for (const r of m.reactions) for (const i of r.identityIds) people.add(i);
  }
  for (const q of quoted) if (q.authorId) people.add(q.authorId);
  const ids: P.IdentityView[] = [];
  for (const id of people) {
    const i = identities.get(id);
    if (i) ids.push(i);
  }
  return { key, messages, ...(elsewhere?.length ? { elsewhere } : {}), ...(t.conversationIds ? { conversationIds: t.conversationIds } : {}), ...(t.sync ? { sync: t.sync } : {}), identities: ids, quoted };
}

export function pageText(key: string, t: LiveTimeline, identities: Map<string, P.IdentityView>, quoted: Map<string, P.MessageView>): string {
  return JSON.stringify(keptPage(key, t, identities, savedTail(t, quoted)));
}

const epochOf = (s: P.SyncPosition | undefined) => (s ? `${s.v}:${s.epoch}` : '');

interface Written {
  msgs: P.MessageView[];
  quotes: P.MessageView[];
  ew: P.ElsewhereView[] | undefined;
  convs: string;
  epoch: string;
  rooms: string[];
}

export class PageCache {
  /** When each page was last opened or fetched ahead: what to keep, the most recent first. */
  private at = new Map<string, number | null>(); // null until the saved index arrives
  /** Records read at start and not yet opened: their text, parsed when opened. */
  private unread = new Map<string, PageRecord>();
  /** Bytes of each saved record. Infinity marks a discarded record awaiting deletion. */
  private stored = new Map<string, number>();
  /** What each stored record was written from, to tell a page that changed from one that did not. */
  private wrote = new Map<string, Written>();
  /** Records to write that were not made from a timeline in memory (an older snapshot's pages). */
  private loose = new Map<string, string>();

  /** Pages it knows of, kept or to keep (verify-memory.ts). */
  get count() {
    return this.at.size;
  }

  /** Stored page count and total serialized UTF-8 bytes (for Settings → Storage). */
  stats(): { count: number; chars: number } {
    let chars = 0;
    let count = 0;
    for (const sz of this.stored.values()) {
      if (!Number.isFinite(sz)) continue;
      count++;
      chars += sz;
    }
    return { count, chars };
  }

  /** Clear in-memory bookkeeping after wiping the `pages` store. */
  clear(): void {
    this.at.clear();
    this.unread.clear();
    this.stored.clear();
    this.wrote.clear();
    this.loose.clear();
  }

  constructor(
    readonly schema: string,
    private now: () => number = Date.now,
  ) {}

  /** What the store held at start. Records of another schema are left out, and go at the next save. */
  adopt(records: (PageRecord | IndexRecord)[], gone?: Set<string>) {
    let index: IndexRecord | undefined;
    for (const r of records) {
      if ('at' in r) index = r;
      // Discard only the incoming record. A fresh page may already have been opened under this key.
      else if (r.schema === this.schema && !(gone?.size && referencesRoom(r, gone))) {
        this.unread.set(r.key, r);
        this.stored.set(r.key, recordBytes(r.text, r.rooms));
        if (!this.at.has(r.key)) this.at.set(r.key, null);
      } else this.stored.set(r.key, Infinity);
    }
    if (index?.schema === this.schema) for (const [k, t] of index.at) if (this.at.get(k) === null) this.at.set(k, t);
  }

  /** Pages from a snapshot of before this store (they were part of its rest), kept as they were. */
  adoptLegacy(pages: KeptPage[]) {
    const t = this.now();
    pages.forEach((p, i) => {
      if (this.at.has(p.key)) return;
      const text = JSON.stringify(p);
      this.unread.set(p.key, { schema: this.schema, key: p.key, text });
      this.loose.set(p.key, text);
      this.at.set(p.key, t - 1 - i);
    });
  }

  /** Opened now, or fetched ahead: it goes first in what is kept. */
  touch(key: string) {
    this.at.set(key, this.now());
  }

  /** A kept page not yet opened since the start, given once: what opening it shows while the hub catches it up. */
  take(key: string): KeptPage | undefined {
    const r = this.unread.get(key);
    if (!r) return undefined;
    this.unread.delete(key);
    try {
      const page = JSON.parse(r.text) as KeptPage;
      // The messages shown are these objects: if nothing changes them, the record stays as it is.
      this.wrote.set(key, {
        msgs: page.messages.slice(-MAX_PAGE_MESSAGES), quotes: page.quoted ?? [], ew: page.elsewhere, convs: (page.conversationIds ?? []).join(),
        epoch: epochOf(page.sync), rooms: r.rooms ?? roomsOf(page),
      });
      return page;
    } catch {
      this.forget(key);
      return undefined;
    }
  }

  /** Has a page for it: one not yet opened since the start, or one kept from memory. */
  has(key: string): boolean {
    return this.unread.has(key) || Number.isFinite(this.stored.get(key));
  }

  /** Keys of the pages not yet opened since the start. */
  unopened(): string[] {
    return [...this.unread.keys()];
  }

  /** Check the bounded cache once per removal batch. A malformed record cannot vouch for its contents. */
  forgetRooms(gone: Set<string>) {
    for (const id of gone) {
      this.forget('c:' + id);
      this.forget('k:' + id);
    }
    for (const [key, page] of this.wrote) if (page.rooms.some((id) => gone.has(id))) this.forget(key);
    for (const [key, r] of this.unread) if (referencesRoom(r, gone)) this.forget(key);
  }

  /** Gone from the hub (a conversation removed, an account left): never shown again, and deleted at the next save. */
  forget(key: string) {
    this.at.delete(key);
    this.unread.delete(key);
    this.loose.delete(key);
    this.wrote.delete(key);
    // A re-open can touch this key before the next save. Never reuse its old bytes.
    if (this.stored.has(key)) this.stored.set(key, Infinity);
  }

  /**
   * What to write: the most recently used pages within the bounds, each written again only when its messages, quotes,
   * conversations it spans or its position's epoch changed. An older position for the same messages is still right
   * (catching up from it asks for a little more), so a page that did not change keeps its record. `live` is the
   * timeline in memory for a key, if any; `exists` says whether its conversation or person is still there.
   */
  save(o: { live: (key: string) => LiveTimeline | undefined; exists: (key: string) => boolean; identities: Map<string, P.IdentityView>; quoted: Map<string, P.MessageView>; maxChars?: number; maxPages?: number }): PageWrites {
    const maxChars = o.maxChars ?? MAX_PAGES_CHARS;
    const maxPages = o.maxPages ?? MAX_PAGES;
    for (const k of [...this.at.keys()]) if (!o.exists(k)) this.forget(k);
    const order = [...this.at.entries()].sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0) || (a[0] < b[0] ? -1 : 1)).map(([k]) => k);
    const put: PageRecord[] = [];
    let chars = 0;
    let n = 0;
    const keep = new Set<string>();
    for (const key of order) {
      const t = o.live(key);
      // A glance only when it was fetched ahead (touched): Catch up's cards never are.
      // A live arrival outside the loaded span must not become a saved page boundary.
      const usable = t && !t.detached && !t.before && !t.loading && t.messages.length > 0;
      let text: string | null = null;
      let made: Written | null = null;
      if (usable) {
        const w = this.wrote.get(key);
        const tail = savedTail(t, o.quoted);
        const { messages: msgs, quoted: quotes } = tail;
        const convs = (t.conversationIds ?? []).join();
        const epoch = epochOf(t.sync);
        const same = !!w && Number.isFinite(this.stored.get(key)) && w.convs === convs && w.ew === t.elsewhere && (w.epoch === epoch || !epoch)
          && w.msgs.length === msgs.length && msgs.every((m, i) => m === w.msgs[i])
          && w.quotes.length === quotes.length && quotes.every((m, i) => m === w.quotes[i]);
        if (!same) {
          const page = keptPage(key, t, o.identities, tail);
          text = JSON.stringify(page);
          made = { msgs, quotes, ew: t.elsewhere, convs, epoch, rooms: roomsOf(page) };
        }
      } else if (this.loose.has(key)) text = this.loose.get(key)!;
      // Nothing to keep for it: not in memory and never stored (one opened and left before it loaded).
      const size = text !== null ? recordBytes(text, made?.rooms) : this.stored.get(key);
      if (size === undefined || !Number.isFinite(size)) continue;
      if (n + 1 > maxPages || chars + size > maxChars) continue;
      n++;
      chars += size;
      keep.add(key);
      if (text !== null) {
        put.push({ schema: this.schema, key, text, rooms: made?.rooms });
        this.stored.set(key, size);
        this.loose.delete(key);
        if (made) this.wrote.set(key, made);
      }
    }
    const del: string[] = [];
    for (const k of [...this.stored.keys()]) {
      if (keep.has(k)) continue;
      del.push(k);
      this.stored.delete(k);
      this.wrote.delete(k);
      this.loose.delete(k);
    }
    // What fell out of the bounds stays out: it is not in memory any more than in the store.
    for (const k of [...this.at.keys()]) if (!keep.has(k) && !o.live(k)) this.at.delete(k);
    return { put, del, index: { schema: this.schema, at: order.filter((k) => keep.has(k)).map((k) => [k, this.at.get(k) ?? 0] as [string, number]) } };
  }
}
