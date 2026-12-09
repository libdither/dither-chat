/**
 * The stylesheet's blocks close. A brace lost in a merge does not break the build: modern CSS nests, so every rule
 * after it quietly lands inside the unclosed one and stops applying.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { declaredVarsInCss, declaredVarsInHtml, declaredVarsInTs, undefinedCssVars } from '../../../scripts/check-css.ts';

test('every block in styles.css closes, and nothing closes twice', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ''))
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  let depth = 0;
  let line = 1;
  const open: number[] = [];
  for (const ch of css) {
    if (ch === '\n') line++;
    else if (ch === '{') (depth++, open.push(line));
    else if (ch === '}') {
      depth--;
      open.pop();
      expect(depth).toBeGreaterThanOrEqual(0);
    }
  }
  // Where the first unclosed block opened, to find it fast (comments blanked, keeping their lines).
  expect({ depth, unclosedFrom: open.length ? open[0] : null }).toEqual({ depth: 0, unclosedFrom: null });
});

test('check-css flags undefined var(--name) without a concrete fallback, including nested fallback vars', () => {
  const declared = new Set(['--bg', '--bg-raised', '--accent-soft']);
  const css = [
    '.a { background: var(--bg); }',
    '.b { background: var(--hover); }',
    '.c { background: var(--bg-soft, var(--surface)); }',
    '.d { background: var(--accent-soft, var(--hover)); }',
    '.e { background: var(--opt, var(--bg-raised)); }',
    '.f { box-shadow: 0 0 0 var(--ring-w, 2px) var(--opt, #fff); }',
    '.g { background: color-mix(in oklab, #0ea5e9 7%, var(--bg-soft, var(--missing))); }',
    '/* var(--in-comment) */',
    '.h::after { content: "var(--in-string)"; }',
  ].join('\n');
  expect(undefinedCssVars(css, declared)).toEqual([
    { name: '--hover', line: 2, raw: 'var(--hover)' },
    { name: '--surface', line: 3, raw: 'var(--surface)' },
    { name: '--hover', line: 4, raw: 'var(--hover)' },
    { name: '--missing', line: 7, raw: 'var(--missing)' },
  ]);
});

test('check-css collects declared custom properties from CSS, HTML, and TS/TSX sources', () => {
  expect([...declaredVarsInCss(':root { --a: 1px; } @property --b { syntax: "*"; } /* --c: 2; */ .x { content: "--d: 3"; }')].sort()).toEqual(['--a', '--b']);
  expect([...declaredVarsInHtml('<div style="--html-a: 1"></div><script>el.style.setProperty("--html-b", "2");</script>')].sort()).toEqual(['--html-a', '--html-b']);
  const sf = ts.createSourceFile(
    'sample.tsx',
    `
      const tokens = { '--tok-a': '#fff' };
      el.style.setProperty('--tok-b', '10px');
      const s = \`--tok-c: \${1}%\`;
      const read = getComputedStyle(el).getPropertyValue('--read-only');
    `,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  );
  expect([...declaredVarsInTs(sf)].sort()).toEqual(['--tok-a', '--tok-b', '--tok-c']);
});
