import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { holdTimers } from './fixtures/pollTimers.ts';
import { answers, asked, connected, db, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { reactionContext, recommendationKeys, pickerFor } = await import('../src/reactions.ts');
const { InsertPicker, ReactionLayer } = await import('../src/ui/Reactions.tsx');

const usage = (key: string): P.ReactionUsage => ({ key, count: 1, network: 'discord' });
const onMessage = (key: string): P.ReactionView => ({ key, count: 1, style: 'normal', identityIds: [] });

test('skip displayed keys before taking 20 distinct frequent emoji across networks', () => {
  const quick = ['👍', '😂', '😢', '🔥', '✨'];
  const more = [...'💚🏡⚡🎊🌟🍕🥝👋🥰🚀👏🙂😃🦉🐈🐐🐶🦋💡🌻🍓'];
  const history = [...quick, '😎', 'text', 'mxc://example/pack', 'party:7', '🎉', '🎉', '👩🏽‍💻', '🇫🇷', '1️⃣', ...more].map(usage);
  history[10].network = 'signal';
  expect(recommendationKeys(history, quick, [onMessage('😎')])).toEqual(['🎉', '👩🏽‍💻', '🇫🇷', '1️⃣', ...more.slice(0, 16)]);
  expect(recommendationKeys(history, quick.slice(0, 4), [onMessage('😎')])[0]).toBe('✨');
});

let dom: DomEnv;
beforeEach(() => {
  dom = createDom();
  resetStateMock();
  connected.value = true;
  db.reactionUsage = ['👍', '🎉', '👋', '😂'].map(usage);
});
afterEach(async () => {
  await dom.cleanup();
  pickerFor.value = null;
  resetStateMock();
});

const open = (id: string, reactions = [onMessage('🎉')]) => {
  const message = { id, network: 'discord', conversationId: id, reactions } as P.MessageView;
  answers.set('/api/conversations/' + id + '/reaction-context', () => ({ canReact: true, custom: [] }));
  pickerFor.value = { message, anchor: null, quick: ['👍'] };
};
const keys = (section = 'recommended') => [...dom.container.querySelectorAll('[data-sec="' + section + '"] .ep-emoji')].map((e) => e.textContent);

test('reserve the exact rows, then show the ranked choices once without repeating them in frequent', async () => {
  using deadline = holdTimers(400);
  const pending = Promise.withResolvers<string[]>();
  open('rank');
  const path = '/api/messages/rank/reaction-order';
  let body: unknown;
  answers.set(path, (opts) => {
    body = opts?.body;
    return pending.promise;
  });
  await dom.mount(<ReactionLayer />);
  expect(body).toEqual({ keys: ['👋', '😂'] });
  expect(dom.container.querySelectorAll('.ep-pending').length).toBe(2);
  expect(keys()).toEqual([]);
  expect(keys('here')).toEqual(['🎉']);
  expect(keys('frequent')).toEqual(['👍', '🎉']);
  db.reactionUsage.unshift(usage('🎈'));
  pending.resolve(['😂', '👋']);
  await dom.flush();
  expect(keys()).toEqual(['😂', '👋']);
  expect(keys('frequent')).toEqual(['👍', '🎉']);
  expect(asked.filter((p) => p === path)).toHaveLength(1);
  expect(deadline.pending()).toEqual([]);
});

test('a stale answer cannot replace the next message’s suggestions, which fall back on failure', async () => {
  using deadline = holdTimers(400);
  const pending = Promise.withResolvers<string[]>();
  answers.set('/api/messages/old/reaction-order', () => pending.promise);
  open('old');
  await dom.mount(<ReactionLayer />);
  expect(dom.container.querySelectorAll('.ep-pending').length).toBe(2);
  open('next', [onMessage('👋')]);
  await dom.flush();
  expect(keys()).toEqual(['🎉', '😂']);
  expect(deadline.pending()).toEqual([]);
  pending.resolve(['😂', '👋']);
  await dom.flush();
  expect(keys()).toEqual(['🎉', '😂']);
});

test('offline does not wait, and a full message only offers its current reactions', async () => {
  connected.value = false;
  open('offline');
  await dom.mount(<ReactionLayer />);
  expect(keys()).toEqual(['👋', '😂']);
  connected.value = true;
  open('full', Array.from({ length: 20 }, (_, i) => onMessage('custom:' + i)));
  await dom.flush();
  expect(keys('here')).toHaveLength(20);
  expect(keys()).toEqual([]);
  expect(asked.some((p) => p.endsWith('/reaction-order'))).toBe(false);
});

test('the composer and a conversation restricted to existing reactions never ask for suggestions', async () => {
  open('restricted');
  answers.set('/api/conversations/restricted/reaction-context', () => ({ canReact: true, existingOnly: true, custom: [] }));
  await reactionContext('restricted');
  await dom.mount(<ReactionLayer />);
  expect(keys('here')).toEqual(['🎉']);
  expect(keys()).toEqual([]);
  await dom.rerender(<InsertPicker conversationId="compose" network="discord" anchor={null} onInsert={() => {}} onClose={() => {}} />);
  expect(keys('frequent')).toEqual(['👍', '🎉', '👋', '😂']);
  expect(keys()).toEqual([]);
  expect(asked.some((p) => p.endsWith('/reaction-order'))).toBe(false);
});

test('the deadline locks in frequency order even if the hub eventually answers', async () => {
  using deadline = holdTimers(400);
  const pending = Promise.withResolvers<string[]>();
  answers.set('/api/messages/slow/reaction-order', () => pending.promise);
  open('slow');
  await dom.mount(<ReactionLayer />);
  deadline.fire(400);
  await dom.flush();
  expect(keys()).toEqual(['👋', '😂']);
  pending.resolve(['😂', '👋']);
  await dom.flush();
  expect(keys()).toEqual(['👋', '😂']);
});
