/** Compatibility exports for the browser client. Only the browser starts navigation and live sync. */
export { api, apiHooks, callEndpoint } from './api.ts';
export { toast } from './toasts.ts';
export { href, parseHash, type Route } from './routes.ts';
export type { DirectorySort } from './prefs.ts';
export type { InboxFilter } from './ordering.ts';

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
  defaultClient,
  pref,
  setPrefs,
  connected,
  noticesBoot,
  pending, hubSends, sentHere, typing, route, notificationMessage, notificationTapSeq, editing, savingEdits, deletingIds, editDrafts,
  readProgress, linkPhase, unreachable, everLinked, restarting, nextTry, catchingUp, caught, firstLoad,
  translation,
} from './store.ts';
export {
  setListUnder, setRouteFill, listUnderHooks, openRouteHooks, consumeInstantNav, openFromNotification, go,
  adoptOpened, back, previousRoute, showsHere, freshHooks, jumpTo, jumpInChat, openMessage,
} from './client/navigation.ts';
export {
  loadMailTriage, applyBootstrap, applyEvents, isSelfIdentity,
} from './client/sync.ts';
export {
  patchMessage, timelineKey, openHooks, loadTimeline, loadNewer, toLatest, dropGlanceTimeline,
} from './client/timelines.ts';
export {
  startUpload, uploadsOf, filesOf, send, retrySend, discardSend, sendAction, restoreOutbox,
} from './client/sends.ts';
export {
  openDirect, openProfile, ownAccount, canEdit, canDelete, startEditing, editMessage, deleteMessage,
  markAllRead, markRead, setRule, saveFolders, patchPlaces, loadTranslation, setTranslation,
} from './client/actions.ts';
export {
  offlineFrom, offlineSince, hubCommit, socketOpenHooks, sayLive, connect, tryNow, wakeLink,
} from './client/connection.ts';
export {
  beforeSync, refresh, afterSync,
} from './client/catchup.ts';

/** Batch prefetch only runs after first paint. Keep its implementation with the prefetch chunk. */
export async function glanceBatch(keys: readonly string[]) {
  const m = await import('./client/glances.ts');
  return m.glanceBatch(keys);
}
