/**
 * Local profile cache (docs/profile.md "Local cache and prefetching"):
 *
 * Keeps hub-local profile bundles in IndexedDB (`dither-chat` / `profiles` store), compressed with gzip where
 * supported, behind a tiny in-memory `#index` and a bounded hot RAM LRU (`MAX_RAM_PROFILES`).
 *
 * Unlike `keptpages.ts` (which holds up to 60 timelines and hydrates all of them after first paint), profiles can scale
 * to thousands of people and places: only `#index` is read at startup, and individual records are point-read lazily on
 * open or hover. Under storage pressure, eviction is tiered: oldest non-pinned full bundles are first stripped to
 * `coreOnly` (~75% smaller while keeping bio/accounts/mutuals instant), then evicted LRU-first.
 */
import type * as P from '@dither-chat/protocol';
import { afterContent } from './boot.ts';
import { openAppDb, PROFILES_STORE } from './idb.ts';
import { logoutHooks } from './login.ts';
import { sized } from './perf.ts';
import { budgetHooks, currentPoolBudgets, noteQuotaPressure } from './storage.ts';
import { db, eventHooks, retention } from './store.ts';

const PROFILE_CACHE_SCHEMA = 'pb1';
const PROFILE_INDEX_KEY = '#index';
// A pb1 place can include pins observed only by another account. Keep the
// existing index for eviction and person profiles, but refetch old places.
function recordSchema(key: string) {
  return key.startsWith('c:') || key.startsWith('s:') ? 'pb2' : PROFILE_CACHE_SCHEMA;
}
/** Hot parsed bundles kept in RAM so revisiting a profile or hovering is 0 ms synchronous without leaking memory. */
const MAX_RAM_PROFILES = 20;
/** Compress records above this byte threshold when CompressionStream is available (~4–5× smaller). */
const COMPRESS_MIN_BYTES = 512;
/** Target fill after a hard trim pass so subsequent writes don't immediately re-trim. */
const TRIM_TARGET_RATIO = 0.85;
/** Debounce delay for persisting `#index` after reads/touches. */
const INDEX_FLUSH_MS = 1500;

export interface ProfileMeta {
  /** Last access or prefetch timestamp (ms). */
  at: number;
  /** Stored payload size in bytes (compressed when gzipped, else UTF-8 length). */
  bytes: number;
  /** Hub bundle ETag. */
  etag: string;
  /** When the hub assembled the bundle. */
  fetchedAt: number;
  /** When this device last validated the bundle (200 or 304). */
  checkedAt: number;
  /** Hub journal seq at bundle assembly, if known. */
  syncSeq?: number;
  /** True when only core profile data is stored. */
  coreOnly?: true;
  /** True when a hub event arrived that may have changed this profile. */
  dirty?: true;
  /** Never evicted (e.g. self profile). */
  pinned?: true;
  /** Access count for weighted LRU eviction. */
  hits: number;
}

interface ProfileRecord {
  schema: string;
  key: string;
  /** Plain JSON string, or gzip-compressed UTF-8 JSON bytes (`gz: true`). */
  data: string | Uint8Array;
  gz?: true;
}

interface ProfileIndexRecord {
  schema: string;
  entries: [string, ProfileMeta][];
  syncEpoch?: string;
}

interface TrimPlan {
  /** Full records to strip down to `coreOnly` (soft pressure). */
  strip: string[];
  /** Records to delete completely (hard pressure). */
  del: string[];
}

/**
 * Strip heavy tail cards from a full bundle so a profile stays instant (hero, bio/abouts, accounts, links, mutuals,
 * note, counts) in ~20–25% of the bytes.
 */
export function stripProfileBundleToCore(bundle: P.ProfileBundle): P.ProfileBundle {
  if (bundle.coreOnly) return bundle;
  if (bundle.kind === 'person') {
    const profile: P.ProfileView = {
      ...bundle.profile,
      recent: bundle.profile.recent.slice(0, 6),
    };
    return {
      kind: 'person',
      key: bundle.key,
      etag: bundle.etag,
      fetchedAt: bundle.fetchedAt,
      ...(bundle.syncSeq !== undefined ? { syncSeq: bundle.syncSeq } : {}),
      coreOnly: true,
      profile,
      ...(bundle.counts ? { counts: bundle.counts } : {}),
    };
  }
  return {
    kind: 'place',
    key: bundle.key,
    etag: bundle.etag,
    fetchedAt: bundle.fetchedAt,
    ...(bundle.syncSeq !== undefined ? { syncSeq: bundle.syncSeq } : {}),
    coreOnly: true,
    ...(bundle.accountId !== undefined ? { accountId: bundle.accountId } : {}),
    about: bundle.about,
  };
}

/**
 * Pure metadata index and tiered eviction planner (unit-tested without IndexedDB).
 */
export class ProfileIndex {
  private map = new Map<string, ProfileMeta>();
  private total = 0;

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.total;
  }

  stats(): { count: number; fullCount: number; coreCount: number; personCount: number; placeCount: number; bytes: number } {
    let fullCount = 0;
    let coreCount = 0;
    let personCount = 0;
    let placeCount = 0;
    for (const [k, m] of this.map) {
      if (m.coreOnly) coreCount++;
      else fullCount++;
      if (k.startsWith('p:') || k.startsWith('i:')) personCount++;
      else placeCount++;
    }
    return { count: this.map.size, fullCount, coreCount, personCount, placeCount, bytes: this.total };
  }

  adopt(rec: ProfileIndexRecord | undefined, schema: string): void {
    this.map.clear();
    this.total = 0;
    if (!rec || rec.schema !== schema || !Array.isArray(rec.entries)) return;
    for (const [k, m] of rec.entries) {
      if (typeof k !== 'string' || !m || typeof m.bytes !== 'number' || !Number.isFinite(m.bytes) || m.bytes < 0) continue;
      this.map.set(k, m);
      this.total += m.bytes;
    }
  }

  serialize(schema: string, syncEpoch?: string): ProfileIndexRecord {
    return { schema, entries: [...this.map.entries()], ...(syncEpoch ? { syncEpoch } : {}) };
  }

  get(key: string): ProfileMeta | undefined {
    return this.map.get(key);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  set(key: string, meta: ProfileMeta): void {
    const prev = this.map.get(key);
    if (prev) this.total = Math.max(0, this.total - prev.bytes);
    this.map.set(key, meta);
    this.total += meta.bytes;
  }

  touch(key: string, now: number): boolean {
    const m = this.map.get(key);
    if (!m) return false;
    m.at = now;
    m.hits = Math.min(10_000, (m.hits ?? 0) + 1);
    return true;
  }

  markDirty(key: string): boolean {
    const m = this.map.get(key);
    if (!m || m.dirty) return false;
    m.dirty = true;
    return true;
  }

  markAllDirty(): void {
    for (const m of this.map.values()) m.dirty = true;
  }

  markClean(key: string, now: number, etag?: string, seq?: number): boolean {
    const m = this.map.get(key);
    if (!m) return false;
    delete m.dirty;
    m.checkedAt = now;
    if (etag) m.etag = etag;
    // A 304 validated this exact snapshot through at least the cursor
    // at request start. Later frames still require a check on reopen.
    if (seq !== undefined && (m.syncSeq ?? -1) < seq) m.syncSeq = seq;
    return true;
  }

  delete(key: string): boolean {
    const prev = this.map.get(key);
    if (!prev) return false;
    this.total = Math.max(0, this.total - prev.bytes);
    this.map.delete(key);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }

  /**
   * Compute a tiered eviction plan when `bytes > maxBytes`:
   * 1. First downgrade oldest non-pinned full profiles to `coreOnly` (estimated ~70% byte savings each).
   * 2. If estimated bytes still exceed `maxBytes * TRIM_TARGET_RATIO`, delete oldest non-pinned entries (with a small
   *    recency bonus for frequently visited profiles) until under target.
   */
  planTrim(maxBytes: number): TrimPlan {
    if (this.total <= maxBytes) return { strip: [], del: [] };
    const target = Math.floor(maxBytes * TRIM_TARGET_RATIO);
    const strip: string[] = [];
    const del: string[] = [];
    let est = this.total;

    // Weight recency with a modest hit bonus (up to +12 hours per log2(hits)) so frequently viewed profiles stay longer.
    const score = (m: ProfileMeta) => m.at + Math.log2(Math.max(1, m.hits)) * 12 * 3_600_000;
    const evictable = [...this.map.entries()].filter(([, m]) => !m.pinned).sort((a, b) => score(a[1]) - score(b[1]));

    // Pass 1: strip heavy cards from oldest full records.
    for (const [k, m] of evictable) {
      if (est <= target) break;
      if (m.coreOnly) continue;
      strip.push(k);
      est -= Math.floor(m.bytes * 0.7);
    }

    // Pass 2: hard eviction of oldest entries if still over target.
    if (est > target) {
      const strippedSet = new Set(strip);
      for (const [k, m] of evictable) {
        if (est <= target) break;
        del.push(k);
        // Subtract the remaining estimated bytes of this record.
        est -= strippedSet.has(k) ? Math.ceil(m.bytes * 0.3) : m.bytes;
      }
      // Do not bother stripping a record that is also being deleted in the same trim pass.
      if (del.length) {
        const delSet = new Set(del);
        for (let i = strip.length - 1; i >= 0; i--) if (delSet.has(strip[i]!)) strip.splice(i, 1);
      }
    }

    return { strip, del };
  }
}

// ------------------------------------------------------------------ retention & story filtering

/** Strip expired stories and fields disallowed by current retention settings. */
export function sanitizeBundle<T extends P.ProfileBundle>(bundle: T, now = Date.now()): T {
  const ret = retention.value;
  if (bundle.kind === 'place') {
    if (!bundle.stories?.length) return bundle;
    const live = bundle.stories.filter((s) => s.expiresAt > now);
    return live.length === bundle.stories.length ? bundle : ({ ...bundle, stories: live } as T);
  }
  let changed = false;
  let next: P.PersonProfileBundle = bundle;
  const ensure = () => {
    if (!changed) {
      next = { ...bundle };
      changed = true;
    }
  };
  if (!ret.adversarial) {
    if (next.statusChanges) {
      ensure();
      delete next.statusChanges;
    }
    if (next.presenceChanges) {
      ensure();
      delete next.presenceChanges;
    }
  }
  if (!(ret.adversarial && ret.voice)) {
    if (next.voice?.voice) {
      ensure();
      next.voice = { voice: null, identities: [] };
    }
    if (next.close?.close.some((c) => c.voiceMinutes)) {
      ensure();
      next.close = {
        ...next.close!,
        close: next.close!.close.map((c) => (c.voiceMinutes ? { ...c, voiceMinutes: 0 } : c)),
      };
    }
  }
  if (!(ret.adversarial && ret.members) && next.profile.memberOf?.length) {
    ensure();
    next.profile = { ...next.profile, memberOf: undefined };
  }
  if (next.chart) {
    const keepPres = !!(ret.adversarial && ret.presence);
    const keepStat = !!(ret.adversarial && ret.statuses);
    const hasPres = !keepPres && next.chart.presence != null;
    const hasStat = !keepStat && !!next.chart.statuses?.length;
    if (hasPres || hasStat) {
      ensure();
      next.chart = {
        ...next.chart,
        ...(hasPres ? { presence: undefined } : {}),
        ...(hasStat ? { statuses: undefined } : {}),
      };
    }
  }
  if (next.stories) {
    let anyExpired = false;
    const filtered: Record<string, P.StoryView[]> = {};
    for (const [id, list] of Object.entries(next.stories)) {
      const live = list.filter((s) => s.expiresAt > now);
      if (live.length !== list.length) anyExpired = true;
      filtered[id] = live;
    }
    if (anyExpired) {
      ensure();
      next.stories = filtered;
    }
  }
  return next as T;
}

// ------------------------------------------------------------------ compression helpers

const enc = new TextEncoder();
const dec = new TextDecoder();

const hasCompression = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

async function encodeRecord(key: string, bundle: P.ProfileBundle): Promise<{ rec: ProfileRecord; bytes: number }> {
  const json = JSON.stringify(bundle);
  const raw = enc.encode(json);
  if (hasCompression() && raw.byteLength >= COMPRESS_MIN_BYTES) {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      const writeP = (async () => {
        try {
          await writer.write(new Uint8Array(raw));
          await writer.close();
        } catch {
          try {
            await writer.abort();
          } catch {}
        }
      })();
      const readP = new Response(cs.readable).arrayBuffer();
      const [, buf] = await Promise.all([writeP, readP]);
      const compressed = new Uint8Array(buf);
      if (compressed.byteLength < raw.byteLength) {
        return { rec: { schema: recordSchema(key), key, data: compressed, gz: true }, bytes: compressed.byteLength };
      }
    } catch {}
  }
  return { rec: { schema: recordSchema(key), key, data: json }, bytes: raw.byteLength };
}

async function decodeRecord(rec: ProfileRecord): Promise<P.ProfileBundle | null> {
  if (!rec || rec.schema !== recordSchema(rec.key)) return null;
  try {
    if (rec.gz && rec.data instanceof Uint8Array) {
      if (!hasCompression()) return null;
      const ds = new DecompressionStream('gzip');
      const writer = ds.writable.getWriter();
      let writeFailed = false;
      const writeP = (async () => {
        try {
          await writer.write(new Uint8Array(rec.data as Uint8Array));
          await writer.close();
        } catch {
          writeFailed = true;
          try {
            await writer.abort();
          } catch {}
        }
      })();
      const readP = new Response(ds.readable).text().catch(() => null);
      const [, out] = await Promise.all([writeP, readP]);
      if (writeFailed || out === null) return null;
      return JSON.parse(out) as P.ProfileBundle;
    }
    if (typeof rec.data === 'string') return JSON.parse(rec.data) as P.ProfileBundle;
    if (rec.data instanceof Uint8Array) return JSON.parse(dec.decode(rec.data)) as P.ProfileBundle;
  } catch {}
  return null;
}

// ------------------------------------------------------------------ singleton store

const index = new ProfileIndex();
/** Bounded hot RAM LRU (Map insertion order = oldest first). */
const ram = new Map<string, P.ProfileBundle>();
/** Listeners notified when a cached bundle changes (open ProfilePane / PlaceProfile). */
const listeners = new Map<string, Set<(bundle: P.ProfileBundle) => void>>();
/** Per-key invalidation counter so late 304/200 responses cannot erase invalidations received while in flight. */
const dirtyRev = new Map<string, number>();
/** Per-key serialized write queue so concurrent puts/patches/forgets never clobber one another. */
const keyQueue = new Map<string, Promise<void>>();
/** Dirty keys buffered before `#index` finishes hydrating. */
const pendingDirty = new Set<string>();
/** Keys whose metadata (touch/dirty/clean) changed locally and still needs flushing. */
const dirtyMetaKeys = new Set<string>();
/** Keys marked dirty locally whose dirty flag must survive unrelated commits/rehydrations until flushed or rewritten. */
const localDirtyKeys = new Set<string>();
/** Keys explicitly marked clean by this tab (304); access-only touches must never clear another tab's dirty flag. */
const localCleanKeys = new Set<string>();

let cacheGen = 0;
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let indexTimer: ReturnType<typeof setTimeout> | undefined;
let trimInFlight: Promise<void> | null = null;
let hooked = false;
let knownSyncEpoch: string | undefined;

type CacheChannelMsg = { t: 'put'; key: string } | { t: 'del'; key: string } | { t: 'clear' };
let channel: BroadcastChannel | null = null;

function ensureChannel(): void {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  try {
    channel = new BroadcastChannel('dither-profile-cache');
    channel.onmessage = (e: MessageEvent<CacheChannelMsg>) => {
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (m.t === 'clear') {
        invalidateInMemory();
      } else if (m.t === 'del' && typeof m.key === 'string') {
        ram.delete(m.key);
        index.delete(m.key);
      } else if (m.t === 'put' && typeof m.key === 'string') {
        ram.delete(m.key);
        bumpDirtyRev(m.key);
        hydrated = false;
        hydratePromise = null;
      }
    };
  } catch {
    channel = null;
  }
}

function postChannel(msg: CacheChannelMsg): void {
  try {
    channel?.postMessage(msg);
  } catch {}
}

export function getCacheGen(): number {
  return cacheGen;
}

export function getDirtyRev(key: string): number {
  return dirtyRev.get(key) ?? 0;
}

function bumpDirtyRev(key: string): number {
  const next = (dirtyRev.get(key) ?? 0) + 1;
  dirtyRev.set(key, next);
  return next;
}

function enqueueKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyQueue.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const done = run.then(
    () => {
      if (keyQueue.get(key) === done) keyQueue.delete(key);
    },
    () => {
      if (keyQueue.get(key) === done) keyQueue.delete(key);
    },
  );
  keyQueue.set(key, done);
  return run;
}

function invalidateInMemory(): void {
  cacheGen++;
  if (indexTimer !== undefined) {
    clearTimeout(indexTimer);
    indexTimer = undefined;
  }
  hydrated = false;
  hydratePromise = null;
  trimInFlight = null;
  knownSyncEpoch = undefined;
  ram.clear();
  index.clear();
  dirtyRev.clear();
  pendingDirty.clear();
  dirtyMetaKeys.clear();
  localDirtyKeys.clear();
  localCleanKeys.clear();
}

sized('profilesHeld', () => ram.size);

function setRam(key: string, bundle: P.ProfileBundle): void {
  ram.delete(key);
  ram.set(key, bundle);
  while (ram.size > MAX_RAM_PROFILES) {
    const oldest = ram.keys().next().value;
    if (oldest === undefined) break;
    ram.delete(oldest);
  }
}

function notify(key: string, bundle: P.ProfileBundle): void {
  const ls = listeners.get(key);
  if (ls) for (const fn of ls) fn(bundle);
}

/** Subscribe to updates for a specific cached profile key. */
export function subscribeProfile(key: string, fn: (bundle: P.ProfileBundle) => void): () => void {
  let ls = listeners.get(key);
  if (!ls) listeners.set(key, (ls = new Set()));
  ls.add(fn);
  return () => {
    ls!.delete(fn);
    if (!ls!.size) listeners.delete(key);
  };
}

function isQuotaError(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

/**
 * Atomic transactional read-modify-write of `#index` alongside record puts/deletes so concurrent tabs never overwrite
 * each other's persisted index entries and failed transactions leave disk consistent.
 */
async function commitIndexTx(
  gen: number,
  ops: {
    puts?: { key: string; rec: ProfileRecord; meta: ProfileMeta }[];
    metaOnly?: { key: string; meta: ProfileMeta }[];
    deletes?: string[];
  },
): Promise<boolean> {
  if (gen !== cacheGen || typeof indexedDB === 'undefined') return false;
  const d = await openAppDb();
  if (gen !== cacheGen) return false;
  let mergedEntries: [string, ProfileMeta][] = [];
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction(PROFILES_STORE, 'readwrite');
    const st = t.objectStore(PROFILES_STORE);
    const getReq = st.get(PROFILE_INDEX_KEY);
    getReq.onsuccess = () => {
      if (gen !== cacheGen) {
        try {
          t.abort();
        } catch {}
        return;
      }
      const persisted = getReq.result as ProfileIndexRecord | undefined;
      const map = new Map<string, ProfileMeta>();
      if (persisted && persisted.schema === PROFILE_CACHE_SCHEMA && Array.isArray(persisted.entries)) {
        for (const [k, m] of persisted.entries) {
          if (typeof k === 'string' && m && typeof m.bytes === 'number') map.set(k, m);
        }
      }
      if (ops.deletes) {
        for (const k of ops.deletes) {
          st.delete(k);
          map.delete(k);
        }
      }
      if (ops.puts) {
        for (const p of ops.puts) {
          st.put(p.rec, p.key);
          map.set(p.key, p.meta);
        }
      }
      if (ops.metaOnly) {
        for (const u of ops.metaOnly) {
          const cur = map.get(u.key);
          if (!cur) continue;
          // Patch only access/dirty fields onto the persisted record; never clobber another tab's newer payload/ETag/bytes/coreOnly.
          const sameVersion = cur.etag === u.meta.etag;
          const next: ProfileMeta = {
            ...cur,
            at: Math.max(cur.at, u.meta.at),
            hits: Math.max(cur.hits, u.meta.hits),
            ...(sameVersion ? { checkedAt: Math.max(cur.checkedAt, u.meta.checkedAt) } : {}),
          };
          if (u.meta.dirty) next.dirty = true;
          else if (sameVersion && localCleanKeys.has(u.key) && !localDirtyKeys.has(u.key)) delete next.dirty;
          map.set(u.key, next);
        }
      }
      mergedEntries = [...map.entries()];
      const epoch = db.sync?.epoch ?? knownSyncEpoch;
      st.put({ schema: PROFILE_CACHE_SCHEMA, entries: mergedEntries, ...(epoch ? { syncEpoch: epoch } : {}) } satisfies ProfileIndexRecord, PROFILE_INDEX_KEY);
      t.commit?.();
    };
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error ?? new Error('aborted'));
  });
  if (gen !== cacheGen) return false;
  if (ops.puts) {
    for (const p of ops.puts) {
      if (!p.meta.dirty) localDirtyKeys.delete(p.key);
      localCleanKeys.delete(p.key);
      dirtyMetaKeys.delete(p.key);
    }
  }
  if (ops.deletes) {
    for (const k of ops.deletes) {
      localDirtyKeys.delete(k);
      localCleanKeys.delete(k);
      dirtyMetaKeys.delete(k);
    }
  }
  index.clear();
  for (const [k, m] of mergedEntries) {
    index.set(k, localDirtyKeys.has(k) && !m.dirty ? { ...m, dirty: true } : m);
  }
  knownSyncEpoch = db.sync?.epoch ?? knownSyncEpoch;
  return true;
}

function scheduleIndexFlush(key?: string): void {
  if (key) dirtyMetaKeys.add(key);
  if (!dirtyMetaKeys.size || indexTimer !== undefined || typeof indexedDB === 'undefined') return;
  indexTimer = setTimeout(() => {
    indexTimer = undefined;
    void flushProfileIndex();
  }, INDEX_FLUSH_MS);
}

async function flushProfileIndex(): Promise<void> {
  if (indexTimer !== undefined) {
    clearTimeout(indexTimer);
    indexTimer = undefined;
  }
  if (!dirtyMetaKeys.size || typeof indexedDB === 'undefined') return;
  const gen = cacheGen;
  const keys = [...dirtyMetaKeys];
  const metaOnly = keys
    .map((k) => {
      const m = index.get(k);
      return m ? { key: k, meta: { ...m } } : null;
    })
    .filter((x): x is { key: string; meta: ProfileMeta } => x !== null);
  for (const k of keys) dirtyMetaKeys.delete(k);
  if (!metaOnly.length) return;
  try {
    const ok = await commitIndexTx(gen, { metaOnly });
    if (ok) {
      for (const u of metaOnly) {
        if (!u.meta.dirty) {
          localDirtyKeys.delete(u.key);
          localCleanKeys.delete(u.key);
        }
      }
    }
  } catch (e) {
    for (const k of keys) dirtyMetaKeys.add(k);
    if (isQuotaError(e)) {
      noteQuotaPressure();
      void trimProfiles();
    }
  }
}

/** Hydrate only `#index` from IndexedDB (never `getAll()`). Safe to call repeatedly. */
export function ensureProfileIndex(): Promise<void> {
  wireHooks();
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  if (typeof indexedDB === 'undefined') {
    hydrated = true;
    return Promise.resolve();
  }
  const gen = cacheGen;
  hydratePromise = openAppDb()
    .then(
      (d) =>
        new Promise<ProfileIndexRecord | undefined>((resolve, reject) => {
          const t = d.transaction(PROFILES_STORE, 'readonly');
          const req = t.objectStore(PROFILES_STORE).get(PROFILE_INDEX_KEY);
          t.oncomplete = () => resolve(req.result as ProfileIndexRecord | undefined);
          t.onerror = t.onabort = () => reject(t.error);
        }),
    )
    .then(
      (rec) => {
        if (gen !== cacheGen) return;
        const currentEpoch = db.sync?.epoch;
        const epochChanged = !!(currentEpoch && rec?.syncEpoch && rec.syncEpoch !== currentEpoch);
        if (rec && rec.schema === PROFILE_CACHE_SCHEMA && Array.isArray(rec.entries)) {
          // Adopt latest persisted entries (updating existing keys too after cross-tab puts) while preserving local dirty flags.
          for (const [k, m] of rec.entries) {
            if (typeof k === 'string' && m && typeof m.bytes === 'number') {
              const dirty = epochChanged || localDirtyKeys.has(k) || !!m.dirty;
              index.set(k, dirty ? { ...m, dirty: true } : m);
              if (epochChanged) {
                localDirtyKeys.add(k);
                dirtyMetaKeys.add(k);
              }
            }
          }
          knownSyncEpoch = currentEpoch ?? rec.syncEpoch;
        }
        // Mark hydrated BEFORE replaying buffered invalidations so they apply to `index` instead of re-buffering.
        hydrated = true;
        let flushed = epochChanged;
        const buffered = [...pendingDirty];
        pendingDirty.clear();
        for (const base of buffered) {
          if (markKeyOrVariantsDirty(base)) flushed = true;
        }
        if (flushed) scheduleIndexFlush();
      },
      () => {
        if (gen !== cacheGen) return;
        hydrated = true;
      },
    );
  return hydratePromise;
}

/** Schedule lazy `#index` load strictly after first content paint so boot stays fast. */
export function startProfileCache(): void {
  wireHooks();
  afterContent(() => void ensureProfileIndex());
}

/** Synchronous hit from the hot RAM LRU (0 ms). Does not inflate hit counts on repeated renders. */
export function getProfileSync(key: string): P.ProfileBundle | undefined {
  const hit = ram.get(key);
  if (!hit) return undefined;
  return sanitizeBundle(hit);
}

export function getProfileMeta(key: string): ProfileMeta | undefined {
  return index.get(key);
}

export function profileCacheStats() {
  return index.stats();
}

/** Read a profile bundle from RAM LRU, else point-read from IndexedDB (~2–5 ms). */
export async function getProfileCached(key: string, opts: { promoteRam?: boolean } = {}): Promise<P.ProfileBundle | undefined> {
  const promote = opts.promoteRam !== false;
  const hit = ram.get(key);
  if (hit) {
    const clean = sanitizeBundle(hit);
    if (promote) {
      ram.delete(key);
      ram.set(key, clean);
    }
    if (index.touch(key, Date.now())) scheduleIndexFlush(key);
    return clean;
  }
  const gen = cacheGen;
  await ensureProfileIndex();
  if (gen !== cacheGen || typeof indexedDB === 'undefined') return undefined;
  if (hydrated && !index.has(key)) return undefined;
  try {
    const d = await openAppDb();
    if (gen !== cacheGen) return undefined;
    const rec = await new Promise<ProfileRecord | undefined>((resolve, reject) => {
      const t = d.transaction(PROFILES_STORE, 'readonly');
      const req = t.objectStore(PROFILES_STORE).get(key);
      t.oncomplete = () => resolve(req.result as ProfileRecord | undefined);
      t.onerror = t.onabort = () => reject(t.error);
    });
    if (gen !== cacheGen) return undefined;
    if (!rec) {
      if (index.delete(key)) scheduleIndexFlush();
      return undefined;
    }
    const decoded = await decodeRecord(rec);
    if (gen !== cacheGen) return undefined;
    if (!decoded) {
      void forgetProfile(key);
      return undefined;
    }
    const clean = sanitizeBundle(decoded);
    if (promote) setRam(key, clean);
    if (index.touch(key, Date.now())) scheduleIndexFlush(key);
    return clean;
  } catch {
    return undefined;
  }
}

/** Write a bundle into IndexedDB (and optionally RAM LRU) and enforce the profile byte budget. */
export function putProfileCached(
  bundle: P.ProfileBundle,
  opts: {
    cacheKey?: string;
    pinned?: boolean;
    promoteRam?: boolean;
    now?: number;
    expectedGen?: number;
    expectedDirtyRev?: number;
    preserveDirty?: boolean;
    rejectCoreDowngrade?: boolean;
  } = {},
): Promise<void> {
  const key = opts.cacheKey ?? bundle.key;
  return enqueueKey(key, async () => {
    const gen = opts.expectedGen ?? cacheGen;
    if (gen !== cacheGen) return;
    await ensureProfileIndex();
    if (gen !== cacheGen) return;

    const prev = index.get(key);
    if (opts.rejectCoreDowngrade && bundle.coreOnly && prev && !prev.coreOnly) return;

    const clean = sanitizeBundle(bundle);
    const now = opts.now ?? Date.now();
    const { rec, bytes } = await encodeRecord(key, clean);
    if (gen !== cacheGen) return;

    const dirtiedDuringFlight = opts.expectedDirtyRev !== undefined && getDirtyRev(key) !== opts.expectedDirtyRev;
    const keepDirty = dirtiedDuringFlight || (opts.preserveDirty === true && !!prev?.dirty);
    const meta: ProfileMeta = {
      at: now,
      bytes,
      etag: clean.etag,
      fetchedAt: clean.fetchedAt,
      checkedAt: now,
      ...(clean.syncSeq !== undefined ? { syncSeq: clean.syncSeq } : {}),
      ...(clean.coreOnly ? { coreOnly: true } : {}),
      ...(keepDirty ? { dirty: true } : {}),
      ...(opts.pinned || prev?.pinned ? { pinned: true } : {}),
      hits: (prev?.hits ?? 0) + (opts.promoteRam === false ? 0 : 1),
    };

    if (typeof indexedDB !== 'undefined') {
      const attempt = () => commitIndexTx(gen, { puts: [{ key, rec, meta }] });
      try {
        const committed = await attempt();
        if (!committed) return;
      } catch (e) {
        if (!isQuotaError(e)) return;
        noteQuotaPressure();
        await trimProfiles();
        if (gen !== cacheGen) return;
        try {
          const committed = await attempt();
          if (!committed) return;
        } catch {
          return;
        }
      }
    } else {
      index.set(key, meta);
    }

    if (gen !== cacheGen) return;
    if (opts.promoteRam !== false || ram.has(key)) setRam(key, clean);
    notify(key, clean);
    postChannel({ t: 'put', key });

    const maxBytes = currentPoolBudgets().profilesBytes;
    if (index.bytes > maxBytes) void trimProfiles(maxBytes);
  });
}

/** Mark a cached profile clean after a 304 Not Modified response, guarding against concurrent invalidations. */
export function markProfileClean(key: string, etag?: string, expectedGen?: number, expectedDirtyRev?: number, seq?: number): void {
  if (expectedGen !== undefined && expectedGen !== cacheGen) return;
  if (expectedDirtyRev !== undefined && getDirtyRev(key) !== expectedDirtyRev) return;
  localDirtyKeys.delete(key);
  localCleanKeys.add(key);
  if (index.markClean(key, Date.now(), etag, seq)) scheduleIndexFlush(key);
}

/** Optimistically patch a cached profile (serialized per key; preserves existing dirty state). */
export function patchProfileCached(key: string, fn: (cur: P.ProfileBundle) => P.ProfileBundle | null): Promise<void> {
  return enqueueKey(key, async () => {
    const gen = cacheGen;
    const cur = await getProfileCached(key, { promoteRam: true });
    if (!cur || gen !== cacheGen) return;
    const next = fn(cur);
    if (!next || gen !== cacheGen) return;
    const prev = index.get(key);
    const clean = sanitizeBundle(next);
    const now = Date.now();
    const { rec, bytes } = await encodeRecord(key, clean);
    if (gen !== cacheGen) return;
    const meta: ProfileMeta = {
      at: now,
      bytes,
      etag: clean.etag,
      fetchedAt: clean.fetchedAt,
      checkedAt: prev?.checkedAt ?? now,
      ...(clean.syncSeq !== undefined ? { syncSeq: clean.syncSeq } : {}),
      ...(clean.coreOnly ? { coreOnly: true } : {}),
      ...(prev?.dirty ? { dirty: true } : {}),
      ...(prev?.pinned ? { pinned: true } : {}),
      hits: prev?.hits ?? 1,
    };
    if (typeof indexedDB !== 'undefined') {
      try {
        const committed = await commitIndexTx(gen, { puts: [{ key, rec, meta }] });
        if (!committed) return;
      } catch {
        return;
      }
    } else {
      index.set(key, meta);
    }
    if (gen !== cacheGen) return;
    setRam(key, clean);
    notify(key, clean);
    postChannel({ t: 'put', key });
  });
}

/** Delete a single profile (and any account-scoped variants) from RAM and IndexedDB. */
export function forgetProfile(key: string): Promise<void> {
  return enqueueKey(key, async () => {
    const gen = cacheGen;
    const keys = [key, ...index.keys().filter((k) => k.startsWith(`${key}@`))];
    for (const k of keys) {
      ram.delete(k);
      index.delete(k);
      bumpDirtyRev(k);
    }
    if (typeof indexedDB !== 'undefined') {
      try {
        await commitIndexTx(gen, { deletes: keys });
      } catch {}
    }
    for (const k of keys) postChannel({ t: 'del', key: k });
  });
}

/** Enforce `maxBytes` via tiered eviction (strip heavy tail first, then delete LRU), looping until under cap. */
function trimProfiles(maxBytes = currentPoolBudgets().profilesBytes): Promise<void> {
  if (trimInFlight) return trimInFlight;
  trimInFlight = runTrim(maxBytes).finally(() => {
    trimInFlight = null;
  });
  return trimInFlight;
}

async function runTrim(maxBytes: number): Promise<void> {
  const gen = cacheGen;
  await ensureProfileIndex();
  if (gen !== cacheGen) return;

  for (let pass = 0; pass < 8; pass++) {
    if (gen !== cacheGen || index.bytes <= maxBytes) break;
    const plan = index.planTrim(maxBytes);
    if (!plan.strip.length && !plan.del.length) break;

    const puts: { key: string; rec: ProfileRecord; meta: ProfileMeta }[] = [];
    if (plan.strip.length) {
      for (const k of plan.strip) {
        if (gen !== cacheGen) return;
        const bundle = await getProfileCached(k, { promoteRam: false });
        const prev = index.get(k);
        if (!bundle || !prev || bundle.coreOnly) continue;
        const core = stripProfileBundleToCore(bundle);
        const { rec, bytes } = await encodeRecord(k, core);
        if (gen !== cacheGen) return;
        const nextMeta: ProfileMeta = { ...prev, bytes, coreOnly: true };
        puts.push({ key: k, rec, meta: nextMeta });
        if (ram.has(k)) ram.set(k, core);
      }
    }

    const deletes = [...plan.del];
    for (const k of deletes) ram.delete(k);

    if (typeof indexedDB !== 'undefined') {
      try {
        const committed = await commitIndexTx(gen, { puts, deletes });
        if (!committed) return;
      } catch {
        break;
      }
    } else {
      for (const p of puts) index.set(p.key, p.meta);
      for (const k of deletes) index.delete(k);
    }

    for (const p of puts) postChannel({ t: 'put', key: p.key });
    for (const k of deletes) postChannel({ t: 'del', key: k });

    if (!puts.length && !deletes.length) break;
  }
}

/** Drop every cached profile (used by Settings → Clear cached data). Returns true when IDB clear succeeds. */
export async function clearProfileCache(): Promise<boolean> {
  invalidateInMemory();
  postChannel({ t: 'clear' });
  if (typeof indexedDB === 'undefined') return true;
  try {
    const d = await openAppDb();
    await new Promise<void>((resolve, reject) => {
      const t = d.transaction(PROFILES_STORE, 'readwrite');
      t.objectStore(PROFILES_STORE).clear();
      t.commit?.();
      t.oncomplete = () => resolve();
      t.onerror = t.onabort = () => reject(t.error);
    });
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ passive invalidation from live/sync events

function markKeyOrVariantsDirty(baseKey: string, aboutAt?: number): boolean {
  if (!hydrated) {
    bumpDirtyRev(baseKey);
    pendingDirty.add(baseKey);
    return false;
  }
  let moved = false;
  const mark = (key: string) => {
    // The default profile and each Seen as profile age independently.
    if (aboutAt !== undefined) {
      const b = ram.get(key);
      if (b?.kind === 'place' && b.about && b.about.fetchedAt >= aboutAt) return;
    }
    bumpDirtyRev(key);
    if (!index.has(key)) return;
    localDirtyKeys.add(key);
    localCleanKeys.delete(key);
    dirtyMetaKeys.add(key);
    if (index.markDirty(key)) moved = true;
  };
  mark(baseKey);
  const prefix = `${baseKey}@`;
  for (const k of index.keys()) if (k.startsWith(prefix)) mark(k);
  return moved;
}

function markIdentityAndPersonDirty(identityId: string): void {
  let moved = markKeyOrVariantsDirty(`i:${identityId}`);
  const personId = db.identities.get(identityId)?.personId;
  if (personId && markKeyOrVariantsDirty(`p:${personId}`)) moved = true;
  if (moved) scheduleIndexFlush();
}

function wireHooks(): void {
  if (hooked) return;
  hooked = true;
  ensureChannel();
  logoutHooks.add(() => invalidateInMemory());
  budgetHooks.add((b) => void trimProfiles(b.profilesBytes));
  eventHooks.add((ev) => {
    switch (ev.t) {
      case 'about':
        if (ev.targetKind === 'identity') {
          const id = ev.targetId;
          const pid = db.identities.get(id)?.personId;
          const hasFresh = (k: string) => {
            const b = ram.get(k);
            return b?.kind === 'person' && b.profile.abouts.some((a) => a.identityId === id && a.fetchedAt >= ev.at);
          };
          let moved = false;
          if (!hasFresh(`i:${id}`) && markKeyOrVariantsDirty(`i:${id}`)) moved = true;
          if (pid && !hasFresh(`p:${pid}`) && markKeyOrVariantsDirty(`p:${pid}`)) moved = true;
          if (moved) scheduleIndexFlush();
        } else if (ev.targetKind === 'conversation' || ev.targetKind === 'space') {
          const base = `${ev.targetKind === 'space' ? 's' : 'c'}:${ev.targetId}`;
          if (markKeyOrVariantsDirty(base, ev.at)) scheduleIndexFlush();
        }
        break;
      case 'person':
        if (markKeyOrVariantsDirty(`p:${ev.person.id}`)) scheduleIndexFlush();
        break;
      case 'identity':
        markIdentityAndPersonDirty(ev.identity.id);
        break;
      case 'message':
      case 'message.deleted': {
        if (ev.t === 'message' && ev.message.authorId) markIdentityAndPersonDirty(ev.message.authorId);
        const id = ev.t === 'message' ? ev.message.id : ev.id;
        // Hot entries can be reopened before this frame commits its journal
        // position. Cold entries are checked against that position on read.
        for (const [key, b] of ram) {
          if (b.kind === 'place' && b.about?.pinned?.messages.some(m => m.id === id) && markKeyOrVariantsDirty(key)) scheduleIndexFlush();
        }
        break;
      }
      case 'conversation':
        if (markKeyOrVariantsDirty(`c:${ev.conversation.id}`)) scheduleIndexFlush();
        break;
      case 'space':
        if (markKeyOrVariantsDirty(`s:${ev.space.id}`)) scheduleIndexFlush();
        break;
      case 'retention':
      case 'matches':
        if (ev.t === 'retention') {
          for (const [k, b] of [...ram.entries()]) {
            const cleaned = sanitizeBundle(b);
            if (cleaned !== b) {
              ram.set(k, cleaned);
              notify(k, cleaned);
            }
          }
        }
        localCleanKeys.clear();
        for (const k of index.keys()) {
          bumpDirtyRev(k);
          localDirtyKeys.add(k);
          dirtyMetaKeys.add(k);
        }
        index.markAllDirty();
        scheduleIndexFlush();
        break;
      case 'resync':
        // Retention erasure (Forget) and world resets emit `resync`: wipe cached profiles immediately so erased data cannot reappear.
        void clearProfileCache();
        break;
      case 'person.removed':
        void forgetProfile(`p:${ev.id}`);
        break;
      case 'conversation.removed':
        void forgetProfile(`c:${ev.id}`);
        break;
      case 'space.removed':
        void forgetProfile(`s:${ev.id}`);
        break;
    }
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void flushProfileIndex());
    addEventListener('pagehide', () => void flushProfileIndex());
  }
}

// Register invalidation and logout hooks immediately on module load so early sync events are never missed.
wireHooks();
