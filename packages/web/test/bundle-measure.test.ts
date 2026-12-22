import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { checkBudgets } from '../../../scripts/budgets.ts';
import { measureWeb, type BuildRecord } from '../build/measure.ts';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bundle-measure-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const html = '<script type="module" src="/entry.js"></script>';
const write = (file: string, content: string) => writeFileSync(join(root, file), content);
function fixture(extra?: string) {
  const output: BuildRecord = [
    { type: 'asset', fileName: 'index.html' },
    { type: 'chunk', fileName: 'entry.js', name: 'entry', isEntry: true },
    { type: 'chunk', fileName: 'page.js', name: 'page', isEntry: false },
    { type: 'asset', fileName: 'page.css' },
    { type: 'asset', fileName: 'worker.mjs' },
    { type: 'asset', fileName: 'image.wasm' },
  ];
  write('index.html', html);
  write('entry.js', 'e'.repeat(100));
  write('icon.svg', 'icon');
  write('page.js', 'p'.repeat(50));
  write('page.css', 'css');
  write('worker.mjs', 'w'.repeat(200));
  write('image.wasm', 'wasm');
  const lazy = ['/page.js', '/page.css', '/worker.mjs'];
  if (extra) {
    write(extra, 'small');
    output.push({ type: 'chunk', fileName: extra, name: 'extra', isEntry: false });
    lazy.push('/' + extra);
  }
  write('sw.js', `const PRECACHE = '["/index.html","/entry.js","/icon.svg","/image.wasm"]';\nconst LAZY = '${JSON.stringify(lazy)}';`);
  return output;
}

test('shell includes public files, lazy maxima exclude workers, and worker totals include WASM', () => {
  const { measures, breakdown } = measureWeb(root, fixture());
  const values = Object.fromEntries(measures.map((m) => [m.key, m.value]));
  expect(measures).toHaveLength(15);
  expect(values['startup.files']).toBe(1);
  expect(values['startup.bytes']).toBe(100);
  expect(values['total.bytes']).toBe(html.length + 100 + 50 + 3 + 200 + 4);
  expect(values['shell.bytes']).toBe(html.length + 100 + 4 + 4);
  expect(values['shell.gzip']).toBe([html, 'e'.repeat(100), 'icon', 'wasm'].reduce((n, s) => n + gzipSync(s, { level: 6 }).byteLength, 0));
  expect(values['lazy.maxJs.bytes']).toBe(50);
  expect(values['lazy.maxCss.bytes']).toBe(3);
  expect(values['workers.bytes']).toBe(204);
  expect(breakdown.map((row) => row.bytes)).toEqual([200, 100, 50, html.length, 4, 3]);
});

test('adding, renaming and removing a lazy chunk changes only the summary while aggregates fit', () => {
  const summary = join(root, 'summary.md');
  const budgets = () => readFileSync(join(root, 'budgets.json'), 'utf8');
  function check(output: BuildRecord, update: boolean) {
    const { measures, breakdown } = measureWeb(root, output);
    const env = { BUDGETS_UPDATE: update ? '1' : '0', GITHUB_STEP_SUMMARY: summary };
    const r = checkBudgets('web', measures, { title: 'test', breakdown, root, env });
    expect([...r.missing, ...r.over, ...r.raisedWithoutReason]).toEqual([]);
  }
  check(fixture(), true);
  const before = budgets();
  for (const file of ['extra.js', 'renamed.js', undefined]) {
    const output = fixture(file);
    check(output, false);
    check(output, true);
    expect(budgets()).toBe(before);
  }
  const text = readFileSync(summary, 'utf8');
  expect(text).toContain('extra.js');
  expect(text).toContain('renamed.js');
});

test('a larger precached icon trips the shell cap even when Vite output stays the same', () => {
  const output = fixture();
  const opts = { title: 'test', root };
  checkBudgets('web', measureWeb(root, output).measures, { ...opts, env: { BUDGETS_UPDATE: '1' } });
  write('icon.svg', 'x'.repeat(6000));
  const r = checkBudgets('web', measureWeb(root, output).measures, { ...opts, env: {} });
  expect(r.over).toHaveLength(1);
  expect(r.over[0]).toContain('shell.bytes');
});
