/**
 * The client's copy of the hub's state (`db` in state.ts), and how a bootstrap or a live event changes it. No DOM
 * or network, so the hub's tests can check that a client applying deltas ends up where a fresh
 * bootstrap would put it (packages/hub/test/sync.test.ts, docs/sync.md).
 *
 * Timelines, the inbox, notifications and pending sends are state.ts's: they react to events but are not this.
 */
import { originalSources } from '@dither-chat/protocol';
import { batch } from '@preact/signals';
import { ObservableTable } from './client/observable-table.ts';
import type * as P from '@dither-chat/protocol';
import { inboxGroup, INBOX_LIMITS } from '@dither-chat/protocol';
import { byImportance, expiresAt, newest } from './board.ts';
import { applyMailBootstrap, applyMailEvent, emptyMail } from './mail/model.ts';
import { applyPresence } from './presence.ts';

/**
 * People by id, remembering who was asked for while not held. Only those can be drawn somewhere as nobody (a bare
 * id, "Unknown", initials), so only their arriving has something already on screen to draw again: store.ts
 * `absorbIdentities` / syncmodel.ts `putIdentity`, docs/perf.md "People nobody asked about".
 */
class Identities extends ObservableTable<string, P.IdentityView> {
  /** Asked for by id and not held, since they last arrived. */
  readonly missed = new Set<string>();
  override get(id: string): P.IdentityView | undefined {
    return this.noteMiss(id, super.get(id));
  }
  /** A versioned model read still counts as asking, even though it needs no subscription. */
  lookup(id: string) {
    return this.noteMiss(id, this.peek(id));
  }
  private noteMiss(id: string, i: P.IdentityView | undefined) {
    if (!i && id) this.missed.add(id);
    return i;
  }
}

export function emptyDb() {
  return {
    selfPersonId: null as string | null,
    accounts: new ObservableTable<string, P.AccountView>(),
    persons: new ObservableTable<string, P.PersonView>(),
    identities: new Identities(),
    spaces: new ObservableTable<string, P.SpaceView>(),
    conversations: new ObservableTable<string, P.ConversationView>(),
    folders: [] as P.FolderView[],
    placePrefs: new Map<string, P.PlacePrefView>(),
    categories: [] as P.CategoryView[],
    /** `${kind}:${id}` -> what each category says about that place */
    placeCategories: new Map<string, P.PlaceCategoryView[]>(),
    categoryProvider: 'keyword',
    /** Set when the hub's accounts run in dither-accounts: its page, if the hub knows where. */
    accountsManager: null as P.AccountsManagerView | null,
    rules: [] as P.RuleView[],
    /** Devices and their own notification rules (docs/devices.md). */
    devices: [] as P.DeviceView[],
    /** parentId -> child edges */
    children: new Map<string, P.SpaceEdgeView[]>(),
    /** child space or conversation id -> parent edges */
    parents: new Map<string, P.SpaceEdgeView[]>(),
    /** conversation id -> its threads */
    threads: new Map<string, string[]>(),
    identityByNative: new Map<string, string>(),
    reactionUsage: [] as P.ReactionUsage[],
    /** The hub's inbox ranking, by conversation (docs/inbox.md). */
    attention: new Map<string, P.AttentionView>(),
    /** Status dots: the latest presence by identity (presence.ts). None: unknown. */
    presence: new Map<string, P.PresenceNowView>(),
    /** Where in the hub's change journal this copy stands (docs/sync.md). Null: nowhere a delta can start from. */
    sync: null as P.SyncPosition | null,
    /** Mail (mail/model.ts, docs/mail.md). */
    mail: emptyMail(),
    /** Requests waiting on you (docs/add.md). */
    requests: [] as P.RequestView[],
  };
}
export type Db = ReturnType<typeof emptyDb>;

/** A bootstrap's edges: all in `edges`, or (asked for with `?edges=spaces`) those of conversations from their spaceIds. */
function indexEdges(db: Db, b: Pick<P.Bootstrap, 'edges' | 'conversations' | 'conversationEdges'>) {
  db.children.clear();
  db.parents.clear();
  let hasConvEdge = false;
  for (let i = 0; i < b.edges.length; i++) {
    const e = b.edges[i]!;
    if (e.childKind === 'conversation') hasConvEdge = true;
    addEdge(db, e);
  }
  const at = b.conversationEdges;
  if (!at) return;
  if (!hasConvEdge) {
    // Fast O(E) path: db.children/parents have no conversation edges yet, so push directly without O(deg^2) scans.
    const convs = b.conversations;
    for (let i = 0; i < convs.length; i++) {
      const c = convs[i]!;
      const sids = c.spaceIds;
      const len = sids.length;
      if (!len) continue;
      const positions = at[i];
      const pList: P.SpaceEdgeView[] = new Array(len);
      for (let k = 0; k < len; k++) {
        const sid = sids[k]!;
        const e: P.SpaceEdgeView = { parentId: sid, childKind: 'conversation', childId: c.id, position: positions?.[k] ?? null };
        pList[k] = e;
        const ch = db.children.get(sid);
        if (ch) ch.push(e);
        else db.children.set(sid, [e]);
      }
      db.parents.set(c.id, pList);
    }
    return;
  }
  for (let i = 0; i < b.conversations.length; i++) {
    const c = b.conversations[i]!;
    for (let k = 0; k < c.spaceIds.length; k++) addEdge(db, { parentId: c.spaceIds[k]!, childKind: 'conversation', childId: c.id, position: at[i]?.[k] ?? null });
  }
}

/**
 * An edge into both indexes; one already there (the same child of the same parent) is replaced in its place. Loops,
 * not `some` and `findIndex` with closures: a bootstrap adds 5,500 of them (docs/perf.md "Applying the bootstrap").
 */
function addEdge(db: Db, e: P.SpaceEdgeView) {
  const c = db.children.get(e.parentId);
  if (!c) db.children.set(e.parentId, [e]);
  else {
    let i = 0;
    while (i < c.length && (c[i].childId !== e.childId || c[i].childKind !== e.childKind)) i++;
    c[i] = e;
  }
  const p = db.parents.get(e.childId);
  if (!p) db.parents.set(e.childId, [e]);
  else {
    let i = 0;
    while (i < p.length && p[i].parentId !== e.parentId) i++;
    p[i] = e;
  }
}

function removeEdge(db: Db, parentId: string, childId: string) {
  const c = (db.children.get(parentId) ?? []).filter((e) => e.childId !== childId);
  if (c.length) db.children.set(parentId, c);
  else db.children.delete(parentId);
  const p = (db.parents.get(childId) ?? []).filter((e) => e.parentId !== parentId);
  if (p.length) db.parents.set(childId, p);
  else db.parents.delete(childId);
}

/** A space or conversation that is gone takes its edges, both ways, with it. */
function dropEdgesOf(db: Db, id: string) {
  for (const e of [...(db.children.get(id) ?? [])]) removeEdge(db, id, e.childId);
  for (const e of [...(db.parents.get(id) ?? [])]) removeEdge(db, e.parentId, id);
}

export function indexThreads(db: Db) {
  db.threads.clear();
  // A list grown in place, not copied for each thread: a busy Zulip channel has a thousand topics.
  for (const c of db.conversations.peekValues()) {
    if (!c.parentId) continue;
    const l = db.threads.get(c.parentId);
    if (l) l.push(c.id);
    else db.threads.set(c.parentId, [c.id]);
  }
}

let identityEdits = 0;
/** How many times an identity was added or changed: events repeat identities, and an unchanged one is no change. */
export const identityVersion = () => identityEdits;

/** Structural equality for plain JSON-like values without JSON.stringify allocations. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  const kb = Object.keys(ob);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]!;
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !sameJson(oa[k], ob[k])) return false;
  }
  return true;
}

/** Keeps the object it has when nothing in it changed. Returns whether something did. */
export function putIdentity(db: Db, i: P.IdentityView): boolean {
  db.identityByNative.set(`${i.network}:${i.nativeId}`, i.id);
  const old = db.identities.peek(i.id);
  if (old && sameJson(old, i)) return false;
  db.identities.set(i.id, i);
  identityEdits++;
  return true;
}

/**
 * Events that change nothing in `db` the lists show: typing, toasts, read progress, status dots, usage/arrange totals,
 * calls/voice, scheduled sends, retention, and the apps running in a channel (surfaces.ts) have signals of their own.
 * An event not here is a change to the lists (state.ts `applyEvents`): one that belongs here and is left out draws
 * every row of the sidebar again each time it comes.
 */
export const NOT_DB: ReadonlySet<P.ClientEvent['t']> = new Set<P.ClientEvent['t']>([
  'about',
  'typing',
  'notify',
  'cleared',
  'sync',
  'sync.pending',
  'readProgress',
  'resync',
  'sent',
  'sends',
  'plans',
  'calendar',
  'presence',
  'activities',
  'uploadTransform',
  'matches',
  'triagePolicy',
  'usage',
  'arrange',
  'calls',
  'voice',
  'scheduled',
  'retention',
  'interaction',
  'appModal',
  'stopping',
  'webBuild',
]);

/**
 * Whether someone arriving may be drawn somewhere already: the client holds them, they are one of a person's accounts,
 * or something asked for them and found nobody. Asked before `putIdentity` stores them; an arrival answers the asking.
 */
export function identityShown(db: Db, i: P.IdentityView): boolean {
  const asked = db.identities.missed.delete(i.id);
  return asked || !!i.personId || db.identities.peekHas(i.id);
}

/**
 * Whether a conversation's new copy changes more than its last message and read state: its name, its place, its
 * settings. Those are what other things show of it (docs/perf.md).
 */
export function conversationMetaChanged(prev: P.ConversationView | undefined, next: P.ConversationView): boolean {
  if (!prev) return true;
  for (const k of Object.keys(next) as (keyof P.ConversationView)[]) {
    if (k === 'lastMessage' || k === 'lastMessageAt') continue;
    if (k === 'vantages') {
      if (prev.vantages.length !== next.vantages.length || prev.vantages.some((v, i) => v.accountId !== next.vantages[i].accountId)) return true;
      continue;
    }
    // The same members in another order are no new names (the hub sends them by id; an older hub did not).
    if (k === 'participantIds') {
      if (prev.participantIds.length !== next.participantIds.length || !next.participantIds.every((id) => prev.participantIds.includes(id))) return true;
      continue;
    }
    const a = prev[k];
    const b = next[k];
    if (!sameJson(a, b)) return true;
  }
  return Object.keys(prev).length !== Object.keys(next).length;
}

export const prefKey = (kind: P.PlaceKind, id: string) => `${kind}:${id}`;

/** Whether the hub's place settings differ from the client's only in which folders are open (versions.ts 'open'). */
export function onlyOpens(db: Db, prefs: P.PlacePrefView[]): boolean {
  if (prefs.length !== db.placePrefs.size) return false;
  return prefs.every((p) => {
    const cur = db.placePrefs.get(prefKey(p.kind, p.id)) as Record<string, unknown> | undefined;
    if (!cur) return false;
    const next = p as unknown as Record<string, unknown>;
    return [...new Set([...Object.keys(cur), ...Object.keys(next)])].every((k) => k === 'open' || JSON.stringify(cur[k]) === JSON.stringify(next[k]));
  });
}

function setPlacePrefs(db: Db, prefs: P.PlacePrefView[]) {
  const m = new Map<string, P.PlacePrefView>();
  for (let i = 0; i < prefs.length; i++) {
    const x = prefs[i]!;
    m.set(prefKey(x.kind, x.id), x);
  }
  db.placePrefs = m;
}

function setCategories(db: Db, cats: P.CategoryView[], place: P.PlaceCategoryView[]) {
  db.categories = cats;
  db.placeCategories = new Map();
  for (const x of place) {
    const k = `${x.kind}:${x.id}`;
    const l = db.placeCategories.get(k);
    if (l) l.push(x);
    else db.placeCategories.set(k, [x]);
  }
}

function* byId<T extends { id: string }>(rows: T[]) {
  for (const row of rows) yield [row.id, row] as const;
}

export function applyBootstrapTo(db: Db, b: P.Bootstrap) {
  batch(() => loadBootstrap(db, b));
}

function loadBootstrap(db: Db, b: P.Bootstrap) {
  db.selfPersonId = b.selfPersonId;
  db.reactionUsage = b.reactionUsage ?? [];
  db.accounts.replace(byId(b.accounts));
  db.persons.replace(byId(b.persons));
  db.identities.replace(byId(b.identities));
  db.identities.missed.clear();
  db.identityByNative.clear();
  for (let i = 0; i < b.identities.length; i++) {
    const idn = b.identities[i]!;
    db.identityByNative.set(`${idn.network}:${idn.nativeId}`, idn.id);
  }
  if (b.identities.length) identityEdits++;
  db.spaces.replace(byId(b.spaces));
  db.conversations.replace(byId(b.conversations));
  db.folders = b.folders;
  setPlacePrefs(db, b.placePrefs ?? []);
  setCategories(db, b.categories ?? [], b.placeCategories ?? []);
  db.categoryProvider = b.categoryProvider ?? 'keyword';
  db.accountsManager = b.accountsManager ?? null;
  db.rules = b.rules;
  db.devices = b.devices ?? [];
  // Absent just after the hub started, while it works the scores out: the ones held stay, and the whole list comes on
  // the socket (as a `replace`) once they are in.
  if (b.attention) {
    const att = new Map<string, P.AttentionView>();
    for (let i = 0; i < b.attention.length; i++) att.set(b.attention[i]!.id, b.attention[i]!);
    db.attention = att;
  }
  const pres = new Map<string, P.PresenceNowView>();
  const bPres = b.presence ?? [];
  for (let i = 0; i < bPres.length; i++) pres.set(bPres[i]!.identityId, bPres[i]!);
  db.presence = pres;
  db.sync = b.sync ?? null;
  db.requests = b.requests ?? [];
  applyMailBootstrap(db.mail, b.mail);
  indexEdges(db, b);
  indexThreads(db);
}

/** What one event changes in `db`. Returns true when threads need indexing again (indexThreads). */
export function applyEventTo(db: Db, ev: P.ClientEvent): boolean {
  if (applyMailEvent(db.mail, ev)) return false;
  switch (ev.t) {
    case 'account':
      db.accounts.set(ev.account.id, ev.account);
      return false;
    case 'accountsManager':
      db.accountsManager = ev.manager;
      return false;
    case 'account.removed':
      db.accounts.delete(ev.id);
      db.requests = db.requests.filter((r) => r.accountId !== ev.id);
      return false;
    case 'identity':
      putIdentity(db, ev.identity);
      return false;
    case 'person':
      db.persons.set(ev.person.id, ev.person);
      if (ev.person.isSelf) db.selfPersonId = ev.person.id;
      return false;
    case 'person.removed':
      db.persons.delete(ev.id);
      if (db.selfPersonId === ev.id) db.selfPersonId = null;
      return false;
    case 'space': {
      db.spaces.set(ev.space.id, ev.space);
      for (const e of [...(db.children.get(ev.space.id) ?? [])]) if (e.childKind === 'space') removeEdge(db, ev.space.id, e.childId);
      for (const e of [...(db.parents.get(ev.space.id) ?? [])]) removeEdge(db, e.parentId, ev.space.id);
      for (const e of ev.edges) addEdge(db, e);
      return false;
    }
    case 'space.removed':
      db.spaces.delete(ev.id);
      dropEdgesOf(db, ev.id);
      return false;
    case 'conversation': {
      const c = ev.conversation;
      const prev = db.conversations.peek(c.id);
      // The hub sends every conversation again when a rule changes, most of them as they were: those keep the object
      // the client has, so the rows memoised on it (memo.ts) are not drawn again.
      if (prev && sameJson(prev, c)) return false;
      db.conversations.set(c.id, c);
      for (const e of [...(db.parents.get(c.id) ?? [])]) if (!c.spaceIds.includes(e.parentId)) removeEdge(db, e.parentId, c.id);
      for (const sid of c.spaceIds)
        if (!(db.parents.get(c.id) ?? []).some((e) => e.parentId === sid)) addEdge(db, { parentId: sid, childKind: 'conversation', childId: c.id, position: null });
      return !prev || prev.parentId !== c.parentId;
    }
    case 'conversation.removed':
      db.conversations.delete(ev.id);
      dropEdgesOf(db, ev.id);
      return true;
    case 'message':
      for (const i of ev.identities) putIdentity(db, i);
      return false;
    case 'folders':
      db.folders = ev.folders;
      return false;
    case 'placePrefs':
      setPlacePrefs(db, ev.prefs);
      return false;
    case 'categories':
      setCategories(db, ev.categories, ev.placeCategories);
      return false;
    case 'rules':
      db.rules = ev.rules;
      return false;
    case 'devices':
      db.devices = ev.devices;
      return false;
    case 'requests':
      db.requests = ev.requests;
      return false;
    case 'attention':
      if (ev.replace) db.attention.clear();
      for (const a of ev.items) db.attention.set(a.id, a);
      for (const id of ev.removed) db.attention.delete(id);
      return false;
    case 'presence':
      applyPresence(db.presence, ev);
      return false;
    default:
      return false;
  }
}

/** A delta's fields beside its events. */
export function applySyncTo(db: Db, r: Extract<P.SyncResponse, { sync: unknown }>): boolean {
  if (r.selfPersonId !== undefined) db.selfPersonId = r.selfPersonId;
  if (r.categoryProvider !== undefined) db.categoryProvider = r.categoryProvider;
  if (r.accountsManager !== undefined) db.accountsManager = r.accountsManager;
  if (r.reactionUsage) db.reactionUsage = r.reactionUsage;
  for (const i of r.identities) putIdentity(db, i);
  let threads = false;
  for (const ev of r.events) threads = applyEventTo(db, ev) || threads;
  if (threads) indexThreads(db);
  db.sync = r.sync;
  return threads;
}

// ------------------------------------------------------------------ messages and usage

type MessageEdge = Pick<P.MessageView, 'ts' | 'id'>;

/** The SQLite (ts, id) cursor order. Hub IDs are ASCII, so compare them without locale rules. */
export function messageOrder(a: MessageEdge, b: MessageEdge) {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Put a message in a list kept in time order, replacing an older copy of it. */
export function upsertInto(list: P.MessageView[], m: P.MessageView) {
  const n = list.length;
  // Common case for live arrivals: strictly newer than the tail, cannot exist earlier in a time-sorted list.
  if (n === 0 || messageOrder(m, list[n - 1]!) > 0) {
    list.push(m);
    return;
  }
  // Scan backwards from the tail: edits and recent updates are almost always near the end.
  for (let i = n - 1; i >= 0; i--) {
    if (list[i]!.id === m.id) {
      list[i] = m;
      return;
    }
  }
  let j = n;
  while (j > 0 && messageOrder(list[j - 1]!, m) > 0) j--;
  list.splice(j, 0, m);
}

/**
 * Sort the incoming page, then merge it into a time-ordered list in one pass.
 * Uses the same tie break as the hub, replacing any existing message with the same id.
 */
export function mergeMessages(list: P.MessageView[], incoming: readonly P.MessageView[]) {
  if (!incoming.length) return;
  if (incoming.length === 1) return upsertInto(list, incoming[0]);
  // Only index the incoming page, even in a long scrollback. Its last copy of each ID wins.
  const page = new Map<string, P.MessageView>();
  for (const m of incoming) page.set(m.id, m);
  for (let i = 0; i < list.length && page.size; i++) {
    const m = page.get(list[i].id);
    if (m) {
      list[i] = m;
      page.delete(m.id);
    }
  }
  if (!page.size) return;
  const fresh = [...page.values()].sort(messageOrder);
  if (!list.length || messageOrder(fresh[fresh.length - 1], list[0]) < 0) {
    list.unshift(...fresh);
    return;
  }
  if (messageOrder(fresh[0], list[list.length - 1]) > 0) {
    list.push(...fresh);
    return;
  }
  // General sorted merge in one pass.
  const merged: P.MessageView[] = [];
  let i = 0;
  let j = 0;
  while (i < list.length && j < fresh.length) {
    if (messageOrder(list[i], fresh[j]) < 0) merged.push(list[i++]);
    else merged.push(fresh[j++]);
  }
  while (i < list.length) merged.push(list[i++]);
  while (j < fresh.length) merged.push(fresh[j++]);
  list.length = 0;
  list.push(...merged);
}

/**
 * The channel whose stream (`k:<channel>`) holds a conversation's messages: a thread's channel, else the conversation
 * itself (a Matrix room's own messages are in its stream). Undefined where the conversation is not known.
 */
export function streamChannelOf(db: Pick<Db, 'conversations'>, convId: string): string | undefined {
  const c = db.conversations.get(convId);
  if (!c) return undefined;
  return c.shape === 'thread' && c.parentId ? c.parentId : c.id;
}

/** One dependency per target, except where the page already carries the message. */
export function externalQuoteSources(messages: P.MessageView[], skip?: (m: P.MessageView) => boolean) {
  const refs = originalSources(messages, skip);
  if (refs.size) for (const m of messages) if (!skip?.(m)) refs.delete(m.id);
  return refs;
}

export function externalQuoteIds(messages: P.MessageView[], skip?: (m: P.MessageView) => boolean) {
  return new Set(externalQuoteSources(messages, skip).keys());
}

// A message trimmed off the saved tail may be a quote. Remember just those
// slots on this array so a quiet save never rescans a long scrollback.
const quoteSources = new WeakMap<P.MessageView[], { length: number; slots: Map<string, number> }>();

export function quoteSlots(all: P.MessageView[], ids: Set<string>) {
  if (!ids.size) return;
  const prev = quoteSources.get(all);
  if (prev && prev.length === all.length && prev.slots.size === ids.size &&
      [...prev.slots].every(([id, i]) => ids.has(id) && (i === -1 || all[i]?.id === id))) return prev.slots;
  const slots = new Map<string, number>();
  for (let i = all.length - 1; slots.size < ids.size && i >= 0; i--) {
    const id = all[i]!.id;
    if (ids.has(id)) slots.set(id, i);
  }
  for (const id of ids) if (!slots.has(id)) slots.set(id, -1);
  quoteSources.set(all, { length: all.length, slots });
  return slots;
}

/** A complete answer has already incorporated socket changes through its own position. */
export function pageCovers(t: { pageSeq?: number }, seq: number) {
  return (t.pageSeq ?? -1) >= seq;
}

/**
 * A message now in `m.conversationId` goes from every other conversation's timeline (keys `c:<id>`) that holds it: it
 * moved (MessageFact.moved, a Zulip topic renamed or messages moved to another topic). A channel's stream (`k:<id>`)
 * keeps it while it moved within the channel (`channel`: the stream its conversation is in now), and lets it go when
 * it moved to another. Person timelines span conversations and keep it. Returns the keys of the timelines it left.
 */
export function leaveOtherTimelines(timelines: Iterable<{ key: string; messages: P.MessageView[]; pageSeq?: number }>, m: P.MessageView, channel?: string, seq = Infinity): string[] {
  const here = 'c:' + m.conversationId;
  const stream = channel === undefined ? undefined : 'k:' + channel;
  const left: string[] = [];
  for (const o of timelines) {
    if (pageCovers(o, seq) || o.key === here || o.key === stream || !(o.key.startsWith('c:') || (o.key.startsWith('k:') && channel !== undefined))) continue;
    const ms = o.messages;
    if (!ms.length || m.ts < ms[0]!.ts || m.ts > ms[ms.length - 1]!.ts) continue;
    let found = -1;
    for (let i = ms.length - 1; i >= 0; i--) {
      if (ms[i]!.id === m.id) {
        found = i;
        break;
      }
    }
    if (found < 0) continue;
    // A later insert can restore the length and invalidate a cached miss.
    quoteSources.delete(ms);
    ms.splice(found, 1);
    left.push(o.key);
  }
  return left;
}

export interface TimelineCopy {
  messages: P.MessageView[];
  /** A live update sorted before the start of a partial page. Keep paging from the known edge. */
  before?: string;
  hasMore: boolean;
  detached?: boolean;
  conversationIds?: string[];
}

// A push can appear before the first real page while the hub is catching up.
// Its presence says nothing about which messages in between have been loaded.
export const pushCopies = new WeakSet<P.MessageView>();
export const firstHeld = (messages: P.MessageView[]) => messages.find((m) => !pushCopies.has(m));

export const messageCursor = (m: MessageEdge) => `${m.ts}:${encodeURIComponent(m.id)}`;

function cursorEdge(cursor: string): MessageEdge {
  const [ts, id] = cursor.split(':');
  return { ts: Number(ts), id: decodeURIComponent(id!) };
}

export function receiveMessage(t: TimelineCopy, m: P.MessageView) {
  const first = firstHeld(t.messages);
  if (!t.before && t.hasMore && first && messageOrder(m, first) < 0) t.before = messageCursor(first);
  upsertInto(t.messages, m);
}

/** What a sync answer says about one timeline: new and changed messages, or a fresh page to replace it. */
export function applyTimelineDelta(t: TimelineCopy, tl: P.SyncTimeline, keepMail = false) {
  if (tl.replace) {
    const messages = [...tl.messages];
    let more = tl.hasMore ?? true;
    if (keepMail) {
      // Sync replaces only chat. Keep the mail rows and page back from the
      // newer of the two incomplete edges so neither source can skip a gap.
      // A prior chat replacement may already have removed the anchor row.
      const held = t.before ? cursorEdge(t.before) : firstHeld(t.messages);
      let edge: MessageEdge | undefined = more ? messages[0] : undefined;
      if (t.hasMore && held && (!edge || messageOrder(held, edge) > 0)) edge = held;
      mergeMessages(messages, t.messages.filter(m => m.network === 'email'));
      t.before = edge && messages[0] && messageOrder(messages[0], edge) < 0 ? messageCursor(edge) : undefined;
      more ||= t.hasMore;
    } else t.before = undefined;
    t.messages = messages;
    t.hasMore = more;
    t.detached = false;
  } else for (const m of tl.messages) receiveMessage(t, m);
  if (tl.conversationIds) t.conversationIds = tl.conversationIds;
}

type Group = keyof typeof INBOX_LIMITS;
function groupOf(m: P.MessageView): Group | null {
  return m.deleted ? null : inboxGroup(m.triage?.decision);
}

/** The client can rank additions locally. Losing or demoting a member of a full group can expose
 * a message it never received. Ask for the authoritative page only in that case. */
export function inboxWindow(list: P.MessageView[], ms: P.MessageView[], now: number, removed: string[] = []) {
  const entries = new Map(list.map((m) => [m.id, m]));
  for (const m of ms) entries.set(m.id, m);
  for (const id of removed) entries.delete(id);
  const groups: Record<Group, P.MessageView[]> = { notified: [], digest: [], drop: [] };
  for (const m of entries.values()) {
    const group = groupOf(m);
    if (group && expiresAt(m) > now) groups[group].push(m);
  }
  let refill = false;
  const items: P.MessageView[] = [];
  for (const group of Object.keys(groups) as Group[]) {
    const rank = group === 'notified' ? newest : byImportance;
    const limit = INBOX_LIMITS[group];
    const kept = groups[group].sort(rank).slice(0, limit);
    const old = list.filter((m) => groupOf(m) === group);
    // Outside candidates could only have ranked below the old cutoff.
    if (old.length >= limit && (kept.length < limit || rank(kept[limit - 1], old.sort(rank)[limit - 1]) > 0)) refill = true;
    items.push(...kept);
  }
  return { items: items.sort(newest), refill };
}

export function mergeInbox(list: P.MessageView[], ms: P.MessageView[], now = Date.now(), removed?: string[]): P.MessageView[] {
  return inboxWindow(list, ms, now, removed).items;
}

/** The hub's usage totals after a `usage` or `arrange` event; the same object when the event is about neither. */
export function applyUsageEvent(s: P.UsageState, ev: P.ClientEvent): P.UsageState {
  if (ev.t === 'usage') {
    const m = new Map(ev.replace ? [] : s.places.map((u) => [`${u.kind}:${u.id}`, u] as const));
    for (const r of ev.removed) m.delete(`${r.kind}:${r.id}`);
    for (const u of ev.places) m.set(`${u.kind}:${u.id}`, u);
    return { ...s, places: [...m.values()] };
  }
  if (ev.t === 'arrange') return { ...s, arrange: ev.arrange };
  return s;
}

/**
 * Remove space IDs from `localVisited` when a hub `usage` event drops or replaces them, so reset spaces can become
 * quiet again, while preserving IDs in `pending` (unsent offline visits still queued locally).
 */
export function pruneLocalVisitedSpaces(
  localVisited: Set<string>,
  ev: Extract<P.ClientEvent, { t: 'usage' }>,
  pending?: ReadonlySet<string>,
): boolean {
  let dropped = false;
  if (ev.replace) {
    const keep = new Set<string>(pending);
    for (const u of ev.places) if (u.kind === 'space' && u.lastVisit) keep.add(u.id);
    for (const id of [...localVisited]) {
      if (!keep.has(id)) {
        localVisited.delete(id);
        dropped = true;
      }
    }
  } else {
    for (const r of ev.removed) if (r.kind === 'space' && !pending?.has(r.id) && localVisited.delete(r.id)) dropped = true;
    for (const u of ev.places) if (u.kind === 'space' && !u.lastVisit && !pending?.has(u.id) && localVisited.delete(u.id)) dropped = true;
  }
  return dropped;
}

/** Diff rule lists to determine which narrow conversation/space targets or broad scopes changed. */
export function diffRules(prev: readonly P.RuleView[], next: readonly P.RuleView[]) {
  const toMap = (rs: readonly P.RuleView[]) => {
    const m = new Map<string, P.RuleView>();
    for (const r of rs) if (r.level !== 'smart') m.set(`${r.scope}|${r.target ?? ''}`, r);
    return m;
  };
  const a = toMap(prev);
  const b = toMap(next);
  const convs: string[] = [];
  const spaces: string[] = [];
  let broad = false;
  let any = prev.length !== next.length;
  const record = (r: P.RuleView) => {
    any = true;
    if (r.scope === 'conversation' && r.target) convs.push(r.target);
    else if (r.scope === 'space' && r.target) spaces.push(r.target);
    else if (r.scope === 'account' || r.scope === 'network' || r.scope === 'global') broad = true;
  };
  for (const [k, r] of a) {
    const o = b.get(k);
    if (!o || o.level !== r.level) record(r);
  }
  for (const [k, r] of b) {
    const o = a.get(k);
    if (!o || o.level !== r.level) record(r);
  }
  if (!any && prev.some((r, i) => next[i]?.id !== r.id || next[i]?.level !== r.level || next[i]?.scope !== r.scope || next[i]?.target !== r.target)) any = true;
  return { any, convs, spaces, broad };
}

/** Optimistically apply a rule change for `(scope, target)`, returning the new list and the removed rules for rollback. */
export function withRule(
  rules: readonly P.RuleView[],
  scope: P.NotifyScope,
  target: string | null,
  level: P.RuleLevel | null,
  id = 'opt-' + Math.random().toString(36).slice(2),
  now = Date.now(),
): { next: P.RuleView[]; prev: P.RuleView[] } {
  const norm = target ?? null;
  const matches = (r: P.RuleView) => r.scope === scope && (r.target ?? null) === norm;
  const prev = rules.filter(matches);
  const kept = rules.filter((r) => !matches(r));
  const next = level !== null ? [...kept, { id, scope, target: norm, level, createdAt: now }] : kept;
  return { next, prev };
}

/** Roll back an optimistic rule change for `(scope, target)` without disturbing rules changed for other targets. */
export function restoreRule(rules: readonly P.RuleView[], scope: P.NotifyScope, target: string | null, prev: readonly P.RuleView[]): P.RuleView[] {
  const norm = target ?? null;
  return [...rules.filter((r) => !(r.scope === scope && (r.target ?? null) === norm)), ...prev];
}
