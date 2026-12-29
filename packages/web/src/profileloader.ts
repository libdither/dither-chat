/**
 * Profile bundle loading, ETag revalidation, and hub-only batch prefetching (docs/profile.md).
 *
 * Uses `profilecache.ts` (RAM LRU + compressed IndexedDB) so opening a cached profile renders at 0 ms and skips
 * redundant hub fetches whenever the journal hasn't dirtied it. When dirty or missing, a single GET with
 * `If-None-Match` (or POST /api/profiles/batch for prefetch) revalidates cheaply with 304s.
 *
 * Strictly hub-local: never triggers external network adapter commands or external `/media/` fetches during prefetch;
 * live network refreshes (`GET /api/identities/:id/about` or `GET /api/(conversations|spaces)/:id/about`) only happen
 * when the user actually opens a profile.
 */
import { http } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { callEndpoint, hubFetch } from './api.ts';
import { isLoginRefusal, needLogin } from './login.ts';
import {
  ensureProfileIndex,
  forgetProfile,
  getCacheGen,
  getDirtyRev,
  getProfileCached,
  getProfileMeta,
  getProfileSync,
  markProfileClean,
  putProfileCached,
  sanitizeBundle,
} from './profilecache.ts';
import { absorbIdentities, db } from './store.ts';

/** How long a clean (non-dirty) cached full bundle skips even an If-None-Match check on open. */
const CLEAN_SKIP_MS = 5 * 60_000;
/** How long a clean cached bundle skips re-prefetching in background batches. */
const PREFETCH_CLEAN_MS = 30 * 60_000;
/** Maximum keys per batch prefetch POST. */
export const PROFILE_BATCH_SIZE = 15;

const DAYS_KEY = 'dither.activityDays';

function preferredActivityDays(): number {
  if (typeof localStorage === 'undefined') return 30;
  try {
    const d = Number(localStorage.getItem(DAYS_KEY));
    return d === 7 || d === 30 || d === 90 ? d : 30;
  } catch {
    return 30;
  }
}

function clientTimeZone(): { tz?: string; offset?: number; label: string } {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return { tz, label: tz };
  } catch {}
  const offset = -new Date().getTimezoneOffset();
  return { offset, label: `off:${offset}` };
}

const isPlace = (key: P.ProfileBundleKey) => key.startsWith('c:') || key.startsWith('s:');

/** Cache storage key: place views requested for a specific "Seen as" account are scoped by accountId. */
export function profileCacheKey(key: P.ProfileBundleKey, accountId?: string): string {
  if (accountId && isPlace(key)) return `${key}@${accountId}`;
  return key;
}

/** A pin's original can live in another topic. No event for this profile
 * is required when the original moves, disappears or loses a timed pin.
 * Keep cached settings visible, but wait for the hub to validate older pins. */
export function profilePreview(b: P.ProfileBundle | undefined, cacheKey: string) {
  if (b?.kind !== 'place' || !b.about?.pinned) return b;
  const { kind, id } = b.about.target;
  if (kind === 'conversation' ? db.conversations.peek(id)?.frozen : db.spaces.peek(id)?.frozen) return b;
  const meta = getProfileMeta(cacheKey);
  const checked = meta?.etag === b.etag ? meta.syncSeq : undefined;
  if (!meta?.dirty && (!db.sync || (checked ?? b.syncSeq ?? -1) >= db.sync.seq)) return b;
  return { ...b, about: { ...b.about, pinned: undefined } };
}

/** Absorb missing identities carried inside a profile bundle without overwriting fresher live `db.identities`. */
function absorbBundleIdentities(bundle: P.ProfileBundle): void {
  const list: P.IdentityView[] = [];
  if (bundle.kind === 'person') {
    list.push(...bundle.profile.identities, ...bundle.profile.mentioned);
    for (const a of bundle.profile.abouts) list.push(...a.identities);
    if (bundle.close?.identities.length) list.push(...bundle.close.identities);
    if (bundle.voice?.identities.length) list.push(...bundle.voice.identities);
    if (bundle.changes?.identities.length) list.push(...bundle.changes.identities);
    if (bundle.statusChanges?.identities.length) list.push(...bundle.statusChanges.identities);
    if (bundle.presenceChanges?.identities.length) list.push(...bundle.presenceChanges.identities);
  } else {
    if (bundle.about?.identities?.length) list.push(...bundle.about.identities);
    if (bundle.changes?.identities.length) list.push(...bundle.changes.identities);
  }
  if (list.length) absorbIdentities(list, { overwrite: false, quietUnasked: true });
}

/** Open and hover can share a read. A later refresh supersedes it, including
 * for callers already awaiting the old result. */
type ProfileResult = P.ProfileBundle | 'notFound' | 'offline';
interface Flight {
  promise: Promise<ProfileResult>;
  stamp: string;
  next?: Promise<ProfileResult>;
}
const inFlight = new Map<string, Flight>();

interface LoadProfileOpts {
  coreOnly?: boolean;
  accountId?: string;
  days?: number;
  force?: boolean;
  /** Apply live pin changes before publishing a response to disk or other views. */
  reconcileAbout?: (about: P.AboutView) => P.AboutView;
  /** Keep in hot RAM LRU (default true on open/hover; false on bulk idle crawl). */
  promoteRam?: boolean;
  /** Pin in local storage (e.g. self profile). */
  pinned?: boolean;
}

/**
 * Load a profile bundle, returning a clean cached copy immediately when valid, or revalidating with `If-None-Match`.
 * `onCached` is called as soon as a matching cached copy (RAM or IDB) is available, even if a background revalidation runs.
 */
export async function loadProfileBundle(
  key: P.ProfileBundleKey,
  opts: LoadProfileOpts & { onCached?: (b: P.ProfileBundle) => void } = {},
): Promise<ProfileResult> {
  const days = opts.days ?? preferredActivityDays();
  const z = clientTimeZone();
  const coreOnly = opts.coreOnly === true;
  const pinned = opts.pinned ?? (key.startsWith('p:') && key.slice(2) === db.selfPersonId);
  const cKey = profileCacheKey(key, opts.accountId);

  // Fast path: check RAM LRU synchronously, else point-read IDB.
  const promoteRam = opts.promoteRam !== false;
  let cached = getProfileSync(cKey) ?? await getProfileCached(cKey, { promoteRam });
  if (cached?.kind === 'place' && opts.accountId && cached.accountId !== opts.accountId) cached = undefined;
  const preview = profilePreview(cached, cKey);
  if (preview) {
    absorbBundleIdentities(preview);
    opts.onCached?.(preview);
  }

  const meta = getProfileMeta(cKey);
  const now = Date.now();
  const chartMismatch =
    cached?.kind === 'person' &&
    !coreOnly &&
    !cached.coreOnly &&
    !!cached.chart &&
    (cached.chart.days !== days || (!!z.tz && cached.chart.zone !== z.tz));
  const needsUpgrade = !coreOnly && !!cached?.coreOnly;

  // If clean, fresh enough, and covers the requested detail level & timezone, skip the hub completely!
  if (
    cached?.etag && cached === preview &&
    !opts.force &&
    !meta?.dirty &&
    !needsUpgrade &&
    !chartMismatch &&
    meta &&
    now - meta.checkedAt < CLEAN_SKIP_MS
  ) {
    return cached;
  }

  const flightKey = `${cKey}|${coreOnly ? 'c' : 'f'}|${days}|${z.label}`;
  const live = inFlight.get(flightKey);
  const startGen = getCacheGen();
  const startDirtyRev = getDirtyRev(cKey);
  const seq = isPlace(key) ? db.sync?.seq : undefined;
  const stamp = `${startGen}/${startDirtyRev}/${seq}`;
  if (!opts.force && live?.stamp === stamp) return live.promise;

  async function read(): Promise<ProfileResult> {
    const qs = new URLSearchParams();
    if (coreOnly) qs.set('core', '1');
    else {
      if (z.tz) qs.set('tz', z.tz);
      else if (z.offset !== undefined) qs.set('offset', String(z.offset));
      qs.set('days', String(days));
    }
    if (opts.accountId) qs.set('account', opts.accountId);
    const url = `/api/profiles/${key.slice(0, 2)}${encodeURIComponent(key.slice(2))}?${qs.toString()}`;
    const headers: Record<string, string> = {};
    if (!needsUpgrade && !chartMismatch && !opts.force && cached?.etag) headers['if-none-match'] = cached.etag;

    try {
      const { res, text } = await hubFetch(url, { method: 'GET', headers });
      if (startGen !== getCacheGen()) return 'offline';
      if (flight.next) return flight.next;
      if (res.status === 304 && cached) {
        markProfileClean(cKey, res.headers.get('etag') ?? cached.etag, startGen, startDirtyRev, seq);
        return cached;
      }
      if (res.status === 404) {
        await forgetProfile(cKey);
        return 'notFound';
      }
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) {
        if (isLoginRefusal(res.status, data)) needLogin(!!data?.setup);
        return preview ?? 'offline';
      }
      const bundle = sanitizeBundle(data as P.ProfileBundle);
      // Reject mismatched account responses defensively.
      if (opts.accountId && bundle.kind === 'place' && bundle.accountId !== opts.accountId) {
        return preview ?? 'offline';
      }
      if (bundle.kind === 'place' && bundle.about && opts.reconcileAbout) {
        // A locally filtered list no longer matches the hub's validator.
        const about = opts.reconcileAbout(bundle.about);
        if (about !== bundle.about) bundle.etag = '';
        bundle.about = about;
      }
      absorbBundleIdentities(bundle);
      await putProfileCached(bundle, {
        cacheKey: cKey,
        pinned,
        promoteRam,
        expectedGen: startGen,
        expectedDirtyRev: startDirtyRev,
      });
      return bundle;
    } catch {
      // Offline or hub unreachable: gracefully stay on cached bundle if we have one.
      return preview ?? 'offline';
    }
  }
  const promise = read().then(result => flight.next ?? result).finally(() => {
    if (!flight.next) inFlight.delete(flightKey);
  });

  const flight: Flight = { promise, stamp };
  if (live) live.next = promise;
  inFlight.set(flightKey, flight);
  return promise;
}

/**
 * Warm a single hub-local profile on user intent (hover, pointerdown, or opening a DM/chat).
 * If already cached cleanly in IDB, promotes it into RAM LRU so the click is 0 ms synchronous; otherwise fetches from hub.
 */
export async function warmProfile(key: P.ProfileBundleKey, opts: { coreOnly?: boolean } = {}): Promise<void> {
  await ensureProfileIndex();
  const meta = getProfileMeta(key);
  const now = Date.now();
  const needsUpgrade = !opts.coreOnly && !!meta?.coreOnly;
  if (meta && !meta.dirty && !needsUpgrade && now - meta.checkedAt < PREFETCH_CLEAN_MS) {
    const hit = await getProfileCached(key, { promoteRam: true });
    if (hit) {
      absorbBundleIdentities(hit);
      return;
    }
  }
  await loadProfileBundle(key, { coreOnly: opts.coreOnly, promoteRam: true });
}

/**
 * Prefetch a batch of hub-local profiles in one `POST /api/profiles/batch` round trip (never calls external networks).
 * Writes directly to IndexedDB without evicting the hot RAM LRU.
 */
export async function prefetchProfileBatch(
  keys: P.ProfileBundleKey[],
  opts: { coreOnly?: boolean; signal?: AbortSignal } = {},
): Promise<{ fetched: number; notModified: number }> {
  await ensureProfileIndex();
  if (opts.signal?.aborted) return { fetched: 0, notModified: 0 };
  const startGen = getCacheGen();
  const now = Date.now();
  const coreOnly = opts.coreOnly === true;
  const todo: P.ProfileBatchItemRequest[] = [];
  const startRevs = new Map<string, number>();
  for (const key of keys) {
    if (todo.length >= PROFILE_BATCH_SIZE) break;
    const meta = getProfileMeta(key);
    const needsUpgrade = !coreOnly && !!meta?.coreOnly;
    if (meta && !meta.dirty && !needsUpgrade && now - meta.checkedAt < PREFETCH_CLEAN_MS) continue;
    const etag = meta && !needsUpgrade ? meta.etag : undefined;
    todo.push(etag ? { key, etag } : { key });
    startRevs.set(key, getDirtyRev(key));
  }
  if (!todo.length) return { fetched: 0, notModified: 0 };

  const z = clientTimeZone();
  const days = preferredActivityDays();
  const body: P.ProfileBatchRequest = {
    items: todo,
    coreOnly,
    ...(!coreOnly ? { days, ...(z.tz ? { tz: z.tz } : { offset: z.offset }) } : {}),
  };

  const resp = await callEndpoint(http.profileBatch, { body, signal: opts.signal });
  if (startGen !== getCacheGen() || opts.signal?.aborted) return { fetched: 0, notModified: 0 };
  let fetched = 0;
  let notModified = 0;

  for (const item of resp.items) {
    if (startGen !== getCacheGen()) break;
    if ('notFound' in item) {
      await forgetProfile(item.key);
    } else if ('notModified' in item) {
      markProfileClean(item.key, item.etag, startGen, startRevs.get(item.key));
      notModified++;
    } else if ('bundle' in item) {
      const pinned = item.bundle.key.startsWith('p:') && item.bundle.key.slice(2) === db.selfPersonId;
      await putProfileCached(item.bundle, {
        pinned,
        promoteRam: false,
        expectedGen: startGen,
        expectedDirtyRev: startRevs.get(item.key),
        rejectCoreDowngrade: true,
      });
      fetched++;
    }
  }

  return { fetched, notModified };
}
