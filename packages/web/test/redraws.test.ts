/**
 * Unit tests for scripts/check-redraws.ts: memo() and memoOn() components that read hub data while rendering
 * (in the component body or in memoOn's look callback) must subscribe to a change signal or carry a `// redraws:` note.
 */
import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { analyzeRedraws } from '../../../scripts/check-redraws.ts';

function runCheck(componentSource: string) {
  const srcDir = '/virtual/src';
  const files: Record<string, string> = {
    '/virtual/src/store.ts': `export const db = { items: new Map<string, string>() };`,
    '/virtual/src/versions.ts': `
      export interface Signal<T> { value: T }
      export const rev: Signal<number> = { value: 0 };
      export const metaRev: Signal<number> = { value: 0 };
      export const presenceRev: Signal<number> = { value: 0 };
      export const identitiesRev: Signal<number> = { value: 0 };
      export const accountsRev: Signal<number> = { value: 0 };
      export function timelineRev(_key: string): Signal<number> { return rev; }
      export function convRev(_id: string): Signal<number> { return rev; }
      export function reactionScopeRev(_id: string): Signal<number> { return rev; }
    `,
    '/virtual/src/memo.ts': `
      export function memo<P>(c: (p: P) => any) { return c; }
      export function memoOn<P>(_name: string, c: (p: P) => any, _look: (p: P) => string) { return c; }
    `,
    '/virtual/src/Test.tsx': componentSource,
  };
  const opts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    jsx: ts.JsxEmit.Preserve,
    noEmit: true,
    strict: false,
    skipLibCheck: true,
  };
  const host: ts.CompilerHost = {
    getSourceFile: (name, lang) => (files[name] !== undefined ? ts.createSourceFile(name, files[name], lang, true) : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/virtual',
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (f) => files[f] !== undefined,
    readFile: (f) => files[f],
  };
  const program = ts.createProgram(Object.keys(files), opts, host);
  return analyzeRedraws(program, srcDir);
}

describe('check-redraws memo() and memoOn() coverage', () => {
  test('flags memo() and memoOn() components reading db without a change signal', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { memo, memoOn } from './memo.ts';

      export const BadMemo = memo(function BadMemo({ id }: { id: string }) {
        return <span>{db.items.get(id)}</span>;
      });

      export const BadMemoOn = memoOn(
        'BadMemoOn',
        function BadMemoOn({ id }: { id: string }) {
          return <span>{db.items.get(id)}</span>;
        },
        ({ id }) => db.items.get(id) ?? '',
      );

      export const BadMemoOnArrow = memoOn(
        'BadMemoOnArrow',
        ({ id }: { id: string }) => <span>{db.items.get(id)}</span>,
        ({ id }) => id,
      );

      function BadRefImpl({ id }: { id: string }) {
        return <span>{db.items.get(id)}</span>;
      }
      export const BadMemoOnRef = memoOn('BadMemoOnRef', BadRefImpl, ({ id }) => id);
    `);
    expect(res.found.sort()).toEqual([
      'Test.tsx BadMemo',
      'Test.tsx BadMemoOn',
      'Test.tsx BadMemoOnArrow',
      'Test.tsx BadRefImpl',
    ]);
  });

  test('passes when memoOn() reads a change signal in its look callback, in its body, or has a redraws comment', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { metaRev, presenceRev } from './versions.ts';
      import { memoOn } from './memo.ts';

      function dotLooks(id: string) {
        presenceRev.value;
        return db.items.get(id) ?? '';
      }

      export const GoodLook = memoOn(
        'GoodLook',
        function GoodLook({ id }: { id: string }) {
          return <span>{db.items.get(id)}</span>;
        },
        ({ id }) => dotLooks(id),
      );

      export const GoodBody = memoOn(
        'GoodBody',
        function GoodBody({ id }: { id: string }) {
          metaRev.value;
          return <span>{db.items.get(id)}</span>;
        },
        ({ id }) => id,
      );

      // redraws: parent reads rev so memoOn's look always compares fresh db state.
      export const GoodAnnotated = memoOn(
        'GoodAnnotated',
        function GoodAnnotated({ id }: { id: string }) {
          return <span>{db.items.get(id)}</span>;
        },
        ({ id }) => db.items.get(id) ?? '',
      );
    `);
    expect(res.found).toEqual([]);
    expect(res.problems).toEqual([]);
  });

  test('flags memoOn() when only its look callback reads db without a change signal', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { memoOn } from './memo.ts';

      export const LookReadsDb = memoOn(
        'LookReadsDb',
        function LookReadsDb({ label }: { label: string }) {
          return <span>{label}</span>;
        },
        ({ label }) => db.items.get(label) ?? '',
      );
    `);
    expect(res.found).toEqual(['Test.tsx LookReadsDb']);
  });

  test('recognizes scoped domain and per-conversation change signals', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { accountsRev, convRev, identitiesRev, reactionScopeRev } from './versions.ts';
      import { memo } from './memo.ts';

      export const ScopedConv = memo(function ScopedConv({ id }: { id: string }) {
        convRev(id).value;
        return <span>{db.items.get(id)}</span>;
      });

      export const ScopedDomain = memo(function ScopedDomain({ id }: { id: string }) {
        identitiesRev.value;
        accountsRev.value;
        return <span>{db.items.get(id)}</span>;
      });

      export const ScopedReaction = memo(function ScopedReaction({ id }: { id: string }) {
        reactionScopeRev(id).value;
        return <span>{db.items.get(id)}</span>;
      });
    `);
    expect(res.found).toEqual([]);
    expect(res.problems).toEqual([]);
  });
});
