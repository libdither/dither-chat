/**
 * The stylesheet's blocks close. A brace lost in a merge does not break the build: modern CSS nests, so every rule
 * after it quietly lands inside the unclosed one and stops applying.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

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
  expect({ depth, unclosedFrom: open[0] ?? null }).toEqual({ depth: 0, unclosedFrom: null });
});

test('inbox clarity and phone ergonomics rules stay intact in styles.css', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  // Phone bottom-nav badge must never wrap multi-digit counts onto two lines under body overflow-wrap: anywhere.
  const tabBadge = css.match(/\.tab-badge\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(tabBadge).toContain('white-space: nowrap');
  expect(tabBadge).toMatch(/min-width:\s*20px/);

  // .row-preview must be a block container so text-overflow: ellipsis works instead of hard-clipping in a flex box.
  const rowPreview = css.match(/\n\.row-preview\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(rowPreview).toContain('display: block');
  expect(rowPreview).toContain('text-overflow: ellipsis');
  expect(rowPreview).not.toContain('display: flex');

  // Raw confidence percentages are kept in tooltips/aria/menus, not drawn inline after the owed age.
  expect(css).not.toMatch(/\.row-owed\[data-p\]::after/);

  // Phone rail hides entries duplicated by the bottom tab bar, and phone touch marks have finger-sized targets.
  expect(css).toContain('.app > .rail .rail-tab');
  expect(css).toMatch(/\.inbox-row\.can-need\s*>\s*\.row-mark\s*\{\s*display:\s*none;/);
  const phoneMark = css.match(/\.inbox-row\.owes\s*>\s*\.row-mark\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(phoneMark).toMatch(/min-width:\s*44px/);
  expect(phoneMark).toMatch(/min-height:\s*40px/);
});
