/** Hub wire and web build budgets (docs/perf.md). Measurements live in the job summary, only caps in git. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
/** The tests that measure, by section. */
const TESTS: Record<string, { cwd: string; file: string }> = {
  hub: { cwd: 'packages/hub', file: 'test/budgets.test.ts' },
  web: { cwd: 'packages/web', file: 'test/bundle.test.ts' },
};
const RERUN = 'bun scripts/budgets.ts --update';
export interface Measure {
  key: string;
  value: number;
  kind: 'bytes' | 'count';
}
interface Entry {
  budget: number;
  /** Why the budget was raised; required by the check when it goes up. */
  reason?: string;
}
type Section = Record<string, Entry>;
type File = Record<string, Section | string>;

/** Exact counts, 2% for hub payloads. Round new web caps up to a KiB after allowing for small build shifts. */
export function allowance(m: Measure, section: string) {
  if (m.kind === 'count') return m.value;
  if (section !== 'web') return Math.ceil(m.value * 1.02);
  const floor = m.key.endsWith('.gzip') ? 1536 : 4096;
  return Math.ceil(Math.max(m.value * 1.05, m.value + floor) / 1024) * 1024;
}

/** Hint once there is more than twice the normal headroom, or any slack in a count. */
function wellUnder(m: Measure, e: Entry, section: string) {
  return m.value + 2 * (allowance(m, section) - m.value) < e.budget;
}

function readFile(text: string | null): File {
  return text ? (JSON.parse(text) as File) : {};
}

/** One line per entry, so a raised budget is a one-line diff with its reason on it. */
function format(f: File): string {
  const sections = Object.entries(f).map(([name, sec]) => {
    if (typeof sec === 'string') return `  ${JSON.stringify(name)}: ${JSON.stringify(sec)}`;
    const entries = Object.entries(sec).map(([k, e]) => `    ${JSON.stringify(k)}: { "budget": ${e.budget}${e.reason ? `, "reason": ${JSON.stringify(e.reason)}` : ''} }`);
    return `  ${JSON.stringify(name)}: {\n${entries.join(',\n')}\n  }`;
  });
  return `{\n${sections.join(',\n')}\n}\n`;
}

const sectionOf = (f: File, name: string): Section => {
  const s = f[name];
  return s && typeof s === 'object' ? s : {};
};

/** budgets.json as the base commit had it, or null when there is none to compare with (and why). */
function baseFile(root: string, env: NodeJS.ProcessEnv): { file: File; ref: string } | { file: null; why: string } {
  const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  let ref = env.BUDGETS_BASE ?? '';
  if (!ref && env.GITHUB_ACTIONS) ref = 'HEAD^1';
  if (!ref) {
    const mb = git('merge-base', 'HEAD', 'origin/main');
    if (mb.exitCode !== 0) return { file: null, why: 'no origin/main to compare with' };
    ref = mb.stdout.toString().trim();
  }
  if (git('cat-file', '-e', `${ref}^{commit}`).exitCode !== 0) return { file: null, why: `${ref} is not in this checkout (a shallow clone needs fetch-depth: 2)` };
  const shown = git('show', `${ref}:budgets.json`);
  // No budgets.json there yet: everything is new.
  return { file: shown.exitCode === 0 ? readFile(shown.stdout.toString()) : {}, ref };
}

export interface Report {
  over: string[];
  raisedWithoutReason: string[];
  missing: string[];
  hints: string[];
  notes: string[];
}

interface CheckOptions {
  title: string;
  breakdown?: Array<{ file: string; module?: string; bytes: number; gzip: number }>;
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Compares a section's measures with budgets.json (or, with BUDGETS_UPDATE=1, writes them there first). Returns what
 * failed; the caller's test asserts on it so the failures read as one list.
 */
export function checkBudgets(section: string, measures: Measure[], opts: CheckOptions): Report {
  const report: Report = { over: [], raisedWithoutReason: [], missing: [], hints: [], notes: [] };
  const seen = new Set<string>();
  for (const m of measures) {
    if (seen.has(m.key)) throw new Error(`${section}: ${m.key} measured twice`);
    seen.add(m.key);
  }
  const { root = ROOT, env = process.env } = opts;
  const path = join(root, 'budgets.json');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const file = readFile(text);
  const budgets = sectionOf(file, section);
  const update = env.BUDGETS_UPDATE === '1';
  const tighten = env.BUDGETS_TIGHTEN === '1';
  const reason = env.BUDGETS_REASON?.trim();
  const fmt = (n: number) => n.toLocaleString('en-US');

  if (update || tighten) {
    if (update) for (const key of Object.keys(budgets)) if (!seen.has(key)) delete budgets[key];
    for (const m of measures) {
      const old = budgets[m.key];
      if (update && (!old || (m.value > old.budget && reason))) {
        budgets[m.key] = { budget: allowance(m, section), reason };
      } else if (tighten && old && wellUnder(m, old, section)) {
        budgets[m.key] = { budget: allowance(m, section) };
      }
    }
    // Formatting selects just budget and reason, so updating also migrates legacy measured entries.
    const out = format({ '//': 'Sizes and counts the tests hold the hub and the web build to: docs/perf.md, "Budgets".', ...file, [section]: budgets });
    if (out !== text) {
      writeFileSync(path, out);
      report.notes.push(`wrote ${section} budgets to budgets.json`);
    }
  }

  for (const m of measures) {
    const e = budgets[m.key];
    if (!e) {
      const msg = `${m.key} (${fmt(m.value)}) has no budget: add it with ${RERUN}`;
      report.missing.push(msg);
      continue;
    }
    if (m.value > e.budget) {
      report.over.push(`${m.key}: ${fmt(m.value)} is over its budget of ${fmt(e.budget)} (+${fmt(m.value - e.budget)})${update ? ' (say why with --reason "…")' : ''}`);
    } else if (wellUnder(m, e, section)) report.hints.push(`${m.key}: ${fmt(m.value)} is well under its budget of ${fmt(e.budget)}; lower it with bun scripts/budgets.ts --tighten`);
  }
  for (const k of Object.keys(budgets)) if (!seen.has(k)) report.hints.push(`${k} is no longer measured; ${RERUN} drops it`);

  // A raise needs a reason that the base did not have.
  const base = baseFile(root, env);
  if (base.file) {
    const was = sectionOf(base.file, section);
    for (const [k, e] of Object.entries(budgets)) {
      const b = was[k];
      if (b && e.budget > b.budget && (!e.reason?.trim() || e.reason.trim() === b.reason?.trim()))
        report.raisedWithoutReason.push(`${k}: raised from ${fmt(b.budget)} to ${fmt(e.budget)} since ${base.ref.slice(0, 12)} without a new "reason" beside it`);
    }
  } else if (env.GITHUB_ACTIONS) {
    report.raisedWithoutReason.push(`raises not checked in CI: ${base.why}`);
  } else report.notes.push(`raises not checked: ${base.why}`);

  summary(opts, measures, budgets, report);
  for (const h of report.hints) console.log(`budget hint: ${h}`);
  for (const n of report.notes) console.log(`budgets: ${n}`);
  return report;
}

/** Measured against budget, into the GitHub job summary when there is one. */
function summary({ title, breakdown, env = process.env }: CheckOptions, measures: Measure[], budgets: Section, report: Report) {
  const out = env.GITHUB_STEP_SUMMARY;
  if (!out) return;
  const fmt = (n: number) => n.toLocaleString('en-US');
  const rows = measures.map((m) => {
    const e = budgets[m.key];
    const state = !e ? 'no budget' : m.value > e.budget ? '**over**' : `${Math.round((m.value / e.budget) * 1000) / 10}%`;
    return `| \`${m.key}\` | ${fmt(m.value)} | ${e ? fmt(e.budget) : ''} | ${state} |`;
  });
  const failed = report.over.length + report.raisedWithoutReason.length + report.missing.length;
  const lines = [
    `### ${title}: ${failed ? `${failed} failing` : 'within budget'}`,
    '',
    '| | measured | budget | |',
    '|---|---:|---:|---|',
    ...rows,
    '',
    ...[...report.over, ...report.raisedWithoutReason, ...report.missing].map((x) => `- ${x}`),
    ...report.notes.map((n) => `- ${n}`),
    '',
  ];
  if (breakdown) {
    lines.push('#### Web files by raw size (informational)', '', '| file | module | bytes | gzip |', '|---|---|---:|---:|');
    for (const row of breakdown) lines.push(`| \`${row.file}\` | ${row.module ?? ''} | ${fmt(row.bytes)} | ${fmt(row.gzip)} |`);
  }
  appendFileSync(out, lines.join('\n') + '\n');
}

/** Both tests, as CI runs them: `bun scripts/budgets.ts [--update [--reason "why"]] [--tighten]`. */
if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--reason');
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  env.BUDGETS_UPDATE = args.includes('--update') ? '1' : '0';
  env.BUDGETS_TIGHTEN = args.includes('--tighten') ? '1' : '0';
  env.BUDGETS_REASON = at >= 0 ? args[at + 1] ?? '' : '';
  let failed = false;
  for (const [name, t] of Object.entries(TESTS)) {
    console.log(`\n== ${name}: ${t.cwd}/${t.file}`);
    const p = Bun.spawnSync(['bun', 'test', t.file], { cwd: join(ROOT, t.cwd), env, stdout: 'inherit', stderr: 'inherit' });
    failed ||= p.exitCode !== 0;
  }
  process.exit(failed ? 1 : 0);
}
