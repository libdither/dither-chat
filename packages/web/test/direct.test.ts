import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { directNote, openers, openersTo, startableIdentities } from '../src/direct.ts';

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

test('startableIdentities keeps one reachable identity per network and skips posts-only or unopenable networks', () => {
  const own = (id: string, network: P.Network, status: P.AccountStatus, self: string) =>
    ({ ...acc(id, network, status, ['send', 'openDirect']), selfIdentityId: self }) as P.AccountView;
  const accounts = [
    own('dc', 'discord', 'online', 'idn_me_dc'),
    own('mx', 'matrix', 'online', 'idn_me_mx'),
    own('tg', 'telegram', 'offline', 'idn_me_tg'),
  ];
  const selfNatives: Record<string, string> = { idn_me_dc: '700000000000000001', idn_me_mx: '@me:example.org', idn_me_tg: '123456' };
  const selfOf = (a: P.AccountView) => (a.selfIdentityId ? { nativeId: selfNatives[a.selfIdentityId] } : undefined);
  const id = (id: string, network: P.Network, nativeId: string, handle?: string) => ({ id, network, nativeId, handle }) as P.IdentityView;

  const idents = [
    id('i_sub', 'substack', '9000001', 'writer'),
    id('i_dc1', 'discord', '700000000000000002', 'ann'),
    id('i_dc2', 'discord', '700000000000000003', 'ann2'),
    id('i_tg', 'telegram', '999999', '@ann_tg'),
    id('i_mx', 'matrix', '@ann:example.org'),
    id('i_self', 'discord', '700000000000000001', 'me'),
  ];
  // Discord (deduplicated to first) + Matrix; skips Substack (posts-only), offline Telegram, and self.
  expect(startableIdentities(idents, accounts, selfOf).map((x) => x.id)).toEqual(['i_dc1', 'i_mx']);
  expect(startableIdentities([idents[0]], accounts, selfOf)).toEqual([]);
  expect(startableIdentities([idents[5]], accounts, selfOf)).toEqual([]);
  expect(startableIdentities(idents, accounts, selfOf, new Set<P.Network>(['discord'])).map((x) => x.id)).toEqual(['i_mx']);
});
