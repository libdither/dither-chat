/**
 * Elsewhere (docs/chats.md "Elsewhere", docs/mail.md "What they wrote elsewhere"): what a person says outside your
 * direct chat with them — in group chats, channels, threads, multi-person email threads and public feed posts — scored
 * on one unified relevance scale so their DM promotes what matters and compacts the rest into a clickable summary line.
 *
 * Relevance reuses the same signals as group notifications (loudness.ts, continuation.ts, interact.ts, place_usage):
 * - place intimacy / effective size (`1 / log2(effectiveSize)` for groups & email threads; low baseline for channels/feeds);
 * - conversation likelihood (reply/mention, `continuationScore` from exchange shape, email `To:` size & participation);
 * - reading & posting engagement (`readAffinityOf`, `answerRate`, `share`), damped by unengaged chatter velocity;
 * - notification rules (muted places stay compacted unless directly addressing you).
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { CONTINUATION_HORIZON, Continuations, continuationRecent, continuationScore, type ContinuationFacts } from './continuation.ts';
import { FEED_REASON, feedItemOf, QUIET_VARIANTS } from './feed.ts';
import { chatterScale, intimacyOf, readAffinityOf } from './loudness.ts';
import { AWAITS_MS, excerptOf } from './rungs.ts';
import type { Store } from './store.ts';
import { newestMessages } from './store/shared.ts';
import type { Triage } from './triage.ts';
import { voiceStretches, voiceStretchesInWindow, type VoiceStretch } from './voicetime.ts';

type Row = Record<string, any>;

const SHARED_MS = 90 * 24 * 3_600_000;
/** At most this many chat/feed/voice elsewhere items per timeline page. */
const MAX_PAGE = 200;
/** Shortest completed voice stretch surfaced inline in DMs (filters out accidental 10-second joins). */
const MIN_VOICE_MS = 60_000;
/** Max co-participants named on one voice stretch row. */
const MAX_VOICE_OTHERS = 6;
/** Bounded messages read per conversation when computing historical continuation outside the live 4-day fold. */
const HIST_CONT_LIMIT = 600;

/** Relevance cutoffs for the three progressive tiers (`relevant`, `active`, `all`). */
const RELEVANT_CUT = 0.45;
const ACTIVE_CUT = 0.22;
/** Continuation score at which an unanswered group message counts as waiting on you (matches continuation.ts FULL). */
const AWAITS_CONT = 0.55;

const TIER_RANK: Record<P.ElsewhereTier, number> = { relevant: 1, active: 2, all: 3 };

// ------------------------------------------------------------------ pure relevance scorer

interface ElsewhereScoreInput {
  placeKind: 'conversation' | 'mail-thread' | 'feed';
  /** 'group' | 'channel' | 'thread' for conversations; 'thread' for mail; 'feed' | 'posts' | 'follow' for feeds. */
  shape: string;
  /** Listed members (chat group) or participants (mail thread). */
  members?: number;
  /** 14-day distinct non-self active speakers (interact.ts chatter). */
  activeSpeakers?: number;
  /** Decayed total messages (interact.ts chatter.total). */
  historyTotal?: number;
  /** Trailing messages/day of others (interact.ts chatter.msgsPerDay). */
  msgsPerDay?: number;
  /** Your decayed share of messages (0..1, interact.ts chatter.share). */
  share?: number;
  /** Opening answer habit (0..1, interact.ts answerRate). */
  answerRate?: number;
  /** Reading engagement (0..1, loudness.ts readAffinityOf). */
  readAffinity?: number;
  replyToMe?: boolean;
  mentionsMe?: boolean;
  /** Email: you are in To: (not just Cc:), and how many non-self To recipients there are. */
  emailTo?: boolean;
  emailToCount?: number;
  /** Email: you have written in this thread. */
  emailTookPart?: boolean;
  /** Explicit reply to someone else's message outside your exchange. */
  replyElsewhere?: boolean;
  /** Continuation probability (0..1) from continuation.ts when available. */
  continuation?: number | null;
  /** Fallback engagement signal when no chatter/readAffinity exists: you wrote there in the last 90 days. */
  wroteRecently?: boolean;
  /** Notification rule: 'mute' | 'all' | 'list' | null. */
  rule?: 'mute' | 'all' | 'list' | null;
  /** Feed: a post you explicitly follow (`variant = 'follow'`). */
  followedPost?: boolean;
  /** Feed notification type (`like`, `reply`, `mention`, `quote`, ...). */
  feedType?: P.FeedItemType | null;
}

interface ElsewhereScore {
  relevance: number;
  tier: P.ElsewhereTier;
  why: P.ElsewhereWhy;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Unified relevance score (0..1) and promotion tier for one message/event elsewhere. Pure, so both hub queries and
 * unit tests run the exact same formula for chat groups, channels, multi-person email threads and public feed posts.
 */
export function scoreElsewhere(i: ElsewhereScoreInput): ElsewhereScore {
  const direct = !!i.replyToMe || !!i.mentionsMe;

  // 1. Place intimacy / effective size (1 / log2(effectiveSize)).
  const intimacy =
    i.placeKind === 'mail-thread'
      ? 1 / Math.log2(Math.max(2, i.members ?? 3))
      : i.placeKind === 'feed'
        ? i.followedPost
          ? 0.5
          : 0.05
        : intimacyOf(i.shape, i.members, i.activeSpeakers, i.historyTotal ?? 0);

  // 2. Conversation likelihood: how likely this specific message is an exchange with you.
  let convProb = 0;
  if (direct) {
    convProb = 1;
  } else if (i.placeKind === 'conversation') {
    if (i.continuation != null) convProb = continuationRecent(i.continuation);
  } else if (i.placeKind === 'mail-thread') {
    const toFactor = i.emailTo ? 1 / Math.log2(Math.max(2, (i.emailToCount ?? 1) + 1)) : 0;
    const raw = toFactor + (i.emailTookPart && !i.replyElsewhere ? 0.25 : 0);
    convProb = clamp01(i.replyElsewhere ? raw * 0.35 : raw);
  } else if (i.placeKind === 'feed') {
    if (i.feedType === 'reply' || i.feedType === 'mention' || i.feedType === 'quote') convProb = 0.85;
    else if (i.followedPost) convProb = 0.55;
  }

  // 3. Place engagement vs. unengaged chatter velocity (same damping shape as loudness.ts wantPrior).
  const chatter = chatterScale(i.msgsPerDay ?? 0);
  const engaged = Math.min(1, Math.max((i.share ?? 0) * 3, i.readAffinity ?? 0, (i.answerRate ?? 0) * 1.5, i.wroteRecently ? 0.25 : 0));
  const noise = chatter * (1 - engaged);

  let placeScore: number;
  if (i.placeKind === 'conversation') {
    placeScore =
      i.shape === 'group'
        ? 0.08 + 0.62 * intimacy + 0.24 * engaged * (0.4 + 0.6 * intimacy) - 0.3 * noise * (1 - 0.5 * intimacy)
        : 0.05 + 0.34 * engaged - 0.15 * noise;
  } else if (i.placeKind === 'mail-thread') {
    placeScore = 0.08 + 0.56 * intimacy + 0.22 * (i.emailTookPart ? 1 : 0) + 0.15 * (i.readAffinity ?? 0);
  } else {
    placeScore = i.followedPost ? 0.45 : 0.08 + 0.16 * (i.readAffinity ?? 0);
  }

  if (i.rule === 'all') placeScore = Math.max(placeScore, 0.72);
  else if (i.rule === 'mute') placeScore *= 0.15;

  let relevance = clamp01(Math.max(placeScore, convProb > 0 ? 0.15 + 0.85 * convProb : 0));
  // A muted place stays compacted unless it directly replies to or mentions you.
  if (i.rule === 'mute' && !direct) relevance = Math.min(relevance, 0.2);

  const tier: P.ElsewhereTier = direct || relevance >= RELEVANT_CUT ? 'relevant' : relevance >= ACTIVE_CUT ? 'active' : 'all';

  let why: P.ElsewhereWhy;
  if (i.replyToMe) why = 'reply';
  else if (i.mentionsMe) why = 'mention';
  else if (convProb >= 0.35) why = 'continuation';
  else if (i.placeKind === 'feed') why = 'post';
  else if (tier === 'relevant' && intimacy >= 0.45) why = 'intimate';
  else if (tier === 'active' || engaged >= 0.25) why = 'engaged';
  else why = 'other';

  return { relevance: round3(relevance), tier, why };
}

// ------------------------------------------------------------------ hub queries

const ids = (store: Store, sql: string, ...args: unknown[]) => (store.db.query(sql).all(...(args as any[])) as Row[]).map((r) => r.id as string);

function parseJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Human-readable title and excerpt for a feed / posts / follow conversation item. */
function feedMeta(c: { network: P.Network; variant: string; name: string | null }, body: string | null, extra: Record<string, unknown> | null): { title: string; space?: string; excerpt?: string; feedType: P.FeedItemType | null } {
  const net = NETWORK_META[c.network]?.name ?? c.network;
  const feed = feedItemOf(extra);
  const post = (extra?.post && typeof extra.post === 'object' ? extra.post : null) as P.PostFact | null;

  let title: string;
  let space: string | undefined;
  if (c.variant === 'follow') {
    title = c.name || `${net} thread`;
    space = net;
  } else if (c.variant === 'feed') {
    title = `${net} notifications`;
  } else {
    const sub = typeof post?.place?.name === 'string' && post.place.name.trim() ? post.place.name.trim() : null;
    if (sub) {
      title = sub;
      space = net;
    } else {
      title = `${net} posts`;
    }
  }

  let excerpt = excerptOf(body);
  if (!excerpt && feed) {
    const snippet = excerptOf(feed.theirs?.text ?? feed.post?.text ?? feed.post?.title);
    const reason = FEED_REASON[feed.type] ?? 'activity';
    excerpt = snippet ? `${reason}: ${snippet}` : reason;
  }
  if (!excerpt && post) {
    excerpt = excerptOf(post.title ? (post.text ? `${post.title} — ${post.text}` : post.title) : post.text);
  }
  return { title, ...(space ? { space } : {}), ...(excerpt ? { excerpt } : {}), feedType: feed?.type ?? null };
}

/**
 * Historical continuation fallback for conversations outside the live 4-day ContinuationLog: folds `Continuations`
 * over a bounded slice around the window only for conversations where you wrote near the window.
 */
function historicalContinuations(store: Store, convId: string, self: Set<string>, minTs: number, maxTs: number): Map<string, ContinuationFacts> {
  const out = new Map<string, ContinuationFacts>();
  const rows = store.db
    .query(
      `SELECT m.id, m.author_id, COALESCE(i.person_id, m.author_id) AS author, m.ts, m.reply_to_id, m.mentions_self, m.mentions_all,
              rtrim(COALESCE(m.body, ''), ' ' || char(9) || char(10) || char(13)) LIKE '%?' AS q
       FROM message m LEFT JOIN identity i ON i.id = m.author_id
       WHERE m.conversation_id = ? AND m.deleted = 0 AND m.kind != 'system' AND m.ts >= ? AND m.ts <= ?
       ORDER BY m.ts DESC, m.id DESC LIMIT ?`,
    )
    .all(convId, Math.max(0, minTs - CONTINUATION_HORIZON), maxTs, HIST_CONT_LIMIT) as Row[];
  rows.reverse();
  const fold = new Continuations();
  for (const r of rows) {
    const mine = !!r.author_id && self.has(r.author_id);
    const f = fold.see({
      id: r.id,
      author: r.author ?? null,
      ts: r.ts,
      replyTo: r.reply_to_id ?? null,
      mine,
      question: mine && !!r.q,
      mentionsSelf: !!r.mentions_self && !r.mentions_all,
    });
    if (f) out.set(r.id, f);
  }
  return out;
}

interface ElsewhereOpts {
  triage?: Triage;
  now?: number;
  limit?: number;
}

interface SharedOwnCache {
  at: number;
  maxRowid: number;
  mineKey: string;
  byConv: Map<string, number>;
}
const SHARED_OWN_CACHE = new WeakMap<Store, SharedOwnCache>();

/**
 * Latest self-authored message timestamp per conversation over the last 90 days, incrementally maintained past
 * `maxRowid` so repeated DM loads avoid full-scanning 90 days of self-authored messages and per-message `wroteAfter` queries.
 */
function ownLastByConv(store: Store, mine: string[], now: number): Map<string, number> {
  if (!mine.length) return new Map();
  const mineJson = JSON.stringify(mine);
  const curMax = Number(((store.db.query('SELECT COALESCE(MAX(rowid), 0) AS r FROM message').get() as Row | null)?.r) ?? 0);
  const cached = SHARED_OWN_CACHE.get(store);
  if (cached && cached.mineKey === mineJson && curMax >= cached.maxRowid && Math.abs(now - cached.at) <= 60 * 60_000) {
    if (curMax > cached.maxRowid) {
      const delta = store.db
        .query(`SELECT conversation_id AS id, MAX(ts) AS ts FROM message WHERE rowid > ? AND author_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`)
        .all(cached.maxRowid, mineJson) as Row[];
      for (const r of delta) {
        const prev = cached.byConv.get(r.id as string);
        if (prev === undefined || (r.ts as number) > prev) cached.byConv.set(r.id as string, r.ts as number);
      }
      cached.maxRowid = curMax;
    }
    return cached.byConv;
  }
  const byConv = new Map<string, number>();
  const rows = store.db
    .query(`SELECT conversation_id AS id, MAX(ts) AS ts FROM message WHERE author_id IN (SELECT value FROM json_each(?)) AND ts >= ? GROUP BY conversation_id`)
    .all(mineJson, now - SHARED_MS) as Row[];
  for (const r of rows) byConv.set(r.id as string, r.ts as number);
  SHARED_OWN_CACHE.set(store, { at: now, maxRowid: curMax, mineKey: mineJson, byConv });
  return byConv;
}

/**
 * Completed stretches this person spent in voice channels ending in `[lo, hi)`, when passive adversarial voice logging
 * is on. Open (live) stretches are excluded because `ElsewhereVoice` shows live membership at the bottom of the DM.
 */
function voiceElsewhere(
  store: Store,
  personId: string,
  their: string[],
  self: Set<string>,
  lo: number,
  hi: number,
  now: number,
  opts: ElsewhereOpts,
): P.ElsewhereView[] {
  const ret = store.retention();
  if (!ret.adversarial || !ret.voice) return [];
  const raw = voiceStretches(store.db, now, lo, their).filter(
    (s) => !s.open && s.to >= lo && s.to < hi && s.to - s.from >= MIN_VOICE_MS,
  );
  if (!raw.length) return [];

  // Dedupe identical (channel, start) pairs if a person has multiple logged identities.
  const byKey = new Map<string, VoiceStretch>();
  for (const s of raw) {
    const k = `${s.conversationId}:${s.from}`;
    const prev = byKey.get(k);
    if (!prev || s.to > prev.to) byKey.set(k, s);
  }
  const stretches = [...byKey.values()];

  const convIds = new Set(stretches.map((s) => s.conversationId));
  const convMap = new Map<string, { network: P.Network; name: string | null }>();
  for (const r of store.db
    .query(`SELECT id, network, name FROM conversation WHERE id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...convIds])) as Row[]) {
    convMap.set(r.id as string, { network: r.network as P.Network, name: r.name as string | null });
  }
  const visible = stretches.filter((s) => convMap.has(s.conversationId));
  if (!visible.length) return [];

  const visibleConvs = new Set(visible.map((s) => s.conversationId));
  const minFrom = Math.min(...visible.map((s) => s.from));
  const maxTo = Math.max(...visible.map((s) => s.to));
  const overlapping = voiceStretchesInWindow(store.db, now, minFrom, maxTo, visibleConvs);
  const byConv = new Map<string, VoiceStretch[]>();
  for (const s of overlapping) {
    let list = byConv.get(s.conversationId);
    if (!list) byConv.set(s.conversationId, (list = []));
    list.push(s);
  }

  const theirSet = new Set(their);
  const neededIds = new Set<string>();
  const perStretch = visible.map((s) => {
    const minOverlap = Math.min(MIN_VOICE_MS, Math.max(1, Math.floor((s.to - s.from) / 2)));
    let withYou = false;
    const peerMs = new Map<string, number>();
    for (const o of byConv.get(s.conversationId) ?? []) {
      if (theirSet.has(o.identityId)) continue;
      const ov = Math.min(s.to, o.to) - Math.max(s.from, o.from);
      if (ov < minOverlap) continue;
      if (self.has(o.identityId)) {
        withYou = true;
      } else {
        peerMs.set(o.identityId, (peerMs.get(o.identityId) ?? 0) + ov);
        neededIds.add(o.identityId);
      }
    }
    return { s, withYou, peerMs };
  });

  const identMap = new Map<string, { personId: string | null; name: string }>();
  if (neededIds.size) {
    for (const r of store.db
      .query(
        `SELECT i.id, i.person_id, COALESCE(p.name, i.display_name, i.handle, 'Someone') AS name
         FROM identity i LEFT JOIN person p ON p.id = i.person_id
         WHERE i.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...neededIds])) as Row[]) {
      identMap.set(r.id as string, { personId: (r.person_id as string | null) ?? null, name: r.name as string });
    }
  }

  const labelCache = new Map<string, { title: string; space?: string }>();
  const labelOf = (cid: string) => {
    let hit = labelCache.get(cid);
    if (!hit) {
      const conv = convMap.get(cid)!;
      const rawLabel = store.placeLabel(cid) ?? (conv.name || 'Voice channel');
      const at = rawLabel.lastIndexOf(' · ');
      hit = at > 0 ? { title: rawLabel.slice(0, at), space: rawLabel.slice(at + 3) } : { title: rawLabel };
      labelCache.set(cid, hit);
    }
    return hit;
  };

  const out: P.ElsewhereView[] = [];
  for (const { s, withYou, peerMs } of perStretch) {
    const conv = convMap.get(s.conversationId)!;
    const { title, space } = labelOf(s.conversationId);
    const byPerson = new Map<string, { name: string; ms: number }>();
    for (const [iid, ms] of peerMs) {
      const info = identMap.get(iid);
      if (!info || info.personId === personId) continue;
      const key = info.personId ?? iid;
      const prev = byPerson.get(key);
      if (prev) prev.ms += ms;
      else byPerson.set(key, { name: info.name, ms });
    }
    const sortedOthers = [...byPerson.values()]
      .sort((a, b) => b.ms - a.ms || a.name.localeCompare(b.name))
      .map((x) => x.name);
    const others = (withYou ? ['You', ...sortedOthers] : sortedOthers).slice(0, MAX_VOICE_OTHERS);

    const eff = opts.triage?.effectiveLevel(s.conversationId);
    const rule = eff?.level === 'none' ? 'mute' : eff?.level === 'all' ? 'all' : null;
    let tier: P.ElsewhereTier;
    let relevance: number;
    if (rule === 'mute') {
      tier = 'all';
      relevance = 0.1;
    } else if (withYou) {
      tier = 'relevant';
      relevance = 0.65;
    } else if (rule === 'all') {
      tier = 'relevant';
      relevance = 0.55;
    } else {
      tier = 'active';
      relevance = 0.3;
    }

    out.push({
      place: s.conversationId,
      placeKind: 'voice',
      title,
      ...(space ? { space } : {}),
      network: conv.network,
      why: 'voice',
      others,
      messageId: `vc:${s.conversationId}:${s.from}`,
      ts: s.to,
      voiceFrom: s.from,
      voiceTo: s.to,
      unread: false,
      awaits: false,
      relevance,
      tier,
    });
  }
  return out;
}

/**
 * Everything a person wrote in groups, channels, threads and public feed networks (plus completed voice stretches when
 * passive voice logging is on) in [lo, hi), scored on the unified relevance scale (`scoreElsewhere`), oldest first.
 * Returns all items up to `limit` (default `MAX_PAGE`) so the DM can promote relevant items and compact the rest into
 * a clickable summary line.
 */
export function chatElsewhere(store: Store, personId: string, lo: number, hi: number, opts: ElsewhereOpts = {}): P.ElsewhereView[] {
  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? MAX_PAGE;
  const mine = ids(store, 'SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1');
  const their = ids(store, 'SELECT id FROM identity WHERE person_id = ? AND person_id NOT IN (SELECT id FROM person WHERE is_self = 1)', personId);
  if (!their.length) return [];

  const self = new Set(mine);
  const voice = voiceElsewhere(store, personId, their, self, lo, hi, now, opts);

  const byAuthor = store.db.query(
    `SELECT m.id, m.conversation_id, m.ts, m.body, m.mentions_self, m.mentions_all, m.reply_to_id, m.extra,
            c.shape, c.variant, c.network, c.name,
            (SELECT r.author_id FROM message r WHERE r.id = m.reply_to_id) AS reply_author
     FROM message m JOIN conversation c ON c.id = m.conversation_id
     WHERE m.author_id = ? AND m.deleted = 0 AND m.kind != 'system' AND c.shape NOT IN ('direct', 'self')
       AND m.ts >= ? AND m.ts < ?
     ORDER BY m.ts DESC, m.id DESC LIMIT ?`,
  );
  const rows = newestMessages(their, limit * 3, (id) => byAuthor.all(id, lo, hi, limit * 3) as Row[]);
  if (!rows.length && !voice.length) return [];

  const scored: P.ElsewhereView[] = [...voice];
  if (rows.length) {
  const log = opts.triage?.interactionLog() ?? null;
  const ownLast = ownLastByConv(store, mine, now);

  // Batch per-conversation metadata across all distinct conversations in this page.
  const convIds = [...new Set(rows.map((r) => r.conversation_id as string))];
  const convIdsJson = JSON.stringify(convIds);
  const groupIds = [...new Set(rows.filter((r) => r.shape === 'group').map((r) => r.conversation_id as string))];
  const memberMap = new Map<string, number>();
  if (groupIds.length) {
    for (const r of store.db.query(`SELECT conversation_id AS id, COUNT(*) AS n FROM participant WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`).all(JSON.stringify(groupIds)) as Row[]) {
      memberMap.set(r.id as string, r.n as number);
    }
  }
  const usageMap = new Map<string, { score: number; visitScore: number; at: number }>();
  for (const r of store.db.query(`SELECT id, score, visit_score, score_at FROM place_usage WHERE kind = 'conversation' AND id IN (SELECT value FROM json_each(?))`).all(convIdsJson) as Row[]) {
    usageMap.set(r.id as string, { score: r.score, visitScore: r.visit_score, at: r.score_at });
  }
  const readToMap = new Map<string, number>();
  for (const r of store.db.query(`SELECT target_id AS id, MAX(last_read_ts) AS at FROM vantage WHERE target_kind = 'conversation' AND target_id IN (SELECT value FROM json_each(?)) GROUP BY target_id`).all(convIdsJson) as Row[]) {
    if (r.at != null) readToMap.set(r.id as string, r.at as number);
  }
  const mineJson = mine.length ? JSON.stringify(mine) : null;
  const wroteNearQ = mineJson ? store.db.query(`SELECT 1 FROM message WHERE conversation_id = ? AND author_id IN (SELECT value FROM json_each(?)) AND ts >= ? AND ts <= ? LIMIT 1`) : null;

  interface PlaceCache {
    title: string;
    space?: string;
    members?: number;
    readTo: number;
    readAffinity: number;
    chatter?: { msgsPerDay: number; activeSpeakers: number; share: number; total: number };
    answerRate: number;
    rule: 'mute' | 'all' | 'list' | null;
    wroteRecently: boolean;
  }
  const places = new Map<string, PlaceCache>();
  const placeOf = (r: Row): PlaceCache => {
    let p = places.get(r.conversation_id);
    if (!p) {
      const label = store.placeLabel(r.conversation_id) ?? (r.name || 'Group');
      const at = label.lastIndexOf(' · ');
      const title = at > 0 ? label.slice(0, at) : label;
      const space = at > 0 ? label.slice(at + 3) : undefined;
      const readTo = readToMap.get(r.conversation_id) ?? 0;
      const readAffinity = readAffinityOf(usageMap.get(r.conversation_id) ?? null, now);
      const members = r.shape === 'group' ? memberMap.get(r.conversation_id) : undefined;
      const chatter = log && !QUIET_VARIANTS.has(r.variant) ? log.fold.chatter(r.conversation_id, now) : undefined;
      const answerRate = log && !QUIET_VARIANTS.has(r.variant) ? log.fold.answerRate(r.conversation_id, now) : 0;
      const eff = opts.triage?.effectiveLevel(r.conversation_id);
      const rule: PlaceCache['rule'] = eff?.level === 'none' ? 'mute' : eff?.level === 'all' ? 'all' : eff?.level === 'digest' ? 'list' : null;
      const lastOwn = Math.max(ownLast.get(r.conversation_id) ?? -Infinity, log?.fold.lastOwn(r.conversation_id) ?? -Infinity);
      const wroteRecently = lastOwn >= now - SHARED_MS;
      p = { title, ...(space ? { space } : {}), members, readTo, readAffinity, chatter, answerRate, rule, wroteRecently };
      places.set(r.conversation_id, p);
    }
    return p;
  };

  // Lazy per-conversation historical continuation map when a chat message is outside the live 4-day fold.
  const histCont = new Map<string, Map<string, ContinuationFacts>>();
  const spanByConv = new Map<string, { min: number; max: number }>();
  for (const r of rows) {
    if (r.variant === 'feed' || r.variant === 'posts' || r.variant === 'follow') continue;
    const sp = spanByConv.get(r.conversation_id);
    if (!sp) spanByConv.set(r.conversation_id, { min: r.ts, max: r.ts });
    else {
      if (r.ts < sp.min) sp.min = r.ts;
      if (r.ts > sp.max) sp.max = r.ts;
    }
  }
  const contFactsOf = (r: Row): ContinuationFacts | null => {
    const live = log?.continuations.of(r.id);
    if (live) return live;
    if (!mine.length) return null;
    let map = histCont.get(r.conversation_id);
    if (!map) {
      const sp = spanByConv.get(r.conversation_id)!;
      const hasMine = wroteNearQ?.get(r.conversation_id, mineJson!, Math.max(0, sp.min - CONTINUATION_HORIZON), sp.max);
      map = hasMine ? historicalContinuations(store, r.conversation_id, self, sp.min, sp.max) : new Map();
      histCont.set(r.conversation_id, map);
    }
    return map.get(r.id) ?? null;
  };

  for (const r of rows) {
    const p = placeOf(r);
    const isFeed = r.variant === 'feed' || r.variant === 'posts' || r.variant === 'follow';
    const extra = isFeed ? parseJson(r.extra) : null;
    const replyToMe = !!r.reply_author && self.has(r.reply_author);
    const mentionsMe = !!r.mentions_self && !r.mentions_all;

    if (isFeed) {
      const fm = feedMeta({ network: r.network as P.Network, variant: r.variant, name: r.name }, r.body, extra);
      const followedPost = r.variant === 'follow';
      const sc = scoreElsewhere({
        placeKind: 'feed',
        shape: r.variant,
        readAffinity: p.readAffinity,
        replyToMe,
        mentionsMe,
        rule: p.rule,
        followedPost,
        feedType: fm.feedType,
      });
      const directFeed = replyToMe || mentionsMe || fm.feedType === 'reply' || fm.feedType === 'mention' || fm.feedType === 'quote';
      const unread = r.ts > p.readTo;
      const awaits = directFeed && now - r.ts < AWAITS_MS && unread && p.rule !== 'mute';
      scored.push({
        place: r.conversation_id,
        placeKind: 'feed',
        title: fm.title,
        ...(fm.space ? { space: fm.space } : {}),
        network: r.network as P.Network,
        why: sc.why,
        others: [],
        messageId: r.id,
        ts: r.ts,
        unread,
        awaits,
        relevance: sc.relevance,
        tier: sc.tier,
        ...(fm.excerpt ? { excerpt: fm.excerpt } : {}),
      });
      continue;
    }

    const facts = contFactsOf(r);
    const contScore = facts ? continuationScore({ ...facts, replyToMe: false, mentionsMe: false }) : null;
    const replyElsewhere = facts ? facts.replyElsewhere : !!r.reply_author && !self.has(r.reply_author);
    const sc = scoreElsewhere({
      placeKind: 'conversation',
      shape: r.shape,
      members: p.members,
      activeSpeakers: p.chatter?.activeSpeakers,
      historyTotal: p.chatter?.total,
      msgsPerDay: p.chatter?.msgsPerDay,
      share: p.chatter?.share,
      answerRate: p.answerRate,
      readAffinity: p.readAffinity,
      replyToMe,
      mentionsMe,
      replyElsewhere,
      continuation: contScore,
      wroteRecently: p.wroteRecently,
      rule: p.rule,
    });
    const toYou = replyToMe || mentionsMe || (contScore !== null && contScore >= AWAITS_CONT && !replyElsewhere);
    const wroteAfter = (ownLast.get(r.conversation_id) ?? -Infinity) > r.ts;
    const awaits = toYou && now - r.ts < AWAITS_MS && p.rule !== 'mute' && !wroteAfter;
    const excerpt = excerptOf(r.body);
    scored.push({
      place: r.conversation_id,
      placeKind: 'conversation',
      title: p.title,
      ...(p.space ? { space: p.space } : {}),
      network: r.network as P.Network,
      why: sc.why,
      others: [],
      messageId: r.id,
      ts: r.ts,
      unread: r.ts > p.readTo,
      awaits,
      relevance: sc.relevance,
      tier: sc.tier,
      ...(excerpt ? { excerpt } : {}),
    });
  }
  }

  // If over the per-page cap, prioritize awaiting and higher-tier items so a noisy lurk channel cannot evict close groups.
  let kept = scored;
  if (scored.length > limit) {
    kept = [...scored]
      .sort((a, b) => Number(b.awaits) - Number(a.awaits) || TIER_RANK[a.tier ?? 'all'] - TIER_RANK[b.tier ?? 'all'] || b.ts - a.ts)
      .slice(0, limit);
  }
  return kept.sort((a, b) => a.ts - b.ts || (a.messageId < b.messageId ? -1 : 1));
}
