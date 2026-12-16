/** An Android VIEW is an external request. Only consider exact links, never a post as its
 * author, a sign-in as a contact, or a message missing from the hub as the whole room. */
import type * as P from '@dither-chat/protocol';
import { parseAdd } from '@dither-chat/protocol';
import { addRows } from './add.ts';
import { postKey } from './feed.ts';
import { communitiesOf } from './model.ts';
import { entry, paletteHeld, paletteStack } from './palette.ts';
import { api, connected, db, go, type Route } from './state.ts';
import { login } from './login.ts';

type Link = { network: P.Network; space?: string; chat?: string; message?: string; post?: string };
interface Check {
  accounts: Pick<P.AccountView, 'id' | 'capabilities'>[];
  target: { id: string; conversationId: string } | null;
}

function parse(raw: string): Link | null {
  if (raw.length > 2048 || /[\s\\]/.test(raw)) return null;
  const u = new URL(raw);
  if (u.username || u.password || u.port || !['http:', 'https:', 'tg:'].includes(u.protocol)) return null;
  const path = u.pathname.replace(/\/$/, '');
  const host = u.hostname.replace(/^www\./, '');
  if (u.protocol === 'tg:') {
    if (path || u.hash || u.searchParams.size !== 1) return null;
  } else {
    if (u.hash && !['matrix.to', 'signal.group', 'signal.me'].includes(host)) return null;
    if (/^(?:mobile\.)?(?:x|twitter)\.com$/.test(host)) {
      // Keep the id as a string. Shared URLs can carry tracking parameters and point at a photo or video.
      const tweet = /^\/[a-zA-Z0-9_]{1,15}\/status\/([1-9]\d{0,19})(?:\/(?:photo|video)\/[1-4])?$/.exec(path)
        ?? /^\/i\/web\/status\/([1-9]\d{0,19})$/.exec(path);
      if (tweet) return { network: 'x', post: tweet[1] };
    }
    if (/^(?:(?:ptb|canary)\.)?discord\.com$|^discordapp\.com$/.test(host)) {
      const m = /^\/channels\/(\d+|@me)(?:\/(\d+)(?:\/(\d+))?)?$/.exec(path);
      if (m) return { network: 'discord', space: m[1], chat: m[2], message: m[3] };
      if (!/^\/(invite|users)\/[^/]+$/.test(path)) return null;
    } else if (host === 'matrix.to' || host === 'signal.me' || host === 'signal.group') {
      if (path || u.search) return null;
    } else if (['t.me', 'telegram.me', 'telegram.dog'].includes(host)) {
      if (u.search || !/^\/(?:s\/|joinchat\/)?[^/]+$/.test(path)) return null;
      if (/^\/(?:login|proxy|socks|share|confirmphone|addstickers|addemoji|setlanguage|invoice|boost|contact|giftcode|joinchat)$/i.test(path)) return null;
    } else if (!/^\/[^/]+$/.test(path) || (host === 'wa.me' && u.search)) return null;
  }
  const ref = parseAdd(raw)[0];
  if (!ref || ref.network === 'zulip') return null;
  if (ref.network === 'matrix') {
    const parts = u.hash.slice(2).split('?')[0].split('/');
    if (parts.length > 2 || (parts.length === 2 && ref.kind !== 'place')) return null;
    if (ref.kind === 'place') {
      const message = parts.length === 2 ? decodeURIComponent(parts[1]) : undefined;
      if (message !== undefined && !/^\$\S+$/.test(message)) return null;
      return { network: 'matrix', chat: ref.address, message };
    }
  }
  return { network: ref.network };
}

/** Match both the network's address and the account's membership. A Matrix event can be in
 * a thread whose native id is the room id followed by a thread suffix. */
function destination(link: Link, check: Check, raw: string): Route | 'new' | null {
  const { network, space, chat, message } = link;
  const accounts = check.accounts.flatMap(({ id, capabilities }) => {
    const a = db.accounts.get(id);
    return a?.status === 'online' && a.network === network ? [{ ...a, capabilities: capabilities.filter((c) => a.capabilities.includes(c)) }] : [];
  });
  if (!accounts.length) return null;
  if (link.post) {
    if (!accounts.some((a) => a.capabilities.includes('posts'))) return null;
    return { view: 'inbox', conv: postKey(network, link.post) };
  }
  const live = (id: string) => accounts.some((a) => a.id === id);
  if ((space && !chat) || (network === 'matrix' && chat && !message)) {
    const s = [...db.spaces.values()].find((s) => s.network === network && s.nativeId === (space ?? chat) && s.accountIds.some(live));
    if (s) return { view: 'space', space: s.id };
    if (space) return null;
  }
  if (chat) {
    const c = message
      ? check.target && db.conversations.get(check.target.conversationId)
      : [...db.conversations.values()].find((c) => c.network === network && c.nativeId === chat);
    if (c && c.network === network && c.vantages.some((v) => live(v.accountId))) {
      if (network === 'matrix' && c.nativeId.split('|')[0] !== chat) return null;
      if (network === 'discord' && (c.nativeId !== chat || (communitiesOf(c)[0]?.nativeId ?? '@me') !== space)) return null;
      return { view: 'inbox', conv: c.id, ...(message ? { msg: check.target!.id } : {}) };
    }
    if (message || space || c) return null;
  }
  return addRows(raw, accounts).some((row) => row.state.kind !== 'unbuilt') ? 'new' : null;
}

export async function prepareLink(raw: string): Promise<(() => void) | null> {
  let link: Link | null;
  try {
    link = parse(raw);
  } catch {
    return null; // including malformed percent escapes
  }
  if (!link || !connected.value || login.value) return null;
  const check = await api<Check>('/api/links/check', { body: { network: link.network, message: link.message }, quiet: 5000 });
  if (!connected.value || login.value || paletteHeld.value) return null;
  const target = destination(link, check, raw);
  if (!target) return null;
  // Fill New without a paste or Enter. An external app cannot spend a lookup or open a DM.
  if (target === 'new') return () => { paletteStack.value = [entry({ kind: 'new' }, 'New', raw)]; };
  return () => go(target);
}
