/**
 * Automatic order for the rail and the lists, as plain data (docs/organize.md). Pinned places stay first
 * in your order; the rest follow the mode; a folder sorts as one by its best member. The order on screen
 * is a snapshot taken at quiet moments, so nothing moves under your pointer.
 */
import type { SortMode } from '@dither-chat/protocol';

export interface Sortable {
  key: string;
  name: string;
  pinned: boolean;
  /** Where you put it by hand; null follows activity. */
  position: number | null;
  /** Latest message. */
  last: number;
  /** smartScore() of the place; for a folder, see `members`. */
  score: number;
  /** A folder: its contents, which also decide where it goes. */
  members?: Sortable[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** A folder counts as its best member: the one you use most, the latest message, the first name. */
function asUnit(x: Sortable): Sortable {
  const m = x.members;
  if (!m?.length) return x;
  return { ...x, score: Math.max(x.score, ...m.map((y) => y.score)), last: Math.max(x.last, ...m.map((y) => y.last)) };
}

/** Today's order: what you placed, then folders, then by activity. */
const byHand = (a: Sortable, b: Sortable) => {
  if ((a.position === null) !== (b.position === null)) return a.position !== null ? -1 : 1;
  if (a.position !== null && b.position !== null && a.position !== b.position) return a.position - b.position;
  if (!!a.members !== !!b.members) return a.members ? -1 : 1;
  return b.last - a.last;
};

function comparator(mode: SortMode): (a: Sortable, b: Sortable) => number {
  const name = (a: Sortable, b: Sortable) => collator.compare(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  switch (mode) {
    case 'manual':
      return (a, b) => byHand(a, b) || name(a, b);
    case 'recent':
      return (a, b) => b.last - a.last || name(a, b);
    case 'az':
      return name;
    case 'smart':
      // Never used anything here: newest message first, so a fresh install still looks sensible.
      return (a, b) => b.score - a.score || b.last - a.last || name(a, b);
  }
}

/** Keys in display order: pinned first in your order, then the rest by `mode`. Folders sort as a unit. */
export function sortKeys(items: Sortable[], mode: SortMode): string[] {
  const units = items.map(asUnit);
  const pinned = units.filter((x) => x.pinned).sort(comparator('manual'));
  const rest = units.filter((x) => !x.pinned).sort(comparator(mode));
  return [...pinned, ...rest].map((x) => x.key);
}

/**
 * The order to show: the snapshot's order for what it knows, then anything new in the fresh order.
 * Pinned places are left to the caller, which always puts them first.
 */
export function stabilize(snapshot: readonly string[] | undefined, fresh: readonly string[]): string[] {
  if (!snapshot) return [...fresh];
  const present = new Set(fresh);
  const known = new Set(snapshot);
  return [...snapshot.filter((k) => present.has(k)), ...fresh.filter((k) => !known.has(k))];
}

/** 'activity': the inbox's ranking changed (docs/inbox.md); it waits for a quiet moment like a start, but not for the timer. */
export type ResortReason = 'start' | 'foreground' | 'timer' | 'mode' | 'asked' | 'activity';
/** At most this often on a timer, and only while nobody is using the list. */
export const RESORT_EVERY = 5 * 60_000;

/**
 * Whether to take a new snapshot now. What you ask for (a new mode, "sort now") happens at once; the rest
 * waits until no drag, menu or pointer is on the list, and a timer never fires more than every few minutes.
 */
export function shouldResort(o: { reason: ResortReason; now: number; last: number | null; interacting: boolean }): boolean {
  if (o.reason === 'mode' || o.reason === 'asked') return true;
  if (o.interacting) return false;
  if (o.last === null || o.reason === 'start' || o.reason === 'foreground' || o.reason === 'activity') return true;
  return o.now - o.last >= RESORT_EVERY;
}

/** A snapshot changed only if some list shows a different order; an unchanged one need not animate. */
export function sameSnapshot(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const ks = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of ks) if ((a[k] ?? []).join('\n') !== (b[k] ?? []).join('\n')) return false;
  return true;
}

// ------------------------------------------------------------------ the inbox (docs/inbox.md)

/** One inbox row as the ranking sees it: the hub's score. */
export interface Ranked {
  key: string;
  score: number;
  /** The latest message, anyone's: breaks ties. */
  last?: number;
  /** Muted here or on its network: below everything else. */
  muted?: boolean;
}

/**
 * One order: by the hub's score, which already counts what needs you, a conversation going on and where you were
 * just now. Muted places sink to the end. Ties go by the latest message, then by key, so the order never flickers.
 */
export function rank(items: readonly Ranked[]): string[] {
  return [...items]
    .sort((a, b) => Number(!!a.muted) - Number(!!b.muted) || b.score - a.score || (b.last ?? 0) - (a.last ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((x) => x.key);
}

/** The inbox's order as last taken. */
export interface InboxSnapshot {
  keys: string[];
}

/** The open conversation and the snapshot it was shown in: it keeps that place until you leave it. */
export interface Hold {
  key: string;
  prev: InboxSnapshot | null;
}

/**
 * The order to show now. `hold` keeps the conversation you have open where it was: reading it or answering it
 * changes its score, and it should not jump away while you are in it. It settles at the first snapshot after you
 * leave.
 */
export function inboxSnapshot(items: readonly Ranked[], hold?: Hold): InboxSnapshot {
  let keys = rank(items);
  const was = hold?.prev ? hold.prev.keys.indexOf(hold.key) : -1;
  if (hold && was >= 0 && items.some((x) => x.key === hold.key)) {
    keys = keys.filter((k) => k !== hold.key);
    keys.splice(Math.min(was, keys.length), 0, hold.key);
  }
  return { keys };
}

/** Two snapshots show the same order. */
export function sameInbox(a: InboxSnapshot | null, b: InboxSnapshot): boolean {
  if (!a || a.keys.length !== b.keys.length) return false;
  for (let i = 0; i < a.keys.length; i++) if (a.keys[i] !== b.keys[i]) return false;
  return true;
}

/** Whether a fresh ranking would show a different order from the snapshot. */
export function inboxChanged(snap: InboxSnapshot | null, fresh: readonly Ranked[], hold?: Hold): boolean {
  return !sameInbox(snap, inboxSnapshot(fresh, hold));
}

/**
 * The inbox on screen: the snapshot's order for what it knows and anything new after it (as `stabilize`). `keep`
 * is the filter; it hides rows without moving any. Only sorts items absent from `snap`, avoiding O(R log R) sort
 * when every item is already positioned by the snapshot.
 */
export function inboxView(snap: InboxSnapshot | null, fresh: readonly Ranked[], keep: (key: string) => boolean = () => true): string[] {
  if (!snap) return rank(fresh).filter(keep);
  const present = new Set<string>();
  for (let i = 0; i < fresh.length; i++) present.add(fresh[i]!.key);
  const known = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < snap.keys.length; i++) {
    const k = snap.keys[i]!;
    known.add(k);
    if (present.has(k) && keep(k)) out.push(k);
  }
  let added: Ranked[] | null = null;
  for (let i = 0; i < fresh.length; i++) {
    const item = fresh[i]!;
    if (!known.has(item.key)) (added ??= []).push(item);
  }
  if (added) {
    const extra = rank(added);
    for (let i = 0; i < extra.length; i++) if (keep(extra[i]!)) out.push(extra[i]!);
  }
  return out;
}

/** The inbox's filter (docs/inbox.md): everything, chats with one other person, the other chats, or mail. */
export type InboxFilter = 'all' | 'direct' | 'groups' | 'mail';
export const INBOX_FILTERS: { id: InboxFilter; label: string; short: string }[] = [
  { id: 'all', label: 'All', short: 'All' },
  { id: 'direct', label: 'Direct messages', short: 'DMs' },
  { id: 'groups', label: 'Groups', short: 'Groups' },
  { id: 'mail', label: 'Mail', short: 'Mail' },
];

/** A stored filter, from before the menu too: People was the DMs, and Unread is All (unread rows are bold wherever they are). */
export function inboxFilterOf(stored: unknown): InboxFilter {
  if (stored === 'people') return 'direct';
  return INBOX_FILTERS.some((f) => f.id === stored) ? (stored as InboxFilter) : 'all';
}

/** What the filter asks of an inbox row. */
interface Filtered {
  /** It has mail in it: a mail thread's row, or a person's with an email route (docs/mail.md "Mail as chats"). */
  mail: boolean;
  /** A DM: one other person. */
  direct: boolean;
  /** A notice row from Notices (docs/notices.md): shown in All only. */
  notice?: boolean;
}

/**
 * Whether the filter shows a row: Direct messages the chats with one person, Groups the other chats, Mail the ones with
 * mail in them. Mail is chats (docs/mail.md "Mail as chats"): a person's chat with mail is a DM and has mail, a thread
 * with others is a group and has mail. Notices appear in All.
 */
export function filterKeeps(filter: InboxFilter, r: Filtered): boolean {
  if (r.notice) return filter === 'all';
  if (filter === 'mail') return r.mail;
  if (filter === 'direct') return r.direct;
  if (filter === 'groups') return !r.direct;
  return true;
}

/**
 * How much the inbox's score lifts a match in the switcher: twice per 50 points. So among names that match about
 * as well, the one you are likelier to want comes first, and a muted place (about -50) counts half.
 */
export function inboxLift(score: number | null | undefined): number {
  return 2 ** (Math.max(-100, Math.min(150, score ?? 0)) / 50);
}

/** One switcher candidate: how well its name matches (fuzzyScore), its inbox score if it has one, its latest message. */
export interface Candidate {
  key: string;
  match: number;
  score: number | null;
  last: number;
}

/** The switcher's order: match quality times the inbox's lift, then the latest message, then key. */
export function switcherOrder(found: readonly Candidate[]): string[] {
  const w = (c: Candidate) => Math.max(1, c.match) * inboxLift(c.score);
  return [...found].sort((a, b) => w(b) - w(a) || b.last - a.last || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((c) => c.key);
}
