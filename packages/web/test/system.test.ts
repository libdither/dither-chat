import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { href, parseHash, type Route } from '../src/routes.ts';
import { planNotice } from '../src/system.ts';

function scenario(network: P.Network, ...items: P.SystemItem[]) {
  const account = { id: 'one', status: 'online', network, selfIdentityId: 'self', capabilities: ['about', 'pin', 'safetyNumbers', 'resetSession'] } as P.AccountView;
  const chat = { network, id: 'chat', shape: 'direct', participantIds: ['self', 'peer'], vantages: [{ accountId: 'one' }] } as P.ConversationView;
  const notice = {
    kind: 'system', id: 'notice', network, authorId: 'self', conversationId: chat.id, seenVia: [account.id],
    ...(items.length && { system: [{ account: account.id, event: { v: 1, items } }] }),
  } as P.MessageView;
  const target = { id: 'original', network, conversationId: chat.id, seenVia: [account.id], deleted: false } as P.MessageView;
  const context = {
    eventAccount: () => account.id,
    chat: (id: string) => id === chat.id || id === 'group' ? { ...chat, id } : undefined,
    account: (id: string) => id === 'one' || id === 'two' ? { ...account, id } : undefined,
    person: (id: string) => id === 'peer' ? 'Robin' : undefined,
    message: (id: string) => id === target.id ? target : undefined,
  };
  return { account, chat, notice, target, plan: (chosen?: string) => planNotice(notice, context, chosen) };
}

test('a self-authored safety change uses the explicit direct peer and ignores nearby history', () => {
  const { plan, notice, chat, account } = scenario('signal', { kind: 'safety', event: 'changed', peer: 'peer' });
  notice.nearbyChanges = ['one'];
  expect(plan()).toMatchObject({ mode: 'expand', nearby: false, parts: [{ links: [{ to: 'safety', peer: 'peer' }] }] });
  account.capabilities = [];
  expect(plan()).toMatchObject({ mode: 'expand', parts: [{ links: [] }] });
  chat.participantIds = ['self', 'another'];
  expect(plan().mode).toBe('plain');
  expect(scenario('signal', { kind: 'session', event: 'reset' }).plan().mode).toBe('plain');
  expect(scenario('signal', { kind: 'session', event: 'unreadable' }).plan()).toMatchObject({
    mode: 'expand', parts: [{ links: [{ to: 'about', section: 'session' }] }],
  });
});

test('a known timer stays useful without an editor, including off', () => {
  const item = { kind: 'setting', field: 'disappearing', seconds: 0 } as const;
  for (const network of ['telegram', 'x'] as const) {
    const { account, plan } = scenario(network, item);
    account.capabilities = [];
    expect(plan()).toMatchObject({ mode: 'expand', parts: [{ timer: 0, links: [] }] });
  }
  for (const network of ['signal', 'whatsapp'] as const) {
    expect(scenario(network, item).plan()).toMatchObject({ parts: [{ timer: 0, links: [{ section: 'disappearing' }] }] });
  }
});

test('exact message jumps respect visibility and disputed references on every network', () => {
  for (const network of ['telegram', 'signal', 'discord', 'whatsapp'] as const) {
    const { notice, target, plan, account } = scenario(network, { kind: 'pin', event: 'pinned', message: 'original' });
    expect(plan()).toMatchObject({ mode: 'open', link: { to: 'message', message: 'original' } });
    notice.replyToId = 'different';
    expect(plan()).toMatchObject({ mode: 'open', link: { section: 'pins' } });
    notice.replyToId = 'original';
    target.deleted = true;
    account.capabilities = [];
    expect(plan().mode).toBe('plain');
    target.deleted = false;
    target.seenVia = ['two'];
    expect(plan().mode).toBe('plain');
    target.seenVia = ['one'];
    delete notice.system;
    notice.systemConflicts = [account.id];
    expect(plan().mode).toBe('plain');
    delete notice.systemConflicts;
    expect(plan()).toMatchObject({ link: { to: 'message' } });
    notice.deleted = true;
    expect(plan().mode).toBe('plain');
  }
});

test('compound events preserve order, with account-specific subjects and count-only invitations', () => {
  const { notice, plan, chat } = scenario('signal', { kind: 'membership', event: 'invited', subjects: ['peer'] }, { kind: 'setting', field: 'topic' });
  chat.vantages.push({ accountId: 'two' } as typeof chat.vantages[number]);
  notice.seenVia.unshift('two');
  notice.system!.push({ account: 'two', event: { v: 1, items: [{ kind: 'membership', event: 'invited', subjects: 5 }] } });
  expect(plan()).toEqual({ mode: 'choose', accounts: ['one', 'two'] });
  expect(plan('one')).toMatchObject({ mode: 'expand', parts: [{ links: [{ to: 'profile', peer: 'peer' }] }, { links: [{ to: 'about' }] }] });
  expect(plan('two')).toMatchObject({ mode: 'expand', parts: [{ detail: 'Invited · 5', links: [{ section: 'members' }] }] });
  chat.vantages.shift();
  expect(plan('one').mode).toBe('plain');
  expect(JSON.stringify(plan())).not.toContain('peer');
});

test('topics, migration, events, polls, contacts and partial coverage have explicit destinations', () => {
  const direct = scenario('discord', { kind: 'thread', thread: 'group' });
  expect(direct.plan()).toMatchObject({ link: { to: 'chat', chat: 'group' } });
  direct.notice.threadId = 'different';
  expect(direct.plan().mode).toBe('plain');
  expect(scenario('telegram', { kind: 'migration', direction: 'from', conversation: 'group' }).plan()).toMatchObject({ link: { label: 'Previous group' } });
  expect(scenario('matrix', { kind: 'serverNotice' }).plan()).toMatchObject({ parts: [{ links: [{ to: 'account' }] }] });
  expect(scenario('gmessages', { kind: 'group', section: 'invite' }).plan().mode).toBe('expand');
  expect(scenario('x', { kind: 'pollEnded', message: 'original' }).plan()).toMatchObject({ link: { label: 'View poll results' } });
  for (const network of ['luma', 'partiful'] as const) {
    const { notice, plan, account } = scenario(network);
    notice.eventId = 'demo';
    expect(plan()).toMatchObject({ link: { to: 'event', event: 'demo' } });
    account.id = 'other';
    expect(plan().mode).toBe('plain');
  }
  const { notice, plan } = scenario('discord', { kind: 'contact', person: 'peer' });
  expect(plan()).toMatchObject({ mode: 'open', link: { to: 'profile' } });
  notice.system![0].partial = true;
  expect(plan().mode).toBe('expand');
});

test('a legacy sentence alone never grants a target and only offers known nearby history', () => {
  const { notice, plan } = scenario('signal');
  notice.body = 'Your safety number with Robin has changed.';
  expect(plan().mode).toBe('plain');
  notice.nearbyChanges = ['one'];
  expect(plan()).toEqual({ mode: 'expand', nearby: true, account: 'one', parts: [] });
});

test('a profile or settings link keeps the exact account and peer through browser navigation', () => {
  const safety = { peer: 'peer', accountId: 'one', conversationId: 'chat' };
  const routes: Route[] = [{ view: 'profile', conv: 'chat', account: 'one', section: 'disappearing' },
    { view: 'profile', person: 'merged', safety }, { view: 'profile', identity: 'peer', safety }];
  for (const route of routes) expect(parseHash(href(route))).toEqual(route);
  expect(parseHash('#/p/merged?safety=peer&as=one')).toEqual({ view: 'profile', person: 'merged' });
});

test('an older observer can still open its own history even if another has a conflict', () => {
  const { notice, plan, chat } = scenario('signal', { kind: 'contact', person: 'peer' });
  chat.vantages.push({ accountId: 'two' } as typeof chat.vantages[number]);
  notice.seenVia.push('two');
  notice.nearbyChanges = ['two'];
  expect(plan()).toEqual({ mode: 'choose', accounts: ['one', 'two'] });
  expect(plan('two')).toMatchObject({ mode: 'expand', nearby: true, parts: [] });
  delete notice.system;
  notice.systemConflicts = ['one'];
  expect(plan('one').mode).toBe('plain');
  expect(plan()).toMatchObject({ mode: 'expand', account: 'two', nearby: true });
});

test('a phone-only invite link explains where to go without a dead settings link', () => {
  for (const network of ['x', 'gmessages'] as const) {
    const { plan } = scenario(network, { kind: 'group', section: 'invite' });
    expect(plan()).toMatchObject({ mode: 'expand', parts: [{ links: [] }] });
  }
});
