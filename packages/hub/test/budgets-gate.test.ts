/**
 * Budget raise-gate behavior when the base commit cannot be read (scripts/budgets.ts): on GitHub Actions, a missing
 * base commit (such as a shallow checkout without fetch-depth: 2) fails instead of silently skipping the raise check;
 * locally, it degrades to a note.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { allowance, checkBudgets, wellUnder } from '../../../scripts/budgets.ts';

const KEYS = ['GITHUB_ACTIONS', 'BUDGETS_BASE', 'BUDGETS_UPDATE', 'GITHUB_STEP_SUMMARY'] as const;
const saved = new Map<string, string | undefined>();

function setEnv(next: Partial<Record<(typeof KEYS)[number], string | undefined>>) {
  for (const k of KEYS) {
    if (!saved.has(k)) saved.set(k, process.env[k]);
    const v = next[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved.clear();
});

describe('checkBudgets base-commit gate', () => {
  test('fails on GitHub Actions when the base commit is missing', () => {
    setEnv({ GITHUB_ACTIONS: '1', BUDGETS_BASE: 'nonexistentref', BUDGETS_UPDATE: undefined, GITHUB_STEP_SUMMARY: undefined });
    const r = checkBudgets('__budgets_gate_test__', [], { title: 'test' });
    expect(r.raisedWithoutReason).toHaveLength(1);
    expect(r.raisedWithoutReason[0]).toContain('nonexistentref');
    expect(r.raisedWithoutReason[0]).toContain('fetch-depth: 2');
  });

  test('stays a note locally when the base commit is missing', () => {
    setEnv({ GITHUB_ACTIONS: undefined, BUDGETS_BASE: 'nonexistentref', BUDGETS_UPDATE: undefined, GITHUB_STEP_SUMMARY: undefined });
    const r = checkBudgets('__budgets_gate_test__', [], { title: 'test' });
    expect(r.raisedWithoutReason).toEqual([]);
    expect(r.notes.some((n) => n.includes('nonexistentref'))).toBe(true);
  });
});

describe('allowance and wellUnder headroom floor', () => {
  test('enforces minimum byte headroom floors (512 B raw, 256 B compressed) and 2% for larger entries', () => {
    // Small raw bytes: floor of 512 B wins over 2%.
    expect(allowance({ key: 'js/entry.bytes', value: 1453, kind: 'bytes' })).toBe(1453 + 512);
    // Small compressed bytes (.gzip / .zstd): floor of 256 B wins over 2%.
    expect(allowance({ key: 'js/entry.gzip', value: 835, kind: 'bytes' })).toBe(835 + 256);
    expect(allowance({ key: 'page.first.zstd', value: 5420, kind: 'bytes' })).toBe(5420 + 256);
    // Large entries: 2% wins over the floor.
    expect(allowance({ key: 'startup.bytes', value: 1_000_000, kind: 'bytes' })).toBe(1_020_000);
    expect(allowance({ key: 'startup.gzip', value: 300_000, kind: 'bytes' })).toBe(306_000);
    // Counts get zero headroom.
    expect(allowance({ key: 'startup.files', value: 4, kind: 'count' })).toBe(4);
  });

  test('wellUnder respects the same headroom floor so freshly updated budgets never hint', () => {
    const raw = { key: 'js/entry.bytes', value: 1453, kind: 'bytes' as const };
    expect(wellUnder(raw, { measured: 1453, budget: allowance(raw) })).toBe(false);
    expect(wellUnder(raw, { measured: 1453, budget: 1453 + 2 * 512 })).toBe(false);
    expect(wellUnder(raw, { measured: 1453, budget: 1453 + 2 * 512 + 1 })).toBe(true);

    const gz = { key: 'js/entry.gzip', value: 835, kind: 'bytes' as const };
    expect(wellUnder(gz, { measured: 835, budget: allowance(gz) })).toBe(false);
    expect(wellUnder(gz, { measured: 835, budget: 835 + 2 * 256 })).toBe(false);
    expect(wellUnder(gz, { measured: 835, budget: 835 + 2 * 256 + 1 })).toBe(true);

    const cnt = { key: 'startup.files', value: 4, kind: 'count' as const };
    expect(wellUnder(cnt, { measured: 4, budget: 4 })).toBe(false);
    expect(wellUnder(cnt, { measured: 4, budget: 5 })).toBe(true);
  });
});
