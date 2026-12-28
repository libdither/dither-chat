/**
 * The stylesheet's blocks close. A brace lost in a merge does not break the build: modern CSS nests, so every rule
 * after it quietly lands inside the unclosed one and stops applying.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { SourceIndex } from '../../../scripts/check-source.ts';
import { checkUi } from '../../../scripts/check-ui.ts';
import { checkSelectorScope, declaredVarsInCss, declaredVarsInHtml, declaredVarsInTs, expandSelectors, globalStyleImports, runCss, undefinedCssVars } from '../../../scripts/check-css.ts';

function walkCss(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkCss(p, out);
    else if (name.endsWith('.css')) out.push(p);
  }
  return out;
}

const srcDir = join(import.meta.dir, '../src');
const entry = readFileSync(join(srcDir, 'styles.css'), 'utf8');
const partials = globalStyleImports(entry).map((path) => join(srcDir, path));
const globalCss = [entry, ...partials.map((path) => readFileSync(path, 'utf8'))].join('\n');

test('the global entry imports every partial exactly once', () => {
  expect([...partials].sort()).toEqual(walkCss(join(srcDir, 'styles')).sort());
});

test('modules isolate local classes but still enforce variable, global escape and UI rules', () => {
  const files = new Map([
    ['styles.css', "@import './styles/base.css';"],
    ['styles/base.css', '@layer base { .title { --ink: red; color: var(--ink); } }'],
    ['Card.module.css', '.card, .title { color: var(--ink); } /* css-scope: shared host */ :global(.host) {}'],
    ['Card.tsx', "import './Card.css'; import styles from './Card.module.css';"],
    ['Card.css', '.card {}'],
  ]);
  const index = new (class extends SourceIndex {
    files() { return [...files.keys()].map((path) => join(srcDir, path)); }
    text(path: string) { return files.get(relative(srcDir, path)) ?? ''; }
  })();
  expect(runCss(index).problems).toBe(0);
  expect(checkUi(srcDir, index).violations).toEqual([]);

  files.set('Card.css', '.title {}');
  files.set('Card.module.css', '@layer components { :global(.kit-item) { color: var(--missing); border-radius: 99px; z-index: 42; } }');
  const result = runCss(index);
  expect(result.problems).toBe(3);
  expect(result.summary).toContain('styles/base.css');
  expect(result.summary).toContain(':global');
  expect(result.summary).toContain('--missing');
  expect(checkUi(srcDir, index).violations.map((v) => v.rule).sort()).toEqual(['no-kit-restyle', 'no-pills', 'no-raw-zindex']);
});

test('every block in every web stylesheet closes, and nothing closes twice', () => {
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

test('styles.css and layered component sheets declare cascade layers in order, --z-* tokens, and standardized breakpoints', () => {
  const layers = ['tokens', 'base', 'layout', 'components', 'overlays', 'utilities'] as const;
  const css = globalCss;
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  expect(clean).toContain(`@layer ${layers.join(', ')};`);
  const blockPositions = layers.map((layer) => clean.search(new RegExp(`@layer\\s+${layer}\\s*\\{`)));
  expect(blockPositions.every((pos) => pos >= 0)).toBe(true);
  for (let i = 1; i < blockPositions.length; i++) {
    expect(blockPositions[i]).toBeGreaterThan(blockPositions[i - 1]!);
  }
  // main.tsx must import styles.css before any other local module so startup.css emits @layer tokens..utilities
  // first even when Lightning CSS strips the bare `@layer` order statement.
  const mainTsx = readFileSync(join(srcDir, 'main.tsx'), 'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  const localImports = [...mainTsx.matchAll(/import\s+(?:[^'"]+\s+from\s+)?['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
  expect(localImports[0]).toBe('./styles.css');

  const declared = declaredVarsInCss(css);
  for (const tok of ['--z-base', '--z-sticky', '--z-dropdown', '--z-overlay', '--z-modal', '--z-toast']) {
    expect(declared.has(tok)).toBe(true);
  }

  // Standardized widths across styles.css and all extracted/layered component sheets:
  // Phone and desktop have named queries. Raw widths are for content that needs the space.
  const allowedWidths = new Set([600, 1100, 1101]);
  const layeredFiles = walkCss(srcDir).filter((file) => /@layer\b/.test(readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')));
  expect(layeredFiles.length).toBeGreaterThan(20);
  for (const file of layeredFiles) {
    const rel = relative(srcDir, file);
    const stripped = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // No positive hardcoded z-index literals (only negative backdrop / auto / var(--z-*)).
    const hardcodedZ = [...stripped.matchAll(/z-index\s*:\s*([^;}\n]+)/g)]
      .map((m) => m[1].trim())
      .filter((v) => !v.includes('var(--z-') && v !== '-1' && v !== 'auto');
    expect({ file: rel, hardcodedZ }).toEqual({ file: rel, hardcodedZ: [] });
    // Extract every (min|max)-width inside every @media header (handles compound queries too).
    const badWidths: number[] = [];
    for (const m of stripped.matchAll(/@media([^{]+)/g)) {
      for (const w of m[1].matchAll(/\((?:min|max)-width:\s*(\d+)px\)/g)) {
        const px = Number(w[1]);
        if (!allowedWidths.has(px)) badWidths.push(px);
      }
    }
    expect({ file: rel, badWidths }).toEqual({ file: rel, badWidths: [] });
  }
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

test('inbox clarity and phone ergonomics rules stay intact in styles.css', () => {
  const css = globalCss;
  // Phone bottom-nav badge keeps a non-pill 9px radius and never wraps multi-digit counts under overflow-wrap: anywhere.
  const tabBadge = css.match(/\.tab-badge\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(tabBadge).toContain('white-space: nowrap');
  expect(tabBadge).toContain('display: inline-flex');
  expect(tabBadge).toMatch(/min-width:\s*20px/);
  expect(tabBadge).toMatch(/border-radius:\s*9px/);

  // .row-preview and single-line conversation titles must be block containers so text-overflow: ellipsis works cleanly.
  const rowPreview = css.match(/\n[ \t]*\.row-preview\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(rowPreview).toContain('display: block');
  expect(rowPreview).toContain('text-overflow: ellipsis');
  expect(rowPreview).not.toContain('display: flex');
  const convTitle = css.match(/\.conv-row:not\(\.place-row\)\s+\.row-title\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(convTitle).toContain('display: block');

  // Raw confidence percentages stay in tooltips/aria/menus, not drawn inline after the owed age.
  expect(css).not.toMatch(/\.row-owed\[data-p\]::after/);

  // Phone rail hides entries duplicated by the bottom tab bar (must live in @layer components to override .rail-item).
  const componentsLayer = css.slice(css.indexOf('@layer components {'));
  expect(componentsLayer).toContain('.app > .rail .rail-tab');

  // Phone/touch owed marks have finger-sized separated targets, while unset rows keep keyboard/SR access (never display: none).
  expect(css).not.toMatch(/\.inbox-row\.can-need\s*>\s*\.row-mark\s*\{[^}]*display:\s*none/);
  const touchCanNeed = css.match(/\.inbox-row\.can-need\s*>\s*\.row-mark:not\(:focus-visible\)\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(touchCanNeed).toContain('clip-path: inset(50%)');
  expect(touchCanNeed).toContain('pointer-events: none');
  const phoneMark = css.match(/\.inbox-row\.owes\s*>\s*\.row-mark\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(phoneMark).toMatch(/min-width:\s*44px/);
  expect(phoneMark).toMatch(/min-height:\s*40px/);

  // Status dots move to the top-right corner when a network badge occupies the bottom-right corner.
  const dotTop = css.match(/\.avatar-presence\.at-top\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(dotTop).toContain('top: -1px');
  expect(dotTop).toContain('bottom: auto');
});
