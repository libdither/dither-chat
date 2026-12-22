import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowance, checkBudgets, type Measure } from '../../../scripts/budgets.ts';

let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'budget-gate-'));
  file = join(root, 'budgets.json');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const bytes = (key: string, value: number): Measure => ({ key, value, kind: 'bytes' });
const count = (key: string, value: number): Measure => ({ key, value, kind: 'count' });
const read = () => readFileSync(file, 'utf8');
const write = (web: object) => writeFileSync(file, JSON.stringify({ web }));
const check = (measures: Measure[], env: NodeJS.ProcessEnv = {}) => checkBudgets('web', measures, { title: 'test', root, env });
const update = { BUDGETS_UPDATE: '1' };

test('a missing base fails on GitHub Actions and stays a note locally', () => {
  const base = { BUDGETS_BASE: 'nonexistentref' };
  const ci = check([], { ...base, GITHUB_ACTIONS: '1' });
  expect(ci.raisedWithoutReason).toHaveLength(1);
  expect(ci.raisedWithoutReason[0]).toContain('nonexistentref');
  expect(ci.raisedWithoutReason[0]).toContain('fetch-depth: 2');
  const local = check([], base);
  expect(local.raisedWithoutReason).toEqual([]);
  expect(local.notes.some((n) => n.includes('nonexistentref'))).toBe(true);
});

test('a raise from a legacy base needs a new reason, including against the first parent in CI', () => {
  function git(...args: string[]) {
    const result = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  git('init', '-q');
  write({ 'startup.files': { measured: 2, budget: 3, reason: 'original split' } });
  git('add', 'budgets.json');
  git('commit', '-qm', 'legacy budget');
  git('commit', '--allow-empty', '-qm', 'current build');
  const measures = [count('startup.files', 4)];
  for (const reason of [undefined, '  ', 'original split']) {
    write({ 'startup.files': { budget: 4, reason } });
    expect(check(measures, { GITHUB_ACTIONS: '1' }).raisedWithoutReason).toHaveLength(1);
  }
  write({ 'startup.files': { budget: 4, reason: 'separate entry stylesheet' } });
  expect(check(measures, { BUDGETS_BASE: 'HEAD^1' }).raisedWithoutReason).toEqual([]);
});

test('checks are read-only, missing and duplicate measurements fail, and update is idempotent', () => {
  const measures = [bytes('shell.bytes', 1000), count('startup.files', 3)];
  write({ 'js/retired.bytes': { budget: 900 }, 'startup.files': { measured: 4, budget: 4, reason: 'split' } });
  const before = read();
  expect(check(measures).missing[0]).toContain('shell.bytes');
  expect(checkBudgets('hub', [bytes('bootstrap.bytes', 100)], { root, title: 'hub', env: {} }).missing).toHaveLength(1);
  expect(() => check([...measures, measures[0]], update)).toThrow('measured twice');
  expect(read()).toBe(before);
  expect(check(measures, update).missing).toEqual([]);
  const first = read();
  expect(JSON.parse(first).web).toEqual({ 'startup.files': { budget: 4, reason: 'split' }, 'shell.bytes': { budget: 5120 } });
  check(measures, update);
  expect(read()).toBe(first);
});

test('only exceeded caps rise with a reason, only well-under caps fall with --tighten', () => {
  const measures = [bytes('shell.bytes', 1024), bytes('total.bytes', 2048), count('startup.files', 3), bytes('startup.gzip', 500)];
  write({ 'shell.bytes': { budget: 1023 }, 'total.bytes': { budget: 2000 }, 'startup.files': { budget: 4 }, 'startup.gzip': { budget: 501 } });
  expect(check(measures).over).toHaveLength(2);
  expect(check(measures, update).over).toHaveLength(2);
  const reason = 'precache an icon';
  expect(check(measures, { ...update, BUDGETS_REASON: reason }).over).toEqual([]);
  const raised = JSON.parse(read()).web;
  expect(raised).toEqual({
    'shell.bytes': { budget: 5120, reason }, 'total.bytes': { budget: 6144, reason },
    'startup.files': { budget: 4 }, 'startup.gzip': { budget: 501 },
  });
  check(measures, { BUDGETS_TIGHTEN: '1' });
  expect(JSON.parse(read()).web).toEqual({ ...raised, 'startup.files': { budget: 3 } });
});

test('byte hints and tightening require more than twice the normal headroom', () => {
  const m = bytes('shell.bytes', 1024);
  write({ 'shell.bytes': { budget: 1024 + 2 * 4096 } });
  expect(check([m]).hints).toEqual([]);
  write({ 'shell.bytes': { budget: 1024 + 2 * 4096 + 1 } });
  expect(check([m]).hints[0]).toContain('--tighten');
  check([m], { BUDGETS_TIGHTEN: '1' });
  expect(JSON.parse(read()).web['shell.bytes'].budget).toBe(5120);
});

test('web bytes get 5% or the floor rounded up to a KiB, hub bytes get 2% and counts stay exact', () => {
  expect(allowance(bytes('live.triaged.bytes', 849), 'hub')).toBe(866);
  expect(allowance(bytes('page.first.zstd', 5420), 'hub')).toBe(5529);
  expect(allowance(count('live.triaged.fields', 41), 'hub')).toBe(41);
  expect(allowance(bytes('shell.bytes', 1025), 'web')).toBe(6144);
  expect(allowance(bytes('shell.gzip', 512), 'web')).toBe(2048);
  expect(allowance(bytes('total.bytes', 1_000_000), 'web')).toBe(1_050_624);
  expect(allowance(count('startup.files', 4), 'web')).toBe(4);
});
