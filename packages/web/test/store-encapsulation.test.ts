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
import {
  absorbIdentitiesInto,
  absorbMailThreadsInto,
  markMailThreadReadInto,
  patchPlacePrefsLocal,
  recordReactionUsageInto,
  setMailListLocalInto,
} from '../src/store.ts';
import { emptyDb, NOT_DB, pruneLocalVisitedSpaces } from '../src/syncmodel.ts';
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

const LIVE_ACCESSORS = new Set(['get', 'peek', 'lookup', 'peekValues', 'peekEntries', 'find', 'at', 'values', 'entries']);

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function unwrap(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) out.push(...boundNames(el.name));
  }
  return out;
}

/** True when `node` evaluates to `db`, a nested `db.*` object/collection, a live element via `.get()`/`.find()`/etc., or a local alias of one. */
function isDbRef(node: ts.Expression, aliases: ReadonlySet<string>): boolean {
  const cur = unwrap(node);
  if (ts.isIdentifier(cur)) return cur.text === 'db' || aliases.has(cur.text);
  if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) return isDbRef(cur.expression, aliases);
  if (ts.isCallExpression(cur)) {
    const callee = unwrap(cur.expression);
    if (ts.isPropertyAccessExpression(callee) && LIVE_ACCESSORS.has(callee.name.text)) {
      return isDbRef(callee.expression, aliases);
    }
    return false;
  }
  if (ts.isBinaryExpression(cur)) {
    const k = cur.operatorToken.kind;
    if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken) {
      return isDbRef(cur.left, aliases) || isDbRef(cur.right, aliases);
    }
    if (k === ts.SyntaxKind.AmpersandAmpersandToken) return isDbRef(cur.right, aliases);
  }
  if (ts.isConditionalExpression(cur)) {
    return isDbRef(cur.whenTrue, aliases) || isDbRef(cur.whenFalse, aliases);
  }
  return false;
}

/** True when `node` is a property/element target whose container is a live `db` ref (e.g. `db.x = …`, `s.f = …`, `db.x.get(id)!.f = …`). */
function isDbPropertyTarget(node: ts.Expression, aliases: ReadonlySet<string>): boolean {
  const cur = unwrap(node);
  return (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) && isDbRef(cur.expression, aliases);
}

function isAssignOp(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function findDirectDbWritesInSource(labelPath: string, text: string): string[] {
  const sf = ts.createSourceFile(labelPath, text, ts.ScriptTarget.Latest, true, labelPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const violations: string[] = [];
  const report = (node: ts.Node, reason: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(`${labelPath}:${line + 1}: ${reason}: ${node.getText(sf)}`);
  };

  function visit(node: ts.Node, aliases: Set<string>) {
    if (
      ts.isBlock(node) ||
      ts.isCaseClause(node) ||
      ts.isDefaultClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node)
    ) {
      const child = new Set(aliases);
      ts.forEachChild(node, (n) => visit(n, child));
      return;
    }
    if (ts.isForOfStatement(node)) {
      visit(node.expression, aliases);
      const child = new Set(aliases);
      if (ts.isVariableDeclarationList(node.initializer)) {
        const fromDb = isDbRef(node.expression, aliases);
        for (const decl of node.initializer.declarations) {
          for (const id of boundNames(decl.name)) {
            if (fromDb) child.add(id);
            else child.delete(id);
          }
        }
      } else {
        visit(node.initializer, child);
      }
      visit(node.statement, child);
      return;
    }
    if (ts.isCatchClause(node)) {
      const child = new Set(aliases);
      if (node.variableDeclaration) {
        for (const id of boundNames(node.variableDeclaration.name)) child.delete(id);
      }
      visit(node.block, child);
      return;
    }
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const child = new Set(aliases);
      for (const p of node.parameters) {
        for (const id of boundNames(p.name)) child.delete(id);
        if (p.initializer) visit(p.initializer, child);
      }
      if (node.body) visit(node.body, child);
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer, aliases);
      const isAlias = !!node.initializer && isDbRef(node.initializer, aliases);
      for (const id of boundNames(node.name)) {
        if (isAlias) aliases.add(id);
        else aliases.delete(id);
      }
      return;
    }
    if (ts.isBinaryExpression(node) && isAssignOp(node.operatorToken.kind)) {
      if (isDbPropertyTarget(node.left, aliases)) {
        report(node, 'direct db assignment');
      } else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const lhs = unwrap(node.left);
        if (ts.isIdentifier(lhs) && lhs.text !== 'db' && isDbRef(node.right, aliases)) {
          aliases.add(lhs.text);
        }
      }
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      isDbPropertyTarget(node.operand, aliases)
    ) {
      report(node, 'direct db increment/decrement');
    } else if (ts.isDeleteExpression(node) && isDbPropertyTarget(node.expression, aliases)) {
      report(node, 'direct db delete');
    } else if (ts.isCallExpression(node)) {
      const expr = unwrap(node.expression);
      // Table replacement takes one iterable. A string field's replace(pattern, text) makes a copy.
      if (ts.isPropertyAccessExpression(expr) &&
        (MUTATING_METHODS.has(expr.name.text) || (expr.name.text === 'replace' && node.arguments.length === 1)) &&
        isDbRef(expr.expression, aliases)) {
        report(node, `direct db.${expr.name.text}() mutation`);
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'Object' &&
        expr.name.text === 'assign' &&
        node.arguments.length > 0 &&
        isDbRef(node.arguments[0]!, aliases)
      ) {
        report(node, 'direct Object.assign onto db');
      }
    }
    ts.forEachChild(node, (n) => visit(n, aliases));
  }
  visit(sf, new Set());
  return violations;
}

function findDirectDbWrites(filePath: string): string[] {
  return findDirectDbWritesInSource(relative(UI_DIR, filePath), readFileSync(filePath, 'utf8'));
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

  test('AST guard catches local variable aliases, destructuring, .get() writes, and loop mutations while allowing copies', () => {
    const bad = findDirectDbWritesInSource(
      'Synthetic.tsx',
      `
        const s = db.mail;
        s.lists.set('inbox', {} as any);
        const { lists } = db.mail;
        lists.delete('inbox');
        db.conversations.get('c1')!.name = 'oops';
        const c = db.conversations.get('c1');
        if (c) c.name = 'alias-oops';
        for (const sp of db.spaces.values()) sp.name = 'loop-oops';
        let late;
        late = db.mail;
        late.lists.clear();
        db.accounts.replace([]);
        db.identities.lookup('i')!.nickname = 'oops';
        for (const person of db.persons.peekValues()) person.name = 'oops';
      `,
    );
    expect(bad).toHaveLength(9);

    const safe = findDirectDbWritesInSource(
      'Safe.tsx',
      `
        const s = db.mail;
        db.identities.get('i')?.handle?.replace('@', '');
        const copy = [...db.rules];
        copy.sort();
        const filtered = db.rules.filter(() => true);
        filtered.push({} as any);
        const shadowed = (s: Map<string, number>) => s.set('ok', 1);
        let rebound = db.conversations.get('c1');
        rebound = undefined;
        void [s, shadowed, rebound];
      `,
    );
    expect(safe).toEqual([]);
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

    // Patching a mail list entry locally bumps only mailRev; missing key is a no-op.
    target.mail.lists.set('v:inbox:*', {
      key: 'v:inbox:*',
      ids: ['m_1'],
      next: null,
      complete: false,
      loaded: true,
      loading: false,
      error: null,
      pending: false,
      stale: false,
      dry: true,
    });
    const m4 = moves(() => {
      expect(setMailListLocalInto(target, 'v:inbox:*', { dry: false })).toBe(true);
      expect(setMailListLocalInto(target, 'v:missing', { dry: false })).toBe(false);
    }, { rev, metaRev, mailRev });
    expect(m4).toEqual({ rev: 0, metaRev: 0, mailRev: 1 });
    expect(target.mail.lists.get('v:inbox:*')?.dry).toBe(false);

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

  test('pruneConvRevs notifies mounted subscribers so they re-subscribe to live signals', () => {
    pruneConvRevs(new Map());
    const id = 'encap_prune_live';
    let convRuns = 0;
    let scopeRuns = 0;
    const stopConv = effect(() => {
      convRev(id).value;
      convRuns++;
    });
    const stopScope = effect(() => {
      reactionScopeRev(id).value;
      scopeRuns++;
    });
    expect(convRuns).toBe(1);
    expect(scopeRuns).toBe(1);

    // Pruning bumps and removes the old signals in one batch so active effects re-run and re-subscribe to fresh entries.
    pruneConvRevs(new Map());
    expect(convRuns).toBe(2);
    expect(scopeRuns).toBe(2);
    expect(convRevsSize()).toBe(1);
    expect(reactionScopeRevsSize()).toBe(1);

    // Subsequent updates reach the re-subscribed effects instead of being lost on a dead signal.
    changed('list', new Set([id]), { convs: new Set([id]) });
    flush();
    expect(convRuns).toBe(3);

    reactionScopeChanged(id);
    flush();
    expect(scopeRuns).toBe(3);

    stopConv();
    stopScope();
    pruneConvRevs(new Map());
    expect(convRevsSize()).toBe(0);
    expect(reactionScopeRevsSize()).toBe(0);
  });

  test('identity and inbox changes do not move placesRev', () => {
    const idSeen = moves(() => changed('identity', undefined, { identities: true }), {
      rev,
      metaRev,
      identitiesRev,
      placesRev,
    });
    expect(idSeen).toEqual({ rev: 1, metaRev: 1, identitiesRev: 1, placesRev: 0 });

    const inboxSeen = moves(() => changed('inbox'), {
      rev,
      metaRev,
      placesRev,
    });
    expect(inboxSeen).toEqual({ rev: 1, metaRev: 0, placesRev: 0 });
  });

  test('pruneLocalVisitedSpaces clears removed and replaced space entries so spaces can count as quiet again', () => {
    const visited = new Set(['sp_a', 'sp_b', 'sp_c']);
    // Removing sp_a drops only sp_a.
    expect(
      pruneLocalVisitedSpaces(visited, {
        t: 'usage',
        places: [],
        removed: [{ kind: 'space', id: 'sp_a' }],
      }),
    ).toBe(true);
    expect([...visited].sort()).toEqual(['sp_b', 'sp_c']);

    // Replacing sp_b with lastVisit: null drops sp_b.
    expect(
      pruneLocalVisitedSpaces(visited, {
        t: 'usage',
        places: [{ kind: 'space', id: 'sp_b', score: 0, visitScore: 0, seconds: 0, visits: 0, at: 10, lastVisit: null }],
        removed: [],
      }),
    ).toBe(true);
    expect([...visited]).toEqual(['sp_c']);

    // Full replace (e.g. usage reset from another device) drops entries not present with lastVisit.
    expect(
      pruneLocalVisitedSpaces(visited, {
        t: 'usage',
        places: [],
        removed: [],
        replace: true,
      }),
    ).toBe(true);
    expect(visited.size).toBe(0);

    // Unsent offline visits still in outbox/tracker (`pending`) survive both replace: true and removed updates.
    const offlineVisited = new Set(['sp_unsent', 'sp_stale']);
    const pending = new Set(['sp_unsent']);
    expect(
      pruneLocalVisitedSpaces(
        offlineVisited,
        { t: 'usage', places: [], removed: [], replace: true },
        pending,
      ),
    ).toBe(true);
    expect([...offlineVisited]).toEqual(['sp_unsent']);
    expect(
      pruneLocalVisitedSpaces(
        offlineVisited,
        { t: 'usage', places: [], removed: [{ kind: 'space', id: 'sp_unsent' }] },
        pending,
      ),
    ).toBe(false);
    expect([...offlineVisited]).toEqual(['sp_unsent']);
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
