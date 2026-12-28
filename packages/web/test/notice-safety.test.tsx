import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, db, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
const { FocusedSafety } = await import('../src/ui/SignalPeople.tsx');

afterEach(resetStateMock);

test('a missing profile after a trust change offers a read-only reload', async () => {
  const dom = createDom();
  try {
    const scope = { accountId: 'one', conversationId: 'chat', peer: 'peer' };
    db.accounts.set('one', { id: 'one', network: 'signal', status: 'online', capabilities: ['safetyNumbers'] } as P.AccountView);
    db.conversations.set('chat', {
      id: 'chat', network: 'signal', shape: 'direct', participantIds: ['peer'], vantages: [{ accountId: 'one' }],
    } as P.ConversationView);
    const path = '/api/identities/peer/safety';
    const read = path + '?accountId=one&conversationId=chat';
    const view = { identityId: 'peer', accountId: 'one', network: 'signal' };
    answers.set(read, () => ({ ...view, safety: { digits: '12345', trust: 'verified' } }));
    answers.set(path, opts => {
      expect(opts?.method).toBe('POST');
      return view;
    });
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    const button = () => dom.container.querySelector('button')!;
    expect(button().textContent).toContain('Clear verification');
    button().click();
    await dom.flush();
    expect(dom.container.textContent).toContain('could not be loaded');
    expect(button().textContent).toBe('Reload safety number');
    expect(toasted).toEqual([]);
    answers.set(read, () => ({ ...view, safety: { digits: '12345', trust: 'unverified' } }));
    button().click();
    await dom.flush();
    expect(dom.container.textContent).toContain('Not verified');
    expect(asked).toEqual([read, path, read]);
  } finally {
    await dom.cleanup();
  }
});
