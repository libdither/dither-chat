import { computed, effect, signal, type ReadonlySignal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { ATTACHMENT_LIMITS, fileBatches, LIVE_PROTOCOL, LIVE_RESUME, splitsFiles, SYNC_VERSION } from '@dither-chat/protocol';
import { leaveLayerEntry, takeOverLayers } from './phone.ts';
import { afterContent } from './boot.ts';
import { cachedTimeline, cachedTimelineAsync, copyAt, freshFromHub, pagesReady, persistSoon, touchTimeline } from './snapshot.ts';
import { waitDone, waitOn } from './waits.ts';
import { LoadsUnderWay } from './underway.ts';
import { arrivedInto, carryArrived, doneArrived, dropArrived, heldEnds, isArrivedCopy, reopenArrived, stripArrived } from './arrived.ts';
import { applyBootstrapTo, applyEventTo, applySyncTo, applyTimelineDelta, conversationMetaChanged, diffRules, identityShown, indexThreads, onlyOpens, leaveOtherTimelines, mergeInbox as merged, mergeMessages, NOT_DB, restoreRule, sameJson, streamChannelOf, prefKey, upsertInto, withRule } from './syncmodel.ts';
import { applyPresence } from './presence.ts';
import { changed, convRevsSize, evictConv, evictTimelineRev, mailChanged, notifyBootstrapReset, presenceRev, pruneConvRevs, pruneIdentityRevs, pruneTimelineRevs, reactionScopeRevsSize, reactionUsageChanged, timelineChanged, timelineRev, type ScopedChanges } from './versions.ts';
import { applyTyping, type TypingState } from './typers.ts';
import { afterFailure, openOutbox, restoredState, type OutboxEntry, type OutboxFile, type SendMedia } from './outbox.ts';
import { seenUpTo } from './sendrows.ts';
import { keepSent, keptFiles, noteSends } from './sentcopies.ts';
import { hubTransport, UploadJob, type Packer } from './upload.ts';
import { href, parseHash, type Route } from './routes.ts';
import type { InboxFilter } from './ordering.ts';
import { newTempId, parseStoredPrefs, type DirectorySort, type Prefs } from './prefs.ts';
import { applyPlanEvent, calendarAt, calendarFromBootstrap, loadPlans } from './plans.ts';
import { api, apiNetworkErrorHooks, hedged, hubFetch } from './api.ts';
import {
  CONNECT_TIMEOUT_MS,
  INITIAL_BACKOFF_MS,
  connectProbeDelayMs,
  linkPhaseAt,
  nextBackoffMs,
  nextPhaseDelayMs,
  planNudge,
  type LinkPhase,
  type NudgeReason,
  type SocketState,
} from './reconnect.ts';
import { isLoginRefusal, login, needLogin } from './login.ts';
import {
  absorbIdentities,
  advanceSyncSeq,
  db,
  eventHooks,
  inbox,
  loaded,
  mailTriage,
  noteRulesFromHub,
  patchPlacePrefsLocal,
  quoted,
  rulesGeneration,
  setFoldersLocal,
  setRulesLocal,
  spaceConvIdsInto,
  timelines,
  type Timeline,
} from './store.ts';
import { convById, holdsMail, isMailPlace, isMailThread, mailPageUrl } from './mail/chats.ts';
import { applyCalls, applyVoice, loadCalls } from './ringing.ts';
import { closeCleared, closeNotifications, readIn, tidyNotifications, trackNotification } from './shade.ts';
import { sized } from './perf.ts';
import { askConfirm, deleteMessageOptions, plainMessageBody } from './confirm.ts';
import { dismissToastsWhere, toast } from './toasts.ts';

// ------------------------------------------------------------------ data

/** What components read to re-render: scoped domain/entity signals, `rev`/`metaRev`, and one per timeline (versions.ts). */
export {
  accountsRev,
  changed,
  convNamesRev,
  convRev,
  globalRulesRev,
  identitiesRev,
  mailRev,
  metaRev,
  placesRev,
  reactionScopeRev,
  readMinute,
  requestsRev,
  rev,
  rulesRev,
  spacesRev,
  timelineRev,
} from './versions.ts';
export {
  absorbIdentities,
  absorbMailThreads,
  db,
  eventHooks,
  inbox,
  loaded,
  mailTriage,
  markMailThreadReadLocal,
  putMailOutbox,
  quoted,
  recordReactionUsage,
  removeMailOutbox,
  replaceMailOutbox,
  setMailListLocal,
  timelines,
} from './store.ts';
export const connected = signal(false);
/** Notices on this hub (docs/notices.md): whether it may read them; null when it has none. */
export const noticesBoot = signal<P.NoticesBoot | null>(null);
/** The week's mail decisions afresh (asked when Catch up or How it sorts opens: a page resumed from its snapshot holds an older list). */
export async function loadMailTriage() {
  if (db.mail.access.state === 'off') return;
  const page = await api<P.MailTriagePage>('/api/mail/triage').catch(() => null);
  if (!page) return;
  mailTriage.value = page.items;
  changed('inbox');
}

/** Thread views carry their newest decision: the week's mail decisions follow them (new mail, a read, a mark elsewhere). */
function mergeMailTriage(threads: P.MailThreadView[]) {
  const fresh = threads.map((t) => t.triage).filter((x): x is P.MailTriageItem => !!x);
  if (!fresh.length) return;
  const by = new Map(mailTriage.value.map((x) => [x.id, x]));
  let moved = false;
  for (const x of fresh) {
    const was = by.get(x.id);
    if (was && was.unread === x.unread && !!was.triage.marks?.less === !!x.triage.marks?.less && was.triage.decision === x.triage.decision) continue;
    by.set(x.id, x);
    moved = true;
  }
  if (!moved) return;
  mailTriage.value = [...by.values()].sort((a, b) => b.ts - a.ts);
  changed('inbox');
}

/** A send this device keeps until the hub has it in its queue (outbox.ts); then the hub's row is shown (sendrows.ts). */
interface PendingSend {
  tempId: string;
  conversationId: string;
  body: string;
  ts: number;
  accountId?: string;
  failed?: string;
  files?: string[];
  /** Waiting for the hub to be reachable again; it goes to the hub then, by itself. */
  queued?: boolean;
  /** Its files are still uploading (uploadsOf has their progress). */
  uploading?: boolean;
}
export const pending = signal<PendingSend[]>([]);
/**
 * The hub's send queue as it last said (docs/sync.md "The send queue"): every device's sends not yet in their chats.
 * `offset`: the hub's clock less this device's, for a countdown's seconds.
 */
export const hubSends = signal<{ rows: P.SendRow[]; offset: number }>({ rows: [], offset: 0 });
/** The sends pressed on this device since the page loaded: only these take the view to the newest end (Timeline). */
export const sentHere = new Set<string>();
/** Who is typing where, live only (typing.ts). */
export const typing = signal<TypingState>({});

export { toast };

// ------------------------------------------------------------------ prefs

export type { DirectorySort, InboxFilter };
const PREFS_KEY = 'dither-chat:prefs';
function storedPrefs(): Prefs {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PREFS_KEY);
  } catch {}
  return parseStoredPrefs(raw);
}
/**
 * Every setting in one signal, kept to this file: a component that read it whole would render again on every
 * setPrefs, whatever it changed. Opening the details panel drew every message, the list and the rail again that way,
 * and set the theme's colours again (docs/perf.md, "One setting at a time"). Read a setting with pref().
 */
const prefs = signal<Prefs>(storedPrefs());
const prefFields = new Map<keyof Prefs, ReadonlySignal<unknown>>();
/** One setting. What reads it while it renders renders again when this setting changes, and for no other. */
export function pref<K extends keyof Prefs>(k: K): Prefs[K] {
  let s = prefFields.get(k);
  if (!s) prefFields.set(k, (s = computed(() => prefs.value[k])));
  return s.value as Prefs[K];
}
export function setPrefs(p: Partial<Prefs>) {
  prefs.value = { ...prefs.value, ...p };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs.value));
  } catch {}
}

// ------------------------------------------------------------------ routing

export { href, parseHash, type Route };

export const route = signal<Route>(parseHash());
/** Only the message whose notification opened this visit. A normal link, back or a new open clears it. */
export const notificationMessage = signal<string | null>(null);
route.subscribe(() => { notificationMessage.value = null; });
/** The chat open now, by the route's `conv`: what a toast about it is tied to (`Toast.chat`). */
const openChat = (): string | undefined => {
  const r = route.value;
  return 'conv' in r ? r.conv : undefined;
};
// Leaving a chat closes the toasts that belong to it: an Undo there must not act from another chat.
effect(() => {
  const here = openChat();
  dismissToastsWhere((t) => !!t.chat && t.chat !== here);
});
/** An old link (`#/groups/…`) shows its new address, in place. */
function canonicalHash() {
  const h = href(route.value);
  if (location.hash.startsWith('#/groups') && h !== location.hash) history.replaceState(history.state, '', h);
}
canonicalHash();
// The entry the app opened on. adoptOpened shapes it once the app has its data, as a page's list may need it.
if (history.state === null) history.replaceState({ prev: null, opened: true }, '');
window.addEventListener('hashchange', (e) => {
  // An address from outside go() (typed, or a script's) makes an entry with no state yet. It gets what go() would have
  // written: the entry before it remembered, and a page's list under it.
  if (history.state === null) write(location.hash, new URL(e.oldURL).hash || null, true, null);
  route.value = parseHash();
  canonicalHash();
});

let listUnder: (to: Route, from: Route | null) => Route | null = () => null;
/** Which list to write under a page in history, going there `from` a route: App says, from pages.ts, on a phone. */
export const setListUnder = (f: (to: Route, from: Route | null) => Route | null) => void (listUnder = f);
let fill: (r: Route) => Route = (r) => r;
/** What go() adds to a route before going: App fills in a server's last channel (lastchannel.ts). */
export const setRouteFill = (f: (r: Route) => Route) => void (fill = f);
/** Told of a list entry put under page `page`, which no route change announces (activity.ts keeps a trail of entries). */
export const listUnderHooks = new Set<(list: string, page: string) => void>();
/** Called synchronously on notification open so panes and timelines begin warming before Preact renders. */
export const openRouteHooks = new Set<(r: Route) => void>();

/** One-shot timestamp for snapping the phone pager without a 280 ms slide when opened from an OS notification. */
let instantNavAt = 0;
export function consumeInstantNav(): boolean {
  if (!instantNavAt) return false;
  const fresh = performance.now() - instantNavAt < 500;
  instantNavAt = 0;
  return fresh;
}

/**
 * Open a route from an external notification click (SW postMessage or Android bridge): wake the live socket,
 * snap the phone pager immediately, navigate, and let registered warmers kick off data/chunk loads before render.
 */
export function openFromNotification(hash: string, o: { wake?: boolean } = {}) {
  if (o.wake !== false) wakeLink('wake');
  const r = parseHash(hash);
  instantNavAt = performance.now();
  go(r, false);
  if (r.view === 'inbox' && r.conv) notificationMessage.value = new URLSearchParams(hash.split('?')[1]).get('nm');
  for (const h of openRouteHooks) h(r);
}

/** Writes an entry for `h`, over the current one or after it, with the list it keeps under it first if it needs one. */
function write(h: string, prev: string | null, replace: boolean, from: Route | null) {
  const list = listUnder(parseHash(h), from);
  const under = list && href(list);
  if (under) {
    if (replace) history.replaceState({ prev }, '', under);
    else history.pushState({ prev }, '', under);
    for (const f of listUnderHooks) f(under, h);
    history.pushState({ prev: under }, '', h);
  } else if (replace) history.replaceState({ prev }, '', h);
  else history.pushState({ prev }, '', h);
}

/**
 * Each entry remembers the one before it, so a back button can tell going back from opening the list fresh.
 * Navigating closes any open sheet or panel, and takes over its history entry rather than stacking on it. On a
 * phone a list's page goes on top of that list, so back from it, by any way, shows the list (pages.ts).
 */
export function go(r: Route, replace = false) {
  r = fill(r);
  const h = href(r);
  const layered = takeOverLayers();
  if (h === location.hash && !replace) {
    if (layered) leaveLayerEntry();
    return void (route.value = parseHash(h));
  }
  if (replace) history.replaceState({ prev: history.state?.prev ?? null }, '', h);
  else write(h, location.hash, layered, parseHash());
  route.value = parseHash(h);
}

/**
 * The entry the app opened on (from a link or a notification), once there is data to say where its page lives: it
 * gets what go() would have written, a page's list under it. Only that entry: one an address typed in made before
 * then has no state until its hashchange, a task later, which writes it with the entry before it; written here first,
 * it would lose that, and Escape and back from it would go to its list instead of where you came from.
 */
export function adoptOpened() {
  if (history.state?.opened) write(location.hash, null, true, null);
}

/** Back where you came from, or to `fallback` when this page was opened directly. */
export function back(fallback: Route) {
  if (history.state?.prev) history.back();
  else go(fallback, true);
}

/** The route a back press would land on, when it is known. */
export const previousRoute = (): Route | null => (history.state?.prev ? parseHash(history.state.prev) : null);

// ------------------------------------------------------------------ http

// api() and apiHooks live in api.ts (no import of this file), so modules this file imports can call the hub.
export { api, apiHooks } from './api.ts';

// ------------------------------------------------------------------ applying hub data

/** O(1) index from selfIdentityId -> AccountView, rebuilt whenever db.accounts changes. */
let selfAccountByIdentity = new Map<string, P.AccountView>();
function rebuildSelfAccounts() {
  const m = new Map<string, P.AccountView>();
  for (const a of db.accounts.values()) if (a.selfIdentityId) m.set(a.selfIdentityId, a);
  selfAccountByIdentity = m;
}

export function applyBootstrap(b: P.Bootstrap) {
  applyBootstrapTo(db, b);
  rebuildSelfAccounts();
  noteRulesFromHub();
  pruneConvRevs(db.conversations);
  pruneIdentityRevs(db.identities, db.persons);
  pruneTimelineRevs(timelines);
  notifyBootstrapReset();
  presenceRev.value++;
  // A calendar account on the hub (plans.ts, docs/calendar.md): its plans once the socket is up (now, if it is).
  if (calendarFromBootstrap(b) && ws?.readyState === WebSocket.OPEN) afterContent(() => void loadPlans());
  noticesBoot.value = b.notices ?? null;
  if (b.sends) setHubSends(b.sends.rows, b.sends.now);
  loaded.value = true;
  changed('meta');
  mailChanged();
}

/** Change every copy of a message the client holds. */
export function patchMessage(id: string, patch: (m: P.MessageView) => P.MessageView) {
  for (const t of timelines.values()) {
    const i = t.messages.findIndex((x) => x.id === id);
    if (i >= 0) {
      const next = patch(t.messages[i]);
      carryArrived(t.messages[i], next);
      t.messages[i] = next;
      timelineChanged(t.key);
    }
  }
  const q = quoted.get(id);
  if (q) {
    quoted.set(id, patch(q));
    timelineChanged();
  }
}

/** Walk conversations and threads under a space up to `max`; returns null if the space holds more than `max`. */
const spaceConvIds = (spaceId: string, max: number) => spaceConvIdsInto(db, spaceId, max);

/** Message-request target conversation ids, for diffing which conversations gained or lost a held request. */
function requestConvIds(list: readonly P.RequestView[]): Set<string> {
  const out = new Set<string>();
  for (const r of list) if (r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id) out.add(r.target.id);
  return out;
}

/** Direct conversations belonging to a peer person, for notifying sibling directs when a route is added/removed. */
function touchPeerDirects(personId: string | null | undefined, into: Set<string>) {
  if (!personId) return;
  for (const c of db.conversations.values()) if (c.shape === 'direct' && c.peerPersonId === personId) into.add(c.id);
}

/** Classify identities about to be stored via `applyEventTo`: skips unchanged ones and checks `identityShown`. */
function classifyIdentities(list: readonly P.IdentityView[]): { shown: boolean; unasked: boolean } {
  let shown = false;
  let unasked = false;
  for (const i of list) {
    const old = db.identities.peek(i.id);
    if (old && sameJson(old, i)) continue;
    if (identityShown(db, i)) shown = true;
    else unasked = true;
  }
  return { shown, unasked };
}

export function applyEvents(events: P.ClientEvent[]) {
  let threadsDirty = false;
  let accountsDirty = false;
  let presenceChanged = false;
  let inboxBatch: P.MessageView[] | null = null;
  /** Timelines a newer message may be missing from, and that message's id. */
  const behind = new Map<string, string>();
  const regrouped = new Set<string>();
  let list = false;
  let attention = false;
  let meta = false;
  let shown = false;
  let unaskedId = false;
  let mail = false;
  let opened = false;
  let devices = false;
  const touchedConvs = new Set<string>();
  const scope: ScopedChanges = { convs: touchedConvs };
  const touchSpace = (spaceId: string) => {
    const under = spaceConvIds(spaceId, 256);
    if (under) for (const id of under) touchedConvs.add(id);
    else scope.globalRules = true;
  };
  /**
   * The conversations whose last message, counts or inbox score changed, while that is all that changed (versions.ts
   * `convsChangedSince`); null once anything else did.
   */
  let scoped: Set<string> | null = new Set();
  for (const ev of events) {
    let spaceCheck: { id: string; prevParents: string[]; prevChildSpaces: string[]; muteChanged: boolean } | null = null;
    // Mail has its own signal: chat's lists do not draw again for it.
    if (ev.t.startsWith('mail.') || ev.t === 'rung') {
      mail = true;
    } else if (ev.t === 'devices') {
      // The hub's list of devices, sent at every start: Settings shows it, and nothing a place, a count or a name reads.
      devices = true;
    } else if (!NOT_DB.has(ev.t)) {
      switch (ev.t) {
        case 'conversation': {
          const c = ev.conversation;
          const prev = db.conversations.get(c.id);
          if (!prev || !sameJson(prev, c)) {
            list = true;
            if (conversationMetaChanged(prev, c)) meta = true;
            if (scoped) scoped.add(c.id);
            touchedConvs.add(c.id);
            if (!prev || prev.name !== c.name || prev.vantages.length !== c.vantages.length || prev.vantages.some((v, idx) => v.accountId !== c.vantages[idx]?.accountId))
              scope.convNames = true;
            if (c.shape === 'thread' && c.parentId && (!prev || prev.parentId !== c.parentId || prev.archived !== c.archived)) {
              touchedConvs.add(c.parentId);
              if (prev?.parentId && prev.parentId !== c.parentId) touchedConvs.add(prev.parentId);
            }
            if (c.shape === 'direct' && (!prev || prev.peerPersonId !== c.peerPersonId)) {
              scope.convNames = true;
              touchPeerDirects(c.peerPersonId, touchedConvs);
              if (prev?.peerPersonId && prev.peerPersonId !== c.peerPersonId) touchPeerDirects(prev.peerPersonId, touchedConvs);
            }
          }
          break;
        }
        case 'conversation.removed': {
          const prev = db.conversations.get(ev.id);
          list = true;
          meta = true;
          scoped = null;
          scope.convNames = true;
          touchedConvs.add(ev.id);
          evictConv(ev.id);
          if (prev?.parentId) touchedConvs.add(prev.parentId);
          if (prev?.shape === 'direct') touchPeerDirects(prev.peerPersonId, touchedConvs);
          break;
        }
        case 'account': {
          const prev = db.accounts.get(ev.account.id);
          if (!prev || !sameJson(prev, ev.account)) {
            accountsDirty = true;
            list = true;
            scoped = null;
            scope.accounts = true;
            if (prev) shown = true;
            else meta = true;
          }
          break;
        }
        case 'account.removed':
          accountsDirty = true;
          list = true;
          meta = true;
          scoped = null;
          scope.accounts = true;
          if (db.requests.some((r) => r.accountId === ev.id)) scope.requests = true;
          break;
        case 'accountsManager':
          if (!sameJson(db.accountsManager ?? null, ev.manager ?? null)) {
            list = true;
            scoped = null;
            scope.accounts = true;
          }
          break;
        case 'person':
        case 'person.removed':
          list = true;
          shown = true;
          scoped = null;
          scope.identities = true;
          break;
        case 'identity': {
          const r = classifyIdentities([ev.identity]);
          if (r.shown) {
            list = true;
            shown = true;
            scoped = null;
            scope.identities = true;
          } else if (r.unasked) {
            unaskedId = true;
          }
          break;
        }
        case 'message': {
          list = true;
          if (ev.identities.length) {
            const r = classifyIdentities(ev.identities);
            if (r.shown) {
              shown = true;
              scope.identities = true;
            } else if (r.unasked) {
              unaskedId = true;
            }
          }
          break;
        }
        case 'message.deleted':
          list = true;
          scoped?.add(ev.conversationId);
          touchedConvs.add(ev.conversationId);
          break;
        case 'space': {
          const prev = db.spaces.get(ev.space.id);
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          const prevParents = (db.parents.get(ev.space.id) ?? []).map((e) => e.parentId);
          const prevChildSpaces = (db.children.get(ev.space.id) ?? []).filter((e) => e.childKind === 'space').map((e) => e.childId);
          const muteChanged = !prev || JSON.stringify(prev.nativeMute ?? null) !== JSON.stringify(ev.space.nativeMute ?? null);
          spaceCheck = { id: ev.space.id, prevParents, prevChildSpaces, muteChanged };
          if (muteChanged) touchSpace(ev.space.id);
          break;
        }
        case 'space.removed':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          scope.globalRules = true;
          break;
        case 'folders':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          break;
        case 'placePrefs': {
          list = true;
          scoped = null;
          if (onlyOpens(db, ev.prefs)) {
            opened = true;
          } else {
            meta = true;
            const nextKeys = new Set<string>();
            for (const p of ev.prefs) {
              const k = prefKey(p.kind, p.id);
              nextKeys.add(k);
              const prev = db.placePrefs.get(k);
              if (!prev || JSON.stringify(prev) !== JSON.stringify(p)) {
                if (p.kind === 'conversation') touchedConvs.add(p.id);
                else scope.spaces = true;
              }
            }
            for (const [k, prev] of db.placePrefs) {
              if (!nextKeys.has(k)) {
                if (prev.kind === 'conversation') touchedConvs.add(prev.id);
                else scope.spaces = true;
              }
            }
          }
          break;
        }
        case 'categories':
          list = true;
          meta = true;
          scoped = null;
          scope.spaces = true;
          break;
        case 'rules': {
          noteRulesFromHub();
          const diff = diffRules(db.rules, ev.rules);
          if (diff.any) {
            list = true;
            meta = true;
            scoped = null;
            scope.rules = true;
            for (const cid of diff.convs) {
              touchedConvs.add(cid);
              for (const tid of db.threads.get(cid) ?? []) touchedConvs.add(tid);
            }
            for (const sid of diff.spaces) touchSpace(sid);
            if (diff.broad) scope.globalRules = true;
          }
          break;
        }
        case 'requests': {
          list = true;
          scoped = null;
          scope.requests = true;
          const prevReqs = requestConvIds(db.requests);
          const nextReqs = requestConvIds(ev.requests);
          for (const id of prevReqs) if (!nextReqs.has(id)) touchedConvs.add(id);
          for (const id of nextReqs) if (!prevReqs.has(id)) touchedConvs.add(id);
          break;
        }
        case 'attention':
          attention = true;
          if (!ev.replace) {
            for (const a of ev.items) scoped?.add(a.id);
            for (const id of ev.removed) scoped?.add(id);
          } else {
            scoped = null;
          }
          break;
        default:
          list = true;
          meta = true;
          scoped = null;
          scope.allConvs = true;
          scope.identities = true;
          scope.accounts = true;
          scope.spaces = true;
          scope.rules = true;
          scope.globalRules = true;
          scope.requests = true;
          scope.convNames = true;
          scope.reactionUsage = true;
          break;
      }
    }
    if (ev.t === 'presence') {
      if (applyPresence(db.presence, ev)) presenceChanged = true;
    } else {
      threadsDirty = applyEventTo(db, ev) || threadsDirty;
    }
    if (spaceCheck) {
      const nextParents = (db.parents.get(spaceCheck.id) ?? []).map((e) => e.parentId);
      const parentsChanged =
        spaceCheck.prevParents.length !== nextParents.length ||
        nextParents.some((id, i) => spaceCheck!.prevParents[i] !== id);
      if (parentsChanged || spaceCheck.muteChanged) touchSpace(spaceCheck.id);
      const nextChildSpaces = (db.children.get(spaceCheck.id) ?? []).filter((e) => e.childKind === 'space').map((e) => e.childId);
      for (const cid of spaceCheck.prevChildSpaces) if (!nextChildSpaces.includes(cid)) touchSpace(cid);
      for (const cid of nextChildSpaces) if (!spaceCheck.prevChildSpaces.includes(cid)) touchSpace(cid);
    }
    switch (ev.t) {
      case 'person':
      case 'person.removed': {
        // People merged or split: a person timeline may now span other conversations.
        const key = 'p:' + (ev.t === 'person' ? ev.person.id : ev.id);
        if (timelines.has(key)) regrouped.add(key);
        break;
      }
      case 'conversation': {
        // A newer message this timeline has not seen: once the frame is applied, it may still be missing.
        const last = ev.conversation.lastMessage;
        const t = timelines.get('c:' + ev.conversation.id);
        if (t && !t.detached && last) behind.set(t.key, last.id);
        // And the stream of its channel (a thread new since too: it is in `db` now).
        const ch = streamChannelOf(db, ev.conversation.id);
        const kt = ch && timelines.get('k:' + ch);
        // Only a message newer than the stream holds: a thread's older last message is simply further back.
        if (kt && !kt.detached && last && last.ts >= (kt.messages[kt.messages.length - 1]?.ts ?? 0)) behind.set(kt.key, last.id);
        break;
      }
      case 'readProgress':
        readProgress.value = ev;
        break;
      case 'presence':
        break;
      case 'message': {
        const m = ev.message;
        const t = timelines.get('c:' + m.conversationId);
        const held = !!t && t.messages.some((x) => x.id === m.id);
        // Moved here from another conversation (MessageFact.moved, a Zulip topic renamed or messages moved to another
        // topic): whatever timeline still holds it from before lets it go, even where a page loaded since holds it here.
        const ch = streamChannelOf(db, m.conversationId);
        for (const k of leaveOtherTimelines(timelines.values(), m, ch)) timelineChanged(k);
        // A detached window only takes updates to what it holds: a new message would leave a silent gap.
        if (t && (!t.detached || held)) {
          upsertInto(t.messages, m);
          timelineChanged(t.key);
        }
        // Its channel's stream, every thread's messages together (docs/threads.md "The channel stream").
        const kt = ch && timelines.get('k:' + ch);
        if (kt && (!kt.detached || kt.messages.some((x) => x.id === m.id))) {
          upsertInto(kt.messages, m);
          if (kt.conversationIds && !kt.conversationIds.includes(m.conversationId)) kt.conversationIds = [...kt.conversationIds, m.conversationId];
          timelineChanged(kt.key);
        }
        const conv = db.conversations.get(m.conversationId);
        if (conv?.shape === 'direct' && conv.peerPersonId) {
          const pt = timelines.get('p:' + conv.peerPersonId);
          if (pt) {
            upsertInto(pt.messages, m);
            timelineChanged(pt.key);
          }
        }
        if (quoted.has(m.id)) {
          quoted.set(m.id, m);
          timelineChanged();
        }
        if (m.triage && m.triage.decision !== 'silent' && m.triage.decision !== 'drop') (inboxBatch ??= []).push(m);
        break;
      }
      case 'notify':
        onNotify(ev);
        break;
      // Read on some device since the hub notified about it: its notification here goes, unless it shows something
      // newer than the read (docs/notifications.md, "Read elsewhere, gone here").
      case 'cleared':
        void closeCleared(ev.reads, readHere);
        break;
      case 'mail.threads':
        mergeMailTriage(ev.threads);
        // Mail as chats: a thread's own chat, and the people on it, whose chats show it (mail/chats.ts).
        mailMoved(ev.threads.flatMap((x) => [`c:${x.id}`, ...x.personIds.map((p) => `p:${p}`)]));
        break;
      case 'mail.chats':
        // Who has an email route moves people's directs and the inbox's rows (model.ts), as a conversation does.
        list = true;
        scoped = null;
        for (const c of ev.chats) {
          touchedConvs.add(c.id);
          touchPeerDirects(c.personId, touchedConvs);
        }
        for (const id of ev.removed) touchedConvs.add(id);
        mailMoved(ev.chats.flatMap((c) => [`c:${c.id}`, `p:${c.personId}`]));
        break;
      case 'typing':
        typing.value = applyTyping(typing.value, ev, Date.now(), isSelfIdentity);
        break;
      // Calls ringing you and voice channels (ringing.ts).
      case 'calls':
        applyCalls(ev.calls, ev.active);
        break;
      case 'voice':
        applyVoice(ev.channels);
        break;
      case 'sends':
        setHubSends(ev.rows, ev.now);
        break;
      case 'resync':
        void bootstrap();
        void loadPlans();
        break;
      case 'stopping':
        hubStopping(ev.usualMs);
        break;
      // A new web build without a restart (docs/deploy.md "The web app alone"): pwa.ts checks for it now.
      case 'webBuild':
        window.dispatchEvent(new Event('dither:webbuild'));
        break;
      // The calendar's plans and whether it answers (plans.ts): signals of their own, nothing in `db`.
      case 'plans':
      case 'calendar':
        // A calendar account that came (back): its plans too.
        if (applyPlanEvent(ev)) void loadPlans();
        break;
    }
    if (eventHooks.size) for (const h of eventHooks) h(ev);
  }
  if (accountsDirty) rebuildSelfAccounts();
  if (presenceChanged) presenceRev.value++;
  if (inboxBatch) mergeInbox(inboxBatch);
  if (threadsDirty) indexThreads(db);
  for (const [key, last] of behind) {
    const t = timelines.get(key);
    if (t && !t.loading && !t.messages.some((m) => m.id === last)) void catchUp(key);
  }
  for (const key of regrouped) if (!timelines.get(key)?.loading) void catchUp(key);
  if (meta) changed('meta', undefined, scope);
  else {
    if (opened) changed('open', undefined, {});
    if (shown) changed('shown', undefined, scope);
    else if (list) changed('list', scoped ?? undefined, scope);
    else if (attention) changed('list', scoped ?? undefined, { ...scope, attentionOnly: true });
    else if (unaskedId) changed('unasked', undefined, {});
    else if (devices) changed('devices', undefined, {});
  }
  if (mail) mailChanged();
}

function mergeInbox(ms: P.MessageView[]) {
  if (!ms.length) return;
  inbox.value = merged(inbox.value, ms);
  changed('inbox');
}

export function isSelfIdentity(id: string | null | undefined): boolean {
  if (!id) return false;
  if (selfAccountByIdentity.has(id)) return true;
  const i = db.identities.get(id);
  return !!i?.personId && i.personId === db.selfPersonId;
}

// ------------------------------------------------------------------ notifications

/** Kept off this device by its own rules (docs/devices.md). The id is activity.ts's deviceId(), read here without importing it. */
function quietHere(ev: { quiet?: string[] }): boolean {
  if (!ev.quiet?.length) return false;
  try {
    return ev.quiet.includes(localStorage.getItem('dither-chat:device') ?? '');
  } catch {
    return false;
  }
}

/**
 * Only an alert shows on a page, as a toast or a system notification. A Conversation or a list row is a silent
 * notification on a phone (the hub sends it there): here its message only moves the lists and the badges.
 */
/** Whether the page holds what a notification shows as read (shade.ts). */
const readHere = readIn(db);

function alreadyReadHere(ev: Extract<P.ClientEvent, { t: 'notify' }>): boolean {
  if (ev.keep || ev.calendar || ev.noticeId || ev.ts === undefined) return false;
  const tag = ev.mailThreadId ?? ev.conversationId;
  return !!tag && readHere(tag, ev.ts, {}) === true;
}

export const showsHere = (ev: Extract<P.ClientEvent, { t: 'notify' }>) => (!ev.level || ev.level === 'push') && !quietHere(ev) && !alreadyReadHere(ev);

/**
 * After each catch-up with the hub (a start, a reconnect): notices.ts checks its own. Notifications of what was read
 * while this page was away go here (shade.ts), whether this browser was closed or only offline; `dither:tidied` marks
 * when (scripts/verify-clear.ts waits for it).
 */
export const freshHooks = new Set<() => void>([() => void tidyNotifications(readHere).then(() => performance.mark('dither:tidied'))]);

/** Whether `r` already shows the conversation, person, thread, mail route, approval chat, or notices page `ev` is about. */
function viewingNotify(r: Route, ev: Pick<Extract<P.ClientEvent, { t: 'notify' }>, 'conversationId' | 'mailThreadId' | 'noticeId' | 'approvalChat'>): boolean {
  if (ev.approvalChat && r.view === 'inbox' && r.conv === ev.approvalChat) return true;
  if (ev.noticeId && !ev.approvalChat && r.view === 'notices') return true;
  if (r.view === 'profile') return false;
  const openConv = 'conv' in r ? r.conv : undefined;
  if (openConv) {
    if (ev.conversationId === openConv || ev.mailThreadId === openConv) return true;
    if (ev.conversationId && db.conversations.get(ev.conversationId)?.parentId === openConv) return true;
    if (ev.mailThreadId && db.mail.chats.get(openConv)?.threadIds.includes(ev.mailThreadId)) return true;
  }
  const openPerson = ('person' in r ? r.person : undefined) ?? (openConv ? convById(openConv)?.peerPersonId ?? undefined : undefined);
  if (!openPerson) return false;
  if (ev.conversationId) {
    const c = convById(ev.conversationId);
    if (c?.shape === 'direct' && c.peerPersonId === openPerson) return true;
  }
  if (ev.mailThreadId) {
    for (const ch of db.mail.chats.values()) if (ch.personId === openPerson && ch.threadIds.includes(ev.mailThreadId)) return true;
  }
  return false;
}

function onNotify(ev: Extract<P.ClientEvent, { t: 'notify' }>) {
  if (!showsHere(ev)) return;
  const viewing = viewingNotify(route.value, ev) && document.visibilityState === 'visible';
  if (viewing) return;
  // A calendar reminder (docs/calendar.md) opens the calendar where it is.
  const cal = ev.calendar;
  // A notice (docs/notices.md) opens under Notices; approval notices open their own approval chat in the inbox.
  const notice = ev.noticeId;
  const approvalChat = ev.approvalChat;
  const messageId = !ev.keep && ev.messageId?.startsWith('msg_') ? ev.messageId : undefined;
  const open = cal
    ? () => go({ view: 'calendar', at: calendarAt(cal.open) })
    : approvalChat
      ? () => go({ view: 'inbox', conv: approvalChat })
      : notice
        ? () => go({ view: 'notices', notice })
        : messageId && ev.conversationId
          ? () => {
              go({ view: 'inbox', conv: ev.conversationId });
              notificationMessage.value = messageId;
            }
          : undefined;
  const conversationId = notice ? undefined : ev.conversationId;
  toast({ kind: 'notify', title: ev.title, body: ev.body, conversationId, reasons: ev.reasons, icon: ev.icon, network: ev.network, ...(open ? { action: open } : {}) }, 8000);
  if (!pref('pushEnabled') && pref('notifications') && 'Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
    // A group's own picture goes over the sender's, as in a push (delivery.ts conv).
    const c = ev.conversationId ? db.conversations.get(ev.conversationId) : undefined;
    const conv = c && c.shape !== 'direct' && c.avatar ? { shape: c.shape === 'channel' || c.shape === 'thread' ? 'channel' : 'group', icon: c.avatar } : undefined;
    const ts = ev.ts ?? c?.lastMessageAt ?? undefined;
    const silent = ev.alert === false;
    const show = (reg?: ServiceWorkerRegistration) => {
      // The worker draws the picture and the network's badge, as it does for a push (sw.js).
      // `keep`: a reminder or a held summary, which no read closes (shade.ts).
      // This fallback knows where to open, but has no push tier from which to offer notification actions.
      if (reg?.active) return reg.active.postMessage({ t: 'notify', d: { title: ev.title, body: ev.body, conversationId: ev.conversationId, tapMessageId: messageId, inbox: !ev.conversationId && !cal, icon: ev.icon, network: ev.network, nid: ev.nid, ...(ts !== undefined ? { ts } : {}), ...(silent ? { alert: false } : {}), ...(conv ? { conv } : {}), ...(cal ? { calendar: cal } : {}), ...(notice ? { noticeId: notice } : {}), ...(approvalChat ? { approvalChat } : {}), ...(ev.keep ? { keep: true } : {}) } });
      const tag = cal ? `calendar:${cal.eventKey}` : (ev.conversationId ?? 'dither-inbox');
      const data = { conversationId: ev.conversationId, messageId, inbox: !ev.conversationId && !cal, calendar: cal, notice, ...(approvalChat ? { approvalChat } : {}), ...(ts !== undefined ? { ts } : {}), ...(ev.keep ? { keep: true } : {}) };
      const opts = { body: ev.body, tag, icon: conv?.icon ?? ev.icon, silent, data };
      if (reg) reg.showNotification(ev.title, opts);
      else {
        const n = new Notification(ev.title, opts);
        n.onclick = () => {
          window.focus();
          if (open) {
            if (messageId) wakeLink('wake');
            instantNavAt = performance.now();
            open();
            for (const h of openRouteHooks) h(route.peek());
          } else {
            openFromNotification(href({ view: 'inbox', conv: ev.conversationId }));
          }
        };
        trackNotification(tag, n, data);
      }
    };
    // Not every browser has service workers, and none has them outside a secure context.
    if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then(show, () => show());
    else show();
  }
}

// ------------------------------------------------------------------ timelines

/** `c:` a conversation, `p:` a person's chat, `k:` a channel's stream: its own messages and every thread's. */
export function timelineKey(kind: 'c' | 'p' | 'k', id: string) {
  return `${kind}:${id}`;
}

/** Timeline loads under way, so that opening a glanced one while it (or an older page of it) loads goes on once it is in. */
const underWay = new LoadsUnderWay();

/**
 * Where a timeline opened came from (prefetch.ts counts them): already in memory, a glance (Catch up's, or one fetched
 * ahead), a page kept on this device (keptpages.ts), or nothing until the hub answers.
 */
type OpenedFrom = 'memory' | 'glance' | 'kept' | 'hub';
export const openHooks = new Set<(key: string, from: OpenedFrom) => void>();
const servedFrom = (key: string, from: OpenedFrom) => {
  for (const h of openHooks) h(key, from);
};

/**
 * `glance`: for a look at the newest messages without opening it (Catch up's cards): what the hub stored, not asking
 * the network for more, and not a timeline this device keeps for its next start. Opening it later does both.
 * `prefetch`: silent background fetch of an older page ahead of upward scroll; emits no loading redraw until the page
 * lands (unless promoted to a visible load by a non-prefetch call).
 */
export function loadTimeline(key: string, older = false, o: { glance?: boolean; prefetch?: boolean } = {}): Promise<void> {
  const t = timelines.get(key);
  if (t?.loading && t.glance && !o.glance && !older) {
    // Opening it while a glance, or an older page of the glanced timeline (ScrollStream), is still loading: once that
    // is in. Only on the load itself: retrying at once would find it loading again, in a microtask loop that never
    // lets its answer in (the page froze, its heap growing by the second).
    const loading = underWay.whenDone(key);
    if (loading) return loading.then(() => loadTimeline(key));
  }
  return fillTimeline(key, older, o);
}

async function fillTimeline(key: string, older: boolean, o: { glance?: boolean; prefetch?: boolean }): Promise<void> {
  let t = timelines.get(key);
  if (t?.loading) {
    // User reached the top edge while a silent prefetch was already in flight: surface the loading indicator now.
    if (older && t.prefetch && !o.prefetch) {
      t.prefetch = false;
      timelineChanged(key);
    }
    return;
  }
  if (t && !older) {
    if (!o.glance) servedFrom(key, t.glance ? (t.kept ? 'kept' : 'glance') : 'memory');
    if (t.glance && !o.glance) {
      t.glance = false;
      t.kept = false;
      touchTimeline(key);
      if (key.startsWith('c:')) {
        const id = key.slice(2);
        waitOn(key, 'network', { network: db.conversations.get(id)?.network, steps: ['network'] });
        void fromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      }
    }
    return;
  }
  let stale: Set<string> | null = null;
  if (!t) {
    // What this device kept from last time shows at once; the hub brings it up to date. Who wrote it and what it
    // quotes come along where the client holds no copies of its own, without moving `metaRev`: only this timeline
    // shows them, and it draws again below.
    let c = cachedTimeline(key);
    if (!c && !pagesReady()) {
      c = await cachedTimelineAsync(key);
      // Another call may have created the timeline while we awaited single-key IDB lookup.
      t = timelines.get(key);
      if (t) {
        if (t.loading || !older) return;
      }
    }
    if (!t) {
      stale = c ? new Set(c.messages.map((m) => m.id)) : null;
      if (c) {
        absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
        for (const m of c.quoted ?? []) if (!quoted.has(m.id)) quoted.set(m.id, m);
      }
      t = { key, messages: c?.messages ?? [], ...(c?.elsewhere ? { elsewhere: c.elsewhere } : {}), hasMore: true, loading: false, conversationIds: c?.conversationIds, from: c?.sync, ...(c && o.glance ? { kept: true } : {}) };
      timelines.set(key, t);
      // What pushes brought since, while the hub has not answered (arrived.ts).
      arrivedInto(t);
      if (!o.glance && !older) servedFrom(key, c ? 'kept' : 'hub');
      if (o.glance) t.glance = true;
      else touchTimeline(key);
    }
  }
  if (older && !t.hasMore) return;
  const silentPrefetch = older && !!o.prefetch;
  t.loading = true;
  t.older = older;
  t.prefetch = silentPrefetch;
  const over = underWay.begin(key);
  const [kind, id] = key.split(':') as ['c' | 'p' | 'k', string];
  // Opening it, step by step, for the bar over the message box (waits.ts): the hub, then the network's latest where
  // the hub asks it. A look ahead (a glance) or older messages are not an open.
  const opening = !older && !o.glance;
  // The network's step ends on its own, after this open's page is shown.
  let behind = false;
  let finished = false;
  // Opening on an already-open page whose socket is reconnecting online: fetch over HTTP in parallel with the
  // socket instead of serializing behind the handshake, then let resync/catchUp close any gap once the socket opens.
  const parallelHttp = !older && opening && everConnected && !isNavOffline() && !unreachable.peek();
  const hadSocket = ws?.readyState === WebSocket.OPEN;
  let needPostSocketCatchUp = false;
  if (opening) {
    const network = kind === 'c' && !isMailPlace(id) ? db.conversations.get(id)?.network : kind === 'k' && ownMessages(id) ? db.conversations.get(id)?.network : undefined;
    const linked = hadSocket || parallelHttp;
    waitOn(key, linked ? 'hub' : 'link', { network, steps: [...(linked ? [] : ['link' as const]), 'hub', ...(network ? ['network' as const] : [])] });
  }
  if (!silentPrefetch) timelineChanged(key);
  // A person's timeline and a channel's stream span conversations, where two messages can share a time: their cursor
  // names the message too.
  const oldest = older ? t.messages[0] : undefined;
  // Mail as chats (mail/chats.ts): an email route or a thread pages from the hub's mail, by time and id as a person's.
  const mail = kind === 'c' && isMailPlace(id);
  const before = oldest ? (kind !== 'c' || mail ? `${oldest.ts}:${encodeURIComponent(oldest.id)}` : oldest.ts) : undefined;
  const url = mail ? mailPageUrl(id) : kind === 'c' ? `/api/conversations/${id}/messages` : kind === 'k' ? `/api/conversations/${id}/stream` : `/api/chats/person:${id}/messages`;
  const fetchOnce = async (): Promise<{ status: 'ok' | 'failed'; got: number }> => {
    // A kept copy needs only what changed since it was kept: messages after its newest, and edits inside it.
    const from = t.from;
    // The hub's sync of timelines knows chat only: one with mail or their groups is asked for again.
    const caught = !older && !!from && t.messages.length > 0 && !byPages(key) ? await syncTimelines([t], () => from) : 'refused';
    if (caught === 'failed') return { status: 'failed', got: t.messages.length };
    if (!older) t.from = undefined;
    let got = t.messages.length;
    if (caught === 'refused') {
      const page = await api<P.MessagePage & { quoted?: P.MessageView[]; conversationIds?: string[] }>(`${url}?limit=60${before ? `&before=${before}` : ''}`);
      // A glance or an older page: people the client did not know yet go in without moving `metaRev`, which would
      // otherwise re-render every mounted message and sidebar row mid-scroll. One it knew and that changed still does.
      const quietIds = t.glance || older;
      absorbIdentities(page.identities, quietIds ? { quietUnasked: true } : undefined);
      if (page.quoted?.length) {
        let updated = false;
        for (const m of page.quoted) {
          if (quoted.has(m.id)) updated = true;
          quoted.set(m.id, m);
        }
        if (updated) timelineChanged();
      }
      if (stale) {
        // Kept messages the hub no longer has in this range were deleted meanwhile.
        const gotIds = new Set(page.messages.map((m) => m.id));
        const cutoff = page.hasMore ? (page.messages[0]?.ts ?? Infinity) : -Infinity;
        t.messages = t.messages.filter((m) => !stale!.has(m.id) || gotIds.has(m.id) || m.ts < cutoff);
      }
      mergeMessages(t.messages, page.messages);
      if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
      t.hasMore = page.hasMore;
      got = page.messages.length;
      if (page.conversationIds) t.conversationIds = page.conversationIds;
    }
    return { status: 'ok', got };
  };
  try {
    // After the socket (unless fetching in parallel while reconnecting), so nothing falls between page and live events.
    if (!older) {
      if (!connected.peek()) nudge('action');
      if (!parallelHttp) await socketOpen();
      if (opening) waitOn(key, 'hub');
      t.fetchedAt = Date.now();
    }
    let result: { status: 'ok' | 'failed'; got: number };
    try {
      result = await fetchOnce();
    } catch (e) {
      if (!(parallelHttp && !hadSocket && e instanceof TypeError)) throw e;
      result = { status: 'failed', got: t.messages.length };
    }
    if (result.status === 'failed' && parallelHttp && !hadSocket) {
      // Hub unreachable while disconnected: fall back to waiting on socketOpen(), then load once connected.
      if (opening) waitOn(key, 'link');
      await socketOpen();
      if (opening) waitOn(key, 'hub');
      t.fetchedAt = Date.now();
      result = await fetchOnce();
    } else if (result.status === 'ok' && parallelHttp && !hadSocket) {
      needPostSocketCatchUp = true;
    }
    // No network: what is shown stays, and the sync after the next connection brings it up to date, or a try of its
    // own when the socket outlived the blip.
    if (result.status === 'failed') return void retryKept(key);
    const got = result.got;
    // The hub's page came: pushes' copies left here while it loaded go, if the hub has caught up (arrived.ts).
    stripArrived(t);
    if (mail) {
      // Mail has no network to ask for more: the hub holds it, or asks its server itself.
    } else if (kind === 'c' && older) {
      // Stored messages ran out, which is not the start of the conversation: Discord and Matrix can backfill.
      if (!t.hasMore) t.hasMore = await fromNetwork(t, id, t.messages[0]?.ts);
    } else if (kind === 'c') {
      // Large Discord servers push live messages only for channels open in the client, so what is stored may be
      // stale: ask for the latest on open. Show what we have meanwhile, unless that is nothing. A glance asks only
      // when nothing is stored.
      if (opening) waitOn(key, 'network');
      if (got && t.glance) t.hasMore = true;
      else if (got) {
        t.hasMore = true;
        behind = true;
        void fromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      } else t.hasMore = await fromNetwork(t, id);
    } else if (kind === 'k' && ownMessages(id)) {
      // A Matrix room's stream: the room's own latest from the network, as the room alone asks (above), then the
      // stream's own page again, so what is held stays one unbroken span of every thread. Its threads' come with the
      // room's sync; a Zulip channel has none of its own.
      if (older && !t.hasMore) t.hasMore = await streamFromNetwork(t, id, t.messages[0]);
      else if (opening) {
        waitOn(key, 'network');
        behind = true;
        void streamFromNetwork(t, id).then(() => (waitDone(key), timelineChanged(key)));
      }
    }
    finished = true;
  } catch (e) {
    // The page did not come (the network, most likely): the timeline keeps what it shows and catches up later.
    console.warn('timeline not loaded', key, e);
  } finally {
    if (opening && !behind) waitDone(key, finished);
    t.loading = false;
    t.prefetch = false;
    over();
    timelineChanged(key);
    // Kept pages store only the newest messages, so paging older history needs no snapshot write mid-scroll.
    if (!older) persistSoon();
    // Fetched over HTTP before the socket finished opening: if resync() did not already cover it, catch up once live.
    if (finished && needPostSocketCatchUp) {
      void socketOpen()
        .then(() => chain)
        .then(() => {
          if (timelines.get(key) === t && !t.loading && (t.fetchedAt ?? 0) < openedAt) void catchUp(key);
        });
    }
  }
}

/** A channel that takes messages of its own (a Matrix room, a Discord text channel): not a forum of threads. */
const ownMessages = (id: string) => {
  const c = db.conversations.get(id);
  return !!c && c.variant !== 'forum' && c.variant !== 'media';
};

/** Ask the conversation's network for messages, then show what the hub stored. Returns whether there may be older ones. */
async function fromNetwork(t: Timeline, conversationId: string, beforeTs?: number): Promise<boolean> {
  const r = await api<{ count?: number; done?: boolean }>(`/api/conversations/${conversationId}/history`, { body: { beforeTs, limit: 50 } }).catch(() => null);
  if (!r?.count) return false;
  const page = await api<P.MessagePage>(`/api/conversations/${conversationId}/messages?limit=60${beforeTs ? `&before=${beforeTs}` : ''}`).catch(() => null);
  if (page) absorbIdentities(page.identities, beforeTs !== undefined ? { quietUnasked: true } : undefined);
  if (page?.messages.length) mergeMessages(t.messages, page.messages);
  return !r.done;
}

/**
 * A stream's room asked of its network (`before`: the oldest held, for older ones), then the stream's page from there:
 * the room's page alone could reach further back than the threads' messages held. Whether there may be older ones.
 */
async function streamFromNetwork(t: Timeline, channelId: string, before?: P.MessageView): Promise<boolean> {
  const r = await api<{ count?: number; done?: boolean }>(`/api/conversations/${channelId}/history`, { body: { beforeTs: before?.ts, limit: 50 } }).catch(() => null);
  if (!r?.count) return false;
  const cursor = before ? `&before=${before.ts}:${encodeURIComponent(before.id)}` : '';
  const page = await api<P.MessagePage>(`/api/conversations/${channelId}/stream?limit=60${cursor}`).catch(() => null);
  if (page) absorbIdentities(page.identities, before ? { quietUnasked: true } : undefined);
  if (page?.messages.length) mergeMessages(t.messages, page.messages);
  return !r.done || !!page?.hasMore;
}

/** Make sure a message is loaded, replacing the window around it if it is not. */
export async function jumpTo(conversationId: string, messageId: string) {
  const key = timelineKey('c', conversationId);
  if (timelines.get(key)?.messages.some((m) => m.id === messageId)) return;
  // A mail place has no page around a message (its messages are mail, not the hub's): page back to it instead.
  if (isMailPlace(conversationId)) {
    if (!(await jumpInChat(key, messageId))) toast({ kind: 'error', title: 'Message not found', body: 'It may have been moved or deleted.' });
    return;
  }
  const page = await api<P.MessageContext>(`/api/messages/${messageId}/context`).catch(() => null);
  if (!page) return toast({ kind: 'error', title: 'Message not found', body: 'It may have been deleted.' });
  absorbIdentities(page.identities);
  timelines.set(key, { key, messages: page.messages, hasMore: page.hasMore, loading: false, detached: page.hasNewer });
  timelineChanged(key);
}

/** Pages a person's chat may go back to reach a message linked to (60 each), before its route alone shows it. */
const CHAT_JUMP_PAGES = 10;

/** Once a timeline is not loading. */
function timelineIdle(key: string): Promise<void> {
  return new Promise((done) => {
    let stop: (() => void) | undefined;
    stop = effect(() => {
      timelineRev(key).value;
      if (timelines.get(key)?.loading) return;
      queueMicrotask(() => stop?.());
      done();
    });
  });
}

/**
 * Open a person's chat (`p:` timeline) or a channel's stream (`k:`) at a message: page back through every route or
 * thread until it is held, so it shows interleaved like any other. The hub has no page around a message across
 * conversations, so a message more than CHAT_JUMP_PAGES pages back is not reached: false, and the page shows its
 * route alone (Timeline.tsx PersonChat), or its thread alone (StreamPane).
 */
export async function jumpInChat(key: string, messageId: string): Promise<boolean> {
  await loadTimeline(key);
  await timelineIdle(key);
  for (let i = 0; ; i++) {
    const t = timelines.get(key);
    if (t?.messages.some((m) => m.id === messageId)) return true;
    if (!t?.hasMore || i >= CHAT_JUMP_PAGES) return false;
    await loadTimeline(key, true);
    await timelineIdle(key);
  }
}

export async function loadNewer(key: string) {
  const t = timelines.get(key);
  const lastTs = t?.messages[t.messages.length - 1]?.ts;
  if (!t?.detached || t.loading || lastTs === undefined) return;
  t.loading = true;
  const id = key.slice(2);
  try {
    const page = await api<P.MessagePage>(`/api/conversations/${id}/messages?after=${lastTs}&limit=60`);
    absorbIdentities(page.identities);
    for (const m of page.messages) upsertInto(t.messages, m);
    t.detached = page.hasMore;
  } finally {
    t.loading = false;
    timelineChanged(key);
  }
}

/** Back to the live end of a conversation. */
export function toLatest(key: string) {
  timelines.delete(key);
  return loadTimeline(key);
}

/** Open a conversation at a message. */
export function openMessage(conversationId: string, messageId: string) {
  const r = route.value;
  go(r.view === 'search' ? { view: 'search', q: r.q, conv: conversationId, msg: messageId } : { view: 'inbox', conv: conversationId, msg: messageId });
}

/** Load a timeline's newest page again, keeping what it held. */
/**
 * A timeline whose pages carry mail, which the hub's sync of timelines does not. Non-mail DMs keep their `elsewhere`
 * rows in keptpages.ts so relaunches catch up through syncTimelines without a redundant full-page re-render.
 */
function byPages(key: string): boolean {
  return holdsMail(key);
}

/** What they wrote elsewhere, by message: newer copies replace older ones. */
function mergeElsewhere(had: P.ElsewhereView[] | undefined, got: P.ElsewhereView[]): P.ElsewhereView[] {
  const by = new Map((had ?? []).map((e) => [e.messageId, e]));
  for (const e of got) by.set(e.messageId, e);
  return [...by.values()].sort((a, b) => a.ts - b.ts);
}

/**
 * A timeline with mail or elsewhere rows, brought up to date by its newest page laid over what it holds, so nothing it
 * shows goes away meanwhile.
 */
async function refreshMail(key: string) {
  const t = timelines.get(key);
  if (!t || t.loading || t.detached) return;
  const [kind, id] = [key.slice(0, 1), key.slice(2)];
  const url = kind === 'p' ? `/api/chats/person:${id}/messages` : isMailPlace(id) ? mailPageUrl(id) : `/api/conversations/${id}/messages`;
  const page = await api<P.MessagePage>(`${url}?limit=60`).catch(() => null);
  if (!page || timelines.get(key) !== t) return;
  absorbIdentities(page.identities);
  for (const m of page.messages) upsertInto(t.messages, m);
  if (page.elsewhere) t.elsewhere = mergeElsewhere(t.elsewhere, page.elsewhere);
  timelineChanged(key);
}

/** Timelines to bring up to date once a burst of mail events is over. */
const mailStale = new Set<string>();
let mailStaleTimer: ReturnType<typeof setTimeout> | undefined;
function mailMoved(keys: string[]) {
  for (const k of keys) if (timelines.has(k)) mailStale.add(k);
  if (!mailStale.size || mailStaleTimer) return;
  mailStaleTimer = setTimeout(() => {
    mailStaleTimer = undefined;
    const ks = [...mailStale];
    mailStale.clear();
    for (const k of ks) void catchUp(k);
  }, 150);
}

function reload(key: string) {
  const t = timelines.get(key);
  if (!t) return Promise.resolve();
  timelines.delete(key);
  // A glance stays one: only opening it asks the network.
  return loadTimeline(key, false, { glance: t.glance }).then(() => {
    const fresh = timelines.get(key);
    if (fresh) for (const m of t.messages) if (!isArrivedCopy(m) && !fresh.messages.some((x) => x.id === m.id)) upsertInto(fresh.messages, m);
    timelineChanged(key);
  });
}

/**
 * A kept copy whose catch-up got no answer (fillTimeline), tried again a few times, waiting longer each time,
 * unless a reconnect's sync caught it up first (that clears `from`). Where the hub cannot say, it loads afresh.
 */
function retryKept(key: string, wait = 2000) {
  setTimeout(async () => {
    const t = timelines.get(key);
    const from = t?.from;
    if (!t || !from || t.loading) return;
    const r = await syncTimelines([t], () => from);
    if (r === 'ok') {
      if (t.from === from) t.from = undefined;
      timelineChanged(key);
      persistSoon();
    } else if (r === 'refused') {
      timelines.delete(key);
      void loadTimeline(key);
    } else if (wait < 30_000) retryKept(key, wait * 2);
  }, wait);
}

const catching = new Set<string>();
/** A timeline missed something (a message stored without a live event): ask for what is newer than it holds. */
async function catchUp(key: string) {
  const t = timelines.get(key);
  const pos = db.sync;
  if (!t || catching.has(key)) return;
  catching.add(key);
  try {
    if (byPages(key)) await refreshMail(key);
    else if (!pos || (await syncTimelines([t], () => pos)) === 'refused') await reload(key);
  } finally {
    catching.delete(key);
    timelineChanged(key);
  }
}

function timelineRequest(t: Timeline, seq: number): P.SyncTimelineRequest {
  // A push's copy (arrived.ts) is not what the timeline holds: the hub is asked from the newest it sent.
  const { newest, oldest } = heldEnds(t.messages);
  return {
    key: t.key,
    seq,
    newest,
    oldest,
    ...(t.detached ? { newer: false } : {}),
    ...(t.key.startsWith('p:') || t.key.startsWith('k:') ? { conversationIds: t.conversationIds ?? [] } : {}),
  };
}

/** What a sync answer says about timelines: new and changed messages, or a fresh page where the held one was too far behind. */
function applyTimelines(r: Extract<P.SyncResponse, { sync: unknown }>) {
  absorbIdentities(r.identities);
  r.quoted.forEach((m) => quoted.set(m.id, m));
  if (r.quoted.length) timelineChanged();
  for (const tl of r.timelines) {
    const t = timelines.get(tl.key);
    if (t) {
      applyTimelineDelta(t, tl);
      timelineChanged(t.key);
    }
    // One that moved here while away goes from the timeline that held it before.
    if (tl.key.startsWith('c:') || tl.key.startsWith('k:')) for (const m of tl.messages) for (const k of leaveOtherTimelines(timelines.values(), m, streamChannelOf(db, m.conversationId))) timelineChanged(k);
  }
}

/**
 * Bring timelines up to date from the journal position each is current to. 'refused' when the hub cannot say
 * (another epoch, too old, an old hub): the caller loads them afresh. 'failed' when there was no answer.
 */
async function syncTimelines(list: Timeline[], posOf: (t: Timeline) => P.SyncPosition): Promise<'ok' | 'refused' | 'failed'> {
  const byEpoch = new Map<string, Timeline[]>();
  for (const t of list) {
    const p = posOf(t);
    if (p.v !== SYNC_VERSION) return 'refused';
    (byEpoch.get(p.epoch) ?? byEpoch.set(p.epoch, []).get(p.epoch)!).push(t);
  }
  for (const [epoch, ts] of byEpoch) {
    let r: P.SyncResponse;
    try {
      r = await api<P.SyncResponse>('/api/sync', { body: { v: SYNC_VERSION, epoch, timelines: ts.map((t) => timelineRequest(t, posOf(t).seq)) } satisfies P.SyncRequest });
    } catch (e) {
      return e instanceof TypeError ? 'failed' : 'refused';
    }
    if (r.full) return 'refused';
    applyTimelines(r);
  }
  return 'ok';
}

/** Drop a timeline fetched ahead (and its scoped signal) when not currently loading. */
export function dropGlanceTimeline(key: string): boolean {
  const t = timelines.get(key);
  if (!t) return true;
  if (!t.glance || t.loading) return false;
  timelines.delete(key);
  evictTimelineRev(key);
  return true;
}

/**
 * Prefetch multiple chat timelines in one `POST /api/sync?ahead=1` round trip instead of N sequential page fetches.
 * Kept pages with matching sync epoch send a delta cursor; cold timelines send `seq: -1` so the hub returns their
 * newest page with deduplicated identities and quoted messages across the whole batch.
 */
export async function glanceBatch(keys: readonly string[]): Promise<void> {
  const chatKeys: string[] = [];
  const fallbackKeys: string[] = [];
  for (const key of keys) {
    if (timelines.has(key)) continue;
    if (byPages(key)) fallbackKeys.push(key);
    else chatKeys.push(key);
  }
  const syncPos = db.sync;
  if (!syncPos || syncPos.v !== SYNC_VERSION || chatKeys.length <= 1) {
    for (const k of [...chatKeys, ...fallbackKeys]) await loadTimeline(k, false, { glance: true }).catch(() => {});
    return;
  }
  const active: { key: string; t: Timeline; over: () => void; req: P.SyncTimelineRequest }[] = [];
  for (const key of chatKeys) {
    if (timelines.has(key)) continue;
    let c = cachedTimeline(key);
    if (!c && !pagesReady()) c = await cachedTimelineAsync(key);
    if (timelines.has(key)) continue;
    if (c) {
      absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
      for (const m of c.quoted ?? []) if (!quoted.has(m.id)) quoted.set(m.id, m);
    }
    const t: Timeline = {
      key,
      messages: c?.messages ?? [],
      ...(c?.elsewhere ? { elsewhere: c.elsewhere } : {}),
      hasMore: true,
      loading: true,
      glance: true,
      ...(c ? { kept: true } : {}),
      conversationIds: c?.conversationIds,
      from: c?.sync,
    };
    timelines.set(key, t);
    arrivedInto(t);
    const over = underWay.begin(key);
    const canDelta = !!c?.sync && t.messages.length > 0 && c.sync.v === SYNC_VERSION && c.sync.epoch === syncPos.epoch;
    const req: P.SyncTimelineRequest = canDelta ? timelineRequest(t, c!.sync!.seq) : { key, seq: -1, newest: 0, oldest: 0 };
    active.push({ key, t, over, req });
  }
  if (active.length) {
    let refused = false;
    try {
      await socketOpen();
      const now = Date.now();
      for (const a of active) a.t.fetchedAt = now;
      const r = await api<P.SyncResponse>('/api/sync?ahead=1', {
        body: { v: SYNC_VERSION, epoch: syncPos.epoch, timelines: active.map((a) => a.req) } satisfies P.SyncRequest,
      });
      if (r.full) {
        refused = true;
      } else {
        absorbIdentities(r.identities, { quietUnasked: true });
        if (r.quoted.length) {
          let updated = false;
          for (const m of r.quoted) {
            if (quoted.has(m.id)) updated = true;
            quoted.set(m.id, m);
          }
          if (updated) timelineChanged();
        }
        const byKey = new Map(r.timelines.map((tl) => [tl.key, tl]));
        for (const a of active) {
          const tl = byKey.get(a.key);
          if (tl) {
            applyTimelineDelta(a.t, tl);
            stripArrived(a.t);
            a.t.from = undefined;
            if (a.t.messages.length && a.t.glance) a.t.hasMore = true;
            if (tl.key.startsWith('c:') || tl.key.startsWith('k:')) {
              for (const m of tl.messages) for (const k of leaveOtherTimelines(timelines.values(), m, streamChannelOf(db, m.conversationId))) timelineChanged(k);
            }
          }
        }
      }
    } catch (e) {
      console.warn('glanceBatch failed', e);
    } finally {
      for (const a of active) {
        a.t.loading = false;
        a.over();
        timelineChanged(a.key);
      }
      persistSoon();
    }
    if (refused) {
      for (const a of active) {
        timelines.delete(a.key);
        await loadTimeline(a.key, false, { glance: true }).catch(() => {});
      }
    }
  }
  for (const k of fallbackKeys) await loadTimeline(k, false, { glance: true }).catch(() => {});
}

async function loadInbox() {
  const [page] = await Promise.all([api<P.InboxPage>('/api/inbox'), loadMailTriage()]);
  absorbIdentities(page.identities);
  inbox.value = page.items.map((i) => i.message);
  // The inbox button's count is counted from the inbox (model.ts `board`); the rail's places and the badge are not.
  changed('inbox');
}

// ------------------------------------------------------------------ actions

/** A file attached in the composer starts uploading at once, a piece at a time (upload.ts, docs/uploads.md). */
export const startUpload = (f: File, opts?: { packer?: Packer | null }) => new UploadJob(f, f.name, f.type || 'application/octet-stream', opts);
/** The uploads of sends not yet through, by tempId, for their progress on the pending copy. */
const sendUploads = new Map<string, UploadJob[]>();
export const uploadsOf = (tempId: string): UploadJob[] => sendUploads.get(tempId) ?? [];
/** A send's files as kept with it, for its pending copy's tiles; once the hub has it, its photos and videos a while longer (sentcopies.ts). */
export const filesOf = (tempId: string): OutboxFile[] => outgoing.get(tempId)?.files ?? keptFiles(tempId);

/** `uploads`: the composer's uploads of `files`, one each, already under way. */
type SendOpts = { accountId?: string; replyTo?: string; files?: File[]; uploads?: UploadJob[]; media?: SendMedia; /** docs/sending.md */ silent?: boolean; mentionReplied?: boolean; /** Optional per-message file cap chosen by user ("Bunches & quality"). */ filesPerMessage?: number };
/** Sends kept on this device until the hub has them (outbox.ts): a reload or the app being closed does not lose them. */
const outbox = openOutbox(typeof indexedDB === 'undefined' ? undefined : indexedDB);
/** Sends not yet with the hub, by tempId: what they need to go out again. The outbox keeps the same. */
const outgoing = new Map<string, OutboxEntry>();
/** On their way now: a send goes to the hub once at a time, whoever asks. */
const delivering = new Set<string>();
/** Each conversation's sends go to the hub one after another, in the order they were made: the hub keeps that order. */
const postChains = new Map<string, Promise<void>>();
const setPending = (tempId: string, patch: Partial<PendingSend>) => (pending.value = pending.value.map((x) => (x.tempId === tempId ? { ...x, ...patch } : x)));
const pendingOf = (e: OutboxEntry): PendingSend => ({
  tempId: e.tempId,
  conversationId: e.conversationId,
  body: e.body,
  ts: e.ts,
  accountId: e.accountId,
  files: e.files?.map((f) => f.name),
  failed: e.failed,
});

/** This install of the app (activity.ts deviceId, read here without importing it): its own earlier sends never hold a send. */
function thisDevice(): string | undefined {
  try {
    return localStorage.getItem('dither-chat:device') ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The hub's send queue, as it says it now. A device copy the hub has a row for is through: the hub's row is shown in
 * its place from now on, and nothing of the copy is kept.
 */
function setHubSends(rows: P.SendRow[], hubNow: number) {
  hubSends.value = { rows, offset: hubNow - Date.now() };
  noteSends(rows);
  // One whose files are still coming keeps this device's copy: it uploads them on, after a reload too (carryOn).
  const known = new Set(rows.filter((r) => !r.filesComing).map((r) => r.clientId));
  const through = pending.value.filter((p) => known.has(p.tempId) && !delivering.has(p.tempId) && !carrying.has(p.tempId));
  for (const p of through) forget(p.tempId);
  if (through.length) pending.value = pending.value.filter((p) => !through.includes(p));
}

/** One row the hub answered with, put in the list at once: the socket's own list may come a moment later. */
function putHubSend(row: P.SendRow) {
  const { rows, offset } = hubSends.value;
  const i = rows.findIndex((r) => r.clientId === row.clientId);
  if (i >= 0 && rows[i].updatedAt > row.updatedAt) return;
  hubSends.value = { rows: i >= 0 ? rows.map((r, k) => (k === i ? row : r)) : [...rows, row], offset };
  noteSends(hubSends.value.rows);
}

/**
 * Shown at once as on this device. Without the hub it waits, and goes to the hub when it is back (flushOutgoing).
 *
 * More files than the network takes in one message go as several sends, each with as many as it takes, in order: the
 * words and the reply with the first (docs/uploads.md, "More files than a message takes"). Each is a send of its own,
 * with its own pending copy and retry, so a batch that fails does not send the others twice.
 */
export async function send(conversationId: string, body: string, opts: SendOpts = {}) {
  const network = db.conversations.get(conversationId)?.network;
  const maxPer = network && splitsFiles(network) ? ATTACHMENT_LIMITS[network].files : 0;
  const per = maxPer ? (opts.filesPerMessage ? Math.min(maxPer, Math.max(1, opts.filesPerMessage)) : maxPer) : 0;
  const files = opts.files ?? [];
  // What you could see as you pressed Send: the hub holds the send if more came into the chat by the time it goes.
  const seen = seenUpTo(conversationId, timelines.values()) ?? undefined;
  if (!per || files.length <= per) return sendOne(conversationId, body, opts, Date.now(), seen);
  const fileRuns = fileBatches(files, per);
  const uploadRuns = opts.uploads ? fileBatches(opts.uploads, per) : [];
  const now = Date.now();
  // All shown at once, a millisecond apart so they keep their order; then each goes once the one before is through.
  const ids = await Promise.all(
    fileRuns.map((run, k) =>
      queueSend(conversationId, k ? '' : body, { ...opts, files: run, uploads: uploadRuns[k], ...(k ? { replyTo: undefined, mentionReplied: undefined } : {}) }, now + k, seen),
    ),
  );
  for (const id of ids) if (id) await deliverInOrder(id);
}

async function sendOne(conversationId: string, body: string, opts: SendOpts, ts: number, seen?: P.SeenUpTo) {
  const tempId = await queueSend(conversationId, body, opts, ts, seen);
  if (tempId) await deliverInOrder(tempId);
}

/** Kept and shown as on this device; the tempId to deliver now, or null when it waits for the hub. */
async function queueSend(conversationId: string, body: string, opts: SendOpts, ts: number, seen?: P.SeenUpTo): Promise<string | null> {
  const tempId = newTempId();
  sentHere.add(tempId);
  if (sentHere.size > 500) {
    const first = sentHere.values().next().value;
    if (first !== undefined) sentHere.delete(first);
  }
  const e: OutboxEntry = { tempId, conversationId, body, ts, accountId: opts.accountId, replyTo: opts.replyTo, files: opts.files?.map((f) => ({ name: f.name, type: f.type, blob: f })), ...(opts.media ? { media: opts.media } : {}), ...(opts.silent ? { silent: true } : {}), ...(opts.mentionReplied === false ? { mentionReplied: false } : {}), ...(seen ? { seenUpTo: seen } : {}) };
  // Sends that wait for the hub in this chat go first, when it is back: this one waits behind them.
  const behind = pending.value.some((p) => p.conversationId === conversationId && p.queued);
  pending.value = [...pending.value, pendingOf(e)];
  outgoing.set(tempId, e);
  if (opts.uploads?.length) {
    sendUploads.set(tempId, opts.uploads);
    // Their ids go with the send as soon as the hub gives them, so a reload carries on rather than starting again.
    const ids = (e.uploads = opts.uploads.map((j) => j.id));
    opts.uploads.forEach((j, i) => (j.onId = (id) => ((ids[i] = id), outgoing.has(tempId) && void outbox.put(e))));
  }
  // Kept before it goes, so that closing the app meanwhile cannot lose it; a slow IndexedDB does not hold it up long.
  await Promise.race([outbox.put(e), new Promise((r) => setTimeout(r, 500))]);
  if (!outgoing.has(tempId)) return null;
  if (!connected.value || behind) {
    setPending(tempId, { queued: true });
    if (!connected.value) nudge('action');
    else void flushOutgoing();
    return null;
  }
  return tempId;
}

/** To the hub after the ones before it in its chat. */
function deliverInOrder(tempId: string): Promise<void> {
  const conv = outgoing.get(tempId)?.conversationId ?? '';
  const next = (postChains.get(conv) ?? Promise.resolve()).then(() => deliver(tempId));
  postChains.set(conv, next);
  void next.finally(() => postChains.get(conv) === next && postChains.delete(conv));
  return next;
}

async function deliver(tempId: string) {
  const o = outgoing.get(tempId);
  if (!o || delivering.has(tempId)) return;
  // An older one of its chat waits for the hub (its post just failed): this waits behind it, so the hub takes them in
  // the order they were made (flushOutgoing sends the oldest first).
  if (pending.value.some((p) => p.conversationId === o.conversationId && p.queued && p.ts < o.ts && p.tempId !== tempId)) {
    setPending(tempId, { queued: true });
    return;
  }
  delivering.add(tempId);
  setPending(tempId, { queued: false, failed: undefined });
  // Each file's upload: the composer's, still going or done, or one carrying on from what the hub has. `again`:
  // the hub let them expire, so each begins anew.
  const jobsFor = (again = false) => {
    const ids = (o.uploads ??= []);
    const had = sendUploads.get(tempId) ?? [];
    const jobs = o.files!.map((f, i) => {
      const prev = had[i];
      const j = !again && prev && prev.status.value !== 'cancelled' ? prev : new UploadJob(f.blob, f.name, f.type || 'application/octet-stream', { id: again ? undefined : ids[i] });
      if (prev && j !== prev) prev.cancel();
      ids[i] = j.id;
      j.onId = (id) => ((ids[i] = id), outgoing.has(tempId) && void outbox.put(o));
      // The progressive photo is what the hub has the bytes of: kept in its place, so a reload carries on the same file.
      j.onPacked = (b) => ((o.files![i] = { ...o.files![i], blob: b }), outgoing.has(tempId) && void outbox.put(o));
      return j;
    });
    sendUploads.set(tempId, jobs);
    if (outgoing.has(tempId)) void outbox.put(o);
    if (jobs.some((j) => j.status.value !== 'done')) setPending(tempId, { uploading: true });
    return jobs;
  };
  const uploadAll = async (again = false) => {
    const jobs = jobsFor(again);
    try {
      o.attachments = (await Promise.all(jobs.map((j) => j.settle()))).map((u) => u.id);
    } finally {
      setPending(tempId, { uploading: false });
    }
    if (outgoing.has(tempId)) void outbox.put(o);
  };
  const post = (attachments = o.attachments, waitForFiles = false) => {
    // `ack: 'hub'`: answered as soon as the hub has it in its queue (one tick). The clientId is kept by the hub for
    // good, so going again after a lost answer, or after a reload, is the same send, never a second one.
    const body = {
      body: o.body,
      accountId: o.accountId,
      replyTo: o.replyTo,
      attachments,
      ...(waitForFiles ? { waitForFiles: true } : {}),
      clientId: o.tempId,
      ack: 'hub',
      pressedAt: o.ts,
      device: thisDevice(),
      ...(o.seenUpTo ? { seenUpTo: o.seenUpTo } : {}),
      ...o.media,
      ...(o.silent ? { silent: true } : {}),
      ...(o.mentionReplied === false ? { mentionReplied: false } : {}),
    };
    // Given up with its socket, when that is found dead: it goes again after the next catch-up, under the same id.
    return api<P.SendAccepted>(`/api/conversations/${o.conversationId}/send`, { body, signal: link.signal });
  };
  try {
    let r: P.SendAccepted | null = null;
    let jobs: UploadJob[] | null = null;
    try {
      // Its files still uploading: handed to the hub at once (docs/uploads.md "A send the hub holds"), whose row heads
      // the chat until they are in, or, should this device go away, as far as its photos came. A file that could not
      // even begin: the old way, all of them uploaded and then the send.
      if (o.files?.length && !o.attachments) {
        jobs = jobsFor();
        const ids = await idsOf(jobs);
        if (!outgoing.has(tempId)) return;
        if (ids) r = await post(ids, true);
      }
      if (!outgoing.has(tempId)) return;
      if (!r && o.files?.length && !o.attachments) await uploadAll();
      if (!outgoing.has(tempId)) return;
      r ??= await post();
    } catch (e: any) {
      if (!outgoing.has(tempId)) return;
      // The hub let the uploads expire while this waited: make them again from the files, once (never re-uploading a raw original for a derived transform).
      if (e?.status !== 410 || !o.files?.length || jobs?.some((j) => j.derived)) throw e;
      jobs = null;
      await uploadAll(true);
      if (!outgoing.has(tempId)) return;
      r = await post();
    }
    // Discarded on this device while the POST was in flight: ask the hub to cancel it if it is still open.
    if (!outgoing.has(tempId)) {
      if (r?.row && r.row.state !== 'cancelled' && r.row.state !== 'sent') {
        void api(`/api/sends/${encodeURIComponent(tempId)}`, { body: { action: 'cancel' } satisfies P.SendAction }).catch(() => {});
      }
      return;
    }
    // The hub has it: from now on its row is shown, here and on every device.
    if (r?.row) putHubSend(r.row);
    if (r?.row?.filesComing && jobs) void carryOn(tempId, jobs);
    else {
      forget(tempId);
      pending.value = pending.value.filter((x) => x.tempId !== tempId);
    }
  } catch (e: any) {
    if (!outgoing.has(tempId)) return;
    // The hub said it has it after all (its list came on the socket meanwhile): nothing to keep.
    if (hubSends.value.rows.some((r) => r.clientId === tempId)) {
      forget(tempId);
      pending.value = pending.value.filter((x) => x.tempId !== tempId);
      return;
    }
    if (afterFailure(e, { online: connected.value }) === 'queued') {
      setPending(tempId, { queued: true });
      nudge('action');
    } else {
      o.failed = e.message;
      void outbox.put(o);
      setPending(tempId, { failed: e.message });
    }
  } finally {
    delivering.delete(tempId);
  }
}

/** Every job's hub id, once each has one; null if one ended without (failed or cancelled first). */
async function idsOf(jobs: UploadJob[]): Promise<string[] | null> {
  for (const j of jobs) {
    while (!j.id) {
      const st = j.status.value;
      if (st === 'failed' || st === 'cancelled') return null;
      await new Promise<void>((r) => {
        const off = j.progress.subscribe(() => (j.id || j.progress.peek().status !== st ? (queueMicrotask(() => off()), r()) : undefined));
      });
    }
  }
  return jobs.map((j) => j.id!);
}

/** Sends the hub took with their files still coming, whose files this device uploads on (carryOn). */
const carrying = new Set<string>();
/**
 * Once the hub's row for this send is through: sent (whole, or as far as its files came), cancelled, failed, or gone.
 * Held for you, its files may all be in, and its photos are still shown from this device's copy.
 */
const rowThrough = (clientId: string) =>
  new Promise<void>((done) => {
    const off = hubSends.subscribe((v) => {
      if (v.rows.some((r) => r.clientId === clientId && (r.filesComing || r.state === 'queued' || r.state === 'sending' || r.state === 'held' || r.state === 'unsure'))) return;
      queueMicrotask(() => off());
      done();
    });
  });

/**
 * A send the hub took with its files still coming: this device uploads them on until they are in, or until the hub's
 * row no longer waits for them (it cut them, or you cancelled it). Its copy stays, hidden behind the row, so a reload
 * carries on; a lost link leaves it waiting for the hub, and the next catch-up carries on.
 */
async function carryOn(tempId: string, jobs: UploadJob[]) {
  if (carrying.has(tempId)) return;
  carrying.add(tempId);
  let done = false;
  try {
    const through = rowThrough(tempId);
    await Promise.race([Promise.all(jobs.map((j) => j.settle())), through]);
    // All up, and the row not through yet (held for you: the chat moved on): its photos stay shown from this device's
    // copy until it goes or is cancelled, rather than as bare file names.
    await through;
    done = true;
  } catch {
    // An upload failed (the link, most likely): the hub keeps the row; this carries on when it is back.
  } finally {
    carrying.delete(tempId);
  }
  if (!outgoing.has(tempId)) return;
  if (!done) {
    setPending(tempId, { queued: true });
    return void nudge('action');
  }
  for (const j of jobs) j.stop();
  setPending(tempId, { uploading: false });
  forget(tempId);
  pending.value = pending.value.filter((x) => x.tempId !== tempId);
}

/** A send the hub has: nothing of it is kept on this device any more, but its pictures for a while (sentcopies.ts). */
function forget(tempId: string) {
  const files = outgoing.get(tempId)?.files;
  if (files) keepSent(tempId, files), noteSends(hubSends.value.rows);
  outgoing.delete(tempId);
  sendUploads.delete(tempId);
  void outbox.remove(tempId);
}

/** One at a time, oldest first: the batches of one send (and sends in a row) reach the hub in the order they were made. */
let flushing = false;
async function flushOutgoing() {
  if (flushing) return;
  flushing = true;
  try {
    for (let next; (next = pending.value.filter((p) => p.queued && !delivering.has(p.tempId)).sort((a, b) => a.ts - b.ts)[0]); ) {
      await deliverInOrder(next.tempId);
      // Still queued: the hub went away again, and its coming back flushes the rest.
      if (pending.value.some((p) => p.tempId === next.tempId && p.queued)) break;
    }
  } finally {
    flushing = false;
  }
}

/** A send the hub refused before taking it, again. */
export function retrySend(tempId: string) {
  const o = outgoing.get(tempId);
  if (!o) return;
  o.failed = undefined;
  void outbox.put(o);
  if (connected.value) return void deliverInOrder(tempId);
  setPending(tempId, { failed: undefined, queued: true });
  nudge('action');
}

/** A refused send, thrown away, and its files with it. */
export function discardSend(tempId: string) {
  const o = outgoing.get(tempId);
  for (const j of uploadsOf(tempId)) j.cancel();
  for (const id of o?.uploads ?? []) if (id) void hubTransport.cancel(id);
  sendUploads.delete(tempId);
  outgoing.delete(tempId);
  void outbox.remove(tempId);
  pending.value = pending.value.filter((x) => x.tempId !== tempId);
}

/**
 * Something you pressed on a send the hub has (sendqueue.ts): Send (held, in doubt, refused), Cancel, or Edit (the hub
 * cancels it, and its text comes back to the box, `refillBox`).
 */
export async function sendAction(clientId: string, action: P.SendAction['action'], refillBox?: (row: P.SendRow) => void) {
  try {
    const row = await api<P.SendRow>(`/api/sends/${encodeURIComponent(clientId)}`, { body: { action } satisfies P.SendAction });
    putHubSend(row);
    if ((action === 'cancel' || action === 'edit') && (outgoing.has(clientId) || pending.value.some((x) => x.tempId === clientId))) {
      discardSend(clientId);
    }
    if (action === 'edit') refillBox?.(row);
  } catch (e) {
    toast({ kind: 'error', title: action === 'send' ? 'Not sent' : 'Could not do that', body: (e as Error).message });
  }
}

/**
 * Sends kept from before this start (a reload, the app closed meanwhile): shown again where they were, and sent to
 * the hub once it is caught up with, under the same clientId. The hub answers a send it already has with its row.
 */
export async function restoreOutbox() {
  const kept = (await outbox.all()).filter((e) => !outgoing.has(e.tempId));
  if (!kept.length) return;
  const shown = kept.map((e) => {
    outgoing.set(e.tempId, e);
    return { ...pendingOf(e), ...restoredState(e) };
  });
  pending.value = [...pending.value, ...shown].sort((a, b) => a.ts - b.ts);
  // The sync after connecting sends them; if it is already done, now.
  if (connected.value && synced && !held) void flushOutgoing();
  else if (!connected.value) nudge('action');
}

export async function openDirect(accountId: string, peer: string): Promise<P.OpenedDirect> {
  const r = await api<P.OpenedDirect>('/api/directs', { body: { accountId, peer } });
  if (r.conversation) applyEvents([{ t: 'conversation', conversation: r.conversation }]);
  return r;
}

/** Whoever this identity is, as far as the hub knows. */
export function openProfile(identityId: string | null | undefined) {
  if (!identityId) return;
  const personId = db.identities.get(identityId)?.personId;
  go(personId ? { view: 'profile', person: personId } : { view: 'profile', identity: identityId });
}

/** The message the composer is rewriting. */
export const editing = signal<P.MessageView | null>(null);

export function ownAccount(m: P.MessageView) {
  return m.authorId ? selfAccountByIdentity.get(m.authorId) : undefined;
}
export const canEdit = (m: P.MessageView) => !m.deleted && m.kind !== 'system' && !!ownAccount(m)?.capabilities.includes('edit');
export const canDelete = (m: P.MessageView) => !m.deleted && !!ownAccount(m)?.capabilities.includes('redact');

/** Message ids whose edit or delete request is currently in flight (Timeline.tsx inline status marks). */
export const savingIds = signal<ReadonlySet<string>>(new Set());
export const deletingIds = signal<ReadonlySet<string>>(new Set());
const savingCount = new Map<string, number>();
const deletingCount = new Map<string, number>();
function bumpInFlight(sig: typeof savingIds, counts: Map<string, number>, id: string, delta: 1 | -1) {
  const next = (counts.get(id) ?? 0) + delta;
  if (next > 0) {
    counts.set(id, next);
    if (!sig.peek().has(id)) sig.value = new Set([...sig.peek(), id]);
  } else {
    counts.delete(id);
    if (sig.peek().has(id)) {
      const s = new Set(sig.peek());
      s.delete(id);
      sig.value = s;
    }
  }
}

function hasDraftFor(conversationId: string): boolean {
  try {
    if (localStorage.getItem(`dither-chat:draft:${conversationId}`)?.trim()) return true;
    const ch = streamChannelOf(db, conversationId);
    if (ch && localStorage.getItem(`dither-chat:draft:stream:${ch}`)?.trim()) return true;
  } catch {}
  return false;
}

function viewingConv(conversationId: string): boolean {
  const r = route.value;
  if ('conv' in r && r.conv) {
    if (r.conv === conversationId) return true;
    if (db.conversations.get(conversationId)?.parentId === r.conv) return true;
    const open = db.conversations.get(r.conv);
    const target = db.conversations.get(conversationId);
    if (open?.shape === 'direct' && target?.shape === 'direct' && open.peerPersonId && open.peerPersonId === target.peerPersonId) return true;
  }
  if ('person' in r && r.person) {
    const target = db.conversations.get(conversationId);
    if (target?.shape === 'direct' && target.peerPersonId === r.person) return true;
  }
  return false;
}

export function startEditing(m: P.MessageView) {
  if (savingIds.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  const r = route.value;
  if (!('conv' in r) || r.conv !== m.conversationId) go({ view: 'inbox', conv: m.conversationId });
  editing.value = m;
}
/** What you wrote in an edit the hub refused, by message: editing it again starts from there, not from the old text. */
export const editDrafts = new Map<string, string>();
export async function editMessage(m: P.MessageView, body: string) {
  if (savingIds.peek().has(m.id) || deletingIds.peek().has(m.id)) return;
  bumpInFlight(savingIds, savingCount, m.id, 1);
  try {
    await api(`/api/messages/${m.id}/edit`, { body: { body } });
    editDrafts.delete(m.id);
  } catch (e: any) {
    editDrafts.set(m.id, body);
    const reopen = !editing.value && !hasDraftFor(m.conversationId) && viewingConv(m.conversationId) && !deletingIds.peek().has(m.id);
    toast({
      kind: 'error',
      title: 'Could not edit',
      body: `${e.message}. What you wrote is kept: edit the message again to retry.`,
      ...(!reopen ? { action: () => startEditing(m), actionLabel: 'Edit again' } : {}),
    });
    // Back to the edit, with your text, unless you are editing something else, started a new draft, or left the chat.
    if (reopen) editing.value = m;
  } finally {
    bumpInFlight(savingIds, savingCount, m.id, -1);
  }
}
export async function deleteMessage(m: P.MessageView, force = false, plain?: (body: string, network: P.Network) => string) {
  if (deletingIds.peek().has(m.id)) return;
  if (!force && !(await askConfirm(deleteMessageOptions(m, plain ?? plainMessageBody.of)))) return;
  if (deletingIds.peek().has(m.id)) return;
  bumpInFlight(deletingIds, deletingCount, m.id, 1);
  try {
    await api(`/api/messages/${m.id}/delete`, { body: {} });
  } catch (e: any) {
    toast({ kind: 'error', title: 'Could not delete', body: e.message });
  } finally {
    bumpInFlight(deletingIds, deletingCount, m.id, -1);
  }
}

export const readProgress = signal<{ pending: number; failed: number }>({ pending: 0, failed: 0 });

/**
 * Clears here at once; the hub tells the networks at a pace they accept (readqueue.ts). `ask`: a confirm first, for a
 * server, a folder or everything; a channel and its threads go without one.
 */
export async function markAllRead(convs: P.ConversationView[], where: string, ask = true) {
  const ids = convs.filter((c) => c.vantages.some((v) => v.unread || v.mentions)).map((c) => c.id);
  if (!ids.length) return toast({ kind: 'info', title: 'Nothing unread', body: where });
  if (
    ask &&
    !(await askConfirm({
      title: `Mark ${ids.length} conversation${ids.length === 1 ? '' : 's'} read?`,
      body: `Mark ${ids.length} conversation${ids.length === 1 ? '' : 's'} read in ${where}? This also goes to the networks, and read state cannot be taken back.`,
      confirmLabel: 'Mark read',
    }))
  )
    return;
  // Their notifications on this device have done their job, as markRead's.
  void closeNotifications(ids);
  api<{ marked: number; pending: number }>('/api/read-all', { body: { conversations: ids } })
    .then((r) => (readProgress.value = { pending: r.pending, failed: 0 }))
    .catch((e) => toast({ kind: 'error', title: 'Could not mark read', body: e.message }));
}

const readTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** When markRead last closed each chat's notification: at the bottom of a chat, every scroll calls it. */
const closedAt = new Map<string, number>();
export function markRead(conversationId: string) {
  // Read here means the notification on this device has done its job, also when the page already held the chat as
  // read: read on another device first, its notification here stays until something closes it.
  const now = Date.now();
  if (now - (closedAt.get(conversationId) ?? 0) > 1000) {
    closedAt.set(conversationId, now);
    if (closedAt.size > 500) {
      const oldest = closedAt.keys().next().value;
      if (oldest !== undefined) closedAt.delete(oldest);
    }
    const closeIds = isMailPlace(conversationId)
      ? (isMailThread(conversationId) ? [conversationId] : (db.mail.chats.get(conversationId)?.threadIds ?? []))
      : [conversationId];
    void closeNotifications(closeIds);
  }
  const c = convById(conversationId);
  if (!c || !c.vantages.some((v) => v.unread || v.mentions)) return;
  clearTimeout(readTimers.get(conversationId));
  const t = setTimeout(() => {
    if (readTimers.get(conversationId) === t) readTimers.delete(conversationId);
    // Mail as chats: an email route reads its threads, a thread itself (mail/chats.ts).
    if (isMailPlace(conversationId)) {
      const threadIds = isMailThread(conversationId) ? [conversationId] : (db.mail.chats.get(conversationId)?.threadIds ?? []);
      if (threadIds.length) api('/api/mail/flag', { body: { threadIds, seen: true, clientId: `read-${conversationId}-${Date.now()}` } }).catch(() => {});
      return;
    }
    api(`/api/conversations/${conversationId}/read`, { body: {} }).catch(() => {});
  }, 600);
  readTimers.set(conversationId, t);
}

/** Latest in-flight setRule call per (scope, target), so an older failure cannot roll back a newer change. */
const ruleSeq = new Map<string, number>();
/** Pre-optimistic baseline per (scope, target) for overlapping local edits within the same hub rules generation. */
const ruleBaseline = new Map<string, { gen: number; prev: P.RuleView[] }>();
/** A rule on a place, a person or a keyword: Always alert, List only or Mute; null takes it away (Automatic). Shown at once; rolls back with a toast on failure unless a newer call or live hub rules event superseded it. */
export async function setRule(scope: P.NotifyScope, target: string | null, level: P.RuleLevel | null): Promise<boolean> {
  const norm = target ?? null;
  const key = `${scope}:${norm ?? ''}`;
  const gen = rulesGeneration();
  const seq = (ruleSeq.get(key) ?? 0) + 1;
  ruleSeq.set(key, seq);
  const { next, prev } = withRule(db.rules, scope, norm, level);
  const existing = ruleBaseline.get(key);
  const rollbackPrev = existing && existing.gen === gen ? existing.prev : prev;
  if (!existing || existing.gen !== gen) ruleBaseline.set(key, { gen, prev });
  setRulesLocal(next);
  try {
    await api('/api/rules', { method: 'PUT', body: { scope, target, level } });
    return true;
  } catch (e: any) {
    if (ruleSeq.get(key) === seq && rulesGeneration() === gen) {
      setRulesLocal(restoreRule(db.rules, scope, norm, rollbackPrev));
    }
    toast({ kind: 'error', title: 'Could not update notification setting', body: e?.message ?? String(e) });
    return false;
  } finally {
    if (ruleSeq.get(key) === seq) {
      ruleSeq.delete(key);
      ruleBaseline.delete(key);
    }
  }
}
/** Shown at once; the hub's event confirms it, and a failure resyncs. */
export function saveFolders(folders: P.FolderView[]) {
  setFoldersLocal(folders);
  return api('/api/folders', { method: 'PUT', body: { folders } }).catch(placeFailed);
}
export function patchPlaces(items: P.PlacePrefPatch[]) {
  patchPlacePrefsLocal(items);
  return api('/api/place-prefs', { method: 'PATCH', body: { items } }).catch(placeFailed);
}
function placeFailed(e: Error) {
  toast({ kind: 'error', title: 'Could not save that', body: e.message });
  bootstrap().catch(() => {});
}

// ------------------------------------------------------------------ live connection
//
// One socket for live events. Coming back (a new socket after a drop, or a cold start from the snapshot) asks the hub
// for what changed since this copy's journal position (POST /api/sync) instead of loading everything again; only when
// the hub cannot say (another epoch, too old) does it take a full bootstrap. Short drops are not shown at all: the
// app keeps showing what it has, and a small notice appears only after the hub has been out of reach for a while, or
// when a send is waiting for it. docs/sync.md.

/** Gradual visual state while the hub is disconnected (reconnect.ts, ui/Offline.tsx, statusline.ts). */
export const linkPhase = signal<LinkPhase>('quiet');
/** The hub has been out of reach long enough to be called offline (synced with `linkPhase === 'offline'`). */
export const unreachable = signal(false);
/** Whether this page has reached the hub at least once ("Connecting…" before, "Reconnecting…" after). */
export const everLinked = signal(false);

/**
 * The hub said it is stopping (a `stopping` frame, docs/sync.md "Restarts"): since when, how long its restarts usually
 * take, and the code it ran, to tell an update from the same code again once it is back. While set the app tries every
 * second and does not call it offline; it gives up on that after RESTART_LONGEST, or four usual restarts if longer.
 */
export const restarting = signal<{ at: number; usualMs?: number; build?: string } | null>(null);
const RESTART_LONGEST = 2 * 60_000;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/** When the next try to reach the hub goes, while it is out of reach and waiting to try; null otherwise. */
export const nextTry = signal<number | null>(null);
/** Since when a catch-up with the hub has been under way (the socket's, a sync, a bootstrap over a copy); null when none. */
export const catchingUp = signal<number | null>(null);
/**
 * The last catch-up that finished: when, how long it took, how many new messages from others it brought, what it
 * followed, and whether a connecting/offline indicator had been shown before it (ui/InboxStatus.tsx).
 */
export const caught = signal<{ at: number; took: number; fresh: number; after?: 'updated' | 'restarted' | 'app'; shown?: boolean } | null>(null);
/**
 * A start with nothing kept on this device, as its bootstrap comes (ui/Loader.tsx): reaching the hub, its bytes coming
 * (`total` as the hub says it, unpacked), then the page setting it up, which has no bytes to count.
 */
export const firstLoad = signal<{ phase: 'reach' | 'download' | 'draw'; got: number; total: number | null }>({ phase: 'reach', got: 0, total: null });
/** pwa.ts's mark that the reload is a new version the user asked for: said once it is caught up. */
const APP_UPDATED = 'dither-chat:app-updated';
/**
 * The heartbeat: a ping this often while in sight. A socket that does not answer within PONG_WAIT is raced against a
 * new one (nudge); with neither a frame nor the new socket within SPARE_WAIT more, it is dead.
 */
const PING_EVERY = 25_000;
const PONG_WAIT = 3000;
const SPARE_WAIT = 5000;
/** A catch-up or bootstrap with nothing coming for this long is given up, as no answer (api.ts hubFetch). */
const SYNC_QUIET = 20_000;
/** Conversations' edges as positions beside them, not as edges of their own (syncmodel.ts indexEdges); index.html asks the same. */
const BOOTSTRAP_PATH = '/api/bootstrap?edges=spaces';
/**
 * A catch-up not answering is asked again on another connection after this many times the round trip the socket took
 * to open, at least HEDGE_MIN, HEDGE_TRIES times in all (api.ts hedged).
 */
const HEDGE_ROUNDS = 4;
const HEDGE_MIN = 1000;
const HEDGE_TRIES = 8;
/** How long the socket in use took to open: the link's round trip as it is now, queues included. */
let openMs = 0;

let ws: WebSocket | null = null;
let backoff = INITIAL_BACKOFF_MS;
let retry: ReturnType<typeof setTimeout> | undefined;
let phaseTimer: ReturnType<typeof setTimeout> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let connectProbeTimer: ReturnType<typeof setTimeout> | undefined;
let connectTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
let connectProbeCtl: AbortController | null = null;
let lastAttemptAt = 0;
let lastConnectReplaceAt = 0;
let lastHeard = 0;
let lastPingAt = 0;
let linkStarted = false;
/** True once a connecting/slow/offline indicator was shown during the current outage, so recovery shows "Up to date". */
let phaseWasShown = false;
/** This socket's events are applied on top of a synced copy: each frame's position is ours. */
let synced = false;
/** Which socket a sync was for: one that finishes after its socket was replaced does not vouch for the new one. */
let socketGen = 0;
/**
 * Frames that came while a sync was in flight, applied after its answer, in order, so the answer cannot undo them.
 * Each carries whole objects, so one the answer already covers only sets the same thing again.
 */
let held: P.ClientEvent[][] | null = null;
/** Aborts what was asked over the socket in use (its catch-up, bootstrap and sends) once it is found dead or replaced. */
let link = new AbortController();
/** The hub process last synced with; a new one may serve a new build (pwa.ts). */
let hubBoot: string | null = null;
/** Waited for before the first sync: the snapshot read, so a cold start resumes from it rather than from nothing. */
export const beforeSync = { wait: Promise.resolve() as Promise<unknown> };

const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
const isNavOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** Since when the hub has not answered; null while it does. A start counts as not answering yet. */
let downSince: number | null = Date.now();
/** Since when the current disconnect has been observed while visible; resets when returning to the app. */
let visibleDownSince: number | null = isVisible() ? downSince : null;
/** When the page became hidden; null while visible. */
let hiddenAt: number | null = isVisible() ? null : Date.now();
/** This page has reached the hub; before that, what it shows is as old as the snapshot it started from. */
let everConnected = false;
/** The time the copy shown was current, for counting what a catch-up brought that is new. */
let catchFrom = 0;
/**
 * Since when what is shown has not been current: the last answer, or, before this page ever reached the hub, when its
 * snapshot was written (`saved`). For the notice's "Since 6:01 PM" (ui/Offline.tsx) and the inbox's status line.
 */
export function offlineFrom(): { at: number; saved: boolean } | null {
  if (downSince === null) return null;
  return everConnected || !copyAt ? { at: downSince, saved: false } : { at: copyAt, saved: true };
}
export const offlineSince = () => offlineFrom()?.at ?? null;

/** Recompute the gradual connecting/offline phase and schedule a single timer for the next threshold, if any. */
function syncLinkPhase() {
  clearTimeout(phaseTimer);
  phaseTimer = undefined;
  if (!linkStarted) return;
  const input = {
    now: Date.now(),
    connected: connected.peek(),
    restarting: !!restarting.peek(),
    visibleDownSince,
    hasQueuedSend: pending.peek().some((x) => x.queued),
    navigatorOffline: isNavOffline(),
  };
  const next = linkPhaseAt(input);
  if (next !== 'quiet') phaseWasShown = true;
  if (linkPhase.peek() !== next) linkPhase.value = next;
  const isOff = next === 'offline';
  if (unreachable.peek() !== isOff) unreachable.value = isOff;
  const delay = nextPhaseDelayMs(input);
  if (delay !== null) phaseTimer = setTimeout(syncLinkPhase, delay);
}

pending.subscribe(() => {
  if (linkStarted && !connected.peek()) syncLinkPhase();
});

/** `since`: when the hub was last known to answer. Going down again while down keeps the first time. */
function setConnected(v: boolean, since = Date.now()) {
  linkStarted = true;
  connected.value = v;
  if (v) {
    catchFrom = everConnected ? (downSince ?? Date.now()) : copyAt;
    everConnected = true;
    everLinked.value = true;
    downSince = null;
    visibleDownSince = null;
    syncLinkPhase();
    return;
  }
  downSince ??= since;
  if (isVisible()) visibleDownSince ??= since;
  syncLinkPhase();
}

/** Pull to refresh: force a fresh socket if not open, else probe and load everything again. */
export async function refresh() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    nudge('manual');
    return;
  }
  nudge('wake');
  await bootstrap();
}

/** One sync at a time, in order. */
let chain: Promise<unknown> = Promise.resolve();
function serial(fn: () => Promise<void>): Promise<void> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

const frameSeq = (f: P.ClientEvent[]) => {
  const last = f[f.length - 1];
  return last?.t === 'sync' ? last.seq : null;
};

function applyFrame(f: P.ClientEvent[]) {
  applyEvents(f);
  const seq = frameSeq(f);
  if (seq !== null && synced) advanceSyncSeq(seq);
}

let frameResync = false;
function resyncAfterFrameError() {
  if (frameResync) return;
  frameResync = true;
  synced = false;
  void resync().finally(() => (frameResync = false));
}

function release() {
  const h = held ?? [];
  held = null;
  let failed = false;
  for (const f of h) {
    try {
      applyFrame(f);
    } catch (err) {
      console.error('held frame failed; resyncing', err);
      failed = true;
    }
  }
  if (failed && ws) resyncAfterFrameError();
}

function bootstrap() {
  return serial(async () => {
    held ??= [];
    // Nothing shown yet: the start screen counts its bytes. Over a copy: a catch-up like any other.
    const first = !loaded.value;
    if (!first) catchingUp.value ??= Date.now();
    let done = false;
    const since = openedAt;
    const gen = socketGen;
    const early = takeEarly(gen);
    // When this was asked: pushes kept before then are in the answer (arrived.ts doneArrived). One index.html asked for
    // goes by when its socket began, before it was asked: a push kept in between stays for the next start.
    const asked = early?.at ?? Date.now();
    try {
      // As text too: the snapshot keeps the hub's answer as it came, without serializing it again.
      const onBytes = first ? (got: number, total: number | null) => void (firstLoad.value = { phase: 'download', got, total }) : undefined;
      const { res, text } = await hubFetch(BOOTSTRAP_PATH, { quiet: SYNC_QUIET, signal: link.signal, early, onBytes });
      if (res.status === 401) {
        let body: { setup?: boolean } | null = null;
        try {
          body = JSON.parse(text);
        } catch {}
        if (isLoginRefusal(res.status, body)) return void needLogin(!!body?.setup);
      }
      if (!res.ok) throw new Error(text.slice(0, 200) || `${res.status}`);
      if (first) {
        // Setting it up holds the page for a while, with no bytes left to count: the start screen says so first.
        firstLoad.value = { ...firstLoad.value, phase: 'draw' };
        await painted();
      }
      const b = JSON.parse(text) as P.Bootstrap;
      // What pushes laid over the snapshot goes in the same task as the hub's state comes (arrived.ts).
      dropArrived();
      applyBootstrap(b);
      synced = !!b.sync && ws?.readyState === WebSocket.OPEN && gen === socketGen;
      sawHub(b.boot, b.build);
      freshFromHub();
      doneArrived(asked);
      if (!first) caughtUp(0);
      done = true;
      performance.mark('dither:fresh');
      for (const h of freshHooks) h();
      afterContent(() => {
        loadInbox().catch(() => {});
        void loadCalls();
      });
      // Timelines asked for before this socket may have missed anything: their newest pages again.
      for (const [key, t] of [...timelines]) if (!t.fetchedAt || t.fetchedAt < since) void reload(key);
      persistSoon(text);
      void flushOutgoing();
    } catch (e: any) {
      // No answer: on the socket it was for, start again with a new one (the next sync asks again); one already
      // replaced has its own on the way.
      if (e instanceof TypeError) noAnswer(gen);
      else toast({ kind: 'error', title: 'Could not load', body: String(e.message) });
    } finally {
      if (!done && !first) catchingUp.value = null;
      release();
    }
  });
}

/** After the next frame is drawn, or a moment where none will be (a page out of sight draws none). */
const painted = () =>
  typeof requestAnimationFrame === 'function'
    ? new Promise<void>((r) => (requestAnimationFrame(() => setTimeout(r)), setTimeout(r, 100)))
    : Promise.resolve();

/**
 * The socket's catch-up (`Resume`), or null: not one (an older hub), or not come within `every` of the socket opening,
 * the wait after which a catch-up by POST is asked again on another connection (api.ts hedged). A socket that opens
 * and then says nothing is caught up by POST, as before.
 */
function resumeAnswer(sr: Resume, every: number): Promise<P.SyncResponse | null> {
  return new Promise((done) => {
    const t = setTimeout(() => done(null), Math.max(0, openedAt + every - Date.now()));
    void sr.answer.then((r) => (clearTimeout(t), done(r)));
  });
}

/** Catch up from this copy's position; a full bootstrap where that cannot be done. */
function resync() {
  return serial(async () => {
    held ??= [];
    catchingUp.value ??= Date.now();
    const gen = socketGen;
    // A cold start resumes from the snapshot, once it is read; IndexedDB can be slow, but not this slow.
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      beforeSync.wait,
      new Promise<void>((r) => {
        waitTimer = setTimeout(r, 1500);
      }),
    ]).finally(() => clearTimeout(waitTimer));
    const pos = db.sync;
    // Nothing to catch up from: a bootstrap, which says what it is itself (the start screen, or a catch-up over a copy).
    if (!loaded.value || !pos || pos.v !== SYNC_VERSION) return void ((catchingUp.value = null), release(), bootstrap());
    // A snapshot after all (index.html could not tell): the bootstrap it asked for is not wanted.
    takeEarly(gen)?.abort();
    // Timelines in memory are as current as `db`, or as their kept copy when it has not been caught up yet. One
    // kept under another epoch loads afresh; those loading now catch up on their own.
    const mine = [...timelines.values()].filter((t) => !t.loading && (t.fetchedAt || t.from));
    const tls = mine.filter((t) => !t.from || (t.from.v === pos.v && t.from.epoch === pos.epoch));
    let r: P.SyncResponse | null = null;
    let asked = Date.now();
    let onSocket = false;
    const every = Math.max(HEDGE_MIN, HEDGE_ROUNDS * openMs);
    const ask = (body: P.SyncRequest) => hedged((o) => api<P.SyncResponse>('/api/sync', { body, quiet: SYNC_QUIET, ...o }), { every, tries: HEDGE_TRIES, signal: link.signal });
    const tlAsk = tls.map((t) => timelineRequest(t, t.from?.seq ?? pos.seq));
    try {
      // The socket's own catch-up, asked from this copy's position or one before it, came as its first frame (docs/sync.md
      // "On the socket"): no request, no round trip. Timelines are not in it; they are asked for beside it.
      const sr = resume?.gen === gen && resume.from.v === pos.v && resume.from.epoch === pos.epoch && resume.from.seq <= pos.seq ? resume : null;
      let side: Promise<P.SyncResponse> | null = null;
      if (sr) {
        if (tlAsk.length) (side = ask({ v: pos.v, epoch: pos.epoch, timelines: tlAsk })).catch(() => {});
        r = await resumeAnswer(sr, every);
        // An answer older than this copy, or a refusal of a position older than its own: asked by POST, from its own.
        if (r && (r.full ? sr.from.seq < pos.seq : r.sync.epoch !== pos.epoch || r.sync.seq < pos.seq)) r = null;
        if (r) (asked = sr.startedAt), (onSocket = true);
        else side = null;
      }
      r ??= await ask({ v: pos.v, epoch: pos.epoch, since: pos.seq, timelines: tlAsk });
      if (side && !r.full) {
        const t = await side;
        // Refused (another epoch since): those timelines load afresh below.
        r = t.full ? { ...r, timelines: [] } : { ...r, timelines: t.timelines, identities: [...r.identities, ...t.identities], quoted: [...r.quoted, ...t.quoted] };
        if (t.full) tls.length = 0;
      }
    } catch (e) {
      catchingUp.value = null;
      release();
      // No answer (or given up): the next socket tries again. An answer that is an error (a hub without /api/sync)
      // means starting over.
      if (e instanceof TypeError) noAnswer(gen);
      else void bootstrap();
      return;
    }
    if (r.full) {
      release();
      void bootstrap();
      return;
    }
    // What pushes laid over the snapshot goes in the same task as the hub's answer comes (arrived.ts).
    dropArrived();
    applyTimelines(r);
    const syncedAt = Date.now();
    for (const t of tls) {
      t.from = undefined;
      t.fetchedAt = syncedAt;
    }
    for (const t of mine) if (!tls.includes(t)) void reload(t.key);
    const was = { self: db.selfPersonId, provider: db.categoryProvider, manager: JSON.stringify(db.accountsManager ?? null), usage: JSON.stringify(db.reactionUsage) };
    applySyncTo(db, { ...r, events: [], identities: [] });
    // Only what the sync's own fields changed (its identities via absorbIdentities, its events below): most change
    // nothing, and a 'meta' for every sync walked every server and worked out every level again (docs/perf.md).
    if (db.selfPersonId !== was.self || db.categoryProvider !== was.provider)
      changed('meta', undefined, { identities: db.selfPersonId !== was.self });
    if (JSON.stringify(db.reactionUsage) !== was.usage) reactionUsageChanged();
    if (JSON.stringify(db.accountsManager ?? null) !== was.manager) changed('list', new Set(), { accounts: true });
    absorbIdentities(r.identities);
    applyEvents(r.events);
    if (r.inbox) mergeInbox(r.inbox);
    synced = ws?.readyState === WebSocket.OPEN && gen === socketGen;
    sawHub(r.boot, r.build);
    freshFromHub();
    doneArrived(asked);
    // Device ownership and rings are live events, absent from a saved snapshot.
    void loadCalls();
    caughtUp(r.events.reduce((n, e) => n + (e.t === 'message' && e.message.ts > catchFrom && !e.message.editedTs && !isSelfIdentity(e.message.authorId) ? 1 : 0), 0));
    // Which way the catch-up came, for scripts/manual/verify-sync.ts.
    performance.mark('dither:fresh', { detail: { socket: onSocket } });
    for (const h of freshHooks) h();
    release();
    persistSoon();
    void flushOutgoing();
  });
}

/**
 * A catch-up for socket `gen` got no answer. Still the socket in use: it answers pings but its catch-up did not come
 * (a connection that died under the request), so it goes, and a new one after the backoff asks again. Without that the
 * app would stay uncaught-up on a socket that looks fine.
 */
function noAnswer(gen: number) {
  if (gen === socketGen && ws) dropped();
}

function sawHub(boot: string | undefined, build?: string) {
  if (build) hubBuild = build;
  if (!boot) return;
  // A new hub process may have brought a new build: pwa.ts checks.
  if (hubBoot && boot !== hubBoot) window.dispatchEvent(new Event('dither:reconnected'));
  hubBoot = boot;
}

/** The hub's code as last synced (restarts.ts codeBuild): a restart onto other code is an update. */
let hubBuild: string | null = null;
/** The hub's git commit, as it last said (Settings' version); null where it cannot tell. */
export const hubCommit = () => hubBuild;

/** A catch-up finished, with `fresh` new messages from others: what the inbox's status line says for a moment. */
function caughtUp(fresh: number) {
  const now = Date.now();
  const r = restarting.value;
  let after: 'updated' | 'restarted' | 'app' | undefined;
  if (r) {
    after = r.build && hubBuild && r.build !== hubBuild ? 'updated' : 'restarted';
    clearTimeout(restartTimer);
    restarting.value = null;
    syncLinkPhase();
  } else if (appUpdated()) after = 'app';
  const shown = phaseWasShown;
  phaseWasShown = false;
  caught.value = { at: now, took: now - (catchingUp.value ?? now), fresh, after, ...(shown ? { shown: true } : {}) };
  catchingUp.value = null;
}

/** pwa.ts marked this reload as the new version the user tapped for: once. */
function appUpdated(): boolean {
  try {
    if (!sessionStorage.getItem(APP_UPDATED)) return false;
    sessionStorage.removeItem(APP_UPDATED);
    return true;
  } catch {
    return false;
  }
}

/** The hub said it is stopping: a restart to wait for, not a link lost (docs/sync.md "Restarts"). */
function hubStopping(usualMs?: number) {
  restarting.value = { at: Date.now(), usualMs, build: hubBuild ?? undefined };
  syncLinkPhase();
  clearTimeout(restartTimer);
  // Not back after a long while: no longer a restart to wait for, but the hub out of reach as at any other time.
  restartTimer = setTimeout(() => {
    restarting.value = null;
    syncLinkPhase();
  }, Math.max(RESTART_LONGEST, 4 * (usualMs ?? 0)));
}

let openedAt = 0;
let opened: Promise<void> | null = null;
let markOpen: (() => void) | null = null;
/** Resolves once the live socket is open. */
function socketOpen(): Promise<void> {
  if (ws?.readyState === WebSocket.OPEN) return Promise.resolve();
  return (opened ??= new Promise((r) => (markOpen = r)));
}

/** A promise that settles once the hub has been caught up with (or a few seconds have passed). For usage.ts. */
export function afterSync(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = new Promise<void>((r) => {
    timer = setTimeout(r, 4000);
  });
  return Promise.race([settle, socketOpen().then(() => chain).then(() => {})]).finally(() => clearTimeout(timer));
}

/** Called each time the live socket opens: what the hub held about this page went with the old one. */
export const socketOpenHooks = new Set<() => void>();

/** Says something to the hub over the live socket (`P.ClientWatching`); false when it is not open. */
export function sayLive(msg: string): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(msg);
    return true;
  } catch {
    return false;
  }
}

const liveUrl = (from?: P.SyncPosition | null) =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live${from ? `?v=${from.v}&epoch=${encodeURIComponent(from.epoch)}&since=${from.seq}` : ''}`;


/**
 * What a socket asked from a position brings as its first frame: the catch-up from `from`, which `answer` settles
 * with; null when it does not come (an older hub, the socket gone). `startedAt`: the socket was asked for then, so
 * the answer covers what was kept before it (arrived.ts).
 */
interface Resume {
  sock: WebSocket;
  gen: number;
  from: P.SyncPosition;
  startedAt: number;
  answer: Promise<P.SyncResponse | null>;
  settle: (r: P.SyncResponse | null) => void;
  /** Its first frame has come. */
  seen: boolean;
}
let resume: Resume | null = null;

/** The catch-up frame: text, or gzip'd when long. */
async function readResume(data: unknown): Promise<P.SyncResponse | null> {
  const text =
    typeof data === 'string'
      ? data
      : await new Response((data instanceof Blob ? data : new Blob([data as ArrayBuffer])).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return (JSON.parse(text) as P.LiveResume).resume ?? null;
}

/**
 * What index.html started before this script came (its first inline script): the live socket, the frames it got
 * meanwhile, and on a device that keeps no snapshot, the bootstrap, asked for once that socket was open.
 */
interface Early {
  ws: WebSocket | null;
  /** The position it asked to be caught up from, kept by snapshot.ts where index.html can read it. */
  from?: P.SyncPosition | null;
  at: number;
  openedAt: number;
  frames: unknown[];
  boot: Promise<Response> | null;
  abort: (() => void) | null;
  /** Set here once the app has asked for its own (or decided it wants none): index.html asks for nothing after. */
  taken: boolean;
}
let early: Early | null = (globalThis as { __ditherEarly?: Early }).__ditherEarly ?? null;
/** The early socket's generation, while its bootstrap is not taken: it is the bootstrap of that socket only. */
let earlyOf: { e: Early; gen: number } | null = null;

/** The bootstrap index.html asked for, if it belongs to socket `gen`; asked for once, so taken once. */
function takeEarly(gen: number): { res: Promise<Response>; abort: () => void; at: number } | undefined {
  const o = earlyOf;
  if (!o) return undefined;
  earlyOf = null;
  o.e.taken = true;
  if (!o.e.boot) return undefined;
  const abort = o.e.abort ?? (() => {});
  if (o.gen !== gen) return void abort();
  return { res: o.e.boot, abort, at: o.e.at };
}

function liveResumePos(): P.SyncPosition | null {
  return loaded.value && db.sync?.v === SYNC_VERSION && typeof DecompressionStream === 'function' ? db.sync : null;
}

function openLiveSocket(from: P.SyncPosition | null): WebSocket {
  return from ? new WebSocket(liveUrl(from), [LIVE_PROTOCOL, LIVE_RESUME]) : new WebSocket(liveUrl());
}

function clearConnectTimers() {
  clearTimeout(connectProbeTimer);
  connectProbeTimer = undefined;
  clearTimeout(connectTimeoutTimer);
  connectTimeoutTimer = undefined;
  connectProbeCtl?.abort();
  connectProbeCtl = null;
}

/**
 * Guard a CONNECTING socket against silent blackholes (RFC 6455 §4.1 blocks a parallel WS to the same host while one
 * is CONNECTING): probe /api/health once it lingers — if HTTP answers while the WS stays stuck, the WS is on a dead
 * route and replaced immediately — and cap total connect wait at CONNECT_TIMEOUT_MS.
 */
function armConnectGuards(sock: WebSocket) {
  clearConnectTimers();
  connectProbeTimer = setTimeout(() => {
    connectProbeTimer = undefined;
    if (ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
    const ctl = (connectProbeCtl = new AbortController());
    fetch('/api/health', { cache: 'no-store', signal: ctl.signal })
      .then((r) => {
        if (!r.ok || ctl.signal.aborted || ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
        // Brief beat in case the WS upgrade was right behind /api/health on a slow link.
        connectProbeTimer = setTimeout(() => {
          connectProbeTimer = undefined;
          if (ws !== sock || sock.readyState !== WebSocket.CONNECTING) return;
          lastConnectReplaceAt = Date.now();
          replaceConnecting();
        }, 250);
      })
      .catch(() => {});
  }, connectProbeDelayMs(openMs));
  connectTimeoutTimer = setTimeout(() => {
    connectTimeoutTimer = undefined;
    if (ws === sock && sock.readyState !== WebSocket.OPEN) dropped();
  }, CONNECT_TIMEOUT_MS);
}

function replaceConnecting() {
  retire(ws);
  ws = null;
  clearConnectTimers();
  endRace();
  synced = false;
  link.abort();
  resume?.settle(null);
  setConnected(false);
  catchingUp.value = null;
  clearTimeout(retry);
  retry = undefined;
  backoff = INITIAL_BACKOFF_MS;
  connect();
}

export function connect() {
  clearTimeout(retry);
  retry = undefined;
  nextTry.value = null;
  clearConnectTimers();
  const e = early;
  early = null;
  // Signed out: nothing to connect to until the sign-in screen has reloaded the page (login.ts).
  if (login.value) {
    if (e) (e.taken = true), e.abort?.(), e.ws?.close();
    return;
  }
  if (!connected.value) setConnected(false);
  lastAttemptAt = Date.now();
  if (e?.ws && e.ws.readyState <= WebSocket.OPEN) {
    socketStartedAt = e.at;
    use(e.ws, e.at, e, e.from ?? null);
    // No sync is asked for before the snapshot is read, so the socket's own catch-up finds this here.
    earlyOf = { e, gen: socketGen };
    if (e.ws.readyState === WebSocket.CONNECTING) armConnectGuards(e.ws);
  } else {
    if (e) (e.taken = true), e.abort?.();
    socketStartedAt = lastAttemptAt;
    // Asked from this copy's position, once there is one: a hub that can answers LIVE_RESUME and sends the catch-up as
    // its first frame (docs/sync.md "On the socket"). Only where a long one can be read (gzip'd: DecompressionStream).
    const from = liveResumePos();
    const sock = openLiveSocket(from);
    use(sock, socketStartedAt, undefined, from);
    if (sock.readyState === WebSocket.CONNECTING) armConnectGuards(sock);
  }
}

/**
 * `sock` is the live socket from now: a new one, a spare that won its race (nudge), already open, or the one index.html
 * opened (`e`), with the frames that came before this script did.
 */
function use(sock: WebSocket, startedAt: number, e?: Early, from: P.SyncPosition | null = null) {
  ws = sock;
  synced = false;
  socketGen++;
  link.abort();
  link = new AbortController();
  resume?.settle(null);
  resume = null;
  if (from) {
    let settle!: (r: P.SyncResponse | null) => void;
    const answer = new Promise<P.SyncResponse | null>((r) => (settle = r));
    resume = { sock, gen: socketGen, from, startedAt, answer, settle, seen: false };
  }
  // A bootstrap of a socket no longer in use: its frames will not come to this page.
  if (earlyOf) takeEarly(-1);
  const onopen = () => {
    if (ws !== sock) return;
    clearConnectTimers();
    // An older hub: no catch-up will come on it.
    if (resume?.sock === sock && sock.protocol !== LIVE_RESUME) resume.settle(null);
    setConnected(true);
    backoff = INITIAL_BACKOFF_MS;
    openedAt = lastHeard = Date.now();
    openMs = Math.max(0, (e?.openedAt || openedAt) - startedAt);
    markOpen?.();
    opened = markOpen = null;
    held ??= [];
    void resync();
    afterContent(() => void loadPlans());
    for (const h of socketOpenHooks) h();
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastHeard = Date.now();
    // Any frame (including a late pong or a live message) proves this socket is alive, so cancel any racing spare.
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = undefined;
    }
    endRace();
    // The catch-up it asked for, before any live frame (docs/sync.md "On the socket"); resync takes it.
    const r = resume?.sock === sock && !resume.seen && sock.protocol === LIVE_RESUME ? resume : null;
    if (r && (typeof e.data !== 'string' || e.data.startsWith('{"resume"'))) {
      r.seen = true;
      return void readResume(e.data).then(r.settle, () => r.settle(null));
    }
    if (e.data === 'pong') return;
    try {
      const f = JSON.parse(String(e.data)) as P.ClientEvent[];
      if (held) held.push(f);
      else applyFrame(f);
    } catch (err) {
      console.error('live frame failed; resyncing', err);
      if (ws === sock) resyncAfterFrameError();
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    // Refused before it opened: maybe this device is not signed in (the hub answers the upgrade with 401, which a
    // socket cannot read). /api/login says.
    if (sock.readyState === WebSocket.CLOSED && openedAt < socketStartedAt) void checkSignedIn();
    dropped();
  };
  sock.onopen = onopen;
  if (sock.readyState === WebSocket.OPEN) onopen();
  // Held behind the catch-up onopen began, as any frame that comes while it is on its way.
  for (const data of e?.frames.splice(0) ?? []) sock.onmessage?.call(sock, new MessageEvent('message', { data }));
}

let socketStartedAt = 0;
/** Whether this device still has a session; the sign-in screen when not (login.ts). */
async function checkSignedIn() {
  try {
    const r = await fetch('/api/login', { cache: 'no-store' });
    if (!r.ok) return;
    const b = (await r.json()) as { signedIn?: boolean; passwordSet?: boolean };
    if (b.signedIn === false) needLogin(!b.passwordSet);
  } catch {}
}

/** The socket is gone, or as good as: forget it now rather than wait for its close to time out. */
function dropped(since = Date.now()) {
  retire(ws);
  ws = null;
  clearConnectTimers();
  synced = false;
  link.abort();
  resume?.settle(null);
  endRace();
  setConnected(false, since);
  if (loaded.peek()) reopenArrived();
  catchingUp.value = null;
  clearTimeout(retry);
  // A hub restarting is back in seconds; while visible, keep backoff short (<= 5 s) so recovery feels automatic.
  const wait = (backoff = nextBackoffMs(backoff, { restarting: !!restarting.value, visible: isVisible() }));
  retry = setTimeout(connect, wait);
  nextTry.value = Date.now() + wait;
}

/** A socket no longer the app's: closed without a word to its handlers. */
function retire(old: WebSocket | null) {
  clearTimeout(pongTimer);
  pongTimer = undefined;
  if (!old) return;
  old.onopen = old.onmessage = old.onclose = null;
  try {
    old.close();
  } catch {}
}

function socketState(): SocketState {
  if (!ws) return 'none';
  if (ws.readyState === WebSocket.CONNECTING) return 'connecting';
  if (ws.readyState === WebSocket.OPEN) return 'open';
  if (ws.readyState === WebSocket.CLOSING) return 'closing';
  return 'closed';
}

function sendPing(sock: WebSocket, pongWaitMs: number, raceNow: boolean) {
  const sent = Date.now();
  lastPingAt = sent;
  try {
    sock.send('ping');
  } catch {
    dropped();
    return;
  }
  clearTimeout(pongTimer);
  pongTimer = undefined;
  if (raceNow) {
    startRace(sock, sent);
    return;
  }
  pongTimer = setTimeout(() => {
    pongTimer = undefined;
    if (ws === sock && lastHeard < sent && !race) startRace(sock, sent);
  }, pongWaitMs);
}

/**
 * Wake, network change, user interaction, app action, manual retry, or heartbeat: ask `planNudge` what to do so
 * disconnected state is as fleeting as possible without livelocking slow handshakes or hammering dead links.
 */
function nudge(reason: NudgeReason, awayMs = 0) {
  if (login.value) return;
  const now = Date.now();
  const state = socketState();
  const plan = planNudge({
    now,
    reason,
    socket: state,
    connectStartedAt: socketStartedAt,
    lastConnectReplaceAt,
    lastAttemptAt,
    hasRetryTimer: retry !== undefined,
    raceStartedAt: race?.startedAt ?? 0,
    lastHeardAt: lastHeard,
    lastPingAt,
    pongPending: pongTimer !== undefined,
    awayMs,
    navigatorOffline: isNavOffline(),
    heartbeatPongWaitMs: PONG_WAIT,
  });
  switch (plan.kind) {
    case 'noop':
      return;
    case 'connect':
      if (plan.dropExisting && ws) {
        if (state === 'connecting') lastConnectReplaceAt = now;
        replaceConnecting();
        return;
      }
      clearTimeout(retry);
      retry = undefined;
      if (plan.resetBackoff) backoff = INITIAL_BACKOFF_MS;
      connect();
      return;
    case 'schedule':
      if (plan.resetBackoff) backoff = INITIAL_BACKOFF_MS;
      if (nextTry.peek() === null || now + plan.waitMs < nextTry.peek()!) {
        clearTimeout(retry);
        retry = setTimeout(connect, plan.waitMs);
        nextTry.value = now + plan.waitMs;
      }
      return;
    case 'ping':
      if (ws?.readyState === WebSocket.OPEN) sendPing(ws, plan.pongWaitMs, false);
      return;
    case 'race_now':
      if (ws?.readyState === WebSocket.OPEN) {
        if (plan.restart) endRace();
        sendPing(ws, 0, true);
      }
      return;
  }
}

/**
 * The notice's Try now (ui/Offline.tsx) and inbox status tap: a new socket at once, even over one still trying, rather
 * than at the end of the backoff. Says whether that socket opened, once it has opened or failed.
 */
export function tryNow(): Promise<boolean> {
  nudge('manual');
  const sock = ws;
  if (!sock) return Promise.resolve(false);
  if (sock.readyState === WebSocket.OPEN) return Promise.resolve(true);
  return new Promise((done) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(ok);
    };
    sock.addEventListener('open', () => finish(true), { once: true });
    sock.addEventListener('close', () => finish(false), { once: true });
    // A network that drops packets without a word can hold a socket half-open for a long while: no answer yet, after 5 s.
    timer = setTimeout(() => finish(false), 5000);
  });
}

/** Called by the Android bridge on Activity.onResume or ConnectivityManager network changes. */
export function wakeLink(reason: 'wake' | 'network') {
  if (reason === 'network') {
    syncLinkPhase();
    nudge('network');
    return;
  }
  const awayMs = hiddenAt !== null ? Math.max(0, Date.now() - hiddenAt) : 0;
  if (hiddenAt !== null) {
    hiddenAt = null;
    if (!connected.peek()) {
      visibleDownSince = Date.now();
      phaseWasShown = false;
      syncLinkPhase();
    }
  }
  nudge('wake', awayMs);
}

/** A new socket racing the pong of `old`'s ping at `sent` (nudge). */
let race: { spare: WebSocket; startedAt: number; from: P.SyncPosition | null; frames: unknown[]; deadline: ReturnType<typeof setTimeout> } | null = null;

function startRace(old: WebSocket, sent: number) {
  endRace();
  const from = liveResumePos();
  const spare = openLiveSocket(from);
  const startedAt = Date.now();
  const frames: unknown[] = [];
  spare.onmessage = (ev) => frames.push(ev.data);
  const lost = () => {
    if (race?.spare !== spare) return;
    endRace();
    if (ws !== old) return;
    dropped(sent);
  };
  race = { spare, startedAt, from, frames, deadline: setTimeout(lost, SPARE_WAIT) };
  spare.onopen = () => {
    if (race?.spare !== spare) return;
    if (ws !== old) return endRace();
    const r = race;
    race = null;
    clearTimeout(r.deadline);
    // The old one is dead: this one takes its place, and catches up with a delta like any new socket.
    retire(old);
    socketStartedAt = r.startedAt;
    use(spare, r.startedAt, { ws: spare, from: r.from, at: r.startedAt, openedAt: Date.now(), frames: r.frames, boot: null, abort: null, taken: true }, r.from);
  };
  // Refused or unreachable: the hub is out of reach.
  spare.onclose = lost;
}

function endRace() {
  if (!race) return;
  const { spare, deadline } = race;
  race = null;
  clearTimeout(deadline);
  spare.onopen = spare.onmessage = spare.onclose = null;
  try {
    spare.close();
  } catch {}
}

if (typeof window !== 'undefined') {
  const onVisible = () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      visibleDownSince = null;
      syncLinkPhase();
      return;
    }
    const awayMs = hiddenAt !== null ? Math.max(0, Date.now() - hiddenAt) : 0;
    hiddenAt = null;
    if (!connected.peek()) {
      visibleDownSince = Date.now();
      phaseWasShown = false;
      syncLinkPhase();
    }
    nudge('wake', awayMs);
  };
  const onWake = () => {
    if (document.visibilityState !== 'visible') return;
    const awayMs = hiddenAt !== null ? Math.max(0, Date.now() - hiddenAt) : 0;
    if (hiddenAt !== null) {
      hiddenAt = null;
      if (!connected.peek()) {
        visibleDownSince = Date.now();
        phaseWasShown = false;
        syncLinkPhase();
      }
    }
    nudge('wake', awayMs);
  };
  const onNetwork = () => {
    syncLinkPhase();
    if (document.visibilityState === 'visible') nudge('network');
  };
  const onInteract = (e: Event) => {
    if (document.visibilityState !== 'visible') return;
    // Manual retry buttons call tryNow() on click right after pointerdown; avoid racing them with a passive nudge.
    const target = e.target as Element | null;
    if (target?.closest?.('[data-track="offline: try now"], [data-track="inbox status: try now"]')) return;
    nudge('interact');
  };
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', () => syncLinkPhase());
  (navigator as { connection?: EventTarget }).connection?.addEventListener?.('change', onNetwork);
  window.addEventListener('focus', onWake);
  window.addEventListener('pageshow', onWake);
  document.addEventListener('resume', onWake);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pointerdown', onInteract, { capture: true, passive: true });
  window.addEventListener('keydown', onInteract, { capture: true, passive: true });
  setInterval(() => document.visibilityState === 'visible' && nudge('heartbeat'), PING_EVERY);
  apiNetworkErrorHooks.add(() => document.visibilityState === 'visible' && nudge('action'));
}

// ------------------------------------------------------------------ translation (docs/translate.md)

/** The hub's translation settings and the networks that translate their own posts; null until first asked. */
export const translation = signal<{ settings: P.TranslateSettings; networks: P.Network[] } | null>(null);
let translationAsked: Promise<void> | null = null;
/** Asks the hub once (again when `fresh`): what a post's text needs to know to translate itself. */
export function loadTranslation(fresh = false): Promise<void> {
  if (!translationAsked || fresh)
    translationAsked = api<{ settings: P.TranslateSettings; networks: P.Network[] }>('/api/translate/settings').then(
      (v) => void (translation.value = v),
      () => void (translationAsked = null),
    );
  return translationAsked;
}
/** Changes some settings on the hub (Settings → Translation); the page follows at once. */
export async function setTranslation(patch: Partial<P.TranslateSettings>): Promise<void> {
  translation.value = await api<{ settings: P.TranslateSettings; networks: P.Network[] }>('/api/translate/settings', { method: 'PUT', body: patch });
}

// The maps above that live as long as the page, for verify-memory.ts (docs/perf.md "Memory"): read under ?perf=1 only.
sized('readTimers', () => readTimers.size);
sized('readClosedAt', () => closedAt.size);
sized('loadsUnderWay', () => underWay.size);
sized('outgoing', () => outgoing.size);
sized('sendUploads', () => sendUploads.size);
sized('editDrafts', () => editDrafts.size);
sized('convRevs', convRevsSize);
sized('reactionScopeRevs', reactionScopeRevsSize);
