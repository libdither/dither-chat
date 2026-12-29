/** Resolve destinations against today's account and visible objects. A notice never performs a network action. */
import type * as P from '@dither-chat/protocol';
import { ABOUT_LABEL, ABOUT_RULES, durationLabel, noticeAccounts, noticeOriginal, noticeRefs } from '@dither-chat/protocol';
import type { AboutSection } from './routes.ts';

type Destination =
  | { to: 'about'; section: AboutSection; space?: string }
  | { to: 'profile' | 'safety'; peer: string }
  | { to: 'chat'; chat: string }
  | { to: 'event'; event: string }
  | { to: 'account' }
  | { to: 'message'; chat: string; message: string };
export type NoticeLink = Destination & { label: string };
type Part = { detail?: string; links: NoticeLink[]; timer?: number };
type NoticePlan =
  | { mode: 'plain' }
  | { mode: 'choose'; accounts: string[] }
  | { mode: 'open'; account: string; link: NoticeLink }
  | { mode: 'expand'; account: string; parts: Part[]; nearby: boolean };

type Context = {
  chat: (id: string) => P.ConversationView | undefined;
  space: (id: string) => P.SpaceView | undefined;
  eventAccount: (network: P.Network) => string | undefined;
  account: (id: string) => P.AccountView | undefined;
  isSelf: (id: string) => boolean;
  person: (id: string) => string | undefined;
  message: (id: string) => P.MessageView | undefined;
};

const groups = { info: 'Group info', members: 'Members', permissions: 'Permissions', invite: 'Group link' };
const verbs = { joined: 'Joined', left: 'Left', added: 'Added', removed: 'Removed', invited: 'Invited', promoted: 'Made admin', demoted: 'Removed as admin' };
const visible = (c: P.ConversationView | undefined, a: Pick<P.AccountView, 'id' | 'network'>) =>
  c && c.network === a.network && !c.frozen && c.vantages.some(v => v.accountId === a.id);

/** Announcements are ordinary messages. Apply the same observer and chat checks as event notices. */
export function announcementEvent(m: P.MessageView, chat: P.ConversationView | undefined, account: string | undefined) {
  if (!account || !m.blast || m.deleted || (m.network !== 'luma' && m.network !== 'partiful')) return;
  if (visible(chat, { id: account, network: m.network })) return noticeRefs(m, account).eventId;
}

const signalDirect = (c: P.ConversationView) => c.network === 'signal' && c.shape === 'direct' && !c.nativeId?.startsWith('sms:');

// The timeline, chat profile and deep link must agree about which account can read this number.
export function canReadSafety(c: P.ConversationView | undefined, a: P.AccountView | undefined) {
  return !!(a && c && visible(c, a) && signalDirect(c)
    && a.status === 'online' && a.capabilities.includes('safetyNumbers'));
}

function resolve(m: P.MessageView, c: P.ConversationView, a: P.AccountView, x: Context, items: P.SystemItem[], partial: boolean): NoticePlan {
  const { replyToId, threadId, eventId } = noticeRefs(m, a.id);
  const has = (cap: P.Capability) => a.capabilities.includes(cap);
  // Telegram sends forum-wide changes in a topic. That channel's own editor would rename the topic.
  const parents = c.network === 'telegram' ? c.spaceIds : undefined;
  const inForum = !!parents?.length;
  const forum = parents?.length === 1 ? x.space(parents[0]!) : undefined;
  const forumId = forum?.network === 'telegram' && !forum.frozen && forum.accountIds.includes(a.id) ? forum.id : undefined;
  const about = (section: AboutSection, label: string): NoticeLink => ({ to: 'about', section, label });
  const group = (section: AboutSection, label: string): NoticeLink[] => {
    if (inForum && !forumId) return [];
    return [{ to: 'about', section, label, ...(forumId ? { space: forumId } : {}) }];
  };
  const profile = (peer: string): NoticeLink[] => {
    if (peer === a.selfIdentityId) return [];
    const label = x.person(peer);
    return label ? [{ to: 'profile', label, peer }] : [];
  };
  const target = (id: string | undefined, label: string): NoticeLink[] => {
    if (!id || id === m.id) return [];
    const t = x.message(id);
    if (!t || t.deleted || !noticeAccounts(t).includes(a.id) || !visible(x.chat(t.conversationId), a)) return [];
    return [{ to: 'message', message: t.id, chat: t.conversationId, label }];
  };
  const parts: Part[] = [];
  const add = (links: NoticeLink[], detail?: string, timer?: number) => {
    if (links.length || detail) parts.push({ links, detail, timer });
  };
  const nearby = !!m.nearbyChanges?.includes(a.id) && (!items.length || items.some(i => i.kind === 'setting' || i.kind === 'group'));
  for (const item of items) {
    switch (item.kind) {
      case 'safety': {
        if (!signalDirect(c) || item.peer === a.selfIdentityId || !c.participantIds.includes(item.peer)) break;
        const links: NoticeLink[] = !x.isSelf(item.peer) && canReadSafety(c, a) && x.person(item.peer)
          ? [{ to: 'safety', peer: item.peer, label: 'Review safety number' }] : [];
        add(links, item.event === 'changed' ? 'Changing phones or reinstalling Signal can change a safety number. Compare the current number with your contact before marking it verified.' : undefined);
        break;
      }
      case 'session':
        if (item.event === 'unreadable') add(c.shape === 'direct' && !c.nativeId?.startsWith('sms:') && !c.participantIds.every(x.isSelf) && has('resetSession') ? [about('session', 'Secure session')] : [],
          'The original text is unavailable. Ask the sender to send it again.');
        break;
      case 'setting': {
        const timer = item.field === 'disappearing' ? item.seconds : undefined;
        const label = ABOUT_LABEL[item.field];
        const rules = ABOUT_RULES[c.network];
        const supported = has('about') && (inForum ? rules.space : rules.conversation)?.includes(item.field);
        const links = supported ? group(item.field, label) : [];
        if (!supported && ['name', 'topic', 'avatar'].includes(item.field)) links.push(...group('info', 'Chat info'));
        add(links, timer !== undefined ? 'At the time · ' + durationLabel(timer) : items.length > 1 && !supported ? label : undefined, timer);
        break;
      }
      case 'group':
        if (item.section === 'invite' && (c.network === 'gmessages' || c.network === 'x')) {
          add([], c.network === 'gmessages' ? 'Manage the group link in Google Messages on your phone.' : 'Manage the group link in X.');
        } else add(has('about') ? group(item.section, groups[item.section]) : group('info', 'Chat info'));
        break;
      case 'membership': {
        const people = item.subjects;
        const n = Array.isArray(people) ? people.length : people;
        const links = Array.isArray(people) ? people.flatMap(profile) : [];
        if ((n > 1 || !links.length) && has('about')) links.push(...group('members', 'Members'));
        add(links, n > 1 || items.length > 1 ? verbs[item.event] + ' · ' + n : undefined);
        break;
      }
      case 'serverNotice':
        if (a.network === 'matrix') add([{ to: 'account', label: 'Account details' }], 'Server notice · ' + a.label);
        break;
      case 'contact': add(profile(item.person)); break;
      case 'pin': {
        const links = target(noticeOriginal(item.message, replyToId), 'Jump to message');
        // Telegram includes pins in About even without the pin action. A topic's list belongs to its forum.
        if (!links.length && has('about') && (c.network === 'telegram' || has('pin'))) add(group('pins', 'Pinned messages'));
        else add(links);
        break;
      }
      case 'pollEnded': add(target(noticeOriginal(item.message, replyToId), 'View poll results')); break;
      case 'migration':
      case 'thread': {
        const chat = item.kind === 'thread' ? item.thread : item.conversation;
        if (item.kind === 'thread' && threadId && chat !== threadId) break;
        if (!visible(x.chat(chat), a)) break;
        if (chat === c.id) add([about('info', 'Topic info')]);
        else add([{ to: 'chat', chat, label: item.kind === 'thread' ? 'Open thread' : item.direction === 'from' ? 'Previous group' : 'Current group' }]);
        break;
      }
      default: partial = true; // A newer hub knows more. Keep the whole sentence.
    }
  }
  if (eventId && x.eventAccount(m.network) === a.id && (m.network === 'luma' || m.network === 'partiful')) add([{ to: 'event', event: eventId, label: 'View event' }]);
  // A service notice may independently reply to a message and start a thread.
  if (!items.some(i => i.kind === 'pin' || i.kind === 'pollEnded')) add(target(replyToId ?? undefined, 'Jump to message'));
  if (!items.some(i => i.kind === 'thread') && threadId && visible(x.chat(threadId), a) && threadId !== c.id)
    add([{ to: 'chat', chat: threadId, label: 'Open thread' }]);
  if (!parts.length && !nearby) return { mode: 'plain' };
  const one = parts[0];
  if (!partial && !nearby && items.length <= 1 && parts.length === 1 && one && !one.detail && one.links.length === 1)
    return { mode: 'open', account: a.id, link: one.links[0]! };
  return { mode: 'expand', account: a.id, parts, nearby };
}

export function planNotice(m: P.MessageView, x: Context, selected?: string): NoticePlan {
  const c = x.chat(m.conversationId);
  if (!c || m.kind !== 'system' || m.deleted || m.feed) return { mode: 'plain' };
  const options: { account: string; plan: NoticePlan }[] = [];
  for (const account of noticeAccounts(m)) {
    if (selected && selected !== account) continue;
    const a = x.account(account);
    if (!a || !visible(c, a)) continue;
    const observation = m.system?.find(o => o.account === account);
    if (m.systemConflicts?.includes(account) || (observation && observation.event.v !== 1)) continue;
    options.push({ account, plan: resolve(m, c, a, x, observation?.event.items ?? [], !!observation?.partial) });
  }
  if (options.length > 1 && options.some(o => o.plan.mode !== 'plain')) return { mode: 'choose', accounts: options.map(o => o.account).sort() };
  return options[0]?.plan ?? { mode: 'plain' };
}
