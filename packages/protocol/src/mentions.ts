/**
 * @ mentions (docs/mentions.md). The composer's @ picker asks the hub who this conversation can ping; the hub asks
 * an adapter with capability 'mentionables' for the people the network knows here but the hub does not store
 * (Discord server channels, Matrix rooms in a space, Telegram supergroups). Nothing in an answer is stored.
 */

import { MENTION_NETWORKS } from './networks/rules.generated.ts';
import type { Network } from './ontology.ts';

/**
 * The networks whose accounts send `<@nativeId>` as the network's own mention (Google Messages and X write it out as
 * the name). Elsewhere (Messenger, Instagram, Partiful, Luma and the rest) it would go out as written, so the hub turns
 * every mention into a plain @Name on send there (mentionrefs.ts).
 */
export { MENTION_NETWORKS };
export const sendsMentions = (network: Network | undefined) => !!network && MENTION_NETWORKS.includes(network);
/**
 * Whether the network notifies whom a mention names: one that sends mentions, but not Google Messages, whose SMS and
 * RCS only show the name. Where it does not, the @ list says nobody is notified.
 */
export const mentionsPing = (network: Network | undefined) => sendsMentions(network) && network !== 'gmessages';

/** The query as matched: no leading @, lower case, trimmed. */
export const cleanMentionQuery = (q: string | null | undefined) => (q ?? '').replace(/^@+/, '').trim().slice(0, 64).toLocaleLowerCase();

/**
 * How well any of the names matches `q` (already cleaned): 4 the whole name, 3 its start, 2 the start of one of its
 * words, 1 anywhere in it, 0 not at all. An empty query matches everything alike (1).
 */
export function mentionMatchTier(names: (string | null | undefined)[], q: string): number {
  if (!q) return 1;
  let best = 0;
  for (const raw of names) {
    if (!raw) continue;
    const n = raw.toLocaleLowerCase().replace(/^@+/, '');
    const t = n === q ? 4 : n.startsWith(q) ? 3 : n.split(/[\s._\-:]+/).some((w) => w.startsWith(q)) ? 2 : n.includes(q) ? 1 : 0;
    if (t > best) best = t;
    if (best === 4) break;
  }
  return best;
}

/** Refilter the visible list with the same rules as the hub. An alias only finds a row already granted by the
 * network. Require a prefix, and rank it behind real names so a shortcut cannot displace a matching person or role. */
export function mentionRowTier(row: MentionRow, q: string): number {
  const tier = mentionMatchTier([row.name, row.handle], q);
  if (tier || q.length < 2) return tier;
  if (row.kind === 'everyone' && ('everyone'.startsWith(q) || 'all'.startsWith(q))) return 1;
  if (row.network === 'zulip') {
    if (row.kind === 'everyone' && ('channel'.startsWith(q) || 'stream'.startsWith(q))) return 1;
    if (row.kind === 'here' && 'topic'.startsWith(q)) return 1;
  }
  return 0;
}

/** One account the network would notify if named in this conversation. */
export interface MentionablePerson {
  /** Native identity id, as `<@nativeId>` in a body. */
  nativeId: string;
  name: string;
  handle?: string;
  avatar?: string;
  isBot?: boolean;
  /** ms of their last message in this conversation, when the adapter knows it. */
  lastSpoke?: number;
}

/** A role that may be pinged here (Discord: a mentionable role, or any role while you have Mention Everyone). */
export interface MentionableRole {
  id: string;
  name: string;
  /** #RRGGBB */
  color?: string;
  count?: number;
}

/** The answer to the adapter command `mentionables`. */
export interface Mentionables {
  /** Best first, at most the command's limit. */
  people: MentionablePerson[];
  roles?: MentionableRole[];
  /** The sending account may use group mentions here, such as Discord’s @everyone, Matrix’s @room or WhatsApp’s @all. */
  everyone?: boolean;
}

/** Which people the picker offers in a conversation (the place pref `mentionScope`, docs/mentions.md). */
export type MentionScope = 'here' | 'friends' | 'everyone';
export const MENTION_SCOPES: readonly MentionScope[] = ['here', 'friends', 'everyone'];

/** One row of the composer's @ picker, worked out by the hub. */
export interface MentionRow {
  kind: 'identity' | 'person' | 'role' | 'everyone' | 'here';
  /** What the composer inserts in place of the typed @query, a trailing space included. */
  insert: string;
  /** The network notifies them; false: the others see plain @Name. */
  pings: boolean;
  section: 'here' | 'friends' | 'everyone';
  name: string;
  handle?: string;
  avatar?: string;
  network?: string;
  identityId?: string;
  personId?: string;
  roleId?: string;
  color?: string;
  isBot?: boolean;
  /** A person with accounts on several networks: one row per account (the picker opens them with →). */
  accounts?: MentionRow[];
}

/** GET /api/conversations/:id/mentionables?q=&account=&scope=&same= */
export interface MentionablesView {
  rows: MentionRow[];
  /** The network was not asked or did not answer in time: the rows are what the hub knows. */
  partial?: boolean;
  /** The sections asked for: `scope` if given, else the place's setting. */
  scope?: MentionScope;
  /** Friends and everyone only on this chat's network. */
  sameNetwork?: boolean;
}

/**
 * A hub person or one of their accounts named in a body (docs/mentions.md, "References"). The hub lowers them on send
 * to the network's own mention, or to plain @Name, unless the account sending has capability 'personRefs'.
 */
export const PERSON_REF = /<@person:(per_[\w-]{1,64})>/g;
export const IDENTITY_REF = /<@identity:(idn_[\w-]{1,64})>/g;
export const personRef = (personId: string) => `<@person:${personId}>`;
export const identityRef = (identityId: string) => `<@identity:${identityId}>`;
