/**
 * The inbox as it was at every moment you opened something (docs/inbox.md, "A learned order"): rebuilt from the
 * database, for the learned order to learn from (rank.ts) and for the replay to measure (scripts/inbox-replay.ts).
 *
 * Every candidate conversation's messages are folded in time order with attention.ts's fold; at each open, the
 * conversations the inbox would have listed are scored as of then: what was unread (messages from others since you
 * last wrote or stayed there; before the activity log starts, everything counts as read), where you had been (the
 * log's stays) and the mutes as they are now. Metadata only: never what was said.
 *
 * With `mail` (loadWorld's option), mail threads from a person are candidates too (mail/attention.ts): their messages
 * fold in the same time order from a second query, listed by MAIL_INBOX's rules as of each moment, with what is not
 * replayed (the account, flagged, roles, mutes) as it is now. Opens of a thread are the log's `mail` stays
 * (and, before 2026-11-20, `conversation` stays with its id).
 */
import type { Database } from 'bun:sqlite';
import { QUIET_VARIANTS_SQL } from './feed.ts';
import type * as P from '@dither-chat/protocol';
import { decayed } from '@dither-chat/protocol';
import { hasColumn } from './store/columns.ts';
import { emptyTally, foldLatePush, foldMessage, freshState, PIN_FOR, scoreConversation, sumTallies, voteDirection, votesAt, type ConvState, type ScoreInput, type Scored, type Tally } from './attention.ts';
import { bondAt, chatBondAt, mergeBonds } from './bonds.ts';
import { observedFraction, overlapMs, readHubGaps, type Interval } from './downtime.ts';
import { HORIZON, mailRankFeatures, rankFeatures, type MailFacts, type Moment, type Opened } from './rank.ts';
import { MAIL_DIRECT_TO_MAX, MAIL_INBOX, MAIL_WINDOW } from './mail/attention.ts';
import type { Triage } from './triage.ts';
import { inboxImportance, storedValue, type MessageValue } from './value.ts';
import { DEFAULT_MAIL_OWED_TABLE, type OwedTable } from './owed.ts';
import { FACTS_SQL, factsOf, type MessageFacts, type NeedsModel } from './needsreply.ts';

type Row = Record<string, any>;

/** Ids that are you: the accounts' own, and the identities of the person marked as you. */
export const SELF_SQL = `(SELECT self_identity FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM person p CROSS JOIN identity i ON i.person_id = p.id WHERE p.is_self = 1)`;
/** What the inbox always lists (attention.ts LISTED). */
const LISTED = `(c.variant NOT IN ${QUIET_VARIANTS_SQL} AND (c.shape IN ('direct', 'group', 'self') OR (c.shape = 'channel' AND NOT EXISTS (
  SELECT 1 FROM space_edge e WHERE e.child_kind = 'conversation' AND e.child_id = c.id))))`;

interface RankingInputs {
  level: P.TriageDecision | null;
  score: number | null;
  value?: MessageValue | null;
  valueEndorsed?: number | null;
}

/** One conversation the inbox may list. */
export interface Conv {
  id: string;
  shape: ScoreInput['shape'];
  members: number;
  /** Always listed (a DM, group, notes, a room outside a space); else only while it has an unread mention or push. */
  listed: boolean;
  /** The usage key: the person for a DM, else the conversation. */
  usageKey: string;
  muted: string | null;
  state: ConvState;
  lastMessageAt: number | null;
  /**
   * Messages from others since the log began, in order: when, a mention of you, whether triage put it in a tier
   * (`pushed`), which (null: not decided, or silent) and its importance, with your vote and when. Older ones count as
   * read.
   */
  incoming: (RankingInputs & {
    ts: number; mention: boolean; wildcard?: boolean; pushed: boolean; alertAt?: number | null;
    triagedAt?: number | null; alertMark?: boolean; vote: P.TriageDecision | null; votedAt: number | null;
    initial?: RankingInputs & { until: number };
  })[];
  /** Swipes in reverse time order. A swipe never marks the chat read. */
  dismissals?: number[];
  /** When you last wrote. */
  lastOwn: number | null;
  /** The open turn's messages from others as facts (needsreply.ts), with when, up to TURN_FACTS of them. */
  turnFacts: (MessageFacts & { ts: number })[];
  /** Non-self participant keys (`person_id ?? identity_id`) for DMs and groups, for people-graph `bond`. */
  peers?: string[];
  /** A mail thread's (world option `mail`): what the fold keeps of it besides a chat's. */
  mail?: MailConv;
}

/** A mail thread as a candidate: what is as it is now, and what the fold keeps. */
export interface MailConv {
  account: string;
  class: string;
  history?: { at: number; class: string; unknown: boolean }[];
  unknown: boolean;
  flagged: boolean;
  /** Your own messages' Message-IDs so far: a reply to one replies to you. */
  mine: Set<string>;
  /** The latest message from someone else so far: how it reached you, and its sender (lower-cased). */
  addressed: MailFacts['addressed'];
  from: string | null;
  /** Non-self participant addresses on the thread (lower-cased), for thread-level closeness. */
  participants: string[];
}

/** A turn's messages the needs-reply model reads, at most (needsreply.ts `turnMessagesQuery` reads as many). */
const TURN_FACTS = 60;

/** One stay in a conversation or with a person, from the activity log. */
export interface Stay {
  id: string;
  start: number;
  end: number;
  active: number;
  source: string;
  /** Its inbox row's position then, from an inbox row. */
  rank: number | null;
  /** Where that row stood in the shadow order with mail (docs/inbox.md), when the device said. */
  shadowRank?: number | null;
  search?: { kind: 'chat' | 'message'; originalRank: number | null };
  sent: number;
  /** The usage key it counts for, and the conversations it opens. */
  key: string;
  targets: string[];
}

/**
 * Opens worth learning from and asking about: a choice you made. App start and resuming are not, and a brief passive
 * glance (under 10 s with no message sent, not from a notification or toast) is usually clearing an unread badge.
 */
export const isChoice = (s: Pick<Stay, 'source' | 'active' | 'search'> & { sent?: number }) =>
  s.search?.kind !== 'message' && s.source !== 'start' && s.source !== 'resume' && (s.active >= 10 || (s.sent ?? 0) > 0 || s.source === 'notification' || s.source === 'toast');

export interface World {
  convs: Map<string, Conv>;
  stays: Stay[];
  /** The first stay in the log: before it, nobody knows where you were. */
  logStart: number;
  /** Tallies per author, per conversation. */
  tallies: Map<string, Map<string, Tally>>;
  self: Set<string>;
  selfPerson: string | null;
  /** Your votes on each conversation's messages: when, and up (1), down (−1) or right (0). */
  votes: Map<string, { at: number; dir: number }[]>;
  /** The owed table to score with (owed.ts): the hub's, else the default. */
  owedTable?: OwedTable;
  /** Mail's, as mail/attention.ts weighs its rows: the hub's, else DEFAULT_MAIL_OWED_TABLE. */
  mailOwedTable?: OwedTable;
  /** The needs-reply model over it (needsreply.ts): the hub's, else the table alone. */
  needsModel?: NeedsModel | null;
  /** With mail: how you answer each mail correspondent, per thread, keyed by their person (else address). */
  mailTallies?: Map<string, Map<string, Tally>>;
  /** With mail: the person behind each email address, and each person's closeness by month (`bondAt`). */
  personOf?: Map<string, string>;
  bonds?: Map<string, number[]>;
  /** Hub-wide observation gaps overlapping the world's span, so outages do not create false-negative training labels. */
  gaps?: Interval[];
}

type UsageEntry = NonNullable<ScoreInput['usage']>;

function foldStayUsage(out: Map<string, UsageEntry>, s: Stay, t: number) {
  const end = Math.min(s.end, t);
  const seconds = Math.min(s.active, (end - s.start) / 1000 + 60);
  const counted = s.active >= 3;
  const u = out.get(s.key) ?? { score: 0, visitScore: 0, at: end, lastVisit: null };
  const at = Math.max(u.at, end);
  out.set(s.key, {
    score: decayed(u.score, u.at, at) + decayed(seconds, end, at),
    visitScore: decayed(u.visitScore, u.at, at) + (counted ? decayed(1, end, at) : 0),
    at,
    lastVisit: counted ? Math.max(u.lastVisit ?? 0, s.start + 3000) : u.lastVisit,
  });
}

/** Where you had been by `t`: per usage key, decayed seconds and visits and when you were last there. */
function usageAt(stays: Stay[], t: number): Map<string, UsageEntry> {
  const out = new Map<string, UsageEntry>();
  for (const s of stays) {
    if (s.start >= t) break;
    foldStayUsage(out, s, t);
  }
  return out;
}

/**
 * Incremental `usageAt` for monotonically increasing timestamps `t`: folds each finished stay (`s.end <= t`) once
 * into a persistent accumulator and overlays only the active tail (`committedCursor..`), keeping O(S) total work
 * across all moments instead of O(S²). Falls back to `usageAt` if queried out of order.
 */
export function createUsageTracker(stays: Stay[]): (t: number) => Map<string, UsageEntry> {
  const committed = new Map<string, UsageEntry>();
  let committedCursor = 0;
  let lastT = -Infinity;
  return (t: number) => {
    if (t < lastT) return usageAt(stays, t);
    lastT = t;
    while (committedCursor < stays.length) {
      const s = stays[committedCursor];
      if (s.start >= t || s.end > t) break;
      foldStayUsage(committed, s, t);
      committedCursor++;
    }
    if (committedCursor >= stays.length || stays[committedCursor].start >= t) return committed;
    const out = new Map(committed);
    for (let i = committedCursor; i < stays.length && stays[i].start < t; i++) foldStayUsage(out, stays[i], t);
    return out;
  };
}

/** One candidate at one moment: cheap to list; `input` folds in what scoring needs. */
export interface Seen {
  conv: Conv;
  input: ScoreInput;
  /** When you were last there (from the log), or null. */
  lastThere: number | null;
  /** People-graph closeness (0..1) for chat DMs and groups as of `t`. */
  bond?: number;
  /** A mail thread's facts as of then. */
  mail?: MailFacts;
}

/**
 * A mail thread at `t`, as mail/attention.ts lists and scores it (`isListed`, `input`): unread since you were last
 * there or wrote, To you a mention; only an alert is pinned; how you answer its author is their mail and chat summed.
 */
function mailSeen(w: World, c: Conv, m: MailConv, t: number, usage: Map<string, NonNullable<ScoreInput['usage']>>): Seen | null {
  const u = usage.get(c.usageKey) ?? null;
  const there = u ? Math.max(u.at, u.lastVisit ?? 0) : null;
  const read = Math.max(c.lastOwn ?? 0, there ?? 0, w.logStart);
  const dismissed = c.dismissals?.find(at => at <= t) ?? 0;
  let unread = 0;
  let mentions = 0;
  let told: (typeof c.incoming)[number] | null = null;
  let level: P.TriageDecision | null = null;
  let valueEndorsed: number | null = null;
  let affinity = 0;
  const levelAt = (x: Conv['incoming'][number]) => x.vote && x.votedAt != null && x.votedAt <= t ? x.vote : x.level;
  const classification = m.history?.find((v) => v.at <= t) ?? m;
  const bulk = classification.class === 'bulk';
  if (!bulk && classification.class !== 'personal') return null;
  if (bulk || classification.unknown) {
    let latest;
    for (let i = c.incoming.length - 1; i >= 0; i--) {
      const x = c.incoming[i];
      if ((x.level || x.triagedAt != null) && (x.triagedAt == null || x.triagedAt <= t)) {
        latest = x;
        break;
      }
    }
    if (!latest) return null;
    const marked = latest.votedAt != null && latest.votedAt <= t;
    if (marked && latest.vote) {
      if (latest.vote !== 'push' && latest.vote !== 'quiet') return null;
    } else if (!(marked && latest.alertMark) && !inTier(latest.level)) return null;
  }
  for (let i = c.incoming.length - 1; i >= 0 && c.incoming[i].ts > read; i--) {
    const x = c.incoming[i];
    unread++;
    if (x.mention) mentions++;
    const triaged = x.triagedAt == null || x.triagedAt <= t;
    if (x.pushed && triaged && x.ts > dismissed) told ??= x;
    if (!level && x.level && triaged) {
      level = levelAt(x);
      affinity = x.value?.preference ?? 0;
      if (x.valueEndorsed && x.valueEndorsed > 0) valueEndorsed = x.valueEndorsed;
    }
  }
  const turn = c.state.turn?.addressed != null ? c.state.turn : null;
  const downtimeMs = turn && w.gaps?.length ? overlapMs(w.gaps, turn.addressed!, t) : 0;
  const W = MAIL_INBOX;
  const last = c.lastMessageAt ?? 0;
  const listed = (unread > 0 && t - last <= W.unread) || (!bulk && ((!!turn && t - turn.addressed! <= W.owed) || t - last <= W.recent)) || (there !== null && t - there <= W.opened);
  if (!listed) return null;
  const authorKey = turn?.authorKey ?? (m.from ? (w.personOf?.get(m.from) ?? m.from) : null);
  const person = authorKey?.startsWith('per_') ? authorKey : null;
  const author = authorKey ? sumTallies([...(w.mailTallies?.get(authorKey)?.values() ?? []), ...(person ? (w.tallies.get(person)?.values() ?? []) : [])], t) : null;
  const sender = m.from ? (w.personOf?.get(m.from) ?? null) : null;
  const threadPersons = [...new Set(m.participants.map((e) => w.personOf?.get(e)).filter((p): p is string => !!p))];
  const threadBond = threadPersons.length ? chatBondAt(c.shape === 'direct' ? 'direct' : 'group', threadPersons, w.bonds, t) : 0;
  return {
    conv: c,
    lastThere: there,
    mail: {
      addressed: m.addressed,
      unknown: classification.unknown,
      flagged: m.flagged,
      account: m.account,
      known: !!sender || threadPersons.length > 0,
      bond: sender ? bondAt(w.bonds?.get(sender), t) : 0,
      threadBond,
    },
    input: {
      now: t,
      shape: c.shape,
      members: c.members,
      lastMessageAt: c.lastMessageAt,
      state: c.state,
      author,
      authorName: null,
      unread,
      mentions,
      pinged: told && told.level === 'push' ? 'a push' : null,
      alerted: !!told && told.level === 'push' && t - told.ts <= PIN_FOR,
      affinity,
      importance: told?.value ? inboxImportance(told.value, t - told.ts) : told?.score ?? null,
      muted: null,
      usage: u,
      level,
      // Mail's own table and two weeks, as the live mail rows (mail/attention.ts MAIL_WINDOW).
      owedTable: w.mailOwedTable ?? DEFAULT_MAIL_OWED_TABLE,
      needsModel: null,
      turnMessages: null,
      ...(valueEndorsed !== null ? { valueEndorsed } : {}),
      ...(downtimeMs > 0 ? { downtimeMs } : {}),
    },
  };
}

/** The candidates at `t`, as the inbox would have listed and scored them, with everything folded up to `t`. */
export function seenAt(w: World, t: number, usage = usageAt(w.stays, t)): Seen[] {
  const out: Seen[] = [];
  for (const c of w.convs.values()) {
    // Folded up to `t` only: a conversation with no messages yet is not in the inbox.
    if (c.lastMessageAt === null) continue;
    if (c.mail) {
      const m = mailSeen(w, c, c.mail, t, usage);
      if (m) out.push(m);
      continue;
    }
    const u = usage.get(c.usageKey) ?? null;
    const there = u ? Math.max(u.at, u.lastVisit ?? 0) : null;
    const read = Math.max(c.lastOwn ?? 0, there ?? 0, w.logStart);
    let unread = 0;
    let mentions = 0;
    let wildcards = 0;
    const dismissed = c.dismissals?.find(at => at <= t) ?? 0;
    let pushedUnread = false;
    let level: P.TriageDecision | null = null;
    // A fresh unread Sound takes precedence over quieter follow-ups, as in Attention.input.
    let alerted = false;
    let told: (typeof c.incoming)[number] | null = null;
    for (let i = c.incoming.length - 1; i >= 0 && c.incoming[i].ts > read; i--) {
      const line = c.incoming[i];
      const early = line.initial && t < line.initial.until ? line.initial : null;
      const m = early ? { ...line, ...early, pushed: inTier(early.level) } : line;
      unread++;
      if (m.mention) mentions++;
      if (m.wildcard) wildcards++;
      const triaged = m.triagedAt == null || m.triagedAt <= t;
      if (m.pushed && triaged) pushedUnread = true;
      if (m.pushed && triaged && m.ts > dismissed) {
        told ??= m;
        if (!alerted && m.level === 'push' && t - m.ts <= PIN_FOR && (m.alertAt === undefined || (m.alertAt !== null && m.alertAt <= t))) {
          told = m;
          alerted = true;
        }
      }
      // The newest one triage decided on by moment `t`, with your vote only once you had cast it.
      if (!level && m.level && triaged) level = m.vote && m.votedAt != null && m.votedAt <= t ? m.vote : m.level;
    }
    if (!c.listed && ((!mentions && !pushedUnread) || c.muted)) continue;
    const turn = c.state.turn?.addressed != null ? c.state.turn : null;
    const downtimeMs = turn && w.gaps?.length ? overlapMs(w.gaps, turn.addressed!, t) : 0;
    const author = turn?.authorKey ? sumTallies([...(w.tallies.get(turn.authorKey)?.values() ?? [])], t) : null;
    const bond = chatBondAt(c.shape, c.peers, w.bonds, t);
    out.push({
      conv: c,
      lastThere: there,
      ...(bond > 0 ? { bond } : {}),
      input: {
        now: t,
        shape: c.shape,
        members: c.members,
        lastMessageAt: c.lastMessageAt,
        state: c.state,
        author,
        authorName: null,
        unread,
        mentions,
        wildcards,
        // A swipe removes the notification bonus and pin, leaving unread counts intact.
        pinged: told && (told.level === 'push' || told.level === 'quiet') ? 'a push' : null,
        alerted,
        // Only use the estimate visible at this moment. No lookup in today's evidence.
        affinity: told?.value?.preference ?? 0,
        importance: told?.value ? inboxImportance(told.value, t - told.ts) : told?.score ?? null,
        ...(told?.valueEndorsed && told.valueEndorsed > 0 ? { valueEndorsed: told.valueEndorsed } : {}),
        muted: c.muted,
        usage: u,
        level,
        votes: votesAt(w.votes.get(c.id), t),
        owedTable: w.owedTable ?? null,
        needsModel: w.needsModel ?? null,
        turnMessages: turn ? c.turnFacts : null,
        ...(downtimeMs > 0 ? { downtimeMs } : {}),
      },
    });
  }
  return out;
}

/** Conversations that ever mentioned you or had a message pushed: read a slice of the messages at a time (a generator, so the hub can pause between slices). */
export function* flagged(db: Database, slice = 10_000): Generator<undefined, Set<string>> {
  const out = new Set<string>();
  const max = ((db.query('SELECT MAX(rowid) AS n FROM message').get() as Row).n as number | null) ?? 0;
  const q = db.query(
    `SELECT DISTINCT m.conversation_id AS id FROM message m LEFT JOIN triage t ON t.message_id = m.id WHERE m.rowid > ? AND m.rowid <= ? AND (m.mentions_self = 1 OR t.decision IN ('push', 'quiet', 'digest'))`,
  );
  for (let a = 0; a < max; a += slice) {
    for (const r of q.all(a, a + slice) as Row[]) out.add(r.id);
    yield;
  }
  return out;
}

/**
 * The candidates and the log, ready to fold. `mutedOf` says where a conversation's mute comes from now (triage's
 * effective level), or null. Stays from `since` on. `flaggedIds` (from `flagged`) saves reading every message here.
 */
export function loadWorld(db: Database, mutedOf: (id: string, shape: string) => string | null, since = 0, flaggedIds?: Set<string>, o: WorldOptions = {}): World {
  const self = new Set((db.query(`SELECT * FROM ${SELF_SQL}`).all() as Row[]).map((r) => Object.values(r)[0] as string));
  const selfPerson = (db.query('SELECT id FROM person WHERE is_self = 1').get() as Row | null)?.id ?? null;
  const peerOf = new Map<string, string>();
  const dmsOf = new Map<string, string[]>();
  for (const r of db
    .query(
      `SELECT c.id, i.person_id FROM conversation c JOIN participant pa ON pa.conversation_id = c.id JOIN identity i ON i.id = pa.identity_id
       LEFT JOIN person p ON p.id = i.person_id WHERE c.shape = 'direct' AND i.person_id IS NOT NULL AND COALESCE(p.is_self, 0) = 0 AND i.id NOT IN ${SELF_SQL}`,
    )
    .all() as Row[]) {
    if (peerOf.has(r.id)) continue;
    peerOf.set(r.id, r.person_id);
    dmsOf.set(r.person_id, [...(dmsOf.get(r.person_id) ?? []), r.id]);
  }
  const peersByConv = new Map<string, string[]>();
  for (const r of db
    .query(
      `SELECT c.id, COALESCE(i.person_id, pa.identity_id) AS k FROM conversation c JOIN participant pa ON pa.conversation_id = c.id
       JOIN identity i ON i.id = pa.identity_id LEFT JOIN person p ON p.id = i.person_id
       WHERE c.shape IN ('direct', 'group') AND i.is_bot = 0 AND COALESCE(p.is_self, 0) = 0 AND i.id NOT IN ${SELF_SQL}`,
    )
    .all() as Row[]) {
    let list = peersByConv.get(r.id);
    if (!list) peersByConv.set(r.id, (list = []));
    list.push(r.k);
  }
  // Candidates: what the inbox always lists, and anything that ever mentioned you or was pushed.
  const convs = new Map<string, Conv>();
  const extra = flaggedIds
    ? `c.id IN (SELECT value FROM json_each(?))`
    : `c.id IN (SELECT conversation_id FROM message WHERE mentions_self = 1)
          OR c.id IN (SELECT m.conversation_id FROM triage t JOIN message m ON m.id = t.message_id WHERE t.decision IN ('push', 'quiet', 'digest'))`;
  for (const r of db
    .query(`SELECT c.id, c.shape, ${LISTED} AS listed, (SELECT COUNT(*) FROM participant WHERE conversation_id = c.id) AS members FROM conversation c WHERE ${LISTED} OR ${extra}`)
    .all(...(flaggedIds ? [JSON.stringify([...flaggedIds])] : [])) as Row[]) {
    const peer = peerOf.get(r.id);
    const peers = peersByConv.get(r.id);
    convs.set(r.id, {
      id: r.id,
      shape: r.shape,
      members: r.members,
      listed: !!r.listed,
      usageKey: r.shape === 'direct' && peer ? `person:${peer}` : `conversation:${r.id}`,
      muted: mutedOf(r.id, r.shape),
      state: freshState(),
      lastMessageAt: null,
      incoming: [],
      lastOwn: null,
      turnFacts: [],
      ...(peers?.length ? { peers } : {}),
    });
  }
  const bonds = o.bonds ? mergeBonds(db, o.bonds) : undefined;
  const mail = o.mail && hasMail(db) ? loadMail(db, convs) : null;
  // Historical mail visits before mail/routes.ts logged `visit.sent`: recover replies sent during or within 30 min of the stay.
  const mailSent = new Map<string, number[]>();
  if (mail) {
    for (const r of db.query(`SELECT thread_id, received_at FROM mail_message WHERE addressed = 'self' AND draft = 0 AND received_at >= ?`).all(since) as { thread_id: string; received_at: number }[]) {
      let list = mailSent.get(r.thread_id);
      if (!list) mailSent.set(r.thread_id, (list = []));
      list.push(r.received_at);
    }
  }
  const stays: Stay[] = [];
  for (const v of db
    .query(
      `SELECT id, start_at, end_at, active, source, rank,
              ${hasColumn(db, 'visit', 'observations') ? "json_extract(observations, '$.search')" : 'NULL'} AS search, ${hasColumn(db, 'visit', 'shadow_rank') ? 'shadow_rank' : 'NULL AS shadow_rank'}, sent, view, conversation_id, person_id FROM visit
       WHERE (view IN ('conversation', 'person') OR (? AND view = 'mail' AND conversation_id IS NOT NULL)) AND start_at >= ? ORDER BY start_at`,
    )
    .all(mail ? 1 : 0, since) as Row[]) {
    // A mail thread's: from the Mail page or an inbox row (a `conversation` stay with its id, before 2026-11-20).
    if (v.conversation_id?.startsWith('mth_')) {
      if (!mail) continue;
      const sent = v.sent > 0 || (mailSent.get(v.conversation_id)?.some((ts) => ts >= v.start_at && ts <= v.end_at + 30 * 60_000) ?? false) ? Math.max(1, v.sent) : 0;
      stays.push({ id: v.id, start: v.start_at, end: v.end_at, active: v.active, source: v.source, rank: v.rank, shadowRank: v.shadow_rank, sent, key: `mail:${v.conversation_id}`, targets: [v.conversation_id] });
      continue;
    }
    if (v.view === 'mail') continue;
    const c = v.conversation_id ? convs.get(v.conversation_id) : null;
    const person = v.view === 'person' ? v.person_id : c?.shape === 'direct' ? peerOf.get(c.id) : null;
    const key = person ? `person:${person}` : `conversation:${v.conversation_id}`;
    const targets = v.view === 'person' ? (dmsOf.get(v.person_id) ?? []) : v.conversation_id ? [v.conversation_id] : [];
    stays.push({ id: v.id, start: v.start_at, end: v.end_at, active: v.active, source: v.source, rank: v.rank, shadowRank: v.shadow_rank, sent: v.sent, ...(v.search ? { search: JSON.parse(v.search) } : {}), key, targets });
  }
  const votes = new Map<string, { at: number; dir: number }[]>();
  for (const r of db
    .query(`SELECT m.conversation_id AS cid, t.decision, t.feedback, t.feedback_at AS at FROM triage t JOIN message m ON m.id = t.message_id WHERE t.feedback IS NOT NULL AND t.feedback_at IS NOT NULL`)
    .all() as Row[]) {
    if (!convs.has(r.cid)) continue;
    votes.set(r.cid, [...(votes.get(r.cid) ?? []), { at: r.at, dir: voteDirection(r.decision, r.feedback) }]);
  }
  const gaps = readHubGaps(db, Math.max(0, since), Number.MAX_SAFE_INTEGER);
  return { convs, stays, logStart: stays[0]?.start ?? Infinity, tallies: new Map(), self, selfPerson, votes, ...(bonds ? { bonds } : {}), ...(gaps.length ? { gaps } : {}), ...(mail ?? {}) };
}

/** What loadWorld can be asked for besides chats. */
interface WorldOptions {
  /** Mail threads from a person as candidates too. */
  mail?: boolean;
  /** The people graph's closeness by identity (closeness.ts `byIdentity`), for chat `bond` and mail's `mailBond`. */
  bonds?: Record<string, number[]> | null;
}

const hasMail = (db: Database) => !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_triage'`).get();

/**
 * Mail threads the one-list inbox may have listed (mail/attention.ts): in Inbox, not muted, on an
 * account not hidden. mailSeen applies the bulk and unknown-sender rules as of each sample.
 */
function loadMail(db: Database, convs: Map<string, Conv>): Pick<World, 'mailTallies' | 'personOf'> {
  const lc = (x: string | null) => (x ?? '').trim().toLowerCase();
  const history = new Map<string, NonNullable<MailConv['history']>>();
  if (hasColumn(db, 'mail_class_history', 'at')) {
    for (const row of db.query('SELECT * FROM mail_class_history ORDER BY thread_id DESC, at DESC').iterate() as Iterable<Row>) {
      if (!history.has(row.thread_id)) history.set(row.thread_id, []);
      history.get(row.thread_id)!.push({ at: row.at, class: row.class, unknown: !!row.unknown });
    }
  }
  // Before history existed, the last override still had a timestamp. Recover the earlier
  // classification from the most recent decision made before it, when the facts survive.
  const legacy = new Map<string, { at: number; class: string; unknown: boolean }>();
  if (hasColumn(db, 'mail_override', 'at')) {
    const overrides = db.query(`WITH changes(thread_id, at) AS (
        SELECT key, at FROM mail_override WHERE scope = 'thread'
        UNION ALL SELECT m.thread_id, o.at FROM mail_override o JOIN mail_message m ON m.from_addr = o.key
          WHERE o.scope = 'sender' AND m.addressed != 'self' AND m.draft = 0
      ) SELECT thread_id, MAX(at) AS at FROM changes GROUP BY thread_id`);
    const prior = db.query<Row, [string, number]>(`SELECT json_extract(facts, '$.bot') AS bot, json_extract(facts, '$.known') AS known
      FROM mail_triage WHERE thread_id = ? AND created_at < ? AND json_valid(facts)
      ORDER BY created_at DESC, message_id DESC LIMIT 1`);
    for (const r of overrides.iterate() as Iterable<Row>) {
      if (history.has(r.thread_id)) continue;
      const old = prior.get(r.thread_id, r.at);
      if (old?.bot != null) legacy.set(r.thread_id, { at: r.at, class: old.bot ? 'bulk' : 'personal', unknown: !old.bot && old.known === 0 });
    }
  }
  for (const r of db
    .query(
      `SELECT t.id, t.class, t.participants, t.flagged, a.kind, COALESCE(f.unknown, 0) AS unknown, a.address
       FROM mail_thread t JOIN mail_account a ON a.id = t.account_id LEFT JOIN mail_feature f ON f.thread_id = t.id
       WHERE t.class IN ('personal', 'bulk') AND t.muted = 0 AND a.hidden = 0 AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')`,
    )
    .all() as Row[]) {
    const old = legacy.get(r.id);
    if (old) history.set(r.id, [{ at: old.at, class: r.class, unknown: !!r.unknown }, { ...old, at: 0 }]);
    const selfAddr = new Set([lc(r.address)]);
    let parts: { e?: string }[] = [];
    try {
      parts = JSON.parse(r.participants);
    } catch {}
    const otherAddrs = parts.map((p) => lc(p.e ?? null)).filter((e) => e && !selfAddr.has(e));
    const others = otherAddrs.length;
    convs.set(r.id, {
      id: r.id,
      shape: others <= 1 ? 'direct' : 'group',
      members: others <= 1 ? 2 : others + 1,
      listed: false,
      usageKey: `mail:${r.id}`,
      muted: null,
      state: freshState(),
      lastMessageAt: null,
      incoming: [],
      lastOwn: null,
      turnFacts: [],
      mail: { account: r.kind, class: r.class, history: history.get(r.id), unknown: !!r.unknown, flagged: !!r.flagged, mine: new Set(), addressed: null, from: null, participants: otherAddrs },
    });
  }
  const personOf = new Map<string, string>();
  for (const r of db.query(`SELECT native_id, person_id FROM identity WHERE network = 'email' AND person_id IS NOT NULL`).all() as Row[]) personOf.set(lc(r.native_id), r.person_id);
  return { mailTallies: new Map(), personOf };
}

const inTier = (level: P.TriageDecision | null) => level === 'push' || level === 'quiet' || level === 'digest';

function initialInputs(raw: string) {
  const input: RankingInputs & { until: number } = JSON.parse(raw);
  input.value = storedValue(input.value);
  return input;
}

function chatFold(db: Database) {
  const optional = (column: string) => hasColumn(db, 'triage', column) ? 't.' + column : 'NULL';
  return `
  SELECT m.id, m.ts, m.conversation_id AS cid, m.author_id, m.mentions_self, m.mentions_all, m.kind, m.deleted, i.is_bot, i.person_id,
         r.author_id AS reply_author,
         EXISTS (SELECT 1 FROM reaction x WHERE x.message_id = m.id AND x.identity_id IN ${SELF_SQL}) AS reacted,
         t.decision IN ('push', 'quiet', 'digest') AS pushed, json_extract(t.facts, '$.question') AS question,
         t.decision, COALESCE(t.loud / 100.0, t.score) AS score, ${optional('alert_at')} AS alert_at, t.created_at AS triaged_at,
         CASE WHEN m.ts >= ?1 THEN ${optional('value_json')} END AS value_json,
         ${optional('initial_json')} AS initial_json,
         CASE WHEN m.ts >= ?1 AND t.decision IN ('push', 'quiet', 'digest') THEN json_extract(t.loud_view, '$.shadowVal.endorsedMin') END AS value_endorsed,
         t.feedback, t.feedback_at, ${FACTS_SQL}
  FROM message m INDEXED BY message_ts LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN message r ON r.id = m.reply_to_id LEFT JOIN triage t ON t.message_id = m.id
  WHERE m.conversation_id IN (SELECT value FROM json_each(?)) ORDER BY m.ts, m.rowid`;
}

const MAIL_FOLD = `
  SELECT m.id, m.thread_id AS cid, m.received_at AS ts, lower(trim(m.from_addr)) AS author, m.addressed, m.in_reply_to, m.message_id_hdr, m.class,
         json_array_length(m.to_json) AS to_count,
         mt.decision, mt.level, mt.score, mt.created_at AS triaged_at, CASE WHEN m.received_at >= ?1 THEN json_extract(mt.loud_view, '$.messageValue') END AS value_json,
         CASE WHEN m.received_at >= ?1 AND mt.loud_view IS NOT NULL THEN json_extract(mt.loud_view, '$.shadowVal.endorsedMin') END AS value_endorsed,
         mt.delivered, mt.feedback, mt.feedback_at, mt.alert_mark, mt.facts LIKE '%"question":true%' AS question
  FROM mail_message m LEFT JOIN mail_triage mt ON mt.message_id = m.id
  WHERE m.thread_id IN (SELECT value FROM json_each(?)) AND m.draft = 0 ORDER BY m.received_at, m.id`;

/**
 * Fold every candidate's messages in time order, stopping at each moment in `at` (ascending) to call `visit` with
 * the world as it was then. `step` does about `maxMs` of it and says whether it is done, so the hub can run it
 * between other work. It reads through one query from start to end, in time order straight off the `message_ts`
 * index so nothing has to be sorted first: in the hub, give it a connection of its own (read-only), which then
 * reads one snapshot of the database without holding up anything else.
 */
export class Rebuild {
  private rows: Iterator<Row>;
  /** Mail's messages, merged in by time; the next of each stream waiting. */
  private mailRows: Iterator<Row> | null = null;
  private chatHead: Row | null | undefined = undefined;
  private mailHead: Row | null | undefined = undefined;
  // Refinements arrive out of message order. Only drop → tier changes add to the decayed tally.
  private upgrades: { until: number; state: ConvState; id: string; ts: number }[] = [];
  private next = 0;
  private done = false;

  constructor(
    db: Database,
    private w: World,
    private at: number[],
    private visit: (t: number, w: World) => void,
  ) {
    const chats = [...w.convs.values()].filter((c) => !c.mail).map((c) => c.id);
    const mails = [...w.convs.values()].filter((c) => c.mail).map((c) => c.id);
    const sinceLog = Number.isFinite(w.logStart) ? w.logStart : Number.MAX_SAFE_INTEGER;
    for (const c of w.convs.values()) delete c.dismissals;
    for (const r of db.query(`SELECT conversation_id AS cid, dismissed_at AS at FROM notification
        WHERE dismissed_at >= ? ORDER BY dismissed_at DESC`).iterate(sinceLog) as Iterable<{ cid: string; at: number }>) {
      const c = w.convs.get(r.cid);
      if (c) (c.dismissals ??= []).push(r.at);
    }
    this.rows = (db.query(chatFold(db)).iterate(sinceLog, JSON.stringify(chats)) as IterableIterator<Row>)[Symbol.iterator]();
    if (mails.length) this.mailRows = (db.query(MAIL_FOLD).iterate(sinceLog, JSON.stringify(mails)) as IterableIterator<Row>)[Symbol.iterator]();
  }

  /** The next message of either stream, the earlier first; null when both are done. */
  private take(): { r: Row; mail: boolean } | null {
    if (this.chatHead === undefined) this.chatHead = this.rows.next().value ?? null;
    if (this.mailHead === undefined) this.mailHead = this.mailRows?.next().value ?? null;
    const c = this.chatHead;
    const m = this.mailHead;
    if (!c && !m) return null;
    if (c && (!m || c.ts <= m.ts)) {
      this.chatHead = undefined;
      return { r: c, mail: false };
    }
    this.mailHead = undefined;
    return { r: m!, mail: true };
  }

  /** One mail message, as MailAttention.fold folds it. */
  private foldMail(r: Row) {
    const w = this.w;
    const c = w.convs.get(r.cid)!;
    const m = c.mail!;
    const me = r.addressed === 'self';
    if (me && r.message_id_hdr) m.mine.add(r.message_id_hdr);
    const person = r.author ? (w.personOf?.get(r.author) ?? null) : null;
    const key = person ?? (r.author || null);
    const directTo = r.addressed === 'to' && (c.shape === 'direct' || (r.to_count ?? 1) <= MAIL_DIRECT_TO_MAX);
    foldMessage(
      c.state,
      (k) => {
        const tallies = (w.mailTallies ??= new Map());
        let x = tallies.get(k);
        if (!x) tallies.set(k, (x = new Map()));
        let t = x.get(c.id);
        if (!t) x.set(c.id, (t = emptyTally()));
        return t;
      },
      {
        id: r.id,
        ts: r.ts,
        author: r.author || null,
        authorKey: key,
        mine: me,
        bot: (m.history?.find((v) => v.at <= r.ts)?.class ?? r.class) === 'bulk',
        mentionsMe: directTo,
        repliesToMe: !!r.in_reply_to && m.mine.has(r.in_reply_to),
        question: !!r.question,
        pushed: !!r.delivered,
        ignore: false,
      },
      { shape: c.shape, members: c.members, window: MAIL_WINDOW },
    );
    c.lastMessageAt = Math.max(c.lastMessageAt ?? 0, r.ts);
    if (me) {
      c.lastOwn = Math.max(c.lastOwn ?? 0, r.ts);
      return;
    }
    m.addressed = r.addressed === 'to' || r.addressed === 'cc' ? r.addressed : 'hidden';
    m.from = r.author || null;
    if (r.ts >= w.logStart || (r.decision && (m.unknown || m.history || m.class === 'bulk'))) {
      const level = r.level ?? r.decision;
      c.incoming.push({
        ts: r.ts,
        mention: directTo,
        pushed: !!r.delivered,
        level: level && level !== 'silent' ? level : null,
        value: storedValue(r.value_json),
        score: r.delivered ? (r.score ?? null) : null,
        ...(typeof r.value_endorsed === 'number' && r.value_endorsed > 0 ? { valueEndorsed: r.value_endorsed } : {}),
        ...(typeof r.triaged_at === 'number' ? { triagedAt: r.triaged_at } : {}),
        vote: r.feedback ?? null,
        votedAt: r.feedback_at ?? r.triaged_at ?? null,
        alertMark: r.alert_mark === 1,
      });
    }
  }

  private advance(to: number) {
    while (this.upgrades.length && this.upgrades[this.upgrades.length - 1].until <= to) {
      const u = this.upgrades.pop()!;
      foldLatePush(u.state, u.id, u.ts);
    }
  }

  private sample() {
    const t = this.at[this.next++];
    this.advance(t);
    this.visit(t, this.w);
  }

  step(maxMs = 30): boolean {
    const start = performance.now();
    const w = this.w;
    const mine = (id: string | null, person: string | null) => (!!id && w.self.has(id)) || (!!person && person === w.selfPerson);
    let n = 0;
    while (!this.done && (++n % 256 || performance.now() - start < maxMs)) {
      const it = this.take();
      if (!it) {
        while (this.next < this.at.length) this.sample();
        this.done = true;
        break;
      }
      const r = it.r;
      while (this.next < this.at.length && this.at[this.next] < r.ts) this.sample();
      this.advance(r.ts);
      if (it.mail) {
        this.foldMail(r);
        continue;
      }
      const c = w.convs.get(r.cid)!;
      const me = mine(r.author_id, r.person_id);
      const ignore = !!r.deleted || r.kind === 'system';
      const initial = r.initial_json ? initialInputs(r.initial_json) : undefined;
      const pushed = initial ? inTier(initial.level) : !!r.pushed;
      if (!me && !ignore && initial && !pushed && r.pushed) {
        // Keep the next transition at the tail. The live pool limits refinements to fresh messages.
        let i = this.upgrades.length;
        while (i > 0 && this.upgrades[i - 1].until < initial.until) i--;
        this.upgrades.splice(i, 0, { until: initial.until, state: c.state, id: r.id, ts: r.ts });
      }
      foldMessage(
        c.state,
        (k) => {
          let m = w.tallies.get(k);
          if (!m) w.tallies.set(k, (m = new Map()));
          let t = m.get(c.id);
          if (!t) m.set(c.id, (t = emptyTally()));
          return t;
        },
        {
          id: r.id,
          ts: r.ts,
          author: r.author_id,
          authorKey: r.person_id ?? r.author_id,
          mine: me,
          bot: !!r.is_bot,
          mentionsMe: !!r.mentions_self && !r.mentions_all,
          repliesToMe: mine(r.reply_author, null),
          question: !!r.question,
          pushed,
          ignore,
          reactedByMe: !!r.reacted,
        },
        { shape: c.shape, members: c.members },
      );
      // The open turn's messages, as the hub reads them for the needs-reply model.
      const turn = c.state.turn?.addressed ?? null;
      if (me || turn === null) c.turnFacts.length = 0;
      else if (!ignore) {
        if (c.turnFacts.length && c.turnFacts[0].ts < turn) c.turnFacts = c.turnFacts.filter((f) => f.ts >= turn);
        if (c.turnFacts.length < TURN_FACTS && r.ts <= turn + 2 * 86_400_000)
          c.turnFacts.push({ ts: r.ts, ...factsOf(r as any, (!!r.mentions_self && !r.mentions_all) || mine(r.reply_author, null), r.person_id ?? r.author_id) });
      }
      if (ignore) continue;
      c.lastMessageAt = Math.max(c.lastMessageAt ?? 0, r.ts);
      if (me) c.lastOwn = Math.max(c.lastOwn ?? 0, r.ts);
      else if (r.ts >= w.logStart)
        c.incoming.push({
          ts: r.ts,
          mention: !!r.mentions_self,
          ...(r.mentions_self && r.mentions_all ? { wildcard: true } : {}),
          pushed: !!r.pushed,
          level: r.decision && r.decision !== 'silent' ? r.decision : null,
          value: storedValue(r.value_json),
          ...(initial ? { initial } : {}),
          ...(r.value_json ? { alertAt: r.alert_at } : {}),
          score: r.score ?? null,
          ...(typeof r.value_endorsed === 'number' && r.value_endorsed > 0 ? { valueEndorsed: r.value_endorsed } : {}),
          ...(typeof r.triaged_at === 'number' ? { triagedAt: r.triaged_at } : {}),
          vote: r.feedback ?? null,
          votedAt: r.feedback_at ?? null,
        });
    }
    return this.done;
  }

  /** Stop early: the query is let go. */
  close() {
    this.rows.return?.();
    this.mailRows?.return?.();
    this.done = true;
  }

  run() {
    while (!this.step(1e9));
  }
}

// ------------------------------------------------------------------ moments to learn from

/** What you opened within the horizon after `t`, each with how you first got there and how soon. */
function openedAfter(stays: Stay[], t: number, horizon = HORIZON): Map<string, Opened> {
  const out = new Map<string, Opened>();
  let lo = 0;
  let hi = stays.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (stays[mid].start < t) lo = mid + 1;
    else hi = mid;
  }
  const end = t + horizon;
  for (let i = lo; i < stays.length; i++) {
    const s = stays[i];
    if (s.start > end) break;
    if (!isChoice(s)) continue;
    const buried = s.source === 'search' && s.search?.kind === 'chat' && (s.search.originalRank === null || s.search.originalRank >= 10);
    for (const id of s.targets) if (!out.has(id)) out.set(id, { source: s.source, rank: s.rank, after: s.start - t, ...(buried ? { sought: true } : {}) });
  }
  return out;
}

/** Rows kept per moment besides what was opened: the likeliest by recency, and a sample of the rest standing for all of it. */
export const KEEP_RECENT = 40;
export const KEEP_SAMPLE = 40;

/**
 * Which candidates of one moment to learn from: everything opened within the horizon, the KEEP_RECENT with the
 * latest message or stay (the ones the order has to get right), and KEEP_SAMPLE of the rest, each counting for as
 * many as it stands for. Deterministic for a given moment.
 */
export function sample(seen: Seen[], opened: Map<string, unknown>, t: number): { seen: Seen; weight: number }[] {
  const recent = (s: Seen) => Math.max(s.input.lastMessageAt ?? 0, s.lastThere ?? 0);
  const pos = seen.filter((s) => opened.has(s.conv.id));
  const neg = seen.filter((s) => !opened.has(s.conv.id)).sort((a, b) => recent(b) - recent(a) || (a.conv.id < b.conv.id ? -1 : 1));
  const top = neg.slice(0, KEEP_RECENT);
  const rest = neg.slice(KEEP_RECENT);
  let seed = Math.floor(t) % 2147483647 || 1;
  const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const kept = rest.slice(0, KEEP_SAMPLE);
  const w = kept.length ? rest.length / kept.length : 1;
  return [...pos.map((s) => ({ seen: s, weight: 1 })), ...top.map((s) => ({ seen: s, weight: 1 })), ...kept.map((s) => ({ seen: s, weight: w }))];
}

/**
 * One open as a training moment: the sampled candidates' features, opened within the horizon or not. Null if the
 * inbox did not list it. The replay builds them with a longer `horizon` to try shorter ones (fitRank's `horizon`).
 *
 * When hub downtime overlapped [t, t + horizon], un-opened rows are down-weighted by the observed fraction of the
 * horizon (and censored below 5% coverage) so outages neither teach false-negative open labels nor falsely tighten
 * Laplace posterior uncertainty (`cov`).
 */
export function momentOf(w: World, stay: Stay, t: number, seen = seenAt(w, t), horizon = HORIZON): Moment | null {
  if (!stay.targets.some((id) => seen.some((s) => s.conv.id === id))) return null;
  const opened = openedAfter(w.stays, t, horizon);
  const scored = new Map(seen.map((s) => [s.conv.id, scoreConversation(s.input)]));
  const pos = positions(seen, scored);
  const obs = w.gaps?.length ? observedFraction(w.gaps, t, t + horizon) : 1;
  const rows: Moment['rows'] = [];
  for (const { seen: s, weight } of sample(seen, opened, t)) {
    const open = opened.get(s.conv.id) ?? null;
    if (!open && obs < 0.05) continue;
    const effWeight = open ? weight : weight * obs;
    const chosen = stay.targets.includes(s.conv.id);
    const sc = scored.get(s.conv.id)!;
    rows.push({
      x: s.mail ? mailRankFeatures(s.input, sc, s.mail) : rankFeatures(s.input, sc, s.bond ?? 0),
      weight: effWeight,
      mail: !!s.mail,
      open,
      chosen,
      sent: chosen ? stay.sent > 0 : undefined,
      pos: pos.get(s.conv.id),
    });
  }
  return rows.length ? { at: t, rows } : null;
}

/**
 * Where each candidate stood in the formula's one list (muted last, then by score, then the latest message): what
 * the inbox showed, near enough. The visit log keeps the position of what you opened only.
 */
export function positions(seen: Seen[], scored: Map<string, Scored>): Map<string, number> {
  const muted = (s: Seen) => Number(!!s.input.muted && s.conv.shape !== 'self');
  const order = [...seen].sort(
    (a, b) => muted(a) - muted(b) || scored.get(b.conv.id)!.score - scored.get(a.conv.id)!.score || (b.input.lastMessageAt ?? 0) - (a.input.lastMessageAt ?? 0) || (a.conv.id < b.conv.id ? -1 : 1),
  );
  return new Map(order.map((s, i) => [s.conv.id, i]));
}

/** Where a conversation's mute comes from now, by triage's effective level; notes to self are quiet, not muted. */
export const mutedBy = (triage: Pick<Triage, 'effectiveLevel'>) => (id: string, shape: string) => {
  const eff = triage.effectiveLevel(id);
  const quiet = eff.level === 'none' || eff.level === 'digest';
  return quiet && !(shape === 'self' && !eff.explicit) ? eff.source : null;
};
