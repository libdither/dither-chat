/**
 * Budget raise-gate behavior when the base commit cannot be read (scripts/budgets.ts): on GitHub Actions, a missing
 * base commit (such as a shallow checkout without fetch-depth: 2) fails instead of silently skipping the raise check;
 * locally, it degrades to a note.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { checkBudgets } from '../../../scripts/budgets.ts';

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
