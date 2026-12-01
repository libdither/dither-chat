/**
 * Interaction features for triage (docs/research/notification-design.md §3): how you deal with a conversation and
 * an author, as numbers the decision model can weigh, each as of one moment and from only what came before it.
 *
 * Two halves, used alike by the live hub (triage.ts) and the replay (scripts/triage-replay.ts), so training never
 * sees a feature computed with hindsight:
 *  - `Interactions`, a fold over messages in time order: how often you write in a conversation, and after an author,
 *    within half an hour of their message (decayed, Beta-smoothed); whether you are in the middle of talking there.
 *  - `logFeatures`, read from the activity log at a moment: time since you last opened the conversation, another
 *    device in use right now, and how often you open its pushes.
 *
 * Every feature is centred, so 0 means "nothing known" and an unlearned weight changes nothing. Nothing here reads
 * what was said.
 */
import type { Database } from 'bun:sqlite';
import { QUIET_CONVS_SQL, QUIET_VARIANTS_SQL } from './feed.ts';
import { CONTINUATION_HORIZON, ContinuationLog, type ContinuationFacts } from './continuation.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A message counts as answered when you write in its conversation within this long. */
export const ANSWER_WINDOW = 30 * MIN;
/** You wrote there this recently: you are already in the conversation. */
const ENGAGED = 15 * MIN;
/** Alternations (your message right after someone else's) are counted over this long. */
const ALTERNATION_WINDOW = 30 * MIN;
/** Rates lose half their weight in a month, as in attention.ts. */
const RATE_HALF_LIFE = 30 * DAY;
/** Trailing chatter velocity and participation share halve every week. */
const VEL_HALF_LIFE = 7 * DAY;
/** Distinct active speakers are counted over the last two weeks, capped per chat to keep memory bounded. */
const SPEAKER_WINDOW = 14 * DAY;
const MAX_SPEAKERS = 64;
/** A visit on any device that was in use this recently: you are at a screen. */
const DEVICE_ACTIVE = 2 * MIN;
/** Rates start from this many messages' worth of a prior: a new conversation sits at the prior. */
const PRIOR_WEIGHT = 2;
/** The prior chance you answer a message from someone else: logit 0 for a rate of it. */
const ANSWER_PRIOR = 0.05;
/** An opening: someone else's message after this long without one in its conversation. */
const OPENING_LULL = 5 * MIN;
/** An opening counts as answered when you write there within this long. */
const OPENING_ANSWER = 3 * HOUR;
/** Openings' worth of "not answered" every conversation starts with: a new one sits at 0. */
const OPENING_PRIOR = 5;
/** The prior chance you open a push, and its weight. */
const OPEN_PRIOR = 0.3;
/** Longest gap that still counts for time since you last looked: 30 days. */
const SINCE_CAP = 30 * 24;

/** The numeric features, by name. Names are `kind:detail`; learn.ts gives each kind its own regularisation. */
export type NumericFeatures = Record<string, number>;

interface InteractMessage {
  conv: string;
  ts: number;
  /** The author's person, else identity. */
  author: string | null;
  mine: boolean;
}

/** Decayed counts: messages and how many of them you answered, as of `at`. */
interface Rate {
  at: number;
  n: number;
  k: number;
}

interface Pending {
  conv: string;
  author: string | null;
  ts: number;
  done: boolean;
}

interface Opening {
  conv: string;
  ts: number;
  done: boolean;
}

interface ConvState {
  rate: Rate;
  pending: Pending[];
  /** Openings (OPENING_LULL) and how many of them you answered, decayed; those still waiting; the last message of anyone's. */
  open: Rate;
  openings: Opening[];
  lastAny: number | null;
  lastOwn: number | null;
  lastOther: number | null;
  /** Times of your messages that followed someone else's, newest last. */
  alternations: number[];
  /** Trailing message counts (7d half-life) for chatter velocity and your share of the chat. */
  velAt: number;
  velOther: number;
  velOwn: number;
  /** Distinct non-self speakers and their latest message timestamp (14d window, capped at MAX_SPEAKERS). */
  speakers: Map<string, number>;
}

const decay = (from: number, to: number) => 2 ** (-(to - from) / RATE_HALF_LIFE);
const velDecay = (from: number, to: number) => 2 ** (-(to - from) / VEL_HALF_LIFE);

function addVel(s: ConvState, when: number, mine: boolean) {
  let w = 1;
  if (when >= s.velAt) {
    const f = velDecay(s.velAt, when);
    s.velOther *= f;
    s.velOwn *= f;
    s.velAt = when;
  } else {
    w = velDecay(when, s.velAt);
  }
  if (mine) s.velOwn += w;
  else s.velOther += w;
}

function add(r: Rate, when: number, answered: boolean) {
  let w = 1;
  if (when >= r.at) {
    const f = decay(r.at, when);
    r.n *= f;
    r.k *= f;
    r.at = when;
  } else w = decay(when, r.at);
  r.n += w;
  if (answered) r.k += w;
}

const logit = (p: number) => Math.log(p / (1 - p));
const clip = (x: number, lo = -8, hi = 8) => Math.max(lo, Math.min(hi, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** A Beta-smoothed rate as log-odds against its prior: 0 with nothing to go on. */
export function rateLogit(k: number, n: number, prior: number, weight = PRIOR_WEIGHT): number {
  return r3(clip(logit((k + prior * weight) / (n + weight)) - logit(prior)));
}

/** Hours since, squashed: log(1 + hours), capped at 30 days; never seen is the cap. */
export const sinceScale = (ms: number | null) => r3(Math.log1p(Math.min(SINCE_CAP, ms === null ? SINCE_CAP : Math.max(0, ms) / HOUR)));

/**
 * The fold. Feed it every message in time order (`message`), then ask it about a moment (`features`). A message
 * from someone else waits until you write in its conversation (answered, if within ANSWER_WINDOW) or the window
 * passes (not answered); until then it counts for nothing, so a rate never includes what was not yet known.
 */
export class Interactions {
  private convs = new Map<string, ConvState>();
  private authors = new Map<string, Rate>();
  private queue: Pending[] = [];
  private head = 0;
  private openQueue: Opening[] = [];
  private openHead = 0;
  /** The latest time seen. */
  clock = 0;

  private conv(id: string): ConvState {
    let s = this.convs.get(id);
    if (!s)
      this.convs.set(
        id,
        (s = {
          rate: { at: 0, n: 0, k: 0 },
          pending: [],
          open: { at: 0, n: 0, k: 0 },
          openings: [],
          lastAny: null,
          lastOwn: null,
          lastOther: null,
          alternations: [],
          velAt: 0,
          velOther: 0,
          velOwn: 0,
          speakers: new Map(),
        }),
      );
    return s;
  }

  private settle(p: Pending, answered: boolean) {
    if (p.done) return;
    p.done = true;
    add(this.conv(p.conv).rate, p.ts, answered);
    if (p.author) {
      let a = this.authors.get(p.author);
      if (!a) this.authors.set(p.author, (a = { at: 0, n: 0, k: 0 }));
      add(a, p.ts, answered);
    }
  }

  /** Everything still waiting from before `t - ANSWER_WINDOW` went unanswered. */
  advance(t: number) {
    if (t > this.clock) this.clock = t;
    const q = this.queue;
    while (this.head < q.length && q[this.head].ts < t - ANSWER_WINDOW) this.settle(q[this.head++], false);
    this.advanceOpenings(t);
    if (this.head > 4096 && this.head * 2 > q.length) {
      this.queue = q.slice(this.head);
      this.head = 0;
    }
  }

  private settleOpening(o: Opening, answered: boolean) {
    if (o.done) return;
    o.done = true;
    const s = this.conv(o.conv);
    add(s.open, o.ts, answered);
    // Settled by time: it no longer waits for your next message there.
    if (!answered && s.openings[0] === o) s.openings.shift();
  }

  /** Openings from before `t - OPENING_ANSWER` went unanswered. */
  private advanceOpenings(t: number) {
    const q = this.openQueue;
    while (this.openHead < q.length && q[this.openHead].ts < t - OPENING_ANSWER) this.settleOpening(q[this.openHead++], false);
    if (this.openHead > 4096 && this.openHead * 2 > q.length) {
      this.openQueue = q.slice(this.openHead);
      this.openHead = 0;
    }
  }

  message(m: InteractMessage) {
    const late = m.ts < this.clock - ANSWER_WINDOW;
    this.advance(m.ts);
    const s = this.conv(m.conv);
    addVel(s, m.ts, m.mine);
    const lull = s.lastAny === null || m.ts - s.lastAny > OPENING_LULL;
    if (m.ts > (s.lastAny ?? 0)) s.lastAny = m.ts;
    if (m.mine) {
      if (!late) {
        for (const p of s.pending) this.settle(p, m.ts - p.ts <= ANSWER_WINDOW && m.ts >= p.ts);
        s.pending = [];
        for (const o of [...s.openings]) this.settleOpening(o, m.ts >= o.ts && m.ts - o.ts <= OPENING_ANSWER);
        s.openings = [];
      }
      if (s.lastOther !== null && (s.lastOwn === null || s.lastOther > s.lastOwn) && m.ts >= s.lastOther) {
        s.alternations.push(m.ts);
        if (s.alternations.length > 50) s.alternations.splice(0, 25);
      }
      s.lastOwn = Math.max(s.lastOwn ?? 0, m.ts);
      return;
    }
    s.lastOther = Math.max(s.lastOther ?? 0, m.ts);
    if (m.author) {
      const prev = s.speakers.get(m.author);
      if (prev === undefined || m.ts > prev) s.speakers.set(m.author, m.ts);
      if (s.speakers.size > MAX_SPEAKERS) {
        const cutoff = Math.max(this.clock, m.ts) - SPEAKER_WINDOW;
        for (const [k, ts] of s.speakers) if (ts < cutoff) s.speakers.delete(k);
        if (s.speakers.size > MAX_SPEAKERS) {
          const keep = [...s.speakers.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_SPEAKERS);
          s.speakers = new Map(keep);
        }
      }
    }
    // History arriving late (a backfill) says nothing about how you answer now.
    if (late) return;
    // An opening: the first message after a lull, when you were not already writing there.
    if (lull && !(s.lastOwn !== null && m.ts >= s.lastOwn && m.ts - s.lastOwn <= ENGAGED)) {
      const o: Opening = { conv: m.conv, ts: m.ts, done: false };
      s.openings.push(o);
      this.openQueue.push(o);
    }
    const p: Pending = { conv: m.conv, author: m.author, ts: m.ts, done: false };
    s.pending.push(p);
    this.queue.push(p);
  }

  /**
   * How often you answer an opening in a conversation, as of `t`: answered / (openings + OPENING_PRIOR), both
   * decayed. 0 where you never wrote. Only openings whose three hours have passed, or that you answered, count.
   */
  answerRate(conv: string, t: number): number {
    this.advance(t);
    const r = this.convs.get(conv)?.open;
    if (!r || !r.k) return 0;
    const f = decay(r.at, Math.max(t, r.at));
    return (r.k * f) / (r.n * f + OPENING_PRIOR);
  }

  /** You last wrote in a conversation, or null. */
  lastOwn(conv: string): number | null {
    return this.convs.get(conv)?.lastOwn ?? null;
  }

  /**
   * Trailing chatter stats in a conversation as of `t`:
   * - `msgsPerDay`: decayed rate of others' messages/day (7d half-life);
   * - `activeSpeakers`: distinct non-self speakers over the last 14 days;
   * - `share`: your decayed share of messages here, smoothed (`own / (own + other + 5)`);
   * - `total`: decayed total messages (7d half-life), used to blend member count with active speakers.
   */
  chatter(conv: string, t: number): { msgsPerDay: number; activeSpeakers: number; share: number; total: number } {
    const s = this.convs.get(conv);
    if (!s || s.velAt === 0) return { msgsPerDay: 0, activeSpeakers: 0, share: 0, total: 0 };
    const f = velDecay(s.velAt, Math.max(t, s.velAt));
    const other = s.velOther * f;
    const own = s.velOwn * f;
    let activeSpeakers = 0;
    for (const ts of s.speakers.values()) if (ts <= t && t - ts <= SPEAKER_WINDOW) activeSpeakers++;
    return {
      msgsPerDay: r3((other * Math.LN2) / 7),
      activeSpeakers,
      share: r3(own / (own + other + 5)),
      total: r3(own + other),
    };
  }

  /**
   * The features for a message from `author` in `conv` at `t`, from what was folded before it:
   * - `rr:conv`, `rr:author`: how often you answer here, and after this author anywhere (log-odds against 5%);
   * - `engaged`: you wrote here in the last 15 minutes; `alt`: how many times you answered someone here in the last
   *   half hour, log(1 + n).
   */
  features(conv: string, author: string | null, t: number): NumericFeatures {
    this.advance(t);
    const s = this.convs.get(conv);
    const at = (r: Rate | undefined) => {
      if (!r) return { n: 0, k: 0 };
      const f = decay(r.at, Math.max(t, r.at));
      return { n: r.n * f, k: r.k * f };
    };
    const c = at(s?.rate);
    const a = at(author ? this.authors.get(author) : undefined);
    const engaged = s?.lastOwn != null && s.lastOwn <= t && t - s.lastOwn <= ENGAGED ? 1 : 0;
    const alt = s ? s.alternations.filter((x) => x <= t && t - x <= ALTERNATION_WINDOW).length : 0;
    return {
      'rr:conv': rateLogit(c.k, c.n, ANSWER_PRIOR),
      'rr:author': author ? rateLogit(a.k, a.n, ANSWER_PRIOR) : 0,
      engaged,
      alt: r3(Math.log1p(alt)),
    };
  }
}

/**
 * Identities that are you: the accounts' own, and the identities of the person marked as you. Found from the person:
 * there are hundreds of persons and tens of thousands of identities, and the other way round read every identity
 * (30 ms on the live hub, for every message triage decided on).
 */
export const SELF_SQL = `(SELECT self_identity FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM person p CROSS JOIN identity i ON i.person_id = p.id WHERE p.is_self = 1)`;

/**
 * What the activity log says at `t` about a conversation (and, for a DM, its peer `person`):
 * - `since:seen`: log(1 + hours) since you last opened it or wrote there (`lastOwn`), capped at 30 days, less a day's
 *   worth, so a conversation looked at a day ago is 0;
 * - `device:active`: a visit on any device was in use in the last two minutes;
 * - `open:rate`: how often you opened its pushes within an hour (log-odds against 30%), from pushes at least an hour old.
 */
function logFeatures(db: Database, conv: string, person: string | null, t: number, lastOwn: number | null): NumericFeatures {
  const v = db
    .query(
      `SELECT MAX(start_at) AS at FROM visit WHERE start_at <= ? AND view IN ('conversation', 'person')
         AND (conversation_id = ? OR (? IS NOT NULL AND person_id = ?))`,
    )
    .get(t, conv, person, person) as { at: number | null } | null;
  const seen = Math.max(v?.at ?? 0, lastOwn ?? 0) || null;
  const active = db.query('SELECT 1 FROM visit WHERE end_at >= ? AND start_at <= ? LIMIT 1').get(t - DEVICE_ACTIVE, t) ? 1 : 0;
  const pushes = db
    .query(
      `SELECT n.sent_at, n.tapped_at,
              (SELECT MIN(v.start_at) FROM visit v WHERE v.conversation_id = n.conversation_id AND v.start_at >= n.sent_at AND v.start_at <= n.sent_at + ${HOUR}) AS opened
       FROM notification n WHERE n.kind = 'message' AND n.conversation_id = ? AND n.sent_at <= ? ORDER BY n.sent_at DESC LIMIT 200`,
    )
    .all(conv, t - HOUR) as { sent_at: number; tapped_at: number | null; opened: number | null }[];
  const opened = pushes.filter((p) => (p.tapped_at != null && p.tapped_at <= p.sent_at + HOUR) || p.opened != null).length;
  return {
    'since:seen': r3(sinceScale(seen === null ? null : t - seen) - sinceScale(DAY)),
    'device:active': active,
    'open:rate': rateLogit(opened, pushes.length, OPEN_PRIOR),
  };
}

/** The peer person of a DM, else null. */
function dmPeer(db: Database, conv: string): string | null {
  const r = db
    .query(
      `SELECT i.person_id FROM conversation c JOIN participant pa ON pa.conversation_id = c.id JOIN identity i ON i.id = pa.identity_id
       LEFT JOIN person p ON p.id = i.person_id
       WHERE c.id = ? AND c.shape = 'direct' AND i.person_id IS NOT NULL AND COALESCE(p.is_self, 0) = 0 AND i.id NOT IN ${SELF_SQL} LIMIT 1`,
    )
    .get(conv) as { person_id: string } | null;
  return r?.person_id ?? null;
}

/**
 * The live hub's fold: catches up from the database by row order before each decision. The first call folds the
 * last two months, about a second on a busy hub.
 */
interface LoggedMessage {
  id: string;
  conv: string;
  ts: number;
  author: string | null;
  mine: number;
  shape: string;
  reply_to: string | null;
  /** Yours: it ends with a question mark (read in SQL, so no text reaches the fold). */
  q: number | null;
  /** It mentions you (not @everyone). */
  ms: number;
}

const LOGGED_SQL = `SELECT m.rowid AS rid, m.id, m.conversation_id AS conv, m.ts, m.deleted, COALESCE(i.person_id, m.author_id) AS author, m.author_id IN ${SELF_SQL} AS mine,
  c.shape, m.reply_to_id AS reply_to, CASE WHEN m.author_id IN ${SELF_SQL} THEN rtrim(m.body, ' ' || char(9) || char(10) || char(13)) LIKE '%?' END AS q, (m.mentions_self AND NOT m.mentions_all) AS ms
  FROM message m LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN conversation c ON c.id = m.conversation_id`;

export class InteractionLog {
  readonly fold = new Interactions();
  /** The exchange in each group, channel and thread (continuation.ts), folded from the same messages. */
  readonly continuations = new ContinuationLog();
  private cursor = -1;
  private peers = new Map<string, string | null>();

  constructor(private db: Database) {}

  private take(m: LoggedMessage, fold = true) {
    const mine = !!m.mine;
    if (fold) this.fold.message({ conv: m.conv, ts: m.ts, author: m.author, mine });
    if (m.shape === 'direct' || m.shape === 'self') return;
    this.continuations.see(m.conv, { id: m.id, author: m.author, ts: m.ts, replyTo: m.reply_to, mine, question: mine && !!m.q, mentionsSelf: !!m.ms });
  }

  catchUp(now = Date.now()) {
    const db = this.db;
    if (this.cursor < 0) {
      const since = now - 2 * RATE_HALF_LIFE;
      const top = db.query('SELECT MAX(rowid) AS r FROM message').get() as { r: number | null };
      for (const m of db
        .query(
          `SELECT m.conversation_id AS conv, m.ts, COALESCE(i.person_id, m.author_id) AS author, m.author_id IN ${SELF_SQL} AS mine
           FROM message m LEFT JOIN identity i ON i.id = m.author_id WHERE m.ts >= ? AND m.deleted = 0 AND m.rowid <= ? AND m.conversation_id NOT IN ${QUIET_CONVS_SQL} ORDER BY m.ts`,
        )
        .iterate(since, top.r ?? 0) as Iterable<InteractMessage>)
        this.fold.message({ ...m, mine: !!m.mine });
      // The exchange needs only the days a turn of yours still counts, and a day before them for what you replied to.
      for (const m of db.query(`${LOGGED_SQL} WHERE m.ts >= ? AND m.deleted = 0 AND m.rowid <= ? AND m.conversation_id NOT IN ${QUIET_CONVS_SQL} ORDER BY m.ts`).iterate(now - CONTINUATION_HORIZON - DAY, top.r ?? 0) as Iterable<LoggedMessage>)
        this.take(m, false);
      this.cursor = top.r ?? 0;
    }
    for (;;) {
      const rows = db.query(`${LOGGED_SQL} WHERE m.rowid > ? ORDER BY m.rowid LIMIT 2000`).all(this.cursor) as (LoggedMessage & { rid: number; deleted: number })[];
      const quiet = rows.length ? new Set((db.query(`SELECT id FROM conversation WHERE variant IN ${QUIET_VARIANTS_SQL}`).all() as { id: string }[]).map((r) => r.id)) : new Set<string>();
      for (const m of rows) if (!m.deleted && !quiet.has(m.conv)) this.take(m);
      if (rows.length) this.cursor = rows[rows.length - 1].rid;
      if (rows.length < 2000) break;
    }
  }

  /** A message from someone else in a group, channel or thread: the exchange as it stood just before it, if you took part in the last three days. */
  continuation(messageId: string): ContinuationFacts | null {
    this.catchUp();
    return this.continuations.of(messageId);
  }

  /** Every interaction feature for a message from `author` in `conv` at `t`. */
  features(conv: string, author: string | null, t: number): NumericFeatures {
    this.catchUp();
    if (!this.peers.has(conv)) this.peers.set(conv, dmPeer(this.db, conv));
    if (this.peers.size > 5000) this.peers.clear();
    return { ...this.fold.features(conv, author, t), ...logFeatures(this.db, conv, this.peers.get(conv) ?? null, t, this.fold.lastOwn(conv)) };
  }
}
