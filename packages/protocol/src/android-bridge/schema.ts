/** Contract revision, never a new wire field. Optional fields include those absent from earlier APKs/pages.
 * Field types are TypeScript expressions. Referenced records are type-only imports in the page codec.
 */
export const revision = 1;

const rect = { x: 'number', y: 'number', w: 'number', h: 'number' };
const settings = {
  aspect: "'4:3' | '16:9'", photoQuality: "'fast' | 'quality'", videoQuality: "'720p' | '1080p' | '4k'",
  stabilize: 'boolean', mirrorFront: 'boolean', saveGallery: 'boolean', ultraHdr: 'boolean',
};
const save = { 'saveGallery?': 'boolean' };
const recording = "'idle' | 'recording' | 'paused'";
const access = "'all' | 'partial' | 'none'";
const capture = 'DeviceMedia & { captureId: string; savedToGallery: boolean }';

export const commands = {
  hello: { 'crashAck?': 'number', 'links?': 'boolean', 'shares?': 'boolean' },
  'arrived.done': { upTo: 'number' },
  'crashes.list': {},
  'crashes.take': {},
  'crashes.done': { ids: 'string[]' },
  ready: { ms: 'number', source: 'string' },
  fresh: { ms: 'number' },
  probe: { ms: 'number', at: 'number', origin: 'number' },
  call: {
    active: 'boolean', 'conversationId?': 'string', 'title?': 'string', 'phase?': "'connecting' | 'live' | 'ended'",
    'muted?': 'boolean', 'camera?': 'boolean', 'since?': 'number', 'key?': 'string', 'canMute?': 'boolean',
  },
  media: {
    state: "'playing' | 'paused' | 'none'", 'title?': 'string', 'artist?': 'string', 'album?': 'string',
    'art?': 'string | null', 'conversationId?': 'string | null', 'messageId?': 'string | null',
    'duration?': 'number', 'position?': 'number', 'rate?': 'number',
  },
  'audio.get': {},
  'audio.set': { id: 'number' },
  'push.register': { vapid: 'string' },
  'push.unregister': {},
  'push.status': {},
  theme: { bg: 'string' },
  'links.set': { kinds: 'string[]' },
  'link.done': { id: 'number', handled: 'boolean' },
  'hub.change': {},
  open: { what: "'app' | 'appInfo' | 'notifications' | 'links'", 'pkg?': 'string' },
  'upload.pick': { accountId: 'string', mode: "'files' | 'folder'" },
  'upload.pause': {},
  'upload.resume': {},
  'upload.forget': {},
  'upload.status': {},
  'device.media': { 'album?': 'string', 'before?': 'string', 'limit?': 'number' },
  'device.files': { 'path?': 'string', 'q?': 'string', 'recent?': 'boolean' },
  'device.mediaAccess': {},
  'device.filesAccess': {},
  'share.targets': { items: '{ conversationId: string; title: string; avatar?: string; files: boolean }[]' },
  'share.done': { id: 'number' },
  keyboard: { page: 'boolean' },
  file: { url: 'string', 'name?': 'string | null', 'mime?': 'string | null' },
  'notifications.clear': { items: '{ tag: string; upTo?: number }[]' },
  'notifications.list': {},
  locus: { conversationId: 'string | null' },
  'camera.open': { ...save, 'mode?': 'string', 'rect?': rect },
  'camera.close': {},
  'camera.rect': rect,
  'camera.mode': { mode: 'string' },
  'camera.flip': {},
  'camera.flash': { flash: 'FlashMode' },
  'camera.torch': { on: 'boolean' },
  'camera.zoom': { ratio: 'number' },
  'camera.exposure': { index: 'number' },
  'camera.focus': { x: 'number', y: 'number', 'lock?': 'boolean' },
  'camera.settings': Object.fromEntries(Object.entries(settings).map(([key, value]) => [key + '?', value])),
  'camera.shoot': save,
  'camera.recordStart': { ...save, 'audio?': 'boolean' },
  'camera.recordPause': {},
  'camera.recordResume': {},
  'camera.recordStop': {},
  'camera.system': {},
};

export const events = {
  resume: {},
  network: {},
  ime: { h: 'number', done: 'boolean', 'slide?': { at: 'number', ms: 'number', path: 'number[]' } },
  info: {
    version: 'string', 'distributors?': '(string | { pkg: string; label: string; batteryOk?: boolean })[]',
    'current?': 'string | null', 'notifications?': 'boolean', 'opens?': 'string[]', 'linkHosts?': 'string[]',
    'device?': { media: access, files: 'boolean', token: 'string' },
  },
  share: { id: 'number', 'conversationId?': 'string', text: 'string', files: '{ name: string; mime: string }[]' },
  upload: {
    state: "'none' | 'listing' | 'running' | 'paused' | 'error' | 'done' | 'failed'",
    'accountId?': 'string', 'source?': 'string | null', 'name?': 'string | null', 'received?': 'number',
    'size?': 'number', 'files?': 'number', 'error?': 'string | null',
  },
  'upload.error': { 'error?': 'string' },
  audio: { 'routes?': 'AudioRoute[]', 'current?': 'number | null' },
  push: { endpoint: 'string | null', 'p256dh?': 'string', 'auth?': 'string' },
  'push.error': { error: 'string', 'action?': 'string', 'pkg?': 'string', 'server?': 'string', 'http?': 'boolean' },
  link: { id: 'number', url: 'string' },
  'link.done': { accepted: 'boolean' },
  open: { hash: 'string' },
  crashes: { list: 'AppCrash[]' },
  'crashes.done': { ok: 'boolean', removed: 'number' },
  arrived: { list: 'ArrivedRecord[]' },
  'tap.context': { messageId: 'string', 'hasNewer?': 'boolean', 'cached?': 'boolean', messages: "import('@dither-chat/protocol').MessageView[]" },
  notifications: { items: '{ tag: string; ts?: number; keep?: boolean }[]' },
  'call.answer': { 'call?': 'string', 'conversationId?': 'string', 'accountId?': 'string' },
  'call.hangup': { 'key?': 'string' },
  'call.mute': { muted: 'boolean' },
  'media.do': { action: "'play' | 'pause' | 'stop' | 'seek'", 'to?': 'number' },
  'device.media': { access, items: 'DeviceMedia[]', next: 'string | null', 'albums?': 'DeviceAlbum[]' },
  'device.files': { access: 'boolean', path: 'string', entries: 'DeviceFile[]' },
  'camera.state': {
    open: 'boolean', ready: 'boolean', facing: "'back' | 'front'", canFlip: 'boolean', mode: 'string', modes: 'string[]',
    hasFlash: 'boolean', flash: 'FlashMode', torch: 'boolean', canSnapshot: 'boolean', recording, ultraHdrSupported: 'boolean',
    zoom: { ratio: 'number', min: 'number', max: 'number', presets: 'number[]' },
    exposure: { index: 'number', min: 'number', max: 'number', step: 'number' }, settings,
  },
  'camera.shot': { item: capture },
  'camera.rec': { state: recording, ms: 'number', bytes: 'number' },
  'camera.error': { code: 'string', message: 'string' },
  'camera.key': { key: "'shutter'" },
  'camera.systemResult': { items: `(${capture})[]` },
};

/** These requests may carry a rid. Their replies can also arrive unsolicited or without rid on old APKs. */
export const replies = {
  'crashes.list': 'crashes', 'crashes.take': 'crashes', 'crashes.done': 'crashes.done',
  'audio.get': 'audio', 'audio.set': 'audio', 'push.status': 'push', 'push.register': 'push',
  'link.done': 'link.done', 'upload.status': 'upload', 'device.media': 'device.media', 'device.files': 'device.files',
  'notifications.list': 'notifications',
} as const satisfies Partial<Record<keyof typeof commands, keyof typeof events>>;

/** Device.run can return just the error, with the usual reply tag and request id. */
export const errorOnly = ['device.media', 'device.files'] as const satisfies readonly (keyof typeof events)[];
