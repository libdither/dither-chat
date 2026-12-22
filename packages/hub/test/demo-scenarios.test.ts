import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { DemoScenarios } from '../src/demo-scenarios.ts';

const vantage = { accountId: 'a', unread: 1 };
const channel = { network: 'discord', name: 'general', shape: 'channel', variant: 'text', vantages: [vantage] };
const direct = { network: 'signal', shape: 'direct', vantages: [vantage], lastMessageAt: 1 };
function fixture() {
  return {
    accounts: [{ id: 'a', demo: true, capabilities: ['edit', 'send'] }],
    conversations: [
      { ...channel, id: 'solo' },
      { ...channel, id: 'shared', vantages: [vantage, { accountId: 'b' }] },
      { ...direct, id: 'first', peerPersonId: 'p' },
      { ...direct, id: 'second', peerPersonId: 'p', network: 'discord' },
      { ...direct, id: 'third', peerPersonId: 'q' },
      { id: 'quiet', shape: 'group', participantIds: ['away'] },
      { id: 'active', shape: 'group', participantIds: ['here'] },
    ],
    identities: [{ id: 'here', network: 'discord' }],
    persons: [{ id: 'p', identityIds: ['here'] }, { id: 'q', identityIds: ['unknown'] }],
    presence: [{ identityId: 'away', state: 'offline' }, { identityId: 'here', state: 'online' }],
  } as unknown as P.Bootstrap;
}

test('presence requires a known DM peer, an active group and a separate unknown person', () => {
  const boot = fixture();
  const demo = new DemoScenarios(boot);
  expect(demo.presence()).toMatchObject({ dm: { id: 'second' }, group: { id: 'active' }, unknown: { id: 'q' } });
  boot.persons.pop();
  expect(() => demo.presence()).toThrow('unknown presence');
  boot.presence = [];
  expect(() => demo.presence()).toThrow('DM with history');
});

test('edit routes follow people across networks and check account capabilities', () => {
  const boot = fixture();
  const demo = new DemoScenarios(boot);
  expect(demo.editRoutes()).toMatchObject({ single: { id: 'third' }, shared: { id: 'first' }, other: { id: 'second' } });
  boot.accounts[0].capabilities = ['send'];
  expect(() => demo.editRoutes()).toThrow('editable Signal DM');
});

test('the shared general channel and the longest sendable channel can differ', async () => {
  const demo = new DemoScenarios(fixture());
  expect(demo.discordGeneral().id).toBe('shared');
  expect((await demo.scrollableChannel(async (id) => id === 'solo' ? 40 : 10)).id).toBe('solo');
  await expect(demo.scrollableChannel(async () => 0)).rejects.toThrow('enough history');
  expect(() => demo.unreadTopic()).toThrow('unread Zulip topic');
});

test('empty and mixed-account bootstraps cannot be used for demo actions', () => {
  const boot = fixture();
  boot.accounts.push({ ...boot.accounts[0], demo: false });
  expect(() => new DemoScenarios(boot)).toThrow('Not a demo hub');
  boot.accounts = [];
  expect(() => new DemoScenarios(boot)).toThrow('Not a demo hub');
});
