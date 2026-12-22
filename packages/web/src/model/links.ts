import type * as P from '@dither-chat/protocol';
import { db } from '../state.ts';
import { communitiesOf, placeConv } from './places.ts';

/** Someone's page on their network's own site, where it has one: for copying, since the browser is rarely signed in there. */
export function externalProfile(i: P.IdentityView): string | null {
  if (i.network === 'discord') return /^\d+$/.test(i.nativeId) ? `https://discord.com/users/${i.nativeId}` : null;
  if (i.network === 'matrix') return `https://matrix.to/#/${encodeURIComponent(i.nativeId)}`;
  if (i.network === 'whatsapp') return /^\+\d{6,}$/.test(i.handle ?? '') ? `https://wa.me/${i.handle!.slice(1)}` : null;
  // Event sites (docs/events.md): Luma's user page by handle or id, Partiful's by id.
  if (i.network === 'luma') return `https://luma.com/user/${encodeURIComponent(i.handle || i.nativeId)}`;
  if (i.network === 'partiful') return `https://partiful.com/u/${encodeURIComponent(i.nativeId)}`;
  // Patreon: the vanity page where there is one, else the user page by id (`user:<id>`).
  if (i.network === 'patreon') return i.handle ? `https://www.patreon.com/${encodeURIComponent(i.handle)}` : /^user:\d+$/.test(i.nativeId) ? `https://www.patreon.com/user?u=${i.nativeId.slice(5)}` : null;
  if (i.network === 'zulip') {
    const m = i.nativeId.match(/^([^/]+)\/u\/(\d+)$/);
    return m ? `${zulipBase(m[1]!)}/#user/${m[2]}` : null;
  }
  return null;
}

// ------------------------------------------------------------------ Zulip's own links

/**
 * A Zulip organization's address from its host (dither-accounts' ids: `<host>` is the server's host and port, without
 * its scheme). https, as an organization is served; plain http only on this machine (a local test server).
 */
const zulipBase = (host: string) => `${/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(host) ? 'http' : 'https'}://${host}`;

/**
 * Zulip's hash encoding, as its web client writes narrow links (`encodeHashComponent` in zulip/zulip's
 * web/src/internal_url.ts, https://github.com/zulip/zulip/blob/7bb11b60d91def4644f6c74be6611fcc85488b06/web/src/internal_url.ts#L7-L24):
 * encodeURIComponent, then `%` as `.` and `!'()*.` as `.` and their hex.
 */
export const zulipHash = (s: string) => encodeURIComponent(s).replace(/[%!'()*.]/g, (c) => (c === '%' ? '.' : `.${c.charCodeAt(0).toString(16).toUpperCase()}`));

/** A channel's part of a narrow: its id and name, as Zulip writes it (`encode_slug`), or the bare id where that is long. */
function zulipChannel(id: string, name: string | null | undefined) {
  const slug = `${id}-${(name ?? '').replace(/ /g, '-')}`;
  const enc = zulipHash(slug);
  return !name || enc.length - slug.length > 10 || enc.length > slug.length * 1.5 ? id : enc;
}

/**
 * A Zulip conversation's narrow link from its native id (dither-accounts' docs/zulip.md): a channel, a topic (by the
 * name it has now, since its id is lowercased), or direct messages (`-dm` for two, `-group` for more, as Zulip's own
 * permalinks).
 */
function zulipLink(c: P.ConversationView): string | null {
  let m = c.nativeId.match(/^([^/]+)\/s\/(\d+)(?:\/t\/(.*))?$/s);
  if (m) {
    const [, host, stream, topic] = m;
    const channel = c.shape === 'thread' && c.parentId ? db.conversations.peek(c.parentId) : c;
    const at = `${zulipBase(host!)}/#narrow/channel/${zulipChannel(stream!, channel?.name)}`;
    // The empty topic ("general chat" in Zulip's apps) is `…/t/`: its link's topic is empty too, as Zulip writes it.
    return topic === undefined ? at : `${at}/topic/${zulipHash(topic === '' ? '' : (c.name ?? decodeURIComponent(topic)))}`;
  }
  m = c.nativeId.match(/^([^/]+)\/dm\/(\d+(?:,\d+)*)$/);
  if (m) return `${zulipBase(m[1]!)}/#narrow/dm/${m[2]}-${m[2]!.split(',').length > 2 ? 'group' : 'dm'}`;
  return null;
}

/** A Zulip message's own link: its conversation's narrow, near it. */
export function zulipMessageLink(c: P.ConversationView, messageNativeId: string): string | null {
  const id = messageNativeId.match(/\/m\/(\d+)$/)?.[1];
  const at = zulipLink(c);
  return id && at ? `${at}/near/${id}` : null;
}

/** A space's page on its network's own site: a Discord server, a Matrix space, a Zulip organization. */
export function spaceLink(s: P.SpaceView): string | null {
  if (s.network === 'discord') return `https://discord.com/channels/${s.nativeId}`;
  if (s.network === 'matrix') return `https://matrix.to/#/${encodeURIComponent(s.nativeId)}`;
  if (s.network === 'zulip') return s.kind === 'community' ? `${zulipBase(s.nativeId)}/` : null;
  return null;
}

export function deepLink(c: P.ConversationView): string | null {
  const base = placeConv(c);
  if (c.network === 'discord') {
    const guild = communitiesOf(c)[0];
    return `https://discord.com/channels/${guild?.nativeId ?? '@me'}/${c.nativeId}`;
  }
  if (c.network === 'matrix') return `https://matrix.to/#/${encodeURIComponent(base.nativeId.split('|')[0])}`;
  if (c.network === 'zulip') return zulipLink(c);
  // A Partiful event's conversation is on its event's page (Luma's address is a slug the id does not give).
  if (c.network === 'partiful' && c.nativeId.startsWith('event:')) return `https://partiful.com/e/${encodeURIComponent(c.nativeId.slice(6))}`;
  // Patreon's chats are Stream channels (`<type>:<id>`), opened on its Messages page by the id after the type.
  if (c.network === 'patreon' && /^(dm_creator_to_fan|community_chat_lounge):/.test(c.nativeId)) return `https://www.patreon.com/messages/${encodeURIComponent(c.nativeId.slice(c.nativeId.indexOf(':') + 1))}?mode=user`;
  return null;
}
