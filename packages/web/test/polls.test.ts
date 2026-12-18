import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { asked, hub, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { endPoll, pin } = await import('../src/polls.ts');

const message = { id: 'msg_1', nativeId: 'post', conversationId: 'cnv_1', seenVia: ['account'] } as P.MessageView;
afterEach(resetStateMock);

test('ending a poll, pinning and unpinning stay quiet on success', async () => {
  hub.answer = async () => ({});
  await endPoll(message);
  await pin(message, false);
  await pin(message, true);
  expect(asked).toEqual(['/api/messages/msg_1/end-poll', '/api/conversations/cnv_1/about', '/api/conversations/cnv_1/about']);
  expect(toasted).toHaveLength(0);
});

test('a failed poll or pin change still says what went wrong', async () => {
  hub.answer = async () => {
    throw new Error('Offline');
  };
  await endPoll(message);
  await pin(message, false);
  await pin(message, true);
  expect(toasted).toEqual(['Could not end the poll', 'Could not pin it', 'Could not unpin it'].map((title) => ({ kind: 'error', title, body: 'Offline' })));
});
