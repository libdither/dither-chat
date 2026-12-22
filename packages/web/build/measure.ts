import { readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Rollup } from 'vite';
import type { Measure } from '../../../scripts/budgets.ts';

const web = join(import.meta.dir, '..');
const root = join(web, '../..');

/** Only the Vite metadata the checks need. All sizes and contents come from the files on disk. */
export type BuildRecord = Array<
  | { type: 'asset'; fileName: string; name?: string }
  | { type: 'chunk'; fileName: string; name: string; isEntry: boolean; facadeModuleId?: string }
>;

function modulePath(id: string | null) {
  if (!id || !isAbsolute(id)) return;
  const path = relative(root, id.split('?')[0]);
  if (!isAbsolute(path) && !path.startsWith('..')) return path.split(sep).join('/');
}

export async function buildWeb(outDir: string): Promise<BuildRecord> {
  // bun test sets NODE_ENV=test, which would include development code in the bundle.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const { build } = await import('vite');
    const result = await build({ root: web, configFile: join(web, 'vite.config.ts'), logLevel: 'warn', build: { outDir, emptyOutDir: true } }) as Rollup.RollupOutput | Rollup.RollupOutput[];
    return (Array.isArray(result) ? result : [result]).flatMap((r) => r.output)
      .filter((o) => !o.fileName.endsWith('.map'))
      .map((o) => o.type === 'asset'
        ? { type: o.type, fileName: o.fileName, name: o.names[0] && basename(o.names[0]) }
        : { type: o.type, fileName: o.fileName, name: basename(o.name), isEntry: o.isEntry, facadeModuleId: modulePath(o.facadeModuleId) });
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
}

export function manifests(out: string) {
  const sw = readFileSync(join(out, 'sw.js'), 'utf8');
  function parse(stamp: string | undefined): string[] {
    if (!stamp) throw new Error('Missing service worker manifest');
    return JSON.parse(stamp.replace(/\\'/g, "'"));
  }
  return { precache: parse(sw.match(/const PRECACHE = '(.*)';/)?.[1]), lazy: parse(sw.match(/const LAZY = '(.*)';/)?.[1]) };
}

type Size = { bytes: number; gzip: number };

export function measureWeb(out: string, output: BuildRecord) {
  const cache = new Map<string, Size>();
  function size(file: string): Size {
    const cached = cache.get(file);
    if (cached) return cached;
    const buf = readFileSync(join(out, file));
    const s = { bytes: buf.byteLength, gzip: gzipSync(buf, { level: 6 }).byteLength };
    cache.set(file, s);
    return s;
  }
  const sum = (files: string[]) => files.map(size).reduce((a, b) => ({ bytes: a.bytes + b.bytes, gzip: a.gzip + b.gzip }), { bytes: 0, gzip: 0 });
  const measures: Measure[] = [];
  function add(key: string, s: Size) {
    measures.push({ key: `${key}.bytes`, value: s.bytes, kind: 'bytes' }, { key: `${key}.gzip`, value: s.gzip, kind: 'bytes' });
  }

  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const startup = [
    ...html.matchAll(/<script type="module"[^>]* src="\/([^"]+)"/g),
    ...html.matchAll(/<link rel="modulepreload"[^>]* href="\/([^"]+)"/g),
    ...html.matchAll(/<link rel="stylesheet"[^>]* href="\/([^"]+)"/g),
  ].map((m) => m[1]);
  const { precache, lazy } = manifests(out);
  const lazySet = new Set(lazy);
  const files = output.map((o) => o.fileName);
  // Vite emits worker scripts as assets, distinct from application JS chunks.
  const workers = new Set(output.filter((o) => o.type === 'asset' && /\.(m?js|wasm)$/.test(o.fileName)).map((o) => o.fileName));
  function largest(pattern: RegExp) {
    const sizes = files.filter((f) => lazySet.has('/' + f) && !workers.has(f) && pattern.test(f)).map(size);
    return { bytes: Math.max(0, ...sizes.map((s) => s.bytes)), gzip: Math.max(0, ...sizes.map((s) => s.gzip)) };
  }

  add('startup', sum(startup));
  measures.push({ key: 'startup.files', value: startup.length, kind: 'count' });
  add('total', sum(files));
  add('html/index.html', size('index.html'));
  add('shell', sum(precache.map((url) => url.slice(1))));
  add('lazy.maxJs', largest(/\.m?js$/));
  add('lazy.maxCss', largest(/\.css$/));
  add('workers', sum([...workers]));

  const breakdown = output.map((o) => ({
    file: o.fileName,
    module: o.type === 'chunk' ? o.facadeModuleId ?? o.name : o.name,
    ...size(o.fileName),
  })).sort((a, b) => b.bytes - a.bytes);
  return { measures, breakdown };
}
