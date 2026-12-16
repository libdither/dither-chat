import { POSTS_ONLY, type Network } from '@dither-chat/protocol';

/** What New can read, independently of which accounts are currently online. */
export const QR_SCANS: Partial<Record<Network, string>> = {
  discord: 'Profiles and server invites',
  matrix: 'People, rooms and spaces on matrix.to',
  telegram: 'Names, phone links and invites',
  signal: 'Username links, phone links and group invites',
  whatsapp: 'wa.me phone links and group invites',
  gmessages: 'International numbers, including SMS and telephone codes',
  instagram: 'Profile links',
  messenger: 'Messenger and Facebook profiles',
  x: 'Profile links',
  zulip: 'Channel links',
};

/** Profile links that New can display and copy but cannot use to start a chat. */
export const COPY_PROFILES: readonly Network[] = [...POSTS_ONLY, 'luma', 'partiful', 'patreon', 'zulip'];

export const hasMyCode = (network: Network) => !!QR_SCANS[network] || COPY_PROFILES.includes(network);
