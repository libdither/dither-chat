/**
 * Triage of notices (docs/notices.md): the tier a notice lands in, from chat's model (learn.ts) and chat's marks.
 * Notices have no Conversation tier: an alert, a row on the list, below the list, or silent.
 *
 * In order:
 *   1. Its group (`ntg_`, a repository, an app) or its account muted by a rule of yours: silent.
 *   2. Always alert on the group or the account: an alert.
 *   3. Else its two chances, which start from the source's urgency and move with your marks:
 *        high    alert 0.7, importance 0.9
 *        normal  alert from the local model's answer (the stop-now question, held to ALERT_BAR.other), importance 0.72
 *                (over the list's default level of 0.6 by a margin, so a little of what chat learned cannot sink it)
 *        low     alert 0.01, importance 0.15 (the local model is not asked)
 *      One that says one of your keywords starts at least as important as what the network notifies (NOTIFIED, 0.8):
 *      on the list, never an alert by itself.
 *      An alert at even odds or more; else on the list at your level of importance or more; else below it. List only
 *      on the group or the account keeps it from alerting.
 *   4. What came by a catch-up, was read already or came in late is rated but notifies nobody.
 *
 * The start is kept in the facts (`Facts.start`), so learning from a mark starts where the decision did.
 */
import type * as P from '@dither-chat/protocol';
import { ALERT_BAR, describeWeight, importance, judgedAlert, learnedFrom, NOTIFIED, predict, TIER_NAME, UNJUDGED, wordDelta, words as wordsOf, type Facts, type Level, type Model, type Namer } from '../learn.ts';
import type { GraphPriors, NeighborObservation } from '../graph-priors.ts';
import { BAND_DECISION, type Participation } from '../loudness.ts';
import type { StoredLoud } from '../store.ts';
import { noticeWaitVector, computeMessageValue, decideInterrupt, scoreValue, valueLoudness, valueReasons, type PriceContext, type PriceParams } from '../value.ts';

const MIN = 60_000;

export const NOTICE_TRIAGE = {
  /** A notice raised longer ago than this when it comes here notifies nobody (the hub was away). */
  freshMs: 60 * MIN,
  /** The local model reads at most this much of the title and body. */
  judgeChars: 500,
};

export type Urgency = P.NoticeUrgency;

/** Where the chances start, by the source's urgency; `judge`, the local model's answer, for a normal one. */
export function startOf(urgency: Urgency, judge?: number): P.TriageProbs {
  if (urgency === 'high') return { alert: 0.7, important: 0.9 };
  if (urgency === 'low') return { alert: 0.01, important: 0.15 };
  return { alert: judge === undefined ? UNJUDGED : round(judgedAlert(judge, ALERT_BAR.other)), important: 0.72 };
}

/** Reasons that are about you by name: a mention, a review asked of you, an assignment. */
const ADDRESSED = new Set(['mention', 'team_mention', 'review_requested', 'assign']);

const SOURCES: Record<string, string> = { github: 'GitHub', telegram: 'Telegram', 'dither-accounts': 'dither-accounts' };
export const sourceName = (s: string) => SOURCES[s] ?? (s ? s[0].toUpperCase() + s.slice(1) : 'A service');

/** What a decision reads of a notice. */
export interface NoticeInput {
  group: string;
  account: string;
  source: string;
  title: string;
  body: string | null;
  url: string | null;
  reason: string | null;
  urgency: Urgency;
  actors: { name: string; url: string | null }[];
  at: number;
  unread: boolean;
}

/** The rule of yours that holds for it, the most specific first: its group, then its account. */
export interface NoticeRule {
  level: 'all' | 'digest' | 'none';
  /** "this group", "account GitHub": for the reason. */
  source: string;
}

export interface NoticeContext {
  model: Model;
  thresholds: P.TriageProbs;
  namer?: Namer | null;
  rule?: NoticeRule | null;
  /** One of your keywords it says. */
  keyword?: string | null;
  /** The local model's answer; absent when it was not asked or had none. */
  judge?: number;
  /** It was asked and did not answer in time. */
  unjudged?: boolean;
  /** Came by a catch-up (notify.list), not live: rated, never notifies. */
  catchUp?: boolean;
  now: number;
  /** Whether the physical value engine decides live (default true). */
  valueLive?: boolean;
  /** Observed moment context for attention pricing (value.ts). */
  priceCtx?: PriceContext;
  /** Learned pricing adjustments (value.ts). */
  priceParams?: PriceParams;
  /** Expected read and reply durations in minutes (timecost.ts). */
  readMin?: number;
  replyMin?: number;
  /** Soft person-graph priors and hindsight posteriors (value.ts). */
  priors?: GraphPriors | null;
  neighborLogMult?: ReadonlyMap<string, NeighborObservation>;
  explicitLogMult?: number;
  /** True when Hindsight is active for notices (even if this group has n = 0 evidence yet). */
  useHindsight?: boolean;
  /** Reading affinity for this notice group (0..1). */
  readAffinity?: number;
}

export interface NoticeDecision {
  decision: P.TriageDecision;
  importance: number | null;
  alert: number | null;
  reasons: string[];
  decidedBy: 'rules' | 'model' | 'learned';
  facts: Facts | null;
  words: string[];
  /** Why it notifies nobody though rated to; null when it may. */
  hold: string | null;
  /** Physical value breakdown for the Why sheet (loud_view). */
  loud?: StoredLoud;
}

/** Whether the local model is asked: a normal notice that no rule of yours decides. */
export const wantsJudge = (n: Pick<NoticeInput, 'urgency'>, c: Pick<NoticeContext, 'rule' | 'catchUp'>) => n.urgency === 'normal' && !c.catchUp && c.rule?.level !== 'none' && c.rule?.level !== 'all';

/** The text the local model reads and the model's words come from. */
export const textOf = (n: Pick<NoticeInput, 'title' | 'body'>) => `${n.title}${n.body ? `\n${n.body}` : ''}`;

/**
 * learn.ts's facts, from a notice. Chat's own flags (a reply, a question, @everyone, you active there) mean nothing
 * here and are left out, as is "mention" unless the reason is about you: so no "does not …" feature carries what chat
 * learned onto a notice.
 */
export function factsOf(n: NoticeInput, judge?: number, keyword = false): Facts {
  const a = n.actors[0];
  const start = startOf(n.urgency, judge);
  return {
    network: `notice:${n.source}`,
    shape: 'notice',
    conversation: n.group,
    spaces: [n.account],
    author: a ? (a.url ?? a.name) : null,
    bot: false,
    ...(n.reason && ADDRESSED.has(n.reason) ? { mention: true } : {}),
    ...(keyword ? { keyword: true } : {}),
    urgent: n.urgency === 'high',
    media: false,
    link: !!n.url,
    base: 'drop',
    ...(judge !== undefined ? { judge } : {}),
    start: keyword ? { ...start, important: Math.max(start.important, NOTIFIED) } : start,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const round = (x: number) => Math.round(x * 1000) / 1000;
const logit = (p: number) => {
  const c = Math.max(0.001, Math.min(0.999, p));
  return Math.log(c / (1 - c));
};

export function decideNotice(n: NoticeInput, c: NoticeContext): NoticeDecision {
  const src = sourceName(n.source);
  const said = `${src} says: ${n.reason ? n.reason.replace(/_/g, ' ') : 'a notice'} (${n.urgency})`;
  if (c.rule?.level === 'none') {
    return {
      decision: 'silent',
      importance: null,
      alert: null,
      reasons: [`Silenced: ${c.rule.source}`, said],
      decidedBy: 'rules',
      facts: null,
      words: [],
      hold: null,
      loud: { loudness: 0, band: 'unread', live: true, rule: 'Silenced', reasons: [{ text: `Silenced: ${c.rule.source}`, by: 0 }] },
    };
  }
  const facts = factsOf(n, c.judge, !!c.keyword);
  const words = wordsOf(textOf(n));
  const p = predict(c.model, facts, words);
  const start = facts.start!;
  const learnedImpDelta = logit(p.probs.important) - logit(start.important);
  const learnedAlertDelta = logit(p.probs.alert) - logit(start.alert);

  const dNow = new Date(c.now);
  const priceCtx: PriceContext = c.priceCtx ?? {
    desk: false,
    inChat: false,
    hour: dNow.getHours() + dNow.getMinutes() / 60,
    weekend: dNow.getDay() === 0 || dNow.getDay() === 6,
    sinceSoundMs: null,
  };
  const baseWait = noticeWaitVector(n.urgency, c.judge);
  let wait: [number, number, number, number] = [...baseWait];
  if (learnedAlertDelta < -0.5) {
    const scale = Math.exp(Math.max(-4, learnedAlertDelta * 1.5));
    const lost = wait[0] * (1 - scale);
    wait = [round(wait[0] * scale), wait[1], round(wait[2] + lost), wait[3]];
  } else if (learnedAlertDelta > 0.5 && c.rule?.level !== 'digest') {
    const boost = Math.min(0.75 - wait[0], (1 - Math.exp(-learnedAlertDelta * 0.8)) * 0.65);
    if (boost > 0) {
      const rest = Math.max(0.01, 1 - wait[0]);
      const rem = 1 - (wait[0] + boost);
      wait = [round(wait[0] + boost), round((wait[1] / rest) * rem), round((wait[2] / rest) * rem), round((wait[3] / rest) * rem)];
    }
  }
  const pReply = n.urgency === 'high' ? 0.7 : n.urgency === 'low' ? (c.keyword ? 0.15 : 0.02) : Math.max(facts.mention ? 0.45 : 0.15, c.judge ?? 0);
  const part: Participation = {
    intimacy: facts.mention ? 0.8 : 0.35,
    recent: 0,
    habit: 0,
    ...(c.readAffinity ? { read: c.readAffinity } : {}),
  };
  const hindsightOn = !!c.useHindsight || c.explicitLogMult !== undefined;
  const combinedExplicitLog = hindsightOn
    ? (c.explicitLogMult ?? 0) + Math.max(-1.0, Math.min(0.8, wordDelta(c.model, 'important', words) * 0.75))
    : Math.max(-2.5, Math.min(1.5, learnedImpDelta * 0.75));
  const rule = c.rule?.level === 'all' ? ('always' as const) : c.rule?.level === 'digest' ? ('list' as const) : undefined;
  const valInput = {
    facts,
    part,
    wait,
    readMin: c.readMin ?? 0.25,
    replyMin: c.replyMin ?? 0.8,
    pReply,
    priceCtx,
    ...(c.priceParams ? { priceParams: c.priceParams } : {}),
    ...(c.priors ? { priors: c.priors } : {}),
    authorKey: facts.author ?? null,
    ...(c.neighborLogMult ? { neighborLogMult: c.neighborLogMult } : {}),
    ...(Math.abs(combinedExplicitLog) >= 1e-4 ? { explicitLogMult: combinedExplicitLog } : {}),
    noticeUrgency: n.urgency,
    ...(rule ? { rule } : {}),
  };
  const messageValue = computeMessageValue({ ...valInput, confidence: c.judge != null ? 0.9 : 0.5 });
  const shadowVal = decideInterrupt(messageValue, priceCtx.silentDelaysMin, valInput.priceCtx, valInput);
  const finalLoudness = rule === 'always' ? 100 : valueLoudness(shadowVal);
  const ruleLabel = c.rule?.level === 'all' ? `Always alert: ${c.rule.source}` : c.rule?.level === 'digest' ? `List only: ${c.rule.source}` : undefined;
  const valReasons = valueReasons(shadowVal, { rule: ruleLabel, part });
  const loud: StoredLoud = {
    loudness: finalLoudness,
    band: shadowVal.band,
    live: c.valueLive !== false,
    reasons: valReasons,
    part,
    messageValue,
    shadowVal,
    ...(ruleLabel ? { rule: ruleLabel } : {}),
  };

  if (c.valueLive !== false) {
    const decision = BAND_DECISION[shadowVal.band];
    const reasons: string[] = [];
    let decidedBy: NoticeDecision['decidedBy'] = rule ? 'rules' : 'model';
    if (!rule && (Math.abs(hindsightOn ? combinedExplicitLog : learnedImpDelta) > 0.2 || Math.abs(learnedAlertDelta) > 0.2 || Math.abs(c.explicitLogMult ?? 0) > 0.1)) {
      const baseVal = scoreValue({ ...valInput, wait: baseWait, explicitLogMult: undefined, neighborLogMult: undefined });
      const before = BAND_DECISION[baseVal.band];
      if (decision !== before) {
        const head = decision === 'push' || before === 'push' ? 'alert' : 'important';
        const why = c.namer
          ? p.why
              .filter((w) => w.head === head && (!hindsightOn || head !== 'important' || w.feature.startsWith('w:')))
              .slice(0, 2)
              .map((w) => describeWeight(w.feature, w.head, w.by, c.namer!))
          : [];
        reasons.push(`${TIER_NAME[decision]}, ${learnedFrom(decision, before)} (was ${TIER_NAME[before]})`, ...why);
        decidedBy = 'learned';
      }
    }
    reasons.push(...valReasons.map((r) => r.text), said);
    if (c.keyword) reasons.push(`Says “${c.keyword}”, one of your keywords`);
    if (c.unjudged) reasons.push('The local model did not answer in time: not read for urgency');
    let hold: string | null = null;
    if (decision === 'push' || decision === 'quiet' || decision === 'digest') {
      if (c.catchUp) hold = 'Came by a catch-up: no notification';
      else if (!n.unread) hold = 'Already read: no notification';
      else if (c.now - n.at > NOTICE_TRIAGE.freshMs) hold = 'Came in late: no notification';
      if (hold) reasons.push(hold);
    }
    return {
      decision,
      importance: Math.round(finalLoudness) / 100,
      alert: round(p.probs.alert),
      reasons,
      decidedBy,
      facts,
      words,
      hold,
      loud,
    };
  }

  const th = c.thresholds;
  const reasons = [said];
  let decision: Level;
  let decidedBy: NoticeDecision['decidedBy'] = 'rules';
  if (c.rule?.level === 'all') {
    decision = 'push';
    reasons.unshift(`Always alert: ${c.rule.source}`);
  } else {
    const cap = c.rule?.level === 'digest';
    const tierOf = (q: P.TriageProbs): Level => (!cap && q.alert >= th.alert ? 'push' : q.important >= th.important ? 'digest' : 'drop');
    decision = tierOf(p.probs);
    const before = tierOf(facts.start!);
    if (decision === 'push') {
      const bar = ALERT_BAR.other;
      reasons.unshift(
        before !== 'push'
          ? 'Your marks made it an alert'
          : c.judge !== undefined
            ? `Reads as urgent: the local model's answer is ${c.judge} against a bar of ${bar}`
            : n.urgency === 'high'
              ? `${src} says it is urgent`
              : 'An alert',
      );
    } else if (decision === 'digest') reasons.unshift(`On the list: importance ${pct(p.probs.important)}, at or over your level of ${pct(th.important)}`);
    else reasons.unshift(`Below the list: importance ${pct(p.probs.important)}, under your level of ${pct(th.important)}`);
    if (c.keyword) reasons.push(`Says “${c.keyword}”, one of your keywords`);
    if (cap) reasons.push(`List only: ${c.rule!.source}`);
    if (c.unjudged) reasons.push('The local model did not answer in time: not read for urgency');
    if (decision !== before) {
      const head = decision === 'push' || before === 'push' ? 'alert' : 'important';
      const why = c.namer
        ? p.why
            .filter((w) => w.head === head)
            .slice(0, 2)
            .map((w) => describeWeight(w.feature, w.head, w.by, c.namer!))
        : [];
      reasons.unshift(`${TIER_NAME[decision]}, ${learnedFrom(decision, before)} (was ${TIER_NAME[before]})`, ...why);
      decidedBy = 'learned';
    }
  }
  const out: P.TriageDecision = decision;
  let hold: string | null = null;
  if (out === 'push' || out === 'digest') {
    if (c.catchUp) hold = 'Came by a catch-up: no notification';
    else if (!n.unread) hold = 'Already read: no notification';
    else if (c.now - n.at > NOTICE_TRIAGE.freshMs) hold = 'Came in late: no notification';
    if (hold) reasons.push(hold);
  }
  return { decision: out, importance: importance(p.probs), alert: round(p.probs.alert), reasons, decidedBy, facts, words, hold, loud };
}
