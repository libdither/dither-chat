/** Look up the roles exercised by browser checks without depending on demo ids or display names. */
import type * as P from '@dither-chat/protocol';

function need<T>(value: T | undefined, description: string): T {
  if (value === undefined) throw new Error(`Missing demo scenario: ${description}`);
  return value;
}

export class DemoScenarios {
  constructor(readonly boot: P.Bootstrap) {
    if (!boot.accounts.length || !boot.accounts.every((a) => a.demo)) throw new Error('Not a demo hub: refusing');
  }

  discordGeneral() {
    return need(this.boot.conversations.find((c) =>
      c.network === 'discord' && c.shape === 'channel' && c.name === 'general' && c.vantages.length === 2),
    'Discord general channel shared by two accounts');
  }

  presence() {
    const { conversations, persons, identities } = this.boot;
    const known = new Map(this.boot.presence?.map((p) => [p.identityId, p.state]));
    const networks = new Set<string>(identities.filter((i) => known.has(i.id)).map((i) => i.network));
    const present = (p: P.PersonView) => p.identityIds.some((id) => known.has(id));
    const peers = new Map(persons.filter(present).map((p) => [p.id, p]));
    const dm = need(conversations.find((c) => c.shape === 'direct' && c.network === 'discord' &&
      c.peerPersonId && peers.has(c.peerPersonId) && c.lastMessageAt), 'Discord DM with history and presence');
    const group = need(conversations.find((c) => c.shape === 'group' &&
      c.participantIds.some((id) => known.has(id) && known.get(id) !== 'offline')), 'group with an online member');
    const unknown = need(persons.find((p) => !p.isSelf && p.identityIds.length && !present(p)), 'person with unknown presence');
    return { dm, person: peers.get(dm.peerPersonId!)!, group, unknown, networks };
  }

  private supports(c: P.ConversationView, capability: P.Capability) {
    return c.vantages.some((v) => this.boot.accounts.some((a) =>
      a.id === v.accountId && a.capabilities.includes('send') && a.capabilities.includes(capability)));
  }

  editRoutes() {
    const direct = this.boot.conversations.filter((c) => c.shape === 'direct' && c.peerPersonId);
    const signal = direct.filter((c) => c.network === 'signal' && this.supports(c, 'edit'));
    const single = need(signal.find((c) => c.vantages.length === 1 && !direct.some((d) =>
      d !== c && d.peerPersonId === c.peerPersonId)), 'editable Signal DM with one route');
    const discord = direct.filter((c) => c.network === 'discord' && this.supports(c, 'edit'));
    const shared = need(signal.find((c) => discord.some((d) => d.peerPersonId === c.peerPersonId)),
      'editable Signal and Discord DMs with the same person');
    return { single, shared, other: discord.find((d) => d.peerPersonId === shared.peerPersonId)! };
  }

  /** The bootstrap has no message counts. Ask for history only for sendable text channels. */
  async scrollableChannel(count: (id: string) => Promise<number>) {
    const channels = this.boot.conversations.filter((c) =>
      c.network === 'discord' && c.shape === 'channel' && c.variant === 'text' && this.supports(c, 'send'));
    const sizes = await Promise.all(channels.map(async (channel) => ({ channel, size: await count(channel.id) })));
    return need(sizes.sort((a, b) => b.size - a.size).find((s) => s.size > 5),
      'sendable Discord channel with enough history to scroll and reply').channel;
  }

  surfaces() {
    const { accounts, conversations, spaces } = this.boot;
    const general = this.discordGeneral();
    const hangout = need(conversations.find((c) => c.network === 'discord' && c.variant === 'voice' && c.vantages.length === 2),
      'shared Discord voice channel with an activity');
    const matrixRoom = need(conversations.find((c) => c.network === 'matrix' && c.shape === 'channel' && c.lastMessageAt),
      'Matrix room with history');
    const signalChat = need(conversations.find((c) => c.network === 'signal' && c.shape === 'group' && c.lastMessageAt),
      'Signal group with history');
    const space = need(spaces.find((s) => s.network === 'discord' && s.kind === 'community' && s.accountIds.length === 2),
      'Discord server shared by two accounts');
    const discord = general.vantages.map((v) => v.accountId);
    const signal = need(accounts.find((a) => a.network === 'signal'), 'Signal account').id;
    return { general, hangout, matrixRoom, signalChat, space, discord, signal };
  }

  contextMenus() {
    const chat = this.discordGeneral();
    const { accounts, identities, conversations } = this.boot;
    const author = need(identities.find((i) => i.network === chat.network && !accounts.some((a) => a.selfIdentityId === i.id)),
      'another Discord author');
    const room = (network: P.Network, name: string) => need(conversations.find((c) =>
      c.network === network && c.name === name), `${network} attachment chat ${name}`);
    return { chat, author, pictures: room('signal', 'Family'), files: room('matrix', 'Housemates'), media: room('x', 'Allotment') };
  }

  unreadTopic() {
    const zulip = this.boot.conversations.filter((c) => c.network === 'zulip');
    const topic = need(zulip.find((c) => c.shape === 'thread' && c.vantages.some((v) => v.unread > 0)), 'unread Zulip topic');
    const channel = need(zulip.find((c) => c.id === topic.parentId), 'parent channel of the unread topic');
    const space = need(this.boot.spaces.find((s) => s.network === 'zulip' && channel.spaceIds.includes(s.id)), 'Zulip organization');
    const other = need(zulip.find((c) => c.shape === 'channel' && c.id !== channel.id && c.spaceIds.includes(space.id)),
      'second channel in the same organization');
    return { space, topic, channel, other };
  }
}
