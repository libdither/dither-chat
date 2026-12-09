/**
 * Budget raise-gate behavior when the base commit cannot be read (scripts/budgets.ts): on GitHub Actions, a missing
 * base commit (such as a shallow checkout without fetch-depth: 2) fails instead of silently skipping the raise check;
 * locally, it degrades to a note.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { allowance, checkBudgets, WEB_BYTE_FLOOR, wellUnder } from '../../../scripts/budgets.ts';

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

describe('checkBudgets missing vs missingAsHint', () => {
  test('treats missing hub budgets as fatal when missingAsHint is not provided', () => {
    setEnv({ GITHUB_ACTIONS: undefined, BUDGETS_BASE: 'nonexistentref', BUDGETS_UPDATE: undefined, GITHUB_STEP_SUMMARY: undefined });
    const r = checkBudgets(
      '__budgets_gate_test__',
      [
        { key: 'bootstrap.bytes', value: 389_946, kind: 'bytes' },
        { key: 'live.triaged.bytes', value: 849, kind: 'bytes' },
      ],
      { title: 'test hub' },
    );
    expect(r.missing).toHaveLength(2);
    expect(r.missing[0]).toContain('bootstrap.bytes');
    expect(r.missing[1]).toContain('live.triaged.bytes');
    expect(r.hints).toEqual([]);
  });

  test('keeps missing startup/total keys fatal while reporting a new lazy chunk as a non-fatal hint', () => {
    setEnv({ GITHUB_ACTIONS: undefined, BUDGETS_BASE: 'nonexistentref', BUDGETS_UPDATE: undefined, GITHUB_STEP_SUMMARY: undefined });
    const required = new Set(['startup.bytes', 'startup.files', 'total.bytes', 'html/index.html.bytes', 'js/entry.bytes']);
    const r = checkBudgets(
      '__budgets_gate_test__',
      [
        { key: 'startup.bytes', value: 1_000_000, kind: 'bytes' },
        { key: 'startup.files', value: 4, kind: 'count' },
        { key: 'total.bytes', value: 6_500_000, kind: 'bytes' },
        { key: 'html/index.html.bytes', value: 8_078, kind: 'bytes' },
        { key: 'js/entry.bytes', value: 1_453, kind: 'bytes' },
        { key: 'js/src/ui/NewLazy.tsx.bytes', value: 8_500, kind: 'bytes' },
        { key: 'js/src/ui/NewLazy.tsx.gzip', value: 3_200, kind: 'bytes' },
      ],
      {
        title: 'test web',
        byteFloor: WEB_BYTE_FLOOR,
        missingAsHint: (key) => !required.has(key),
      },
    );
    expect(r.missing).toHaveLength(5);
    expect(r.missing.every((m) => [...required].some((k) => m.startsWith(`${k} `)))).toBe(true);
    expect(r.hints).toHaveLength(2);
    expect(r.hints[0]).toContain('js/src/ui/NewLazy.tsx.bytes');
    expect(r.hints[1]).toContain('js/src/ui/NewLazy.tsx.gzip');
  });
});

describe('allowance and wellUnder headroom floor', () => {
  test('keeps hub wire-size budgets at strict 2% headroom when no floor is passed', () => {
    expect(allowance({ key: 'live.triaged.bytes', value: 849, kind: 'bytes' })).toBe(866);
    expect(allowance({ key: 'sync.missed.bytes', value: 1206, kind: 'bytes' })).toBe(1231);
    expect(allowance({ key: 'page.first.zstd', value: 5420, kind: 'bytes' })).toBe(5529);
    expect(allowance({ key: 'live.triaged.fields', value: 41, kind: 'count' })).toBe(41);
  });

  test('enforces minimum byte headroom floors (512 B raw, 256 B compressed) for web budgets and 2% for larger entries', () => {
    // Small raw bytes: floor of 512 B wins over 2%.
    expect(allowance({ key: 'js/entry.bytes', value: 1453, kind: 'bytes' }, WEB_BYTE_FLOOR)).toBe(1453 + 512);
    // Small compressed bytes (.gzip / .zstd): floor of 256 B wins over 2%.
    expect(allowance({ key: 'js/entry.gzip', value: 835, kind: 'bytes' }, WEB_BYTE_FLOOR)).toBe(835 + 256);
    // Large entries: 2% wins over the floor.
    expect(allowance({ key: 'startup.bytes', value: 1_000_000, kind: 'bytes' }, WEB_BYTE_FLOOR)).toBe(1_020_000);
    expect(allowance({ key: 'startup.gzip', value: 300_000, kind: 'bytes' }, WEB_BYTE_FLOOR)).toBe(306_000);
    // Counts get zero headroom.
    expect(allowance({ key: 'startup.files', value: 4, kind: 'count' }, WEB_BYTE_FLOOR)).toBe(4);
  });

  test('wellUnder respects the same headroom floor (or strict 2% without one) so freshly updated budgets never hint', () => {
    // Without floor (hub): strict 2% headroom.
    const hubMsg = { key: 'live.triaged.bytes', value: 849, kind: 'bytes' as const };
    expect(wellUnder(hubMsg, { measured: 849, budget: allowance(hubMsg) })).toBe(false);
    expect(wellUnder(hubMsg, { measured: 849, budget: 849 + 2 * (866 - 849) })).toBe(false);
    expect(wellUnder(hubMsg, { measured: 849, budget: 849 + 2 * (866 - 849) + 1 })).toBe(true);

    // With WEB_BYTE_FLOOR: 512 B raw / 256 B compressed floor.
    const raw = { key: 'js/entry.bytes', value: 1453, kind: 'bytes' as const };
    expect(wellUnder(raw, { measured: 1453, budget: allowance(raw, WEB_BYTE_FLOOR) }, WEB_BYTE_FLOOR)).toBe(false);
    expect(wellUnder(raw, { measured: 1453, budget: 1453 + 2 * 512 }, WEB_BYTE_FLOOR)).toBe(false);
    expect(wellUnder(raw, { measured: 1453, budget: 1453 + 2 * 512 + 1 }, WEB_BYTE_FLOOR)).toBe(true);

    const gz = { key: 'js/entry.gzip', value: 835, kind: 'bytes' as const };
    expect(wellUnder(gz, { measured: 835, budget: allowance(gz, WEB_BYTE_FLOOR) }, WEB_BYTE_FLOOR)).toBe(false);
    expect(wellUnder(gz, { measured: 835, budget: 835 + 2 * 256 }, WEB_BYTE_FLOOR)).toBe(false);
    expect(wellUnder(gz, { measured: 835, budget: 835 + 2 * 256 + 1 }, WEB_BYTE_FLOOR)).toBe(true);

    const cnt = { key: 'startup.files', value: 4, kind: 'count' as const };
    expect(wellUnder(cnt, { measured: 4, budget: 4 }, WEB_BYTE_FLOOR)).toBe(false);
    expect(wellUnder(cnt, { measured: 4, budget: 5 }, WEB_BYTE_FLOOR)).toBe(true);
  });
});
