/**
 * Notice urgency, the local judge and rules supply the prior. The shared preference estimate
 * covers the group and sender. Catch-up, read and stale notices receive a rating only.
 * The two legacy probabilities remain available to earlier clients and the fallback scorer.
 */
import type * as P from '@dither-chat/protocol';
import { ALERT_BAR, describeWeight, importance, judgedAlert, learnedFrom, NOTIFIED, predict, TIER_NAME, UNJUDGED, words as wordsOf, type Facts, type Level, type Model, type Namer } from '../learn.ts';
import { BAND_DECISION, type Participation } from '../loudness.ts';
import type { StoredLoud } from '../store.ts';
import { subjects, type Subjects } from '../evidence.ts';
import type { Preference } from '../preferences.ts';
import { scorePreference, shift, snapshot } from '../preference-score.ts';
import { noticeWaitVector, type PriceContext } from '../value.ts';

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
  preference?: (s: Subjects) => Preference;
  readily?: P.AttentionPrefs['readily'];
  /** Expected read and reply durations in minutes (timecost.ts). */
  readMin?: number;
  replyMin?: number;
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
  const pref = c.preference?.(subjects(facts, words)) ?? null;
  const dNow = new Date(c.now);
  const priceCtx: PriceContext = c.priceCtx ?? {
    desk: false,
    inChat: false,
    hour: dNow.getHours() + dNow.getMinutes() / 60,
    weekend: dNow.getDay() === 0 || dNow.getDay() === 6,
    sinceSoundMs: null,
  };
  const wait = noticeWaitVector(n.urgency, c.judge);
  const pReply = n.urgency === 'high' ? 0.7 : n.urgency === 'low' ? (c.keyword ? 0.15 : 0.02) : Math.max(facts.mention ? 0.45 : 0.15, c.judge ?? 0);
  const part: Participation = {
    intimacy: facts.mention ? 0.8 : 0.35,
    recent: 0,
    habit: 0,
    ...(c.readAffinity ? { read: c.readAffinity } : {}),
  };
  const rule = c.rule?.level === 'all' ? ('always' as const) : c.rule?.level === 'digest' ? ('list' as const) : undefined;
  const valInput = {
    facts,
    part,
    wait,
    readMin: c.readMin ?? 0.25,
    replyMin: c.replyMin ?? 0.8,
    pReply,
    priceCtx,
    noticeUrgency: n.urgency,
    ...(rule ? { rule } : {}),
  };
  const replay = snapshot({ ...valInput, confidence: c.judge != null ? 0.9 : 0.5 });
  const ruleLabel = c.rule?.level === 'all' ? `Always alert: ${c.rule.source}` : c.rule?.level === 'digest' ? `List only: ${c.rule.source}` : undefined;
  const { value: messageValue, decision: shadowVal, loudness: finalLoudness, reasons: valReasons } =
    scorePreference(replay, facts, part, pref, c.readily ?? 'learned', ruleLabel);
  const loud: StoredLoud = {
    loudness: finalLoudness,
    band: shadowVal.band,
    live: c.valueLive !== false,
    replay,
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
    if (!rule && pref && (pref.worth.mean || pref.urgency.mean || pref.timing.mean)) {
      const before = BAND_DECISION[scorePreference(replay, facts, part, null, c.readily ?? 'learned').decision.band];
      if (decision !== before) {
        reasons.push(`${TIER_NAME[decision]}, ${learnedFrom(decision, before)} (was ${TIER_NAME[before]})`);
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
      alert: round(shift(facts.start!.alert, pref?.urgency.mean ?? 0)),
      reasons,
      decidedBy,
      facts,
      words,
      hold,
      loud,
    };
  }

  const p = predict(c.model, facts, words);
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
