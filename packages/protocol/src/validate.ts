/**
 * Lightweight, zero-dependency runtime validation for inbound WS/IPC protocol frames:
 * - Adapter -> Hub: `AdapterEvent` (WebSocket `/adapter` and dither-accounts manager events)
 * - Hub -> Adapter: `AdapterCommand` (`HubCommand`, WebSocket `/adapter` commands)
 * - Manager -> Hub: `ManagerAccountFrame` and `ManagerEventFrame` (dither-accounts IPC)
 *
 * The validator tables are typed against `Record<AdapterEvent['t'], ...>` and
 * `Record<AdapterCommand['t'], ...>` so adding a new wire frame without updating validation
 * fails `tsc` immediately.
 */

import type { AdapterCommand, AdapterEvent } from './adapter.ts';

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

type Obj = Record<string, unknown>;
type Check = (o: Obj) => string | null;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isTarget = (v: unknown): boolean => isObj(v) && (v.kind === 'conversation' || v.kind === 'space') && isNonEmpty(v.nativeId);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const PRESENCE_STATES = new Set(['online', 'idle', 'dnd', 'offline']);
const RECEIPT_STATES = new Set(['delivered', 'read', 'played']);
const GRANT_LEVELS = new Set(['read', 'write', 'manage']);

const EVENT_CHECKS: Record<AdapterEvent['t'], Check> = {
  hello: (o) => {
    if (!isNonEmpty(o.network)) return 'hello.network must be a non-empty string';
    if (!Array.isArray(o.capabilities) || !o.capabilities.every(isStr)) return 'hello.capabilities must be a string array';
    if (o.version !== undefined && !isStr(o.version)) return 'hello.version must be a string';
    if (o.protocol !== undefined && !isNum(o.protocol)) return 'hello.protocol must be a finite number';
    return null;
  },
  status: (o) => (isNonEmpty(o.status) ? null : 'status.status must be a non-empty string'),
  gap: (o) => {
    const hasFrom = o.from !== undefined;
    const hasDropped = o.dropped !== undefined;
    if (!hasFrom && !hasDropped) return 'gap requires finite from or dropped';
    if (hasFrom && !isNum(o.from)) return 'gap.from must be a finite number';
    if (o.to !== undefined && !isNum(o.to)) return 'gap.to must be a finite number';
    if (hasDropped && (!isNum(o.dropped) || o.dropped < 0)) return 'gap.dropped must be a non-negative finite number';
    if (o.conversations !== undefined && !isStrArr(o.conversations)) return 'gap.conversations must be a string array';
    return null;
  },
  identity: (o) => (isObj(o.identity) && isNonEmpty(o.identity.nativeId) ? null : 'identity.identity.nativeId must be a non-empty string'),
  space: (o) =>
    isObj(o.space) && isNonEmpty(o.space.nativeId) && isNonEmpty(o.space.kind) && isStr(o.space.name)
      ? null
      : 'space.space requires nativeId, kind, and name',
  conversation: (o) =>
    isObj(o.conversation) && isNonEmpty(o.conversation.nativeId) && isNonEmpty(o.conversation.shape)
      ? null
      : 'conversation.conversation requires nativeId and shape',
  uploadLimits: (o) => (o.limits === null || isObj(o.limits) ? null : 'uploadLimits.limits must be an object or null'),
  leave: (o) => ((o.kind === 'space' || o.kind === 'conversation') && isNonEmpty(o.nativeId) ? null : 'leave requires kind and nativeId'),
  message: (o) => {
    if (!isObj(o.message)) return 'message.message must be an object';
    const m = o.message;
    if (!isNonEmpty(m.nativeId) || !isNonEmpty(m.conversation) || !isNonEmpty(m.author)) return 'message requires nativeId, conversation, and author';
    if (!isNum(m.ts) || !isStr(m.body)) return 'message requires finite ts and string body';
    return null;
  },
  delete: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.nativeId) ? null : 'delete requires conversation and nativeId'),
  reaction: (o) =>
    isNonEmpty(o.conversation) && isNonEmpty(o.message) && isNonEmpty(o.author) && isNonEmpty(o.key)
      ? null
      : 'reaction requires conversation, message, author, and key',
  reactionsCleared: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'reactionsCleared requires conversation and message'),
  read: (o) => (isNonEmpty(o.conversation) && isNum(o.upToTs) ? null : 'read requires conversation and finite upToTs'),
  pin: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) && isBool(o.pinned) ? null : 'pin requires conversation, message, and pinned'),
  pollUpdate: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'pollUpdate requires conversation and message'),
  role: (o) => (isTarget(o.target) && isNonEmpty(o.member) && isStr(o.role) && isBool(o.given) ? null : 'role requires target, member, role, and given'),
  customStatus: (o) => (isNonEmpty(o.who) ? null : 'customStatus requires who'),
  presence: (o) => (isNonEmpty(o.who) && isStr(o.state) && PRESENCE_STATES.has(o.state) ? null : 'presence requires who and valid state'),
  roles: (o) => (isTarget(o.target) && Array.isArray(o.roles) ? null : 'roles requires target and roles array'),
  members: (o) =>
    (isTarget(o.target) || isNonEmpty(o.space)) && Array.isArray(o.members) && (o.source === 'roster' || o.source === 'seen' || o.source === 'walk')
      ? null
      : 'members requires target or space, members array, and source',
  receipt: (o) =>
    isNonEmpty(o.conversation) && Array.isArray(o.messages) && isNonEmpty(o.who) && isStr(o.state) && RECEIPT_STATES.has(o.state) && isNum(o.ts)
      ? null
      : 'receipt requires conversation, messages, who, state, and finite ts',
  typing: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.author) ? null : 'typing requires conversation and author'),
  call: (o) => (isNonEmpty(o.call) ? null : 'call requires call id'),
  callState: (o) =>
    isObj(o.call) && isNonEmpty(o.call.nativeId) && isNonEmpty(o.call.conversation)
      ? null
      : 'callState.call requires nativeId and conversation',
  voice: (o) => (isNonEmpty(o.conversation) && Array.isArray(o.members) ? null : 'voice requires conversation and members'),
  voiceStatus: (o) => (isNonEmpty(o.conversation) && (o.text === null || isStr(o.text)) ? null : 'voiceStatus requires conversation and string|null text'),
  requests: (o) => (Array.isArray(o.requests) ? null : 'requests.requests must be an array'),
  request: (o) => (isObj(o.request) && isNonEmpty(o.request.nativeId) ? null : 'request.request requires nativeId'),
  requestGone: (o) => (isNonEmpty(o.nativeId) ? null : 'requestGone requires nativeId'),
  personAbout: (o) => (isNonEmpty(o.who) && isObj(o.about) && isNum(o.ts) ? null : 'personAbout requires who, about, and finite ts'),
  relationships: (o) => (Array.isArray(o.list) ? null : 'relationships.list must be an array'),
  relationship: (o) => (isObj(o.fact) && isNonEmpty(o.fact.identity) ? null : 'relationship.fact requires identity'),
  scheduledEvents: (o) => (isNonEmpty(o.space) && Array.isArray(o.events) ? null : 'scheduledEvents requires space and events'),
  scheduledEvent: (o) => (isObj(o.event) && isNonEmpty(o.event.nativeId) ? null : 'scheduledEvent.event requires nativeId'),
  scheduledEventGone: (o) => (isNonEmpty(o.space) && isNonEmpty(o.nativeId) ? null : 'scheduledEventGone requires space and nativeId'),
  gate: (o) => (isNonEmpty(o.space) && (o.gate === null || isObj(o.gate)) ? null : 'gate requires space and object|null gate'),
  saved: (o) => (Array.isArray(o.saved) ? null : 'saved.saved must be an array'),
  unsaved: (o) => (isNonEmpty(o.message) ? null : 'unsaved requires message'),
  reminderDue: (o) => (isObj(o.saved) ? null : 'reminderDue.saved must be an object'),
  reply: (o) => {
    if (!isNonEmpty(o.id) || !isBool(o.ok)) return 'reply requires id and boolean ok';
    if (!o.ok && !isStr(o.error)) return 'failed reply requires string error';
    return null;
  },
  log: (o) => (isStr(o.level) && LOG_LEVELS.has(o.level) && isStr(o.msg) ? null : 'log requires valid level and string msg'),
  interaction: (o) => (isObj(o.outcome) ? null : 'interaction.outcome must be an object'),
  appModal: (o) => (isObj(o.modal) ? null : 'appModal.modal must be an object'),
  story: (o) => (isObj(o.story) ? null : 'story.story must be an object'),
  storyGone: (o) => (isNonEmpty(o.nativeId) ? null : 'storyGone requires nativeId'),
  notices: (o) => (Array.isArray(o.notices) ? null : 'notices.notices must be an array'),
  selfState: (o) => (isObj(o.state) ? null : 'selfState.state must be an object'),
  ignored: (o) => (Array.isArray(o.identities) ? null : 'ignored.identities must be an array'),
  activities: (o) => (Array.isArray(o.channels) ? null : 'activities.channels must be an array'),
  activitySurface: (o) => (o.surface === null || isObj(o.surface) ? null : 'activitySurface.surface must be an object or null'),
};

const COMMAND_CHECKS: Record<AdapterCommand['t'], Check> = {
  lab: (o) => (isObj(o.lab) && isNonEmpty(o.lab.op) ? null : 'lab requires lab.op'),
  send: (o) => (isNonEmpty(o.conversation) && isStr(o.body) ? null : 'send requires conversation and string body'),
  forward: (o) =>
    isNonEmpty(o.conversation) && isObj(o.source) && isNonEmpty(o.source.conversation) && isNonEmpty(o.source.message)
      ? null
      : 'forward requires conversation and source.{conversation,message}',
  openDirect: (o) => (isNonEmpty(o.peer) ? null : 'openDirect requires peer'),
  history: (o) => (isNonEmpty(o.conversation) && isNum(o.limit) && o.limit > 0 ? null : 'history requires conversation and positive limit'),
  search: (o) => (isObj(o.scope) && isObj(o.query) && isStr(o.query.text) ? null : 'search requires scope and query.text'),
  walkMembers: (o) => (isNonEmpty(o.space) && isStr(o.query) && isNum(o.limit) ? null : 'walkMembers requires space, query, and limit'),
  mentionables: (o) => (isNonEmpty(o.conversation) && isStr(o.query) && isNum(o.limit) ? null : 'mentionables requires conversation, query, and limit'),
  threads: (o) => (isNonEmpty(o.conversation) && isBool(o.archived) && isNum(o.offset) ? null : 'threads requires conversation, archived, and offset'),
  markRead: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.upTo) ? null : 'markRead requires conversation and upTo'),
  viewed: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'viewed requires conversation and message'),
  resetSession: (o) => (isNonEmpty(o.conversation) ? null : 'resetSession requires conversation'),
  typing: (o) => (isNonEmpty(o.conversation) ? null : 'typing requires conversation'),
  react: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) && isNonEmpty(o.key) ? null : 'react requires conversation, message, and key'),
  reactionContext: (o) => (isNonEmpty(o.conversation) ? null : 'reactionContext requires conversation'),
  reactors: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) && isNonEmpty(o.key) ? null : 'reactors requires conversation, message, and key'),
  edit: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) && isStr(o.body) ? null : 'edit requires conversation, message, and body'),
  redact: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'redact requires conversation and message'),
  clearReactions: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'clearReactions requires conversation and message'),
  moderate: (o) => (isTarget(o.target) && isObj(o.action) && isNonEmpty(o.action.op) ? null : 'moderate requires target and action.op'),
  bans: (o) => (isTarget(o.target) ? null : 'bans requires target'),
  setLabel: (o) => (isNonEmpty(o.conversation) && isStr(o.text) ? null : 'setLabel requires conversation and text'),
  fetchMedia: (o) => (isNonEmpty(o.url) ? null : 'fetchMedia requires url'),
  about: (o) => (isTarget(o.target) ? null : 'about requires target'),
  configure: (o) => (isTarget(o.target) && isObj(o.change) ? null : 'configure requires target and change'),
  profile: (o) => (isNonEmpty(o.who) ? null : 'profile requires who'),
  post: (o) => (isNonEmpty(o.post) ? null : 'post requires post'),
  postAct: (o) => (isNonEmpty(o.post) && isNonEmpty(o.act) ? null : 'postAct requires post and act'),
  postVote: (o) => (isNonEmpty(o.post) && isStrArr(o.options) ? null : 'postVote requires post and options'),
  publish: (o) => (isStr(o.text) ? null : 'publish requires string text'),
  unpublish: (o) => (isNonEmpty(o.post) ? null : 'unpublish requires post'),
  home: (o) => (isNonEmpty(o.feed) ? null : 'home requires feed'),
  postReactors: (o) => (isNonEmpty(o.post) && (o.kind === 'like' || o.kind === 'repost') ? null : 'postReactors requires post and kind'),
  translate: (o) => (isNonEmpty(o.post) && isNonEmpty(o.to) ? null : 'translate requires post and to'),
  setProfile: (o) => (isObj(o.change) ? null : 'setProfile requires change'),
  call: (o) => (isNonEmpty(o.call) && isNonEmpty(o.op) ? null : 'call requires call and op'),
  declineCall: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.call) ? null : 'declineCall requires conversation and call'),
  resolve: (o) => (isObj(o.ref) ? null : 'resolve requires ref'),
  add: (o) => (isObj(o.ref) && isNonEmpty(o.action) ? null : 'add requires ref and action'),
  answer: (o) => (isNonEmpty(o.request) && isNonEmpty(o.answer) ? null : 'answer requires request and answer'),
  remove: (o) => (isNonEmpty(o.identity) && isNonEmpty(o.relationship) ? null : 'remove requires identity and relationship'),
  addMembers: (o) => (isTarget(o.target) && isStrArr(o.people) ? null : 'addMembers requires target and people'),
  createGroup: (o) => (isStrArr(o.people) ? null : 'createGroup requires people'),
  scheduledEvents: (o) => (isNonEmpty(o.space) ? null : 'scheduledEvents requires space'),
  rsvp: (o) => (isNonEmpty(o.space) && isNonEmpty(o.event) && isBool(o.interested) ? null : 'rsvp requires space, event, and interested'),
  leave: (o) => (isTarget(o.target) ? null : 'leave requires target'),
  gate: (o) => (isNonEmpty(o.space) ? null : 'gate requires space'),
  answerGate: (o) => (isNonEmpty(o.space) && isObj(o.answer) ? null : 'answerGate requires space and answer'),
  setNick: (o) => (isNonEmpty(o.space) && isStr(o.nick) ? null : 'setNick requires space and nick'),
  verify: (o) => (isNonEmpty(o.who) ? null : 'verify requires who'),
  block: (o) =>
    isObj(o.target) && (o.target.kind === 'identity' || o.target.kind === 'conversation') && isNonEmpty(o.target.nativeId)
      ? null
      : 'block requires target.{kind,nativeId}',
  setContact: (o) => (isNonEmpty(o.who) ? null : 'setContact requires who'),
  action: (o) => (isNonEmpty(o.action) ? null : 'action requires action'),
  shutdown: () => null,
  mute: (o) => (isTarget(o.target) && isBool(o.muted) ? null : 'mute requires target and muted'),
  markUnread: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.from) ? null : 'markUnread requires conversation and from'),
  markReadMany: (o) => (Array.isArray(o.items) ? null : 'markReadMany requires items'),
  appCommands: (o) => (isNonEmpty(o.conversation) ? null : 'appCommands requires conversation'),
  appAutocomplete: (o) =>
    isNonEmpty(o.conversation) && isNonEmpty(o.command) && isNonEmpty(o.app) && Array.isArray(o.options) && isStr(o.focused) && isStr(o.query)
      ? null
      : 'appAutocomplete requires conversation, command, app, options, focused, and query',
  interact: (o) => (isNonEmpty(o.conversation) && isObj(o.interaction) ? null : 'interact requires conversation and interaction'),
  stickers: (o) => (isNonEmpty(o.conversation) ? null : 'stickers requires conversation'),
  addStickerPack: (o) => (isNonEmpty(o.uri) ? null : 'addStickerPack requires uri'),
  gifs: () => null,
  storyViewed: (o) => (isNonEmpty(o.story) ? null : 'storyViewed requires story'),
  storyReply: (o) => (isNonEmpty(o.story) ? null : 'storyReply requires story'),
  pollVote: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) && isStrArr(o.options) ? null : 'pollVote requires conversation, message, and options'),
  pollCreate: (o) => (isNonEmpty(o.conversation) && isObj(o.poll) ? null : 'pollCreate requires conversation and poll'),
  pollEnd: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'pollEnd requires conversation and message'),
  suppressEmbeds: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'suppressEmbeds requires conversation and message'),
  save: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'save requires conversation and message'),
  savedList: () => null,
  nativeScheduled: () => null,
  cancelScheduled: (o) => (isNonEmpty(o.nativeId) ? null : 'cancelScheduled requires nativeId'),
  ignore: (o) => (isNonEmpty(o.identity) && isBool(o.ignored) ? null : 'ignore requires identity and ignored'),
  setPresence: (o) => (isObj(o.change) ? null : 'setPresence requires change'),
  sessions: () => null,
  followThread: (o) => (isNonEmpty(o.conversation) && isBool(o.follow) ? null : 'followThread requires conversation and follow'),
  threadNotify: (o) => (isNonEmpty(o.conversation) ? null : 'threadNotify requires conversation'),
  threadState: (o) => (isNonEmpty(o.conversation) ? null : 'threadState requires conversation'),
  createThread: (o) => (isNonEmpty(o.conversation) && isStr(o.name) ? null : 'createThread requires conversation and name'),
  createPost: (o) => (isNonEmpty(o.conversation) && isStr(o.name) && isStr(o.body) ? null : 'createPost requires conversation, name, and body'),
  crosspost: (o) => (isNonEmpty(o.conversation) && isNonEmpty(o.message) ? null : 'crosspost requires conversation and message'),
  removeMember: (o) => (isTarget(o.target) && isNonEmpty(o.who) ? null : 'removeMember requires target and who'),
  setOwner: (o) => (isTarget(o.target) && isNonEmpty(o.who) ? null : 'setOwner requires target and who'),
  setPicture: (o) => (isTarget(o.target) && (o.picture === null || isObj(o.picture)) ? null : 'setPicture requires target and picture'),
  reveal: (o) => (isNonEmpty(o.conversation) ? null : 'reveal requires conversation'),
  activity: (o) => (o.op === 'leave' || (o.op === 'join' && isNonEmpty(o.conversation) && isNonEmpty(o.app)) ? null : 'activity requires valid op'),
};

export function isKnownAdapterEventType(t: string): t is AdapterEvent['t'] {
  return Object.prototype.hasOwnProperty.call(EVENT_CHECKS, t);
}

/** Validate an inbound adapter -> hub `AdapterEvent` frame. */
export function validateAdapterEvent(frame: unknown): ValidationResult<AdapterEvent> {
  if (!isObj(frame)) return { ok: false, error: 'frame must be a JSON object' };
  const t = frame.t;
  if (!isNonEmpty(t)) return { ok: false, error: 'frame.t must be a non-empty string' };
  if (!isKnownAdapterEventType(t)) return { ok: false, error: `unknown adapter event type "${t}"` };
  const err = EVENT_CHECKS[t](frame);
  if (err) return { ok: false, error: err };
  return { ok: true, value: frame as AdapterEvent };
}

/**
 * Validate an inbound hub -> adapter command (`AdapterCommand` / `HubCommand`) frame.
 *
 * Only hub chat commands are accepted here (for example, `answer` is the chat request-answer
 * command `{ t: 'answer', id, request, answer }`). Links running under `dither-accounts`'s
 * manager must intercept manager-only control frames (`manager-going`, `{ t: 'answer', aid, ... }`)
 * before calling `validateHubCommand`.
 */
export function validateHubCommand(frame: unknown): ValidationResult<AdapterCommand> {
  if (!isObj(frame)) return { ok: false, error: 'command must be a JSON object' };
  const t = frame.t;
  if (!isNonEmpty(t)) return { ok: false, error: 'command.t must be a non-empty string' };
  if (!Object.prototype.hasOwnProperty.call(COMMAND_CHECKS, t)) return { ok: false, error: `unknown command type "${t}"` };
  if (t !== 'shutdown' && !isNonEmpty(frame.id)) return { ok: false, error: `${t} requires non-empty string id` };
  const err = COMMAND_CHECKS[t as AdapterCommand['t']](frame);
  if (err) return { ok: false, error: err };
  return { ok: true, value: frame as AdapterCommand };
}

/** Generic event envelope arriving from dither-accounts' manager (may carry chat, mail.*, notify.*, or approvals.* frames). */
export interface ManagerEventFrame {
  t: string;
  [k: string]: unknown;
}

/** Validate a manager-delivered event envelope before routing to chat/mail/notices/approvals sinks. */
export function validateManagerEvent(frame: unknown): ValidationResult<ManagerEventFrame> {
  if (!isObj(frame)) return { ok: false, error: 'manager event must be an object' };
  if (!isNonEmpty(frame.t)) return { ok: false, error: 'manager event.t must be a non-empty string' };
  return { ok: true, value: frame as ManagerEventFrame };
}

/** Account summary frame sent by dither-accounts' manager in `onAccounts`. */
export interface ManagerAccountFrame {
  id: string;
  kind: string;
  label: string;
  interfaces: string[];
  running: boolean;
  online: boolean;
  enabled: boolean;
  grants: Record<string, 'read' | 'write' | 'manage'>;
  dryRun: boolean;
  error?: string | null;
  manages?: boolean;
  liveView?: boolean;
  origin?: 'self' | 'app' | 'page' | 'import';
}

/** Validate one account entry from dither-accounts' manager `onAccounts` list. */
export function validateManagerAccount(frame: unknown): ValidationResult<ManagerAccountFrame> {
  if (!isObj(frame)) return { ok: false, error: 'manager account must be an object' };
  if (!isNonEmpty(frame.id)) return { ok: false, error: 'manager account.id must be a non-empty string' };
  if (!isNonEmpty(frame.kind)) return { ok: false, error: 'manager account.kind must be a non-empty string' };
  if (!isStr(frame.label)) return { ok: false, error: 'manager account.label must be a string' };
  if (!isStrArr(frame.interfaces)) return { ok: false, error: 'manager account.interfaces must be a string array' };
  if (!isBool(frame.running) || !isBool(frame.online) || !isBool(frame.enabled)) return { ok: false, error: 'manager account requires boolean running, online, enabled' };
  if (!isObj(frame.grants)) return { ok: false, error: 'manager account.grants must be an object' };
  for (const [k, v] of Object.entries(frame.grants)) {
    if (!isStr(v) || !GRANT_LEVELS.has(v)) return { ok: false, error: `manager account.grants.${k} has invalid level` };
  }
  if (frame.dryRun !== undefined && !isBool(frame.dryRun)) return { ok: false, error: 'manager account.dryRun must be boolean' };
  return { ok: true, value: frame as unknown as ManagerAccountFrame };
}
