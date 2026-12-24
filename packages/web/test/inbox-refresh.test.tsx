import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MailAccountView, MailboxView } from '@dither-chat/protocol';
import { phone } from '../src/phone.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, asked, db, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

const refresh = mock(async (_mode: string) => {});
mock.module('../src/state.ts', () => ({ ...stateMock(), refresh }));
const { InboxRefresh } = await import('../src/ui/InboxRefresh.tsx');

let dom: DomEnv;
const path = '/api/mail/refresh';
const button = () => dom.container.querySelector('button')!;

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  refresh.mockClear();
  for (const [id, kind] of [['one', 'imap'], ['two', 'proton'], ['three', 'proton']]) {
    db.mail.accounts.set(id, { id, label: id, kind, level: 'read', online: true } as MailAccountView);
  }
  db.mail.mailboxes.set('mbx_in', { id: 'mbx_in', accountId: 'two' } as MailboxView);
});

afterEach(async () => {
  await dom.cleanup();
  phone.value = false;
  resetStateMock();
});

test('the desktop inbox checks chats and all mail once, even across a double click, and keeps keyboard focus', async () => {
  const check = Promise.withResolvers<void>();
  const methods: string[] = [];
  answers.set(path, (opts) => {
    methods.push(opts!.method!);
    return check.promise;
  });
  await dom.mount(<InboxRefresh mailOnly={false} />);
  const b = button();
  b.focus();
  b.click();
  b.click();
  await dom.flush();
  expect(b.getAttribute('aria-busy')).toBe('true');
  expect(refresh.mock.calls).toEqual([['changes']]);
  expect(methods).toEqual(['POST']);
  check.resolve();
  await dom.flush();
  expect(b.getAttribute('aria-busy')).toBe('false');
  expect(dom.document.activeElement).toBe(b);
  b.click();
  await dom.flush();
  expect(methods).toEqual(['POST', 'POST']);
  expect(toasted).toHaveLength(0);
});

test('mail checks follow the selected account, mailbox, search and platform without resetting the list', async () => {
  for (const id of ['one', 'two', 'three']) answers.set(`${path}/${id}`, () => ({}));
  for (const list of ['v:all:one', 'mb:mbx_in', 's:in:sent account:three ticket', 'v:updates:k.proton']) {
    await dom.mount(<InboxRefresh mailOnly list={list} />);
    button().click();
    await dom.flush();
  }
  expect(asked).toEqual(['one', 'two', 'three', 'two', 'three'].map((id) => `${path}/${id}`));
  expect(refresh).not.toHaveBeenCalled();
  expect(toasted).toHaveLength(0);
});

test('a failed check waits for the other account and never expands a missing or offline scope to all mail', async () => {
  const pending = Promise.withResolvers<void>();
  answers.set(`${path}/two`, () => { throw new Error('offline'); });
  answers.set(`${path}/three`, () => pending.promise);
  await dom.mount(<InboxRefresh mailOnly list="v:all:k.proton" />);
  button().click();
  await dom.flush();
  await dom.rerender(<InboxRefresh mailOnly list="v:all:three" />);
  button().click();
  expect(asked).toEqual([`${path}/two`, `${path}/three`]);
  pending.resolve();
  await dom.flush();
  expect(toasted.map((t) => t.body)).toEqual(['offline']);
  expect(button().getAttribute('aria-busy')).toBe('false');
  db.mail.accounts.get('one')!.online = false;
  for (const list of ['mb:mbx_gone', 'v:all:gone', 'v:all:one']) {
    await dom.rerender(<InboxRefresh mailOnly list={list} />);
    expect(button()).toBeNull();
  }
});

test('the desktop inbox works without mail, and the phone keeps its pull gesture', async () => {
  db.mail.accounts.clear();
  await dom.mount(<InboxRefresh mailOnly={false} />);
  button().click();
  await dom.flush();
  expect(refresh.mock.calls).toEqual([['changes']]);
  expect(asked).toEqual([]);
  phone.value = true;
  await dom.flush();
  expect(button()).toBeNull();
});
