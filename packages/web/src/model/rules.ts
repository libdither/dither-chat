import type * as P from '@dither-chat/protocol';
import { mutedNow, NETWORK_META, RULE_LABEL } from '@dither-chat/protocol';
import { db } from '../state.ts';
import { entries, expireAt, metaMemo } from './cache.ts';
import { convLabel } from './conversation.ts';
import { netName } from './identity.ts';

// ------------------------------------------------------------------ notification rules (mirrors hub triage.ts)

/** What the networks do where nothing is set: DMs and group chats notify on every message, channels on mentions. */
const NATIVE_DEFAULT: Record<P.Shape, 'all' | 'mentions' | 'none'> = { direct: 'all', group: 'all', channel: 'mentions', thread: 'mentions', self: 'none' };
/** A level that still means something: `smart` is from before the tiers and reads as no rule. */
export type Level = Exclude<P.NotifyLevel, 'smart'>;
const rank = (l: Level) => ({ none: 0, digest: 1, mentions: 2, all: 3 })[l];

/** Your rules that still mean something, indexed by reference identity of `db.rules` (O(1) until rules change). */
let rulesCache: { rules: P.RuleView[]; live: (P.RuleView & { level: Level })[]; map: Map<string, Map<string, Level>> } | null = null;
function rulesIndex() {
  if (rulesCache?.rules === db.rules) return rulesCache;
  const live = db.rules.filter((r): r is P.RuleView & { level: Level } => r.level !== 'smart');
  const map = new Map<string, Map<string, Level>>();
  // Of two rules on one place, the later holds (as a Map made from them in order).
  for (const r of live) entries(map, r.scope).set(r.target ?? '', r.level);
  return (rulesCache = { rules: db.rules, live, map });
}
export const liveRules = () => rulesIndex().live;
/** Your rules by scope, then by target ('' for none): no string made for each look (effectiveLevel looks up several). */
const ruleMap = () => rulesIndex().map;
/** The rule set on this very place, person or keyword; null with none. */
export const ruleOn = (scope: P.NotifyScope, target: string | null): Level | null => ruleMap().get(scope)?.get(target ?? '') ?? null;

interface Effective {
  /**
   * What holds here. With a rule, its level: `all` always alerts, `digest` keeps the place to the list, `none` mutes
   * it. With none, what the network itself does: `digest` where it is muted there (kept to the list too).
   */
  level: Level;
  /** The rule that holds, set here or above; null with none, where the tiers decide (Automatic). */
  rule: Level | null;
  /** Where the rule was set; with none, what the network does here, in words. */
  source: string;
  explicit: boolean;
  scope: P.NotifyScope | 'default' | 'native';
}

const hasAnySpaceNativeMute = () =>
  metaMemo('spaceNativeMuteAny', '', () => {
    for (const s of db.spaces.peekValues()) if (s.nativeMute) return true;
    return false;
  });

export function effectiveLevel(c: P.ConversationView): Effective {
  // From rules, places and native mutes, all of which move metaRev: not worked out again for a message or a read.
  return metaMemo('lvl', c.id, () => {
    const rules = ruleMap();
    const hit = (scope: string, target: string | null) => rules.get(scope)?.get(target ?? '');
    const set = (level: Level, source: string, explicit: boolean, scope: Effective['scope']): Effective => ({ level, rule: level, source, explicit, scope });
    let l: Level | undefined;
    if ((l = hit('conversation', c.id))) return set(l, 'this conversation', true, 'conversation');
    const parent = c.shape === 'thread' && c.parentId ? db.conversations.peek(c.parentId) : undefined;
    if (parent && (l = hit('conversation', parent.id))) return set(l, convLabel(parent), true, 'conversation');
    // Breadth-first over containing spaces (skipped entirely when no space rules exist or no containing spaces).
    const rootSpaces = (parent ?? c).spaceIds;
    const spaceRules = rules.get('space');
    if (rootSpaces.length && spaceRules && spaceRules.size) {
      const seen = new Set<string>();
      let frontier = [...rootSpaces];
      while (frontier.length) {
        const next: string[] = [];
        for (const sid of frontier) {
          if (seen.has(sid)) continue;
          seen.add(sid);
          const s = db.spaces.peek(sid);
          if (s && (l = spaceRules.get(sid))) return set(l, s.kind === 'section' ? s.name : `${s.name} (${NETWORK_META[s.network].spaceNoun})`, true, 'space');
          const ps = db.parents.get(sid);
          if (ps) for (const e of ps) next.push(e.parentId);
        }
        frontier = next;
      }
    }
    let base: Effective | null = null;
    for (const v of c.vantages) {
      if ((l = hit('account', v.accountId))) {
        base = set(l, `account ${db.accounts.peek(v.accountId)?.label}`, false, 'account');
        break;
      }
    }
    if (!base && (l = hit('network', c.network))) base = set(l, `all of ${netName(c.network)}`, false, 'network');
    if (!base && (l = hit('global', null))) base = set(l, 'everything', false, 'global');
    // No rule: Automatic. What the network does here (hub triage.ts nativeLevel) is said beside it; muted there, the
    // place is kept to the list.
    if (!base) {
      const n = nativeLevel(c, parent);
      const net = netName(c.network);
      const source = n === 'all' ? `${net} notifies every message here` : n === 'mentions' ? `${net} notifies only mentions here` : `Muted in ${net}: kept to the list`;
      return { level: n === 'none' ? 'digest' : n, rule: null, source, explicit: false, scope: 'default' };
    }
    const mute = nativeMuteLevel(c, parent);
    if (mute && rank(base.level) > rank(mute)) return set(mute, `muted in ${netName(c.network)}`, false, 'native');
    return base;
  });
}

/** What the network itself does here: the most specific setting that has not run out, nearest first. */
function nativeLevel(c: P.ConversationView, parent?: P.ConversationView): 'all' | 'mentions' | 'none' {
  const now = Date.now();
  const at = (m: P.NativeMute | null | undefined) => {
    if (m?.until !== undefined && m.until > now) expireAt(m.until);
    return !m || (m.until !== undefined && m.until <= now) ? null : mutedNow(m, now) ? 'none' : (m.level ?? null);
  };
  let lv = at(c.nativeMute);
  if (lv) return lv;
  if (parent) {
    lv = at(parent.nativeMute);
    if (lv) return lv;
  }
  const rootSpaces = (parent ?? c).spaceIds;
  if (rootSpaces.length && hasAnySpaceNativeMute()) {
    const seen = new Set<string>();
    let frontier = [...rootSpaces];
    while (frontier.length) {
      const next: string[] = [];
      for (const sid of frontier) {
        if (seen.has(sid)) continue;
        seen.add(sid);
        const slv = at(db.spaces.peek(sid)?.nativeMute);
        if (slv) return slv;
        const ps = db.parents.get(sid);
        if (ps) for (const e of ps) next.push(e.parentId);
      }
      frontier = next;
    }
  }
  return NATIVE_DEFAULT[c.shape];
}

function nativeMuteLevel(c: P.ConversationView, parent?: P.ConversationView): Level | null {
  const now = Date.now();
  // A thread's own setting is its answer over its channel's (a Zulip topic unmuted in a muted channel), as in nativeLevel.
  const own = c.nativeMute;
  const says = !!own && (mutedNow(own, now) || (own.level !== undefined && !(own.until !== undefined && own.until <= now)));
  let best: Level | null = null;
  const consider = (m: P.NativeMute | null | undefined) => {
    if (!m) return;
    if (m.until && m.until > now) expireAt(m.until);
    const lv: Level | null = mutedNow(m, now) ? 'digest' : m.level === 'mentions' ? 'mentions' : null;
    if (lv && (!best || rank(lv) < rank(best))) best = lv;
  };
  consider(own);
  if (!says) consider(parent?.nativeMute);
  const rootSpaces = (parent ?? c).spaceIds;
  if (rootSpaces.length && hasAnySpaceNativeMute()) {
    for (const s of rootSpaces) consider(db.spaces.peek(s)?.nativeMute);
  }
  return best;
}

/** No rule on a place: the tiers decide. */
export const AUTOMATIC = 'Automatic';
export const AUTOMATIC_HELP = 'Conversations and alerts are worked out for you';
/** What each rule you can set does. */
export const RULE_HELP: Record<P.RuleLevel, string> = {
  all: 'Every message here is an alert',
  digest: 'Never a conversation row or an alert; it can still be on the list',
  none: 'No notification and never on the list; the unread count only',
};
/** A rule kept from before the tiers: it can be replaced, not chosen. */
export const OLDER_RULE = 'Mentions only (older setting)';
export const OLDER_RULE_HELP = 'From before the tiers: only mentions and replies count as notified here. Any of the others replaces it';

/** A rule's name; no rule (or one from before the tiers that means nothing now) is Automatic. */
export const ruleName = (l: Level | null | undefined): string => (l === 'mentions' ? OLDER_RULE : ((l && RULE_LABEL[l as P.RuleLevel]) ?? AUTOMATIC));
/** What a rule does, in a sentence without its full stop. */
export const ruleHelp = (l: Level | null | undefined): string => (l === 'mentions' ? OLDER_RULE_HELP : ((l && RULE_HELP[l as P.RuleLevel]) ?? AUTOMATIC_HELP));
/** An icon for a rule; the sparkles are Automatic. */
export const ruleIcon = (l: Level | null | undefined): string => (l === 'all' ? 'bell' : l === 'mentions' ? 'at' : l === 'digest' ? 'layers' : l === 'none' ? 'bellOff' : 'sparkles');

/**
 * What holds at a conversation with no rule of its own, for the line under Automatic: the rule above it and where
 * that was set, else what the network does here.
 */
export const heldHere = (e: Effective): string => (e.rule === null ? e.source : `${ruleName(e.rule)}, from ${e.source}`);
