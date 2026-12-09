/**
 * Pure boot-safety helpers for localStorage preferences and optimistic send IDs (used by state.ts).
 * Kept free of browser globals so unit tests can import them without colliding with state.ts mocks.
 */
import { inboxFilterOf, type InboxFilter } from './ordering.ts';

export type DirectorySort = 'recency' | 'activity' | 'unread' | 'name' | 'network' | 'manual' | 'category';

export interface Prefs {
  /** A theme id from themes.ts, or 'system' to follow the device with themeDark and themeLight. ('dark' and 'light' are older names for the Dither ones.) */
  theme: string;
  themeDark: string;
  themeLight: string;
  details: boolean;
  collapsed: Record<string, boolean>;
  sendAs: Record<string, string>;
  /** Person -> conversation: the route this browser kept before the hub kept routes (chats.ts); moved there once, then gone. */
  via: Record<string, string>;
  notifications: boolean;
  /** Index into the emoji catalog's skins; 0 is the default yellow. */
  skinTone: number;
  directorySort: DirectorySort;
  /** This device gets Web Push, so the live socket need not raise its own notification. */
  pushEnabled: boolean;
  /** How this device carries calls: through the account's own client (bridge), or by itself (direct). */
  callMode: 'bridge' | 'direct';
  /** This device's microphone in calls: noise suppression and sensitivity (Settings → Calls). Absent: CALL_INPUT_DEFAULT. */
  callInput?: import('@dither-chat/protocol').CallInput;
  /** This device's microphone and camera for calls (a deviceId; absent: the browser's default). */
  callMicId?: string;
  callCameraId?: string;
  /** Call sounds on this device: someone joins or leaves, you mute (default on). */
  callSounds?: boolean;
  /** The inbox's filter (its menu beside the search box). */
  inboxFilter: InboxFilter;
  /** How Mail's Inbox sorts on this device (docs/mail.md "Ranked"): absent is ranked. */
  mailOrder?: 'ranked' | 'newest';
  /** People's filter chip: chats, or one kind of list (docs/add.md "Relationships"). */
  peopleFilter?: 'chats' | 'friend' | 'contact' | 'following';
  /** How People's friends, contacts and follows sort: when you last talked (the default), or by name. */
  peopleLinkSort?: 'recent' | 'az';
  /** This device counts which buttons are pressed (clicklog.ts, docs/button-counts.md). Off unless switched on here. */
  countClicks?: boolean;
  /**
   * GIFs drawn as just the GIF (docs/media-kinds.md "GIFs"): a Discord GIF link with no link text or card, and the
   * networks' GIF videos looping with no player. On unless switched off.
   */
  plainGifs?: boolean;
  /** What a channel with threads shows on this device: its stream, its thread cards, or its own messages (stream.ts). */
  channelViews?: Record<string, import('./stream.ts').ChannelView>;
  /** Modifier held while clicking a collapsed group or message in a DM to jump straight there instead of folding. */
  elsewhereJumpKey?: 'shift' | 'ctrl' | 'alt';
  /** How day dividers in chat timelines (and timestamps in collapsed group activity) show dates. */
  dayDivider?: import('./format.ts').DayDividerStyle;
  /** Unread indicators across rows and rail: quiet dots + ~Nm time (default), raw app counts, or off. */
  unreadBadges?: 'dots' | 'counts' | 'off';
  /** Per-conversation toggle to collapse quieter messages into foldable runs (groups/channels). */
  collapseQuiet?: Record<string, boolean>;
  /** Strip EXIF/XMP/comment metadata (keeping ICC colour profile and baking orientation) from JPEGs when sending (default on). */
  stripExif: boolean;
  /** Save photos and videos taken with the Android in-app camera to DCIM/Camera with full EXIF (default on). */
  cameraSaveGallery: boolean;
}

export const DEFAULT_PREFS: Prefs = {
  theme: 'dither-dark',
  themeDark: 'dither-dark',
  themeLight: 'dither-light',
  details: false,
  collapsed: {},
  sendAs: {},
  via: {},
  notifications: false,
  skinTone: 0,
  directorySort: 'recency',
  pushEnabled: false,
  callMode: 'bridge',
  inboxFilter: 'all',
  stripExif: true,
  cameraSaveGallery: true,
};

/** Parse stored prefs JSON safely so corrupt or non-object localStorage never bricks app boot. */
export function parseStoredPrefs(raw: string | null): Prefs {
  let saved: unknown = null;
  if (raw) {
    try {
      saved = JSON.parse(raw);
    } catch {}
  }
  const obj = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Partial<Prefs>) : {};
  const p = { ...DEFAULT_PREFS, ...obj };
  // The chips before the filter menu: People became Direct messages, and Unread is the New section, under All.
  return { ...p, inboxFilter: inboxFilterOf(p.inboxFilter) };
}

/** Unique optimistic send ID, preferring crypto.randomUUID with safe fallbacks for non-secure contexts. */
export function newTempId(rng: Partial<Pick<Crypto, 'randomUUID' | 'getRandomValues'>> | null = typeof crypto !== 'undefined' ? crypto : null): string {
  if (typeof rng?.randomUUID === 'function') return 'tmp-' + rng.randomUUID();
  if (typeof rng?.getRandomValues === 'function') {
    const b = rng.getRandomValues(new Uint8Array(16));
    return 'tmp-' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  return 'tmp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}
