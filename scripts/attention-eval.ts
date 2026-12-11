/**
 * Unified concert evaluation, leave-one-module-out ablation, and regret attribution harness
 * for dither-chat's attention pipeline (timecost + graph-priors + value.ts vs live loudness.ts).
 *
 *   bun scripts/attention-eval.ts --snapshot [--days 14] [--ablate] [--diagnose] [--fast] [--json]
 *   bun scripts/attention-eval.ts --db <copy>.sqlite [--days 14] [--ablate] [--diagnose] [--fast]
 *
 * Strictly read-only. Prints aggregate counts, rates, and physical-minute metrics only — never
 * message text, names, or ids. Fits timecost and (unless --fast) causal attention-time graph
 * strictly before the evaluation window to prevent temporal leakage.
 */
import { resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { attentionTime } from '../packages/hub/src/attention-time.ts';
import { buildGraphPriors, identityKeyMap, type GraphPriors } from '../packages/hub/src/graph-priors.ts';
import type { Facts } from '../packages/hub/src/learn.ts';
import type { Participation } from '../packages/hub/src/loudness.ts';
import { fitTimeCost, loadVisitObs, logNormalNll, predictTimeCost, type TimeCostModel } from '../packages/hub/src/timecost.ts';
import { inferAttentionPrice, scoreValue, type ValueDecision } from '../packages/hub/src/value.ts';
import { findLatestSnapshot, openReadOnlyDb } from './notif-status.ts';

type Row = Record<string, any>;
const DAY = 86_400_000;

const args = process.argv.slice(2);
const opt = (n: string): string | undefined => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};
const flag = (n: string) => args.includes(`--${n}`);

const rawPath = opt('db') ? resolve(opt('db')!) : flag('snapshot') ? findLatestSnapshot(opt('snapshot')) : null;
if (!rawPath) {
  console.error('usage: bun scripts/attention-eval.ts (--db <copy>.sqlite | --snapshot) [--days 14] [--ablate] [--diagnose] [--fast] [--json]');
  process.exit(2);
}

const days = Math.max(3, Number(opt('days') ?? 14));
const doAblate = flag('ablate');
const doDiagnose = flag('diagnose');
const fast = flag('fast');
const asJson = flag('json');

const db = openReadOnlyDb(rawPath);

const maxTs = Number((db.query('SELECT max(created_at) AS t FROM triage WHERE loud_view IS NOT NULL').get() as Row | null)?.t ?? Date.now());
const splitAt = maxTs - days * DAY;

// 1. Causal person-graph priors strictly before eval window (unless --fast)
let priors: GraphPriors | null = null;
let graphMs = 0;
if (!fast) {
  const g0 = performance.now();
  const run = attentionTime(db, new Date(splitAt), splitAt);
  const { keyOf, bots } = identityKeyMap(db);
  priors = buildGraphPriors(run, { keyOf, bots });
  graphMs = Math.round(performance.now() - g0);
}

// 2. Fit Empirical-Bayes timecost strictly before eval window & score held-out visits
const trainVisits = loadVisitObs(db, { since: splitAt - 90 * DAY, until: splitAt });
const testVisits = loadVisitObs(db, { since: splitAt + 1, until: maxTs });
const timeModel: TimeCostModel = fitTimeCost(trainVisits, priors, { now: splitAt });
const timeModelNoGraph: TimeCostModel = fitTimeCost(trainVisits, null, { now: splitAt, useGraph: false });

function evalTime(model: TimeCostModel, pr: GraphPriors | null) {
  let rN = 0, rNll = 0, rMae = 0, rCov50 = 0, rCov80 = 0;
  let yN = 0, yNll = 0, yMae = 0, yCov50 = 0, yCov80 = 0;
  for (const v of testVisits) {
    const est = predictTimeCost(model, { conversationId: v.conversationId, personKey: v.personKey, shape: v.shape, phone: v.phone, owed: v.owed }, pr);
    const z = Math.log(Math.max(3, v.activeSec) / 60);
    if (v.replied) {
      yN++;
      yNll += logNormalNll(v.activeSec, est.replyLogMu, est.replyLogSigma);
      const err = Math.abs(z - est.replyLogMu);
      yMae += err;
      if (err <= 0.6745 * est.replyLogSigma) yCov50++;
      if (err <= 1.2816 * est.replyLogSigma) yCov80++;
    } else {
      rN++;
      rNll += logNormalNll(v.activeSec, est.readLogMu, est.readLogSigma);
      const err = Math.abs(z - est.readLogMu);
      rMae += err;
      if (err <= 0.6745 * est.readLogSigma) rCov50++;
      if (err <= 1.2816 * est.readLogSigma) rCov80++;
    }
  }
  const agg = (n: number, nll: number, mae: number, c50: number, c80: number) => ({
    n,
    nll: n ? round3(nll / n) : null,
    logMae: n ? round3(mae / n) : null,
    cov50: n ? round3(c50 / n) : null,
    cov80: n ? round3(c80 / n) : null,
  });
  return { read: agg(rN, rNll, rMae, rCov50, rCov80), reply: agg(yN, yNll, yMae, yCov50, yCov80) };
}

const timeMetrics = evalTime(timeModel, priors);

// 3. Load eval-window triage rows + notification & visit outcomes + explicit answers
interface EvalEvent {
  msgId: string;
  cid: string;
  ts: number;
  shape: string;
  authorKey: string | null;
  facts: Facts;
  part: Participation;
  wait: [number, number, number, number];
  owed: number;
  liveBand: P.LoudBand;
  rule?: 'always' | 'list';
  silently: boolean;
  quietHours: boolean;
  desk: boolean;
  inChat: boolean;
  recentSpeakers: string[];
  /** Observed outcomes */
  notified: boolean;
  liveSounded: boolean;
  tapped: boolean;
  dismissedOnly: boolean;
  quickAct: boolean;
  explicitTarget: 'up' | 'down' | null;
}

// Preload visits in eval window for fast inChat & quickAct checks
const visitsByConv = new Map<string, { start: number; end: number; sent: number }[]>();
const allVisitEnds: number[] = [];
for (const r of db
  .query(`SELECT conversation_id AS cid, start_at, end_at, sent FROM visit WHERE end_at >= ? AND start_at <= ? ORDER BY start_at ASC`)
  .all(splitAt - 10 * 60_000, maxTs + 30 * 60_000) as Row[]) {
  allVisitEnds.push(Number(r.end_at));
  if (!r.cid) continue;
  let l = visitsByConv.get(r.cid as string);
  if (!l) visitsByConv.set(r.cid as string, (l = []));
  l.push({ start: Number(r.start_at), end: Number(r.end_at), sent: Number(r.sent) });
}
allVisitEnds.sort((a, b) => a - b);

function wasInChat(ts: number): boolean {
  // Binary search for any visit ending in [ts - 5m, ts]
  let lo = 0, hi = allVisitEnds.length;
  const minEnd = ts - 5 * 60_000;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (allVisitEnds[mid] < minEnd) lo = mid + 1;
    else hi = mid;
  }
  return lo < allVisitEnds.length && allVisitEnds[lo] <= ts;
}

function hadQuickVisit(cid: string, ts: number): boolean {
  const list = visitsByConv.get(cid);
  if (!list) return false;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start < ts) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < list.length && list[i].start <= ts + 15 * 60_000; i++) {
    return true;
  }
  return false;
}

// Explicit answers in eval window
const explicitByMsg = new Map<string, 'up' | 'down'>();
for (const r of db.query(`SELECT message_id, answer FROM attn_answer WHERE at >= ?`).all(splitAt) as Row[]) {
  const a = r.answer as string;
  if (['sound', 'worth', 'sooner', 'louder', 'should_alert'].includes(a)) explicitByMsg.set(r.message_id as string, 'up');
  else if (['could_wait', 'shouldnt', 'quieter', 'alert_wrong', 'inbox', 'show'].includes(a)) explicitByMsg.set(r.message_id as string, 'down');
}

// Notification outcomes by message_id
const notifByMsg = new Map<string, { sounded: boolean; tapped: boolean; dismissedOnly: boolean }>();
for (const r of db
  .query(
    `SELECT message_id,
            max(CASE WHEN COALESCE(alert, 0) > 0 AND accepted > 0 THEN 1 ELSE 0 END) AS sounded,
            max(CASE WHEN tapped_at IS NOT NULL OR visit_id IS NOT NULL OR replied_at IS NOT NULL THEN 1 ELSE 0 END) AS tapped,
            max(CASE WHEN dismissed_at IS NOT NULL AND tapped_at IS NULL AND visit_id IS NULL AND replied_at IS NULL THEN 1 ELSE 0 END) AS dism_only
     FROM notification
     WHERE sent_at >= ? AND message_id IS NOT NULL AND accepted > 0
     GROUP BY message_id`,
  )
  .all(splitAt) as Row[]) {
  notifByMsg.set(r.message_id as string, {
    sounded: Boolean(r.sounded),
    tapped: Boolean(r.tapped),
    dismissedOnly: Boolean(r.dism_only),
  });
}

// Load triage events chronologically so we can track per-conv 10-min burst speakers & simulated sound cascade
const triageRows = db
  .query(
    `SELECT t.message_id AS id, m.conversation_id AS cid, m.ts AS ts, c.shape AS shape,
            COALESCE(i.person_id, m.author_id) AS author_key,
            t.facts AS facts, t.loud_view AS loud_view
     FROM triage t
     JOIN message m ON m.id = t.message_id
     JOIN conversation c ON c.id = m.conversation_id
     LEFT JOIN identity i ON i.id = m.author_id
     WHERE t.created_at > ? AND t.created_at <= ?
       AND t.facts IS NOT NULL AND t.loud_view IS NOT NULL
       AND t.decision != 'silent'
     ORDER BY m.ts ASC`,
  )
  .all(splitAt, maxTs) as Row[];

const events: EvalEvent[] = [];
const burstByConv = new Map<string, { ts: number; key: string }[]>();

for (const r of triageRows) {
  let facts: Facts;
  let lv: any;
  try {
    facts = JSON.parse(r.facts as string);
    lv = JSON.parse(r.loud_view as string);
  } catch {
    continue;
  }
  if (!lv?.parts?.wait || !lv?.band) continue;
  const cid = r.cid as string;
  const ts = Number(r.ts);
  const authorKey = (r.author_key as string | null) ?? facts.author ?? null;

  // Track recent speakers within 10 min in same conversation (excluding current author)
  let burst = burstByConv.get(cid);
  if (!burst) burstByConv.set(cid, (burst = []));
  while (burst.length && ts - burst[0].ts > 10 * 60_000) burst.shift();
  const recentSpeakers = [...new Set(burst.map((b) => b.key).filter((k) => k !== authorKey))];
  if (authorKey) burst.push({ ts, key: authorKey });

  const moments: string[] = Array.isArray(lv.moment) ? lv.moment : [];
  const rule = lv.rule === 'Always alert' ? 'always' : lv.rule === 'List only' ? 'list' : undefined;
  const reasons: { text: string }[] = Array.isArray(lv.reasons) ? lv.reasons : [];
  const silently = reasons.some((x) => typeof x?.text === 'string' && x.text.startsWith('Sent silently:'));
  const notif = notifByMsg.get(r.id as string);
  const quickAct = Boolean(notif?.tapped) || hadQuickVisit(cid, ts);

  events.push({
    msgId: r.id as string,
    cid,
    ts,
    shape: (r.shape as string) || facts.shape,
    authorKey,
    facts,
    part: lv.part ?? { intimacy: facts.shape === 'direct' ? 1 : 0.3, recent: 0, habit: 0 },
    wait: lv.parts.wait,
    owed: Number(lv.parts.owed ?? 0),
    liveBand: lv.band === 'next' ? 'show' : lv.band,
    rule,
    silently,
    quietHours: Boolean(lv.parts.quiet),
    desk: moments.includes('desk'),
    inChat: wasInChat(ts),
    recentSpeakers,
    notified: Boolean(notif),
    liveSounded: Boolean(notif?.sounded),
    tapped: Boolean(notif?.tapped),
    dismissedOnly: Boolean(notif?.dismissedOnly),
    quickAct,
    explicitTarget: explicitByMsg.get(r.id as string) ?? null,
  });
}

interface PolicyVariant {
  name: string;
  mode: 'live' | 'value';
  useTimecost?: boolean;
  useGraph?: boolean;
  usePrice?: boolean;
  useBurst?: boolean;
}

interface PolicyReport {
  name: string;
  n: number;
  soundsPerDay: number;
  deskSoundsPerDay: number;
  showPerDay: number;
  groupShowPerDay: number;
  switchMinPerDay: number;
  quickShowRecall: number;
  quickSoundRecall: number;
  dismissedSounds: number;
  explicitAgree: number | null;
  explicitN: number;
  proxyRegretPerDay: number;
}

function runVariant(v: PolicyVariant): { report: PolicyReport; bands: P.LoudBand[] } {
  let sounds = 0, deskSounds = 0, shows = 0, groupShows = 0;
  let switchMinTotal = 0;
  let quickTotal = 0, quickSound = 0, quickShowOrSound = 0;
  let dismissedSounds = 0;
  let expN = 0, expOk = 0;
  let regretTotal = 0;
  let lastSoundTs: number | null = null;
  const bands: P.LoudBand[] = new Array(events.length);

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const d = new Date(e.ts);
    const hour = d.getHours() + d.getMinutes() / 60;
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    const sinceSoundMs = v.useBurst === false ? null : lastSoundTs !== null ? e.ts - lastSoundTs : null;

    // Reference physical price for evaluating switch cost consistently across ALL variants (including live!)
    const truePrice = inferAttentionPrice({ desk: e.desk, inChat: e.inChat, hour, weekend, sinceSoundMs: lastSoundTs !== null ? e.ts - lastSoundTs : null });

    let band: P.LoudBand;
    let dec: ValueDecision | null = null;
    if (v.mode === 'live') {
      band = e.liveBand;
    } else {
      const pr = v.useGraph === false ? null : priors;
      const tm = v.useGraph === false ? timeModelNoGraph : timeModel;
      const est =
        v.useTimecost === false
          ? { readMin: 0.5, replyMin: 1.5 }
          : predictTimeCost(tm, { conversationId: e.cid, personKey: e.authorKey, shape: e.shape, owed: e.owed > 0.2, pReply: e.owed }, pr);
      const priceCtx =
        v.usePrice === false
          ? { desk: false, inChat: false, hour: 14, weekend: false, sinceSoundMs, quietHours: e.quietHours }
          : { desk: e.desk, inChat: e.inChat, hour, weekend, sinceSoundMs, quietHours: e.quietHours };
      dec = scoreValue({
        facts: e.facts,
        part: e.part,
        wait: e.wait,
        readMin: est.readMin,
        replyMin: est.replyMin,
        pReply: e.owed,
        priceCtx,
        priors: pr,
        authorKey: e.authorKey,
        recentSpeakers: v.useGraph === false ? undefined : e.recentSpeakers,
        rule: e.rule,
        silently: e.silently,
      });
      band = dec.band;
    }

    bands[i] = band;
    if (band === 'sound') {
      sounds++;
      if (e.desk) deskSounds++;
      switchMinTotal += truePrice.lambda * truePrice.switchMin;
      lastSoundTs = e.ts;
      if (e.dismissedOnly) {
        dismissedSounds++;
        regretTotal += truePrice.lambda * truePrice.switchMin;
      } else if (!e.quickAct && e.notified) {
        // Unengaged sound pays half-weighted switch regret (may have glanced on lock screen)
        regretTotal += 0.5 * truePrice.lambda * truePrice.switchMin;
      }
    } else if (band === 'show') {
      shows++;
      if (e.shape === 'group') groupShows++;
    }

    if (e.quickAct) {
      quickTotal++;
      if (band === 'sound') quickSound++;
      if (band === 'sound' || band === 'show') quickShowOrSound++;
      // Missed quick-act urgency penalty if dropped below Show on a direct/urgent message
      if ((band === 'inbox' || band === 'unread') && (e.facts.shape === 'direct' || e.facts.mention || e.facts.reply)) {
        regretTotal += 1.0 * (e.wait[0] * 3.0 + e.wait[1] * 0.8);
      }
    }

    if (e.explicitTarget) {
      expN++;
      if (e.explicitTarget === 'up' && (band === 'sound' || band === 'show')) expOk++;
      if (e.explicitTarget === 'down' && band !== 'sound') expOk++;
    }
  }

  return {
    bands,
    report: {
      name: v.name,
      n: events.length,
      soundsPerDay: round2(sounds / days),
      deskSoundsPerDay: round2(deskSounds / days),
      showPerDay: round2(shows / days),
      groupShowPerDay: round2(groupShows / days),
      switchMinPerDay: round2(switchMinTotal / days),
      quickShowRecall: quickTotal ? round3(quickShowOrSound / quickTotal) : 0,
      quickSoundRecall: quickTotal ? round3(quickSound / quickTotal) : 0,
      dismissedSounds,
      explicitAgree: expN ? round3(expOk / expN) : null,
      explicitN: expN,
      proxyRegretPerDay: round2(regretTotal / days),
    },
  };
}

const variants: PolicyVariant[] = [
  { name: 'live (loudness.ts)', mode: 'live' },
  { name: 'value.ts (full)', mode: 'value', useTimecost: true, useGraph: true, usePrice: true, useBurst: true },
  ...(doAblate
    ? [
        { name: '  - no timecost (flat)', mode: 'value' as const, useTimecost: false, useGraph: true, usePrice: true, useBurst: true },
        { name: '  - no graph priors/neff', mode: 'value' as const, useTimecost: true, useGraph: false, usePrice: true, useBurst: true },
        { name: '  - no inferred price', mode: 'value' as const, useTimecost: true, useGraph: true, usePrice: false, useBurst: true },
        { name: '  - no burst cascade', mode: 'value' as const, useTimecost: true, useGraph: true, usePrice: true, useBurst: false },
      ]
    : []),
];

const results = variants.map(runVariant);
const liveBands = results[0].bands;
const fullBands = results[1].bands;

// Optional diagnostic transition breakdown by shape (counts & rates only)
const transitions: Record<string, { n: number; quickAct: number; dism: number }> = {};
if (doDiagnose) {
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (liveBands[i] === fullBands[i]) continue;
    const key = `${e.shape.padEnd(7)} ${liveBands[i].padEnd(6)} -> ${fullBands[i].padEnd(6)}`;
    const cell = (transitions[key] ??= { n: 0, quickAct: 0, dism: 0 });
    cell.n++;
    if (e.quickAct) cell.quickAct++;
    if (e.dismissedOnly) cell.dism++;
  }
}

const payload = {
  windowDays: days,
  events: events.length,
  trainVisits: trainVisits.length,
  testVisits: testVisits.length,
  graphMs,
  timeMetrics,
  policies: results.map((r) => r.report),
  ...(doDiagnose ? { transitions } : {}),
};

if (asJson) {
  console.log(JSON.stringify(payload, null, 2));
  db.close();
  process.exit(0);
}

console.log(`Attention Concert Eval (last ${days}d: ${events.length} triaged msgs, ${trainVisits.length} train / ${testVisits.length} held-out visits${fast ? ', --fast' : `, causal graph ${graphMs}ms`})\n`);
console.log('1. Held-out Visit Duration Calibration (timecost.ts):');
console.log(`   read-only (n=${timeMetrics.read.n}): NLL=${timeMetrics.read.nll ?? '—'}  logMAE=${timeMetrics.read.logMae ?? '—'}  cov50=${pct(timeMetrics.read.cov50)}  cov80=${pct(timeMetrics.read.cov80)}`);
console.log(`   replied   (n=${timeMetrics.reply.n}): NLL=${timeMetrics.reply.nll ?? '—'}  logMAE=${timeMetrics.reply.logMae ?? '—'}  cov50=${pct(timeMetrics.reply.cov50)}  cov80=${pct(timeMetrics.reply.cov80)}\n`);

console.log('2. Interruption Policy & Attribution (physical units):');
console.log('variant                    snd/d  desk/d  show/d  grpSh/d  swMin/d  qRec   qSnd   dismSnd  expAcc  regret/d');
for (const { report: r } of results) {
  console.log(
    `${r.name.padEnd(25)} ${String(r.soundsPerDay.toFixed(1)).padStart(6)} ${String(r.deskSoundsPerDay.toFixed(1)).padStart(7)} ${String(r.showPerDay.toFixed(1)).padStart(7)} ${String(r.groupShowPerDay.toFixed(1)).padStart(8)} ${String(r.switchMinPerDay.toFixed(1)).padStart(8)} ${pct(r.quickShowRecall).padStart(6)} ${pct(r.quickSoundRecall).padStart(6)} ${String(r.dismissedSounds).padStart(8)} ${(r.explicitAgree !== null ? pct(r.explicitAgree) : '—').padStart(7)} ${String(r.proxyRegretPerDay.toFixed(1)).padStart(9)}`,
  );
}

if (doDiagnose) {
  console.log('\n3. Top Policy Disagreements (live -> value.ts, counts & outcome rates only):');
  const sorted = Object.entries(transitions).sort((a, b) => b[1].n - a[1].n).slice(0, 12);
  for (const [k, v] of sorted) {
    console.log(`   ${k}  n=${String(v.n).padStart(4)}  quickAct=${pct(v.quickAct / v.n).padStart(5)}  dismOnly=${pct(v.dism / v.n).padStart(5)}`);
  }
}

db.close();

function round2(x: number) {
  return Math.round(x * 100) / 100;
}
function round3(x: number) {
  return Math.round(x * 1000) / 1000;
}
function pct(x: number | null) {
  return x === null ? '—' : `${(100 * x).toFixed(0)}%`;
}
