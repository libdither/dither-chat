/**
 * Read-only notification and attention health summary of a hub database copy or ZFS snapshot.
 *
 *   bun scripts/notif-status.ts --db <copy>.sqlite [--days 14] [--json]
 *   bun scripts/notif-status.ts --snapshot [--days 14] [--json]
 *
 * Prints aggregate counts, rates, timings and model summaries only — never message text, names or ids.
 * When --snapshot is given, opens the newest snapshot of the local data directory strictly read-only (`readonly: true`,
 * `PRAGMA query_only = ON`, zero copy, never touches or locks a live hub). Override snapshot root with DITHER_SNAPSHOT_DIR.
 */
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

type Row = Record<string, any>;
const DAY = 86_400_000;

/** Locate the newest read-only ZFS snapshot of the local hub database without hardcoding machine paths. */
export function findLatestSnapshot(root = process.env.DITHER_SNAPSHOT_DIR): string | null {
  const home = homedir();
  const user = basename(home);
  const snapRoot = root ?? join(dirname(home), '.zfs', 'snapshot');
  if (!existsSync(snapRoot)) return null;
  let best: { path: string; mtime: number } | null = null;
  for (const entry of readdirSync(snapRoot)) {
    const candidate = join(snapRoot, entry, user, '.local', 'share', 'dither-chat', 'hub.sqlite');
    if (!existsSync(candidate)) continue;
    try {
      const mtime = statSync(candidate).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: candidate, mtime };
    } catch {
      // Skip unreadable snapshot entries.
    }
  }
  return best?.path ?? null;
}

/** Open a database copy or read-only snapshot strictly read-only. */
export function openReadOnlyDb(path: string): Database {
  const db = new Database(path, { readonly: true });
  db.exec('PRAGMA query_only = ON;');
  return db;
}

if (import.meta.main) {
const args = process.argv.slice(2);
const opt = (n: string): string | undefined => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};
const flag = (n: string) => args.includes(`--${n}`);

const useSnapshot = flag('snapshot');
const rawPath = opt('db') ? resolve(opt('db')!) : useSnapshot ? findLatestSnapshot(opt('snapshot')) : null;
if (!rawPath) {
  console.error('usage: bun scripts/notif-status.ts (--db <copy>.sqlite | --snapshot) [--days 14] [--json]');
  process.exit(2);
}

const days = Math.max(7, Number(opt('days') ?? 14));
const db = openReadOnlyDb(rawPath);

const nowMs = (() => {
  const r = db.query('SELECT max(sent_at) AS t FROM notification').get() as Row | null;
  return typeof r?.t === 'number' && r.t > 0 ? r.t : Date.now();
})();
const since7 = nowMs - 7 * DAY;
const since14 = nowMs - days * DAY;

// 1. Model metadata
const meta = (key: string) => {
  const r = db.query('SELECT value FROM meta WHERE key = ?').get(key) as Row | null;
  return r?.value ? JSON.parse(r.value) : null;
};
const attnSaved = meta('attn_model');
const attnModel = attnSaved?.model ?? null;
const needsModel = meta('needs_model');
const rankMailModel = meta('inbox_rank_mail');

// 2. Stored scorecard: last 7 matured days vs prior 7
const scoreDays = (db.query('SELECT DISTINCT day FROM model_score ORDER BY day DESC LIMIT 14').all() as Row[]).map((r) => r.day as string).sort();
const prevSet = new Set(scoreDays.slice(0, Math.max(0, scoreDays.length - 7)));
const lastSet = new Set(scoreDays.slice(-7));
const SUM_DAY_METRICS = new Set(['attn.sounds', 'attn.checks', 'attn.asked', 'people.owed_3d', 'people.breadth', 'marks.alert_wrong', 'marks.should_alert']);
const scoreRows = scoreDays.length ? (db.query('SELECT day, metric, value, n FROM model_score WHERE day >= ? ORDER BY day').all(scoreDays[0]) as Row[]) : [];
const byMetric = new Map<string, { last: { v: number; n: number }[]; prev: { v: number; n: number }[] }>();
for (const r of scoreRows) {
  if (r.value === null) continue;
  let slot = byMetric.get(r.metric);
  if (!slot) byMetric.set(r.metric, (slot = { last: [], prev: [] }));
  (lastSet.has(r.day) ? slot.last : prevSet.has(r.day) ? slot.prev : []).push({ v: r.value, n: r.n ?? 0 });
}
const agg = (xs: { v: number; n: number }[], perDay: boolean) => {
  if (!xs.length) return { value: null as number | null, n: 0 };
  const totalN = xs.reduce((a, x) => a + x.n, 0);
  if (perDay) return { value: xs.reduce((a, x) => a + x.v, 0) / xs.length, n: totalN };
  if (totalN > 0) return { value: xs.reduce((a, x) => a + x.v * x.n, 0) / totalN, n: totalN };
  return { value: xs.reduce((a, x) => a + x.v, 0) / xs.length, n: xs.length };
};

const KEY_METRICS = [
  'attn.sounds',
  'attn.sounds_computer_hour',
  'alert.opened',
  'conversation.opened',
  'attn.stale',
  'attn.stale_shown',
  'alert.auc',
  'importance.ap',
  'unprompted.list',
  'inbox.mrr',
  'inbox.top8',
  'needs.predicted',
  'needs.answered',
  'needs.brier',
  'needs.brier_table',
  'people.wait',
  'people.wait_p90',
  'people.owed_3d',
  'attn.worth',
  'attn.could_wait',
];

const scorecard: Record<string, { last: number | null; lastN: number; prev: number | null; prevN: number; perDay: boolean }> = {};
for (const m of KEY_METRICS) {
  const perDay = SUM_DAY_METRICS.has(m);
  const slot = byMetric.get(m);
  const l = agg(slot?.last ?? [], perDay);
  const p = agg(slot?.prev ?? [], perDay);
  scorecard[m] = { last: l.value, lastN: l.n, prev: p.value, prevN: p.n, perDay };
}

// 3. Last 7d delivery & shape breakdown
const notifByAlert = db
  .query(
    `SELECT COALESCE(alert, 0) AS sounded, count(*) AS n,
       sum(CASE WHEN tapped_at IS NOT NULL THEN 1 ELSE 0 END) AS tapped,
       sum(CASE WHEN dismissed_at IS NOT NULL THEN 1 ELSE 0 END) AS dismissed,
       sum(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied
     FROM notification WHERE sent_at >= ? AND kind = 'message' AND accepted > 0
     GROUP BY sounded ORDER BY sounded DESC`,
  )
  .all(since7) as Row[];

const notifByShape = db
  .query(
    `SELECT COALESCE(n.alert, 0) AS sounded, c.shape, count(*) AS n,
       sum(CASE WHEN n.tapped_at IS NOT NULL OR n.visit_id IS NOT NULL OR n.replied_at IS NOT NULL THEN 1 ELSE 0 END) AS engaged,
       sum(CASE WHEN n.dismissed_at IS NOT NULL AND n.visit_id IS NULL THEN 1 ELSE 0 END) AS dismissed
     FROM notification n JOIN conversation c ON c.id = n.conversation_id
     WHERE n.sent_at >= ? AND n.kind = 'message' AND n.accepted > 0
     GROUP BY sounded, c.shape ORDER BY sounded DESC, n DESC`,
  )
  .all(since7) as Row[];

const skips = db.query('SELECT why, count(*) AS n FROM push_skip WHERE at >= ? GROUP BY why ORDER BY n DESC').all(since7) as Row[];

// 4. Answers & calibration coverage
const answers = db
  .query(
    `SELECT source, count(*) AS total,
       sum(CASE WHEN at >= ? THEN 1 ELSE 0 END) AS recent7d
     FROM attn_answer GROUP BY source ORDER BY total DESC`,
  )
  .all(since7) as Row[];

const calCards = db
  .query(
    `SELECT count(*) AS total,
       sum(CASE WHEN answer IS NOT NULL THEN 1 ELSE 0 END) AS answered,
       sum(CASE WHEN skipped = 1 THEN 1 ELSE 0 END) AS skipped,
       sum(CASE WHEN answer IS NULL AND skipped = 0 AND drawn_at >= ? THEN 1 ELSE 0 END) AS pending
     FROM cal_item WHERE kind = 'card'`,
  )
  .get(nowMs - 2 * DAY) as Row;

// 5. Visit dwell baseline
const dwell = (where: string) => {
  const xs = (db.query(`SELECT active FROM visit WHERE start_at >= ? AND active > 0 AND conversation_id IS NOT NULL AND ${where} ORDER BY active`).all(since14) as Row[]).map((r) => r.active as number);
  if (!xs.length) return { n: 0, p50: 0, p75: 0, p90: 0, mean: 0 };
  const pct = (p: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))];
  return { n: xs.length, p50: pct(0.5), p75: pct(0.75), p90: pct(0.9), mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 };
};
const visits = {
  readOnly: dwell('sent = 0'),
  replied: dwell('sent > 0'),
};

// 6. Shadow value.ts comparison (once triage.loud_view carries $.shadowVal)
const shadowRows = db
  .query(
    `SELECT json_extract(loud_view, '$.band') AS live_band,
            json_extract(loud_view, '$.shadowVal.band') AS shadow_band,
            count(*) AS n
     FROM triage
     WHERE created_at >= ? AND loud_view IS NOT NULL AND json_extract(loud_view, '$.shadowVal.band') IS NOT NULL
     GROUP BY live_band, shadow_band`,
  )
  .all(since7) as Row[];

// 7. Health & skew diagnostics: jev timeout rate, triage latency, silentDelay, ranker posterior std dev, mail/notice dismiss
const unanswered = "(reasons LIKE '%too slow%' OR reasons LIKE '%local model did not answer%')";
const jevRow = db
  .query(
    `SELECT count(*) AS total,
            sum(CASE WHEN json_extract(facts, '$.judge') IS NULL AND ${unanswered} THEN 1 ELSE 0 END) AS timed_out,
            sum(CASE WHEN json_extract(facts, '$.judge') IS NOT NULL THEN 1 ELSE 0 END) AS judged
     FROM triage
     WHERE created_at >= ? AND decision != 'silent'
       AND (json_extract(facts, '$.judge') IS NOT NULL OR ${unanswered})`,
  )
  .get(since7) as Row | null;
const jevStats = {
  eligible: Number(jevRow?.total ?? 0),
  judged: Number(jevRow?.judged ?? 0),
  timedOut: Number(jevRow?.timed_out ?? 0),
  timeoutRate: jevRow?.total ? Number(((100 * Number(jevRow.timed_out)) / Number(jevRow.total)).toFixed(1)) : 0,
};

const triageDelays = (
  db
    .query(
      `SELECT (t.created_at - m.ts) / 1000.0 AS s
       FROM triage t JOIN message m ON m.id = t.message_id
       WHERE t.created_at >= ? AND t.decision != 'silent' AND t.created_at >= m.ts AND t.created_at - m.ts <= 3600000
       ORDER BY s`,
    )
    .all(since7) as Row[]
).map((r) => Number(r.s));
const pctOf = (xs: number[], p: number) => (xs.length ? Number(xs[Math.min(xs.length - 1, Math.floor(xs.length * p))].toFixed(2)) : null);
const triageLatencySec = { n: triageDelays.length, p50: pctOf(triageDelays, 0.5), p95: pctOf(triageDelays, 0.95) };

const silentDelayFor = (active: 0 | 1) => {
  const MIN = 60_000;
  const rows = db
    .query(
      `SELECT sent_at, shown_at, visible_at, tapped_at, replied_at, dismissed_at FROM notification INDEXED BY notification_sent
       WHERE sent_at BETWEEN ? AND ? AND alert = 0 AND (shown_at IS NOT NULL OR app_active = 1) AND message_id IS NOT NULL
         AND app_active = ? ORDER BY sent_at DESC LIMIT 100`,
    )
    .all(nowMs - 28 * DAY, nowMs - 120 * MIN, active) as Row[];
  const ts = rows
    .map((r) => {
      const base = r.shown_at ?? r.sent_at;
      const seen = [r.visible_at, r.tapped_at, r.replied_at, r.dismissed_at].filter((x) => x != null && x >= base).map((x) => (x - base) / MIN);
      return seen.length ? Math.min(45, Math.min(...seen)) : 45;
    })
    .sort((a, b) => a - b);
  return { n: ts.length, p50Min: ts.length ? Number(ts[Math.floor(ts.length / 2)].toFixed(1)) : null };
};
const silentDelay = { away: silentDelayFor(0), active: silentDelayFor(1) };

const rankDiag = (() => {
  const cov = rankMailModel?.cov;
  if (!cov?.features?.length || !Array.isArray(cov.open)) return null;
  let maxSd = 0;
  let maxFeature = '';
  let zeroWeights = 0;
  const openW = (rankMailModel.open ?? {}) as Record<string, number>;
  for (let i = 0; i < cov.features.length; i++) {
    const f = cov.features[i] as string;
    const sd = Math.sqrt(Math.max(0, Number(cov.open[i]?.[i] ?? 0)));
    if (sd > maxSd) {
      maxSd = sd;
      maxFeature = f;
    }
    if (!openW[f]) zeroWeights++;
  }
  return { version: rankMailModel.v ?? null, repeat: cov.repeat ?? null, maxOpenSd: Number(maxSd.toFixed(3)), maxOpenSdFeature: maxFeature, zeroWeights };
})();

const notifBySource = db
  .query(
    `SELECT CASE
              WHEN conversation_id LIKE 'mth_%' THEN 'mail'
              WHEN conversation_id LIKE 'ntg_%' THEN 'notice'
              ELSE 'chat'
            END AS source,
            count(*) AS n,
            sum(CASE WHEN alert = 1 THEN 1 ELSE 0 END) AS sounded,
            sum(CASE WHEN tapped_at IS NOT NULL OR visit_id IS NOT NULL OR replied_at IS NOT NULL THEN 1 ELSE 0 END) AS engaged,
            sum(CASE WHEN dismissed_at IS NOT NULL AND tapped_at IS NULL AND visit_id IS NULL THEN 1 ELSE 0 END) AS dismissed
     FROM notification
     WHERE sent_at >= ? AND kind = 'message' AND accepted > 0
     GROUP BY source ORDER BY n DESC`,
  )
  .all(since7) as Row[];

const out = {
  window: { scoreFrom: scoreDays[0] ?? null, scoreTo: scoreDays.at(-1) ?? null, days },
  model: {
    version: attnModel?.v ?? null,
    answers: attnModel?.answers ?? 0,
    momentWeights: attnModel?.moment ?? {},
    needsTurns: needsModel?.shapes ? Object.fromEntries(Object.entries(needsModel.shapes).map(([k, v]: [string, any]) => [k, v.turns])) : {},
  },
  scorecard,
  last7d: { notifByAlert, notifByShape, notifBySource, skips },
  diagnostics: { jev: jevStats, triageLatencySec, silentDelay, rankMail: rankDiag },
  feedback: { answers, calCards },
  visits,
  shadowVal: shadowRows,
};

if (flag('json')) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const fmt = (v: number | null, perDay = false) => (v === null ? '—' : `${v.toFixed(3)}${perDay ? '/d' : ''}`);
console.log(`Notification Status (scorecard ${out.window.scoreFrom ?? '–'}..${out.window.scoreTo ?? '–'}, dwell last ${days}d)\n`);
console.log(`Model: loudness v${out.model.version ?? '?'}, ${out.model.answers} answers | moment weights: ${JSON.stringify(out.model.momentWeights)}`);
console.log(`Needs-reply turns: ${JSON.stringify(out.model.needsTurns)}\n`);

console.log('Scorecard (last 7d vs prior 7d):');
for (const m of KEY_METRICS) {
  const s = scorecard[m];
  console.log(`  ${m.padEnd(28)} ${fmt(s.last, s.perDay).padStart(10)} (n=${String(s.lastN).padStart(4)})  |  prev ${fmt(s.prev, s.perDay).padStart(10)} (n=${String(s.prevN).padStart(4)})`);
}

console.log('\nLast 7d message notifications (accepted):');
for (const r of notifByAlert) {
  const tag = r.sounded ? 'Sound ' : 'Silent';
  console.log(`  ${tag}: n=${r.n}  tap=${r.tapped} (${((100 * r.tapped) / Math.max(1, r.n)).toFixed(1)}%)  dism=${r.dismissed} (${((100 * r.dismissed) / Math.max(1, r.n)).toFixed(1)}%)  replied=${r.replied}`);
}
for (const r of notifByShape) {
  const tag = r.sounded ? 'Sound ' : 'Silent';
  console.log(`    ${tag} ${String(r.shape).padEnd(8)} n=${String(r.n).padStart(4)}  engaged=${String(r.engaged).padStart(3)} (${((100 * r.engaged) / Math.max(1, r.n)).toFixed(1)}%)  dism_only=${r.dismissed}`);
}
if (skips.length) console.log(`  Skipped: ${skips.map((r) => `${r.why}=${r.n}`).join(', ')}`);
if (notifBySource.length) {
  console.log('  By source:');
  for (const r of notifBySource) {
    console.log(`    ${String(r.source).padEnd(8)} n=${String(r.n).padStart(4)}  sound=${String(r.sounded).padStart(3)}  engaged=${String(r.engaged).padStart(3)} (${((100 * r.engaged) / Math.max(1, r.n)).toFixed(1)}%)  dism=${r.dismissed} (${((100 * r.dismissed) / Math.max(1, r.n)).toFixed(1)}%)`);
  }
}

console.log(
  `\nDiagnostics: jev timeouts or connection errors ${jevStats.timedOut}/${jevStats.eligible} (${jevStats.timeoutRate}%) | triage delay p50=${triageLatencySec.p50 ?? '—'}s p95=${triageLatencySec.p95 ?? '—'}s (n=${triageLatencySec.n}) | silentDelay away=${silentDelay.away.p50Min ?? '—'}m (n=${silentDelay.away.n}) active=${silentDelay.active.p50Min ?? '—'}m (n=${silentDelay.active.n})`,
);
if (rankDiag) {
  console.log(`Ranker (mail v${rankDiag.version ?? '?'}): repeat=${rankDiag.repeat ?? '—'} | max open sd=${rankDiag.maxOpenSd} (${rankDiag.maxOpenSdFeature}) | zero weights=${rankDiag.zeroWeights}`);
}

console.log(`\nFeedback: cal cards ${calCards?.answered ?? 0}/${calCards?.total ?? 0} answered (${calCards?.pending ?? 0} pending) | answers by source: ${answers.map((r) => `${r.source}=${r.total}(${r.recent7d} in 7d)`).join(', ')}`);
console.log(`Visit dwell (last ${days}d): read-only n=${visits.readOnly.n} p50=${visits.readOnly.p50}s p75=${visits.readOnly.p75}s p90=${visits.readOnly.p90}s | replied n=${visits.replied.n} p50=${visits.replied.p50}s p75=${visits.replied.p75}s p90=${visits.replied.p90}s`);
if (shadowRows.length) {
  const sumBand = (col: 'live_band' | 'shadow_band', b: string) => shadowRows.filter((r) => r[col] === b).reduce((s, r) => s + Number(r.n), 0);
  const tot = shadowRows.reduce((s, r) => s + Number(r.n), 0);
  console.log(
    `Shadow value.ts (last 7d, n=${tot}): Sound ${sumBand('live_band', 'sound')} -> ${sumBand('shadow_band', 'sound')} | Show ${sumBand('live_band', 'show')} -> ${sumBand('shadow_band', 'show')} | Inbox ${sumBand('live_band', 'inbox')} -> ${sumBand('shadow_band', 'inbox')}`,
  );
}
db.close();
}
