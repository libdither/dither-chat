/**
 * Production non-demo hub code never loads demo generators or fake backends:
 * verifies both the static runtime import graph and an actual non-demo HubServer startup in a fresh Bun process.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { memTempDir } from './fixtures/memdir.ts';

const SRC = resolve(import.meta.dir, '../src');

/** Demo/fake runtime modules that must ONLY be loaded dynamically under `--demo`. */
const DEMO_ONLY_RE = /(^|\/)(demo(?!-loader\.ts$).*|approvals-demo|mail\/fake|mail\/demo-html|notices\/fake)\.ts$/;

/** Parse static runtime `import ... from '...'` and `export ... from '...'` specifiers (excluding `import type` / `export type`). */
function staticRuntimeSpecifiers(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(?!type\b)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (let m: RegExpExecArray | null; (m = re.exec(src)); ) {
    out.push(m[2]!);
  }
  return out;
}

function walkStaticRuntimeGraph(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [resolve(SRC, entry)];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur) || !existsSync(cur)) continue;
    seen.add(cur);
    for (const spec of staticRuntimeSpecifiers(cur)) {
      if (!spec.startsWith('.')) continue;
      let target = resolve(dirname(cur), spec);
      if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
      if (existsSync(target) && target.startsWith(SRC)) stack.push(target);
    }
  }
  return [...seen].map((p) => relative(SRC, p).split('\\').join('/')).sort();
}

describe('lazy --demo module loading', () => {
  test('server.ts static runtime import graph includes zero demo or fake modules', () => {
    const reached = walkStaticRuntimeGraph('server.ts');
    const bad = reached.filter((p) => DEMO_ONLY_RE.test(p) || p === 'demo-loader.ts');
    expect(bad).toEqual([]);
  });

  test('main.ts static runtime import graph includes zero demo generators or fake backends', () => {
    const reached = walkStaticRuntimeGraph('main.ts');
    expect(reached).toContain('demo-loader.ts');
    const bad = reached.filter((p) => DEMO_ONLY_RE.test(p));
    expect(bad).toEqual([]);
  });

  test('starting a non-demo HubServer in a clean Bun process loads zero demo/fake modules', () => {
    const dir = memTempDir('dither-lazy-demo-');
    try {
      const filterSrc = `^${SRC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/.*\\.ts$`;
      const probe = `
        import { join } from 'node:path';
        import { readFileSync, writeFileSync } from 'node:fs';
        const srcDir = process.env.PROBE_SRC;
        const tmpDir = process.env.PROBE_TMP;
        const loaded = new Set();
        Bun.plugin({
          name: 'track-hub-loads',
          setup(build) {
            build.onLoad({ filter: new RegExp(process.env.PROBE_FILTER) }, (args) => {
              loaded.add(args.path);
              return { contents: readFileSync(args.path, 'utf8'), loader: 'ts' };
            });
          },
        });
        writeFileSync(join(tmpDir, 'index.html'), '<!doctype html>');
        const { HubServer, mediaSigner } = await import(join(srcDir, 'server.ts'));
        const { Store } = await import(join(srcDir, 'store.ts'));
        const { Triage } = await import(join(srcDir, 'triage.ts'));
        const store = new Store(join(tmpDir, 'hub.sqlite'), mediaSigner('s'));
        const sup = { authorize: () => null, online: () => false, command: async () => ({}) };
        const hub = new HubServer(store, sup, new Triage(store), {
          port: 0,
          hostname: '127.0.0.1',
          dataDir: tmpDir,
          webDist: tmpDir,
          open: true,
          secret: 's',
        });
        const port = hub.start().port;
        const res = await fetch('http://127.0.0.1:' + port + '/api/health');
        const status = res.status;
        hub.stop();
        store.db.close();
        console.log(JSON.stringify({ status, loaded: [...loaded] }));
        process.exit(0);
      `;
      const run = Bun.spawnSync([process.execPath, '-e', probe], {
        env: { ...process.env, PROBE_SRC: SRC, PROBE_TMP: dir, PROBE_FILTER: filterSrc },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      const parsed = JSON.parse(run.stdout.toString()) as { status: number; loaded: string[] };
      expect(parsed.status).toBe(200);

      const hubLoaded = parsed.loaded
        .filter((p) => p.startsWith(SRC))
        .map((p) => relative(SRC, p).split('\\').join('/'));
      expect(hubLoaded).toContain('server.ts');
      expect(hubLoaded).toContain('store.ts');
      const leakedDemo = hubLoaded.filter((p) => DEMO_ONLY_RE.test(p) || p === 'demo-loader.ts');
      expect(leakedDemo).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
