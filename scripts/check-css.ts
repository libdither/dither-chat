/**
 * Stylesheet scope and custom-property check (docs/testing.md "Stylesheets"), cheap enough for every CI run:
 * bun run check:css.
 *
 * 1. Component stylesheet scope:
 * Vite scopes local classes in *.module.css. A component's plain .css (outside styles.css and its imports) is global
 * once it loads: a rule in it applies to every element on the page, not only the component's. So a rule there that
 * names only classes the rest of the app uses too reaches into the rest of the app, but only after that component has
 * been shown once. On 2026-11-14 the X feed's `.composer { … }` (its post box) gave the chat's message box a second
 * frame, and only once the feed had been opened that session.
 *
 * Each such stylesheet is owned by the files that import it and the files only they import (directly or further down).
 * A class is the stylesheet's own when it is written in those files and in no other (as a word in a string or template
 * literal whose words could all be classes: `class="post-item opens"`, `` `post-composer ${level}` ``; a sheet in a
 * directory of its own under ui/ is owned by every file there too). Then:
 * - every selector in it needs at least one class of its own (`.thread-focal .post-composer` is fine; `.composer`,
 *   `.on`, `button` or `textarea:focus` alone are not);
 * - a class it styles at the top (the whole selector is that class, with pseudo-classes) is not also styled by
 *   styles.css or another component's stylesheet, so the two never fight over one name.
 * A selector that must reach outside says why: `/* css-scope: <reason> *\/` in the comment right before its rule.
 *
 * 2. CSS custom properties:
 * Every `var(--name)` without a concrete fallback (including inside another `var()`'s fallback) must reference a custom
 * property declared in CSS, `themes.ts`, `index.html`, or JS (`style={{ '--...': ... }}`, `setProperty('--...', ...)`,
 * or inline `--...:`).
 *
 *   bun scripts/check-css.ts
 */
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { SourceIndex, standalone, type CheckResult } from './check-source.ts';

const ROOT = join(import.meta.dir, '..');
const WEB = join(ROOT, 'packages/web');
const SRC = join(WEB, 'src');
const GLOBAL = join(SRC, 'styles.css');
const INDEX_HTML = join(WEB, 'index.html');

// ------------------------------------------------------------------ CSS custom properties

const CUSTOM_PROP = /^--[A-Za-z0-9_-]+$/;

/** Blank CSS comments and quoted strings while keeping newlines intact so line numbers match. */
function blankCssNoise(css: string): string {
  const keepLines = (s: string) => s.replace(/[^\n]/g, ' ');
  return css
    .replace(/\/\*[\s\S]*?\*\//g, keepLines)
    .replace(/"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/g, keepLines);
}

/** Custom properties declared in a stylesheet (`--foo: ...` or `@property --foo`). */
export function declaredVarsInCss(css: string): Set<string> {
  const out = new Set<string>();
  const clean = blankCssNoise(css);
  for (const m of clean.matchAll(/(?:^|[;{\s])(--[A-Za-z0-9_-]+)\s*:/g)) out.add(m[1]);
  for (const m of clean.matchAll(/@property\s+(--[A-Za-z0-9_-]+)\b/g)) out.add(m[1]);
  return out;
}

/** Custom properties declared in an HTML document (`--foo:` or `setProperty('--foo', ...)`). */
export function declaredVarsInHtml(html: string): Set<string> {
  const out = new Set<string>();
  const clean = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of clean.matchAll(/(?:^|[;{"'\s])(--[A-Za-z0-9_-]+)\s*:/g)) out.add(m[1]);
  for (const m of clean.matchAll(/\.setProperty\(\s*['"](--[A-Za-z0-9_-]+)['"]/g)) out.add(m[1]);
  return out;
}

/**
 * Custom properties declared in a TS/JS source file: object keys (`'--bg': c.bg`, JSX `style={{ '--net': ... }}`),
 * `setProperty('--app-h', ...)`, and inline style declarations (`--loud-mix: ...`) in string/template literals.
 */
export function declaredVarsInTs(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    collectTsVar(n, out);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function collectTsVar(n: ts.Node, out: Set<string>) {
  if (ts.isPropertyAssignment(n) && ts.isStringLiteral(n.name) && CUSTOM_PROP.test(n.name.text)) out.add(n.name.text);
  else if (
    ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    n.expression.name.text === 'setProperty' &&
    n.arguments.length >= 1 &&
    ts.isStringLiteral(n.arguments[0]) &&
    CUSTOM_PROP.test(n.arguments[0].text)
  ) {
    out.add(n.arguments[0].text);
  } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
    if (n.text.includes('--')) {
      for (const m of n.text.matchAll(/(?:^|[;\s])(--[A-Za-z0-9_-]+)\s*:/g)) out.add(m[1]);
    }
  }
}

export interface UndefinedCssVar {
  name: string;
  line: number;
  raw: string;
}

/**
 * Every `var(--name)` without a fallback (or with an empty fallback) whose `--name` is not in `declared`.
 * Scans nested `var(...)` calls inside fallbacks too, so `var(--bg-soft, var(--surface))` flags `--surface`.
 */
export function undefinedCssVars(css: string, declared: ReadonlySet<string>): UndefinedCssVar[] {
  const clean = blankCssNoise(css);
  const out: UndefinedCssVar[] = [];
  const re = /(?<![A-Za-z0-9_-])var\(/g;
  let m: RegExpExecArray | null;
  let line = 1;
  let linePos = 0;
  const lineAt = (at: number) => {
    for (let k = linePos; k < at; k++) if (clean[k] === '\n') line++;
    linePos = at;
    return line;
  };
  while ((m = re.exec(clean)) !== null) {
    let i = m.index + 4;
    let depth = 1;
    let comma = -1;
    while (i < clean.length && depth > 0) {
      const ch = clean[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 1 && comma === -1) comma = i;
      i++;
    }
    if (depth !== 0) continue;
    const name = (comma === -1 ? clean.slice(m.index + 4, i - 1) : clean.slice(m.index + 4, comma)).trim();
    const fallback = comma === -1 ? null : clean.slice(comma + 1, i - 1).trim();
    if (CUSTOM_PROP.test(name) && !declared.has(name) && (fallback === null || fallback === '')) {
      out.push({ name, line: lineAt(m.index), raw: clean.slice(m.index, i) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ stylesheets: rules, selectors, classes

interface Rule {
  selectors: string[];
  line: number;
  allowed: boolean; // a `css-scope:` comment right before it
}

/** Rules at the top and inside @media/@supports/@container/@layer; @keyframes and @font-face hold no selectors. */
function rules(css: string): Rule[] {
  const out: Rule[] = [];
  let i = 0;
  let lastComment = '';
  let lastCommentEnd = -1;
  let line = 1;
  let linePos = 0;
  const lineAt = (at: number) => {
    for (let k = linePos; k < at; k++) if (css[k] === '\n') line++;
    linePos = at;
    return line;
  };
  const parseBlock = (end: string | null) => {
    let start = i;
    while (i < css.length) {
      if (css.startsWith('/*', i)) {
        const close = css.indexOf('*/', i + 2);
        lastComment = css.slice(i + 2, close);
        i = close + 2;
        lastCommentEnd = i;
        start = i;
        continue;
      }
      const ch = css[i];
      if (ch === '}' && end) {
        i++;
        return;
      }
      if (ch === ';') {
        i++;
        start = i;
        continue;
      }
      if (ch === '{') {
        const head = css.slice(start, i).trim();
        const commentBefore = lastCommentEnd >= 0 && css.slice(lastCommentEnd, start).trim() === '' ? lastComment : '';
        const at = start + css.slice(start, i).search(/\S/);
        i++;
        if (/^@(media|supports|container|layer)\b/.test(head)) parseBlock('}');
        else if (head.startsWith('@')) skipBlock();
        else {
          out.push({ selectors: splitSelectors(head), line: lineAt(at), allowed: /css-scope:\s*\S/.test(commentBefore) });
          skipBlock();
        }
        start = i;
        continue;
      }
      i++;
    }
  };
  const skipBlock = () => {
    for (let depth = 1; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
  };
  parseBlock(null);
  return out;
}

/** Commas at the top level of a selector list, not inside :is(…) or [attr="a,b"]. */
function splitSelectors(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < s.length) cur += s[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Index immediately after the closing `)` matching the `(` at `openIdx`, or -1 if unbalanced. */
function matchingParenEnd(s: string, openIdx: number): number {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Find the first `:is(...)` or `:where(...)` outside `:not(...)`, attribute selectors `[...]`, and quoted strings. */
function findDisjunction(s: string): { start: number; innerStart: number; end: number } | null {
  let bracket = 0;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      bracket++;
      continue;
    }
    if (ch === ']') {
      if (bracket > 0) bracket--;
      continue;
    }
    if (bracket > 0 || ch !== ':' || s[i - 1] === ':') continue;
    if (s.startsWith(':not(', i)) {
      const end = matchingParenEnd(s, i + 4);
      if (end > 0) i = end - 1;
      continue;
    }
    const isMatch = s.startsWith(':is(', i) ? 4 : s.startsWith(':where(', i) ? 7 : 0;
    if (isMatch) {
      const end = matchingParenEnd(s, i + isMatch - 1);
      if (end > 0) return { start: i, innerStart: i + isMatch, end };
    }
  }
  return null;
}

const MAX_EXPANDED = 256;

function expandSelectorBranches(sel: string): { branches: string[]; overflow: boolean } {
  const out: string[] = [];
  const queue: string[] = [sel.trim()];
  let overflow = false;
  while (queue.length) {
    const cur = queue.shift()!;
    const found = findDisjunction(cur);
    if (!found) {
      out.push(cur);
      continue;
    }
    const before = cur.slice(0, found.start);
    const after = cur.slice(found.end);
    const parts = splitSelectors(cur.slice(found.innerStart, found.end - 1));
    if (!parts.length) {
      out.push(cur);
      continue;
    }
    for (const part of parts) {
      // Compound `:is()`/`:where()` forms whose inner branch starts with an identifier (e.g. `.own:is(button, a)`)
      // insert a space (`.own button`, `.own a`) so tokens do not fuse into `.ownbutton`. That approximates compound
      // matching as descendant matching, which is safe for class-scoping and top-class checks.
      const left = /[\w-]$/.test(before) && /^[\w-]/.test(part) ? `${before} ${part}` : `${before}${part}`;
      const next = (/[\w-]$/.test(left) && /^[\w-]/.test(after) ? `${left} ${after}` : `${left}${after}`).trim();
      if (queue.length + out.length >= MAX_EXPANDED) {
        overflow = true;
        break;
      }
      queue.push(next);
    }
    if (overflow) break;
  }
  return { branches: out, overflow };
}

/**
 * Expand `:is(...)` and `:where(...)` disjunctions (outside `:not(...)`, attribute selectors and quoted strings)
 * into individual selector branches so foreign/global selectors cannot hide beside an own class inside `:is()`/`:where()`.
 * Note: compound forms like `.own:is(button, a)` expand to `.own button` / `.own a`, approximating compound matching as
 * descendant matching (safe for class-scoping checks).
 */
export function expandSelectors(sel: string): string[] {
  return expandSelectorBranches(sel).branches;
}

/** Strip every `:not(...)` (even with nested parens like `:not(:is(.a, .b))`), outside quotes and `[...]`. */
function stripNot(sel: string): string {
  let out = '';
  let bracket = 0;
  let quote = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < sel.length) out += sel[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (bracket === 0 && ch === ':' && sel[i - 1] !== ':' && sel.startsWith(':not(', i)) {
      const end = matchingParenEnd(sel, i + 4);
      if (end > 0) {
        i = end - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** Classes a selector names, outside attribute selectors and strings; :not(.x) excludes rather than names, so it is left out. */
function classesOf(sel: string): string[] {
  const plain = stripNot(sel).replace(/\[[^\]]*\]/g, '').replace(/(["'])(?:[^\\]|\\[\s\S])*?\1/g, '');
  return [...plain.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]);
}

/** The class a selector is about when it is only that class (`.x`, `.x:hover`, `.x::before`), else null. */
function topClass(sel: string): string | null {
  const m = /^\.(-?[A-Za-z_][\w-]*)((?::{1,2}[\w-]+(?:\([^)]*\))?)*)$/.exec(sel.trim());
  return m ? m[1] : null;
}

interface SelectorScopeIssue {
  kind: 'unscoped' | 'top-clash' | 'expansion-overflow';
  selector: string;
  branch: string;
  classes: string[];
  top?: string;
  others?: string[];
}

/** Check a single CSS selector (including every branch expanded from `:is()`/`:where()`) for scoping and top-class clashes. */
export function checkSelectorScope(
  sel: string,
  isOwn: (c: string) => boolean,
  topClasses: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  sheet = '',
): SelectorScopeIssue[] {
  const issues: SelectorScopeIssue[] = [];
  const { branches, overflow } = expandSelectorBranches(sel);
  if (overflow) {
    return [{ kind: 'expansion-overflow', selector: sel, branch: sel, classes: [] }];
  }
  for (const branch of branches) {
    const cs = classesOf(branch);
    if (!cs.some(isOwn)) {
      issues.push({ kind: 'unscoped', selector: sel, branch, classes: cs });
      continue;
    }
    const c = topClass(branch);
    const others = c ? [...(topClasses.get(c) ?? [])].filter((s) => s !== sheet) : [];
    if (others.length) issues.push({ kind: 'top-clash', selector: sel, branch, classes: cs, top: c!, others });
  }
  return issues;
}

// ------------------------------------------------------------------ the check

/** The entry imports each global partial directly, in cascade order. */
export function globalStyleImports(css: string): string[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...clean.matchAll(/@import\s+['"](\.\/styles\/[^'"]+\.css)['"]\s*;/g)].map((m) => m[1]);
}

export function runCss(index = new SourceIndex()): CheckResult {
  const files = index.files(SRC);
  const fileSet = new Set(files);
  const code = files.filter((f) => /\.(tsx?|jsx?)$/.test(f) && !f.endsWith('.d.ts'));
  const allSheets = files.filter((f) => f.endsWith('.css'));
  const globals = new Set([GLOBAL, ...globalStyleImports(index.text(GLOBAL)).map((path) => join(SRC, path))]);
  const sheets = allSheets.filter((f) => !globals.has(f) && !f.endsWith('.module.css'));

  // A literal is read as a class list only when every word in it could be a class here (lower case, digits, - and _):
  // "No app opens ${mime}" is a sentence, not a use of `.opens`.
  const CLASSY = /^-?[a-z_][a-z0-9_-]*$/;
  const imports = new Map<string, string[]>(); // file -> local files it imports statically (a lazy import() is not one)
  const words = new Map<string, Set<string>>(); // file -> every class-like word in its string and template literals
  const declaredVars = new Set<string>();

  function resolveLocal(from: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const base = resolve(dirname(from), spec);
    for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) if (fileSet.has(c)) return c;
    return null;
  }

  for (const f of code) {
    const sf = index.source(f);
    const out: string[] = [];
    const w = new Set<string>();
    const addWords = (s: string) => {
      const ts = s.split(/\s+/).filter(Boolean);
      if (ts.every((t) => CLASSY.test(t))) for (const t of ts) w.add(t);
    };
    const visit = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        const r = resolveLocal(f, n.moduleSpecifier.text);
        if (r) out.push(r);
        return;
      }
      if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
        const r = resolveLocal(f, n.moduleSpecifier.text);
        if (r) out.push(r);
        return;
      }
      collectTsVar(n, declaredVars);
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) addWords(n.text);
      else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) addWords(n.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    imports.set(f, out);
    words.set(f, w);
  }

  if (existsSync(INDEX_HTML)) {
    for (const v of declaredVarsInHtml(index.text(INDEX_HTML))) declaredVars.add(v);
  }

  const importers = new Map<string, Set<string>>();
  for (const [f, deps] of imports) for (const d of deps) (importers.get(d) ?? importers.set(d, new Set()).get(d)!).add(f);

  /**
   * The files that import the sheet, and the files only they import, as far down as that goes. A sheet in a directory of
   * its own under ui/ (ui/feed/feed.css) is that directory's: every file in it is the component's.
   */
  function owners(sheet: string): Set<string> {
    const own = new Set([...(importers.get(sheet) ?? [])]);
    const dir = dirname(sheet);
    if (dir !== join(SRC, 'ui') && dir.startsWith(join(SRC, 'ui') + '/')) for (const f of code) if (f.startsWith(dir + '/')) own.add(f);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of own)
        for (const d of imports.get(f) ?? []) {
          if (own.has(d) || d.endsWith('.css')) continue;
          if ([...(importers.get(d) ?? [])].every((i) => own.has(i))) {
            own.add(d);
            grew = true;
          }
        }
    }
    return own;
  }

  const topClasses = new Map<string, Set<string>>(); // class -> sheets that style it as a whole selector
  const sheetTexts = new Map(allSheets.map((s) => [s, index.text(s)]));
  const parsed = new Map(allSheets.map((s) => [s, rules(sheetTexts.get(s)!)]));
  for (const css of sheetTexts.values()) for (const v of declaredVarsInCss(css)) declaredVars.add(v);
  const scopeProblems: string[] = [];
  const rel = (f: string) => relative(ROOT, f);
  for (const [s, rs] of parsed) {
    if (s.endsWith('.module.css')) {
      for (const r of rs) {
        if (!r.allowed && r.selectors.some((sel) => /:global\b/.test(sel))) {
          scopeProblems.push(`${rel(s)}:${r.line}: :global escapes CSS Modules scoping without a css-scope comment`);
        }
      }
      continue;
    }
    for (const r of rs)
      for (const sel of r.selectors) {
        const { branches, overflow } = expandSelectorBranches(sel);
        if (overflow && globals.has(s) && !r.allowed) {
          scopeProblems.push(
            `${rel(s)}:${r.line}: \`${sel}\` exceeds the ${MAX_EXPANDED}-branch :is()/:where() expansion cap; split the rule so every branch can be checked`,
          );
        }
        for (const branch of branches) {
          const c = topClass(branch);
          if (c) (topClasses.get(c) ?? topClasses.set(c, new Set()).get(c)!).add(s);
        }
      }
  }

  for (const sheet of sheets) {
    const own = owners(sheet);
    if (!own.size) {
      scopeProblems.push(`${rel(sheet)}: no file imports it`);
      continue;
    }
    const elsewhere = new Set<string>();
    for (const f of code) if (!own.has(f)) for (const w of words.get(f)!) elsewhere.add(w);
    const isOwn = (c: string) => !elsewhere.has(c);
    for (const r of parsed.get(sheet)!) {
      if (r.allowed) continue;
      for (const sel of r.selectors) {
        for (const issue of checkSelectorScope(sel, isOwn, topClasses, sheet)) {
          if (issue.kind === 'expansion-overflow') {
            scopeProblems.push(
              `${rel(sheet)}:${r.line}: \`${sel}\` exceeds the ${MAX_EXPANDED}-branch :is()/:where() expansion cap; split the rule so every branch can be checked`,
            );
          } else if (issue.kind === 'unscoped') {
            const cs = issue.classes;
            const shared = cs.length ? `names only classes used outside it (${cs.map((c) => `.${c}`).join(' ')})` : 'names no class';
            const users = cs.length
              ? code.filter((f) => !own.has(f) && cs.every((c) => words.get(f)!.has(c))).map(rel).slice(0, 3)
              : [];
            const shown = issue.branch === sel ? `\`${sel}\`` : `\`${sel}\` (branch \`${issue.branch}\`)`;
            scopeProblems.push(`${rel(sheet)}:${r.line}: ${shown} ${shared}${users.length ? `; written in ${users.join(', ')}` : ''}`);
          } else {
            const shown = issue.branch === sel ? `\`.${issue.top}\`` : `\`.${issue.top}\` (via \`${sel}\`)`;
            scopeProblems.push(`${rel(sheet)}:${r.line}: ${shown} is styled at the top here and in ${issue.others!.map(rel).join(', ')}`);
          }
        }
      }
    }
  }

  const varProblems: string[] = [];
  for (const [sheet, css] of sheetTexts) {
    for (const u of undefinedCssVars(css, declaredVars)) {
      varProblems.push(`${rel(sheet)}:${u.line}: \`${u.raw}\` references undeclared custom property \`${u.name}\` without a fallback`);
    }
  }

  const messages: string[] = [];
  if (scopeProblems.length) {
    messages.push(`check-css: ${scopeProblems.length} selector${scopeProblems.length > 1 ? 's' : ''} in a component's stylesheet reach outside it:`);
    for (const p of scopeProblems) messages.push(`  ${p}`);
    messages.push(
      '\nGive the selector a class of the component\'s own (rename a shared one, or put the component\'s root class in\nfront), or say why it must reach out: /* css-scope: <reason> */ right before the rule (docs/testing.md "Stylesheets").',
    );
  }
  if (varProblems.length) {
    messages.push(`check-css: ${varProblems.length} undefined CSS custom propert${varProblems.length > 1 ? 'ies' : 'y'}:`);
    for (const p of varProblems) messages.push(`  ${p}`);
    messages.push('\nUse a declared token (see packages/web/src/themes.ts or styles/tokens.css :root) or provide a concrete fallback.');
  }
  const problems = scopeProblems.length + varProblems.length;
  return {
    problems,
    summary: problems ? messages.join('\n') :
      `check-css: ${sheets.length} component stylesheets scoped, ${allSheets.length} stylesheets checked against ${declaredVars.size} declared CSS variables`,
  };
}

if (import.meta.main) standalone(runCss());
