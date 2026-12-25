/** The browser client. Snapshot, live sync and the state facade share these exact bindings. */
import { createClientStore } from './client/store.ts';
import { parseHash } from './routes.ts';
import { defaultVersions } from './versions.ts';

export { spaceConvIdsInto, type ClientStore, type AbsorbIdentitiesOptions, type Timeline, type PendingSend } from './client/store.ts';

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export const defaultClient = createClientStore({
  storage: browserStorage(),
  route: parseHash(globalThis.location?.hash ?? ''),
  versions: defaultVersions,
});

// Keep these declarations here for scripts/check-redraws.ts, including reads through state.ts.
export const db = defaultClient.db;
export const timelines = defaultClient.timelines;
export const quoted = defaultClient.quoted;
export const {
  loaded, retention, inbox, mailTriage, eventHooks, connected, noticesBoot, pending, hubSends, sentHere, typing,
  route, notificationMessage, notificationTapSeq, editing, savingEdits, deletingIds, editDrafts, readProgress, linkPhase, unreachable,
  everLinked, restarting, nextTry, catchingUp, caught, firstLoad, translation, absorbIdentitiesInto,
  absorbIdentities, absorbMailThreadsInto, absorbMailThreads, markMailThreadReadInto, markMailThreadReadLocal,
  setMailListLocalInto, setMailListLocal, putMailOutboxInto, putMailOutbox, removeMailOutboxInto,
  removeMailOutbox, replaceMailOutboxInto, replaceMailOutbox, recordReactionUsageInto, recordReactionUsage,
  setConversationLocal, setFoldersLocal, rulesGeneration, noteRulesFromHub, setRulesLocalInto, setRulesLocal,
  patchPlacePrefsLocal, advanceSyncSeq, pref, setPrefs,
} = defaultClient;
