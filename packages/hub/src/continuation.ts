/**
 * Conversation continuation (docs/notifications.md, "Still talking with you"): whether a message in a group or channel
 * carries on an exchange you were in, from the shape of the exchange alone, never from what was said.
 *
 * The clock alone forgot a channel in half an hour: an answer to you that came five hours later in a quiet channel
 * landed as if you had never spoken, and in a busy one everything stayed loud for half an hour though the talk had
 * moved on. What counts here is what happened since your turn:
 *  - how many messages, and how many people, came between your turn and it (the strongest by far);
 *  - whether its author is someone you were talking with (you replied to them, wrote right after them, or they
 *    replied to you), and whether your turn asked something;
 *  - a reply to you or a mention is certain; an explicit reply to a message outside your exchange is someone else's;
 *  - the first message after a lull is less often a continuation; the hours themselves barely matter.
 *
 * `Continuations` folds one conversation's messages in time order; `ContinuationLog` keeps one per conversation for
 * the hub (warmed with the interaction fold, interact.ts) and remembers each recent message's facts as they stood
 * just before it. The backtest (scripts/continuation-backtest.ts) runs the same fold, so a score never sees what came
 * after its message. `continuationScore` turns the facts into the chance you answer it, `continuationRecent` into the
 * 0-to-1 participation loudness.ts weighs.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Your messages this close together are one turn. */
const TURN_GAP = 10 * MIN;
/** Someone's message this soon before your turn is what your turn answered: they are someone you were talking with. */
const ANSWERED_WITHIN = 30 * MIN;
/** A message after this long without any starts a new stretch of talk. */
const LULL = 5 * MIN;
/** Continuation is only asked about this long after your last turn. */
export const CONTINUATION_HORIZON = 3 * DAY;
/** Messages' authors remembered for reply lookups: many where you are talking, a few elsewhere. */
const REMEMBER_TALKING = 2000;
const REMEMBER_IDLE = 64;

/** What the exchange looks like at one message from someone else, as of your last turn. */
export interface ContinuationFacts {
  /** Since your last message here, ms. */
  sinceMine: number;
  /** Messages from others between your last turn and this one. */
  othersSince: number;
  /** Other people who wrote between your last turn and this one. */
  peopleSince: number;
  /** It replies to a message of yours. */
  replyToMe: boolean;
  /** It replies to a message in a chain you are in (a reply to you, or to a reply to you), but not to yours. */
  replyInChain: boolean;
  /** It replies to a remembered message outside your chain: someone else's exchange. */
  replyElsewhere: boolean;
  mentionsMe: boolean;
  /** Its author is someone you were talking with: you replied to them, wrote right after them, or they replied to you. */
  interlocutor: boolean;
  /** Your last turn ended with a question. */
  askedQuestion: boolean;
  /** Your last turn answered someone: it replied to a message, or followed someone's within half an hour. */
  myTurnReplied: boolean;
  /** It is the first message after five quiet minutes. */
  afterLull: boolean;
}

export interface ContinuationMessage {
  id: string;
  /** The author's identity (or person) id. */
  author: string | null;
  ts: number;
  replyTo: string | null;
  mine: boolean;
  /** Yours only: it ends with a question mark. */
  question?: boolean;
  mentionsSelf?: boolean;
}

interface Turn {
  ts: number;
  start: number;
  question: boolean;
  replied: boolean;
}

/** One conversation's exchange, folded in time order. */
export class Continuations {
  private turn: Turn | null = null;
  /** Ids in your chain (yours and replies into it), with when they were written. */
  private chain = new Map<string, number>();
  /** Authors you were talking with, and when. */
  private talking = new Map<string, number>();
  /** Recent messages' authors, for reply lookups: id → author (null for yours). */
  private authors = new Map<string, string | null>();
  private othersSince = 0;
  private peopleSince = new Set<string>();
  private lastAny: { ts: number; author: string | null; mine: boolean } | null = null;

  /** When your last message here was, or null. */
  lastOwn(): number | null {
    return this.turn?.ts ?? null;
  }

  /**
   * Take one message, in time order. For a message from someone else within the horizon of your last turn, returns
   * the facts as they stood just before it; else null. A message older than the last one seen (history fetched
   * late) is only remembered for reply lookups.
   */
  see(m: ContinuationMessage): ContinuationFacts | null {
    const prev = this.lastAny;
    this.remember(m);
    if (prev && m.ts < prev.ts) return null;
    if (m.mine) {
      const t = this.turn && prev?.mine && m.ts - this.turn.ts <= TURN_GAP ? this.turn : null;
      const turn: Turn = t ? { ...t, ts: m.ts, question: !!m.question } : { ts: m.ts, start: m.ts, question: !!m.question, replied: false };
      const target = m.replyTo ? this.authors.get(m.replyTo) : undefined;
      if (target) this.talking.set(target, m.ts);
      if (target !== undefined) turn.replied = true;
      if (prev && !prev.mine && prev.author && m.ts - prev.ts <= ANSWERED_WITHIN) {
        this.talking.set(prev.author, m.ts);
        turn.replied = true;
      }
      this.turn = turn;
      this.chain.set(m.id, m.ts);
      this.othersSince = 0;
      this.peopleSince.clear();
      this.lastAny = { ts: m.ts, author: null, mine: true };
      this.prune(m.ts);
      return null;
    }
    let facts: ContinuationFacts | null = null;
    const t = this.turn;
    const known = !!m.replyTo && this.authors.has(m.replyTo);
    const replyToMe = known && this.authors.get(m.replyTo!) === null;
    const inChain = !!m.replyTo && this.chain.has(m.replyTo);
    if (t && m.ts - t.ts <= CONTINUATION_HORIZON) {
      facts = {
        sinceMine: m.ts - t.ts,
        othersSince: this.othersSince,
        peopleSince: this.peopleSince.size,
        replyToMe,
        replyInChain: inChain && !replyToMe,
        // A reply to a message not remembered (fetched later, or long ago) says nothing either way.
        replyElsewhere: known && !inChain,
        mentionsMe: !!m.mentionsSelf,
        interlocutor: !!m.author && (this.talking.get(m.author) ?? -Infinity) >= t.start - DAY,
        askedQuestion: t.question,
        myTurnReplied: t.replied,
        afterLull: !prev || m.ts - prev.ts >= LULL,
      };
    }
    if (inChain) this.chain.set(m.id, m.ts);
    if ((replyToMe || inChain) && m.author) this.talking.set(m.author, m.ts);
    if (t) {
      this.othersSince++;
      if (m.author) this.peopleSince.add(m.author);
    }
    this.lastAny = { ts: m.ts, author: m.author, mine: false };
    return facts;
  }

  private remember(m: ContinuationMessage) {
    this.authors.set(m.id, m.mine ? null : m.author);
    const cap = this.turn && (this.lastAny?.ts ?? 0) - this.turn.ts <= CONTINUATION_HORIZON ? REMEMBER_TALKING : REMEMBER_IDLE;
    while (this.authors.size > cap) {
      const first = this.authors.keys().next().value;
      if (first === undefined) break;
      this.authors.delete(first);
    }
  }

  private prune(now: number) {
    for (const [id, ts] of this.chain) if (now - ts > CONTINUATION_HORIZON) this.chain.delete(id);
    for (const [a, ts] of this.talking) if (now - ts > CONTINUATION_HORIZON) this.talking.delete(a);
  }
}

/** Every conversation's fold, and the facts of the most recent messages, by id: what the hub asks at triage. */
export class ContinuationLog {
  private convs = new Map<string, Continuations>();
  private facts = new Map<string, ContinuationFacts>();

  see(conv: string, m: ContinuationMessage) {
    let c = this.convs.get(conv);
    if (!c) this.convs.set(conv, (c = new Continuations()));
    const f = c.see(m);
    if (!f) return;
    this.facts.set(m.id, f);
    if (this.facts.size > 5000) {
      const first = this.facts.keys().next().value;
      if (first !== undefined) this.facts.delete(first);
    }
  }

  /** The facts of a message from someone else, as they stood just before it, when it came within the horizon. */
  of(messageId: string): ContinuationFacts | null {
    return this.facts.get(messageId) ?? null;
  }
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/**
 * The chance, 0 to 1, that you answer a message, from the shape of the exchange alone: a logistic model fitted on two
 * years of a real hub's groups and channels before 2026-11-04 and tested on the weeks after (docs/notifications.md,
 * "Still talking with you"). A reply to you or a mention is 1.
 */
export function continuationScore(c: ContinuationFacts): number {
  if (c.replyToMe || c.mentionsMe) return 1;
  const others = Math.log1p(c.othersSince);
  const people = Math.log1p(c.peopleSince);
  let z = 0.85 - 0.9 * +(c.othersSince === 0) - 0.55 * others - 0.7 * people;
  if (c.interlocutor) z += c.othersSince === 0 ? 0.55 : 0.3;
  if (c.askedQuestion) z += 0.25;
  if (c.replyElsewhere) z -= 0.65;
  if (c.afterLull) z -= 0.2;
  z -= 0.08 * Math.log1p(c.sinceMine / HOUR);
  return Math.round(sigmoid(z) * 1000) / 1000;
}

/** The score at which a message counts as fully part of your conversation, and the floor below which it does not. */
const FULL = 0.55;
const FLOOR = 0.06;

/** loudness.ts's participation (0 to 1) from the continuation score: what "you were talking here" means in a group. */
export const continuationRecent = (score: number) => Math.round(Math.max(0, Math.min(1, (score - FLOOR) / (FULL - FLOOR))) * 1000) / 1000;
