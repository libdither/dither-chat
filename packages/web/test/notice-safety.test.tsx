import { afterEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { activeDialog, settleDialog } from '../src/confirm.ts';
import { createDom } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, db, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
const { FocusedSafety } = await import('../src/ui/SignalPeople.tsx');

afterEach(resetStateMock);

function setup() {
  const scope = { accountId: 'one', conversationId: 'chat', peer: 'peer' };
  db.accounts.set('one', { id: 'one', network: 'signal', status: 'online', capabilities: ['safetyNumbers'] } as P.AccountView);
  db.conversations.set('chat', {
    id: 'chat', network: 'signal', shape: 'direct', participantIds: ['peer'], vantages: [{ accountId: 'one' }],
  } as P.ConversationView);
  const path = '/api/identities/peer/safety';
  const read = path + '?accountId=one&conversationId=chat';
  const view = { identityId: 'peer', accountId: 'one', network: 'signal' };
  return { scope, path, read, view };
}

for (const rejected of [false, true]) test('a trust change offers a read-only reload after ' +
  (rejected ? 'the digits changed' : 'a missing profile'), async () => {
  const dom = createDom();
  try {
    const { scope, path, read, view } = setup();
    answers.set(read, () => ({ ...view, safety: { digits: '12345', trust: rejected ? 'unverified' : 'verified' } }));
    answers.set(path, opts => {
      expect(opts?.method).toBe('POST');
      if (rejected) throw new Error('These digits changed.');
      safetyEvent('cleared');
      return view;
    });
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    const button = () => dom.container.querySelector('button')!;
    expect(button().textContent).toContain(rejected ? 'Mark as verified' : 'Clear verification');
    button().click();
    if (rejected) {
      expect(activeDialog.value?.kind).toBe('confirm');
      settleDialog(true);
    }
    await dom.flush();
    expect(dom.container.textContent).toContain(rejected ? 'These digits changed.' : 'could not be loaded');
    expect(dom.container.querySelector('.pf-safety-digits')).toBeNull();
    expect(button().textContent).toBe('Reload safety number');
    expect(toasted).toEqual([]);
    answers.set(read, () => ({ ...view, safety: { digits: '54321', trust: 'unverified' } }));
    button().click();
    await dom.flush();
    expect(dom.container.textContent).toContain('Not verified');
    expect(dom.container.textContent).toContain('54321');
    expect(asked).toEqual([read, path, read]);
  } finally {
    await dom.cleanup();
  }
});

function safetyEvent(event: 'changed' | 'verified' | 'cleared', account = 'one', conversationId = 'chat', peer = 'peer') {
  const message = {
    network: 'signal', kind: 'system', conversationId, seenVia: [account],
    system: [{ account, event: { v: 1, items: [{ kind: 'safety', event, peer }] } }],
  } as P.MessageView;
  for (const hook of stateMock().eventHooks) hook({ t: 'message', live: true, identities: [], message });
}

test('only a matching safety change retires the open number and confirmation, and catch-up also refreshes it', async () => {
  const dom = createDom();
  const { freshHooks } = stateMock();
  const existing = new Set(freshHooks);
  const { scope, read, view } = setup();
  try {
    answers.set(read, () => ({ ...view, safety: { digits: '12345', trust: 'verified' } }));
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    safetyEvent('changed', 'two');
    safetyEvent('changed', 'one', 'other');
    safetyEvent('changed', 'one', 'chat', 'other');
    await dom.flush();
    expect(dom.container.textContent).toContain('Verified');
    expect(asked).toEqual([read]);
    const next = Promise.withResolvers<unknown>();
    answers.set(read, () => next.promise);
    safetyEvent('changed');
    await dom.flush();
    expect(dom.container.querySelector('.pf-safety-digits')).toBeNull();
    expect(dom.container.textContent).not.toContain('Verified');
    next.resolve({ ...view, safety: { digits: '54321', trust: 'unverified' } });
    await dom.flush();
    expect(dom.container.textContent).toContain('54321');
    expect(dom.container.textContent).toContain('Not verified');
    dom.container.querySelector('button')!.click();
    expect(activeDialog.value?.kind).toBe('confirm');
    const late = Promise.withResolvers<unknown>();
    answers.set(read, () => late.promise);
    safetyEvent('changed');
    await dom.flush();
    expect(activeDialog.value).toBeNull();
    answers.set(read, () => ({ ...view, safety: { digits: '67890', trust: 'unverified' } }));
    for (const afterSync of freshHooks) if (!existing.has(afterSync)) afterSync();
    await dom.flush();
    late.resolve({ ...view, safety: { digits: '12345', trust: 'verified' } });
    await dom.flush();
    expect(dom.container.textContent).toContain('67890');
    expect(asked).toEqual([read, read, read, read]);
  } finally {
    await dom.cleanup();
  }
  safetyEvent('changed');
  expect(asked).toHaveLength(4);
  expect(freshHooks.size).toBe(existing.size);
});

test('a late verification response cannot restore an obsolete number or announce success', async () => {
  const dom = createDom();
  const { scope, path, read, view } = setup();
  try {
    const pending = Promise.withResolvers<unknown>();
    answers.set(read, () => ({ ...view, safety: { digits: '12345', trust: 'unverified' } }));
    answers.set(path, () => pending.promise);
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    dom.container.querySelector('button')!.click();
    settleDialog(true);
    await dom.flush();
    expect(asked).toEqual([read, path]);
    answers.set(read, () => ({ ...view, safety: { digits: '54321', trust: 'unverified' } }));
    safetyEvent('changed');
    await dom.flush();
    pending.resolve({ ...view, safety: { digits: '12345', trust: 'verified' } });
    await dom.flush();
    expect(dom.container.textContent).toContain('54321');
    expect(dom.container.textContent).toContain('Not verified');
    expect(toasted).toEqual([]);
    expect(asked).toEqual([read, path, read]);
  } finally {
    await dom.cleanup();
  }
});

for (const action of ['verified', 'cleared'] as const) test('a live ' + action + ' echo respects the pending action and the returned profile', async () => {
  const dom = createDom();
  const { scope, path, read, view } = setup();
  const verify = action === 'verified';
  const profile = (verified: boolean) => ({ ...view, safety: { digits: '12345', trust: verified ? 'verified' : 'unverified' } });
  try {
    const response = Promise.withResolvers<unknown>();
    answers.set(read, () => profile(!verify));
    answers.set(path, () => response.promise);
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    dom.container.querySelector('button')!.click();
    if (verify) settleDialog(true);
    await dom.flush();
    safetyEvent(action);
    await dom.flush();
    expect(dom.container.textContent).toContain('12345');
    expect(asked).toEqual([read, path]);
    response.resolve(profile(verify));
    await dom.flush();
    safetyEvent(action);
    await dom.flush();
    expect(dom.container.textContent).toContain(verify ? 'Verified' : 'Not verified');
    expect(toasted.map(t => t.title)).toEqual([verify ? 'Marked verified' : 'Verification cleared']);
    expect(asked).toEqual([read, path]);
    // A subsequent change from another tab should still refresh the displayed trust.
    safetyEvent(verify ? 'cleared' : 'verified');
    await dom.flush();
    expect(dom.container.textContent).toContain(verify ? 'Not verified' : 'Verified');
    expect(asked).toEqual([read, path, read]);
  } finally {
    await dom.cleanup();
  }
});

for (const verify of [true, false]) test('a concurrent ' + (verify ? 'clear' : 'verification') + ' overrides an older pending response', async () => {
  const dom = createDom();
  const { scope, path, read, view } = setup();
  const profile = (verified: boolean) => ({ ...view, safety: { digits: '12345', trust: verified ? 'verified' : 'unverified' } });
  try {
    const response = Promise.withResolvers<unknown>();
    answers.set(read, () => profile(!verify));
    answers.set(path, () => response.promise);
    await dom.mount(<FocusedSafety scope={scope} name="Robin" />);
    dom.container.querySelector('button')!.click();
    if (verify) settleDialog(true);
    await dom.flush();
    safetyEvent(verify ? 'verified' : 'cleared');
    safetyEvent(verify ? 'cleared' : 'verified');
    await dom.flush();
    expect(asked).toEqual([read, path]);
    const latest = Promise.withResolvers<unknown>();
    answers.set(read, () => latest.promise);
    response.resolve(profile(verify));
    await dom.flush();
    expect(asked).toEqual([read, path, read]);
    expect(dom.container.querySelector('.pf-safety-digits')).toBeNull();
    expect(toasted).toEqual([]);
    latest.resolve(profile(!verify));
    await dom.flush();
    expect(dom.container.textContent).toContain(verify ? 'Not verified' : 'Verified');
    expect(asked).toEqual([read, path, read]);
  } finally {
    await dom.cleanup();
  }
});
