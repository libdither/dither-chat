import type { Network } from '../ontology.ts';
import * as posts from './posts.ts';
import { MAX_UPLOAD, type NetworkDescriptor } from './types.ts';

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Includes email for identities. The chat account order remains NETWORKS in ontology.ts. */
export const descriptors: Record<Network, NetworkDescriptor> = {
  discord: {
    meta: { name: 'Discord', color: '#5865F2', spaceNoun: 'server', sectionNoun: 'category' },
    features: ['chat', 'calls', 'spaces'],
    about: {
      conversation: ['name', 'topic', 'avatar', 'slowMode', 'nsfw', 'announceOnly', 'autoArchive', 'userLimit', 'bitrate'],
      space: ['name', 'topic', 'avatar', 'nsfw'],
      slowMode: [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, HOUR, 2 * HOUR, 6 * HOUR],
      autoArchive: [60, 1440, 4320, 10080],
      userLimit: [0, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 50, 75, 99],
      bitrate: [8000, 16000, 24000, 32000, 48000, 64000, 80000, 96000, 128000, 256000, 384000],
      nameMax: 100,
      topicMax: 1024,
    },
    reactions: { exclusive: false, freeText: false, maxDistinct: 20 },
    attachments: { bytes: 10 * 1024 * 1024, files: 10 },
    group: { noun: 'group DM', who: 'friends', mode: 'add', name: 'optional', nameMax: 100, min: 2, max: 9 },
    poll: { minOptions: 2, maxOptions: 10, questionMax: 300, optionMax: 55, hours: [1, 4, 8, 24, 72, 168], defaultHours: 24, voteChangeable: true },
    bioLimit: 190,
    self: { note: 256, statusText: 128, name: 32, pronouns: 40, avatarBytes: 10 * 1024 * 1024 },
    spaceCap: 100,
    presence: true,
    mentions: true,
  },
  signal: {
    meta: { name: 'Signal', color: '#3A91F5', spaceNoun: 'group', sectionNoun: 'section' },
    features: ['chat'],
    about: {
      conversation: ['name', 'topic', 'avatar', 'disappearing', 'announceOnly', 'editInfo', 'addMembers', 'joinApproval', 'encrypted'],
      space: [],
      disappearing: [0, 30, 5 * 60, HOUR, 8 * HOUR, DAY, 7 * DAY, 28 * DAY],
      disappearingFree: true,
      nameMax: 32,
      topicMax: 480,
    },
    reactions: { exclusive: true, freeText: false },
    attachments: { bytes: MAX_UPLOAD, files: 10 },
    group: { noun: 'group', who: 'known', mode: 'add', name: 'required', nameMax: 32, min: 1, max: 10 },
    poll: { minOptions: 2, maxOptions: 10, questionMax: 200, optionMax: 150, voteChangeable: true },
    pinDurations: [24 * 3600, 7 * 24 * 3600, 30 * 24 * 3600, null],
    bioLimit: 140,
    editWindow: 24 * 3_600_000,
    mentions: true,
  },
  matrix: {
    meta: { name: 'Matrix', color: '#0DBD8B', spaceNoun: 'space', sectionNoun: 'subspace' },
    features: ['chat', 'spaces'],
    about: {
      conversation: ['name', 'topic', 'avatar', 'announceOnly', 'joinRule', 'history', 'encrypted'],
      space: ['name', 'topic', 'avatar', 'joinRule'],
      nameMax: 255,
    },
    reactions: { exclusive: false, freeText: true },
    attachments: { bytes: MAX_UPLOAD - 1024 * 1024, files: 10 },
    group: { noun: 'room', who: 'known', mode: 'invite', name: 'required', nameMax: 255, min: 1, max: 10 },
    presence: true,
    mentions: true,
  },
  whatsapp: {
    meta: { name: 'WhatsApp', color: '#1DAA61', spaceNoun: 'community', sectionNoun: 'section' },
    features: ['chat', 'spaces'],
    about: {
      conversation: ['name', 'topic', 'avatar', 'disappearing', 'announceOnly', 'editInfo', 'addMembers', 'joinApproval', 'encrypted'],
      space: ['name', 'topic', 'avatar', 'addMembers', 'joinApproval'],
      disappearing: [0, DAY, 7 * DAY, 90 * DAY],
      nameMax: 100,
      topicMax: 2048,
    },
    reactions: { exclusive: true, freeText: false },
    attachments: { bytes: MAX_UPLOAD, files: 10 },
    bioLimit: 139,
    mentions: true,
  },
  telegram: {
    meta: { name: 'Telegram', color: '#2AABEE', spaceNoun: 'group', sectionNoun: 'folder' },
    features: ['chat', 'notices', 'spaces'],
    about: {
      conversation: ['name', 'topic', 'avatar', 'slowMode', 'joinApproval'],
      space: ['name', 'topic', 'avatar'],
      slowMode: [0, 10, 30, 60, 5 * 60, 15 * 60, HOUR],
      nameMax: 128,
      topicMax: 255,
    },
    // One reaction each without Premium.
    reactions: { exclusive: true, freeText: false },
    attachments: { bytes: MAX_UPLOAD, files: 10 },
    group: { noun: 'group', who: 'known', mode: 'add', name: 'required', nameMax: 128, min: 1, max: 10 },
    editWindow: 48 * 3_600_000,
    presence: true,
    mentions: true,
  },
  gmessages: {
    meta: { name: 'Google Messages', color: '#1A73E8', spaceNoun: 'group', sectionNoun: 'section' },
    features: ['chat'],
    about: {
      conversation: ['name'],
      space: [],
      nameMax: 100,
    },
    // RCS reactions; SMS has none.
    reactions: { exclusive: true, freeText: false },
    // RCS takes large files; a carrier's MMS fallback may not.
    attachments: { bytes: MAX_UPLOAD, files: 10 },
    mentions: true,
  },
  messenger: {
    meta: { name: 'Messenger', color: '#0866FF', spaceNoun: 'group', sectionNoun: 'section' },
    features: ['chat'],
    about: {
      conversation: ['name', 'avatar'],
      space: [],
    },
    // One reaction each, any emoji.
    reactions: { exclusive: true, freeText: false },
    attachments: { bytes: MAX_UPLOAD, files: 10 },
  },
  instagram: {
    meta: { name: 'Instagram', color: '#FF0069', spaceNoun: 'group', sectionNoun: 'section' },
    features: ['chat'],
    about: {
      conversation: ['name', 'avatar'],
      space: [],
    },
    reactions: { exclusive: true, freeText: false },
    attachments: { bytes: MAX_UPLOAD, files: 10 },
  },
  x: {
    meta: { name: 'X', color: '#000000', spaceNoun: 'group', sectionNoun: 'section' },
    features: ['chat', 'feed'],
    // XChat groups: a name of up to 32 characters, a picture and a description of up to 500 (X's web client).
    about: {
      conversation: ['name', 'avatar', 'topic'],
      space: [],
      nameMax: 32,
      topicMax: 500,
    },
    // XChat keeps a set per person (its reaction table's key includes the emoji); any emoji.
    reactions: { exclusive: false, freeText: false },
    // A direct message carries one photo, GIF or video.
    attachments: { bytes: MAX_UPLOAD, files: 1 },
    // XChat (X's web client): New message → Create a group, people its search offers as addable, a name of up to 32.
    group: { noun: 'group', who: 'known', mode: 'add', name: 'optional', nameMax: 32, min: 1, max: 10 },
    posts: posts.X_RULES,
    mentions: true,
  },
  email: {
    meta: { name: 'Email', color: '#5B7083', spaceNoun: 'mailbox', sectionNoun: 'folder' },
    features: ['mail'],
    // Mail has no conversations or spaces to set anything on.
    about: {
      conversation: [],
      space: [],
    },
    // Mail has no reactions.
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    // dither-accounts' mail.attachment and OutgoingFile: 25 MB a file.
    attachments: { bytes: MAX_UPLOAD, files: 20 },
  },
  calendar: {
    meta: { name: 'Calendar', color: '#7E57C2', spaceNoun: 'calendar', sectionNoun: 'section' },
    features: ['chat', 'calendar'],
    // Nor have the calendar's chats.
    about: {
      conversation: [],
      space: [],
    },
    // The calendar's chats have none either.
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    // Words only.
    attachments: { bytes: 0, files: 0 },
  },
  t3: {
    meta: { name: 'T3 Code', color: '#E5484D', spaceNoun: 'project', sectionNoun: 'section' },
    features: ['chat'],
    about: {
      conversation: [],
      space: [],
    },
    // Nor a coding agent's threads.
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    // A turn sent to a T3 thread is words (dither-accounts' docs/t3.md).
    attachments: { bytes: 0, files: 0 },
  },
  mastodon: {
    meta: { name: 'Mastodon', color: '#6364FF', spaceNoun: 'server', sectionNoun: 'section' },
    // Posts only, on the Feed page (docs/feed.md): no chats.
    features: ['feed'],
    // Networks of posts: their feed and posts conversations are read-only (docs/feed.md).
    about: { conversation: [], space: [] },
    // Networks of posts: a post is liked (favourited, upvoted) on the Feed page, never reacted to as a message.
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    // Networks of posts send no messages; a post's pictures are compose.ts's (POST_RULES media).
    attachments: { bytes: 0, files: 0 },
    posts: posts.MASTODON_RULES,
    postsOnly: true,
  },
  reddit: {
    meta: { name: 'Reddit', color: '#FF4500', spaceNoun: 'subreddit', sectionNoun: 'section' },
    features: ['feed'],
    about: { conversation: [], space: [] },
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    attachments: { bytes: 0, files: 0 },
    posts: posts.REDDIT_RULES,
    postsOnly: true,
  },
  lemmy: {
    meta: { name: 'Lemmy', color: '#00BC8C', spaceNoun: 'community', sectionNoun: 'section' },
    features: ['feed'],
    about: { conversation: [], space: [] },
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    attachments: { bytes: 0, files: 0 },
    posts: posts.LEMMY_RULES,
    postsOnly: true,
  },
  substack: {
    meta: { name: 'Substack', color: '#FF6719', spaceNoun: 'publication', sectionNoun: 'section' },
    features: ['feed'],
    about: { conversation: [], space: [] },
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    attachments: { bytes: 0, files: 0 },
    posts: posts.SUBSTACK_RULES,
    postsOnly: true,
  },
  bluesky: {
    // Bluesky has no communities: a space is never made, the noun only names one if it were.
    meta: { name: 'Bluesky', color: '#0085FF', spaceNoun: 'feed', sectionNoun: 'section' },
    features: ['feed'],
    about: { conversation: [], space: [] },
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    attachments: { bytes: 0, files: 0 },
    posts: posts.BLUESKY_RULES,
    postsOnly: true,
  },
  lesswrong: {
    // LessWrong has no communities either: posts carry tags, so a space, if one were made, would be a tag.
    meta: { name: 'LessWrong', color: '#5F9B65', spaceNoun: 'tag', sectionNoun: 'section' },
    features: ['feed'],
    about: { conversation: [], space: [] },
    reactions: { exclusive: true, freeText: false, maxDistinct: 0 },
    attachments: { bytes: 0, files: 0 },
    posts: posts.LESSWRONG_RULES,
    postsOnly: true,
  },
  zulip: {
    meta: { name: 'Zulip', color: '#6492FE', spaceNoun: 'organization', sectionNoun: 'folder' },
    features: ['chat'],
    // Zulip: a channel's name, description, who may post, public or private, and whether new members see its history,
    // a topic's name (renaming moves its messages); the organization's name and description. Names are at most 60.
    about: {
      conversation: ['name', 'topic', 'announceOnly', 'joinRule', 'history'],
      space: ['name', 'topic'],
      nameMax: 60,
      topicMax: 1024,
    },
    // Zulip: any number of emoji on a message, each person once per emoji; Unicode, the organization's own and :zulip:.
    reactions: { exclusive: false, freeText: false },
    // Zulip's default upload limit (each organization may set its own: max_file_upload_size_mib); files go as links.
    attachments: { bytes: 25 * 1024 * 1024, files: 10 },
    // Zulip's group direct message: anyone in the organization, no name of its own, made by its first message.
    group: { noun: 'group conversation', who: 'known', mode: 'add', name: 'optional', nameMax: 0, min: 2, max: 50 },
    // Zulip's /poll: any number of options, each person votes for as many as they like and can change it; no end.
    poll: { minOptions: 2, maxOptions: 20, questionMax: 300, optionMax: 300, voteChangeable: true, multiOnly: true },
    presence: true,
    mentions: true,
  },
  luma: {
    // Event sites have no communities: a space, if one were made, would be a calendar (Luma's word) or a host's page.
    meta: { name: 'Luma', color: '#E0399F', spaceNoun: 'calendar', sectionNoun: 'section' },
    // Event sites: their chats and event conversations, and the Feed page's events (docs/events.md).
    features: ['chat', 'feed'],
    // Event sites: an event's name and picture are the host's, changed on the site (docs/events.md).
    about: { conversation: [], space: [] },
    // Luma's chat takes any emoji, one each; its events have no comments to react to.
    reactions: { exclusive: true, freeText: false },
    // Event sites: words only from here (a photo album is the site's own; docs/events.md).
    attachments: { bytes: 0, files: 0 },
    posts: posts.EVENT_RULES,
    event: true,
  },
  partiful: {
    meta: { name: 'Partiful', color: '#7C3AED', spaceNoun: 'host', sectionNoun: 'section' },
    features: ['chat', 'feed'],
    about: { conversation: [], space: [] },
    // Partiful: reactions on an event's comments and in its chats (Stream Chat), several per person.
    reactions: { exclusive: false, freeText: false },
    attachments: { bytes: 0, files: 0 },
    posts: posts.EVENT_RULES,
    event: true,
  },
  patreon: {
    // Patreon: each creator you support or follow is a space, their community chats its channels.
    meta: { name: 'Patreon', color: '#FF424D', spaceNoun: 'creator', sectionNoun: 'section' },
    // Patreon: DMs with creators and their community chats (a space each), and the Feed page's posts (docs/feed.md).
    features: ['chat', 'spaces', 'feed'],
    // Patreon: a creator's chats and their page are the creator's to name (docs/feed.md "Patreon").
    about: { conversation: [], space: [] },
    // Patreon: its chats are Stream Chat's, but patreon.com sends each reaction with enforce_unique: one per person, a new
    // one replacing the old. A post's like is the Feed page's.
    reactions: { exclusive: true, freeText: false },
    // Patreon: words only from here this round (docs/feed.md "Patreon").
    attachments: { bytes: 0, files: 0 },
    posts: posts.PATREON_RULES,
  },
};
