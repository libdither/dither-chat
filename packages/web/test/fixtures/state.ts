/**
 * The one mock of src/state.ts for the tests that need one (snapshot.test.ts, model-memo.test.ts, network-tables.test.ts, apps.test.ts, menu-toggle.test.ts, mention-complete.test.ts, reactions.test.ts, retention-load.test.ts, threadcache.test.ts, sidebar-threads.test.ts, faces.test.ts, and component rendering tests). Bun's module mocks
 * are the whole process's, and the first test file to load state.ts fixes what it exports for the rest: so every such
 * test uses this, which has what each of them reads. Its `db` is a real empty one (syncmodel.ts). `selfIds`: the
 * identities a test calls yours (none unless it says).
 */
import { endpointClient } from '../../src/api.ts';
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_PREFS, type Prefs } from '../../src/prefs.ts';
import { href, parseHash, type Route } from '../../src/routes.ts';
import {
  absorbIdentitiesInto,
  absorbMailThreadsInto,
  markMailThreadReadInto,
  putMailOutboxInto,
  recordReactionUsageInto,
  removeMailOutboxInto,
  replaceMailOutboxInto,
  setMailListLocalInto,
  type AbsorbIdentitiesOptions,
  type Timeline,
} from '../../src/store.ts';
import { emptyDb } from '../../src/syncmodel.ts';
import {
  accountsRev,
  convNamesRev,
  convRev,
  dataVersion,
  globalRulesRev,
  identitiesRev,
  mailRev,
  metaRev,
  placesRev,
  reactionScopeRev,
  reactionUsageRev,
  readMinute,
  requestsRev,
  rev,
  rulesRev,
  spacesRev,
  timelineRev,
} from '../../src/versions.ts';

export const db = emptyDb();
/** Empties `db` in place (the mock hands out this one object), for a test that builds its own world each time. */
export function resetDb() {
  Object.assign(db, emptyDb());
}
export const selfIds = new Set<string>();
/** Whether the live socket is open, as state.ts says it. */
export const connected = signal(false);
/** What api() answers, by path; a path with no answer fails as an unreachable hub does (a TypeError). */
export const answers = new Map<string, (opts?: { method?: string; body?: unknown; [k: string]: unknown }) => unknown>();
/** Each path api() was called with, in order. */
export const asked: string[] = [];
/** What `api` answers for any path, for a test that asks the hub (threadcache.test.ts); `answers` comes first. */
export const hub: { answer: ((path: string, opts?: { method?: string; body?: unknown; [k: string]: unknown }) => Promise<unknown>) | null } = { answer: null };

/** Routes passed to go() in tests. */
export const navigated: Route[] = [];
/** Toasts raised through toast() in tests. */
export const toasted: { title: string; body: string; kind?: string; actionLabel?: string; action?: () => void }[] = [];
/** Timeline keys requested via loadTimeline() in tests. */
export const loadedTimelines: string[] = [];
/** Timeline keys requested together by each background preview. */
export const glances: string[][] = [];

export const timelines = new Map<string, Timeline>();
export const quoted = new Map<string, P.MessageView>();
export const pending = signal<
  { tempId: string; conversationId: string; body: string; ts: number; accountId?: string; failed?: string; files?: string[]; queued?: boolean; uploading?: boolean }[]
>([]);
export const hubSends = signal<{ rows: P.SendRow[]; offset: number }>({ rows: [], offset: 0 });
export const sentHere = new Set<string>();
const typing = signal<Record<string, unknown>>({});
const toasts = signal<unknown[]>([]);
const inbox = signal<P.MessageView[]>([]);
const mailTriage = signal<P.MailTriageItem[]>([]);
const loaded = signal(false);
const noticesBoot = signal<P.NoticesBoot | null>(null);
export const notificationMessage = signal<string | null>(null);
export const notificationTapSeq = signal(0);
export const route = signal<Route>({ view: 'inbox' });
export const editing = signal<P.MessageView | null>(null);
export const savingEdits = signal<ReadonlyMap<string, { original: P.MessageView; body: string }>>(new Map());
export const deletingIds = signal<ReadonlySet<string>>(new Set());
const readProgress = signal<{ pending: number; failed: number }>({ pending: 0, failed: 0 });
const linkPhase = signal<'quiet' | 'connecting' | 'slow' | 'offline'>('quiet');
const unreachable = signal(false);
const everLinked = signal(false);
const restarting = signal<{ at: number; usualMs?: number; build?: string } | null>(null);
const nextTry = signal<number | null>(null);
const catchingUp = signal<number | null>(null);
const caught = signal<{ at: number; took: number; fresh: number; after?: 'updated' | 'restarted' | 'app'; shown?: boolean } | null>(null);
export const wokenLinks: ('wake' | 'network')[] = [];
const firstLoad = signal<{ phase: 'reach' | 'download' | 'draw'; got: number; total: number | null }>({ phase: 'reach', got: 0, total: null });
const translation = signal<{ settings: P.TranslateSettings; networks: P.Network[] } | null>(null);
const eventHooks = new Set<(ev: P.ClientEvent) => void>();
const apiHooks = new Set<unknown>();
const listUnderHooks = new Set<unknown>();
const openRouteHooks = new Set<(r: Route) => void>();
const freshHooks = new Set<() => void>();
const openHooks = new Set<unknown>();
const socketOpenHooks = new Set<() => void>();
export const editDrafts = new Map<string, string>();

/** This device's settings, as state.ts's pref() reads them and setPrefs() sets them. */
const settings = signal<Record<string, unknown>>({ ...DEFAULT_PREFS });

/** Reset shared mock state between component / call tests. */
export function resetStateMock() {
  resetDb();
  selfIds.clear();
  connected.value = false;
  answers.clear();
  asked.length = 0;
  hub.answer = null;
  navigated.length = 0;
  toasted.length = 0;
  loadedTimelines.length = 0;
  glances.length = 0;
  timelines.clear();
  quoted.clear();
  pending.value = [];
  hubSends.value = { rows: [], offset: 0 };
  sentHere.clear();
  typing.value = {};
  toasts.value = [];
  inbox.value = [];
  mailTriage.value = [];
  loaded.value = false;
  noticesBoot.value = null;
  notificationMessage.value = null;
  notificationTapSeq.value = 0;
  route.value = { view: 'inbox' };
  editing.value = null;
  savingEdits.value = new Map();
  deletingIds.value = new Set();
  readProgress.value = { pending: 0, failed: 0 };
  linkPhase.value = 'quiet';
  unreachable.value = false;
  everLinked.value = false;
  restarting.value = null;
  nextTry.value = null;
  catchingUp.value = null;
  caught.value = null;
  wokenLinks.length = 0;
  translation.value = null;
  editDrafts.clear();
  settings.value = { ...DEFAULT_PREFS };
}

const mockApi = async (path: string, opts?: { method?: string; body?: unknown; [k: string]: unknown }) => {
  asked.push(path);
  const answer = answers.get(path);
  if (answer) return answer(opts);
  if (hub.answer) return hub.answer(path, opts);
  throw new TypeError('Failed to fetch');
};

const isSelfIdentity = (id: string | null | undefined) => !!id && selfIds.has(id);
const ownAccount = (m: P.MessageView) => [...db.accounts.values()].find((a) => a.selfIdentityId === m.authorId);

export const stateMock = () => ({
  db,
  dataVersion,
  eventHooks,
  inbox,
  mailTriage,
  pref: <K extends keyof Prefs>(k: K) => settings.value[k] as Prefs[K],
  setPrefs: (p: Record<string, unknown>) => void (settings.value = { ...settings.value, ...p }),
  isSelfIdentity,
  changed: () => {},
  patchMessage: (id: string, patch: (m: P.MessageView) => P.MessageView) => {
    for (const t of timelines.values()) {
      const i = t.messages.findIndex((x) => x.id === id);
      if (i >= 0) t.messages[i] = patch(t.messages[i]);
    }
    const q = quoted.get(id);
    if (q) quoted.set(id, patch(q));
  },
  loaded,
  quoted,
  rev,
  metaRev,
  placesRev,
  mailRev,
  identitiesRev,
  accountsRev,
  spacesRev,
  rulesRev,
  globalRulesRev,
  requestsRev,
  convNamesRev,
  reactionUsageRev,
  convRev,
  reactionScopeRev,
  readMinute,
  timelineRev,
  route,
  notificationMessage,
  notificationTapSeq,
  href,
  parseHash,
  go: (r: Route) => {
    navigated.push(r);
    route.value = r;
  },
  setListUnder: () => {},
  setRouteFill: () => {},
  listUnderHooks,
  openRouteHooks,
  consumeInstantNav: () => false,
  openFromNotification: (hash: string, o?: { wake?: boolean }) => {
    if (o?.wake !== false) wokenLinks.push('wake');
    const r = parseHash(hash);
    navigated.push(r);
    route.value = r;
    for (const h of openRouteHooks) h(r);
  },
  adoptOpened: () => {},
  back: (fallback?: Route) => {
    if (!fallback) return;
    navigated.push(fallback);
    route.value = fallback;
  },
  previousRoute: () => null,
  startUpload: () => null,
  uploadsOf: () => [],
  filesOf: () => [],
  timelines,
  timelineKey: (kind: 'c' | 'p' | 'k', id: string) => `${kind}:${id}`,
  openHooks,
  loadTimeline: async (key: string) => {
    loadedTimelines.push(key);
  },
  glanceBatch: async (keys: readonly string[]) => {
    glances.push([...keys]);
  },
  jumpTo: async () => {},
  jumpInChat: async () => false,
  loadNewer: async () => {},
  toLatest: async () => {},
  openMessage: (convId: string, msgId: string) => {
    const next: Route = { view: 'inbox', conv: convId, msg: msgId };
    navigated.push(next);
    route.value = next;
  },
  connected,
  noticesBoot,
  loadMailTriage: async () => {},
  pending,
  hubSends,
  sentHere,
  typing,
  toasts,
  toast: (t: { title: string; body: string; kind?: string; actionLabel?: string; action?: () => void }) => {
    toasted.push(t);
  },
  api: mockApi,
  callEndpoint: endpointClient((path, init) => mockApi(path, { ...init })),
  apiHooks,
  absorbIdentities: (list: readonly P.IdentityView[], opts?: AbsorbIdentitiesOptions) => absorbIdentitiesInto(db, list, opts),
  absorbMailThreads: (list: readonly P.MailThreadView[], opts?: { notify?: boolean }) => absorbMailThreadsInto(db, list, opts),
  markMailThreadReadLocal: (id: string) => markMailThreadReadInto(db, id),
  putMailOutbox: (item: P.MailOutboxView, opts?: { onlyExisting?: boolean }) => putMailOutboxInto(db, item, opts),
  removeMailOutbox: (id: string) => removeMailOutboxInto(db, id),
  replaceMailOutbox: (items: readonly P.MailOutboxView[]) => replaceMailOutboxInto(db, items),
  setMailListLocal: (key: string, patch: Parameters<typeof setMailListLocalInto>[2]) => setMailListLocalInto(db, key, patch),
  recordReactionUsage: (network: P.Network, key: string, emoji?: P.CustomEmojiView) => recordReactionUsageInto(db, network, key, emoji),
  applyBootstrap: () => {},
  applyEvents: () => {},
  showsHere: () => true,
  freshHooks,
  send: async () => {},
  retrySend: () => {},
  discardSend: () => {},
  sendAction: async () => {},
  restoreOutbox: async () => {},
  openDirect: async () => ({}),
  openProfile: (id: string | null | undefined) => {
    if (id) navigated.push({ view: 'profile', identity: id });
  },
  editing,
  savingEdits,
  deletingIds,
  ownAccount,
  canEdit: (m: P.MessageView) => !m.deleted && m.kind !== 'system' && !!ownAccount(m)?.capabilities.includes('edit'),
  canDelete: (m: P.MessageView) => !m.deleted && !!ownAccount(m)?.capabilities.includes('redact'),
  startEditing: (m: P.MessageView) => {
    const r = route.value;
    if (!('conv' in r) || r.conv !== m.conversationId) {
      const next: Route = { view: 'inbox', conv: m.conversationId };
      navigated.push(next);
      route.value = next;
    }
    editing.value = m;
  },
  editDrafts,
  editMessage: async () => {},
  deleteMessage: () => {},
  readProgress,
  markAllRead: () => {},
  markRead: () => {},
  setRule: async () => {},
  saveFolders: async () => {},
  patchPlaces: async () => {},
  linkPhase,
  unreachable,
  everLinked,
  restarting,
  nextTry,
  catchingUp,
  caught,
  firstLoad,
  beforeSync: { wait: Promise.resolve() },
  offlineFrom: () => null,
  offlineSince: () => null,
  refresh: async () => {},
  hubCommit: () => null,
  afterSync: async () => {},
  socketOpenHooks,
  sayLive: () => false,
  connect: () => {},
  tryNow: async () => false,
  wakeLink: (reason: 'wake' | 'network') => {
    wokenLinks.push(reason);
  },
  translation,
  loadTranslation: async () => {},
  setTranslation: async () => {},
});
