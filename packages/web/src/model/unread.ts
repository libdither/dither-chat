import type * as P from '@dither-chat/protocol';
import { db } from '../state.ts';
import { onBootstrapReset } from '../versions.ts';
import { isQuietConv } from '../feedKeys.ts';
import { placesMemo } from './cache.ts';
import { heldByRequest, topicForum, visibleAccount, visibleConv } from './conversation.ts';
import { convsUnder, keepUnlessUnder } from './places.ts';
import { effectiveLevel } from './rules.ts';

// ------------------------------------------------------------------ unread

interface Unread {
  unread: number;
  mentions: number;
  /** Shown as a red count: mentions, or any message in a DM/group you listen to. */
  badge: number;
  /** Muted, or kept to the list (List only, or muted on its network): drawn dimmed. Only Mute takes mentions off the badge. */
  muted: boolean;
}

export function unreadOf(c: P.ConversationView): Unread {
  // A loop, not filter and map: this runs for every unread conversation in each count.
  let unread = 0,
    mentions = 0;
  for (const v of c.vantages) {
    if (!visibleAccount(v.accountId)) continue;
    if (v.unread > unread) unread = v.unread;
    if (v.mentions > mentions) mentions = v.mentions;
  }
  const lvl = effectiveLevel(c).level;
  const muted = lvl === 'none' || lvl === 'digest';
  const loud = (c.shape === 'direct' || c.shape === 'group') && !muted;
  return { unread, mentions, badge: loud ? unread : muted && lvl === 'none' ? 0 : mentions, muted };
}

/**
 * What these conversations count together. A thread's messages are its own, so a channel's and its threads' add up;
 * but a forum's own count may already hold its posts' (a Discord forum's read state): of the forum and its posts here,
 * the larger, never both (channelUnread, a space's count, a folder's).
 */
export function sumUnread(convs: P.ConversationView[]): Unread {
  const t = newTally(false);
  for (const c of convs) tallyAdd(t, c.id, partOf(c));
  return tallyTotal(t);
}

type Triple = [number, number, number];
/** What one conversation adds to a sum, and the forum it adds to (its own count, or its posts'). */
interface Part {
  u: Unread;
  forum: string | null;
}
/** A sum kept by conversation, so one conversation's change is taken out and put in again (totalUnread). */
interface Tally {
  sum: Triple;
  forums: Map<string, { own: Triple; posts: Triple }>;
  /** Each conversation's part, when kept to be taken out again. */
  parts: Map<string, Part> | null;
}
const newTally = (keep: boolean): Tally => ({ sum: [0, 0, 0], forums: new Map(), parts: keep ? new Map() : null });

function partOf(c: P.ConversationView): Part | null {
  // Nothing unread adds nothing, whatever its level: most conversations, and the level is the dear part.
  if (!c.vantages.some((v) => v.unread || v.mentions)) return null;
  const u = unreadOf(c);
  if (u.muted && !u.badge) return null;
  return { u, forum: postsOnly(c) ? c.id : c.shape === 'thread' && c.parentId && postsOnly(db.conversations.peek(c.parentId)) ? c.parentId : null };
}

function tallyAdd(t: Tally, id: string, p: Part | null, sign = 1) {
  if (!p) return;
  let into = t.sum;
  if (p.forum) {
    let f = t.forums.get(p.forum);
    if (!f) t.forums.set(p.forum, (f = { own: [0, 0, 0], posts: [0, 0, 0] }));
    into = p.forum === id ? f.own : f.posts;
  }
  into[0] += sign * p.u.unread;
  into[1] += sign * p.u.mentions;
  into[2] += sign * p.u.badge;
  if (sign > 0) t.parts?.set(id, p);
  else t.parts?.delete(id);
}

function tallyTotal(t: Tally): Unread {
  let [unread, mentions, badge] = t.sum;
  for (const { own, posts } of t.forums.values()) {
    unread += Math.max(own[0], posts[0]);
    mentions += Math.max(own[1], posts[1]);
    badge += Math.max(own[2], posts[2]);
  }
  return { unread, mentions, badge, muted: false };
}

/**
 * Everything shown, summed: the app's badge and the Home tab's. Once per `rev`. Not an open message request's: that
 * waits under Requests, on no badge (docs/add.md); nor a network's notifications, which have a row of their own
 * (docs/feed.md).
 */
export function totalUnread(): Unread {
  return placesMemo('totalUnread', '',
    () => {
      const t = newTally(true);
      const held = heldByRequest();
      // Something unread first: it adds nothing otherwise, and most of the world's conversations are read.
      for (const c of db.conversations.peekValues()) {
        let has = false;
        for (let i = 0; i < c.vantages.length; i++) {
          const v = c.vantages[i];
          if (v.unread || v.mentions) {
            has = true;
            break;
          }
        }
        if (has && visibleConv(c) && !held.has(c.id) && !isQuietConv(c)) tallyAdd(t, c.id, partOf(c));
      }
      return { t, total: tallyTotal(t) };
    },
    // A message or a read: that conversation's part out, and in again as it is now.
    (prev, ids) => {
      const { t } = prev;
      const held = heldByRequest();
      for (const id of ids) {
        tallyAdd(t, id, t.parts!.get(id) ?? null, -1);
        const c = db.conversations.peek(id);
        if (c && visibleConv(c) && !held.has(c.id) && !isQuietConv(c)) tallyAdd(t, id, partOf(c));
      }
      return { t, total: tallyTotal(t) };
    },
  ).total;
}

export function spaceUnread(id: string): Unread {
  return placesMemo('su', id, () => sumUnread(convsUnder(id)), keepUnlessUnder(id));
}

export function threadsOf(convId: string): P.ConversationView[] {
  return (db.threads.get(convId) ?? [])
    .map((id) => db.conversations.peek(id)!)
    .filter((t) => t && visibleConv(t))
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
}

/** A channel whose own count may already hold its threads' (a Discord forum's read state): it takes no messages itself. */
const postsOnly = (c: P.ConversationView | null | undefined) => !!c && c.shape !== 'thread' && (c.variant === 'forum' || c.variant === 'media');

/** At most this many unread threads under a channel in the sidebar, mentions aside: a busy Zulip channel has hundreds. */
export const UNREAD_THREADS_SHOWN = 8;
/** And this many of its latest threads after them, as long as they are not shown already. */
export const LATEST_THREADS_SHOWN = 3;

interface ShownThreads {
  /** The rows under the channel, in order. */
  shown: P.ConversationView[];
  /** The threads left out that the channel's thread list shows: the "N more topics" row. */
  more: number;
}

/**
 * The threads the sidebar shows under a channel, one rule for every network (docs/servers.md, "Threads under a
 * channel"): the open one, the unread ones (a mention first; a muted one only for a mention; at most
 * UNREAD_THREADS_SHOWN others), then the latest few not shown yet. The open one comes first only when it would not be
 * shown otherwise, and was not shown before it was opened: a row stays where it was clicked. An archived thread shows only open or unread: a Discord text channel keeps hundreds of old ones.
 * Zulip's resolved topics are done, not put away, so they count as any other (its own sidebar lists them too). The
 * rest are `more`.
 */
export function shownThreads(c: P.ConversationView, active?: string): ShownThreads {
  const base = placesMemo('shownThreads', c.id, () => pickThreads(c), keepUnlessChannel(c.id));
  if (!active || active === c.id) return remember(c.id, base);
  const open = db.conversations.peek(active);
  if (!open || open.parentId !== c.id || open.shape !== 'thread' || !visibleConv(open)) return remember(c.id, base);
  // Shown already, it stays where it is: a row does not jump from under the pointer that opened it.
  if (base.shown.includes(open)) return remember(c.id, base);
  const more = listedThread(c, open) ? base.more - 1 : base.more;
  // Shown before it was opened (an unread one, read by opening it): in the same place still.
  const was = lastShown.get(c.id);
  const at = was ? was.indexOf(open.id) : -1;
  if (at >= 0) return remember(c.id, { shown: [...base.shown.slice(0, at), open, ...base.shown.slice(at)], more });
  // Opened from the channel's list of the rest, or from elsewhere: it comes first, out of them.
  return remember(c.id, { shown: [open, ...base.shown], more });
}

/** The threads each channel showed last: where an open thread that the rule would now leave out stays. */
const lastShown = new Map<string, string[]>();
onBootstrapReset(() => lastShown.clear());
function remember(channel: string, s: ShownThreads): ShownThreads {
  lastShown.set(
    channel,
    s.shown.map((t) => t.id),
  );
  return s;
}

/** A thread the channel's thread list shows without asking: not an archived one, but a resolved Zulip topic. */
const listedThread = (c: P.ConversationView, t: P.ConversationView) => !t.archived || topicForum(c);

function pickThreads(c: P.ConversationView): ShownThreads {
  const all = threadsOf(c.id);
  if (!all.length) return { shown: [], more: 0 };
  const chanMuted = unreadOf(c).muted;
  const mentioned: P.ConversationView[] = [];
  const unread: P.ConversationView[] = [];
  const latest: P.ConversationView[] = [];
  let listed = 0;
  // Latest first, so each list takes the latest of its kind, and the latest few are those not shown yet.
  for (const t of all) {
    const listedHere = listedThread(c, t);
    if (listedHere) listed++;
    const u = unreadOf(t);
    if (u.unread > 0 || u.mentions > 0) {
      // Muted, it shows only for a mention that still makes a badge (Mute outright takes even that off).
      if (u.mentions > 0 && (!u.muted || u.badge > 0)) {
        mentioned.push(t);
        continue;
      }
      if (!u.muted && unread.length < UNREAD_THREADS_SHOWN) {
        unread.push(t);
        continue;
      }
    }
    // Muted by itself in a channel that is not: left out of the latest, as Zulip's sidebar does.
    if (listedHere && latest.length < LATEST_THREADS_SHOWN && (chanMuted || !u.muted)) latest.push(t);
  }
  const shown = [...mentioned, ...unread, ...latest];
  return { shown, more: Math.max(0, listed - shown.filter((t) => listedThread(c, t)).length) };
}

/**
 * A channel's count with its threads', every one of them (the sidebar shows only some): what its row's badge says,
 * folded or not. A thread's messages are its own (the hub counts them there), so a text channel's own count and its
 * threads' add up; a forum's own count may already hold its posts', so `sumUnread` takes the larger.
 */
/** An update that keeps what was worked out from a channel and its threads unless one of them changed. */
const keepUnlessChannel =
  (id: string) =>
  <T>(prev: T, ids: ReadonlySet<string>) => {
    for (const x of ids) if (x === id || db.conversations.peek(x)?.parentId === id) return undefined;
    return prev;
  };

export function channelUnread(c: P.ConversationView): Unread {
  return placesMemo('cu', c.id, () => {
    const ids = db.threads.get(c.id);
    const own = unreadOf(c);
    if (!ids?.length) return own;
    const all: P.ConversationView[] = [c];
    for (const id of ids) {
      const t = db.conversations.peek(id);
      if (t && visibleConv(t)) all.push(t);
    }
    const sum = sumUnread(all);
    // A muted channel's own count is left out of the sum, but the row still says it has some, dimmed.
    return { ...sum, unread: Math.max(sum.unread, own.unread), muted: own.muted };
  }, keepUnlessChannel(c.id));
}
