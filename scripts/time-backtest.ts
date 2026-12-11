/**
 * Temporal held-out backtest & ablation harness for the Empirical-Bayes visit duration model (timecost.ts).
 *
 *   bun scripts/time-backtest.ts (--db <copy>.sqlite | --snapshot) [--json]
 *
 * Splits chat visits chronologically (70% train / 30% held-out test, with causal graph priors built strictly before
 * the split timestamp!) and evaluates read-only vs reply visits on:
 *   - Log-normal NLL (proper scoring rule for both mean AND uncertainty sigma)
 *   - Log-MAE (median multiplicative error exp(MAE))
 *   - Calibration coverage (% of actual visits inside the predicted 50% / 80% intervals)
 *   - Leave-one-component-out ablations (global shape vs +person/conv EB vs +graph neighborhood vs +context),
 *     reported both overall and on cold-start conversations (< 3 prior visits in train).
 *
 * Prints aggregate counts and scores only — never message text, names or ids.
 */
import { resolve } from 'node:path';
import { attentionTime } from '../packages/hub/src/attention-time.ts';
import { buildGraphPriors, identityKeyMap, type GraphPriors } from '../packages/hub/src/graph-priors.ts';
import { fitTimeCost, logNormalNll, predictTimeCost, type TimeCostModel, type VisitObs } from '../packages/hub/src/timecost.ts';
import { findLatestSnapshot, openReadOnlyDb } from './notif-status.ts';

type Row = Record<string, any>;

const args = process.argv.slice(2);
const opt = (n: string): string | undefined => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};
const flag = (n: string) => args.includes(`--${n}`);
const rawPath = opt('db') ? resolve(opt('db')!) : flag('snapshot') ? findLatestSnapshot(opt('snapshot')) : null;
if (!rawPath) {
  console.error('usage: bun scripts/time-backtest.ts (--db <copy>.sqlite | --snapshot) [--json]');
  process.exit(2);
}

const PHONE = /android|iphone|ipad|ios/i;
const db = openReadOnlyDb(rawPath);

// Pull chat visits with active dwell time and DM peer person key (zero text).
const dmPeer = new Map<string, string>();
const selfIds = new Set(
  (db.query(`SELECT self_identity AS id FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM identity i JOIN person p ON p.id = i.person_id WHERE p.is_self = 1`).all() as Row[]).map(
    (r) => r.id as string,
  ),
);
for (const r of db
  .query(`SELECT p.conversation_id, i.id, i.person_id FROM participant p JOIN conversation c ON c.id = p.conversation_id AND c.shape = 'direct' JOIN identity i ON i.id = p.identity_id`)
  .all() as Row[]) {
  if (!selfIds.has(r.id)) dmPeer.set(r.conversation_id, r.person_id ?? r.id);
}

const rawVisits = db
  .query(
    `SELECT v.conversation_id, v.person_id, c.shape, v.active, v.sent, v.start_at, v.end_at, v.device_label, v.owed_shown
     FROM visit v JOIN conversation c ON c.id = v.conversation_id
     WHERE v.active >= 3 AND v.conversation_id IS NOT NULL AND c.shape IN ('direct', 'group', 'channel', 'thread')
     ORDER BY v.start_at`,
  )
  .all() as Row[];

// Compute unread message count & character length waiting since the previous visit in each conversation (indexed, no text read).
const backlogQ = db.query(
  `SELECT count(*) AS n, COALESCE(sum(length(body)), 0) AS chars
   FROM message
   WHERE conversation_id = ? AND ts > ? AND ts <= ? AND deleted = 0`,
);
const prevEnd = new Map<string, number>();
const DAY = 86_400_000;
const visits: VisitObs[] = rawVisits.map((r) => {
  const cid = r.conversation_id as string;
  const start = r.start_at as number;
  const since = Math.max(start - 7 * DAY, prevEnd.get(cid) ?? start - DAY);
  const b = backlogQ.get(cid, since, start) as Row;
  prevEnd.set(cid, Math.max(start, (r.end_at as number | null) ?? start));
  return {
    conversationId: cid,
    personKey: (r.person_id as string | null) ?? dmPeer.get(cid) ?? null,
    shape: r.shape as string,
    activeSec: r.active as number,
    replied: (r.sent ?? 0) > 0,
    at: start,
    phone: PHONE.test(String(r.device_label ?? '')),
    unread: (b?.n as number) ?? 0,
    unreadChars: (b?.chars as number) ?? 0,
    owed: (r.owed_shown ?? 0) > 0,
  };
});

if (visits.length < 100) {
  console.error(`Not enough visits (${visits.length}) to run temporal backtest.`);
  process.exit(1);
}

const splitIdx = Math.floor(visits.length * 0.7);
const train = visits.slice(0, splitIdx);
const test = visits.slice(splitIdx);
const splitAt = train[train.length - 1].at;

// Build strictly causal graph priors using ONLY messages/voice strictly <= splitAt!
const t0 = performance.now();
const { keyOf, bots } = identityKeyMap(db);
const causalRun = attentionTime(db, new Date(splitAt), splitAt);
const priors = buildGraphPriors(causalRun, { keyOf, bots });
const graphMs = Math.round(performance.now() - t0);

const trainConvCounts = new Map<string, number>();
for (const v of train) trainConvCounts.set(v.conversationId, (trainConvCounts.get(v.conversationId) ?? 0) + 1);

interface EvalRow {
  label: string;
  n: number;
  nll: number;
  logMae: number;
  multErr: number;
  cov50: number;
  cov80: number;
  coldN: number;
  coldNll: number;
  coldLogMae: number;
}

function evalVariant(label: string, subset: VisitObs[], model: TimeCostModel, usePriors: GraphPriors | null, mode: 'read' | 'reply', shapeOnly = false): EvalRow {
  let nll = 0;
  let mae = 0;
  let c50 = 0;
  let c80 = 0;
  let coldN = 0;
  let coldNll = 0;
  let coldMae = 0;
  for (const v of subset) {
    const est = shapeOnly
      ? predictTimeCost(model, { conversationId: '__none__', personKey: null, shape: v.shape }, null)
      : predictTimeCost(model, { conversationId: v.conversationId, personKey: v.personKey, shape: v.shape, phone: v.phone, unread: v.unread, unreadChars: v.unreadChars, owed: v.owed }, usePriors);
    const mu = mode === 'reply' ? est.replyLogMu : est.readLogMu;
    const sig = mode === 'reply' ? est.replyLogSigma : est.readLogSigma;
    const z = Math.log(Math.max(3, v.activeSec) / 60);
    const err = Math.abs(z - mu);
    const l = logNormalNll(v.activeSec, mu, sig);
    nll += l;
    mae += err;
    if (err <= 0.6745 * sig) c50++;
    if (err <= 1.2816 * sig) c80++;
    if ((trainConvCounts.get(v.conversationId) ?? 0) < 3) {
      coldN++;
      coldNll += l;
      coldMae += err;
    }
  }
  const n = Math.max(1, subset.length);
  const logMae = mae / n;
  return {
    label,
    n: subset.length,
    nll: nll / n,
    logMae,
    multErr: Math.exp(logMae),
    cov50: c50 / n,
    cov80: c80 / n,
    coldN,
    coldNll: coldN ? coldNll / coldN : 0,
    coldLogMae: coldN ? coldMae / coldN : 0,
  };
}

const mNoGraphNoCtx = fitTimeCost(train, null, { now: splitAt, useGraph: false, useContext: false });
const mGraphNoCtx = fitTimeCost(train, priors, { now: splitAt, useGraph: true, useContext: false });
const mNoGraphCtx = fitTimeCost(train, null, { now: splitAt, useGraph: false, useContext: true });
const mFull = fitTimeCost(train, priors, { now: splitAt, useGraph: true, useContext: true });

const testRead = test.filter((v) => !v.replied);
const testReply = test.filter((v) => v.replied);

const runMode = (mode: 'read' | 'reply', sub: VisitObs[]) => [
  evalVariant('shape only', sub, mNoGraphNoCtx, null, mode, true),
  evalVariant('EB conv/person', sub, mNoGraphNoCtx, null, mode),
  evalVariant('EB + graph', sub, mGraphNoCtx, priors, mode),
  evalVariant('EB + context', sub, mNoGraphCtx, null, mode),
  evalVariant('full (EB+graph+ctx)', sub, mFull, priors, mode),
];

const results = {
  counts: { total: visits.length, train: train.length, test: test.length, testRead: testRead.length, testReply: testReply.length, graphMs },
  ebParams: {
    read: { sigmaW: Math.sqrt(mFull.read.sigmaWSq), tauConv: Math.sqrt(mFull.read.tauConvSq), kConv: mFull.read.kConv, kPerson: mFull.read.kPerson, ctx: mFull.read.ctxWeights },
    reply: { sigmaW: Math.sqrt(mFull.reply.sigmaWSq), tauConv: Math.sqrt(mFull.reply.tauConvSq), kConv: mFull.reply.kConv, kPerson: mFull.reply.kPerson, ctx: mFull.reply.ctxWeights },
  },
  read: runMode('read', testRead),
  reply: runMode('reply', testReply),
};

if (flag('json')) {
  console.log(JSON.stringify(results, null, 2));
  db.close();
  process.exit(0);
}

console.log(`Time-cost temporal backtest: ${visits.length} visits (train ${train.length}, held-out ${test.length}; causal graph ${graphMs} ms)`);
console.log(`EB read : sigma_w=${results.ebParams.read.sigmaW.toFixed(2)} tau_c=${results.ebParams.read.tauConv.toFixed(2)} kConv=${results.ebParams.read.kConv.toFixed(1)} kPerson=${results.ebParams.read.kPerson.toFixed(1)} ctx=[${results.ebParams.read.ctx.map((x) => x.toFixed(2)).join(', ')}]`);
console.log(`EB reply: sigma_w=${results.ebParams.reply.sigmaW.toFixed(2)} tau_c=${results.ebParams.reply.tauConv.toFixed(2)} kConv=${results.ebParams.reply.kConv.toFixed(1)} kPerson=${results.ebParams.reply.kPerson.toFixed(1)} ctx=[${results.ebParams.reply.ctx.map((x) => x.toFixed(2)).join(', ')}]\n`);

const printTable = (title: string, rows: EvalRow[]) => {
  console.log(`## ${title}`);
  console.log(`${'variant'.padEnd(22)} ${'NLL'.padStart(7)} ${'logMAE'.padStart(7)} ${'×err'.padStart(6)} ${'cov50'.padStart(7)} ${'cov80'.padStart(7)} | ${'coldN'.padStart(5)} ${'coldNLL'.padStart(8)} ${'coldMAE'.padStart(8)}`);
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(22)} ${r.nll.toFixed(3).padStart(7)} ${r.logMae.toFixed(3).padStart(7)} ${`${r.multErr.toFixed(2)}x`.padStart(6)} ${`${(r.cov50 * 100).toFixed(1)}%`.padStart(7)} ${`${(r.cov80 * 100).toFixed(1)}%`.padStart(7)} | ${String(r.coldN).padStart(5)} ${r.coldNll.toFixed(3).padStart(8)} ${r.coldLogMae.toFixed(3).padStart(8)}`,
    );
  }
  console.log('');
};

printTable(`Read-only visits (n=${testRead.length})`, results.read);
printTable(`Replied visits (n=${testReply.length})`, results.reply);
db.close();
