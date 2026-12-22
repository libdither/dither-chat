/**
 * Escape and back stay whole (docs/desktop.md "Escape and back"), cheap enough for every CI run: bun run check:escape.
 *
 * 1. Every handler in the web app that acts on Escape says it took it, with preventDefault(), on the Escape-handling
 *    branch itself (not merely somewhere else in the function): escape.ts then lets that Escape go no further. One
 *    that does not would close its popover and also leave the page. A handler that means to let Escape through says
 *    why in a comment starting `escape:` in the lines just before it.
 *    It listens from a useLayoutEffect, not a useEffect, so an Escape pressed the moment its popover is drawn is taken.
 * 2. scripts/verify-back.ts covers every route view (routes.ts) and every component that opens a layer (pushLayer or
 *    useLayer, phone.ts), or says in its UNCOVERED why not, so a new page or overlay comes with its way back checked.
 *
 *   bun scripts/check-escape.ts
 */
import { join, relative } from 'node:path';
import ts from 'typescript';
import { SourceIndex, standalone, type CheckResult } from './check-source.ts';

const ROOT = join(import.meta.dir, '..');
const SRC = join(ROOT, 'packages/web/src');

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

const isEscapeLiteral = (n: ts.Node): n is ts.StringLiteralLike =>
  (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === 'Escape';

/** Whether `root` calls preventDefault() (or a local helper that does), without descending into nested functions. */
function preventsDirect(root: ts.Node, helpers: ReadonlySet<string>): boolean {
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (n !== root && isFn(n)) return;
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      if (ts.isPropertyAccessExpression(c) && c.name.text === 'preventDefault') found = true;
      if (ts.isIdentifier(c) && helpers.has(c.text)) found = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

/** Whether `stmt` unconditionally exits its enclosing function (`return` or `throw`). */
function alwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some(alwaysExits);
  if (ts.isIfStatement(stmt)) return !!stmt.elseStatement && alwaysExits(stmt.thenStatement) && alwaysExits(stmt.elseStatement);
  return false;
}

function alwaysBreaksOrExits(stmts: readonly ts.Statement[]): boolean {
  return stmts.some((s) => ts.isBreakStatement(s) || alwaysExits(s));
}

/** Whether `expr` unconditionally calls preventDefault() (not guarded behind a conditional branch or nested function). */
function exprUnconditionallyPrevents(expr: ts.Expression, helpers: ReadonlySet<string>): boolean {
  if (isFn(expr)) return false;
  if (ts.isParenthesizedExpression(expr)) return exprUnconditionallyPrevents(expr.expression, helpers);
  if (ts.isVoidExpression(expr) || ts.isAwaitExpression(expr)) return exprUnconditionallyPrevents(expr.expression, helpers);
  if (ts.isCallExpression(expr)) {
    const c = expr.expression;
    if (ts.isPropertyAccessExpression(c) && c.name.text === 'preventDefault') return true;
    if (ts.isIdentifier(c) && helpers.has(c.text)) return true;
    return expr.arguments.some((a) => exprUnconditionallyPrevents(a, helpers));
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.CommaToken) {
      return exprUnconditionallyPrevents(expr.left, helpers) || exprUnconditionallyPrevents(expr.right, helpers);
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return exprUnconditionallyPrevents(expr.left, helpers);
    }
    return exprUnconditionallyPrevents(expr.left, helpers) || exprUnconditionallyPrevents(expr.right, helpers);
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      exprUnconditionallyPrevents(expr.condition, helpers) ||
      (exprUnconditionallyPrevents(expr.whenTrue, helpers) && exprUnconditionallyPrevents(expr.whenFalse, helpers))
    );
  }
  return false;
}

/** Whether `stmt` unconditionally invokes preventDefault() when executed. */
function stmtUnconditionallyPrevents(stmt: ts.Statement, helpers: ReadonlySet<string>): boolean {
  if (ts.isExpressionStatement(stmt)) return exprUnconditionallyPrevents(stmt.expression, helpers);
  if (ts.isReturnStatement(stmt)) return !!stmt.expression && exprUnconditionallyPrevents(stmt.expression, helpers);
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations.some((d) => !!d.initializer && exprUnconditionallyPrevents(d.initializer, helpers));
  }
  if (ts.isBlock(stmt)) {
    for (const s of stmt.statements) {
      if (stmtUnconditionallyPrevents(s, helpers)) return true;
      if (alwaysExits(s)) return false;
    }
    return false;
  }
  if (ts.isIfStatement(stmt)) {
    return (
      exprUnconditionallyPrevents(stmt.expression, helpers) ||
      (!!stmt.elseStatement && stmtUnconditionallyPrevents(stmt.thenStatement, helpers) && stmtUnconditionallyPrevents(stmt.elseStatement, helpers))
    );
  }
  return false;
}

/** Enclosing statement list (`Block`, `CaseClause`, or `DefaultClause`) containing `stmt`, if still inside `fn`. */
function enclosingList(stmt: ts.Statement, fn: ts.FunctionLikeDeclaration): { list: readonly ts.Statement[]; owner: ts.Node } | null {
  const p = stmt.parent;
  if (!p || p === fn) return null;
  if (ts.isBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) return { list: p.statements, owner: p };
  return null;
}

/** Walk up past any `else if` chain to the outermost `IfStatement`. */
function topIf(stmt: ts.Statement): ts.Statement {
  let cur: ts.Statement = stmt;
  while (cur.parent && ts.isIfStatement(cur.parent) && cur.parent.elseStatement === cur) cur = cur.parent;
  return cur;
}

/**
 * Check statements following `stmt` inside `fn` for an unconditional preventDefault().
 * Used both after a negated Escape guard (`if (e.key !== 'Escape') return;`) and on fallthrough out of an Escape branch:
 * in both cases, only an unconditional top-level preventDefault() counts (not one hidden inside a conditional `if`).
 */
function followingPrevents(stmt: ts.Statement, fn: ts.FunctionLikeDeclaration, helpers: ReadonlySet<string>): boolean {
  let cur = topIf(stmt);
  for (;;) {
    const enc = enclosingList(cur, fn);
    if (!enc) return false;
    const idx = enc.list.indexOf(cur);
    if (idx >= 0) {
      for (let i = idx + 1; i < enc.list.length; i++) {
        const s = enc.list[i];
        if (stmtUnconditionallyPrevents(s, helpers)) return true;
        if (alwaysExits(s)) return false;
      }
    }
    const owner = enc.owner;
    if (owner === fn.body || !owner.parent || owner.parent === fn) return false;
    if (ts.isStatement(owner.parent)) {
      cur = topIf(owner.parent);
      continue;
    }
    return false;
  }
}

/** Check unconditional statements preceding `stmt` within `fn`. */
function precedingPrevents(stmt: ts.Statement, fn: ts.FunctionLikeDeclaration, helpers: ReadonlySet<string>): boolean {
  let cur = topIf(stmt);
  for (;;) {
    const enc = enclosingList(cur, fn);
    if (!enc) return false;
    const idx = enc.list.indexOf(cur);
    for (let i = 0; i < idx; i++) {
      if (stmtUnconditionallyPrevents(enc.list[i], helpers)) return true;
    }
    const owner = enc.owner;
    if (owner === fn.body || !owner.parent || owner.parent === fn) return false;
    if (ts.isStatement(owner.parent)) {
      cur = topIf(owner.parent);
      continue;
    }
    return false;
  }
}

/** Nearest enclosing statement for `n` within `fn`. */
function enclosingStatement(n: ts.Node, fn: ts.FunctionLikeDeclaration): ts.Statement | null {
  let cur: ts.Node | undefined = n;
  while (cur && cur !== fn) {
    if (ts.isStatement(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

function bindingDeclares(b: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(b)) return b.text === name;
  return b.elements.some((el) => !ts.isOmittedExpression(el) && bindingDeclares(el.name, name));
}

function blockShadows(node: ts.Node, name: string): boolean {
  const declsName = (list: ts.VariableDeclarationList) => list.declarations.some((d) => bindingDeclares(d.name, name));
  if (ts.isBlock(node)) {
    return node.statements.some(
      (s) =>
        (ts.isVariableStatement(s) && declsName(s.declarationList)) ||
        (ts.isFunctionDeclaration(s) && s.name?.text === name) ||
        (ts.isClassDeclaration(s) && s.name?.text === name),
    );
  }
  if (ts.isForStatement(node) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
    return declsName(node.initializer);
  }
  if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && ts.isVariableDeclarationList(node.initializer)) {
    return declsName(node.initializer);
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    return bindingDeclares(node.variableDeclaration.name, name);
  }
  return false;
}

function isValueRef(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if (ts.isMethodDeclaration(p) && p.name === id) return false;
  if (ts.isVariableDeclaration(p) && p.name === id) return false;
  if (ts.isBindingElement(p) && p.propertyName === id) return false;
  if (ts.isLabeledStatement(p) && p.label === id) return false;
  if (ts.isBreakOrContinueStatement(p) && p.label === id) return false;
  if (ts.isTypeReferenceNode(p)) return false;
  return true;
}

/** Find non-shadowed value references to a single-assignment `const` binding in the same lexical scope within `fn`. */
function findConstRefs(decl: ts.VariableDeclaration, fn: ts.FunctionLikeDeclaration): ts.Identifier[] {
  if (!ts.isIdentifier(decl.name)) return [];
  const list = decl.parent;
  if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) === 0) return [];
  const varStmt = list.parent;
  if (!ts.isVariableStatement(varStmt)) return [];
  const enc = enclosingList(varStmt, fn);
  if (!enc) return [];
  const stmtIdx = enc.list.indexOf(varStmt);
  if (stmtIdx < 0) return [];

  const name = decl.name.text;
  const refs: ts.Identifier[] = [];
  const walk = (n: ts.Node) => {
    if (isFn(n)) return;
    if (n !== enc.owner && blockShadows(n, name)) return;
    if (ts.isIdentifier(n) && n.text === name && isValueRef(n)) refs.push(n);
    ts.forEachChild(n, walk);
  };
  const declIdx = list.declarations.indexOf(decl);
  for (let i = declIdx + 1; i < list.declarations.length; i++) {
    const init = list.declarations[i].initializer;
    if (init) walk(init);
  }
  for (let i = stmtIdx + 1; i < enc.list.length; i++) walk(enc.list[i]);
  return refs;
}

interface EscapeCond {
  negated: boolean;
  /** Truthiness of the current expression implies `e.key === 'Escape'`. */
  trueImpliesEscape: boolean;
  /** Falsiness of the current expression implies `e.key === 'Escape'`. */
  falseImpliesEscape: boolean;
}

function branchPreventsFrom(
  start: ts.Node,
  init: EscapeCond,
  fn: ts.FunctionLikeDeclaration,
  helpers: ReadonlySet<string>,
  depth = 0,
): boolean {
  let cur: ts.Node = start;
  let { negated, trueImpliesEscape, falseImpliesEscape } = init;

  // Walk up through parentheses, `!`, `&&`, `||`, or simple `const` aliases to the branch point (`&&`/`||`, `if`, or ternary).
  while (cur.parent && cur.parent !== fn) {
    const p = cur.parent;
    if (ts.isParenthesizedExpression(p)) {
      cur = p;
      continue;
    }
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) {
      negated = !negated;
      [trueImpliesEscape, falseImpliesEscape] = [falseImpliesEscape, trueImpliesEscape];
      cur = p;
      continue;
    }
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        // `e.key === 'Escape' && (e.preventDefault(), close())`
        if (
          !negated &&
          p.left === cur &&
          (trueImpliesEscape ? preventsDirect(p.right, helpers) : exprUnconditionallyPrevents(p.right, helpers))
        ) {
          return true;
        }
        // `A && B` being false does not guarantee Escape (e.g. `e.key !== 'Escape' && e.key !== 'Enter'`).
        falseImpliesEscape = false;
        cur = p;
        continue;
      }
      if (op === ts.SyntaxKind.BarBarToken) {
        // `e.key !== 'Escape' || (e.preventDefault(), close())`
        if (
          negated &&
          p.left === cur &&
          (falseImpliesEscape ? preventsDirect(p.right, helpers) : exprUnconditionallyPrevents(p.right, helpers))
        ) {
          return true;
        }
        // `A || B` being true does not guarantee Escape (e.g. `e.key === 'Escape' || e.key === 'Enter'`).
        trueImpliesEscape = false;
        cur = p;
        continue;
      }
    }
    if (ts.isVariableDeclaration(p) && p.initializer === cur && depth < 4) {
      const refs = findConstRefs(p, fn);
      if (refs.length) {
        const varStmt = enclosingStatement(p, fn);
        if (varStmt && precedingPrevents(varStmt, fn, helpers)) return true;
        return refs.some((ref) => branchPreventsFrom(ref, { negated, trueImpliesEscape, falseImpliesEscape }, fn, helpers, depth + 1));
      }
      break;
    }
    if (ts.isConditionalExpression(p) && p.condition === cur) {
      const branch = negated ? p.whenFalse : p.whenTrue;
      const exact = negated ? falseImpliesEscape : trueImpliesEscape;
      if (exact ? preventsDirect(branch, helpers) : exprUnconditionallyPrevents(branch, helpers)) return true;
      const stmt = enclosingStatement(p, fn);
      return !!stmt && (precedingPrevents(stmt, fn, helpers) || (!alwaysExits(stmt) && followingPrevents(stmt, fn, helpers)));
    }
    if (ts.isIfStatement(p) && p.expression === cur) {
      if (precedingPrevents(p, fn, helpers)) return true;
      if (!negated) {
        if (trueImpliesEscape ? preventsDirect(p.thenStatement, helpers) : stmtUnconditionallyPrevents(p.thenStatement, helpers)) {
          return true;
        }
        return !alwaysExits(p.thenStatement) && followingPrevents(p, fn, helpers);
      }
      // Negated guard (`if (e.key !== 'Escape') return;` or `if (e.key !== 'Escape' || ...) return;`):
      // only enter guard mode when the negated Escape comparison reaches the `if` directly or through `||` (not `&&`),
      // and require an unconditional top-level preventDefault() in the remainder of the block.
      if (falseImpliesEscape && alwaysExits(p.thenStatement) && followingPrevents(p, fn, helpers)) return true;
      if (p.elseStatement) {
        if (falseImpliesEscape ? preventsDirect(p.elseStatement, helpers) : stmtUnconditionallyPrevents(p.elseStatement, helpers)) {
          return true;
        }
        return !alwaysExits(p.elseStatement) && followingPrevents(p, fn, helpers);
      }
      return false;
    }
    break;
  }

  // Fallback for non-branch expressions: only unconditional preventDefault counts.
  const stmt = enclosingStatement(cur, fn);
  if (stmt && (precedingPrevents(stmt, fn, helpers) || followingPrevents(stmt, fn, helpers))) return true;
  if (fn.body && !ts.isBlock(fn.body)) return exprUnconditionallyPrevents(fn.body, helpers);
  return false;
}

/** Whether `preventDefault()` is invoked on the Escape-handling branch for the `'Escape'` / `"Escape"` check at `lit`. */
function escapeBranchPrevents(lit: ts.StringLiteralLike, fn: ts.FunctionLikeDeclaration, helpers: ReadonlySet<string>): boolean {
  let cur: ts.Node = lit;
  while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;

  // 1. `switch (e.key) { case 'Escape': ... }`
  if (cur.parent && ts.isCaseClause(cur.parent) && cur.parent.expression === cur) {
    const clause = cur.parent;
    const switchStmt = clause.parent.parent;
    const clauses = switchStmt.caseBlock.clauses;
    const startIdx = clauses.indexOf(clause);
    const stmts: ts.Statement[] = [];
    for (let i = startIdx; i < clauses.length; i++) {
      stmts.push(...clauses[i].statements);
      if (alwaysBreaksOrExits(clauses[i].statements)) break;
    }
    if (stmts.some((s) => preventsDirect(s, helpers))) return true;
    if (precedingPrevents(switchStmt, fn, helpers)) return true;
    if (!stmts.some(alwaysExits) && followingPrevents(switchStmt, fn, helpers)) return true;
    return false;
  }

  // 2. Binary comparison `e.key === 'Escape'` / `e.key !== 'Escape'` (either operand order).
  let negated = false;
  if (cur.parent && ts.isBinaryExpression(cur.parent)) {
    const op = cur.parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      negated = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      cur = cur.parent;
    }
  }

  return branchPreventsFrom(
    cur,
    { negated, trueImpliesEscape: !negated, falseImpliesEscape: negated },
    fn,
    helpers,
  );
}

/** Whether a helper function unconditionally calls preventDefault() whenever invoked. */
function fnUnconditionallyPrevents(fn: ts.FunctionLikeDeclaration): boolean {
  if (!fn.body) return false;
  return ts.isBlock(fn.body) ? stmtUnconditionallyPrevents(fn.body, new Set()) : exprUnconditionallyPrevents(fn.body, new Set());
}

/** Check a single TS/TSX source file for Escape handlers that fail to call preventDefault() or listen from useEffect. */
export function checkEscapeSource(displayPath: string, text: string, source?: ts.SourceFile): string[] {
  if (!text.includes('Escape')) return [];
  const problems: string[] = [];
  const sf = source ?? ts.createSourceFile(
    displayPath,
    text,
    ts.ScriptTarget.Latest,
    true,
    displayPath.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  // Local helpers that unconditionally call preventDefault: `const stop = () => { e.preventDefault(); … }`.
  const helpers = new Set<string>();
  const findHelpers = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      isFn(n.initializer) &&
      fnUnconditionallyPrevents(n.initializer)
    ) {
      helpers.add(n.name.text);
    } else if (ts.isFunctionDeclaration(n) && n.name && fnUnconditionallyPrevents(n)) {
      helpers.add(n.name.text);
    }
    ts.forEachChild(n, findHelpers);
  };
  findHelpers(sf);

  const lines = text.split('\n');
  const visit = (n: ts.Node) => {
    if (isEscapeLiteral(n)) {
      // A list of keys (`['Enter', 'Escape'].includes(e.key)`) only names it.
      if (!ts.isArrayLiteralExpression(n.parent)) {
        let fn: ts.Node | undefined = n.parent;
        while (fn && !isFn(fn)) fn = fn.parent;
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line;
        const before = lines.slice(Math.max(0, line - 3), line + 1).join('\n');
        if (!/escape:/.test(before) && (!fn || !escapeBranchPrevents(n, fn, helpers))) {
          problems.push(`  ${displayPath}:${line + 1}: acts on Escape without preventDefault()`);
        }
        // A listener added in a useEffect starts after the next paint: an Escape before then finds nothing that takes it
        // and leaves the page while the popover closes with it. useLayoutEffect listens from when it is drawn.
        for (let up: ts.Node | undefined = n.parent; up; up = up.parent) {
          if (ts.isCallExpression(up) && ts.isIdentifier(up.expression) && up.expression.text === 'useEffect') {
            if (!/escape:/.test(before)) {
              problems.push(`  ${displayPath}:${line + 1}: listens for Escape from a useEffect, not useLayoutEffect`);
            }
            break;
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return problems;
}

export function runEscape(index = new SourceIndex()): CheckResult {
  const problems: string[] = [];
  const layerFiles = new Set<string>();
  const files = index.files(SRC).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
  for (const file of files) {
    const text = index.text(file);
    const rel = relative(SRC, file);
    if (rel !== 'phone.ts' && /\b(useLayer|pushLayer)\(/.test(text)) layerFiles.add(rel);
    if (text.includes('Escape')) problems.push(...checkEscapeSource(relative(ROOT, file), text, index.source(file)));
  }

  // 2. verify-back.ts covers every view and every layer.
  const routes = index.text(join(SRC, 'routes.ts'));
  // The Route union's members, one a line: `  | { view: 'inbox'; … }`.
  const views = new Set([...routes.matchAll(/^\s+\| \{ view: '(\w+)'/gm)].map((m) => m[1]));
  const verify = index.text(join(ROOT, 'scripts/verify-back.ts'));
  const covered = new Set([...verify.matchAll(/view: '(\w+)'/g)].map((m) => m[1]));
  for (const v of views)
    if (!covered.has(v)) problems.push(`  view '${v}' (routes.ts) is in no case of scripts/verify-back.ts`);
  const uncovered = verify.slice(verify.indexOf('const UNCOVERED'));
  const named = new Set(
    [...verify.matchAll(/file: '([^']+)'/g), ...uncovered.matchAll(/^\s+'([^']+\.tsx?)':/gm)].map((m) => m[1]),
  );
  for (const f of layerFiles)
    if (!named.has(f))
      problems.push(`  ${f} opens a layer, and scripts/verify-back.ts neither opens it nor says why not (UNCOVERED)`);
  for (const f of named)
    if (!/^ui\/|^graph\//.test(f) || !files.some((x) => relative(SRC, x) === f))
      problems.push(`  scripts/verify-back.ts names ${f}, which is not in packages/web/src`);

  if (problems.length) {
    return {
      problems: problems.length,
      summary: [
        `check-escape: ${problems.length} problem${problems.length > 1 ? 's' : ''}:\n${problems.join('\n')}\n`,
        'Escape is the back button of a keyboard (docs/desktop.md "Escape and back"): a handler that takes it calls',
        'preventDefault() (or says why not, `// escape: <reason>`), and verify-back.ts covers each page and layer.',
      ].join('\n'),
    };
  }
  return { problems: 0, summary: `check-escape: every Escape handler takes it with preventDefault; verify-back covers ${views.size} views and ${layerFiles.size} layers` };
}

if (import.meta.main) standalone(runEscape());
