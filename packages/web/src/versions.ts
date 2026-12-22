/**
 * What changed, and the signals components read to re-render because of it (docs/perf.md).
 *
 * - `rev`, the list: anything in `db` or the inbox (never `usage`/`arrange`, `presence`, or `mail.*`).
 * - `metaRev`, names and settings: coarse compatibility signal for non-hot views.
 * - Scoped domain signals: `identitiesRev` (identities, people, self-display), `accountsRev` (accounts and manager),
 *   `spacesRev` (spaces, edges, folders, place settings), `rulesRev` (any notification rule), `globalRulesRev`
 *   (broad rules affecting many conversations), `requestsRev` (open requests), `convNamesRev` (conversation names
 *   and membership for room links), `reactionUsageRev` (quick-reaction ordering).
 * - Scoped entity signals: `convRev(id)` (one per conversation, evicted when conversations disappear),
 *   `reactionScopeRev(id)` (one per conversation's reaction scope), `timelineRev(key)` (one per timeline).
 * - `mailRev`, mail (docs/mail.md): its accounts, threads, lists and what the reader has loaded.
 * - `presenceRev`, status dots (presence.ts): only the dots read it.
 * - `minute`, the clock: what says how long ago something was (`readMinute`).
 *
 * Changes are counted at once (`dataVersion`, which model.ts memoizes on); the signals move once the task that made
 * them is done.
 */
import { batch, effect, signal, untracked, type Signal } from '@preact/signals';

/** Fine-grained domain/entity dirty flags accompanying a `changed()` call. */
export interface ScopedChanges {
  convs?: ReadonlySet<string>;
  allConvs?: boolean;
  identities?: boolean;
  identityIds?: ReadonlySet<string>;
  personIds?: ReadonlySet<string>;
  accounts?: boolean;
  spaces?: boolean;
  rules?: boolean;
  globalRules?: boolean;
  requests?: boolean;
  convNames?: boolean;
  reactionUsage?: boolean;
  /** True when only `db.attention` scores changed (leaves `placesRev` and `convRev` still). */
  attentionOnly?: boolean;
}

/** Each client batches its own notifications, including its per-entity revisions and memo counters. */
export function createVersions() {
  const rev = signal(0);
  const metaRev = signal(0);
  const mailRev = signal(0);
  /** Status dots: moves when `db.presence` changes (presence.ts). Only the dots read it, so lists stay as they are. */
  const presenceRev = signal(0);
  /** Identities, people, and self-display mode: what draws names and faces without reacting to rules or place settings. */
  const identitiesRev = signal(0);
  /** Connected accounts and dither-accounts manager status. */
  const accountsRev = signal(0);
  /** Spaces, space edges, folders, and place settings. */
  const spacesRev = signal(0);
  /** Notification rules across all scopes (including person and keyword rules). */
  const rulesRev = signal(0);
  /** Broad notification rules (account, network, global, or large spaces) that affect many conversations at once. */
  const globalRulesRev = signal(0);
  /** Open message/friend requests. */
  const requestsRev = signal(0);
  /** Conversation names and membership, for `<#id>` room links and fallback creation watches. */
  const convNamesRev = signal(0);
  /** Spaces, folders, conversations, accounts, and people — moves with `placesDataVersion` except pure `attention` rescores (leaves `identity`, `unasked`, `inbox`, and `devices` still). */
  const placesRev = signal(0);
  /** Reaction usage ordering (quick reactions bar). */
  const reactionUsageRev = signal(0);

  const timelineRevs = new Map<string, Signal<number>>();
  const convRevs = new Map<string, Signal<number>>();
  const reactionScopeRevs = new Map<string, Signal<number>>();
  const identityRevs = new Map<string, Signal<number>>();
  const personRevs = new Map<string, Signal<number>>();

  let version = 0;
  /** Moves on every change to `db` at once, before the signals do: memos keyed on it are never stale. */
  const dataVersion = () => version;
  let placesVersion = 0;
  /**
   * The same, but not for who wrote (identities that came with a page of messages or the inbox, `changed('identity')`
   * and `changed('unasked')`)
   * nor the inbox's messages (`changed('inbox')`): what counts, finds and orders conversations, places and people reads
   * neither (model.ts `placesMemo`), so the inbox arriving after a start does not work out the rail and the badge again.
   */
  const placesDataVersion = () => placesVersion;
  /**
   * What each of the last moves of `placesDataVersion` changed, by the version it moved to: the conversations whose last
   * message, counts or inbox score it changed (`changed('list', ids)`), and nothing else a place, a count or an order
   * reads; or null, anything. A message or a read changes one conversation, and model.ts works out again only what holds
   * it (`placesMemo`'s update), not the counts and order of every place from all of them.
   */
  const placesLog = new Map<number, ReadonlySet<string> | null>();
  const LOG_KEPT = 512;
  /** More conversations than this at once (a sync after a while away): worked out again whole. */
  const SCOPED_MAX = 512;
  const NONE: ReadonlySet<string> = new Set();
  /** The conversations changed since `placesDataVersion` was `v`, as above; null when anything may have. */
  function convsChangedSince(v: number): ReadonlySet<string> | null {
    if (v === placesVersion) return NONE;
    if (v === placesVersion - 1) return placesLog.get(placesVersion) ?? null;
    const out = new Set<string>();
    for (let i = v + 1; i <= placesVersion; i++) {
      const ids = placesLog.get(i);
      if (!ids) return null;
      for (const id of ids) out.add(id);
      if (out.size > SCOPED_MAX) return null;
    }
    return out;
  }
  let metaVersion = 0;
  /**
   * The same for names, settings and what is where (a change that moves `metaRev`), not a conversation's last message
   * or counts: what is worked out from those alone (model.ts `metaMemo`) is not worked out again for a message or a read.
   */
  const metaDataVersion = () => metaVersion;
  let mailVersion = 0;
  /** The same for mail (`mailChanged`): the inbox's mail rows are memoized on both. */
  const mailDataVersion = () => mailVersion;
  let accountsVersion = 0;
  /** Synchronous counter for `db.accounts` changes (used by model.ts `accountsNeedingYou`). */
  const accountsDataVersion = () => accountsVersion;

  function timelineRev(key: string): Signal<number> {
    let s = timelineRevs.get(key);
    if (!s) timelineRevs.set(key, (s = signal(0)));
    return s;
  }

  /** Per-conversation revision signal: moves when this conversation, its threads, or its notification rule changes. */
  function convRev(id: string): Signal<number> {
    let s = convRevs.get(id);
    if (!s) convRevs.set(id, (s = signal(0)));
    return s;
  }

  /** Per-conversation reaction-scope signal: moves only when reactionContext changes what this conversation allows. */
  function reactionScopeRev(id: string): Signal<number> {
    let s = reactionScopeRevs.get(id);
    if (!s) reactionScopeRevs.set(id, (s = signal(0)));
    return s;
  }

  /** Per-identity revision signal: moves when this identity changes (or on broad identity/self-display updates). */
  function identityRev(id: string): Signal<number> {
    let s = identityRevs.get(id);
    if (!s) identityRevs.set(id, (s = signal(0)));
    return s;
  }

  /** Per-person revision signal: moves when this person or one of their linked identities changes. */
  function personRev(id: string): Signal<number> {
    let s = personRevs.get(id);
    if (!s) personRevs.set(id, (s = signal(0)));
    return s;
  }

  /** Evict a timeline's scoped signal when the timeline is dropped from memory. */
  function evictTimelineRev(key: string) {
    timelineRevs.delete(key);
  }

  /** Remove scoped signals for timelines no longer held in memory. */
  function pruneTimelineRevs(live: ReadonlyMap<string, unknown>) {
    for (const key of timelineRevs.keys()) if (!live.has(key)) timelineRevs.delete(key);
  }

  /** Current count of live per-conversation revision signals (for verify-memory.ts and tests). */
  const convRevsSize = () => convRevs.size;
  /** Current count of live per-conversation reaction-scope signals (for verify-memory.ts and tests). */
  const reactionScopeRevsSize = () => reactionScopeRevs.size;

  const bootstrapListeners = new Set<() => void>();
  /** Register a cache-eviction callback invoked when `applyBootstrap` replaces `db`. */
  function onBootstrapReset(fn: () => void) {
    bootstrapListeners.add(fn);
  }
  /** Notify registered caches that `db` was replaced by a full bootstrap. */
  function notifyBootstrapReset() {
    for (const fn of bootstrapListeners) fn();
  }

  /** Remove scoped signals for conversations no longer present in `live` (called on full bootstrap). */
  function pruneConvRevs(live: ReadonlyMap<string, unknown>) {
    batch(() => {
      for (const [id, s] of convRevs) {
        if (!live.has(id)) {
          s.value++;
          convRevs.delete(id);
        }
      }
      for (const [id, s] of reactionScopeRevs) {
        if (!live.has(id)) {
          s.value++;
          reactionScopeRevs.delete(id);
        }
      }
    });
  }

  /** Remove scoped signals for identities and persons no longer present in `db` (called on full bootstrap). */
  function pruneIdentityRevs(liveIdentities: ReadonlyMap<string, unknown>, livePersons: ReadonlyMap<string, unknown>) {
    batch(() => {
      for (const [id, s] of identityRevs) {
        if (!liveIdentities.has(id)) {
          s.value++;
          identityRevs.delete(id);
        }
      }
      for (const [id, s] of personRevs) {
        if (!livePersons.has(id)) {
          s.value++;
          personRevs.delete(id);
        }
      }
    });
  }

  const dirty = {
    list: false,
    places: false,
    meta: false,
    all: false,
    mail: false,
    identities: false,
    accounts: false,
    spaces: false,
    rules: false,
    globalRules: false,
    requests: false,
    convNames: false,
    reactionUsage: false,
    allConvs: false,
    allIdentities: false,
    keys: new Set<string>(),
    convs: new Set<string>(),
    evictConvs: new Set<string>(),
    reactionScopes: new Set<string>(),
    identityIds: new Set<string>(),
    personIds: new Set<string>(),
  };
  let scheduled = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Mark a removed conversation for eviction: notifies any current subscriber on the next flush, then deletes its
   * per-conversation signals so deleted conversations never accumulate in memory.
   */
  function evictConv(id: string) {
    dirty.convs.add(id);
    dirty.reactionScopes.add(id);
    dirty.evictConvs.add(id);
    schedule();
  }

  /**
   * Something in `db` changed. 'meta': names or settings too, not only a conversation's last message and counts.
   * 'shown': only how things already where they are look (people's names and pictures), which moves `metaRev` but not
   * what is where. 'open': only which folders are open, which moves what is where (`metaDataVersion`) but nothing a
   * message or a row shows, so `metaRev` stays and the rail draws it from `rev`.
   * 'identity': only identities, the names and pictures of who wrote: as 'shown', but `placesDataVersion` stays.
   * 'unasked': only identities nothing had asked for (store.ts `absorbIdentities`): nothing drawn shows them, so `rev`
   * moves, for what lists everyone, and `metaRev`, `identitiesRev`, and `placesDataVersion` stay.
   * 'inbox': only the inbox's messages (`inbox`, `mailTriage`), and 'devices' only the hub's list of devices: `rev`
   * moves, `placesDataVersion` stays.
   * `convs` with 'list': all that changed were these conversations' last messages, counts and inbox scores; see
   * `convsChangedSince`.
   * `scope`: optional narrow domain/entity flags; when omitted, conservative defaults apply for the `kind`.
   */
  function changed(
    kind: 'list' | 'meta' | 'shown' | 'open' | 'identity' | 'unasked' | 'inbox' | 'devices',
    convs?: ReadonlySet<string>,
    scope?: ScopedChanges,
  ) {
    version++;
    if (kind !== 'identity' && kind !== 'unasked' && kind !== 'inbox' && kind !== 'devices') {
      placesVersion++;
      placesLog.set(placesVersion, kind === 'list' && convs && convs.size <= SCOPED_MAX ? convs : null);
      placesLog.delete(placesVersion - LOG_KEPT);
      if (!scope?.attentionOnly) dirty.places = true;
    }
    dirty.list = true;
    if (kind === 'meta' || kind === 'shown' || kind === 'identity') dirty.meta = true;
    if (kind === 'meta' || kind === 'open') metaVersion++;

    if (scope) {
      if (scope.identities) {
        dirty.identities = true;
        if (scope.identityIds || scope.personIds) {
          if (scope.identityIds) for (const id of scope.identityIds) dirty.identityIds.add(id);
          if (scope.personIds) for (const id of scope.personIds) dirty.personIds.add(id);
        } else {
          dirty.allIdentities = true;
        }
      } else if (scope.identityIds || scope.personIds) {
        dirty.identities = true;
        if (scope.identityIds) for (const id of scope.identityIds) dirty.identityIds.add(id);
        if (scope.personIds) for (const id of scope.personIds) dirty.personIds.add(id);
      }
      if (scope.accounts) (dirty.accounts = true), accountsVersion++;
      if (scope.spaces) dirty.spaces = true;
      if (scope.rules) dirty.rules = true;
      if (scope.globalRules) dirty.globalRules = true;
      if (scope.requests) dirty.requests = true;
      if (scope.convNames) dirty.convNames = true;
      if (scope.reactionUsage) dirty.reactionUsage = true;
      if (scope.allConvs) dirty.allConvs = true;
      else {
        if (scope.convs) for (const id of scope.convs) dirty.convs.add(id);
        if (convs && !scope.attentionOnly) for (const id of convs) dirty.convs.add(id);
      }
    } else if (kind === 'meta') {
      dirty.identities = true;
      dirty.allIdentities = true;
      dirty.accounts = true;
      accountsVersion++;
      dirty.spaces = true;
      dirty.rules = true;
      dirty.globalRules = true;
      dirty.requests = true;
      dirty.convNames = true;
      dirty.reactionUsage = true;
      dirty.allConvs = true;
    } else if (kind === 'shown') {
      dirty.identities = true;
      dirty.allIdentities = true;
      dirty.accounts = true;
      accountsVersion++;
    } else if (kind === 'identity') {
      dirty.identities = true;
      dirty.allIdentities = true;
    } else if (kind === 'list') {
      if (convs) for (const id of convs) dirty.convs.add(id);
      else dirty.allConvs = true;
    }
    schedule();
  }

  /** Something in mail changed (db.mail, or what mail/api.ts loaded). */
  function mailChanged() {
    mailVersion++;
    dirty.mail = true;
    schedule();
  }

  /** A timeline's messages or loading changed; with no key, every timeline's (what replies quote). */
  function timelineChanged(key?: string) {
    if (key === undefined) dirty.all = true;
    else dirty.keys.add(key);
    schedule();
  }

  /** Reaction scope changed for one conversation (reactions.ts): wakes only that conversation's reaction controls. */
  function reactionScopeChanged(convId: string) {
    dirty.reactionScopes.add(convId);
    schedule();
  }

  /** Reaction usage ordering changed (store.ts / sync): wakes only quick-reaction bars, never `rev` or `metaRev`. */
  function reactionUsageChanged() {
    dirty.reactionUsage = true;
    schedule();
  }

  /** Moves the signals now. A timer does this by itself; tests and snapshot restore call it directly. */
  function flush() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    scheduled = false;
    if (
      !dirty.list &&
      !dirty.places &&
      !dirty.all &&
      !dirty.mail &&
      !dirty.keys.size &&
      !dirty.identities &&
      !dirty.accounts &&
      !dirty.spaces &&
      !dirty.rules &&
      !dirty.globalRules &&
      !dirty.requests &&
      !dirty.convNames &&
      !dirty.reactionUsage &&
      !dirty.allConvs &&
      !dirty.allIdentities &&
      !dirty.convs.size &&
      !dirty.evictConvs.size &&
      !dirty.reactionScopes.size &&
      !dirty.identityIds.size &&
      !dirty.personIds.size
    )
      return;
    const {
      list,
      places,
      meta,
      all,
      mail,
      identities,
      accounts,
      spaces,
      rules,
      globalRules,
      requests,
      convNames,
      reactionUsage,
      allConvs,
      allIdentities,
      keys,
      convs,
      evictConvs,
      reactionScopes,
      identityIds,
      personIds,
    } = dirty;
    dirty.list =
      dirty.places =
      dirty.meta =
      dirty.all =
      dirty.mail =
      dirty.identities =
      dirty.accounts =
      dirty.spaces =
      dirty.rules =
      dirty.globalRules =
      dirty.requests =
      dirty.convNames =
      dirty.reactionUsage =
      dirty.allConvs =
      dirty.allIdentities =
        false;
    dirty.keys = new Set();
    dirty.convs = new Set();
    dirty.evictConvs = new Set();
    dirty.reactionScopes = new Set();
    dirty.identityIds = new Set();
    dirty.personIds = new Set();
    batch(() => {
      if (mail) mailRev.value++;
      if (list) rev.value = version;
      if (places) placesRev.value++;
      if (meta) metaRev.value++;
      if (identities) identitiesRev.value++;
      if (allIdentities) {
        for (const s of identityRevs.values()) s.value++;
        for (const s of personRevs.values()) s.value++;
      } else {
        for (const id of identityIds) {
          const s = identityRevs.get(id);
          if (s) s.value++;
        }
        for (const id of personIds) {
          const s = personRevs.get(id);
          if (s) s.value++;
        }
      }
      if (accounts) accountsRev.value++;
      if (spaces) spacesRev.value++;
      if (rules) rulesRev.value++;
      if (globalRules) globalRulesRev.value++;
      if (requests) requestsRev.value++;
      if (convNames) convNamesRev.value++;
      if (reactionUsage) reactionUsageRev.value++;
      if (allConvs) for (const s of convRevs.values()) s.value++;
      else
        for (const id of convs) {
          const s = convRevs.get(id);
          if (s) s.value++;
        }
      for (const id of reactionScopes) {
        const s = reactionScopeRevs.get(id);
        if (s) s.value++;
      }
      for (const id of evictConvs) {
        convRevs.delete(id);
        reactionScopeRevs.delete(id);
      }
      if (all) for (const s of timelineRevs.values()) s.value++;
      else
        for (const k of keys) {
          const s = timelineRevs.get(k);
          if (s) s.value++;
        }
    });
  }

  /**
   * Runs `run` once, as soon as `ready()` holds: at once, or after a change to the list (`rev`) makes it so; never after
   * `ms`. `run` is not watched: whatever signals it reads and writes do not run the wait again. (Android's Answer on a
   * cold start joined the call from inside its wait, and `startCall` reads and sets the call, so each join ran the wait
   * again: a hundred joins, each asking for the microphone and opening a socket, until Preact gave up on the cycle.)
   */
  function onceListed(ready: () => boolean, run: () => void, ms: number): void {
    let done = false;
    let stop: (() => void) | null = null;
    const giveUp = setTimeout(() => stop?.(), ms);
    stop = effect(() => {
      rev.value;
      if (done || !ready()) return;
      done = true;
      clearTimeout(giveUp);
      // Not from inside the effect's own run, which may be its first, before `stop` is set.
      queueMicrotask(() => stop?.());
      untracked(run);
    });
  }

  /**
   * Once the task that changed things is done: a burst of events, a page and its identities, move each signal once.
   * Not once per frame: a flush in the frame renders in the same task as the layout and paint after it, which made
   * the longest task of a switch twice as long (docs/perf.md), and a hidden page gets no frames.
   */
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    flushTimer = setTimeout(flush, 0);
  }

  function reset() {
    flush();
    version = placesVersion = metaVersion = mailVersion = accountsVersion = 0;
    placesLog.clear();
    bootstrapListeners.clear();
    for (const map of [timelineRevs, convRevs, reactionScopeRevs, identityRevs, personRevs]) map.clear();
    for (const s of [
      rev, metaRev, mailRev, presenceRev, identitiesRev, accountsRev, spacesRev, rulesRev, globalRulesRev,
      requestsRev, convNamesRev, placesRev, reactionUsageRev,
    ]) s.value = 0;
  }

  return {
    rev, metaRev, mailRev, presenceRev, identitiesRev, accountsRev, spacesRev, rulesRev, globalRulesRev,
    requestsRev, convNamesRev, placesRev, reactionUsageRev, dataVersion, placesDataVersion, convsChangedSince,
    metaDataVersion, mailDataVersion, accountsDataVersion, timelineRev, convRev, reactionScopeRev, identityRev,
    personRev, evictTimelineRev, pruneTimelineRevs, convRevsSize, reactionScopeRevsSize, onBootstrapReset,
    notifyBootstrapReset, pruneConvRevs, pruneIdentityRevs, evictConv, changed, mailChanged, timelineChanged,
    reactionScopeChanged, reactionUsageChanged, flush, onceListed, reset,
  };
}

export const defaultVersions = createVersions();
export const {
  rev, metaRev, mailRev, presenceRev, identitiesRev, accountsRev, spacesRev, rulesRev, globalRulesRev,
  requestsRev, convNamesRev, placesRev, reactionUsageRev, dataVersion, placesDataVersion, convsChangedSince,
  metaDataVersion, mailDataVersion, accountsDataVersion, timelineRev, convRev, reactionScopeRev, identityRev,
  personRev, evictTimelineRev, pruneTimelineRevs, convRevsSize, reactionScopeRevsSize, onBootstrapReset,
  notifyBootstrapReset, pruneConvRevs, pruneIdentityRevs, evictConv, changed, mailChanged, timelineChanged,
  reactionScopeChanged, reactionUsageChanged, flush, onceListed,
} = defaultVersions;

/**
 * Moves once a minute while the page is shown, and when it is shown again: what says how long ago something was
 * (an inbox row's time, a reply's ↩) reads this, not `rev`, so a message arriving draws its own row's time and not
 * every row's (docs/perf.md).
 */
const minute = signal(0);
let clock: ReturnType<typeof setInterval> | undefined;
export function readMinute(): number {
  if (clock === undefined && typeof document !== 'undefined') {
    const tick = () => document.visibilityState === 'visible' && minute.value++;
    clock = setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
  }
  return minute.value;
}
