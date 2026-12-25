import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { asked, db, hub, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
mock.module('../src/ui/mail/editor/MailEditor.tsx', () => ({
  MailEditor: ({ initial }: { initial: { markdown: string } }) => <div class="test-body">{initial.markdown}</div>,
}));
const { Composer } = await import('../src/ui/mail/ComposerCard.tsx');
const { draftState, drafts, flushDraft } = await import('../src/mail/drafts.ts');
const { editFromChat } = await import('../src/mail/chatsend.ts');
const { mailCompose } = await import('../src/ui/mail/lazy.tsx');

let dom: DomEnv;
const key = 't:thread';
const local = 'dither-chat:mail-draft:' + key;
const draft: P.MailDraft = {
  kind: 'reply', accountId: 'mail', replyTo: 'original', from: null, subject: 'Local subject', text: 'Local words',
  html: '<p>Local words</p>', to: [{ name: null, email: 'one@example.org' }], cc: [], bcc: [], files: [], forwardParts: [], quote: false,
};
const start = { draftKey: key, draft, fromChoices: [{ accountId: 'mail', email: 'me@example.org', name: null }] };
const remote = { ...draft, text: 'Other words', html: '<p>Other words</p>', subject: 'Newer subject', to: [{ name: null, email: 'two@example.org' }] };
const subject = () => dom.container.querySelector<HTMLInputElement>('#mc-subject')!;
const send = () => dom.container.querySelector<HTMLButtonElement>('.mc-send')!;
const typeSubject = (text: string) => {
  subject().value = text;
  subject().dispatchEvent(new Event('input', { bubbles: true }));
};
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  phoneMock().phone.value = true;
  drafts.value = [];
  draftState.value = {};
  db.mail.accounts.set('mail', { id: 'mail', level: 'write', address: 'me@example.org', send: { ok: true } } as P.MailAccountView);
  localStorage.setItem(local, JSON.stringify({ draft, at: 10 }));
});
afterEach(async () => {
  await dom.cleanup();
});

async function open(subjectText = 'Local subject') {
  const check = Promise.withResolvers<typeof start>();
  const read = Promise.withResolvers<{ drafts: P.MailDraftView[] }>();
  hub.answer = (path) => path.startsWith('/api/mail/compose?') ? check.promise : read.promise;
  await dom.mount(<Composer open={{ seq: 1, kind: 'reply', draftKey: key, threadId: 'thread' }} />);
  expect(subject().value).toBe(subjectText);
  expect(send().disabled).toBe(true);
  expect(asked.filter((p) => p.startsWith('/api/mail/compose?'))).toHaveLength(1);
  expect(asked.filter((p) => p.startsWith('/api/mail/drafts?'))).toHaveLength(1);
  return { check, read };
}

test('a local draft waits for the chat to commit the handoff and leaves the chat box alone', async () => {
  const result = await editFromChat({ place: 'room', threadId: 'thread', text: 'Still in the box' });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.moved).toBe(false);
  expect(typeof result.open).toBe('function');
  expect(mailCompose.peek()).toBeNull();
  expect(asked).toEqual([]);
});

test('a local mail draft opens before either read, then untouched content follows the newer hub draft without autosave', async () => {
  const { check, read } = await open();
  read.resolve({ drafts: [{ draft: remote, key, updatedAt: 20 }] });
  await dom.flush();
  expect(send().disabled).toBe(true);
  check.resolve(start);
  await dom.flush();
  expect(subject().value).toBe(remote.subject);
  expect(dom.container.querySelector('.test-body')?.textContent).toBe(remote.text);
  expect(dom.container.textContent).toContain('two@example.org');
  expect(send().disabled).toBe(false);
  expect(localStorage.getItem(local)).toBeNull();
  await flushDraft(key);
  expect(asked.some((path) => path.startsWith('/api/mail/drafts/'))).toBe(false);
});

test('typing during refresh stays local until the user chooses between conflicting drafts', async () => {
  const { check, read } = await open();
  typeSubject('Still typing');
  await dom.flush();
  await flushDraft(key);
  expect(JSON.parse(localStorage.getItem(local)!).draft.subject).toBe('Still typing');
  check.resolve(start);
  read.resolve({ drafts: [{ draft: remote, key, updatedAt: 20 }] });
  await dom.flush();
  expect(subject().value).toBe('Still typing');
  expect(send().disabled).toBe(true);
  await flushDraft(key);
  expect(asked.some((path) => path.startsWith('/api/mail/drafts/'))).toBe(false);
  const choose = [...dom.container.querySelectorAll('button')].find((b) => b.textContent === 'Keep my changes')!;
  choose.click();
  await dom.flush();
  expect(send().disabled).toBe(false);
  expect(subject().value).toBe('Still typing');
  await flushDraft(key);
  expect(asked.filter((path) => path.startsWith('/api/mail/drafts/'))).toHaveLength(1);
});

test('a mismatched reply thread cannot unlock Send or replace the draft', async () => {
  const { check, read } = await open();
  read.resolve({ drafts: [] });
  check.resolve({ ...start, draftKey: 't:another' });
  await dom.flush();
  expect(send().disabled).toBe(true);
  expect(subject().value).toBe('Local subject');
  expect(dom.container.textContent).toContain('Could not check this draft');
});

test('closing before the check preserves the version typing began on, even across a reload', async () => {
  localStorage.setItem(local, JSON.stringify({ draft: { ...draft, subject: 'Unverified words' }, at: 30, baseAt: 10 }));
  const { check, read } = await open('Unverified words');
  check.resolve(start);
  read.resolve({ drafts: [{ draft: remote, key, updatedAt: 20 }] });
  await dom.flush();
  expect(send().disabled).toBe(true);
  expect(subject().value).toBe('Unverified words');
  const keep = [...dom.container.querySelectorAll('button')].find((b) => b.textContent === 'Keep my changes')!;
  keep.click();
  await dom.flush();
  await flushDraft(key);
  expect(asked.filter((path) => path.startsWith('/api/mail/drafts/'))).toHaveLength(1);
});
