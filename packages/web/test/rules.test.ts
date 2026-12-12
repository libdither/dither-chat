/** src/syncmodel.ts withRule / restoreRule and src/store.ts setRulesLocalInto scoped signaling. */
import { expect, test } from 'bun:test';
import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { setRulesLocalInto } from '../src/store.ts';
import { emptyDb, restoreRule, withRule } from '../src/syncmodel.ts';
import { accountsRev, convRev, flush, globalRulesRev, identitiesRev, rulesRev, spacesRev } from '../src/versions.ts';

const rule = (scope: P.NotifyScope, target: string | null, level: P.NotifyLevel, id = 'rul_1'): P.RuleView => ({
  id,
  scope,
  target,
  level,
  createdAt: 1000,
});

test('withRule adds, replaces, and clears a target rule without disturbing other rules', () => {
  const base = [rule('conversation', 'cnv_a', 'all', 'rul_a'), rule('space', 'spc_1', 'digest', 'rul_s')];

  // Add a new rule on cnv_b.
  const added = withRule(base, 'conversation', 'cnv_b', 'none', 'opt-1', 2000);
  expect(added.prev).toEqual([]);
  expect(added.next).toEqual([...base, { id: 'opt-1', scope: 'conversation', target: 'cnv_b', level: 'none', createdAt: 2000 }]);

  // Replace existing rule on cnv_a.
  const replaced = withRule(added.next, 'conversation', 'cnv_a', 'none', 'opt-2', 3000);
  expect(replaced.prev).toEqual([base[0]]);
  expect(replaced.next.map((r) => `${r.scope}:${r.target}:${r.level}`)).toEqual([
    'space:spc_1:digest',
    'conversation:cnv_b:none',
    'conversation:cnv_a:none',
  ]);

  // Clear rule (null = Automatic).
  const cleared = withRule(replaced.next, 'conversation', 'cnv_a', null);
  expect(cleared.prev.map((r) => r.id)).toEqual(['opt-2']);
  expect(cleared.next.map((r) => `${r.scope}:${r.target}:${r.level}`)).toEqual(['space:spc_1:digest', 'conversation:cnv_b:none']);
});

test('restoreRule rolls back only its own target even after concurrent updates on other targets', () => {
  const base = [rule('conversation', 'cnv_a', 'all', 'rul_a')];
  const r1 = withRule(base, 'conversation', 'cnv_a', 'none', 'opt-a', 2000);
  // Concurrent mute on another conversation succeeds while cnv_a fails.
  const r2 = withRule(r1.next, 'conversation', 'cnv_b', 'none', 'opt-b', 2001);
  const rolled = restoreRule(r2.next, 'conversation', 'cnv_a', r1.prev);
  expect(rolled.map((r) => `${r.scope}:${r.target}:${r.level}`)).toEqual(['conversation:cnv_b:none', 'conversation:cnv_a:all']);

  // Rolling back an added rule (prev was empty) removes only that rule.
  const rolledB = restoreRule(rolled, 'conversation', 'cnv_b', r2.prev);
  expect(rolledB).toEqual(base);
});

test('setRulesLocalInto emits narrow diffRules-scoped signals instead of coarse allConvs', () => {
  flush();
  const targetDb = emptyDb();
  targetDb.threads.set('cnv_a', ['thr_a1']);
  targetDb.rules = [rule('conversation', 'cnv_a', 'all', 'rul_a')];

  const seen = { rules: 0, globalRules: 0, convA: 0, threadA1: 0, convOther: 0, identities: 0, accounts: 0, spaces: 0 };
  const stops = [
    effect(() => {
      rulesRev.value;
      seen.rules++;
    }),
    effect(() => {
      globalRulesRev.value;
      seen.globalRules++;
    }),
    effect(() => {
      convRev('cnv_a').value;
      seen.convA++;
    }),
    effect(() => {
      convRev('thr_a1').value;
      seen.threadA1++;
    }),
    effect(() => {
      convRev('cnv_other').value;
      seen.convOther++;
    }),
    effect(() => {
      identitiesRev.value;
      seen.identities++;
    }),
    effect(() => {
      accountsRev.value;
      seen.accounts++;
    }),
    effect(() => {
      spacesRev.value;
      seen.spaces++;
    }),
  ];
  // Reset initial subscription counts.
  for (const k of Object.keys(seen) as (keyof typeof seen)[]) seen[k] = 0;

  try {
    const { next } = withRule(targetDb.rules, 'conversation', 'cnv_a', 'none', 'opt-1', 2000);
    expect(setRulesLocalInto(targetDb, next)).toBe(true);
    flush();
    expect(seen).toEqual({ rules: 1, globalRules: 0, convA: 1, threadA1: 1, convOther: 0, identities: 0, accounts: 0, spaces: 0 });

    // Broad rule update wakes globalRulesRev as well.
    const broad = withRule(targetDb.rules, 'global', null, 'digest', 'opt-2', 3000);
    expect(setRulesLocalInto(targetDb, broad.next)).toBe(true);
    flush();
    expect(seen.rules).toBe(2);
    expect(seen.globalRules).toBe(1);
    expect(seen.convOther).toBe(0);
    expect(seen.identities).toBe(0);
  } finally {
    for (const s of stops) s();
  }
});
