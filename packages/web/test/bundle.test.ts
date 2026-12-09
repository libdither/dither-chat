/**
 * Budgets for the web build (docs/perf.md "Budgets"): the startup set (what index.html loads before the app runs),
 * the total build (all non-map output files, raw and gzip), index.html, and every meaningful lazy/shared chunk
 * (>= 8 KB raw, or already tracked in budgets.json) so tiny re-export stubs do not cause churn while real regressions
 * are caught. It builds the app with vite.config.ts into a temp dir (packages/web/dist is never touched), about two
 * seconds. Over a budget fails; `bun scripts/budgets.ts --update` writes new ones (scripts/budgets.ts).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build, type Rollup } from 'vite';
import { budgetKeys, checkBudgets, WEB_BYTE_FLOOR, type Measure } from '../../../scripts/budgets.ts';

const web = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'dither-bundle-'));
let output: (Rollup.OutputChunk | Rollup.OutputAsset)[] = [];

beforeAll(async () => {
  // bun test sets NODE_ENV=test, and vite builds under it as for development: the entry half again as big.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const res = (await build({ root: web, configFile: join(web, 'vite.config.ts'), logLevel: 'silent', build: { outDir: out, emptyOutDir: true } })) as Rollup.RollupOutput | Rollup.RollupOutput[];
    output = (Array.isArray(res) ? res : [res]).flatMap((r) => r.output);
  } finally {
    process.env.NODE_ENV = env;
  }
}, 120_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

/** A file as it was written: bytes, and gzip at the default level (what vite prints). */
const sizes = (file: string) => {
  const buf = readFileSync(join(out, file));
  return { bytes: buf.byteLength, gzip: gzipSync(buf, { level: 6 }).byteLength };
};

/**
 * A name for a chunk that survives its content changing (the file name has a hash in it): the module it stands for
 * (a lazy screen's path, a package's file), "entry", or, for a shared chunk, "shared/" and the name rolldown gave it.
 */
function keyOf(o: Rollup.OutputChunk | Rollup.OutputAsset): string | null {
  if (o.fileName.endsWith('.map') || o.fileName === 'index.html') return null;
  if (o.type === 'asset') {
    if (o.fileName.endsWith('.css')) return `css/${o.names[0] ?? o.fileName}`;
    if (/\.m?js$/.test(o.fileName)) return `worker/${o.names[0] ?? basename(o.fileName).replace(/-[\w-]{8}(\.m?js)$/, '$1')}`;
    return null;
  }
  if (o.isEntry) return 'js/entry';
  const facade = o.facadeModuleId;
  if (!facade) return `js/shared/${o.name}`;
  const nm = facade.lastIndexOf('/node_modules/');
  return `js/${nm >= 0 ? facade.slice(nm + '/node_modules/'.length) : relative(web, facade)}`;
}

test('the build', () => {
  expect(output.some((o) => o.type === 'chunk' && o.isEntry)).toBe(true);
});

test('build metadata lives in build.json (precached) instead of inlined into startup JS', () => {
  const meta = JSON.parse(readFileSync(join(out, 'build.json'), 'utf8')) as { sha: string; subject: string; committed: number };
  expect(typeof meta.sha).toBe('string');
  expect(meta.sha.length).toBeGreaterThan(0);
  expect(typeof meta.subject).toBe('string');
  expect(typeof meta.committed).toBe('number');

  const sw = readFileSync(join(out, 'sw.js'), 'utf8');
  const precache: string[] = JSON.parse(sw.match(/const PRECACHE = '(.*)';/)![1].replace(/\\'/g, "'"));
  expect(precache).toContain('/build.json');

  const startupChunk = output.find((o): o is Rollup.OutputChunk => o.type === 'chunk' && o.name === 'startup');
  expect(startupChunk).toBeDefined();
  if (meta.subject.length >= 12) expect(startupChunk!.code).not.toContain(meta.subject);
  expect(startupChunk!.code).not.toContain('__BUILD_SUBJECT__');
  expect(startupChunk!.code).not.toContain('__BUILD_SHA__');
});

test('built startup.css establishes cascade layer order tokens -> base -> layout -> components -> overlays -> utilities', () => {
  const startupCss = output.find((o): o is Rollup.OutputAsset => o.type === 'asset' && o.fileName.endsWith('.css') && (o.names[0] === 'startup.css' || /^assets\/startup-/.test(o.fileName)));
  expect(startupCss).toBeDefined();
  const text = typeof startupCss!.source === 'string' ? startupCss!.source : Buffer.from(startupCss!.source).toString('utf8');
  const seen: string[] = [];
  for (const m of text.matchAll(/@layer\s+([^{;]+)[{;]/g)) {
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!seen.includes(name)) seen.push(name);
    }
  }
  expect(seen).toEqual(['tokens', 'base', 'layout', 'components', 'overlays', 'utilities']);
});

test('the service worker precaches only the critical app shell, leaving heavy lazy chunks in LAZY', () => {
  const sw = readFileSync(join(out, 'sw.js'), 'utf8');
  const stamped = sw.match(/const PRECACHE = '(.*)';/)?.[1];
  const lazyStamped = sw.match(/const LAZY = '(.*)';/)?.[1];
  expect(stamped).toBeDefined();
  expect(lazyStamped).toBeDefined();
  const precache: string[] = JSON.parse(stamped!.replace(/\\'/g, "'"));
  const lazy: string[] = JSON.parse(lazyStamped!.replace(/\\'/g, "'"));
  const written = readdirSync(join(out, 'assets'))
    .filter((f) => !f.endsWith('.map'))
    .map((f) => `/assets/${f}`);
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1]);
  expect(linked).toContain('/icon.svg');
  // Critical shell: index.html, manifest, icons, entry/startup JS & CSS, Timeline + its non-heavy dynamic imports,
  // prefetch, and the picture-send path (pack*, pack.worker*, jpegtran*.wasm).
  expect(precache).toEqual(expect.arrayContaining(['/index.html', '/manifest.webmanifest', '/icon-192.png', ...linked]));
  const timelineChunks = output
    .filter((o) => o.type === 'chunk' && /[\\/]src[\\/]ui[\\/]Timeline\.tsx$/.test(o.facadeModuleId ?? ''))
    .map((o) => `/${o.fileName}`);
  expect(timelineChunks.length).toBeGreaterThan(0);
  expect(precache).toEqual(expect.arrayContaining(timelineChunks));
  const criticalOffline = [
    /\/Stream-.*\.js$/,
    /\/Panel-.*\.js$/,
    /\/Poll-.*\.js$/,
    /\/Rich-.*\.js$/,
    /\/SystemChanges-.*\.js$/,
    /\/MentionPicker-.*\.js$/,
    /\/ChipLayer-.*\.js$/,
    /\/HistoryCard-.*\.js$/,
    /\/pack-.*\.js$/,
    /\/pack\.worker-.*\.js$/,
    /\/jpegtran-.*\.wasm$/,
  ];
  for (const re of criticalOffline) {
    expect(written.some((f) => re.test(f))).toBe(true);
    expect(precache.some((f) => re.test(f))).toBe(true);
    expect(lazy.some((f) => re.test(f))).toBe(false);
  }
  // Heavy optional chunks and lazy panes/routes must NOT block SW install; they belong in the background LAZY manifest.
  const heavyLazy = [/pdf\.worker/, /PdfView-/, /MailEditor-/, /\/code-/, /\/rfb-/, /lottie_light/, /jsQR/, /\/native-/, /FeedView-/, /GraphView-/, /Settings-/];
  for (const re of heavyLazy) {
    expect(written.some((f) => re.test(f))).toBe(true);
    expect(precache.some((f) => re.test(f))).toBe(false);
    expect(lazy.some((f) => re.test(f))).toBe(true);
  }
  const precacheAssets = precache.filter((f) => f.startsWith('/assets/'));
  expect([...precacheAssets, ...lazy].sort()).toEqual([...written].sort());
  expect(precacheAssets.length).toBeLessThan(written.length / 2);
  expect(precache.every((f) => !f.endsWith('.map'))).toBe(true);
  expect(sw).toMatch(/const BUILD = '[0-9a-f]{12}';/);
});

/** Non-startup chunks below this raw size (tiny re-export stubs and small helper splits) are covered by `total.*`. */
const TRACK_MIN_BYTES = 8 * 1024;

test('within budget', () => {
  const existing = budgetKeys('web');
  const measures: Measure[] = [];
  const requiredKeys = new Set<string>();
  const add = (key: string, s: { bytes: number; gzip: number }, required = false) => {
    measures.push({ key: `${key}.bytes`, value: s.bytes, kind: 'bytes' });
    measures.push({ key: `${key}.gzip`, value: s.gzip, kind: 'bytes' });
    if (required) {
      requiredKeys.add(`${key}.bytes`);
      requiredKeys.add(`${key}.gzip`);
    }
  };
  const cache = new Map<string, { bytes: number; gzip: number }>();
  const sizeOf = (file: string) => {
    let s = cache.get(file);
    if (!s) cache.set(file, (s = sizes(file)));
    return s;
  };

  // The startup set: what index.html has the browser fetch before the app's script runs.
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const startup = [
    ...html.matchAll(/<script type="module"[^>]* src="\/([^"]+)"/g),
    ...html.matchAll(/<link rel="modulepreload"[^>]* href="\/([^"]+)"/g),
    ...html.matchAll(/<link rel="stylesheet"[^>]* href="\/([^"]+)"/g),
  ].map((m) => m[1]);
  const byFile = new Map(output.map((o) => [o.fileName, o]));
  const set = startup.map((f) => ({ file: f, key: keyOf(byFile.get(f)!) ?? f, ...sizeOf(f) }));
  const startupKeys = new Set(set.map((s) => s.key));
  console.log(['startup set:', ...set.map((s) => `  ${s.key.padEnd(30)} ${s.bytes.toLocaleString('en-US').padStart(10)} ${s.gzip.toLocaleString('en-US').padStart(9)} gzip`)].join('\n'));
  add('startup', { bytes: set.reduce((n, s) => n + s.bytes, 0), gzip: set.reduce((n, s) => n + s.gzip, 0) }, true);
  measures.push({ key: 'startup.files', value: set.length, kind: 'count' });
  requiredKeys.add('startup.files');

  // Total across every non-map output file (HTML, JS chunks, CSS, workers, WASM), so untracked small chunks cannot grow unseen.
  const allFiles = output.filter((o) => !o.fileName.endsWith('.map'));
  add(
    'total',
    {
      bytes: allFiles.reduce((n, o) => n + sizeOf(o.fileName).bytes, 0),
      gzip: allFiles.reduce((n, o) => n + sizeOf(o.fileName).gzip, 0),
    },
    true,
  );
  add('html/index.html', sizeOf('index.html'), true);

  const keyed = output.map((o) => ({ o, key: keyOf(o) })).filter((x): x is { o: Rollup.OutputChunk | Rollup.OutputAsset; key: string } => !!x.key);
  keyed.sort((a, b) => a.key.localeCompare(b.key));
  for (const { o, key } of keyed) {
    const s = sizeOf(o.fileName);
    const isStartup = startupKeys.has(key);
    // Keep tracking chunks already present in budgets.json (hysteresis) so chunks near 8 KB do not flap in and out.
    if (isStartup || s.bytes >= TRACK_MIN_BYTES || existing.has(`${key}.bytes`) || existing.has(`${key}.gzip`)) {
      add(key, s, isStartup);
    }
  }

  // Missing startup, total.*, or html/index.html budgets are fatal; a brand-new lazy chunk that just crossed 8 KB is
  // already guarded by total.* and reported as a non-fatal hint until added with --update.
  const r = checkBudgets('web', measures, {
    title: 'Budgets: the web build',
    byteFloor: WEB_BYTE_FLOOR,
    missingAsHint: (key) => !requiredKeys.has(key),
  });
  expect([...r.over, ...r.raisedWithoutReason, ...r.missing]).toEqual([]);
});
