/**
 * Unit tests for `scripts/check-ui.ts` (zero-pill, universal picker, kit no-restyle, z-index token, and level-picker rules).
 */
import { describe, expect, test } from 'bun:test';
import { checkCssText, checkTsxText } from '../../../scripts/check-ui.ts';

describe('checkCssText', () => {
  test('flags pill border-radius >= 20px and allows subtle radii or explicit ui-check opt-outs', () => {
    expect(checkCssText('ui/Foo.css', '.foo { border-radius: 6px; }\n.bar { border-radius: var(--radius-sm); }')).toEqual([]);
    const bad = checkCssText('ui/Foo.css', '.pill { border-radius: 999px; }\n.chip { border-radius: 20px; }');
    expect(bad.map((v) => v.rule)).toEqual(['no-pills', 'no-pills']);

    const optedOut = checkCssText(
      'ui/Foo.css',
      '/* ui-check: 2px thin progress bar */\n.bar { border-radius: 999px; }\n.dot {\n  /* ui-check: circular avatar */\n  border-radius: 26px;\n}',
    );
    expect(optedOut).toEqual([]);
  });

  test('blocks .kit-* restyling outside ui/kit/ while allowing ui/kit/kit.css', () => {
    expect(checkCssText('ui/kit/kit.css', '.kit-trigger { border-radius: 5px; }')).toEqual([]);
    const bad = checkCssText('ui/Settings.css', '.settings .kit-trigger { background: red; }');
    expect(bad).toHaveLength(1);
    expect(bad[0].rule).toBe('no-kit-restyle');
  });

  test('blocks hardcoded z-index >= 10 while allowing var(--z-*) tokens and small local z-index', () => {
    expect(checkCssText('ui/Foo.css', '.a { z-index: 2; }\n.b { z-index: calc(var(--z-modal) + 10); }')).toEqual([]);
    const bad = checkCssText('ui/Foo.css', '.pop { z-index: 999; }');
    expect(bad).toHaveLength(1);
    expect(bad[0].rule).toBe('no-raw-zindex');
  });
});

describe('checkTsxText', () => {
  test('flags raw <select>, time/date inputs, and legacy .level-picker while allowing ui/kit components and opt-outs', () => {
    const clean = checkTsxText(
      'ui/Good.tsx',
      `export function Good() {
        return <div class="row"><input type="text" /><Picker value="a" options={[]} onChange={() => {}} /></div>;
      }`,
    );
    expect(clean).toEqual([]);

    const bad = checkTsxText(
      'ui/Bad.tsx',
      `export function Bad() {
        return (
          <div class="level-picker">
            <select><option>a</option></select>
            <input type="time" />
            <input type="date" />
            <input type="datetime-local" />
          </div>
        );
      }`,
    );
    expect(bad.map((v) => v.rule)).toEqual(['no-level-picker', 'no-native-picker', 'no-native-picker', 'no-native-picker', 'no-native-picker']);

    const optedOut = checkTsxText(
      'ui/OptOut.tsx',
      `export function OptOut() {
        // ui-check: native browser control test
        return <select><option>x</option></select>;
      }`,
    );
    expect(optedOut).toEqual([]);
  });
});

describe('presentation boundaries', () => {
  const check = (code: string) => checkTsxText('ui/search/Results.view.tsx', code);
  test('views can compose checked views and icons, and use controller types', () => {
    expect(check(`
      import type { Remote } from '../lifetime.ts';
      import { type Model } from './controller.ts';
      export { type RowData } from './controller.ts';
      import { Icon } from '../icons.tsx';
      import { Failure } from '../Failure.view.tsx';
      import './search.css';
      export const Row = () => <Icon name="chat" />;
    `)).toEqual([]);
  });
  test('runtime imports, re-exports, dynamic imports and direct fetches stay with controllers', () => {
    for (const code of [
      "import { db } from '../../state.ts';",
      "import { type Model, useClient } from '../../client/context.tsx';",
      "import '../../store.ts';",
      "export * from './controller.ts';",
      "const api = import('../../api.ts');",
      "const x = require('./index.ts');",
      "void import(path);",
      "void fetch('/api/search');",
      "void window.fetch('/api/search');",
    ]) {
      expect(check(code).map((v) => v.rule)).toEqual(['view-boundary']);
      expect(checkTsxText('ui/search/Results.tsx', code)).toEqual([]);
    }
  });
});
