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
    '/virtual/src/store.ts': `export const db = {
      items: new Map<string, string>(),
      spaces: new Map<string, string>(),
      rules: [] as string[],
      persons: new Map(),
      conversations: new Map(),
      folders: [],
      placePrefs: new Map(),
      mail: { threads: new Map() },
      accounts: new Map<string, string>(),
      identities: new Map<string, string>(),
    };`,
    '/virtual/src/client/store.ts': `
      import { db } from '../store.ts';
      import { versions } from '../versions.ts';
      export function createClientStore() {
        const timelines = new Map();
        const quoted = new Map();
        return { db, timelines, quoted, versions: versions() };
      }
    `,
    '/virtual/src/state.ts': `
      export { db } from './store.ts';
      export { rev } from './versions.ts';
    `,
    '/virtual/src/versions.ts': `
      export function versions() { return { rev, spacesRev }; }
      export interface Signal<T> { value: T }
      export const rev: Signal<number> = { value: 0 };
      export const metaRev: Signal<number> = { value: 0 };
      export const placesRev: Signal<number> = { value: 0 };
      export const presenceRev: Signal<number> = { value: 0 };
      export const identitiesRev: Signal<number> = { value: 0 };
      export const accountsRev: Signal<number> = { value: 0 };
      export const spacesRev: Signal<number> = { value: 0 };
      export const rulesRev: Signal<number> = { value: 0 };
      export const globalRulesRev: Signal<number> = { value: 0 };
      export function timelineRev(_key: string): Signal<number> { return rev; }
      export function convRev(_id: string): Signal<number> { return rev; }
      export function reactionScopeRev(_id: string): Signal<number> { return rev; }
    `,
    '/virtual/src/memo.ts': `
      export function memo<P>(c: (p: P) => any) { return c; }
      export function memoOn<P>(_name: string, c: (p: P) => any, _look: (p: P) => string) { return c; }
      export function useMenu(_build: () => any) { return {}; }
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

test('the facade, bound helpers and injected stores distinguish plain fields from reactive tables', () => {
  const res = runCheck(`
    import { db } from './state.ts';
    import { createClientStore } from './client/store.ts';
    import { memo } from './memo.ts';
    const useClient = createClientStore;
    function bind({ db } = useClient()) {
      function rooms() { return db.spaces.peekSize; }
      return { rooms };
    }
    const { rooms } = bind(useClient());
    export const Facade = memo(() => <span>{db.items.size}</span>);
    export const ViaHelper = memo(() => <span>{rooms()}</span>);
    export const Page = memo(() => <span>{useClient().timelines.size}</span>);
    export const Quote = memo(() => <span>{useClient()['quoted'].size}</span>);
    export const Renamed = memo(() => {
      const { db: local } = useClient();
      return <span>{local.spaces.size}</span>;
    });
    export const Subscribed = memo(() => {
      const c = useClient();
      c.versions.rev.value;
      return <span>{c.db.spaces.size}</span>;
    });
  `);
  expect(res.found.sort()).toEqual(['Facade', 'Page', 'ViaHelper'].map((name) => 'Test.tsx ' + name));
});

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

  test('flags components reading key db.* domains while subscribing only to unrelated scoped signals', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { accountsRev, convRev, identitiesRev, placesRev, reactionScopeRev } from './versions.ts';
      import { memo } from './memo.ts';

      function readSpaceHelper(id: string) {
        return db.spaces.peek(id);
      }

      export const BadSpaces = memo(function BadSpaces({ id }: { id: string }) {
        reactionScopeRev(id).value;
        return <span>{db.spaces.peek(id)}</span>;
      });

      export const BadSpacesViaHelper = memo(function BadSpacesViaHelper({ id }: { id: string }) {
        accountsRev.value;
        return <span>{readSpaceHelper(id)}</span>;
      });

      export const BadRules = memo(function BadRules({ id }: { id: string }) {
        convRev(id).value;
        return <span>{db.rules.length}</span>;
      });

      export const BadAccounts = memo(function BadAccounts({ id }: { id: string }) {
        identitiesRev.value;
        return <span>{db.accounts.peek(id)}</span>;
      });

      export const BadIdentities = memo(function BadIdentities({ id }: { id: string }) {
        placesRev.value;
        return <span>{db.identities.peek(id)}</span>;
      });
    `);
    expect(res.found.sort()).toEqual([
      'Test.tsx BadAccounts',
      'Test.tsx BadIdentities',
      'Test.tsx BadRules',
      'Test.tsx BadSpaces',
      'Test.tsx BadSpacesViaHelper',
    ]);
    expect(res.problems.some((p) => p.includes('BadSpaces') && p.includes('db.spaces'))).toBe(true);
    expect(res.problems.some((p) => p.includes('BadRules') && p.includes('db.rules'))).toBe(true);
    expect(res.problems.some((p) => p.includes('BadAccounts') && p.includes('db.accounts'))).toBe(true);
    expect(res.problems.some((p) => p.includes('BadIdentities') && p.includes('db.identities'))).toBe(true);
  });

  test('passes when key db.* domains match their domain or coarse signals, and ignores lazy useMenu callbacks', () => {
    const res = runCheck(`
      import { db } from './store.ts';
      import { accountsRev, globalRulesRev, identitiesRev, placesRev, rev, rulesRev, spacesRev } from './versions.ts';
      import { memo, useMenu } from './memo.ts';

      function menuThatReadsRev() {
        rev.value;
        return db.spaces.peekSize;
      }

      export const GoodSpaces = memo(function GoodSpaces({ id }: { id: string }) {
        spacesRev.value;
        return <span>{db.spaces.peek(id)}</span>;
      });

      export const GoodSpacesViaPlaces = memo(function GoodSpacesViaPlaces({ id }: { id: string }) {
        placesRev.value;
        return <span>{db.spaces.peek(id)}</span>;
      });

      export const GoodRules = memo(function GoodRules() {
        rulesRev.value;
        return <span>{db.rules.length}</span>;
      });

      export const GoodGlobalRules = memo(function GoodGlobalRules() {
        globalRulesRev.value;
        return <span>{db.rules.length}</span>;
      });

      export const GoodAccounts = memo(function GoodAccounts({ id }: { id: string }) {
        accountsRev.value;
        return <span>{db.accounts.peek(id)}</span>;
      });

      export const GoodAccountsAndRulesViaPlaces = memo(function GoodAccountsAndRulesViaPlaces({ id }: { id: string }) {
        placesRev.value;
        return <span>{db.accounts.peek(id)}{db.rules.length}</span>;
      });

      export const GoodIdentities = memo(function GoodIdentities({ id }: { id: string }) {
        identitiesRev.value;
        return <span>{db.identities.peek(id)}</span>;
      });

      // useMenu callback runs lazily on context menu, so its rev.value does not mask missing render subscriptions.
      export const MenuDoesNotMask = memo(function MenuDoesNotMask({ id }: { id: string }) {
        identitiesRev.value;
        useMenu(() => menuThatReadsRev());
        return <span>{db.spaces.peek(id)}</span>;
      });
    `);
    expect(res.found).toEqual(['Test.tsx MenuDoesNotMask']);
  });
});

test('key, structure and iteration reads subscribe without a manual revision', () => {
  const res = runCheck(`
    import { db } from './state.ts';
    import { createClientStore } from './client/store.ts';
    import { memo } from './memo.ts';
    const { quoted } = createClientStore();
    function name() { return db.identities.get('a'); }
    export const Row = memo(() => {
      db.spaces.forEach(() => {});
      return <span>{name()}{db.persons.has('b')}{db['accounts'].size}{db.conversations.keys()}
        {db.spaces.values()}{quoted.entries()}{quoted.get('q')}{[...db.accounts]}</span>;
    });
  `);
  expect(res.problems).toEqual([]);
});

test('a tracked read makes a component skippable and covers only that read', () => {
  const res = runCheck(`
    import { db } from './state.ts';
    import { createClientStore } from './client/store.ts';
    import { memo } from './memo.ts';
    import { accountsRev, timelineRev } from './versions.ts';
    const { quoted, timelines } = createClientStore();
    function lookup() { return db.identities.get('a'); }
    export function Mixed() { return <span>{lookup()}{db.identities.peek('b')}</span>; }
    export function Plain() { return <span>{quoted.get('q')}{timelines.get('t')}</span>; }
    export const Quote = memo(() => <span>{quoted.peek('q')}</span>);
    export const Read = memo(() => <span>{db.spaces.peekHas('s')}</span>);
    export const Rules = memo(() => <span>{db.spaces.size}{db.rules.length}</span>);
    export const Folders = memo(() => <span>{accountsRev.value}{db.folders.length}</span>);
    export const Prefs = memo(() => <span>{accountsRev.value}{db.placePrefs.get('p')}</span>);
    export const Mail = memo(() => <span>{accountsRev.value}{db.mail.threads.size}</span>);
    export const Timeline = memo(() => <span>{accountsRev.value}{timelines.size}</span>);
    export const Good = memo(() => <span>{timelineRev('t').value}{timelines.get('t')}{quoted.get('q')}</span>);
  `);
  expect(res.found.sort()).toEqual(['Folders', 'Mail', 'Mixed', 'Plain', 'Prefs', 'Quote', 'Read', 'Rules', 'Timeline'].map((n) => 'Test.tsx ' + n));
});
