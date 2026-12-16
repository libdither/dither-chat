/**
 * Boot safety, theme cache serialization, and mail composer structural equality tests:
 * - src/prefs.ts: corrupt/non-object localStorage prefs guard & crypto tempId generation
 * - src/ui/Themes.tsx + index.html: theme cache stores only theme tokens (never transient layout vars)
 * - src/ui/mail/ComposerCard.tsx: sameDraft detects edits without JSON.stringify
 */
import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_PREFS, newTempId, parseStoredPrefs } from '../src/prefs.ts';
import { themeById, tokens } from '../src/themes.ts';
import { phoneMock } from './fixtures/phone.ts';
import { stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
const { applyTheme } = await import('../src/ui/Themes.tsx');
const { sameDraft } = await import('../src/ui/mail/ComposerCard.tsx');

test('parseStoredPrefs recovers from corrupt or non-object localStorage and migrates legacy inboxFilter', () => {
  expect(parseStoredPrefs(null)).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('')).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('{corrupt json')).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('null')).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('42')).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('"hello"')).toEqual(DEFAULT_PREFS);
  expect(parseStoredPrefs('[1, 2, 3]')).toEqual(DEFAULT_PREFS);

  const valid = parseStoredPrefs(JSON.stringify({ theme: 'nord', details: true, inboxFilter: 'people' }));
  expect(valid.theme).toBe('nord');
  expect(valid.details).toBe(true);
  expect(valid.inboxFilter).toBe('direct');
});

test('newTempId prefers crypto.randomUUID and falls back safely when unavailable', () => {
  const withUuid = newTempId({
    randomUUID: () => '11111111-2222-4333-8444-555555555555',
    getRandomValues: (() => {
      throw new Error('should prefer randomUUID');
    }) as unknown as Crypto['getRandomValues'],
  });
  expect(withUuid).toBe('tmp-11111111-2222-4333-8444-555555555555');

  const withBytes = newTempId({
    getRandomValues: (<T extends ArrayBufferView>(arr: T) => {
      new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).fill(0xab);
      return arr;
    }) as Crypto['getRandomValues'],
  });
  expect(withBytes).toBe('tmp-' + 'ab'.repeat(16));

  const fallback = newTempId(null);
  expect(fallback).toMatch(/^tmp-[a-z0-9]+-[a-z0-9]+$/);
  expect(newTempId()).toMatch(/^tmp-[0-9a-f-]{36}$/);
  expect(newTempId()).not.toBe(newTempId());
});

test('applyTheme caches only theme tokens, never transient inline layout variables, and index.html restores both formats', () => {
  const realDoc = globalThis.document;
  const realLs = globalThis.localStorage;
  const realGcs = globalThis.getComputedStyle;
  const store = new Map<string, string>();
  const styleProps = new Map<string, string>([
    ['--sidebar-w', '410px'],
    ['--details-w', '360px'],
    ['--app-h', '640px'],
    ['--kb', '280px'],
  ]);
  const meta = { name: 'theme-color', content: '' };
  let cssTextAssigned = '';
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty(k: string, v: string) {
        styleProps.set(k, v);
      },
      getPropertyValue(k: string) {
        return styleProps.get(k) ?? '';
      },
      get cssText() {
        return [...styleProps.entries()].map(([k, v]) => `${k}: ${v}`).join('; ');
      },
      set cssText(v: string) {
        cssTextAssigned = v;
      },
    },
  };
  (globalThis as any).document = {
    documentElement: root,
    querySelector: () => meta,
    createElement: () => meta,
    head: { append() {} },
  };
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  (globalThis as any).getComputedStyle = () => ({ getPropertyValue: (k: string) => styleProps.get(k) ?? '' });

  try {
    const theme = themeById('nord');
    const expectedVars = tokens(theme);
    applyTheme(theme, true);

    const raw = store.get('dither-chat:theme-vars');
    expect(raw).toBeDefined();
    const cached = JSON.parse(raw!);
    expect(cached).toEqual({ id: theme.id, scheme: theme.scheme, vars: expectedVars });
    expect(cached.vars['--sidebar-w']).toBeUndefined();
    expect(cached.vars['--details-w']).toBeUndefined();
    expect(cached.vars['--app-h']).toBeUndefined();
    expect(cached.vars['--kb']).toBeUndefined();

    // Previewing a theme (keep = false) must not overwrite the cached theme.
    applyTheme(themeById('dither-light'), false);
    expect(JSON.parse(store.get('dither-chat:theme-vars')!)).toEqual({ id: theme.id, scheme: theme.scheme, vars: expectedVars });

    // Extract and run index.html's first inline <script> against both new ({ vars }) and legacy ({ css }) caches.
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const bootScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(bootScript).toBeDefined();

    styleProps.clear();
    root.dataset = {};
    meta.content = '';
    new Function(bootScript!)();
    expect(root.dataset.theme).toBe('dark');
    expect(root.dataset.themeId).toBe(theme.id);
    expect(styleProps.get('--bg')).toBe(expectedVars['--bg']);
    expect(styleProps.get('--titlebar')).toBe(expectedVars['--titlebar']);
    expect(meta.content).toBe(expectedVars['--titlebar']);
    expect(cssTextAssigned).toBe('');

    // Legacy string css format stays supported on first reload after upgrade.
    store.set('dither-chat:theme-vars', JSON.stringify({ scheme: 'light', css: '--bg: #fff; --titlebar: #1a1d26' }));
    styleProps.set('--titlebar', '#1a1d26');
    root.dataset = {};
    new Function(bootScript!)();
    expect(root.dataset.theme).toBe('light');
    expect(cssTextAssigned).toBe('--bg: #fff; --titlebar: #1a1d26');
    expect(meta.content).toBe('#1a1d26');
  } finally {
    (globalThis as any).document = realDoc;
    (globalThis as any).localStorage = realLs;
    (globalThis as any).getComputedStyle = realGcs;
  }
});

test('sameDraft compares MailDraft fields structurally without calling JSON.stringify', () => {
  const bigHtml = `<img src="data:image/png;base64,${'A'.repeat(200_000)}" />`;
  const base: any = {
    accountId: 'acc_1',
    kind: 'reply',
    replyTo: 'mml_1',
    from: 'me@example.com',
    to: [{ name: 'Alex', email: 'alex@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Re: Status',
    text: 'Hello',
    html: bigHtml,
    quote: true,
    files: [{ uploadId: 'upl_1', name: 'notes.txt', mime: 'text/plain', size: 12 }],
    forwardParts: [],
    pictures: 'link',
    linkCanTell: false,
    plainOnly: false,
  };
  const clone = {
    ...base,
    to: [{ name: 'Alex', email: 'alex@example.com' }],
    files: [{ uploadId: 'upl_1', name: 'notes.txt', mime: 'text/plain', size: 12 }],
  };
  const realStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = ((...a: unknown[]) => {
    stringifyCalls++;
    return (realStringify as (...x: unknown[]) => string)(...a);
  }) as typeof JSON.stringify;

  try {
    expect(sameDraft(base, base)).toBe(true);
    expect(sameDraft(base, clone)).toBe(true);
    expect(sameDraft(null, null)).toBe(true);
    expect(sameDraft(base, null)).toBe(false);
    expect(sameDraft(base, { ...clone, subject: 'Re: Updated' })).toBe(false);
    expect(sameDraft(base, { ...clone, text: 'Hello!' })).toBe(false);
    expect(sameDraft(base, { ...clone, html: bigHtml + '!' })).toBe(false);
    expect(sameDraft(base, { ...clone, to: [{ name: 'Alex', email: 'other@example.com' }] })).toBe(false);
    expect(sameDraft(base, { ...clone, files: [] })).toBe(false);
    expect(sameDraft(base, { ...clone, pictures: 'embed' })).toBe(false);
    expect(sameDraft(base, { ...clone, plainOnly: true })).toBe(false);
    expect(stringifyCalls).toBe(0);
  } finally {
    JSON.stringify = realStringify;
  }
});
