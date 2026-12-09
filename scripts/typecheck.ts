/**
 * tsc on every project at once (each package with a tsconfig.json — plus its tsconfig.test.json when a package keeps
 * tests on a separate config — and scripts/), as CI runs it: bun run typecheck.
 * Each project's output is printed whole when it finishes; fails if any project fails.
 *
 *   bun scripts/typecheck.ts              # every project
 *   bun scripts/typecheck.ts hub web      # some of them (a package name, or scripts)
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

interface Project {
  label: string;
  key: string;
  config: string;
}

const root = join(import.meta.dirname, '..');
const all: Project[] = [
  ...readdirSync(join(root, 'packages'))
    .sort()
    .flatMap((p) => {
      const dir = join(root, 'packages', p);
      const out: Project[] = [];
      if (existsSync(join(dir, 'tsconfig.json'))) out.push({ label: `packages/${p}`, key: `packages/${p}`, config: `packages/${p}` });
      if (existsSync(join(dir, 'tsconfig.test.json'))) out.push({ label: `packages/${p} (test)`, key: `packages/${p}`, config: `packages/${p}/tsconfig.test.json` });
      return out;
    }),
  { label: 'scripts', key: 'scripts', config: 'scripts' },
];
const wanted = process.argv.slice(2);
const matches = (p: Project, w: string) => p.key === w || p.key === `packages/${w}` || p.config === w;
const unknown = wanted.filter((w) => !all.some((p) => matches(p, w)));
if (unknown.length) {
  console.error(`no such project: ${unknown.join(', ')} (have: ${[...new Set(all.map((p) => p.key))].join(', ')})`);
  process.exit(2);
}
const projects = wanted.length ? all.filter((p) => wanted.some((w) => matches(p, w))) : all;

const start = performance.now();
const results = await Promise.all(
  projects.map(async (p) => {
    const t = performance.now();
    const proc = Bun.spawn(['bunx', 'tsc', '-p', p.config, '--noEmit', ...(process.stdout.isTTY ? ['--pretty'] : [])], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const secs = ((performance.now() - t) / 1000).toFixed(1);
    console.log(`== ${p.label} ${code === 0 ? 'ok' : 'FAILED'} (${secs} s)`);
    if (out.trim() || err.trim()) console.log((out + err).trimEnd());
    return { p: p.label, code };
  }),
);
const failed = results.filter((r) => r.code !== 0).map((r) => r.p);
console.log(`\n${projects.length} projects in ${((performance.now() - start) / 1000).toFixed(1)} s`);
if (failed.length) {
  console.error(`typecheck failed: ${failed.join(', ')}`);
  process.exit(1);
}
