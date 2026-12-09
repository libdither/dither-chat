/**
 * The stylesheet's blocks close. A brace lost in a merge does not break the build: modern CSS nests, so every rule
 * after it quietly lands inside the unclosed one and stops applying.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { checkSelectorScope, declaredVarsInCss, declaredVarsInHtml, declaredVarsInTs, expandSelectors, undefinedCssVars } from '../../../scripts/check-css.ts';

function walkCss(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkCss(p, out);
    else if (name.endsWith('.css')) out.push(p);
  }
  return out;
}

test('every block in every web stylesheet closes, and nothing closes twice', () => {
  const srcDir = join(import.meta.dir, '../src');
  for (const file of walkCss(srcDir)) {
    const css = readFileSync(file, 'utf8')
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
        expect({ file: relative(srcDir, file), depth }).toEqual({ file: relative(srcDir, file), depth: Math.max(0, depth) });
      }
    }
    // Where the first unclosed block opened, to find it fast (comments blanked, keeping their lines).
    expect({ file: relative(srcDir, file), depth, unclosedFrom: open.length ? open[0] : null }).toEqual({
      file: relative(srcDir, file),
      depth: 0,
      unclosedFrom: null,
    });
  }
});

test('styles.css declares cascade layers, 6-step --z-* scale, and standardized breakpoints', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  expect(clean).toContain('@layer tokens, base, layout, components, overlays, utilities;');
  for (const layer of ['tokens', 'base', 'layout', 'components', 'overlays', 'utilities']) {
    expect(clean).toMatch(new RegExp(`@layer\\s+${layer}\\s*\\{`));
  }
  const declared = declaredVarsInCss(css);
  for (const tok of ['--z-base', '--z-sticky', '--z-dropdown', '--z-overlay', '--z-modal', '--z-toast']) {
    expect(declared.has(tok)).toBe(true);
  }
  // No positive hardcoded z-index literals in styles.css (only negative backdrop / auto / var(--z-*)).
  const hardcodedZ = [...clean.matchAll(/z-index\s*:\s*([^;}\n]+)/g)]
    .map((m) => m[1].trim())
    .filter((v) => !v.includes('var(--z-') && v !== '-1' && v !== 'auto');
  expect(hardcodedZ).toEqual([]);
  // All @media width breakpoints in styles.css use the three documented thresholds (600, 820/821, 1100/1101).
  const widths = [...clean.matchAll(/@media[^{]*\((?:min|max)-width:\s*(\d+)px\)/g)].map((m) => Number(m[1]));
  expect(widths.every((w) => [600, 820, 821, 1100, 1101].includes(w))).toBe(true);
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

test('check-css expands :is() and :where() so foreign/global branches cannot hide beside an own class', () => {
  expect(expandSelectors(':is(.own, .composer)')).toEqual(['.own', '.composer']);
  expect(expandSelectors('.vp:not(.vp-touch):hover :is(.vp-top, .vp-corner)')).toEqual([
    '.vp:not(.vp-touch):hover .vp-top',
    '.vp:not(.vp-touch):hover .vp-corner',
  ]);
  expect(expandSelectors(':is(.own, :where(.also-own, button))')).toEqual(['.own', '.also-own', 'button']);
  expect(expandSelectors('.own:is(button, a)')).toEqual(['.own button', '.own a']);
  // :is() inside :not() is an exclusion, not a disjunction.
  expect(expandSelectors('.own:not(:is(.a, .b))')).toEqual(['.own:not(:is(.a, .b))']);

  const own = new Set(['own', 'also-own', 'vp', 'vp-top', 'vp-corner']);
  const isOwn = (c: string) => own.has(c);

  // Legitimate scoped rules pass.
  expect(checkSelectorScope('.vp:not(.vp-touch):hover :is(.vp-top, .vp-corner)', isOwn)).toEqual([]);
  expect(checkSelectorScope('.own :is(.composer, button)', isOwn)).toEqual([]);
  expect(checkSelectorScope(':is(.own, .also-own)', isOwn)).toEqual([]);
  expect(checkSelectorScope('.own:is(button, a)', isOwn)).toEqual([]);

  // Foreign or global branches inside :is() / :where() are caught.
  expect(checkSelectorScope(':is(.own, .composer)', isOwn)).toEqual([
    { kind: 'unscoped', selector: ':is(.own, .composer)', branch: '.composer', classes: ['composer'] },
  ]);
  expect(checkSelectorScope(':where(.own, button)', isOwn)).toEqual([
    { kind: 'unscoped', selector: ':where(.own, button)', branch: 'button', classes: [] },
  ]);
  expect(checkSelectorScope(':is(.own, :where(.also-own, .shared))', isOwn)).toEqual([
    { kind: 'unscoped', selector: ':is(.own, :where(.also-own, .shared))', branch: '.shared', classes: ['shared'] },
  ]);
  expect(checkSelectorScope('.wrapper:has(:is(.own, .foreign))', isOwn)).toEqual([
    { kind: 'unscoped', selector: '.wrapper:has(:is(.own, .foreign))', branch: '.wrapper:has(.foreign)', classes: ['wrapper', 'foreign'] },
  ]);
  // An own class hidden inside :not() does not scope the selector.
  expect(checkSelectorScope('.composer:not(:is(.own, .also-own))', isOwn)).toEqual([
    { kind: 'unscoped', selector: '.composer:not(:is(.own, .also-own))', branch: '.composer:not(:is(.own, .also-own))', classes: ['composer'] },
  ]);

  // Top-class clashes inside :is() / :where() are caught too.
  const topClasses = new Map<string, Set<string>>([
    ['own', new Set(['styles.css', 'comp.css'])],
    ['also-own', new Set(['comp.css'])],
  ]);
  expect(checkSelectorScope(':is(.own, .also-own)', isOwn, topClasses, 'comp.css')).toEqual([
    { kind: 'top-clash', selector: ':is(.own, .also-own)', branch: '.own', classes: ['own'], top: 'own', others: ['styles.css'] },
  ]);
  expect(checkSelectorScope(':where(.own):hover', isOwn, topClasses, 'comp.css')).toEqual([
    { kind: 'top-clash', selector: ':where(.own):hover', branch: '.own:hover', classes: ['own'], top: 'own', others: ['styles.css'] },
  ]);
});

test('check-css reports an explicit expansion-overflow violation when :is()/:where() branches exceed 256', () => {
  const own = new Set(['own', 'also-own']);
  const isOwn = (c: string) => own.has(c);

  // Exactly 256 branches (2^8) fits within the cap and passes when every branch is scoped.
  const atCap = Array.from({ length: 8 }, () => ':is(.own, .also-own)').join(' ');
  expect(checkSelectorScope(atCap, isOwn)).toEqual([]);

  // 512 branches (2^9) overflows the 256-branch cap and reports an explicit violation instead of dropping branches.
  const overCap = Array.from({ length: 9 }, () => ':is(.own, .also-own)').join(' ');
  expect(checkSelectorScope(overCap, isOwn)).toEqual([
    { kind: 'expansion-overflow', selector: overCap, branch: overCap, classes: [] },
  ]);

  // A flat disjunction with an unscoped branch placed past branch 256 cannot slip through silently.
  const hiddenForeign = `:is(${Array.from({ length: 256 }, () => '.own').join(', ')}, .composer)`;
  expect(checkSelectorScope(hiddenForeign, isOwn)).toEqual([
    { kind: 'expansion-overflow', selector: hiddenForeign, branch: hiddenForeign, classes: [] },
  ]);
});
