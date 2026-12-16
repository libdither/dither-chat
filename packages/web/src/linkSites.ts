import type * as P from '@dither-chat/protocol';
import { android } from './android.ts';

// Web hosts per Android activity alias. TelegramJoin handles only tg://, outside Android's web settings.
const discord = ['discord.com', 'www.discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'];
const x = ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'];
export const linkSites: Record<string, string[]> = {
  DiscordInvite: ['discord.gg', ...discord],
  DiscordPerson: discord,
  DiscordChat: discord,
  Matrix: ['matrix.to'],
  SignalGroup: ['signal.group'],
  SignalContact: ['signal.me'],
  WhatsAppGroup: ['chat.whatsapp.com'],
  WhatsAppContact: ['wa.me'],
  Telegram: ['t.me', 'telegram.me', 'telegram.dog'],
  Messenger: ['m.me'],
  Instagram: ['instagram.com', 'www.instagram.com'],
  X: x,
  XPost: x,
};

/** Android grants domains to the app, but a row can only use its own account's link types. */
export function webLinks(account: P.AccountView | null, bridge = android) {
  const selected = bridge?.info.value?.linkHosts;
  if (!account || !bridge || !selected) return null;
  const kinds = bridge.accountLinks(account);
  if (!kinds) return null;
  const hosts = selected.filter((host) => kinds.some((k) => linkSites[k]?.includes(host)));
  if (hosts.length) return { state: 'on', text: hosts.join(', ') };
  return { state: 'off', text: account.status !== 'online' ? 'Account offline' : kinds.length ? 'Off in Android' : 'Unavailable on this account' };
}
