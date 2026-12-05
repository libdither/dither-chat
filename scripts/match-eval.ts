/**
 * Offline held-out evaluation harness for Same person? (docs/same-person.md).
 *
 * Splits already-merged multi-network people back into per-network accounts (5-fold CV by default, or --all-split
 * for cold-start) and measures blocking recall, Recall@thresholds, full-hub Recall@1/MRR, provable open-world
 * precision, closed-world PR-AUC / ROC-AUC / Recall@95%P / Brier / ECE, plus optional feature ablations and missed-pair
 * signal headroom.
 *
 * Prints aggregate counts, timings, and scores only — never message text, names, handles, or identity ids.
 *
 * Usage:
 *   bun scripts/match-eval.ts --db <copy-or-backup-hub.sqlite> [--folds 5] [--all-split] [--ablations] [--diagnose] [--json out.json]
 *   bun scripts/match-eval.ts --vacuum-from <live-hub.sqlite> --scratch <dir> [options...]
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import type { EvalSnapshot } from '../packages/hub/src/matches.ts';
import { diagnoseMissed, evaluateHoldout, type EvalSummary, type MissedDiagnosis } from '../packages/hub/src/match-eval.ts';

const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flag = (name: string) => argv.includes(`--${name}`);

let dbPath = opt('db') ? resolve(opt('db')!) : '';
const vacuumFrom = opt('vacuum-from') ? resolve(opt('vacuum-from')!) : '';
if (vacuumFrom) {
  const scratch = opt('scratch') ? resolve(opt('scratch')!) : '';
  if (!scratch) throw new Error('--scratch <dir> is required with --vacuum-from');
  mkdirSync(scratch, { recursive: true });
  dbPath = join(scratch, 'hub-copy.sqlite');
  if (flag('fresh') || !existsSync(dbPath)) {
    if (existsSync(dbPath)) rmSync(dbPath);
    const src = new Database(vacuumFrom, { readonly: true });
    src.query('VACUUM INTO ?').run(dbPath);
    src.close();
  }
}
if (!dbPath) {
  console.error('Usage: bun scripts/match-eval.ts --db <copy-hub.sqlite> [--folds 5] [--all-split] [--ablations] [--diagnose] [--json out.json]');
  process.exit(2);
}

const folds = flag('all-split') ? 1 : Math.max(1, Number(opt('folds') ?? '5'));
const runAblations = flag('ablations');
const runDiagnose = flag('diagnose');
const jsonOut = opt('json') ? resolve(opt('json')!) : '';

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '  n/a');
const num = (x: number, d = 4) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');

function printRow(s: EvalSummary) {
  console.log(
    [
      s.label.padEnd(20),
      `blk ${pct(s.blockingRecall).padStart(5)}`,
      `R@15 ${pct(s.recallAt15).padStart(5)}`,
      `R@35 ${pct(s.recallAt35).padStart(5)}`,
      `R@60 ${pct(s.recallAt60).padStart(5)}`,
      `R@90 ${pct(s.recallAt90).padStart(5)}`,
      `R@1 ${pct(s.recallAt1).padStart(5)}`,
      `MRR ${num(s.mrr, 3)}`,
      `openP@35 ${pct(s.openPrecisionAt35).padStart(5)} (${s.openProvableFpAt35}fp)`,
      `PR-AUC ${num(s.prAuc, 3)}`,
      `R@95P ${pct(s.recallAtP95).padStart(5)}`,
      `Brier ${num(s.brierScore, 4)}`,
      `ECE ${num(s.ece, 4)}`,
      `${s.meanMs}ms`,
    ].join(' | '),
  );
}

const db = new Database(dbPath, { readonly: true });
try {
  const snapshotCache = new Map<string, EvalSnapshot>();
  const results: EvalSummary[] = [];
  const base = evaluateHoldout(db, { label: folds === 1 ? 'cold-start (all)' : `full (${folds}-fold CV)`, folds, snapshotCache });
  results.push(base.summary);

  console.log(
    `Held-out eval: ${base.summary.peopleCount} merged multi-network people, ${base.summary.truePairs} cross-network pairs, ` +
      `${base.summary.hubSides} hub sides, ~${base.summary.candidates} candidates/fold, ${base.summary.closedNegatives} closed-world negatives`,
  );
  console.log(
    `Timings (mean/fold): load=${base.summary.timingsMs.load}ms stats=${base.summary.timingsMs.stats}ms cand=${base.summary.timingsMs.candidates}ms ` +
      `score=${base.summary.timingsMs.score}ms cluster=${base.summary.timingsMs.cluster}ms prop=${base.summary.timingsMs.propagate}ms total=${base.summary.meanMs}ms`,
  );
  console.log('');
  printRow(base.summary);

  // Soft-only (hard links masked: no bridge, contact, or explicit claims).
  const soft = evaluateHoldout(db, {
    label: 'soft-only (no hard)',
    folds,
    disableKinds: new Set<P.MatchEvidenceKind>(['bridge', 'contact', 'claims']),
    snapshotCache,
  });
  results.push(soft.summary);
  printRow(soft.summary);

  let diagnosis: { full: MissedDiagnosis; soft: MissedDiagnosis } | undefined;
  if (runDiagnose) {
    diagnosis = {
      full: diagnoseMissed(db, base.pairOutcomes),
      soft: diagnoseMissed(db, soft.pairOutcomes),
    };
    for (const [name, diag] of [
      ['Full-signal missed (<35%)', diagnosis.full],
      ['Soft-only missed (<35%)', diagnosis.soft],
    ] as const) {
      console.log(`\n${name}: ${diag.missedAt35} / ${base.summary.truePairs}`);
      console.log(`  breakdown: missedBlocking=${diag.missedBlocking}, blocked<15%=${diag.blockedButBelow15}, 15%-35%=${diag.between15And35}`);
      console.log(
        `  signal headroom among missed: bothAvatars=${diag.missedWithBothAvatars} (bothHashed=${diag.missedWithBothHashes}), ` +
          `bothText>=500B=${diag.missedWithBothText500}, bothText>=2KB=${diag.missedWithBothText2k}, bothProfiles=${diag.missedWithBothAbout}`,
      );
      if (diag.topMissedNetPairs.length) {
        console.log(`  top missed network pairs: ${diag.topMissedNetPairs.map((x) => `${x.pair} ${x.missed}/${x.total}`).join(', ')}`);
      }
    }
  }

  if (runAblations) {
    console.log('\nLeave-one-kind-out ablations:');
    const kinds: P.MatchEvidenceKind[] = ['name', 'picture', 'friends', 'bio', 'handoff', 'claims', 'contact', 'bridge', 'against'];
    for (const k of kinds) {
      const r = evaluateHoldout(db, { label: `no ${k}`, folds, disableKinds: new Set([k]), snapshotCache });
      results.push(r.summary);
      printRow(r.summary);
    }
  }

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify({ results, ...(diagnosis ? { diagnosis } : {}) }, null, 2));
    console.log(`\nWrote ${jsonOut}`);
  }
} finally {
  db.close();
}
