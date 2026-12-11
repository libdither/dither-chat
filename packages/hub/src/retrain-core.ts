/**
 * Pure read-only implicit-example extraction shared between the main thread (votes.ts, loudlearn.ts) and the
 * off-main-thread retrain worker (retrain-worker.ts). Computes `gatherOutcomes` once per cycle and converts outcomes
 * into both triage-vote examples and loudness-scale examples in a single pass.
 */
import type { Database } from 'bun:sqlite';
import { alertBar, judgedAlert, words, type Example, type Facts } from './learn.ts';
import { ATTN_WEIGHTS, intimacyOf, type AttnExample, type Participation } from './loudness.ts';
import { gatherOutcomes, implicitLabel, LATE, OPEN_DWELL, type Outcome } from './labels.ts';

type Row = Record<string, any>;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** What you did is learned from over this long. */
export const RETRAIN_IMPLICIT_WINDOW = 14 * DAY;
/** Of what you did, the loudness model takes this many per conversation, the newest. */
const LOUD_IMPLICIT_PER_PLACE = 10;
/** An open this soon after a sound was the sound's doing. */
const AFTER_SOUND = 2 * MIN;
/** A passive unprompted open only counts as positive want when you actually stayed to read, not a quick badge-clear. */
const LONG_OPEN_DWELL = 15;

/** A stored decision as the start of a loudness example: its facts, words, participation, and local-model alert chance. */
export function attnBaseOf(r: Row): AttnExample | null {
  let facts: Facts;
  try {
    facts = JSON.parse(r.facts);
  } catch {
    return null;
  }
  const lv = r.loud_view ? (JSON.parse(r.loud_view) as { part?: Participation; moment?: string[] }) : {};
  const part: Participation = lv.part ?? { intimacy: intimacyOf(facts.shape, facts.members), recent: facts.active ? 0.6 : 0, habit: 0 };
  const alert = typeof facts.judge === 'number' ? judgedAlert(facts.judge, alertBar(facts)) : undefined;
  return {
    facts,
    words: words(r.body ?? ''),
    part,
    ...(alert !== undefined ? { alert } : {}),
    ...(lv.moment ? { moment: { keys: lv.moment, by: 0 } } : {}),
    weight: 0,
    at: r.at ?? 0,
  };
}

/**
 * What you did, as a label of want: direct engagement is positive (answered/reacted 0.3, tapped 0.15, long unprompted
 * open >=15 s 0.05); swiping away unopened (0.1), ignoring a notified burst for a day (0.08), or ignoring an
 * unaddressed burst (0.03) is negative. Quick passive opens of notified chats no longer inflate want.
 */
export function behaviourLabel(o: Outcome): { want: 0 | 1; weight: number } | null {
  if (o.engaged || o.seenLive || o.suppressed) return null;
  if ((o.answered && o.nextOwn !== null && o.nextOwn <= LATE) || o.reacted) return { want: 1, weight: ATTN_WEIGHTS.replied };
  const sounded = o.decision === 'push' && o.notified;
  const tapped = o.tapped !== null && (o.tapDwell ?? o.openDwell ?? OPEN_DWELL) >= OPEN_DWELL;
  if (tapped) {
    if (sounded && o.tapped! <= AFTER_SOUND) return null;
    return { want: 1, weight: ATTN_WEIGHTS.tapped };
  }
  if (o.dismissed && o.opened === null) return { want: 0, weight: ATTN_WEIGHTS.swiped };
  if (!o.notified && o.opened !== null && o.opened <= DAY && (o.openDwell ?? 0) >= LONG_OPEN_DWELL) {
    return { want: 1, weight: ATTN_WEIGHTS.opened };
  }
  if (o.observed >= DAY && o.burstFirst) {
    if (o.notified && o.opened === null && o.nextOwn === null) return { want: 0, weight: ATTN_WEIGHTS.ignoredNotified };
    if (!o.addressed && o.nextOwn === null && o.opened === null) return { want: 0, weight: ATTN_WEIGHTS.ignoredBurst };
  }
  return null;
}

export interface GatheredImplicit {
  votesImplicit: Example[];
  loudImplicit: AttnExample[];
}

/**
 * Builds triage-vote and/or loudness implicit examples from an already-gathered outcomes map, looking up each needed
 * triage+message row at most once.
 */
export function buildImplicitFromOutcomes(
  db: Database,
  outcomes: Map<string, Outcome>,
  now: number,
  want: { votes: boolean; loud: boolean },
): GatheredImplicit {
  const votesImplicit: Example[] = [];
  const loudImplicit: AttnExample[] = [];
  if (!want.votes && !want.loud) return { votesImplicit, loudImplicit };
  const rowStmt = db.query('SELECT t.facts, t.feedback, t.marked_at, t.loud_view, m.body FROM triage t JOIN message m ON m.id = t.message_id WHERE t.message_id = ?');
  const perConv = new Map<string, number>();
  // Sort newest first so loud's per-conversation cap keeps the most recent examples.
  const ordered = want.loud ? [...outcomes.values()].sort((a, b) => b.ts - a.ts) : outcomes.values();
  for (const o of ordered) {
    const vl = want.votes ? implicitLabel(o) : null;
    const needVote = !!vl && vl.knownAt <= now;
    const ll = want.loud ? behaviourLabel(o) : null;
    const needLoud = !!ll && (perConv.get(o.conv) ?? 0) < LOUD_IMPLICIT_PER_PLACE;
    if (!needVote && !needLoud) continue;
    const r = rowStmt.get(o.id) as Row | null;
    if (!r?.facts) continue;
    if (needVote && !r.feedback && r.marked_at == null) {
      votesImplicit.push({ id: o.id, facts: JSON.parse(r.facts), words: words(r.body ?? ''), y: vl!.y, weight: vl!.weight, vote: false, at: o.ts });
    }
    if (needLoud) {
      const base = attnBaseOf(r);
      if (base) {
        perConv.set(o.conv, (perConv.get(o.conv) ?? 0) + 1);
        loudImplicit.push({ ...base, want: ll!.want, weight: ll!.weight, at: o.ts });
      }
    }
  }
  return { votesImplicit, loudImplicit };
}

/** Runs `gatherOutcomes` once over `[now - RETRAIN_IMPLICIT_WINDOW, now]` and extracts both implicit example sets. */
export function gatherImplicitOnce(db: Database, now: number, want: { votes: boolean; loud: boolean }): GatheredImplicit {
  const outcomes = gatherOutcomes(db, now - RETRAIN_IMPLICIT_WINDOW, now, { now });
  return buildImplicitFromOutcomes(db, outcomes, now, want);
}
