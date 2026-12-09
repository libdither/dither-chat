/**
 * Store encapsulation and scoped revision signal invariants:
 *  - Zero direct `db.*` writes anywhere in `packages/web/src/ui/**` (AST check).
 *  - `absorbIdentitiesInto` overwrite vs insert-if-absent semantics, native index consistency, and narrow signaling.
 *  - Scoped revision signal isolation, eviction on removal, pruning, and `usage`/`arrange` off `rev`.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { effect } from '@preact/signals';
import ts from 'typescript';
import type * as P from '@dither-chat/protocol';
import { absorbIdentitiesInto, absorbMailThreadsInto, markMailThreadReadInto, patchPlacePrefsLocal, recordReactionUsageInto } from '../src/store.ts';
import { emptyDb, NOT_DB } from '../src/syncmodel.ts';
import {
  accountsRev,
  changed,
  convNamesRev,
  convRev,
  convRevsSize,
  evictConv,
  flush,
  globalRulesRev,
  identitiesRev,
  mailRev,
  metaRev,
  placesRev,
  pruneConvRevs,
  reactionScopeChanged,
  reactionScopeRev,
  reactionScopeRevsSize,
  reactionUsageRev,
  requestsRev,
  rev,
  rulesRev,
  spacesRev,
} from '../src/versions.ts';

const UI_DIR = join(import.meta.dir, '../src/ui');

const MUTATING_METHODS = new Set([
  'set',
  'delete',
  'clear',
  'add',
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
]);

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

/** True when `node` is `db` or a property/element chain rooted at identifier `db` (e.g. `db.identities`, `db.mail.threads`). */
function isDbRooted(node: ts.Expression): boolean {
  let cur: ts.Expression = node;
  while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression;
  if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    let base: ts.Expression = cur.expression;
    while (ts.isParenthesizedExpression(base) || ts.isNonNullExpression(base) || ts.isAsExpression(base)) base = base.expression;
    if (ts.isIdentifier(base)) return base.text === 'db';
    return isDbRooted(base);
  }
  return false;
}

function isAssignOp(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function findDirectDbWrites(filePath: string): string[] {
  const text = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const violations: string[] = [];
  const report = (node: ts.Node, reason: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(`${relative(UI_DIR, filePath)}:${line + 1}: ${reason}: ${node.getText(sf)}`);
  };

  function visit(node: ts.Node) {
    if (ts.isBinaryExpression(node) && isAssignOp(node.operatorToken.kind) && isDbRooted(node.left)) {
      report(node, 'direct db assignment');
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      isDbRooted(node.operand)
    ) {
      report(node, 'direct db increment/decrement');
    } else if (ts.isDeleteExpression(node) && isDbRooted(node.expression)) {
      report(node, 'direct db delete');
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr) && MUTATING_METHODS.has(expr.name.text) && isDbRooted(expr.expression)) {
        report(node, `direct db.${expr.name.text}() mutation`);
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'Object' &&
        expr.name.text === 'assign' &&
        node.arguments.length > 0 &&
        isDbRooted(node.arguments[0]!)
      ) {
        report(node, 'direct Object.assign onto db');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}

/** Count how many times each watched signal moves while `fn` runs and flushes. */
function moves(fn: () => void, signals: Record<string, { value: number }>): Record<string, number> {
  const seen: Record<string, number> = {};
  const stops = Object.entries(signals).map(([k, s]) => {
    seen[k] = -1;
    return effect(() => void (s.value, seen[k]++));
  });
  fn();
  flush();
  stops.forEach((stop) => stop());
  return seen;
}

const makeIdentity = (id: string, extra: Partial<P.IdentityView> = {}): P.IdentityView => ({
  id,
  network: 'discord',
  nativeId: `nat_${id}`,
  handle: `user_${id}`,
  displayName: `User ${id}`,
  avatar: null,
  isBot: false,
  personId: null,
  ...extra,
});

const makeMailThread = (id: string, unread = 1): P.MailThreadView =>
  ({
    id,
    accountId: 'acc_mail_1',
    subject: `Subject ${id}`,
    from: [{ name: 'Alex', email: 'alex@example.test', self: false, personId: null }],
    lastAt: 1_700_000_000_000,
    count: 1,
    unread,
    flagged: false,
    attachments: false,
    preview: 'Hello',
    class: 'person',
    personIds: [],
    participants: 2,
    lists: ['inbox'],
  }) as unknown as P.MailThreadView;

describe('UI store encapsulation guard', () => {
  test('packages/web/src/ui/** performs zero direct db.* writes', () => {
    const files = walkSourceFiles(UI_DIR);
    expect(files.length).toBeGreaterThan(50);
    const violations = files.flatMap(findDirectDbWrites);
    expect(violations).toEqual([]);
  });
});

describe('store mutators (absorbIdentities, mail, reactionUsage)', () => {
  test('absorbIdentitiesInto overwrite: true vs false, native index, and narrow signaling', () => {
    const target = emptyDb();
    const first = makeIdentity('id_1', { displayName: 'Ada' });

    // Unasked stranger with default options -> stored, native-indexed, bumps rev (unasked) only.
    const s1 = moves(() => {
      expect(absorbIdentitiesInto(target, [first])).toBe(true);
    }, { rev, metaRev, identitiesRev, accountsRev });
    expect(s1).toEqual({ rev: 1, metaRev: 0, identitiesRev: 0, accountsRev: 0 });
    expect(target.identities.peek('id_1')).toBe(first);
    expect(target.identityByNative.get('discord:nat_id_1')).toBe('id_1');

    // Identical identity -> no-op, returns false, fires zero signals.
    const s2 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_1', { displayName: 'Ada' })])).toBe(false);
    }, { rev, metaRev, identitiesRev });
    expect(s2).toEqual({ rev: 0, metaRev: 0, identitiesRev: 0 });
    expect(target.identities.peek('id_1')).toBe(first);

    // overwrite: false skips existing identity even when fields differ.
    const s3 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_1', { displayName: 'Renamed' })], { overwrite: false })).toBe(false);
    }, { rev, metaRev, identitiesRev });
    expect(s3).toEqual({ rev: 0, metaRev: 0, identitiesRev: 0 });
    expect(target.identities.peek('id_1')?.displayName).toBe('Ada');

    // overwrite: true (default) replaces existing changed identity and bumps identitiesRev.
    const s4 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_1', { displayName: 'Ada Lovelace', nativeId: 'nat_new' })])).toBe(true);
    }, { rev, metaRev, identitiesRev, accountsRev });
    expect(s4).toEqual({ rev: 1, metaRev: 1, identitiesRev: 1, accountsRev: 0 });
    expect(target.identities.peek('id_1')?.displayName).toBe('Ada Lovelace');
    expect(target.identityByNative.get('discord:nat_new')).toBe('id_1');

    // overwrite: false still inserts absent identities; quietUnasked: true suppresses rev on unasked strangers.
    const s5 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_2', { displayName: 'Grace' })], { overwrite: false, quietUnasked: true })).toBe(true);
    }, { rev, metaRev, identitiesRev });
    expect(s5).toEqual({ rev: 0, metaRev: 0, identitiesRev: 0 });
    expect(target.identities.peek('id_2')?.displayName).toBe('Grace');
    expect(target.identityByNative.get('discord:nat_id_2')).toBe('id_2');

    // A previously missed lookup (tracked via db.identities.get) IS shown and signals identitiesRev even with quietUnasked: true.
    expect(target.identities.get('id_missed')).toBeUndefined();
    const s6 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_missed', { displayName: 'Katherine' })], { overwrite: false, quietUnasked: true })).toBe(true);
    }, { rev, metaRev, identitiesRev });
    expect(s6).toEqual({ rev: 1, metaRev: 1, identitiesRev: 1 });

    // quiet: true stores without signaling even for shown updates.
    const s7 = moves(() => {
      expect(absorbIdentitiesInto(target, [makeIdentity('id_1', { displayName: 'Silent Rename' })], { quiet: true })).toBe(true);
    }, { rev, metaRev, identitiesRev });
    expect(s7).toEqual({ rev: 0, metaRev: 0, identitiesRev: 0 });
    expect(target.identities.peek('id_1')?.displayName).toBe('Silent Rename');
  });

  test('absorbMailThreadsInto, markMailThreadReadInto, and recordReactionUsageInto notify only their narrow signals', () => {
    const target = emptyDb();
    const t1 = makeMailThread('m_1', 2);

    const m1 = moves(() => {
      expect(absorbMailThreadsInto(target, [t1])).toBe(true);
    }, { rev, metaRev, mailRev });
    expect(m1).toEqual({ rev: 0, metaRev: 0, mailRev: 1 });

    // Identical thread -> no-op.
    const m2 = moves(() => {
      expect(absorbMailThreadsInto(target, [makeMailThread('m_1', 2)])).toBe(false);
    }, { rev, metaRev, mailRev });
    expect(m2).toEqual({ rev: 0, metaRev: 0, mailRev: 0 });

    // Mark read locally bumps only mailRev; second call is a no-op.
    const m3 = moves(() => {
      expect(markMailThreadReadInto(target, 'm_1')).toBe(true);
      expect(markMailThreadReadInto(target, 'm_1')).toBe(false);
    }, { rev, metaRev, mailRev });
    expect(m3).toEqual({ rev: 0, metaRev: 0, mailRev: 1 });
    expect(target.mail.threads.get('m_1')?.unread).toBe(0);

    // Recording reaction usage bumps only reactionUsageRev — never rev or metaRev.
    const r1 = moves(() => {
      recordReactionUsageInto(target, 'discord', '👍');
      recordReactionUsageInto(target, 'discord', '👍');
    }, { rev, metaRev, reactionUsageRev });
    expect(r1).toEqual({ rev: 0, metaRev: 0, reactionUsageRev: 1 });
    expect(target.reactionUsage).toEqual([{ key: '👍', network: 'discord', count: 2 }]);
  });
});

describe('scoped revision signals & eviction', () => {
  test('usage and non-db events stay completely off db rev signals', () => {
    for (const t of ['usage', 'arrange', 'calls', 'voice', 'scheduled', 'retention', 'interaction', 'appModal', 'stopping', 'webBuild'] as const) {
      expect(NOT_DB.has(t)).toBe(true);
    }
  });

  test('updating conversation A does not trigger conversation B or unrelated domain signals', () => {
    const convA = convRev('encap_conv_a');
    const convB = convRev('encap_conv_b');
    const seen = moves(
      () => changed('list', new Set(['encap_conv_a']), { convs: new Set(['encap_conv_a']) }),
      { convA, convB, identitiesRev, accountsRev, spacesRev, rulesRev, globalRulesRev, requestsRev, convNamesRev, reactionUsageRev },
    );
    expect(seen).toEqual({
      convA: 1,
      convB: 0,
      identitiesRev: 0,
      accountsRev: 0,
      spacesRev: 0,
      rulesRev: 0,
      globalRulesRev: 0,
      requestsRev: 0,
      convNamesRev: 0,
      reactionUsageRev: 0,
    });
    pruneConvRevs(new Map());
  });

  test('reactionScopeChanged isolates per conversation and never bumps rev or metaRev', () => {
    const scopeA = reactionScopeRev('encap_rs_a');
    const scopeB = reactionScopeRev('encap_rs_b');
    const seen = moves(() => reactionScopeChanged('encap_rs_a'), { rev, metaRev, scopeA, scopeB });
    expect(seen).toEqual({ rev: 0, metaRev: 0, scopeA: 1, scopeB: 0 });
    pruneConvRevs(new Map());
  });

  test('evictConv notifies mounted subscribers then removes the map entry, and pruneConvRevs drops stale IDs', () => {
    pruneConvRevs(new Map());
    const convA = convRev('encap_evict_a');
    const convB = convRev('encap_evict_b');
    reactionScopeRev('encap_evict_a');
    expect(convRevsSize()).toBe(2);
    expect(reactionScopeRevsSize()).toBe(1);

    const seen = moves(() => evictConv('encap_evict_a'), { convA, convB });
    expect(seen).toEqual({ convA: 1, convB: 0 });
    expect(convRevsSize()).toBe(1);
    expect(reactionScopeRevsSize()).toBe(0);

    // Remaining live entries are pruned when absent from a bootstrap's conversation map.
    pruneConvRevs(new Map([['other', true]]));
    expect(convRevsSize()).toBe(0);
    expect(reactionScopeRevsSize()).toBe(0);
  });

  test('patchPlacePrefsLocal scopes folder opens and single-conversation pref toggles off spacesRev', () => {
    const convA = convRev('encap_pref_a');
    const convB = convRev('encap_pref_b');

    // Toggling folder open bumps placesRev without waking spacesRev or any convRev.
    const openSeen = moves(() => patchPlacePrefsLocal([{ kind: 'folder', id: 'f_test', open: true }]), {
      placesRev,
      spacesRev,
      convA,
      convB,
    });
    expect(openSeen).toEqual({ placesRev: 1, spacesRev: 0, convA: 0, convB: 0 });

    // Toggling a single conversation pref bumps only that convRev and placesRev, never spacesRev or other convRevs.
    const convPrefSeen = moves(() => patchPlacePrefsLocal([{ kind: 'conversation', id: 'encap_pref_a', hidden: true }]), {
      placesRev,
      spacesRev,
      convA,
      convB,
    });
    expect(convPrefSeen).toEqual({ placesRev: 1, spacesRev: 0, convA: 1, convB: 0 });

    // Toggling a space pref bumps spacesRev without waking unrelated convRevs.
    const spacePrefSeen = moves(() => patchPlacePrefsLocal([{ kind: 'space', id: 's_test', pinned: true }]), {
      placesRev,
      spacesRev,
      convA,
      convB,
    });
    expect(spacePrefSeen).toEqual({ placesRev: 1, spacesRev: 1, convA: 0, convB: 0 });

    pruneConvRevs(new Map());
  });
});
