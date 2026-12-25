/** Test the production files shared by CI, or a fresh temporary build locally (docs/perf.md "Budgets"). */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkBudgets } from '../../../scripts/budgets.ts';
import { CHAT_COMMON_ENTRIES, CRITICAL_DYNAMIC_ENTRIES, CRITICAL_STATIC_ENTRIES, HEAVY_OPTIONAL_ENTRIES, LAZY_KNIP_ENTRIES, STARTUP_ENTRIES } from '../build/entries.ts';
import { buildWeb, manifests, measureWeb, type BuildRecord } from '../build/measure.ts';

function prepared({ DITHER_WEB_BUILD_RECORD: record, DITHER_WEB_DIST: dist }: NodeJS.ProcessEnv) {
  if (!record && !dist) return;
  if (!record || !dist) throw new Error('Set DITHER_WEB_BUILD_RECORD and DITHER_WEB_DIST together');
  return { out: dist, output: JSON.parse(readFileSync(record, 'utf8')) as BuildRecord };
}

let temp: string | undefined;
let out: string;
let output: BuildRecord;

beforeAll(async () => {
  const existing = prepared(process.env);
  if (existing) {
    ({ out, output } = existing);
  } else {
    temp = mkdtempSync(join(tmpdir(), 'dither-bundle-'));
    out = join(temp, 'dist');
    output = await buildWeb(out);
  }
}, 120_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

test('every source in the web build and Knip manifest exists', () => {
  const entries = [
    ...STARTUP_ENTRIES,
    ...CRITICAL_STATIC_ENTRIES,
    ...CRITICAL_DYNAMIC_ENTRIES,
    ...CHAT_COMMON_ENTRIES,
    ...HEAVY_OPTIONAL_ENTRIES.sources,
    ...LAZY_KNIP_ENTRIES,
  ];
  expect(entries.filter((path) => !existsSync(join(import.meta.dir, '..', path)))).toEqual([]);
});

test('the build record is portable and stays outside dist', () => {
  expect(output.some((o) => o.type === 'chunk' && o.isEntry)).toBe(true);
  for (const o of output) {
    if (o.type === 'chunk' && o.facadeModuleId) {
      expect(isAbsolute(o.facadeModuleId)).toBe(false);
      expect(o.facadeModuleId.split('/')).not.toContain('..');
    }
  }
  const record = JSON.stringify(output);
  for (const file of readdirSync(out, { recursive: true, encoding: 'utf8' })) {
    if (file.endsWith('.json')) expect(readFileSync(join(out, file), 'utf8').trim()).not.toBe(record);
  }
});

test('measurements survive loading the same build as a prepared build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-record-'));
  try {
    const path = join(dir, 'record.json');
    writeFileSync(path, JSON.stringify(output));
    const loaded = prepared({ DITHER_WEB_BUILD_RECORD: path, DITHER_WEB_DIST: out })!;
    expect(measureWeb(loaded.out, loaded.output)).toEqual(measureWeb(out, output));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build metadata lives in build.json (precached) instead of inlined into startup JS', () => {
  const meta = JSON.parse(readFileSync(join(out, 'build.json'), 'utf8')) as { sha: string; subject: string; committed: number };
  expect(typeof meta.sha).toBe('string');
  expect(meta.sha.length).toBeGreaterThan(0);
  expect(typeof meta.subject).toBe('string');
  expect(typeof meta.committed).toBe('number');

  expect(manifests(out).precache).toContain('/build.json');

  const startupChunk = output.find((o) => o.type === 'chunk' && o.name === 'startup');
  expect(startupChunk).toBeDefined();
  const code = readFileSync(join(out, startupChunk!.fileName), 'utf8');
  if (meta.subject.length >= 12) expect(code).not.toContain(meta.subject);
  expect(code).not.toContain('__BUILD_SUBJECT__');
  expect(code).not.toContain('__BUILD_SHA__');
});

test('lazy HTTP contracts and adapter validators stay out of startup', () => {
  const startup = output.find((o) => o.type === 'chunk' && o.name === 'startup')!;
  const code = readFileSync(join(out, startup.fileName), 'utf8');
  const worker = readFileSync(join(out, 'sw.js'), 'utf8');
  expect(worker).toContain('/api/loudness/answers');
  expect(worker).not.toContain('/api/triage/factors/');
  expect(code).not.toContain('/api/accounts/kinds');
  expect(code).not.toContain('/api/triage/factors/');
  expect(code).not.toContain('hello.network must be a non-empty string');
});

test('built startup.css establishes cascade layer order tokens -> base -> layout -> components -> overlays -> utilities', () => {
  const startupCss = output.find((o) => o.type === 'asset' && o.fileName.endsWith('.css') && (o.name === 'startup.css' || /^assets\/startup-/.test(o.fileName)));
  expect(startupCss).toBeDefined();
  const text = readFileSync(join(out, startupCss!.fileName), 'utf8');
  const seen: string[] = [];
  for (const m of text.matchAll(/@layer\s+([^{;]+)[{;]/g)) {
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!seen.includes(name)) seen.push(name);
    }
  }
  expect(seen).toEqual(['tokens', 'base', 'layout', 'components', 'overlays', 'utilities']);
});

test('CSS Modules ship scoped selectors with their owning chunks in the right cache tier', () => {
  const { precache, lazy } = manifests(out);
  for (const [chunk, local, tier] of [['Timeline', 'popover', precache], ['Settings', 'subject', lazy]] as const) {
    const files = tier.filter((path) => path.startsWith('/assets/' + chunk + '-'));
    const read = (ext: string) => files.filter((path) => path.endsWith(ext)).map((path) => readFileSync(join(out, path), 'utf8')).join('\n');
    const css = read('.css');
    const scoped = css.match(new RegExp('\\.(_' + local + '_[\\w-]+)\\b'))?.[1];
    expect(scoped).toBeTruthy();
    expect(read('.js')).toContain(scoped!);
  }
});

test('the service worker precaches only the critical app shell, leaving heavy lazy chunks in LAZY', () => {
  const sw = readFileSync(join(out, 'sw.js'), 'utf8');
  const { precache, lazy } = manifests(out);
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
    /\/Reactions-.*\.js$/,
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
  const heavyLazy = [/pdf\.worker/, /PdfView-/, /MailEditor-/, /\/code-/, /\/rfb-/, /lottie_light/, /jsQR/, /\/native-/, /FeedView-/, /GraphView-/, /Settings-/, /networkSearch-/];
  for (const re of heavyLazy) {
    expect(written.some((f) => re.test(f))).toBe(true);
    expect(precache.some((f) => re.test(f))).toBe(false);
    expect(lazy.some((f) => re.test(f))).toBe(true);
  }
  const precacheAssets = precache.filter((f) => f.startsWith('/assets/'));
  expect([...precacheAssets, ...lazy].sort()).toEqual([...written].sort());
  expect(precacheAssets.length).toBeLessThan(written.length / 2);
  expect(precache.every((f) => !f.endsWith('.map'))).toBe(true);
  // Parse as a classic script. A module import or export would prevent registration.
  expect(() => new Function(sw)).not.toThrow();
  expect(sw).not.toMatch(/\b(?:import|importScripts)\s*\(/);
  expect(sw).toMatch(/const BUILD = '[0-9a-f]{12}';/);
});

test('within budget', () => {
  const { measures, breakdown } = measureWeb(out, output);
  console.log(measures.map((m) => `${m.key.padEnd(26)} ${m.value.toLocaleString('en-US').padStart(10)}`).join('\n'));
  const r = checkBudgets('web', measures, { title: 'Budgets: the web build', breakdown });
  expect([...r.over, ...r.raisedWithoutReason, ...r.missing]).toEqual([]);
});
