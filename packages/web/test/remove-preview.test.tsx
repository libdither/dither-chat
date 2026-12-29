import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { activeDialog, settleDialog } from '../src/confirm.ts';
import { touchOnly } from '../src/phone.ts';
import { flush } from '../src/versions.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { answers, asked, db, resetStateMock, selfIds, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { RemovePreview, previewEntry } = await import('../src/ui/RemovePreview.tsx');
const { reactionContext } = await import('../src/reactions.ts');

let dom: DomEnv;
let message: P.MessageView;
const button = () => dom.container.querySelector<HTMLButtonElement>('.embed-remove');
beforeEach(() => {
  dom = createDom();
  selfIds.add('me');
  db.accounts.set('mine', { id: 'mine', selfIdentityId: 'me', capabilities: ['suppressEmbeds'] } as P.AccountView);
  const conversationId = crypto.randomUUID();
  db.conversations.set(conversationId, { id: conversationId, shape: 'direct', vantages: [{ accountId: 'mine' }] } as P.ConversationView);
  message = { id: 'msg', conversationId, authorId: 'me', network: 'discord', ts: 1, embeds: [{ title: 'A' }] } as P.MessageView;
});

afterEach(async () => {
  await dom.cleanup();
  setSystemTime();
  touchOnly.value = false;
  if (activeDialog.value) settleDialog(false);
  resetStateMock();
});

test('the button removes all previews without collapsing the card or deleting the message', async () => {
  const path = '/api/messages/msg/remove-previews';
  answers.set(path, () => ({}));
  message.embeds.push({ title: 'B' });
  let folded = false;
  await dom.mount(<div onClick={() => (folded = true)}><RemovePreview m={message} /></div>);
  expect(button()?.getAttribute('aria-label')).toContain('all previews');
  button()!.click();
  expect(folded).toBe(false);
  expect(asked).toEqual([path]);
  expect(activeDialog.value).toBeNull();
});

test('touch keeps the menu action only, and the writing account must support it', async () => {
  touchOnly.value = true;
  await dom.mount(<RemovePreview m={message} />);
  expect(button()).toBeNull();
  expect(previewEntry(message)).toBeTruthy();
  db.accounts.get('mine')!.capabilities = [];
  expect(previewEntry(message)).toBe(false);
  expect(previewEntry({ ...message, authorId: 'other' })).toBe(false);
});

test('a moderator grant arriving after render reveals the button and Cancel leaves the message alone', async () => {
  const m = { ...message, authorId: 'other' };
  const path = `/api/conversations/${m.conversationId}/reaction-context?account=mine`;
  answers.set(path, () => ({ canReact: true, custom: [], moderation: { embeds: true } }));
  await dom.mount(<RemovePreview m={m} />);
  expect(button()).toBeNull();
  await reactionContext(m.conversationId);
  flush();
  await dom.flush();
  expect(button()?.getAttribute('aria-label')).toContain('moderator');
  button()!.click();
  expect(activeDialog.value?.kind).toBe('confirm');
  settleDialog(false);
  await dom.flush();
  expect(asked).toEqual([path]);
});

test('an edit needs confirmation and is unavailable after the edit window', async () => {
  const now = Date.UTC(2026, 0, 10);
  setSystemTime(now);
  const old = { ...message, network: 'signal' as const };
  expect(previewEntry(old)).toBe(false);
  const recent = { ...old, ts: now };
  await dom.mount(<RemovePreview m={recent} />);
  button()!.click();
  expect(activeDialog.value?.body).toContain('as an edit');
  expect(asked).toEqual([]);
  settleDialog(false);
  await dom.flush();
  expect(asked).toEqual([]);
});
