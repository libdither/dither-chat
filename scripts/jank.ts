/**
 * A browser check run many times with the page's main thread held at random moments, to find a race in the page
 * (docs/testing.md "A race in the page"). Each run gets $DITHER_JANK with a seed of its own (scripts/browser.ts
 * jankOf), so every page the check opens stalls as a starved CI runner's does. It counts the runs that failed, shows
 * what each one said, and says how to run one of them again. Exits 1 when any run failed.
 *
 *   bun run web:build
 *   bun scripts/jank.ts -- bun scripts/verify-timeline-scroll.ts              # 20 runs, 3 at a time
 *   bun scripts/jank.ts --runs=60 --parallel=4 -- bun scripts/verify-back.ts
 *   bun scripts/jank.ts --jank=20-150/100 --seed=41 -- bun scripts/verify-perf.ts --ci --web packages/web/dist --port {port} --work {dir}
 *
 *   --runs=N        how many runs (20)
 *   --parallel=N    how many at a time (3): each is a browser and, for most checks, a hub
 *   --jank=SPEC     the holds, as $DITHER_JANK takes them without a seed (50-400/400: 50 to 400 ms, up to 400 ms apart)
 *   --seed=N        the first run's seed (1); run i has seed N + i - 1
 *   --logs=DIR      where each run's whole output goes (a new directory under the temp dir)
 *
 * In the check's own arguments, `{port}` becomes a free port and `{dir}` a new empty directory, different for each
 * run and removed after it: for a check that is told its port or its working directory. The checks run side by side,
 * so one that builds the web app itself must be given a built one instead (--web for verify-perf).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jankOf, jankSpec } from './browser.ts';

/** The lines of a failed run worth showing: what it says failed, else how it ended. */
export function failureLines(out: string, most = 12): string[] {
  const lines = out.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const said = lines.filter((l) => /^\s*(FAIL|not ok|✗|error:|Error:)|\bFAILED\b|timed out waiting/.test(l));
  return (said.length ? said : lines.slice(-most)).slice(0, most);
}

if (import.meta.main) await main();

async function main() {
  const args = process.argv.slice(2);
  const dash = args.indexOf('--');
  const own = dash < 0 ? args : args.slice(0, dash);
  const cmd = dash < 0 ? [] : args.slice(dash + 1);
  if (!cmd.length || own.includes('--help')) {
    console.error('usage: bun scripts/jank.ts [--runs=20] [--parallel=3] [--jank=50-400/400] [--seed=1] [--logs=<dir>] -- <the check and its arguments>');
    process.exit(2);
  }
  const known = ['runs', 'parallel', 'jank', 'seed', 'logs'];
  for (const a of own) if (!known.some((k) => a.startsWith(`--${k}=`))) throw new Error(`no such option: ${a} (the check goes after --)`);
  const text = (name: string) => own.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const whole = (name: string, fallback: number, least: number) => {
    const n = text(name) === undefined ? fallback : Number(text(name));
    if (!Number.isInteger(n) || n < least) throw new Error(`--${name} wants a whole number of ${least} or more, got ${text(name)}`);
    return n;
  };
  const RUNS = whole('runs', 20, 1);
  const PARALLEL = whole('parallel', 3, 1);
  const SEED = whole('seed', 1, 0);
  const spec = text('jank') ?? '50-400/400';
  if (spec.includes('@')) throw new Error('--jank takes no seed: --seed names the first run\'s');
  const logs = text('logs') ?? mkdtempSync(join(tmpdir(), 'dither-jank-logs-'));
  mkdirSync(logs, { recursive: true });

  /** A port nothing listens on right now. */
  function freePort(): number {
    const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = s.port;
    s.stop(true);
    return port;
  }

  interface Run {
    i: number;
    jank: string;
    code: number;
    secs: number;
    out: string;
  }

  async function run(i: number): Promise<Run> {
    const jank = jankSpec(jankOf(`${spec}@${SEED + i - 1}`)!);
    const dirs: string[] = [];
    const argv = cmd.map((a) =>
      a.replaceAll('{port}', () => String(freePort())).replaceAll('{dir}', () => {
        const d = mkdtempSync(join(tmpdir(), 'dither-jank-run-'));
        dirs.push(d);
        return d;
      }),
    );
    const t0 = performance.now();
    // Its output as written, stdout and stderr in order.
    const proc = Bun.spawn(['sh', '-c', 'exec "$@" 2>&1', 'sh', ...argv], { env: { ...process.env, DITHER_JANK: jank }, stdout: 'pipe' });
    const [out, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    const secs = Math.round((performance.now() - t0) / 1000);
    writeFileSync(join(logs, `run-${i}.log`), out);
    console.log(`run ${i} of ${RUNS} (DITHER_JANK=${jank}): ${code === 0 ? 'passed' : `FAILED (exit ${code})`} in ${secs} s`);
    if (code !== 0) for (const l of failureLines(out)) console.log(`    ${l.slice(0, 300)}`);
    return { i, jank, code, secs, out };
  }

  {
    console.log(`${RUNS} runs, ${PARALLEL} at a time, of: ${cmd.join(' ')}`);
    const results: Run[] = [];
    let next = 1;
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL, RUNS) }, async () => {
        while (next <= RUNS) results.push(await run(next++));
      }),
    );
    const failed = results.filter((r) => r.code !== 0).sort((a, b) => a.i - b.i);
    console.log(`\n${failed.length} of ${RUNS} failed${failed.length ? `: runs ${failed.map((r) => r.i).join(', ')}` : ''}. Each run's output: ${logs}`);
    if (failed.length) {
      // What the failed runs said, most common first: one race usually fails on the same line.
      const counts = new Map<string, number>();
      for (const r of failed) for (const l of new Set(failureLines(r.out).map((x) => x.slice(0, 200)))) counts.set(l, (counts.get(l) ?? 0) + 1);
      for (const [l, n] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${n} × ${l}`);
      console.log(`One of them again: DITHER_JANK=${failed[0].jank} ${cmd.join(' ')}`);
      console.log('The same seed holds the page at the same moments of its own clock, not of the hub\'s: it may take a few tries.');
    }
    process.exit(failed.length ? 1 : 0);
  }
}
