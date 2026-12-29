import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { href, parseHash, type Route } from '../src/routes.ts';
import { announcementEvent, canReadSafety, planNotice } from '../src/system.ts';

function scenario(network: P.Network, ...items: P.SystemItem[]) {
  const account = { id: 'one', status: 'online', network, selfIdentityId: 'self', capabilities: ['about', 'pin', 'safetyNumbers', 'resetSession'] } as P.AccountView;
  const chat = { network, id: 'chat', shape: 'direct', participantIds: ['self', 'peer'], vantages: [{ accountId: 'one' }] } as P.ConversationView;
  const notice = {
    kind: 'system', id: 'notice', network, authorId: 'self', conversationId: chat.id, seenVia: [account.id],
    ...(items.length && { system: [{ account: account.id, event: { v: 1, items } }] }),
  } as P.MessageView;
  const target = { id: 'original', network, conversationId: chat.id, seenVia: [account.id], deleted: false } as P.MessageView;
  const context = {
    space: (id: string) => id === 'forum' ? { network, id, accountIds: [account.id] } as P.SpaceView : undefined,
    eventAccount: () => account.id,
    chat: (id: string) => id === chat.id || id === 'group' ? { ...chat, id } : undefined,
    account: (id: string) => id === 'one' || id === 'two' ? { ...account, id } : undefined,
    isSelf: (id: string) => id === 'self' || id === 'otherSelf',
    person: (id: string) => id === 'peer' ? 'Robin' : id === 'self' || id === 'otherSelf' ? 'Me' : undefined,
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

test('Telegram group settings use the parent forum, while a topic edit stays on its own channel', () => {
  const forum = scenario('telegram', { kind: 'setting', field: 'name' });
  forum.chat.spaceIds = ['forum'];
  expect(forum.plan()).toMatchObject({ link: { to: 'about', section: 'name', space: 'forum' } });
  const members = scenario('telegram', { kind: 'membership', event: 'added', subjects: 3 });
  members.chat.spaceIds = ['forum'];
  expect(members.plan()).toMatchObject({ parts: [{ links: [{ section: 'members', space: 'forum' }] }] });
  const topic = scenario('telegram', { kind: 'thread', thread: 'chat' });
  topic.chat.spaceIds = ['forum'];
  expect(topic.plan()).toMatchObject({ link: { to: 'about', section: 'info' } });
  expect(topic.plan()).not.toHaveProperty('link.space');
  forum.chat.spaceIds = ['unknown'];
  expect(forum.plan().mode).toBe('plain');
  const route: Route = { view: 'profile', space: 'forum', account: 'one', section: 'name' };
  expect(parseHash(href(route))).toEqual(route);
});

test('a server notice can have independent reply and thread links', () => {
  const { notice, plan } = scenario('matrix', { kind: 'serverNotice' });
  notice.replyToId = 'original';
  notice.threadId = 'group';
  expect(plan()).toMatchObject({ mode: 'expand', parts: [
    { links: [{ to: 'account' }] }, { links: [{ to: 'message', message: 'original' }] }, { links: [{ to: 'chat', chat: 'group' }] },
  ] });
});

test('imported SMS history cannot offer Signal safety review', () => {
  const { chat, plan } = scenario('signal', { kind: 'safety', event: 'changed', peer: 'peer' });
  chat.nativeId = 'sms:me:peer';
  expect(plan().mode).toBe('plain');
});

test('joining a group opens Members and a mixed list only links other people', () => {
  const own = scenario('signal', { kind: 'membership', event: 'joined', subjects: ['self'] });
  expect(own.plan()).toMatchObject({ mode: 'open', link: { to: 'about', section: 'members' } });
  own.account.capabilities = [];
  expect(own.plan()).toEqual({ mode: 'plain' });
  const mixed = scenario('discord', { kind: 'membership', event: 'added', subjects: ['self', 'peer'] });
  expect(mixed.plan()).toMatchObject({ parts: [{ links: [
    { to: 'profile', peer: 'peer' }, { to: 'about', section: 'members' },
  ] }] });
});

test('a disputed shared shortcut cannot be borrowed by a second observer', () => {
  const { notice, chat, target, plan } = scenario('signal');
  chat.vantages.push({ accountId: 'two' } as typeof chat.vantages[number]);
  notice.seenVia.push('two');
  target.seenVia.push('two');
  notice.replyToId = 'original';
  notice.threadId = 'group';
  notice.systemConflicts = ['one'];
  expect(plan().mode).toBe('plain');
  notice.systemRefs = [];
  expect(plan('two').mode).toBe('plain');
  notice.systemRefs = [{ account: 'two', threadId: 'group' }];
  expect(plan('two')).toMatchObject({ mode: 'open', link: { to: 'chat', chat: 'group' } });
  notice.systemRefs = [{ account: 'two', replyToId: 'original' }];
  expect(plan('two')).toMatchObject({ mode: 'open', link: { to: 'message', message: 'original' } });
});

test('a chat between two of my accounts has no unavailable safety or session destination', () => {
  const own = scenario('signal', { kind: 'safety', event: 'changed', peer: 'otherSelf' }, { kind: 'session', event: 'unreadable' });
  own.chat.participantIds = ['self', 'otherSelf'];
  expect(own.plan()).toMatchObject({ mode: 'expand', parts: [{ links: [] }, { links: [] }] });
});

test('an imported copy cannot supply shortcuts or add an empty account choice', () => {
  const { notice, chat, plan } = scenario('signal');
  notice.replyToId = 'original';
  notice.threadId = 'group';
  notice.systemObservers = [];
  expect(plan().mode).toBe('plain');
  chat.vantages.push({ accountId: 'two' } as typeof chat.vantages[number]);
  notice.seenVia.push('two');
  notice.systemObservers = ['two'];
  notice.systemRefs = [{ account: 'two', threadId: 'group' }];
  expect(plan()).toMatchObject({ mode: 'open', account: 'two', link: { to: 'chat', chat: 'group' } });
  expect(plan('one').mode).toBe('plain');
});

test('a pin or closed poll can use a reply supplied by the same account', () => {
  for (const item of [{ kind: 'pin', event: 'pinned' }, { kind: 'pollEnded' }] as const) {
    const { notice, plan } = scenario('telegram', item);
    notice.replyToId = 'other';
    notice.systemRefs = [{ account: 'one', replyToId: 'original' }];
    expect(plan()).toMatchObject({ mode: 'open', link: { to: 'message', message: 'original' } });
    notice.systemRefs = [{ account: 'two', replyToId: 'original' }];
    expect(plan()).not.toMatchObject({ mode: 'open', link: { to: 'message' } });
  }
});

test('safety links require a current, online vantage on this direct chat', () => {
  const { account, chat } = scenario('signal');
  expect(canReadSafety(chat, account)).toBe(true);
  expect(canReadSafety(chat, { ...account, id: 'missing' })).toBe(false);
  expect(canReadSafety(chat, { ...account, status: 'offline' })).toBe(false);
  expect(canReadSafety({ ...chat, frozen: {} } as P.ConversationView, account)).toBe(false);
  expect(canReadSafety({ ...chat, nativeId: 'sms:chat' }, account)).toBe(false);
});

test('Telegram reads pins through About without the pin capability and uses a visible forum parent', () => {
  const { account, chat, plan } = scenario('telegram', { kind: 'pin', event: 'pinned', message: 'older' });
  account.capabilities = ['about', 'configure'];
  chat.shape = 'group';
  expect(plan()).toEqual({ mode: 'open', account: 'one', link: { to: 'about', section: 'pins', label: 'Pinned messages' } });
  chat.shape = 'channel';
  chat.spaceIds = ['forum'];
  expect(plan()).toMatchObject({ link: { to: 'about', section: 'pins', space: 'forum' } });
  chat.spaceIds = ['unknown'];
  expect(plan().mode).toBe('plain');
  chat.spaceIds = ['forum', 'unknown'];
  expect(plan().mode).toBe('plain');
  chat.spaceIds = ['forum'];
  account.capabilities = [];
  expect(plan().mode).toBe('plain');
});

test('a notice target needs a network observation on the selected account', () => {
  const { target, plan } = scenario('signal', { kind: 'pin', event: 'pinned', message: 'original' });
  target.seenVia = ['one', 'two'];
  target.systemObservers = [];
  expect(plan()).toMatchObject({ mode: 'open', link: { section: 'pins' } });
  target.systemObservers = ['two'];
  expect(plan()).toMatchObject({ mode: 'open', link: { section: 'pins' } });
  target.systemObservers = ['one'];
  expect(plan()).toMatchObject({ mode: 'open', link: { message: 'original' } });
});

test('announcement links require a sole event account that saw the announcement in an active chat', () => {
  for (const network of ['luma', 'partiful'] as const) {
    const { chat, target } = scenario(network);
    target.blast = true;
    target.eventId = 'demo';
    expect(announcementEvent(target, chat, 'one')).toBe('demo');
    expect(announcementEvent(target, chat, undefined)).toBeUndefined();
    expect(announcementEvent(target, chat, 'two')).toBeUndefined();
    expect(announcementEvent({ ...target, systemObservers: [] }, chat, 'one')).toBeUndefined();
    expect(announcementEvent({ ...target, deleted: true }, chat, 'one')).toBeUndefined();
    expect(announcementEvent(target, { ...chat, vantages: [] }, 'one')).toBeUndefined();
    expect(announcementEvent(target, { ...chat, frozen: { at: 1, accountId: 'one', reason: 'left' } }, 'one')).toBeUndefined();
  }
});
