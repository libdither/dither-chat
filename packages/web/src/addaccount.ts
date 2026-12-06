/**
 * Add-account helpers: sensible label placeholders, inline form validation for chat networks, and tile grouping
 * (Chat, Email, Feeds & Social, Events & Tools). Pure, so tests can import it without JSX.
 */
import type * as P from '@dither-chat/protocol';
import { EVENT_NETWORKS, POST_NETWORKS } from '@dither-chat/protocol';

const LABEL_PLACEHOLDER: Partial<Record<P.Network, string>> = {
  discord: 'main / alt',
  matrix: 'matrix.org',
  zulip: 'work / community',
  mastodon: 'mastodon.social',
  lemmy: 'lemmy.world',
  calendar: 'Home',
  t3: 'This machine',
};

/** A sensible default label placeholder for a network's Add Account form. */
export function labelPlaceholder(network: P.Network): string {
  return LABEL_PLACEHOLDER[network] ?? 'Personal';
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

interface ChatAddValidation {
  /** First inline validation error for a non-empty malformed value, if any. */
  wrong: string | null;
  /** True when a required field has not been filled in yet. */
  missing: boolean;
}

/** Validate the chat-network add form, matching ManagedAdd's disabled + inline error behavior. */
export function validateChatAdd(
  network: P.Network,
  input: { homeserver?: string; calendarUrl?: string; fields: Record<string, string>; requiredKeys?: readonly string[] },
): ChatAddValidation {
  const { fields } = input;
  const val = (k: string) => fields[k]?.trim() ?? '';
  let wrong: string | null = null;
  let missing = false;

  if (network === 'matrix') {
    const hs = input.homeserver?.trim() ?? '';
    if (!hs) missing = true;
    else if (!isHttpUrl(hs)) wrong = 'Homeserver: enter an http:// or https:// URL';
    const uid = val('userId');
    if (!uid) missing = true;
    else if (!wrong && !/^@[^:\s]+:[^:\s]+$/.test(uid)) wrong = 'User ID: looks like @you:matrix.org';
    if (!val('password')) missing = true;
  } else if (network === 'zulip') {
    const server = val('server');
    if (!server) missing = true;
    else if (!isHttpUrl(server)) wrong = 'Organization URL: enter an http:// or https:// URL';
    const email = val('email');
    if (!email) missing = true;
    else if (!wrong && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) wrong = 'Email: enter a valid email address';
    if (!val('apiKey') && !val('password')) missing = true;
  } else if (network === 'calendar') {
    const url = input.calendarUrl?.trim() ?? '';
    if (url && !isHttpUrl(url)) wrong = 'Address: enter an http:// or https:// URL';
  }

  for (const key of input.requiredKeys ?? []) {
    if (!val(key)) missing = true;
  }

  return { wrong, missing };
}

type AddTile = { kind: 'network'; network: P.Network } | { kind: 'managed'; managed: P.ManagedKindView };

interface AddTileGroup {
  label: 'Chat' | 'Email' | 'Feeds & Social' | 'Events & Tools';
  tiles: AddTile[];
}

const TOOL_NETWORKS = new Set<P.Network>(['calendar', 't3']);

/** Group chat networks and dither-accounts kinds into clear categories, omitting empty groups. */
export function groupAddTiles(networks: readonly P.Network[], managed: readonly P.ManagedKindView[]): AddTileGroup[] {
  const chat: AddTile[] = [];
  const email: AddTile[] = [];
  const social: AddTile[] = [];
  const tools: AddTile[] = [];

  for (const n of networks) {
    if (n === 'email') continue;
    if (EVENT_NETWORKS.includes(n) || TOOL_NETWORKS.has(n)) tools.push({ kind: 'network', network: n });
    else if (POST_NETWORKS.includes(n)) social.push({ kind: 'network', network: n });
    else chat.push({ kind: 'network', network: n });
  }
  for (const m of managed) {
    if (m.interfaces.includes('mail')) email.push({ kind: 'managed', managed: m });
    else tools.push({ kind: 'managed', managed: m });
  }

  const all: AddTileGroup[] = [
    { label: 'Chat', tiles: chat },
    { label: 'Email', tiles: email },
    { label: 'Feeds & Social', tiles: social },
    { label: 'Events & Tools', tiles: tools },
  ];
  return all.filter((g) => g.tiles.length > 0);
}
