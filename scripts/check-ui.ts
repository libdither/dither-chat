/**
 * UI design-system and zero-pill guard (`UI_DESIGN_PRINCIPLES.md`, `docs/testing.md`), fast enough for every CI run:
 *   bun run check:ui
 *
 * Enforces six durable invariants across `packages/web/src/`:
 *
 * 1. **No pills anywhere**: rejects CSS `border-radius` values >= 20px (e.g. `999px`, `99px`, `20px`) used to make
 *    capsule buttons, tags, tabs, or chips. Genuine circular icons/avatars and 2–4px progress tracks may opt out with
 *    a `/* ui-check: <reason> *\/` comment immediately before the rule or declaration.
 * 2. **No raw native pickers**: rejects `<select>`, `<input type="time">`, `<input type="datetime-local">`, and
 *    `<input type="date">` in TSX — use `<Picker>`, `<TimePicker>`, `<DateTimePicker>`, or `<DatePicker>` from
 *    `packages/web/src/ui/kit/`. Opt out only when genuinely required with `// ui-check: <reason>` on the line above.
 * 3. **Primitives own their look (`no-restyle`)**: rejects `.kit-*` CSS selectors outside `packages/web/src/ui/kit/`
 *    unless preceded by `/* ui-check: <reason> *\/`. Call sites style layout on a parent wrapper or pick a `variant`.
 * 4. **Z-index token scale**: rejects raw numeric `z-index >= 10` in CSS — use `var(--z-*)` tokens declared in
 *    `styles/tokens.css` (or `calc(var(--z-...) + N)`).
 * 5. **No legacy `.level-picker` chip clouds**: rejects `level-picker` class usage in TSX — use `<Segmented>` or
 *    `<Picker>` from `ui/kit/`.
 * 6. **Presentation modules**: *.view.tsx takes data and commands via props. Runtime imports are limited to
 *    Preact, other checked views, icons and styles. No feature, client or transport access.
 */
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { SourceIndex, standalone, type CheckResult } from './check-source.ts';

const ROOT = join(import.meta.dir, '..');
const SRC = join(ROOT, 'packages/web/src');

export interface UiViolation {
  file: string;
  line: number;
  rule: 'no-pills' | 'no-native-picker' | 'no-kit-restyle' | 'no-raw-zindex' | 'no-level-picker' | 'view-boundary';
  message: string;
}

const UI_CHECK_COMMENT = /\bui-check\s*:\s*\S/;

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Check if there is an opt-out `ui-check: <reason>` comment on the same line, the previous non-empty line, or right before the enclosing CSS rule. */
function hasCssOptOut(lines: readonly string[], lineIdx: number): boolean {
  if (UI_CHECK_COMMENT.test(lines[lineIdx] ?? '')) return true;
  // Walk up to the nearest rule header (max 18 lines), accepting a `ui-check:` comment directly before the declaration or directly before the rule selector.
  for (let j = lineIdx - 1; j >= Math.max(0, lineIdx - 18); j--) {
    const trimmed = lines[j].trim();
    if (UI_CHECK_COMMENT.test(trimmed)) return true;
    if (trimmed.endsWith('{')) {
      // Check comment right above the selector (walk up past multi-line selectors)
      for (let k = j - 1; k >= Math.max(0, j - 6); k--) {
        const above = lines[k].trim();
        if (!above) continue;
        if (UI_CHECK_COMMENT.test(above)) return true;
        if (above.endsWith(',') || above.startsWith('.') || above.startsWith('#') || above.startsWith('&') || above.startsWith(':')) continue;
        break;
      }
      break;
    }
    if (trimmed === '}') break;
  }
  return false;
}

/** Blank CSS comments and quoted strings while preserving newlines so line indices stay exact. */
function stripCssCommentsAndStrings(css: string): string {
  const keepLines = (s: string) => s.replace(/[^\n]/g, ' ');
  return css
    .replace(/\/\*[\s\S]*?\*\//g, keepLines)
    .replace(/"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/g, keepLines);
}

/** Check a single CSS file's text for pill radii, `.kit-*` restyling, and raw numeric z-index >= 10. */
export function checkCssText(relFile: string, css: string): UiViolation[] {
  const out: UiViolation[] = [];
  const rawLines = css.split('\n');
  const cleanLines = stripCssCommentsAndStrings(css).split('\n');
  const inKit = relFile === 'ui/kit/kit.css' || relFile.startsWith('ui/kit/');

  for (let i = 0; i < cleanLines.length; i++) {
    const line = cleanLines[i];

    // 1. No pills: any border-radius with pixel length >= 20px (20px, 99px, 999px, 1e5px, etc.)
    const brMatch = /\bborder-radius\s*:\s*([^;{}]+)/i.exec(line);
    if (brMatch) {
      const val = brMatch[1];
      let pillFound: string | null = null;
      for (const m of val.matchAll(/\b(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*px\b/gi)) {
        const px = Number(m[1]);
        if (Number.isFinite(px) && px >= 20) {
          pillFound = m[0];
          break;
        }
      }
      if (pillFound && !hasCssOptOut(rawLines, i)) {
        out.push({
          file: relFile,
          line: i + 1,
          rule: 'no-pills',
          message: `Pill border-radius (${pillFound}) is disallowed — use var(--radius-sm) / var(--radius), or add /* ui-check: <reason> */ for genuine circles/tracks`,
        });
      }
    }

    // 3. No `.kit-*` restyling outside ui/kit/
    if (!inKit && /\.kit-[A-Za-z0-9_-]+/.test(line) && !hasCssOptOut(rawLines, i)) {
      out.push({
        file: relFile,
        line: i + 1,
        rule: 'no-kit-restyle',
        message: `Do not restyle .kit-* internals outside ui/kit/ — put layout on a wrapper or add a variant in ui/kit/`,
      });
    }

    // 4. No raw numeric z-index >= 10 (must use var(--z-*) tokens)
    const zMatch = /\bz-index\s*:\s*(\d+)\b/i.exec(line);
    if (zMatch && Number(zMatch[1]) >= 10 && !hasCssOptOut(rawLines, i)) {
      out.push({
        file: relFile,
        line: i + 1,
        rule: 'no-raw-zindex',
        message: `Hardcoded z-index: ${zMatch[1]} — use a var(--z-*) token from styles/tokens.css`,
      });
    }
  }

  return out;
}

function hasTsOptOut(lines: readonly string[], lineIdx: number): boolean {
  if (UI_CHECK_COMMENT.test(lines[lineIdx] ?? '')) return true;
  if (lineIdx > 0 && UI_CHECK_COMMENT.test(lines[lineIdx - 1] ?? '')) return true;
  return false;
}

function jsxAttrString(el: ts.JsxOpeningLikeElement, name: string): string | null {
  for (const prop of el.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== name || !prop.initializer) continue;
    if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      const ex = prop.initializer.expression;
      if (ts.isStringLiteral(ex) || ts.isNoSubstitutionTemplateLiteral(ex)) return ex.text;
      if (ts.isTemplateExpression(ex)) {
        return [ex.head.text, ...ex.templateSpans.map((s) => s.literal.text)].join(' ');
      }
    }
  }
  return null;
}

/** Only runtime edges count. Re-exports and dynamic imports must obey the same
 * boundary, including imports through a local barrel or a non-literal path. */
function viewDependency(node: ts.Node, file: string): boolean {
  let specifier: ts.Expression | undefined;
  if (ts.isImportDeclaration(node)) {
    const c = node.importClause;
    if (c?.isTypeOnly || (c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) &&
      c.namedBindings.elements.length && c.namedBindings.elements.every((n) => n.isTypeOnly))) return true;
    specifier = node.moduleSpecifier;
  } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
    const clause = node.exportClause;
    if (clause && ts.isNamedExports(clause) && clause.elements.length && clause.elements.every((n) => n.isTypeOnly)) return true;
    specifier = node.moduleSpecifier;
  } else if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && callee.text === 'fetch') return false;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch' &&
      ts.isIdentifier(callee.expression) && ['window', 'globalThis', 'self'].includes(callee.expression.text)) return false;
    if (node.expression.kind !== ts.SyntaxKind.ImportKeyword && !(ts.isIdentifier(node.expression) && node.expression.text === 'require')) return true;
    specifier = node.arguments[0];
    if (!specifier) return false;
  } else if (ts.isImportEqualsDeclaration(node)) {
    return node.isTypeOnly;
  }
  if (!specifier) return true;
  if (!ts.isStringLiteralLike(specifier)) return false;
  const name = specifier.text;
  if (name === 'preact' || name === 'preact/hooks') return true;
  if (!name.startsWith('.')) return false;
  const path = join(dirname(file), name);
  return path === 'ui/icons.tsx' || (path.startsWith('ui/') && /\.(view\.tsx|css)$/.test(path));
}

/** Check a single TSX file's source for raw `<select>` / date / time inputs and legacy `.level-picker` usage. */
export function checkTsxText(relFile: string, code: string, source?: ts.SourceFile): UiViolation[] {
  const out: UiViolation[] = [];
  const lines = code.split('\n');
  const sf = source ?? ts.createSourceFile(relFile, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  const view = relFile.endsWith('.view.tsx');
  const visit = (node: ts.Node) => {
    if (view && !viewDependency(node, relFile)) {
      out.push({
        file: relFile, line: lineNumberAt(code, node.getStart(sf)), rule: 'view-boundary',
        message: 'Pass data and actions to the view as props. Runtime imports are limited to Preact, icons, styles and other views.',
      });
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : '';
      const line = lineNumberAt(code, node.getStart(sf));
      const lineIdx = line - 1;

      if (tag === 'select' && !hasTsOptOut(lines, lineIdx)) {
        out.push({
          file: relFile,
          line,
          rule: 'no-native-picker',
          message: `Raw <select> is disallowed — use <Picker> from ui/kit/`,
        });
      } else if (tag === 'input') {
        const typeVal = jsxAttrString(node, 'type');
        if ((typeVal === 'time' || typeVal === 'datetime-local' || typeVal === 'date') && !hasTsOptOut(lines, lineIdx)) {
          const replacement = typeVal === 'time' ? '<TimePicker>' : typeVal === 'date' ? '<DatePicker>' : '<DateTimePicker>';
          out.push({
            file: relFile,
            line,
            rule: 'no-native-picker',
            message: `Raw <input type="${typeVal}"> is disallowed — use ${replacement} from ui/kit/`,
          });
        }
      }

      const cls = jsxAttrString(node, 'class') ?? jsxAttrString(node, 'className');
      if (cls && /\blevel-picker\b/.test(cls) && !hasTsOptOut(lines, lineIdx)) {
        out.push({
          file: relFile,
          line,
          rule: 'no-level-picker',
          message: `Legacy .level-picker group is disallowed — use <Segmented> or <Picker> from ui/kit/`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return out;
}

/** Run all UI checks across `packages/web/src/`. */
export function checkUi(srcDir = SRC, index = new SourceIndex()): { violations: UiViolation[]; cssFiles: number; tsxFiles: number } {
  const files = index.files(srcDir);
  // The design rules apply equally to global partials, component sheets and Vite CSS Modules.
  const cssFiles = files.filter((f) => f.endsWith('.css')).sort();
  const tsxFiles = files.filter((f) => f.endsWith('.tsx')).sort();
  const violations: UiViolation[] = [];

  for (const f of cssFiles) {
    violations.push(...checkCssText(relative(srcDir, f), index.text(f)));
  }
  for (const f of tsxFiles) {
    violations.push(...checkTsxText(relative(srcDir, f), index.text(f), index.source(f)));
  }
  return { violations, cssFiles: cssFiles.length, tsxFiles: tsxFiles.length };
}

export function runUi(index = new SourceIndex()): CheckResult {
  const { violations, cssFiles, tsxFiles } = checkUi(SRC, index);
  if (violations.length) {
    const messages: string[] = [];
    const byRule = new Map<string, number>();
    for (const v of violations) {
      byRule.set(v.rule, (byRule.get(v.rule) ?? 0) + 1);
      messages.push(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    const summary = [...byRule.entries()].map(([k, n]) => `${k}: ${n}`).join(', ');
    messages.push(`\ncheck-ui: ${violations.length} violation(s) (${summary}) across ${cssFiles} CSS and ${tsxFiles} TSX files`);
    return { problems: violations.length, summary: messages.join('\n') };
  }
  return { problems: 0, summary: `check-ui: ${cssFiles} stylesheets and ${tsxFiles} TSX files checked — zero pills, zero raw pickers, zero kit restyles` };
}

if (import.meta.main) standalone(runUi());
