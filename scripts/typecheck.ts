/**
 * Incremental tsc on each project (each package with a tsconfig.json — plus its tsconfig.test.json when a package keeps
 * tests on a separate config — and scripts/), as CI runs it: bun run typecheck.
 * Each project's output is printed whole when it finishes; fails if any project fails.
 *
 *   bun scripts/typecheck.ts              # every project
 *   bun scripts/typecheck.ts hub web      # some of them (a package name, or scripts)
 *   bun scripts/typecheck.ts --clean --diagnostics  # start cold and report compiler timings
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';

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
      if (existsSync(join(dir, 'tsconfig.sw.json'))) out.push({ label: `packages/${p} (sw)`, key: `packages/${p}`, config: `packages/${p}/tsconfig.sw.json` });
      return out;
    }),
  { label: 'scripts', key: 'scripts', config: 'scripts' },
];
const args = process.argv.slice(2);
const diagnostics = args.includes('--diagnostics');
const wanted = args.filter((arg) => arg !== '--clean' && arg !== '--diagnostics');
const matches = (p: Project, w: string) => p.key === w || p.key === `packages/${w}` || p.config === w;
const unknown = wanted.filter((w) => !all.some((p) => matches(p, w)));
if (unknown.length) {
  console.error(`no such project: ${unknown.join(', ')} (have: ${[...new Set(all.map((p) => p.key))].join(', ')})`);
  process.exit(2);
}
const projects = wanted.length ? all.filter((p) => wanted.some((w) => matches(p, w))) : all;

const start = performance.now();
const cache = join(root, '.cache/typecheck');
if (args.includes('--clean')) rmSync(cache, { recursive: true, force: true });
const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(2);

async function check(label: string, args: string[], info: string) {
  const warm = existsSync(info);
  const t = performance.now();
  const cmd = ['bunx', 'tsc', ...args];
  if (process.stdout.isTTY) cmd.push('--pretty');
  if (diagnostics) cmd.push('--extendedDiagnostics');
  const proc = Bun.spawn(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const state = diagnostics ? (warm ? 'warm cache, ' : 'cold cache, ') : '';
  console.log(`== ${label} ${code === 0 ? 'ok' : 'FAILED'} (${state}${seconds(t)} s)`);
  if (out.trim() || err.trim()) console.log((out + err).trimEnd());
  return code === 0;
}

const consumers = projects.map((p) => {
  const file = join(root, p.config.endsWith('.json') ? p.config : join(p.config, 'tsconfig.json'));
  const config = Bun.JSONC.parse(readFileSync(file, 'utf8')) as {
    references?: unknown[];
    compilerOptions: { tsBuildInfoFile: string };
  };
  return { ...p, referenced: config.references?.length, info: join(dirname(file), config.compilerOptions.tsBuildInfoFile) };
});
if (consumers.some((p) => p.referenced)) {
  // Build mode can trust an intact buildinfo even when an individual declaration has disappeared.
  const info = join(cache, 'protocol/build.tsbuildinfo');
  const sources = new Bun.Glob('**/*.ts').scanSync(join(root, 'packages/protocol/src'));
  if (existsSync(info)) {
    for (const file of sources) {
      if (!file.endsWith('.d.ts') && !existsSync(join(cache, 'protocol/types', file.replace(/\.ts$/, '.d.ts')))) {
        rmSync(info);
        break;
      }
    }
  }
  if (!(await check('protocol declarations', ['-b', 'tsconfig.build.json'], info))) process.exit(1);
}

const checking = performance.now();
const failed: string[] = [];
async function worker() {
  for (let p; (p = consumers.shift()); ) {
    if (!(await check(p.label, ['-p', p.config, '--noEmit'], p.info))) failed.push(p.label);
  }
}
const workers = Math.min(4, availableParallelism(), consumers.length);
await Promise.all(Array.from({ length: workers }, worker));
if (diagnostics) console.log(`Consumer checks with ${workers} worker(s): ${seconds(checking)} s`);
console.log(`\n${projects.length} projects in ${seconds(start)} s`);
if (failed.length) {
  console.error(`typecheck failed: ${failed.join(', ')}`);
  process.exit(1);
}
