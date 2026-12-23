import type * as P from '@dither-chat/protocol';
import { computed, untracked } from '@preact/signals';
import { POST_NETWORKS } from '@dither-chat/protocol';
import { db, isSelfIdentity, pref } from '../state.ts';
import { mailRev } from '../versions.ts';
import { plainMessageBody } from '../confirm.ts';
import { routesByPerson } from '../mail/chats.ts';
import { metaMemo, placesMemo } from './cache.ts';
import { authorName, identityName, netName } from './identity.ts';

// ------------------------------------------------------------------ visibility

// Ranking the inbox reads unread counts for email routes. Only a change in account membership
// can change their visibility. Thread updates must not subscribe the whole list to mail.
const mailAccountIds = computed(() => {
  mailRev.value;
  return JSON.stringify([...db.mail.accounts.keys()].sort());
});

/** A hub is either a demo world or a real one (never both), so every account it knows is shown. */
export function visibleAccount(id: string) {
  // A mail account is an account too: its email routes and threads are chats (mail/chats.ts).
  if (db.accounts.peekHas(id)) return true;
  mailAccountIds.value;
  return db.mail.accounts.has(id);
}
export function visibleConv(c: P.ConversationView) {
  if (c.frozen) return true;
  // A loop, not `some` with a closure: this runs for every conversation in several passes of a first draw.
  for (const v of c.vantages) if (visibleAccount(v.accountId)) return true;
  return false;
}

export function sendingAccounts(c: P.ConversationView | undefined): P.AccountView[] {
  return (c?.vantages ?? []).map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a);
}

/** A saved preference can outlive membership. Resolve it for a new draft, never for a send already submitted. */
export function composerSender(accounts: P.AccountView[], preferred?: string): P.AccountView | undefined {
  return accounts.find((a) => a.id === preferred) ?? accounts.find((a) => a.status === 'online') ?? accounts[0];
}

// ------------------------------------------------------------------ names

/** Replace raw <@id> / <#id> tokens in stored preview text with readable names. */
export function resolveTokens(text: string, network: P.Network): string {
  return text
    .replace(/<@&[^>\s]+>/g, '@role')
    .replace(/<@!?([^>\s]+)>/g, (_, id) => {
      const hid = db.identityByNative.get(`${network}:${id}`);
      return '@' + (hid ? authorName(hid) : 'user');
    })
    .replace(/<#([^>\s]+)>/g, (_, id) => {
      const c = convByNative(network, id);
      return c ? '#' + convTitle(c) : '#channel';
    })
    .replace(/<a?:(\w+):\d+>/g, ':$1:');
}

/**
 * A conversation by its network's own id, as room links name them: one map of ids while what is where stays the same
 * (`metaMemo`), not a scan per link, nor a new map for every message or read.
 */
export function convByNative(network: P.Network, nativeId: string): P.ConversationView | undefined {
  const id = metaMemo('convByNative', '', () => {
    const m = new Map<string, string>();
    for (const c of db.conversations.peekValues()) if (!m.has(`${c.network}:${c.nativeId}`)) m.set(`${c.network}:${c.nativeId}`, c.id);
    return m;
  }).get(`${network}:${nativeId}`);
  return id ? db.conversations.peek(id) : undefined;
}

/** A message body as one plain line, for quotes and previews. */
/** A bio as one line, its links kept for Linked: X's (and the other networks of posts') is plain text as written (no Markdown to take out of it). */
export function bioText(bio: string, network: P.Network): string {
  return POST_NETWORKS.includes(network) ? bio.replace(/\s+/g, ' ').trim() : plainBody(bio, network, true);
}

export function plainBody(body: string, network: P.Network, keepLinks = false): string {
  return plainMarkdown(resolveTokens(body, network).replace(/```[\s\S]*?```/g, '[code]').replace(/\|\|[\s\S]*?\|\|/g, '[spoiler]'), keepLinks);
}

/**
 * Markdown's marks taken out of text that is shown as one plain line: quotes, headings, lists, emphasis, links.
 * `keepLinks`: a Markdown link stays, for text drawn with its links (bits.tsx Linked).
 */
export function plainMarkdown(text: string, keepLinks = false): string {
  // Links kept are set aside while the marks go, so an address's own underscores and stars stay.
  const kept: string[] = [];
  const keep = (s: string) => `\u0000${kept.push(s) - 1}\u0000`;
  let t = text.replace(/```\w*/g, '').replace(/^\s*(?:>|-#|#{1,3}|[-*])\s+/gm, '');
  t = keepLinks
    ? t.replace(/\[[^\]\n]+\]\(https?:[^)\s]+\)|https?:\/\/[^\s<>]+/g, keep)
    : t.replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1');
  t = t.replace(/\*\*|__|~~|\|\||[*`]/g, '').replace(/\s+/g, ' ').trim();
  return keepLinks ? t.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]) : t;
}

// Delete confirmation previews strip Markdown and resolve <@id>/<#id> tokens (confirm.ts, state.ts).
plainMessageBody.of = plainBody;

export function peerIdentity(c: P.ConversationView): string | null {
  const other = c.participantIds.find((p) => !isSelfIdentity(p));
  if (other || c.shape !== 'direct') return other ?? null;
  // Between two of your own accounts: the one you do not send from here (its send as, else the first that sees it).
  // Read untracked, as the rest of a title is: a setting read here would let Preact skip every title's component.
  const chosen = untracked(() => pref('sendAs'))?.[c.id];
  const from = db.accounts.peek(chosen ?? c.vantages[0]?.accountId ?? '')?.selfIdentityId;
  return (from && c.participantIds.find((p) => p !== from)) || null;
}

export function convTitle(c: P.ConversationView | undefined | null): string {
  if (!c) return 'Unknown';
  if (c.shape === 'direct') {
    const p = c.peerPersonId ? db.persons.peek(c.peerPersonId) : null;
    return p?.name ?? identityName(peerIdentity(c));
  }
  if (c.shape === 'self') return c.name ?? 'Notes to self';
  // A resolved Zulip topic keeps Zulip's ✔ in its name; it shows as a Resolved mark instead (resolvedTopic).
  if (c.name) return resolvedTopic(c) ? c.name.slice(RESOLVED.length) : c.name;
  if (c.shape === 'group')
    return (
      c.participantIds
        .filter((p) => !isSelfIdentity(p))
        .slice(0, 3)
        .map(authorName)
        .join(', ') || 'Group'
    );
  return 'Unnamed';
}

/** Zulip marks a resolved topic by this in front of its name (dither-accounts' docs/zulip.md). */
const RESOLVED = '✔ ';

/** A resolved Zulip topic: its name starts with Zulip's ✔, and the hub has it archived. */
export const resolvedTopic = (c: P.ConversationView) => c.network === 'zulip' && c.shape === 'thread' && !!c.name?.startsWith(RESOLVED);

/**
 * A forum whose threads are topics (Zulip's channels): the channel takes no messages of its own, and its topics are
 * read as channels are, not posts to browse. Its words are Zulip's (threadWords), and its resolved topics are listed
 * with the rest (shownThreads).
 */
export const topicForum = (c: P.ConversationView | null | undefined) => !!c && c.variant === 'forum' && c.network === 'zulip';

/** The words for a channel's threads, by network: Zulip's topics are resolved, Discord's posts and threads archived. */
interface ThreadWords {
  /** "topic", "post", "thread". */
  one: string;
  many: string;
  /** "Resolved", "Archived": a tab, a chip, a toast. */
  archived: string;
  archive: string;
  unarchive: string;
  unarchived: string;
}
export function threadWords(c: P.ConversationView | null | undefined): ThreadWords {
  const place = c && c.shape === 'thread' && c.parentId ? db.conversations.peek(c.parentId) : c;
  if (topicForum(place) || (c?.network === 'zulip' && c.shape === 'thread'))
    return { one: 'topic', many: 'topics', archived: 'Resolved', archive: 'Resolve', unarchive: 'Unresolve', unarchived: 'Unresolved' };
  const posts = place?.variant === 'forum' || place?.variant === 'media';
  return { one: posts ? 'post' : 'thread', many: posts ? 'posts' : 'threads', archived: 'Archived', archive: 'Archive', unarchive: 'Unarchive', unarchived: 'Unarchived' };
}

/** "#dev" for channels, plain names otherwise. */
export function convLabel(c: P.ConversationView): string {
  const t = convTitle(c);
  return c.shape === 'channel' && c.network === 'discord' && c.variant !== 'voice' && c.variant !== 'stage' ? `#${t}` : t;
}

export function kindLabel(c: P.ConversationView): string {
  const n = netName(c.network);
  const variant = { text: '', announcement: 'announcement ', forum: 'forum ', voice: 'voice ', stage: 'stage ', media: 'media ', rules: 'rules ', feed: 'notifications ', posts: 'posts ' }[c.variant as Exclude<P.Variant, 'follow'>] ?? '';
  switch (c.shape) {
    case 'direct':
      return c.network === 'discord' || c.network === 'matrix' ? `${n} DM` : `${n} chat`;
    case 'group':
      return c.network === 'discord' ? 'Discord group DM' : c.network === 'matrix' ? 'Matrix room (private)' : `${n} group`;
    case 'self':
      return `${n} notes to self`;
    case 'thread': {
      const parent = c.parentId ? db.conversations.peek(c.parentId) : null;
      if (c.network === 'zulip') return 'Zulip topic';
      return parent?.variant === 'forum' ? `${n} forum post` : `${n} thread`;
    }
    case 'channel':
      if (c.network === 'discord') return `Discord ${variant}channel`;
      if (c.network === 'matrix') return c.spaceIds.length ? `Matrix ${variant}room` : 'Matrix room (no space)';
      // A Telegram forum's topic (dither-accounts' forums as spaces); its "channels" are broadcast groups.
      if (c.network === 'telegram') return 'Telegram topic';
      // A Zulip channel is a forum of topics (dither-accounts' docs/zulip.md).
      if (c.network === 'zulip') return 'Zulip channel';
      if (c.variant === 'follow') return `${n} post you follow`;
      return `${n} ${variant}channel`;
  }
}

/** Conversations an open message request is about: they wait under Requests, not in the inbox (docs/add.md). */
export function heldByRequest(): Set<string> {
  const out = new Set<string>();
  for (const r of db.requests) if (r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id) out.add(r.target.id);
  return out;
}

/**
 * The person whose chat a conversation is a route of, when they have several routes (docs/chats.md): then a DM of
 * theirs opens their whole chat, and the inbox lists them once. Null for anything else.
 */
export function chatPersonOf(c: P.ConversationView | null | undefined): P.PersonView | null {
  if (c?.shape !== 'direct' || !c.peerPersonId) return null;
  const p = db.persons.peek(c.peerPersonId);
  if (!p || p.isSelf) return null;
  const ds = directsOf(p.id);
  // Mail with them makes theirs a chat even alone: its subjects and what they wrote elsewhere are the chat's.
  return ds.length > 1 || ds.some((d) => d.network === 'email') ? p : null;
}

// ------------------------------------------------------------------ people, groups

/** One pass over the conversations, not one per person: `people()` asks for every person on each `rev`. */
function directsByPerson(): Map<string, P.ConversationView[]> {
  return placesMemo('directsByPerson', '',
    () => {
      // A person's email routes are among their directs (mail/chats.ts): mail with them is part of their chat.
      const found = routesByPerson();
      for (const c of db.conversations.peekValues()) {
        if (c.shape !== 'direct' || !c.peerPersonId || !visibleConv(c)) continue;
        const l = found.get(c.peerPersonId);
        if (l) l.push(c);
        else found.set(c.peerPersonId, [c]);
      }
      const sorted = new Map<string, P.ConversationView[]>();
      for (const [p, l] of found) sorted.set(p, latestFirst(l));
      return { found, sorted };
    },
    // A message or a read in a direct chat: that person's list, as found, with its new copy in the old one's place.
    (prev, ids) => {
      let next: typeof prev | null = null;
      for (const id of ids) {
        const c = db.conversations.peek(id);
        if (c?.shape !== 'direct' || !c.peerPersonId || !visibleConv(c)) continue;
        next ??= { found: new Map(prev.found), sorted: new Map(prev.sorted) };
        const l = next.found.get(c.peerPersonId);
        const at = l ? l.findIndex((x) => x.id === id) : -1;
        if (!l || at < 0) return undefined;
        const put = [...l];
        put[at] = c;
        next.found.set(c.peerPersonId, put);
        next.sorted.set(c.peerPersonId, latestFirst(put));
      }
      return next ?? prev;
    },
    true,
  ).sorted;
}

/** Latest first; a tie in the order found (a stable sort), as the first time. */
const latestFirst = (l: P.ConversationView[]) => [...l].sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));

const none: P.ConversationView[] = [];
export function directsOf(personId: string): P.ConversationView[] {
  return directsByPerson().get(personId) ?? none;
}

/** Match PersonPane when warming a person from a row or notification. Even a lone email route opens PersonChat. */
export function personTimelineKey(id: string): string | null {
  const ds = directsOf(id);
  return ds.length === 1 && ds[0].network !== 'email' ? `c:${ds[0].id}` : ds.length ? `p:${id}` : null;
}

export function people(): { person: P.PersonView; directs: P.ConversationView[]; last: number }[] {
  // An open message request waits under Requests, not among the people you talk with.
  const held = heldByRequest();
  return placesMemo('people', '', () =>
    [...db.persons.peekValues()]
      .filter((p) => !p.isSelf)
      .map((person) => {
        const directs = held.size ? directsOf(person.id).filter((d) => !held.has(d.id)) : directsOf(person.id);
        return { person, directs, last: Math.max(0, ...directs.map((d) => d.lastMessageAt ?? 0)) };
      })
      .filter((x) => x.directs.length)
      .sort((a, b) => b.last - a.last),
    // Only a direct chat's message or read moves anyone's.
    (prev, ids) => {
      for (const id of ids) if (db.conversations.peek(id)?.shape === 'direct') return undefined;
      return prev;
    },
    true, // each person's directs hold their email routes
  );
}

/** The dotsSource computed tracks account changes for the dots and chips that read this. */
export function annotateAccounts(network: P.Network): boolean {
  let count = 0;
  for (const a of db.accounts.peekValues()) if (a.network === network && ++count > 1) return true;
  return false;
}

/**
 * The account most of a network's chats come through: the one its dots leave out, so a second account (a test one, an
 * alt) marks only the chats it is in. Counted again when chats or accounts come or go.
 */
export function usualAccount(network: P.Network): string | null {
  const all = metaMemo('usualAll', '', () => {
    const counts = new Map<string, number>();
    for (const c of db.conversations.peekValues()) {
      for (let i = 0; i < c.vantages.length; i++) {
        const aid = c.vantages[i].accountId;
        counts.set(aid, (counts.get(aid) ?? 0) + 1);
      }
    }
    const byNet = new Map<P.Network, string | null>();
    for (const a of db.accounts.peekValues()) {
      const prev = byNet.get(a.network);
      if (prev === undefined || (counts.get(a.id) ?? 0) > (counts.get(prev!) ?? 0)) byNet.set(a.network, a.id);
    }
    return byNet;
  });
  return all.get(network) ?? null;
}
