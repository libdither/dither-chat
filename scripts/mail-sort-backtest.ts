/**
 * The bulk-mail backtest: can the hub sort mail that is not from a person (newsletters, receipts, alerts, marketing)
 * by what you actually read, and which senders could you unsubscribe from without losing mail you read?
 *
 *   bun scripts/mail-sort-backtest.ts --db <a copy of hub.sqlite> [--days 365] [--split 0.7] [--jev <url>]
 *
 * Open only a copy (sqlite3 <db> "VACUUM INTO '<file>'"). Prints counts and rates only: never subjects, senders,
 * addresses or ids. With --jev, each bulk message's sender name, subject and the start of its preview go to the local
 * model service (docs/deploy.md, "Categories and local models"), and nowhere else.
 *
 * Each bulk message from the last --days is an example. Its label is "read": the server says it was seen, or you
 * opened its thread here after it came, or you starred it. What it is scored on is only what was known when it came:
 * how often you read that sender and that domain before (mail from years back counts), Gmail's category, its headers,
 * the sign-in code rule (mail/codes.ts), and, with --jev, the local model's answers to the questions in `QUESTIONS`
 * (mail/sort.ts asks the same ones). The scorers are fitted on the first --split of the examples in time and tested on
 * the rest.
 */
import { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { signInCode } from '../packages/hub/src/mail/codes.ts';
import { domainOf, readChance, readWeight, SORT_THRESHOLDS, SORT_QUESTIONS as QUESTIONS, SORT_INSTRUCT, sortBucket, sortText } from '../packages/hub/src/mail/sort.ts';

type Row = Record<string, any>;
const DAY = 86_400_000;
const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const dbPath = opt('db');
if (!dbPath) throw new Error('pass --db <a copy of hub.sqlite>');
const days = Number(opt('days', '365'));
const split = Number(opt('split', '0.7'));
const jevUrl = opt('jev');

const db = new Database(resolve(dbPath), { readonly: true });
const since = Date.now() - days * DAY;

const rows = db
  .query(
    `SELECT mm.id, lower(mm.from_addr) AS addr, mm.from_name, mm.subject, mm.preview, mm.labels, mm.bulk, mm.addressed,
            mm.received_at AS at, mm.seen, mm.flagged, mm.seen_local, t.opened_at
     FROM mail_message mm JOIN mail_thread t ON t.id = mm.thread_id
     WHERE mm.class = 'bulk' AND mm.draft = 0 AND mm.from_addr IS NOT NULL
     ORDER BY mm.received_at, mm.id`,
  )
  .all() as Row[];

type Cat = 'promotions' | 'updates' | 'social' | 'forums' | 'none';
interface Example {
  at: number;
  addr: string;
  read: boolean;
  /** Before it came: that sender's mail and how much of it was read; the same for its domain. */
  sn: number;
  sr: number;
  dn: number;
  dr: number;
  /** The same, each mail weighted by its age (sort.ts readWeight), as the hub counts them. */
  wsn: number;
  wsr: number;
  wdn: number;
  wdr: number;
  /** Days since you last read that sender's mail (Infinity: never). */
  sinceRead: number;
  cat: Cat;
  unsub: boolean;
  to: boolean;
  code: boolean;
  /** The local model's answers, in QUESTIONS order. */
  jev?: number[];
  text: string;
}

const catOf = (labels: string): Cat => {
  if (/CATEGORY_PROMOTIONS|Newsletters|Promotions/i.test(labels)) return 'promotions';
  if (/CATEGORY_UPDATES|Updates/i.test(labels)) return 'updates';
  if (/CATEGORY_SOCIAL|Social/i.test(labels)) return 'social';
  if (/CATEGORY_FORUMS|Forums/i.test(labels)) return 'forums';
  return 'none';
};

const sender = new Map<string, { n: number; r: number; lastRead: number }>();
const domain = new Map<string, { n: number; r: number }>();
/** Weighted counts as of `t`: moved to a later time by readWeight of the time between. */
type Weighted = { n: number; r: number; t: number };
const wsender = new Map<string, Weighted>();
const wdomain = new Map<string, Weighted>();
const age = (w: Weighted, at: number) => {
  const f = readWeight(at - w.t);
  w.n *= f;
  w.r *= f;
  w.t = at;
  return w;
};
const examples: Example[] = [];
for (const r of rows) {
  const read = !!r.seen || !!r.flagged || !!r.seen_local || (r.opened_at != null && r.opened_at >= r.at);
  const s = sender.get(r.addr) ?? { n: 0, r: 0, lastRead: -Infinity };
  const dkey = domainOf(r.addr);
  const d = domain.get(dkey) ?? { n: 0, r: 0 };
  const ws = age(wsender.get(r.addr) ?? { n: 0, r: 0, t: r.at }, r.at);
  const wd = age(wdomain.get(dkey) ?? { n: 0, r: 0, t: r.at }, r.at);
  if (r.at >= since) {
    let bulk: Row = {};
    try {
      bulk = JSON.parse(r.bulk ?? '{}') ?? {};
    } catch {}
    examples.push({
      at: r.at,
      addr: r.addr,
      read,
      sn: s.n,
      sr: s.r,
      dn: d.n,
      dr: d.r,
      wsn: ws.n,
      wsr: ws.r,
      wdn: wd.n,
      wdr: wd.r,
      sinceRead: s.lastRead === -Infinity ? Infinity : (r.at - s.lastRead) / DAY,
      cat: catOf(r.labels ?? ''),
      unsub: !!bulk.unsubscribe,
      to: r.addressed === 'to',
      code: signInCode(r.subject),
      text: sortText({ fromName: r.from_name, subject: r.subject, preview: r.preview }),
    });
  }
  ws.n++;
  wd.n++;
  if (read) {
    ws.r++;
    wd.r++;
  }
  wsender.set(r.addr, ws);
  wdomain.set(dkey, wd);
  s.n++;
  d.n++;
  if (read) {
    s.r++;
    d.r++;
    s.lastRead = r.at;
  }
  sender.set(r.addr, s);
  domain.set(dkey, d);
}

if (jevUrl) {
  const t0 = Date.now();
  for (const [qi, q] of QUESTIONS.entries()) {
    for (let i = 0; i < examples.length; i += 200) {
      const batch = examples.slice(i, i + 200);
      const res = await fetch(`${jevUrl}/v1/judge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: q.question, texts: batch.map((e) => e.text), instruct: SORT_INSTRUCT }) });
      if (!res.ok) throw new Error(`jev ${res.status}`);
      const { p } = (await res.json()) as { p: number[] };
      batch.forEach((e, j) => ((e.jev ??= [])[qi] = p[j] ?? 0));
    }
  }
  console.error(`jev: ${examples.length} × ${QUESTIONS.length} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
for (const e of examples) e.text = '';

// ---------- scoring ----------
const base = examples.filter((e) => e.read).length / Math.max(1, examples.length);
const rate = (r: number, n: number, k = 4) => (r + k * base) / (n + k);
const logit = (p: number) => Math.log(Math.max(1e-4, p) / Math.max(1e-4, 1 - p));
const cats: Cat[] = ['promotions', 'updates', 'social', 'forums'];

type Feat = (e: Example) => number[];
const fCategory: Feat = (e) => cats.map((c) => +(e.cat === c));
const fHistory: Feat = (e) => [logit(rate(e.sr, e.sn)), Math.log1p(e.sn), logit(rate(e.dr, e.dn)), Math.log1p(e.dn), e.sinceRead === Infinity ? 1 : 0, e.sinceRead === Infinity ? 0 : Math.log1p(e.sinceRead)];
const fHeaders: Feat = (e) => [+e.unsub, +e.to, +e.code];
const fJev: Feat = (e) => (e.jev ?? QUESTIONS.map(() => 0.5)).map(logit);
const join = (...fs: Feat[]): Feat => (e) => fs.flatMap((f) => f(e));

function fitLR(xs: Example[], f: Feat, lam = 1): (e: Example) => number {
  const X = xs.map((e) => [1, ...f(e)]);
  const y = xs.map((e) => +e.read);
  const k = X[0].length;
  let w = new Array(k).fill(0);
  for (let it = 0; it < 30; it++) {
    const g = new Array(k).fill(0);
    const H = Array.from({ length: k }, () => new Array(k).fill(0));
    for (let i = 0; i < X.length; i++) {
      const z = X[i].reduce((s, v, j) => s + v * w[j], 0);
      const p = 1 / (1 + Math.exp(-z));
      for (let a = 0; a < k; a++) {
        g[a] += (p - y[i]) * X[i][a];
        for (let b = 0; b < k; b++) H[a][b] += p * (1 - p) * X[i][a] * X[i][b];
      }
    }
    for (let a = 1; a < k; a++) {
      g[a] += lam * w[a];
      H[a][a] += lam;
    }
    const step = solve(H, g);
    w = w.map((v, j) => v - step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-6) break;
  }
  return (e) => 1 / (1 + Math.exp(-[1, ...f(e)].reduce((s, v, j) => s + v * w[j], 0)));
}
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) M[c][c] = 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function auc(xs: Example[], s: (e: Example) => number): number {
  const v = xs.map((e) => [s(e), +e.read] as const).sort((a, b) => a[0] - b[0]);
  let pos = 0;
  let neg = 0;
  let sum = 0;
  for (let i = 0; i < v.length; ) {
    let j = i;
    while (j < v.length && v[j][0] === v[i][0]) j++;
    const p = v.slice(i, j).filter((x) => x[1]).length;
    sum += p * (neg + (j - i - p) / 2);
    pos += p;
    neg += j - i - p;
    i = j;
  }
  return pos && neg ? sum / (pos * neg) : NaN;
}

const cut = Math.floor(examples.length * split);
const train = examples.slice(0, cut);
const test = examples.slice(cut);
const f3 = (x: number) => x.toFixed(3);
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const perDay = (n: number, xs: Example[]) => (n / Math.max(1, (xs[xs.length - 1].at - xs[0].at) / DAY)).toFixed(1);

console.log(`## Bulk mail sort backtest\n`);
console.log(`${examples.length} bulk messages in the last ${days} days (${pct(base)} read), ${new Set(examples.map((e) => e.addr)).size} senders. Fitted on the first ${train.length}, tested on the last ${test.length} (from ${new Date(test[0].at).toISOString().slice(0, 10)}, ${perDay(test.length, test)} a day, ${pct(test.filter((e) => e.read).length / test.length)} read).\n`);

const arms: [string, Feat][] = [
  ['Gmail category', fCategory],
  ['sender history', fHistory],
  ['history + category + headers', join(fHistory, fCategory, fHeaders)],
];
if (jevUrl) {
  arms.push(['local model alone', fJev]);
  arms.push(['all of it', join(fHistory, fCategory, fHeaders, fJev)]);
}
const scorers = new Map<string, (e: Example) => number>();
const hubRead = (e: Example) => readChance(e.wsn, e.wsr, e.wdn, e.wdr);
console.log('| Predicts "you read it" | AUC (test) |\n| --- | ---: |');
console.log(`| readChance, every mail alike | ${f3(auc(test, (e) => readChance(e.sn, e.sr, e.dn, e.dr)))} |`);
console.log(`| readChance, recent mail counting most (the hub's, not fitted) | ${f3(auc(test, hubRead))} |`);
for (const [name, f] of arms) {
  const s = fitLR(train, f);
  scorers.set(name, s);
  console.log(`| ${name} | ${f3(auc(test, s))} |`);
}
const best = scorers.get(jevUrl ? 'all of it' : 'history + category + headers')!;

// How much mail could go out of the inbox, and how much of what you read would go with it.
console.log(`\n### Out of the inbox by P(read), on the test part\n`);
console.log('| Moved out | Mail a day moved | Read mail moved with it |\n| ---: | ---: | ---: |');
const sorted = [...test].sort((a, b) => best(a) - best(b));
const reads = test.filter((e) => e.read).length;
for (const share of [0.5, 0.6, 0.7, 0.8, 0.9]) {
  const moved = sorted.slice(0, Math.floor(sorted.length * share));
  console.log(`| ${pct(share)} | ${perDay(moved.length, test)} | ${pct(moved.filter((e) => e.read).length / reads)} |`);
}

// The buckets mail/sort.ts uses, on the test part, with the hub's readChance.
if (jevUrl) {
  const by = new Map<string, Example[]>();
  for (const e of test) {
    const b = sortBucket({ code: e.code, answers: e.jev!, pRead: hubRead(e) });
    by.set(b, [...(by.get(b) ?? []), e]);
  }
  console.log(`\n### mail/sort.ts buckets on the test part\n`);
  console.log('| Bucket | Mail a day | Of it read | Share of all read mail |\n| --- | ---: | ---: | ---: |');
  for (const [b, xs] of [...by].sort((a, b) => b[1].length - a[1].length)) {
    const r = xs.filter((e) => e.read).length;
    console.log(`| ${b} | ${perDay(xs.length, test)} | ${pct(r / xs.length)} | ${pct(r / reads)} |`);
  }
  // Where "a sender you read" starts: how much goes to the rest, and how much of what you read goes with it.
  console.log(`\n| "A sender you read" from | The rest, a day | Read mail in the rest |\n| ---: | ---: | ---: |`);
  for (const read of [0.05, 0.1, 0.15, 0.2, 0.25, 0.3]) {
    const rest = test.filter((e) => sortBucket({ code: e.code, answers: e.jev!, pRead: hubRead(e) }, { ...SORT_THRESHOLDS, read }) === 'rest');
    console.log(`| ${pct(read)}${read === SORT_THRESHOLDS.read ? ' (now)' : ''} | ${perDay(rest.length, test)} | ${pct(rest.filter((e) => e.read).length / reads)} |`);
  }
}

// Unsubscribe suggestions made at the start of the test part from the 180 days before it, judged on what came after.
console.log(`\n### Unsubscribe suggestions made on ${new Date(test[0].at).toISOString().slice(0, 10)}, judged on what came after\n`);
const t0 = test[0].at;
const before = examples.filter((e) => e.at < t0 && e.at >= t0 - 180 * DAY);
const after = test;
const bySender = new Map<string, Example[]>();
for (const e of before) bySender.set(e.addr, [...(bySender.get(e.addr) ?? []), e]);
const needed = (e: Example) => (e.jev ? Math.max(e.jev[0], e.jev[1], e.jev[2]) : 0) >= 0.5 || e.code;
console.log('| Rule | Senders | With an unsubscribe header | Their mail a day after | Of it read | Share of all read mail after |\n| --- | ---: | ---: | ---: | ---: | ---: |');
for (const [name, maxRate, minN, skipNeeded] of [
  ['3+ mails, read < 20%', 0.2, 3, false],
  ['3+ mails, read < 20%, not needed unread', 0.2, 3, true],
  ['3+ mails, read < 10%, not needed unread', 0.1, 3, true],
  ['5+ mails, never read, not needed unread', 0, 5, true],
] as const) {
  const picked = new Set<string>();
  let withHeader = 0;
  for (const [addr, xs] of bySender) {
    const r = xs.filter((e) => e.read).length;
    if (xs.length < minN || r / xs.length > maxRate || (maxRate === 0 && r > 0)) continue;
    if (skipNeeded && jevUrl && xs.filter(needed).length / xs.length >= 0.3) continue;
    picked.add(addr);
    if (xs.some((e) => e.unsub)) withHeader++;
  }
  const theirs = after.filter((e) => picked.has(e.addr));
  const r = theirs.filter((e) => e.read).length;
  console.log(`| ${name} | ${picked.size} | ${withHeader} | ${perDay(theirs.length, after)} | ${pct(r / Math.max(1, theirs.length))} | ${pct(r / reads)} |`);
}
