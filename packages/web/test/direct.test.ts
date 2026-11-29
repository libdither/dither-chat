import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { directNote, openers, openersTo } from '../src/direct.ts';

const acc = (id: string, network: P.Network, status: P.AccountStatus, capabilities: P.Capability[]) => ({ id, network, status, capabilities }) as P.AccountView;

test('only connected accounts that advertise it can start a conversation, so nothing else gets a button', () => {
  const all = [acc('a', 'matrix', 'online', ['send', 'openDirect']), acc('b', 'matrix', 'online', ['send']), acc('c', 'matrix', 'offline', ['openDirect']), acc('d', 'signal', 'online', ['openDirect'])];
  expect(openers(all, 'matrix').map((a) => a.id)).toEqual(['a']);
  expect(openers(all, 'discord')).toEqual([]);
});

test('Signal says plainly that nothing happens until the first message', () => {
  expect(directNote('signal', 'Ann')).toContain('sees nothing until you send your first message');
  expect(directNote('matrix', 'Ann')).toContain('not end-to-end encrypted');
});

test('one of your accounts is messaged from another of yours, never from itself', () => {
  const own = (id: string, network: P.Network, self: string) => ({ ...acc(id, network, 'online', ['send', 'openDirect']), selfIdentityId: self }) as P.AccountView;
  const all = [own('main', 'discord', 'idn_main'), own('alt', 'discord', 'idn_alt'), own('sig', 'signal', 'idn_sig')];
  const natives: Record<string, string> = { idn_main: '5001', idn_alt: '5002', idn_sig: '+15550100' };
  const selfOf = (a: P.AccountView) => (a.selfIdentityId ? { nativeId: natives[a.selfIdentityId] } : undefined);
  // The alt account is offered only the main one to send from, and the other way round.
  expect(openersTo(all, 'discord', '5002', selfOf).map((a) => a.id)).toEqual(['main']);
  expect(openersTo(all, 'discord', '5001', selfOf).map((a) => a.id)).toEqual(['alt']);
  // Someone else: every account on the network.
  expect(openersTo(all, 'discord', '9009', selfOf).map((a) => a.id)).toEqual(['main', 'alt']);
  // Your only account on a network cannot message itself: no button.
  expect(openersTo(all, 'signal', '+15550100', selfOf)).toEqual([]);
});
