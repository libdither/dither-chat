import { afterEach, beforeEach, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const repo = join(import.meta.dir, '../../..');
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-checks-'));
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fixture(path: string, contents?: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  if (contents === undefined) copyFileSync(join(repo, path), file);
  else writeFileSync(file, contents);
  return file;
}

function run(...args: string[]) {
  const proc = Bun.spawnSync(['bun', ...args], { cwd: root });
  return { code: proc.exitCode, output: (proc.stdout.toString() + proc.stderr.toString()).trim() };
}

test('static checks match the standalone commands and report all failures', () => {
  const checks = ['tests', 'css', 'ui', 'cycles', 'escape', 'redraws'];
  for (const name of [...checks, 'source', 'static']) fixture(`scripts/check-${name}.ts`);
  fixture('scripts/generate-android-bridge.ts');
  fixture('scripts/generate-networks.ts');
  fixture('scripts/generate-db-types.ts');
  fixture('packages/hub/src/schema.sql', 'CREATE TABLE sample (id INTEGER PRIMARY KEY);');
  fixture('packages/hub/src/mail/schema.sql', 'CREATE TABLE mailbox (id TEXT PRIMARY KEY);');
  expect(run('scripts/generate-db-types.ts', '--write').code).toBe(0);
  fixture('packages/protocol/src/android-bridge/schema.ts');
  for (const file of ['types', 'index', 'posts']) fixture(`packages/protocol/src/networks/${file}.ts`);
  expect(run('scripts/generate-android-bridge.ts', '--write').code).toBe(0);
  expect(run('scripts/generate-networks.ts', '--write').code).toBe(0);
  fixture('package.json', '{}');
  fixture('scripts/test-waits.json', '{"files":{}}');
  fixture('scripts/redraws-known.json', '{"known":[]}');
  // Only the Android driver needs contents. The catalog checks all other paths against workflow jobs.
  fixture('scripts/scenario-catalog.ts');
  for (const file of new Bun.Glob('.github/workflows/*.{yml,yaml}').scanSync(repo)) fixture(file);
  for (const dir of ['scripts', 'scripts/manual']) {
    for (const file of new Bun.Glob(dir + '/verify-*.ts').scanSync(repo)) fixture(file, file === 'scripts/verify-android.ts' ? undefined : '');
  }
  fixture('packages/web/tsconfig.json', '{"compilerOptions":{"noLib":true,"types":[]},"include":["src"]}');
  fixture('packages/web/src/routes.ts', 'export {};');
  fixture('packages/web/src/styles.css', '');
  // Meet the cycle check's minimum edge count without needing the whole repository.
  fixture('packages/web/src/imports.ts', "import './routes.ts';\n".repeat(500));
  const component = 'packages/web/src/View.tsx';
  fixture(component, 'export const View = () => <div />;');
  expect(run('scripts/check-static.ts').code).toBe(0);

  const extra = fixture('scripts/verify-uncatalogued.ts', '');
  expect(run('scripts/check-static.ts').output).toContain('uncatalogued: scripts/verify-uncatalogued.ts');
  rmSync(extra);

  // Check each side independently, including an APK-only edit.
  for (const file of ['packages/web/src/android-bridge.generated.ts', 'apps/android/app/src/main/java/org/libdither/chat/BridgeContract.generated.kt']) {
    fixture(file, '// stale');
    const stale = run('scripts/generate-android-bridge.ts', '--check');
    expect(stale.code).toBe(1);
    expect(stale.output).toContain(file);
    expect(run('scripts/generate-android-bridge.ts', '--write').code).toBe(0);
  }
  fixture('packages/hub/src/mail/schema-extra.sql', 'CREATE TABLE extra (value BLOB);');
  expect(run('scripts/generate-db-types.ts', '--check').code).toBe(1);
  expect(run('scripts/check-static.ts').output).toContain('Stale SQLite row types');
  expect(run('scripts/generate-db-types.ts', '--write').code).toBe(0);
  fixture('packages/protocol/src/networks/core.generated.ts', '// stale');
  expect(run('scripts/generate-networks.ts', '--check').code).toBe(1);
  expect(run('scripts/generate-networks.ts', '--write').code).toBe(0);

  fixture(component, `export const View = () => <select />;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };`);
  const combined = run('scripts/check-static.ts');
  expect(combined.code).toBe(1);
  expect(combined.output).toContain('no-native-picker');
  expect(combined.output).toContain('acts on Escape without preventDefault()');
  for (const name of checks) {
    const individual = run(`scripts/check-${name}.ts`);
    const fails = name === 'ui' || name === 'escape';
    expect(individual.code).toBe(fails ? 1 : 0);
    expect(combined.output).toContain(individual.output);
    expect(combined.output).toContain(`== check:${name} ${fails ? 'FAILED' : 'ok'}`);
  }
}, 30_000);

test('project references reuse unchanged declarations, replace missing output and invalidate consumers on API changes', () => {
  fixture('scripts/typecheck.ts');
  fixture('tsconfig.build.json');
  fixture('packages/protocol/tsconfig.build.json');
  fixture('packages/hub/tsconfig.json');
  // Keep these miniature builds independent of ambient Bun and browser libraries.
  const base = JSON.parse(readFileSync(join(repo, 'tsconfig.base.json'), 'utf8'));
  fixture('tsconfig.base.json', JSON.stringify({ compilerOptions: { ...base.compilerOptions, types: [], lib: ['ES5'] } }));
  const protocol = 'packages/protocol/src/index.ts';
  fixture(protocol, 'export function value(): number { return 1; }');
  fixture('packages/hub/src/use.ts', "import { value } from '../../protocol/src/index.ts'; export const n: number = value();");
  const check = () => run('scripts/typecheck.ts', 'hub');
  expect(check().code).toBe(0);
  const cache = join(root, '.cache/typecheck');
  const declaration = join(cache, 'protocol/types/index.d.ts');
  const info = join(cache, 'hub.tsbuildinfo');
  expect(readFileSync(info, 'utf8')).toContain('protocol/types/index.d.ts');
  // A fixed timestamp detects a rewrite even when TypeScript would write identical bytes.
  utimesSync(info, 1, 1);
  fixture(protocol, 'export function value(): number { return 2; }');
  expect(check().code).toBe(0);
  expect(statSync(info).mtimeMs).toBe(1000);

  rmSync(declaration);
  expect(check().code).toBe(0);
  expect(readFileSync(declaration, 'utf8')).toContain('value(): number');
  fixture(protocol, "export function value(): string { return 'changed'; }");
  const changed = check();
  expect(changed.code).toBe(1);
  expect(changed.output).toContain('use.ts');
  expect(changed.output).toContain('TS2322');
}, 30_000);

test('Bun globals belong to web tests only', () => {
  fixture('tsconfig.base.json');
  fixture('packages/web/tsconfig.json');
  fixture('packages/web/tsconfig.test.json');
  fixture('packages/protocol/tsconfig.build.json');
  fixture('packages/protocol/src/index.ts', 'export {};');
  for (const dir of ['src', 'test']) fixture(`packages/web/${dir}/global.ts`, 'export const version = Bun.version;');
  const check = (file: string) => run('x', 'tsc', '-p', `packages/web/${file}`, '--noEmit');
  const browser = check('tsconfig.json');
  expect(browser.code).toBe(2);
  expect(browser.output).toContain("Cannot find name 'Bun'");
  expect(check('tsconfig.test.json').code).toBe(0);
}, 30_000);
