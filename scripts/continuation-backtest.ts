/**
 * The continuation backtest: is a message in a group or channel a continuation of a conversation you were in, and
 * does knowing it predict what you answered better than the clock alone (loudness.ts `participationOf`)?
 *
 *   bun scripts/continuation-backtest.ts --db <a copy of hub.sqlite> [--days 730] [--split 0.7] [--jev <url>] [--jev-max 3000]
 *
 * Open only a copy (sqlite3 <db> "VACUUM INTO '<file>'"). Counts and rates only: never message text, names or ids.
 *
 * One pass over every group, channel and thread you wrote in, in time order, keeping per conversation what
 * `continuation.ts` keeps (your last turn, who you were talking with, how many messages and people since). Each
 * message from someone else within three days of your last turn is an example; its label is read from what came
 * after it: your next message there came within three hours and replies to it, or at most two messages came between
 * them (`--label strict`: labels.ts `answered`, only the last message before yours, which credits only the end of a
 * run of replies). "Away" is the slice where your last message was more than 15 minutes before it: there
 * you were not already in the room, so a notification is what would have brought you.
 */
import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { Continuations, continuationRecent, continuationScore, type ContinuationFacts } from '../packages/hub/src/continuation.ts';
import { intimacyOf } from '../packages/hub/src/loudness.ts';
import { SELF_SQL } from '../packages/hub/src/interact.ts';

type Row = Record<string, any>;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ANSWER = 3 * HOUR;
const HORIZON = 3 * DAY;
const AWAY = 15 * MIN;

const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const dbPath = opt('db');
if (!dbPath) throw new Error('pass --db <a copy of hub.sqlite>');
const days = Number(opt('days', '730'));
const split = Number(opt('split', '0.7'));
const jevUrl = opt('jev');
const jevMax = Number(opt('jev-max', '3000'));

const db = new Database(resolve(dbPath), { readonly: true });
const self = new Set((db.query(`SELECT * FROM ${SELF_SQL}`).all() as Row[]).map((r) => Object.values(r)[0] as string));
const since = Date.now() - days * DAY;
const SKIP_NETWORKS = `('t3','x','reddit','calendar','lemmy','substack','mastodon','bluesky','partiful','luma','mail','gmail','proton')`;
const selfList = [...self].map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
const convs = db
  .query(
    `SELECT c.id, c.shape, c.network, (SELECT COUNT(*) FROM participant p WHERE p.conversation_id = c.id) AS members
     FROM conversation c WHERE c.shape IN ('group','channel','thread') AND c.network NOT IN ${SKIP_NETWORKS}
       AND EXISTS (SELECT 1 FROM message m WHERE m.conversation_id = c.id AND m.author_id IN (${selfList}) AND m.ts >= ?)`,
  )
  .all(since) as Row[];
const bots = new Set((db.query('SELECT id FROM identity WHERE is_bot = 1').all() as Row[]).map((r) => r.id as string));
const myReactions = new Set((db.query(`SELECT DISTINCT message_id FROM reaction WHERE identity_id IN (${selfList})`).all() as Row[]).map((r) => r.message_id as string));

interface Example {
  ts: number;
  shape: string;
  network: string;
  c: ContinuationFacts;
  /** The clock-only participation the hub uses now (loudness.ts participationOf): 2^(−since / halfLife). */
  recent: number;
  /** triage.ts facts.active: you wrote here in the last 30 minutes. */
  active: boolean;
  answered: boolean;
  /** Your next message came within three hours and replies to it, or at most two messages came between them. */
  near: boolean;
  reacted: boolean;
  /** For the jev arm: your last turn's text and this message's text (in memory only). */
  pair?: [string, string];
}

const examples: Example[] = [];
const msgSql = db.query(`SELECT id, author_id, ts, body, reply_to_id, mentions_self, mentions_all FROM message WHERE conversation_id = ? AND deleted = 0 AND ts >= ? ORDER BY ts, rowid`);
let messagesRead = 0;
for (const conv of convs) {
  const intimacy = intimacyOf(conv.shape, conv.members || undefined);
  const halfLife = 15 * MIN + intimacy * 2 * HOUR;
  const state = new Continuations();
  // Others' messages since your last, waiting to learn whether your next answers them.
  let pending: { ex: Example | null; id: string; ts: number }[] = [];
  let turnText = '';
  let turnTs = 0;
  const rows = msgSql.all(conv.id, since - 7 * DAY) as Row[];
  messagesRead += rows.length;
  for (const m of rows) {
    const mine = !!m.author_id && self.has(m.author_id);
    const body = ((m.body as string) ?? '').trim();
    const msg = { id: m.id as string, author: (m.author_id as string | null) ?? null, ts: m.ts as number, replyTo: (m.reply_to_id as string | null) ?? null, mine, question: mine && /\?\s*$/.test(body), mentionsSelf: !!m.mentions_self && !m.mentions_all };
    if (mine) {
      pending.forEach((p, i) => {
        if (!p.ex || m.ts - p.ts > ANSWER) return;
        const after = pending.length - 1 - i;
        if (msg.replyTo === p.id || after === 0) p.ex.answered = true;
        if (msg.replyTo === p.id || after <= 2) p.ex.near = true;
      });
      pending = [];
      if (jevUrl) turnText = m.ts - turnTs <= 10 * MIN ? `${turnText}\n${body}`.slice(-500) : body.slice(-500);
      turnTs = m.ts;
      state.see(msg);
      continue;
    }
    const facts = state.see(msg);
    let ex: Example | null = null;
    if (facts && m.ts >= since && !(m.author_id && bots.has(m.author_id)) && facts.sinceMine <= HORIZON) {
      const recent = 2 ** (-facts.sinceMine / halfLife);
      ex = { ts: m.ts, shape: conv.shape, network: conv.network, c: facts, recent, active: facts.sinceMine <= 30 * MIN, answered: false, near: false, reacted: myReactions.has(m.id) };
      if (jevUrl) ex.pair = [turnText, body.slice(0, 500)];
      examples.push(ex);
    }
    pending.push({ ex, id: m.id, ts: m.ts });
  }
}

// ------------------------------------------------------------------ measures

/** --label strict: labels.ts's answered (a reply to it, or the last message before yours); near (default): within two. */
const strict = opt('label', 'near') === 'strict';
const label = (e: Example) => (strict ? e.answered : e.near) || e.reacted;
function auc(xs: Example[], s: (e: Example) => number): number {
  const pos = xs.filter(label).map(s);
  const neg = xs.filter((e) => !label(e)).map(s);
  if (!pos.length || !neg.length) return NaN;
  const all = [...pos.map((v) => ({ v, y: 1 })), ...neg.map((v) => ({ v, y: 0 }))].sort((a, b) => a.v - b.v);
  let rank = 0;
  let sumPos = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j < all.length && all[j].v === all[i].v) j++;
    const r = (i + j + 1) / 2;
    for (let k = i; k < j; k++) if (all[k].y) sumPos += r;
    rank = j;
    i = j;
  }
  void rank;
  return (sumPos - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
}
/** Precision and recall of the top `k` by score. */
function atTop(xs: Example[], s: (e: Example) => number, k: number) {
  const sorted = [...xs].sort((a, b) => s(b) - s(a)).slice(0, k);
  const tp = sorted.filter(label).length;
  const P = xs.filter(label).length;
  return { precision: tp / Math.max(1, k), recall: tp / Math.max(1, P) };
}
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '–');
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : '–');

// Logistic regression on the structural features, fitted on the first part in time, tested on the rest.
const FEATS: [string, (c: ContinuationFacts) => number][] = [
  ['replyToMe', (c) => +c.replyToMe],
  ['replyInChain', (c) => +(c.replyInChain && !c.replyToMe)],
  ['replyElsewhere', (c) => +c.replyElsewhere],
  ['mentionsMe', (c) => +c.mentionsMe],
  ['nothingBetween', (c) => +(c.othersSince === 0)],
  ['log1pOthersSince', (c) => Math.log1p(c.othersSince)],
  ['log1pPeopleSince', (c) => Math.log1p(c.peopleSince)],
  ['interlocutor', (c) => +c.interlocutor],
  ['interlocutorFirst', (c) => +(c.interlocutor && c.othersSince === 0)],
  ['askedQuestion', (c) => +c.askedQuestion],
  ['myTurnReplied', (c) => +c.myTurnReplied],
  ['hoursLog', (c) => Math.log1p(c.sinceMine / HOUR)],
  ['firstAfterLull', (c) => +c.afterLull],
];
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
function fitLR(xs: Example[], lam = 1): number[] {
  // Newton steps (IRLS) with an L2 penalty on everything but the bias.
  const d = FEATS.length + 1;
  const X = xs.map((e) => [1, ...FEATS.map(([, f]) => f(e.c))]);
  const Y = xs.map((e) => (label(e) ? 1 : 0));
  const w = new Array(d).fill(0);
  for (let it = 0; it < 30; it++) {
    const g = new Array(d).fill(0);
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    for (let i = 0; i < X.length; i++) {
      const p = sigmoid(X[i].reduce((s, x, k) => s + x * w[k], 0));
      const v = p * (1 - p);
      for (let a = 0; a < d; a++) {
        g[a] += (p - Y[i]) * X[i][a];
        for (let b = 0; b < d; b++) H[a][b] += v * X[i][a] * X[i][b];
      }
    }
    for (let a = 1; a < d; a++) {
      g[a] += lam * w[a];
      H[a][a] += lam;
    }
    const step = solve(H, g);
    let moved = 0;
    for (let a = 0; a < d; a++) {
      w[a] -= step[a];
      moved = Math.max(moved, Math.abs(step[a]));
    }
    if (moved < 1e-6) break;
  }
  return w;
}
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const piv = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / piv;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}
const lrScore = (w: number[]) => (e: Example) => sigmoid(w[0] + FEATS.reduce((s, [, f], k) => s + w[k + 1] * f(e.c), 0));

const sorted = [...examples].sort((a, b) => a.ts - b.ts);
const cut = sorted[Math.floor(sorted.length * split)]?.ts ?? Infinity;
const train = sorted.filter((e) => e.ts < cut);
const test = sorted.filter((e) => e.ts >= cut);
const w = fitLR(train);

/** The clock as the hub has it now: an explicit reply or mention is certain, else the decaying recency. */
const clock = (e: Example) => (e.c.replyToMe || e.c.mentionsMe ? 1 : e.recent);
const structural = (e: Example) => continuationScore(e.c);
const learned = lrScore(w);

const days0 = (xs: Example[]) => Math.max(1, (Math.max(...xs.map((e) => e.ts)) - Math.min(...xs.map((e) => e.ts))) / DAY);

function report(name: string, xs: Example[]) {
  const away = xs.filter((e) => e.c.sinceMine > AWAY);
  const lines: string[] = [];
  lines.push(`\n## ${name}: ${xs.length} messages (${xs.filter(label).length} answered or reacted), away ${away.length} (${away.filter(label).length})`);
  lines.push('| Scorer | AUC all | AUC away |');
  lines.push('| --- | ---: | ---: |');
  for (const [n, s] of [['clock (now)', clock], ['continuation (hand)', structural], ['continuation (fitted)', learned]] as const) lines.push(`| ${n} | ${f3(auc(xs, s))} | ${f3(auc(away, s))} |`);
  // At the volume the clock promotes now (recent >= 0.25, the jev gate) in the away slice.
  const promoted = away.filter((e) => clock(e) >= 0.25).length;
  lines.push(`\nAway, promoted by the clock now (recent ≥ 0.25 or about you): ${promoted} (${(promoted / days0(away)).toFixed(1)} a day)`);
  lines.push('| Scorer | k | precision | recall |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const k of [promoted, promoted * 2].filter((k) => k > 0)) {
    for (const [n, s] of [['clock (now)', clock], ['continuation (hand)', structural], ['continuation (fitted)', learned]] as const) {
      const r = atTop(away, s, k);
      lines.push(`| ${n} | ${k} | ${pct(r.precision)} | ${pct(r.recall)} |`);
    }
  }
  // The hand score's own bands.
  lines.push('\nAway, by the continuation band (hand score):');
  lines.push('| Band | messages | a day | answered | clock ≥ 0.25 among them |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const [lo, hi, n] of [[0.75, 1.01, 'high ≥ 0.75'], [0.4, 0.75, 'mid 0.4–0.75'], [0.15, 0.4, 'low 0.15–0.4'], [0, 0.15, 'none < 0.15']] as const) {
    const b = away.filter((e) => structural(e) >= lo && structural(e) < hi);
    lines.push(`| ${n} | ${b.length} | ${(b.length / days0(away)).toFixed(2)} | ${pct(b.filter(label).length / Math.max(1, b.length))} | ${pct(b.filter((e) => clock(e) >= 0.25).length / Math.max(1, b.length))} |`);
  }
  console.log(lines.join('\n'));
}

/** Answer rates by the clock's participation and by the continuation's, away: what the mapping lines up. */
function calibration(xs: Example[]) {
  const away = xs.filter((e) => e.c.sinceMine > AWAY && !e.c.replyToMe && !e.c.mentionsMe);
  const bins = [0, 0.05, 0.15, 0.3, 0.5, 0.7, 0.9, 1.01];
  const lines = ['\n## Away, not about you: answer rate by participation (0 to 1)', '| Participation | clock: messages | clock: answered | continuation: messages | continuation: answered |', '| --- | ---: | ---: | ---: | ---: |'];
  for (let i = 0; i < bins.length - 1; i++) {
    const inBin = (v: number) => v >= bins[i] && v < bins[i + 1];
    const a = away.filter((e) => inBin(e.recent));
    const b = away.filter((e) => inBin(continuationRecent(continuationScore(e.c))));
    lines.push(`| ${bins[i]}–${Math.min(1, bins[i + 1])} | ${a.length} | ${pct(a.filter(label).length / Math.max(1, a.length))} | ${b.length} | ${pct(b.filter(label).length / Math.max(1, b.length))} |`);
  }
  // What changes at the hub's bar for asking the local model and for "you were talking here" (participation ≥ 0.25).
  const on = (v: number) => v >= 0.25;
  const swap = [
    ['both', (e: Example) => on(e.recent) && on(continuationRecent(continuationScore(e.c)))],
    ['only the clock (dropped)', (e: Example) => on(e.recent) && !on(continuationRecent(continuationScore(e.c)))],
    ['only continuation (added)', (e: Example) => !on(e.recent) && on(continuationRecent(continuationScore(e.c)))],
  ] as const;
  lines.push('\nAt participation ≥ 0.25 (the bar for asking the local model):', '| Which | messages | a day | answered |', '| --- | ---: | ---: | ---: |');
  for (const [n, f] of swap) {
    const b = away.filter(f);
    lines.push(`| ${n} | ${b.length} | ${(b.length / days0(away)).toFixed(1)} | ${pct(b.filter(label).length / Math.max(1, b.length))} |`);
  }
  console.log(lines.join('\n'));
}

function slices(xs: Example[]) {
  const away = xs.filter((e) => e.c.sinceMine > AWAY && !e.c.replyToMe && !e.c.mentionsMe);
  const rows: [string, (e: Example) => boolean][] = [
    ['reply into your chain (not to you)', (e) => e.c.replyInChain],
    ['explicit reply to someone else', (e) => e.c.replyElsewhere],
    ['nothing between, same person you talked with', (e) => e.c.othersSince === 0 && e.c.interlocutor],
    ['nothing between, someone else', (e) => e.c.othersSince === 0 && !e.c.interlocutor],
    ['nothing between, over 1h later', (e) => e.c.othersSince === 0 && e.c.sinceMine > HOUR],
    ['nothing between, over 1h, you asked', (e) => e.c.othersSince === 0 && e.c.sinceMine > HOUR && e.c.askedQuestion],
    ['1-3 between, interlocutor', (e) => e.c.othersSince >= 1 && e.c.othersSince <= 3 && e.c.interlocutor],
    ['1-3 between, not interlocutor', (e) => e.c.othersSince >= 1 && e.c.othersSince <= 3 && !e.c.interlocutor],
    ['0-3 between, under 1h', (e) => e.c.othersSince <= 3 && e.c.sinceMine < HOUR],
    ['0-3 between, 1-6h', (e) => e.c.othersSince <= 3 && e.c.sinceMine >= HOUR && e.c.sinceMine < 6 * HOUR],
    ['0-3 between, 6-24h', (e) => e.c.othersSince <= 3 && e.c.sinceMine >= 6 * HOUR && e.c.sinceMine < DAY],
    ['0-3 between, 1-3 days', (e) => e.c.othersSince <= 3 && e.c.sinceMine >= DAY],
    ['4-10 between', (e) => e.c.othersSince >= 4 && e.c.othersSince <= 10],
    ['over 10 between', (e) => e.c.othersSince > 10],
  ];
  const lines = ['\n## Away, not about you, by shape of the exchange', '| Slice | messages | answered | clock ≥ 0.25 | clock mean |', '| --- | ---: | ---: | ---: | ---: |'];
  for (const [n, f] of rows) {
    const b = away.filter(f);
    lines.push(`| ${n} | ${b.length} | ${pct(b.filter(label).length / Math.max(1, b.length))} | ${pct(b.filter((e) => clock(e) >= 0.25).length / Math.max(1, b.length))} | ${f3(b.reduce((s, e) => s + e.recent, 0) / Math.max(1, b.length))} |`);
  }
  console.log(lines.join('\n'));
}

console.log(`# Continuation backtest\n\n${convs.length} conversations, ${messagesRead} messages read, ${examples.length} examples within 3 days of your last turn; train before ${new Date(cut).toISOString().slice(0, 10)}, test after.`);
console.log('\nFitted weights:', Object.fromEntries([['bias', w[0]], ...FEATS.map(([n], k) => [n, w[k + 1]])].map(([n, v]) => [n, Math.round((v as number) * 100) / 100])));
report('Test (held out)', test);
report('Groups, test', test.filter((e) => e.shape === 'group'));
report('Channels and threads, all', sorted.filter((e) => e.shape !== 'group'));
slices(sorted);
calibration(test);

// ------------------------------------------------------------------ the local model, on the gray zone only
if (jevUrl) {
  const gray = test.filter((e) => e.c.sinceMine > AWAY && !e.c.replyToMe && !e.c.mentionsMe && !e.c.replyElsewhere && structural(e) >= 0.15 && structural(e) < 0.75 && e.pair && e.pair[0] && e.pair[1]);
  const sample = gray.slice(-jevMax);
  const instruct = 'Given a chat message, retrieve messages that reply to, answer, or follow up on it';
  const p: number[] = [];
  for (const e of sample) {
    const r = await fetch(`${jevUrl}/v1/judge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: e.pair![0].slice(0, 500), texts: [e.pair![1]], instruct }) });
    const j = (await r.json()) as { p?: (number | null)[] };
    p.push(j.p?.[0] ?? 0);
  }
  const idx = new Map(sample.map((e, i) => [e, i]));
  const withJev = (e: Example) => structural(e) + 0.5 * Math.min(1, (p[idx.get(e)!] ?? 0) * 10);
  console.log(`\n## The gray zone (hand score 0.15–0.75, away, not about you), with the local model: ${sample.length} messages, ${sample.filter(label).length} answered`);
  console.log(`| Scorer | AUC |\n| --- | ---: |\n| clock (now) | ${f3(auc(sample, clock))} |\n| continuation (hand) | ${f3(auc(sample, structural))} |\n| local model alone | ${f3(auc(sample, (e) => p[idx.get(e)!] ?? 0))} |\n| hand + local model | ${f3(auc(sample, withJev))} |`);
}
db.close();
