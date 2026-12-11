/**
 * MailSidebar account picker menu items (ui/mail/MailSidebar.tsx): "All accounts" is checked only when
 * scoped === '*', never when a platform scope (e.g. 'k.proton') is active.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { phoneMock } from './fixtures/phone.ts';
import { resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

// Filing.tsx (imported transitively by ThreadList) reads globalThis.innerWidth at module load time.
const hadInnerWidth = Object.prototype.hasOwnProperty.call(globalThis, 'innerWidth');
const prevInnerWidth = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth');
if (!hadInnerWidth) Object.defineProperty(globalThis, 'innerWidth', { value: 1280, configurable: true, writable: true });
const { accountMenuItems } = await import('../src/ui/mail/MailSidebar.tsx');
if (!hadInnerWidth) delete (globalThis as Record<string, unknown>).innerWidth;
else if (prevInnerWidth) Object.defineProperty(globalThis, 'innerWidth', prevInnerWidth);

const ACCOUNTS: P.MailAccountView[] = [
  {
    id: 'macc_1',
    kind: 'imap',
    label: 'Personal',
    address: 'alice@example.com',
    color: '#4f86f7',
    status: 'online',
    problem: null,
    managedUrl: null,
  } as unknown as P.MailAccountView,
  {
    id: 'macc_2',
    kind: 'proton',
    label: 'Work',
    address: 'alice@proton.example',
    color: '#7c5cff',
    status: 'online',
    problem: null,
    managedUrl: null,
  } as unknown as P.MailAccountView,
];

type RadioEntry = { label: string; checked?: boolean; radio?: boolean; run: () => void };
const radiosOf = (items: ReturnType<typeof accountMenuItems>): RadioEntry[] =>
  items.filter((it): it is RadioEntry => 'radio' in it && !!it.radio);

beforeEach(() => {
  resetStateMock();
});

afterEach(() => {
  resetStateMock();
});

test('accountMenuItems checks "All accounts" only when scoped is "*"', () => {
  const picked: string[] = [];
  const radios = radiosOf(accountMenuItems(ACCOUNTS, '*', new Map(), (a) => picked.push(a)));
  expect(radios.map((r) => [r.label, r.checked])).toEqual([
    ['All accounts', true],
    ['alice@example.com', false],
    ['alice@proton.example', false],
  ]);
  radios[0]!.run();
  radios[2]!.run();
  expect(picked).toEqual(['*', 'macc_2']);
});

test('accountMenuItems does not check "All accounts" when scoped to a platform (k.*)', () => {
  const radios = radiosOf(accountMenuItems(ACCOUNTS, 'k.proton', new Map(), () => {}));
  expect(radios.map((r) => [r.label, r.checked])).toEqual([
    ['All accounts', false],
    ['alice@example.com', false],
    ['alice@proton.example', false],
  ]);
});

test('accountMenuItems checks only the matching account when scoped to an account id', () => {
  const radios = radiosOf(accountMenuItems(ACCOUNTS, 'macc_2', new Map(), () => {}));
  expect(radios.map((r) => [r.label, r.checked])).toEqual([
    ['All accounts', false],
    ['alice@example.com', false],
    ['alice@proton.example', true],
  ]);
});
