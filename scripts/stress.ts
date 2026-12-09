/**
 * The stress run (.github/workflows/stress.yml, nightly; docs/testing.md "Flaky tests"): runs one or more package test
 * suites many times over on parallel workers, to find tests that fail now and then. It lists each failing test with how
 * many of its runs failed, and on GitHub Actions writes that table to the job summary. Exits 1 when any run failed.
 *
 *   bun scripts/stress.ts                                                  # --packages=hub --rerun-each=15 --parallel=4
 *   bun scripts/stress.ts --packages=all --rerun-each=5                    # every package
 *   bun scripts/stress.ts --packages=web,protocol,deploy,approvals,desk,adapters --rerun-each=10
 *   bun scripts/stress.ts web protocol --rerun-each=5                      # positional package names work too
 *   bun scripts/stress.ts --rerun-each=50 -- test/sync.test.ts             # after -- (single package only): more for bun test (files, -t)
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGES = ['hub', 'protocol', 'web', 'adapter-discord', 'adapter-matrix', 'adapter-signal', 'adapter-whatsapp', 'desk', 'deploy', 'approvals'] as const;
const ADAPTERS = PACKAGES.filter((p) => p.startsWith('adapter-'));

const args = process.argv.slice(2);
const dash = args.indexOf('--');
const own = dash < 0 ? args : args.slice(0, dash);
const extra = dash < 0 ? [] : args.slice(dash + 1);

const opt = (name: string, fallback: number) => {
  const a = own.find((x) => x.startsWith(`--${name}=`));
  const n = a ? Number(a.split('=')[1]) : fallback;
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} wants a whole number, got ${a}`);
  return n;
};

function resolvePackages(argv: string[]): string[] {
  const raw: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--packages=') || a.startsWith('--package=')) raw.push(...a.slice(a.indexOf('=') + 1).split(','));
    else if (a === '--packages' || a === '--package') raw.push(...(argv[++i] ?? '').split(','));
    else if (!a.startsWith('-')) raw.push(...a.split(','));
    else if (!a.startsWith('--rerun-each=') && !a.startsWith('--parallel=')) throw new Error(`unknown option: ${a}`);
  }
  const tokens = raw.map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) return ['hub'];
  const wanted = new Set<string>();
  const unknown: string[] = [];
  for (const t of tokens) {
    if (t === 'all') for (const p of PACKAGES) wanted.add(p);
    else if (t === 'adapters') for (const p of ADAPTERS) wanted.add(p);
    else if ((PACKAGES as readonly string[]).includes(t)) wanted.add(t);
    else unknown.push(t);
  }
  if (unknown.length) throw new Error(`no such package: ${unknown.join(', ')} (have: all, adapters, ${PACKAGES.join(', ')})`);
  return PACKAGES.filter((p) => wanted.has(p));
}

const runs = opt('rerun-each', 15);
const workers = opt('parallel', 4);
const targets = resolvePackages(own);
if (extra.length && targets.length > 1) {
  console.error(
    `stress: extra args after \`--\` (${extra.join(' ')}) can only be used when targeting a single package (selected ${targets.length}: ${targets.join(', ')})`,
  );
  process.exit(2);
}

/** Failing tests by file and name, with how many runs failed; a hook that timed out is said so. */
function failures(log: string, prefix: string): Map<string, number> {
  const found = new Map<string, number>();
  let file = '';
  const lines = log.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(/^(\S+\.test\.tsx?):(?: \(run #\d+\))?$/);
    if (header) file = header[1];
    const m = lines[i].match(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/);
    if (!m) continue;
    const hook = /hook timed out/.test(lines[i + 1] ?? '') ? ' (a hook timed out)' : '';
    const key = `${prefix}${file ? `${file}: ` : ''}${m[1]}${hook}`;
    found.set(key, (found.get(key) ?? 0) + 1);
  }
  return found;
}

const totalOf = (out: string, word: string) => Number(out.match(new RegExp(`^\\s*(\\d+) ${word}$`, 'm'))?.[1] ?? 0);

const start = performance.now();
const allFailed = new Map<string, number>();
const exitedBad: string[] = [];
let totalPass = 0;
let totalFail = 0;
let totalSkip = 0;
let worstCode = 0;

for (const pkg of targets) {
  const cmd = ['bun', 'test', `--rerun-each=${runs}`, `--parallel=${workers}`, ...extra];
  const cwd = join(import.meta.dir, '../packages', pkg);
  console.log(`\n== packages/${pkg}: ${cmd.join(' ')}`);
  // bun test reports on stderr: both, in the order written, shown as they come and kept.
  const proc = Bun.spawn(['sh', '-c', 'exec "$@" 2>&1', 'sh', ...cmd], { cwd, stdout: 'pipe' });
  let out = '';
  const dec = new TextDecoder();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const s = dec.decode(value, { stream: true });
    process.stdout.write(s);
    out += s;
  }
  const code = await proc.exited;
  totalPass += totalOf(out, 'pass');
  totalFail += totalOf(out, 'fail');
  totalSkip += totalOf(out, 'skip');
  const pkgFailed = failures(out, targets.length > 1 ? `packages/${pkg}/` : '');
  for (const [k, n] of pkgFailed) allFailed.set(k, (allFailed.get(k) ?? 0) + n);
  if (code !== 0) {
    worstCode ||= code;
    if (!pkgFailed.size) exitedBad.push(`packages/${pkg} (exit ${code})`);
  }
}

const mins = ((performance.now() - start) / 60_000).toFixed(1);
const failed = [...allFailed].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const scopeLabel = targets.length === PACKAGES.length ? 'all packages' : targets.join(', ');
const head = `${runs} runs of ${scopeLabel} on ${workers} workers: ${totalPass} passed, ${totalFail} failed, ${totalSkip} skipped, in ${mins} min`;
const table = failed.length ? ['| Failed runs | Test |', '|---:|---|', ...failed.map(([t, n]) => `| ${n} of ${runs} | ${t.replace(/\|/g, '\\|')} |`)].join('\n') : '';
const verdict =
  worstCode === 0
    ? 'No test failed.'
    : failed.length
      ? `${failed.length} test(s) failed at least once${exitedBad.length ? ` (also non-zero exit without named failure: ${exitedBad.join(', ')})` : ''}. Fix each (docs/testing.md); never retry.`
      : `bun test exited non-zero with no failing test named (${exitedBad.join(', ')}): see the log.`;

console.log(`\n${head}\n${verdict}${table ? `\n\n${table}` : ''}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Stress run\n\n${head}.\n\n${verdict}\n\n${table}\n`);
process.exit(worstCode === 0 ? 0 : 1);
