/** The same calculation at delivery, in Why and when answering a calibration question. */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { messageContext, subjects, type Subjects } from './evidence.ts';
import { preferences, type Preference } from './preferences.ts';
import { words, type Facts } from './learn.ts';
import type { Participation } from './loudness.ts';
import type { StoredLoud } from './store/shared.ts';
import { computeMessageValue, decideInterrupt, independence, silentLoss, valueLoudness, valueReasons,
  type InterruptionInput, type MessageValue, type PriceContext } from './value.ts';

type Inputs = Parameters<typeof computeMessageValue>[0] & InterruptionInput & { priceCtx: PriceContext };

/** Source-specific extraction stops here. Never serialize people graphs, message text or model weights. */
export interface Replay extends Pick<InterruptionInput, 'readMin' | 'replyMin' | 'rule' | 'silently' | 'spoofed' |
  'observationGapFrac' | 'independence' | 'silentLoss' | 'mailKind' | 'senderOpenRate'> {
  base: MessageValue;
  price: PriceContext;
  want?: number;
}

export function snapshot(i: Inputs, want?: number): Replay {
  const { readMin, replyMin, rule, silently, spoofed, observationGapFrac, mailKind, senderOpenRate } = i;
  return {
    base: computeMessageValue(i), price: { ...i.priceCtx, silentDelaysMin: undefined }, want,
    readMin, replyMin, rule, silently, spoofed, observationGapFrac, mailKind, senderOpenRate,
    independence: independence(i), silentLoss: silentLoss(i.priceCtx, i.facts.shape === 'direct'),
  };
}

export function shift(p: number, logOdds: number) {
  if (!logOdds || p === 0 || p === 1) return p;
  return 1 / (1 + (1 / p - 1) * Math.exp(-logOdds));
}

/** Apply one urgency shift to the ordered cumulative probabilities, preserving their order. */
function waitOf(wait: MessageValue['urgency'], delta: number): MessageValue['urgency'] {
  if (!delta) return wait;
  const a = shift(wait[0], delta);
  const b = shift(Math.min(1, wait[0] + wait[1]), delta);
  const c = shift(Math.min(1, wait[0] + wait[1] + wait[2]), delta);
  return [a, b - a, c - b, 1 - c];
}

export function scorePreference(replay: Replay, facts: Facts, part: Participation, pref: Preference | null,
  readily: P.AttentionPrefs['readily'], ruleLabel?: string) {
  const { base, price, rule } = replay;
  const log = pref?.worth.mean ?? 0;
  const urgency = pref?.urgency.mean ?? 0;
  const cost = (pref?.timing.mean ?? 0) + (readily === 'less' ? 0.45 : readily === 'more' ? -0.45 : 0);
  const value: MessageValue = {
    ...base, worth: Math.max(0.05, Math.min(2.5, base.worth * Math.exp(log))),
    urgency: waitOf(base.urgency, urgency), preference: Math.tanh(log),
  };
  const decision = decideInterrupt(value, undefined, price, {
    ...replay, facts, part, explicitLogMult: log, priceParams: { switchLog: cost },
  });
  const loudness = rule === 'always' ? decision.band === 'sound' ? 100 : 79 : valueLoudness(decision);
  const silenced = replay.silently && (rule === 'always' ||
    (decision.band === 'show' && decision.spoilageSoundMin > decision.interruptCostMin && !price.quietHours));
  const reasons = valueReasons(decision, { rule: ruleLabel, silently: silenced, part });
  if (pref) {
    for (const aspect of ['worth', 'urgency', 'timing'] as const) {
      const { mean, top } = pref[aspect];
      if (!top.length || Math.abs(mean) < 0.001) continue;
      const r = top[0];
      const subject = r.id.startsWith('moment:') ? 'moment' : r.kind;
      const effect = aspect === 'timing' ? 'interruption cost' : aspect === 'urgency' ? 'urgency odds' : 'worth';
      reasons.push({ text: `Learned ${effect} ×${Math.exp(mean).toFixed(2)} · ${subject} (${r.source})`, by: 0 });
    }
  }
  const parts = replay.want == null ? undefined : {
    want: shift(replay.want, log), wait: value.urgency, owed: value.owed, moment: Math.exp(cost),
    ...(price.quietHours ? { quiet: true as const } : {}),
  };
  return { value, decision, loudness, reasons, parts };
}

export function preview(db: Database, id: string, now: number, readily: P.AttentionPrefs['readily'], r = messageContext(db, id)) {
  if (!r?.loud_view || !r.facts) return null;
  let view: StoredLoud, f: Facts, topics: string[];
  try {
    view = JSON.parse(r.loud_view);
    f = JSON.parse(r.facts);
    topics = r.words ? JSON.parse(r.words) : words(r.body ?? '');
  } catch {
    return null;
  }
  const replay = view?.replay;
  if (!replay || !view.live || !view.part || !f || !Array.isArray(topics)) return null;
  if (r.person) f.author = r.person;
  const s = subjects(f, topics, r.address);
  const model = preferences(db);
  const pref = model.forMessage(s, replay.price.desk, now);
  const run = (p: Preference) => scorePreference(replay, f, view.part!, p, readily, view.rule);
  const score = run(pref);
  const loud: StoredLoud = { ...view, band: score.decision.band, loudness: score.loudness, parts: score.parts,
    shadowVal: score.decision, messageValue: score.value, reasons: score.reasons };
  const without = (removed: Partial<Subjects>) => score.loudness - run(model.forMessage({ ...s, ...removed }, replay.price.desk, now)).loudness;
  const points = () => ({
    person: without({ person: undefined, sender: undefined }),
    chat: without({ chat: undefined, place: undefined }),
    topic: without({ topics: undefined }),
    wait: score.loudness - run({ ...pref, urgency: { ...pref.urgency, mean: 0 } }).loudness,
    moment: score.loudness - run({ ...pref, timing: { ...pref.timing, mean: 0 } }).loudness,
  });
  return { loud, points, pref };
}
