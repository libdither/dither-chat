// Offline shell, updates and push. On install, the critical app shell is precached atomically into this build's shell
// cache so starting the app and reading/replying/sending photos in chats never waits on the network; after activate,
// remaining lazy chunks fill into a per-build runtime asset cache in the background without blocking startup or updates.
// Live data is the page's business (its snapshot, then the hub). Each build gets its own caches, and a new build reaches
// the page through the update flow in pwa.ts. The build fills in the three placeholders (vite.config.ts).
import { buildPath, http, type AttnAnswer } from '@dither-chat/protocol';
import type { NotificationEventKind, NotificationSeen, PushArrived } from '@dither-chat/protocol';
import type { ArrivedRecord, FromWorker, LazyStatus, NotificationPayload, ToWorker } from './messages.ts';

declare const BUILD: string, PRECACHE: string, LAZY: string;
declare const self: ServiceWorkerGlobalScope & { Notification?: { maxActions?: number } };

// Optional Chromium extensions beyond the standard WebWorker declarations.
declare global {
  interface ExtendableEvent {
    addRoutes?(routes: { condition: { urlPattern: string }; source: 'network' }[]): Promise<void>;
  }
  interface NotificationOptions {
    renotify?: boolean;
    actions?: { action: string; title: string; type?: string; placeholder?: string }[];
  }
  interface NotificationEvent {
    reply?: string | null;
  }
}

interface Push extends NotificationPayload {
  revision?: number;
  soundRevision?: number;
  soundUntil?: number;
  level?: string;
  tier?: 'push' | 'quiet' | 'digest';
  lines?: { body: string; author: string; ts?: number }[];
  count?: number;
  test?: boolean;
  device?: string;
  messageId?: string;
  seenMessageId?: string;
  mailThreadId?: string;
  requestId?: string;
  canReply?: boolean;
  replyTo?: string;
  clear?: string;
  upTo?: number;
  more?: { clear: string; upTo?: number; revision?: number }[];
  arrived?: PushArrived;
}

type Badge = { color: string; glyph: string };
type Mark = { title: string; said: string } & ({ answer: AttnAnswer } | { body: { alert?: boolean; less?: boolean } });
type MediaIndex = Map<string, number>;

const CACHE = `dither-shell-${BUILD}`;
const ASSETS = `dither-assets-${BUILD}`;
const SHELL_URLS: string[] = PRECACHE.startsWith('[') ? [...new Set(['/index.html', '/manifest.webmanifest', ...JSON.parse(PRECACHE)])] : ['/index.html', '/manifest.webmanifest'];
const SHELL_SET = new Set(SHELL_URLS);
const LAZY_URLS: string[] = LAZY.startsWith('[') ? JSON.parse(LAZY) : [];
const LAZY_SET = new Set(LAZY_URLS);
/** Bounded concurrency for best-effort background fill of __LAZY__ after activate. */
const LAZY_CONCURRENCY = 2;

// Pictures the hub serves (/media/, /emoji/), kept across builds in a cache of their own and served from it first. A
// signed media path stands for one stored URL for good, and the hub keeps that URL's bytes (server.ts mediaSigner,
// fetchMedia), so a kept copy is never stale. Only whole images up to MEDIA_ITEM bytes; past MEDIA_COUNT entries or
// MEDIA_BYTES the least-recently-used go, tracked in a compact index (MEDIA_META) so trims are O(excess). A WebView's
// own HTTP cache is small and shared with everything else (docs/android.md).
const MEDIA = 'dither-media-v1';
const MEDIA_META = 'dither-media-meta-v1';
const MEDIA_INDEX_PATH = '/__media_index__';
const MEDIA_ITEM = 512 * 1024;
const MEDIA_BYTES = 64 * 1024 * 1024;
const MEDIA_COUNT = 4000;
/** Debounce delay before persisting order-only read-hit LRU updates (avoids rewriting the index while scrolling). */
const MEDIA_FLUSH_MS = 10_000;
/** Bounded batch size for one-time index rebuild or cold-start reconciliation. */
const REBUILD_BATCH = 64;

self.addEventListener('install', (e) => {
  const tasks = [fillShell(SHELL_URLS), carryLazy()];
  // Static Routing API (Chromium 123+): send hub-owned API/control paths directly to the network without waking the
  // worker. Besides skipping SW startup latency on API calls, this prevents background /api/sync or /api/usage
  // requests from waking a stopping active worker during skipWaiting() activation.
  if (typeof e.addRoutes === 'function') {
    tasks.push(
      Promise.resolve(
        e.addRoutes([
          { condition: { urlPattern: '/api/*' }, source: 'network' },
          { condition: { urlPattern: '/voice/*' }, source: 'network' },
          { condition: { urlPattern: '/demo/*' }, source: 'network' },
          { condition: { urlPattern: '/calendar/*' }, source: 'network' },
          { condition: { urlPattern: '/__device/*' }, source: 'network' },
          { condition: { urlPattern: '/sw.js' }, source: 'network' },
          { condition: { urlPattern: '/ca.crt' }, source: 'network' },
        ]),
      ).catch(() => {}),
    );
  }
  e.waitUntil(Promise.all(tasks));
  // No skipWaiting: the page asks for it (pwa.ts), since old pages may still load old chunks.
});
// Only once this build's shell cache is whole (an install that could not fill it fails, and the build in use stays) do
// the older builds' shell and runtime asset caches go. Run a final local carryLazy pass first so any lazy chunk fetched
// by an old tab while this worker was waiting is preserved, then kick off a non-blocking background fill of __LAZY__.
self.addEventListener('activate', (e) => {
  const old = (k: string) =>
    (k.startsWith('dither-shell-') && k !== CACHE) ||
    (k.startsWith('dither-assets-') && k !== ASSETS) ||
    (k.startsWith('dither-media-') && k !== MEDIA && k !== MEDIA_META);
  e.waitUntil(
    carryLazy()
      .then(() => caches.keys())
      .then((ks) => Promise.all(ks.filter(old).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => {
        // Do not return warmLazy() to waitUntil: background lazy fill must never stall activate or startup.
        void warmLazy();
      }),
  );
});

/**
 * Every critical shell file of this build into its cache (vite.config.ts lists them). A hashed file (/assets/) never
 * changes under its name, so one an older build's shell or runtime asset cache holds is copied from there, and a deploy
 * downloads only what changed; one it lacks may come from the HTTP cache. The rest (index.html, the manifest, the
 * icons) are fetched fresh: an HTTP-cached index.html could name the previous build's files. Any shell file it cannot
 * have fails the install, once the others are in (the browser tries the install again later, and then needs only what
 * is missing).
 */
async function fillShell(urls: string[]) {
  const c = await caches.open(CACHE);
  const older = await Promise.all(
    (await caches.keys())
      .filter((k) => (k.startsWith('dither-shell-') && k !== CACHE) || (k.startsWith('dither-assets-') && k !== ASSETS))
      .map((k) => caches.open(k)),
  );
  // Bounded concurrency (4) so SW install does not flood slow links with 20+ simultaneous requests.
  let idx = 0;
  let firstError: unknown = null;
  const worker = async () => {
    while (idx < urls.length) {
      const u = urls[idx++];
      try {
        const hashed = u.startsWith('/assets/');
        if (hashed) {
          // An install tried before and stopped may have this one already.
          if (await c.match(u)) continue;
          let carried = false;
          for (const o of older) {
            const kept = await o.match(u);
            if (kept) {
              await c.put(u, kept);
              carried = true;
              break;
            }
          }
          if (carried) continue;
        }
        const res = await fetch(new Request(u, { cache: hashed ? 'default' : 'reload', priority: 'low' }));
        if (!res.ok) throw new Error(`${u}: ${res.status}`);
        await c.put(u, res);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker));
  if (firstError) throw firstError;
}

/**
 * Copies already-cached unchanged lazy hashed assets from older builds' runtime and shell caches into this build's
 * ASSETS cache, strictly locally (never hitting the network and never failing install or activate). Obsolete lazy chunks
 * from older builds are omitted and dropped when activate deletes the older caches.
 */
async function carryLazy() {
  if (!LAZY_SET.size) return;
  try {
    const olderKeys = (await caches.keys()).filter(
      (k) => (k.startsWith('dither-assets-') && k !== ASSETS) || (k.startsWith('dither-shell-') && k !== CACHE),
    );
    if (!olderKeys.length) return;
    let dst = null;
    const copied = new Set();
    for (const k of olderKeys) {
      const o = await caches.open(k);
      if (typeof o.keys !== 'function') continue;
      for (const req of await o.keys()) {
        const p = req.url.startsWith('http') ? new URL(req.url).pathname : req.url;
        if (!LAZY_SET.has(p) || copied.has(p)) continue;
        dst ??= await caches.open(ASSETS);
        if (await dst.match(p)) {
          copied.add(p);
          continue;
        }
        const hit = await o.match(req);
        if (!hit) continue;
        await dst.put(p, hit);
        copied.add(p);
      }
    }
  } catch {}
}

let lazyFill: Promise<LazyStatus> | null = null;
let lazyDone = false;

/**
 * Best-effort background fill of missing `__LAZY__` entries into `ASSETS` in bounded batches. Never blocks `install` or
 * `activate`, skips anything already cached (or carried from an older build), and silently ignores offline/network
 * failures so a later trigger or on-demand fetch can fill what was missed.
 */
function warmLazy() {
  if (lazyDone || !LAZY_URLS.length) {
    lazyDone = true;
    return Promise.resolve({ ok: true, cached: LAZY_URLS.length, total: LAZY_URLS.length, failed: 0 });
  }
  if (lazyFill) return lazyFill;
  lazyFill = (async () => {
    let cached = 0;
    let failed = 0;
    try {
      const c = await caches.open(ASSETS);
      let idx = 0;
      const worker = async () => {
        while (idx < LAZY_URLS.length) {
          const u = LAZY_URLS[idx++];
          try {
            if (await c.match(u)) {
              cached++;
              continue;
            }
            const res = await fetch(new Request(u, { cache: 'default', priority: 'low' }));
            if (res.ok && res.status === 200) {
              await c.put(u, res);
              cached++;
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(LAZY_CONCURRENCY, LAZY_URLS.length) }, worker));
      if (failed === 0) lazyDone = true;
    } catch {
      failed = LAZY_URLS.length - cached;
    } finally {
      lazyFill = null;
    }
    return { ok: failed === 0, cached, total: LAZY_URLS.length, failed };
  })();
  return lazyFill;
}
// Typing into a notification is a Chromium extension, not in the Notifications standard. Elsewhere there is no way to
// read what was typed, so it is not offered there at all and the notification opens the conversation as usual.
const CAN_REPLY = typeof NotificationEvent !== 'undefined' && 'reply' in NotificationEvent.prototype;

self.addEventListener('message', (e) => {
  const data: ToWorker = e.data;
  // Do not pass skipWaiting()'s promise to e.waitUntil(): skipWaiting() resolves only after activation, while
  // Chromium can defer activation while the waiting worker still has an in-flight extendable message event.
  if (data === 'skipWaiting') void self.skipWaiting();
  if (data === 'canReply') e.source?.postMessage({ t: 'canReply', value: CAN_REPLY } satisfies FromWorker);
  if (!data || typeof data !== 'object') return;
  // From a page out of sight (pwa.ts): only while no window of the app is in sight, so none is left on the old build.
  if (data.t === 'skipWaiting' && data.unlessSeen)
    e.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
        if (!cs.some((c) => c.visibilityState === 'visible')) void self.skipWaiting();
      }),
    );
  // An open page without push hands its notifications here, so they look the same as pushed ones.
  if (data.t === 'notify' && data.d) e.waitUntil(show(data.d));
  // The hub's accounts, after each catch-up (pwa.ts): pictures fetched through one that left go from this device too.
  // If background lazy fill previously missed entries while offline, resume it non-blockingly once online again.
  if (data.t === 'keepAccounts' && Array.isArray(data.ids)) {
    e.waitUntil(keepAccounts(data.ids));
    if (!lazyDone && LAZY_URLS.length) void warmLazy();
  }
  // Sign-out / 401 (login.ts): drop the in-memory media LRU index and cancel any pending flush so stale URLs cannot be written back.
  if (data.t === 'mediaCleared') {
    mediaEpoch++;
    cancelMediaFlush();
    e.waitUntil(Promise.all([withMediaLock(() => resetMediaState()), postInOrder(async () => {
      sounds = heard = undefined;
      clearedUpTo.clear();
      clearedGen.clear();
      await caches.delete('dither-sounds').catch(() => {});
    })]));
  }
  // Per-device cache budget (storage.ts): adjust the media byte ceiling, persist independently, and trim immediately if over.
  if (data.t === 'setMediaBudget' && typeof data.bytes === 'number' && Number.isFinite(data.bytes) && data.bytes > 0) {
    const next = Math.max(4 * 1024 * 1024, Math.floor(data.bytes));
    e.waitUntil(
      withMediaLock(async () => {
        mediaBudgetExplicit = true;
        mediaBudgetLoaded = true;
        mediaBudgetBytes = next;
        await saveMediaBudget(next);
        const hasMedia = typeof caches.has === 'function' ? await caches.has(MEDIA) : true;
        if (!hasMedia) return;
        const c = await caches.open(MEDIA);
        const idx = await ensureMediaIndex(c);
        await trimMedia(c, idx, true);
      }),
    );
  }
  // Storage breakdown for Settings (storage.ts).
  if (data.t === 'mediaStats') {
    const port = e.ports?.[0] ?? e.source;
    e.waitUntil(
      withMediaLock(async () => {
        await loadMediaBudget();
        const hasMedia = typeof caches.has === 'function' ? await caches.has(MEDIA) : true;
        if (!hasMedia) {
          port?.postMessage({ t: 'mediaStats', bytes: 0, count: 0, budget: mediaBudgetBytes } satisfies FromWorker);
          return;
        }
        const c = await caches.open(MEDIA);
        const idx = await ensureMediaIndex(c);
        port?.postMessage({ t: 'mediaStats', bytes: mediaBytes, count: idx.size, budget: mediaBudgetBytes } satisfies FromWorker);
      }),
    );
  }
  // Settings → Clear cached data: drop cached pictures while keeping the current session and explicit budget.
  if (data.t === 'clearMedia') {
    const port = e.ports?.[0] ?? e.source;
    mediaEpoch++;
    cancelMediaFlush();
    e.waitUntil(
      withMediaLock(async () => {
        let ok = true;
        try {
          resetMediaState();
          await caches.delete(MEDIA);
          await caches.delete(MEDIA_META);
          if (mediaBudgetExplicit) await saveMediaBudget(mediaBudgetBytes);
        } catch {
          ok = false;
        }
        port?.postMessage({ t: 'clearMedia', ok } satisfies FromWorker);
      }),
    );
  }
  // Wait for or trigger background fill of __LAZY__ (e.g. from tests); `waitOnly: true` joins an active fill without starting one.
  if (data.t === 'warmLazy') {
    const port = e.ports?.[0] ?? e.source;
    const done = data.waitOnly
      ? (lazyFill ?? Promise.resolve({ ok: lazyDone || !LAZY_URLS.length, cached: lazyDone ? LAZY_URLS.length : 0, total: LAZY_URLS.length, failed: 0 }))
      : warmLazy();
    e.waitUntil(done.then((status) => port?.postMessage({ t: 'warmLazyDone', ...status } satisfies FromWorker)));
  }
});

// /calendar/ is dither-calendar through the hub (docs/calendar.md): its pages and files are never this app's.
// /__device/ is the Android app's own (the phone's photos and files for the panel): it answers before the network.
const isHubOwn = (p: string) =>
  p.startsWith('/api/') || p.startsWith('/media/') || p.startsWith('/emoji/') || p.startsWith('/voice/') || p.startsWith('/demo/') || p === '/sw.js' || p === '/ca.crt' || p === '/calendar' || p.startsWith('/calendar/') || p.startsWith('/__device/');

/** Whether a window client is running this web app (not /calendar/ or another hub-owned path). */
function isAppWindow(c: WindowClient) {
  if (!c?.url) return true;
  try {
    return !isHubOwn(new URL(c.url, self.location?.origin || 'http://localhost').pathname);
  } catch {
    return true;
  }
}

/** Prefer an already focused or visible app window over hidden tabs, ignoring non-app same-origin windows. */
function pickAppWindow(cs: readonly WindowClient[]) {
  let best = null;
  let bestRank = -1;
  for (const c of cs) {
    if (!isAppWindow(c)) continue;
    const rank = c.focused ? 2 : c.visibilityState === 'visible' ? 1 : 0;
    if (rank > bestRank) {
      best = c;
      bestRank = rank;
    }
  }
  return best;
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  const p = url.pathname;
  // Never kept here: the hub's answers are behind its login (docs/login.md), and a kept copy would outlive it. Only
  // pictures are kept (below), and signing out deletes them (login.ts).
  const hubOwn = isHubOwn(p);
  if (e.request.mode === 'navigate') {
    if (hubOwn) return;
    // Every other path is the app (routes live in the hash). Cache first: the cached index.html names exactly the
    // files this build precached. Network only when the cache lost it.
    e.respondWith(
      caches.open(CACHE).then(async (c) => (await c.match('/index.html')) ?? fetch(e.request)),
    );
    return;
  }
  // A picture (<img>, or the page's own fetch ahead of one). A video or a download goes past: it asks for ranges, or
  // is not something an <img> shows.
  const dest = e.request.destination;
  if ((p.startsWith('/media/') || p.startsWith('/emoji/')) && (dest === 'image' || dest === '') && !e.request.headers.has('range')) {
    e.respondWith(media(e));
    return;
  }
  if (hubOwn) return;
  // Hashed assets and precached static shell entries (manifest, icons) belong to this build's immutable snapshot, so
  // serve them cache-first (install refreshes unhashed shell entries with cache: 'reload'). /build.json and anything
  // else stay network-first so version checks always see deploys.
  if (p.startsWith('/assets/') || (SHELL_SET.has(p) && p !== '/build.json')) {
    const bucket = p.startsWith('/assets/') && !SHELL_SET.has(p) ? ASSETS : CACHE;
    e.respondWith(
      caches.open(bucket).then(async (c) => {
        const hit = await c.match(e.request);
        if (hit) return hit;
        const res = await fetch(e.request);
        if (res.ok && res.status === 200) {
          const put = c.put(e.request, res.clone()).catch(() => {});
          if (typeof e.waitUntil === 'function') e.waitUntil(put);
        }
        return res;
      }),
    );
    return;
  }
  e.respondWith(
    caches.open(CACHE).then((c) =>
      fetch(e.request)
        .then((res) => {
          if (res.ok) c.put(e.request, res.clone());
          return res;
        })
        .catch(() => c.match(e.request).then((hit) => hit ?? Response.error())),
    ),
  );
});

// ------------------------------------------------------------------ pictures

/** A whole image from this origin (a 'basic' response, not an opaque one), small enough to keep. */
function keepable(res: Response) {
  const size = Number(res.headers.get('content-length') ?? NaN);
  return res.status === 200 && res.type === 'basic' && /^image\//i.test(res.headers.get('content-type') ?? '') && size >= 0 && size <= MEDIA_ITEM;
}

// Lightweight LRU index (Map<url, bytes> in oldest-first order), persisted as compact JSON in MEDIA_META so hits and
// trims stay O(1) / O(excess) instead of matching thousands of entries on every trim. All mutations run single-flight.
let mediaIndex: MediaIndex | null = null;
let mediaBytes = 0;
let mediaBudgetBytes = MEDIA_BYTES;
let mediaBudgetExplicit = false;
let mediaBudgetLoaded = false;
let mediaPersisted = false;
let mediaNeedsSave = false;
let mediaEpoch = 0;
let mediaFlushTimer: number | null = null;
let mediaLock = Promise.resolve();
let kept = '';

function cancelMediaFlush() {
  if (mediaFlushTimer !== null) {
    clearTimeout(mediaFlushTimer);
    mediaFlushTimer = null;
  }
}

function resetMediaState() {
  cancelMediaFlush();
  mediaIndex = null;
  mediaBytes = 0;
  mediaPersisted = false;
  mediaNeedsSave = false;
  kept = '';
}

function withMediaLock(fn: () => void | Promise<void>) {
  const run = mediaLock.then(fn, fn);
  mediaLock = run.catch(() => {});
  return run;
}

function mediaMetaRequest() {
  return new Request(new URL(MEDIA_INDEX_PATH, location.origin).href);
}

function mediaBudgetRequest() {
  return new Request(new URL('/__media-budget.json', location.origin).href);
}

async function saveMediaBudget(bytes: number) {
  try {
    const meta = await caches.open(MEDIA_META);
    await meta.put(
      mediaBudgetRequest(),
      new Response(JSON.stringify({ v: 1, budget: bytes }), { headers: { 'content-type': 'application/json' } }),
    );
  } catch {}
}

async function loadMediaBudget() {
  if (mediaBudgetExplicit || mediaBudgetLoaded) return;
  mediaBudgetLoaded = true;
  try {
    const hasMeta = typeof caches.has === 'function' ? await caches.has(MEDIA_META) : true;
    if (!hasMeta) return;
    const meta = await caches.open(MEDIA_META);
    const stored = await meta.match(mediaBudgetRequest());
    if (!stored) return;
    const data = await stored.clone().json();
    if (!mediaBudgetExplicit && data && typeof data.budget === 'number' && Number.isFinite(data.budget) && data.budget >= 4 * 1024 * 1024) {
      mediaBudgetBytes = Math.floor(data.budget);
    }
  } catch {}
}

/** Reads sizes for `urls` in bounded batches, used only on one-time rebuild or cold-start delta reconciliation. */
async function matchMediaSizes(c: Cache, urls: string[]) {
  const out = [];
  for (let i = 0; i < urls.length; i += REBUILD_BATCH) {
    const slice = urls.slice(i, i + REBUILD_BATCH);
    const batch = await Promise.all(
      slice.map((u) =>
        c.match(u).then(
          (r) => [u, Number(r?.headers.get('content-length') ?? 0) || 0] as const,
          () => [u, 0] as const,
        ),
      ),
    );
    for (const pair of batch) out.push(pair);
  }
  return out;
}

/**
 * Persists `idx` to MEDIA_META. Verifies MEDIA (and MEDIA_META, if previously persisted) still exist before writing
 * so a sign-out or Clear-Site-Data deletion can never have stale previous-session URLs written back from memory.
 */
async function saveMediaIndex(idx: MediaIndex) {
  cancelMediaFlush();
  try {
    if (typeof caches.has === 'function') {
      if (!(await caches.has(MEDIA))) {
        resetMediaState();
        return;
      }
      if (mediaPersisted && !(await caches.has(MEDIA_META))) {
        resetMediaState();
        return;
      }
    }
    const meta = await caches.open(MEDIA_META);
    await meta.put(
      mediaMetaRequest(),
      new Response(JSON.stringify({ v: 1, budget: mediaBudgetBytes, entries: [...idx.entries()] }), { headers: { 'content-type': 'application/json' } }),
    );
    mediaPersisted = true;
    mediaNeedsSave = false;
  } catch {}
}

/** Debounces order-only LRU updates from read hits so scrolling cached images does not rewrite MEDIA_META repeatedly. */
function scheduleMediaFlush(epoch: number) {
  cancelMediaFlush();
  mediaFlushTimer = setTimeout(() => {
    mediaFlushTimer = null;
    void withMediaLock(async () => {
      if (epoch !== mediaEpoch || !mediaIndex) return;
      await saveMediaIndex(mediaIndex);
    });
  }, MEDIA_FLUSH_MS);
}

/**
 * Loads the persisted LRU index once per worker lifetime and lazily reconciles any drift against `c.keys()` (e.g., an
 * abrupt kill before the last batch flushed, browser eviction, or a first upgrade from an unindexed media cache).
 * Verifies the backing caches still exist before trusting an in-memory index across sign-out / external clears.
 * `skipUrl` avoids redundantly matching an entry whose size the caller is about to record.
 */
async function ensureMediaIndex(c: Cache, skipUrl?: string) {
  if (mediaIndex) {
    if (typeof caches.has === 'function') {
      const hasMedia = await caches.has(MEDIA);
      const hasMeta = mediaPersisted ? await caches.has(MEDIA_META) : true;
      if (!hasMedia || !hasMeta) resetMediaState();
      else return mediaIndex;
    } else {
      return mediaIndex;
    }
  }
  const idx: MediaIndex = new Map();
  let total = 0;
  let parsed = null;
  await loadMediaBudget();
  try {
    const hasMeta = typeof caches.has === 'function' ? await caches.has(MEDIA_META) : true;
    if (hasMeta) {
      const meta = await caches.open(MEDIA_META);
      const stored = await meta.match(mediaMetaRequest());
      if (stored) {
        const data = await stored.clone().json();
        if (data && data.v === 1 && Array.isArray(data.entries)) {
          parsed = data.entries;
          if (!mediaBudgetExplicit && typeof data.budget === 'number' && Number.isFinite(data.budget) && data.budget >= 4 * 1024 * 1024) {
            mediaBudgetBytes = Math.floor(data.budget);
          }
          mediaPersisted = true;
        }
      }
    }
  } catch {}

  const keys = await c.keys();
  if (parsed) {
    const live = new Set(keys.map((k) => k.url));
    let drifted = false;
    for (const item of parsed) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[1] !== 'number' || !Number.isFinite(item[1]) || item[1] < 0) {
        drifted = true;
        continue;
      }
      const [u, sz] = item;
      if (!live.has(u)) {
        drifted = true;
        continue;
      }
      if (idx.has(u)) total -= idx.get(u)!;
      idx.delete(u);
      idx.set(u, sz);
      total += sz;
    }
    const missing = [];
    for (const k of keys) if (!idx.has(k.url) && k.url !== skipUrl) missing.push(k.url);
    if (missing.length) {
      drifted = true;
      for (const [u, sz] of await matchMediaSizes(c, missing)) {
        idx.set(u, sz);
        total += sz;
      }
    }
    if (drifted) mediaNeedsSave = true;
  } else {
    const toScan = [];
    for (const k of keys) if (k.url !== skipUrl) toScan.push(k.url);
    for (const [u, sz] of await matchMediaSizes(c, toScan)) {
      idx.set(u, sz);
      total += sz;
    }
    if (keys.length) mediaNeedsSave = true;
  }

  mediaIndex = idx;
  mediaBytes = total;
  return idx;
}

/** Evicts least-recently-used entries until within both MEDIA_COUNT and mediaBudgetBytes: O(excess), zero cache.match(). */
async function trimMedia(c: Cache, idx: MediaIndex, forceSave = false) {
  let evicted = false;
  while (idx.size > MEDIA_COUNT || mediaBytes > mediaBudgetBytes) {
    const oldest = idx.keys().next().value;
    if (oldest === undefined) break;
    const sz = idx.get(oldest) ?? 0;
    idx.delete(oldest);
    mediaBytes = Math.max(0, mediaBytes - sz);
    evicted = true;
    await c.delete(oldest).catch(() => {});
  }
  if (forceSave || evicted || mediaNeedsSave) {
    await saveMediaIndex(idx);
  }
}

async function recordMedia(url: string, size: number, epoch: number) {
  return withMediaLock(async () => {
    if (epoch !== mediaEpoch) return;
    if (typeof caches.has === 'function' && !(await caches.has(MEDIA))) {
      resetMediaState();
      return;
    }
    const c = await caches.open(MEDIA);
    const idx = await ensureMediaIndex(c, url);
    if (epoch !== mediaEpoch) return;
    if (idx.has(url)) {
      mediaBytes = Math.max(0, mediaBytes - idx.get(url)!);
      idx.delete(url);
    }
    idx.set(url, size);
    mediaBytes += size;
    await trimMedia(c, idx, true);
  });
}

async function touchMedia(url: string, res: Response, epoch: number) {
  const fallbackSize = Number(res?.headers.get('content-length') ?? 0) || 0;
  return withMediaLock(async () => {
    if (epoch !== mediaEpoch) return;
    if (typeof caches.has === 'function' && !(await caches.has(MEDIA))) {
      resetMediaState();
      return;
    }
    const c = await caches.open(MEDIA);
    const idx = await ensureMediaIndex(c);
    if (epoch !== mediaEpoch) return;
    const existed = idx.has(url);
    const sz = existed ? idx.get(url)! : fallbackSize;
    if (existed) idx.delete(url);
    else mediaBytes += sz;
    idx.set(url, sz);
    // If an unindexed entry was discovered (or cold-start reconciliation repaired drift), trim if over limit and save.
    if (!existed || mediaNeedsSave) {
      if (idx.size > MEDIA_COUNT || mediaBytes > mediaBudgetBytes) await trimMedia(c, idx, true);
      else await saveMediaIndex(idx);
      return;
    }
    // Order-only read hit: debounce persistence instead of rewriting the full JSON index every N reads.
    scheduleMediaFlush(epoch);
  });
}

async function media(e: FetchEvent) {
  const epoch = mediaEpoch;
  const hasMedia = typeof caches.has === 'function' ? await caches.has(MEDIA) : true;
  let c: Cache | null = null;
  if (hasMedia) {
    c = await caches.open(MEDIA);
    const hit = await c.match(e.request);
    if (hit) {
      const touch = touchMedia(e.request.url, hit, epoch).catch(() => {});
      if (typeof e.waitUntil === 'function') e.waitUntil(touch);
      return hit;
    }
  } else if (mediaIndex) {
    void withMediaLock(() => {
      if (epoch === mediaEpoch) resetMediaState();
    });
  }
  const res = await fetch(e.request);
  if (keepable(res) && epoch === mediaEpoch) {
    const size = Number(res.headers.get('content-length') ?? 0) || 0;
    const keep = (async () => {
      if (epoch !== mediaEpoch) return;
      const dst = c ?? (await caches.open(MEDIA));
      if (epoch !== mediaEpoch) return;
      await dst.put(e.request, res.clone());
      await recordMedia(e.request.url, size, epoch);
    })().catch(() => {});
    if (typeof e.waitUntil === 'function') e.waitUntil(keep);
  }
  return res;
}

/** Drops every kept picture fetched through an account (the signed path's `?a=`) that is not one of `ids`. */
async function keepAccounts(ids: string[]) {
  const key = [...ids].sort().join(',');
  if (key === kept) return;
  const live = new Set(ids);
  await withMediaLock(async () => {
    if (typeof caches.has === 'function' && !(await caches.has(MEDIA))) {
      resetMediaState();
      kept = key;
      return;
    }
    const c = await caches.open(MEDIA);
    const idx = await ensureMediaIndex(c).catch(() => null);
    let removed = 0;
    for (const k of await c.keys()) {
      const a = new URL(k.url).searchParams.get('a');
      if (a !== null && !live.has(a)) {
        await c.delete(k).catch(() => {});
        if (idx?.has(k.url)) {
          mediaBytes = Math.max(0, mediaBytes - idx.get(k.url)!);
          idx.delete(k.url);
          removed++;
        }
      }
    }
    if ((removed || mediaNeedsSave) && idx) {
      await saveMediaIndex(idx);
    }
    kept = key;
  });
}

/**
 * What became of a notification, for the activity log (docs/activity.md). Only pushes that carry an id (`nid`) are
 * reported, and only with the id of this push registration (`device`), never anything about their content.
 */
function outcome(data: { nid?: string; device?: string }, event: NotificationEventKind, seen?: NotificationSeen) {
  if (!data?.nid) return Promise.resolve();
  const body = JSON.stringify({ events: [{ id: data.nid, device: data.device, event, at: Date.now(), ...(seen ? { seen } : {}) }] });
  // A hub that takes the request and never answers (a phone off its network) must not hold the push's work open.
  const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined;
  return fetch('/api/activity/notifications', { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal }).catch(() => {});
}

/**
 * Where this browser showed a notification, for the Notification calibration page (docs/notifications.md, "Where you
 * saw it"): a browser notification, with sound or not as the hub asked (a browser cannot say what the system did with
 * it), and whether a page of the app was open behind. Codes only. Not what else was showing: getNotifications() while
 * another push's notification is written but not yet on screen drops that one from Chromium's list for good, and with
 * it from close-on-read (scripts/verify-clear.ts), so the hub works that out from what it sent (active_notification).
 */
function seenHere(alert: boolean, clients: WindowClient[]): NotificationSeen {
  return { surface: 'browser', sound: alert ? 'sound' : 'silent', pageOpen: clients.length > 0 };
}

// ------------------------------------------------------------------ how a notification looks

// Network colours (protocol NETWORK_META) and glyphs (web/src/brand.ts, Simple Icons, CC0); test/sw.test.ts keeps them equal.
const NETWORKS: Record<string, Badge> = {
  discord: { color: '#5865F2', glyph: 'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z' },
  signal: { color: '#3A91F5', glyph: 'M12 0q-.934 0-1.83.139l.17 1.111a11 11 0 0 1 3.32 0l.172-1.111A12 12 0 0 0 12 0M9.152.34A12 12 0 0 0 5.77 1.742l.584.961a10.8 10.8 0 0 1 3.066-1.27zm5.696 0-.268 1.094a10.8 10.8 0 0 1 3.066 1.27l.584-.962A12 12 0 0 0 14.848.34M12 2.25a9.75 9.75 0 0 0-8.539 14.459c.074.134.1.292.064.441l-1.013 4.338 4.338-1.013a.62.62 0 0 1 .441.064A9.7 9.7 0 0 0 12 21.75c5.385 0 9.75-4.365 9.75-9.75S17.385 2.25 12 2.25m-7.092.068a12 12 0 0 0-2.59 2.59l.909.664a11 11 0 0 1 2.345-2.345zm14.184 0-.664.909a11 11 0 0 1 2.345 2.345l.909-.664a12 12 0 0 0-2.59-2.59M1.742 5.77A12 12 0 0 0 .34 9.152l1.094.268a10.8 10.8 0 0 1 1.269-3.066zm20.516 0-.961.584a10.8 10.8 0 0 1 1.27 3.066l1.093-.268a12 12 0 0 0-1.402-3.383M.138 10.168A12 12 0 0 0 0 12q0 .934.139 1.83l1.111-.17A11 11 0 0 1 1.125 12q0-.848.125-1.66zm23.723.002-1.111.17q.125.812.125 1.66c0 .848-.042 1.12-.125 1.66l1.111.172a12.1 12.1 0 0 0 0-3.662M1.434 14.58l-1.094.268a12 12 0 0 0 .96 2.591l-.265 1.14 1.096.255.36-1.539-.188-.365a10.8 10.8 0 0 1-.87-2.35m21.133 0a10.8 10.8 0 0 1-1.27 3.067l.962.584a12 12 0 0 0 1.402-3.383zm-1.793 3.848a11 11 0 0 1-2.345 2.345l.664.909a12 12 0 0 0 2.59-2.59zm-19.959 1.1L.357 21.48a1.8 1.8 0 0 0 2.162 2.161l1.954-.455-.256-1.095-1.953.455a.675.675 0 0 1-.81-.81l.454-1.954zm16.832 1.769a10.8 10.8 0 0 1-3.066 1.27l.268 1.093a12 12 0 0 0 3.382-1.402zm-10.94.213-1.54.36.256 1.095 1.139-.266c.814.415 1.683.74 2.591.961l.268-1.094a10.8 10.8 0 0 1-2.35-.869zm3.634 1.24-.172 1.111a12.1 12.1 0 0 0 3.662 0l-.17-1.111q-.812.125-1.66.125a11 11 0 0 1-1.66-.125' },
  matrix: { color: '#0DBD8B', glyph: 'M.632.55v22.9H2.28V24H0V0h2.28v.55zm7.043 7.26v1.157h.033c.309-.443.683-.784 1.117-1.024.433-.245.936-.365 1.5-.365.54 0 1.033.107 1.481.314.448.208.785.582 1.02 1.108.254-.374.6-.706 1.034-.992.434-.287.95-.43 1.546-.43.453 0 .872.056 1.26.167.388.11.716.286.993.53.276.245.489.559.646.951.152.392.23.863.23 1.417v5.728h-2.349V11.52c0-.286-.01-.559-.032-.812a1.755 1.755 0 0 0-.18-.66 1.106 1.106 0 0 0-.438-.448c-.194-.11-.457-.166-.785-.166-.332 0-.6.064-.803.189a1.38 1.38 0 0 0-.48.499 1.946 1.946 0 0 0-.231.696 5.56 5.56 0 0 0-.06.785v4.768h-2.35v-4.8c0-.254-.004-.503-.018-.752a2.074 2.074 0 0 0-.143-.688 1.052 1.052 0 0 0-.415-.503c-.194-.125-.476-.19-.854-.19-.111 0-.259.024-.439.074-.18.051-.36.143-.53.282-.171.138-.319.337-.439.595-.12.259-.18.6-.18 1.02v4.966H5.46V7.81zm15.693 15.64V.55H21.72V0H24v24h-2.28v-.55z' },
  whatsapp: { color: '#1DAA61', glyph: 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z' },
  telegram: { color: '#2AABEE', glyph: 'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z' },
  gmessages: { color: '#1A73E8', glyph: 'M12 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0zM4.911 7.089h11.456a2.197 2.197 0 0 1 2.165 2.19v5.863a2.213 2.213 0 0 1-2.177 2.178H8.04c-1.174 0-2.04-.99-2.04-2.178v-4.639L4.503 7.905c-.31-.42-.05-.816.408-.816zm3.415 2.19c-.347 0-.68.21-.68.544 0 .334.333.544.68.544h7.905c.346 0 .68-.21.68-.544 0-.334-.334-.545-.68-.545zm0 2.177c-.347 0-.68.21-.68.544 0 .334.333.544.68.544h7.905c.346 0 .68-.21.68-.544 0-.334-.334-.544-.68-.544zm-.013 2.19c-.346 0-.68.21-.68.544 0 .334.334.544.68.544h5.728c.347 0 .68-.21.68-.544 0-.334-.333-.545-.68-.545z' },
  messenger: { color: '#0866FF', glyph: 'M12 0C5.24 0 0 4.952 0 11.64c0 3.499 1.434 6.521 3.769 8.61a.96.96 0 0 1 .323.683l.065 2.135a.96.96 0 0 0 1.347.85l2.381-1.053a.96.96 0 0 1 .641-.046A13 13 0 0 0 12 23.28c6.76 0 12-4.952 12-11.64S18.76 0 12 0m6.806 7.44c.522-.03.971.567.63 1.094l-4.178 6.457a.707.707 0 0 1-.977.208l-3.87-2.504a.44.44 0 0 0-.49.007l-4.363 3.01c-.637.438-1.415-.317-.995-.966l4.179-6.457a.706.706 0 0 1 .977-.21l3.87 2.505c.15.097.344.094.491-.007l4.362-3.008a.7.7 0 0 1 .364-.13' },
  instagram: { color: '#FF0069', glyph: 'M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077' },
  x: { color: '#000000', glyph: 'M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z' },
  email: { color: '#5B7083', glyph: 'M2 4h20a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v.5l10 6.25L22 6.5V6zm20 2.86-9.47 5.92a1 1 0 0 1-1.06 0L2 8.86V18h20z' },
  calendar: { color: '#7E57C2', glyph: 'M7 1h2v2h6V1h2v2h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h2V1zM5 9v10h14V9H5zm2 2h4v4H7v-4z' },
  t3: { color: '#E5484D', glyph: 'M2.6 5.4 4.4 3.6 12.8 12l-8.4 8.4-1.8-1.8L9.2 12zM13 18h9v2.4h-9z' },
  mastodon: { color: '#6364FF', glyph: 'M23.268 5.313c-.35-2.578-2.617-4.61-5.304-5.004C17.51.242 15.792 0 11.813 0h-.03c-3.98 0-4.835.242-5.288.309C3.882.692 1.496 2.518.917 5.127.64 6.412.61 7.837.661 9.143c.074 1.874.088 3.745.26 5.611.118 1.24.325 2.47.62 3.68.55 2.237 2.777 4.098 4.96 4.857 2.336.792 4.849.923 7.256.38.265-.061.527-.132.786-.213.585-.184 1.27-.39 1.774-.753a.057.057 0 0 0 .023-.043v-1.809a.052.052 0 0 0-.02-.041.053.053 0 0 0-.046-.01 20.282 20.282 0 0 1-4.709.545c-2.73 0-3.463-1.284-3.674-1.818a5.593 5.593 0 0 1-.319-1.433.053.053 0 0 1 .066-.054c1.517.363 3.072.546 4.632.546.376 0 .75 0 1.125-.01 1.57-.044 3.224-.124 4.768-.422.038-.008.077-.015.11-.024 2.435-.464 4.753-1.92 4.989-5.604.008-.145.03-1.52.03-1.67.002-.512.167-3.63-.024-5.545zm-3.748 9.195h-2.561V8.29c0-1.309-.55-1.976-1.67-1.976-1.23 0-1.846.79-1.846 2.35v3.403h-2.546V8.663c0-1.56-.617-2.35-1.848-2.35-1.112 0-1.668.668-1.67 1.977v6.218H4.822V8.102c0-1.31.337-2.35 1.011-3.12.696-.77 1.608-1.164 2.74-1.164 1.311 0 2.302.5 2.962 1.498l.638 1.06.638-1.06c.66-.999 1.65-1.498 2.96-1.498 1.13 0 2.043.395 2.74 1.164.675.77 1.012 1.81 1.012 3.12z' },
  reddit: { color: '#FF4500', glyph: 'M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z' },
  lemmy: { color: '#00BC8C', glyph: 'M2.9595 4.2228a3.9132 3.9132 0 0 0-.332.019c-.8781.1012-1.67.5699-2.155 1.3862-.475.8-.5922 1.6809-.35 2.4971.2421.8162.8297 1.5575 1.6982 2.1449.0053.0035.0106.0076.0163.0114.746.4498 1.492.7431 2.2877.8994-.02.3318-.0272.6689-.006 1.0181.0634 1.0432.4368 2.0006.996 2.8492l-2.0061.8189a.4163.4163 0 0 0-.2276.2239.416.416 0 0 0 .0879.455.415.415 0 0 0 .2941.1231.4156.4156 0 0 0 .1595-.0312l2.2093-.9035c.408.4859.8695.9315 1.3723 1.318.0196.0151.0407.0264.0603.0423l-1.2918 1.7103a.416.416 0 0 0 .664.501l1.314-1.7385c.7185.4548 1.4782.7927 2.2294 1.0242.3833.7209 1.1379 1.1871 2.0202 1.1871.8907 0 1.6442-.501 2.0242-1.2072.744-.2347 1.4959-.5729 2.2073-1.0262l1.332 1.7606a.4157.4157 0 0 0 .7439-.1936.4165.4165 0 0 0-.0799-.3074l-1.3099-1.7345c.0083-.0075.0178-.0113.0261-.0188.4968-.3803.9549-.8175 1.3622-1.2939l2.155.8794a.4156.4156 0 0 0 .5412-.2276.4151.4151 0 0 0-.2273-.5432l-1.9438-.7928c.577-.8538.9697-1.8183 1.0504-2.8693.0268-.3507.0242-.6914.0079-1.0262.7905-.1572 1.5321-.4502 2.2737-.8974.0053-.0033.011-.0076.0163-.0113.8684-.5874 1.456-1.3287 1.6982-2.145.2421-.8161.125-1.697-.3501-2.497-.4849-.8163-1.2768-1.2852-2.155-1.3863a3.2175 3.2175 0 0 0-.332-.0189c-.7852-.0151-1.6231.229-2.4286.6942-.5926.342-1.1252.867-1.5433 1.4387-1.1699-.6703-2.6923-1.0476-4.5635-1.0785a15.5768 15.5768 0 0 0-.5111 0c-2.085.034-3.7537.43-5.0142 1.1449-.0033-.0038-.0045-.0114-.008-.0152-.4233-.5916-.973-1.1365-1.5835-1.489-.8055-.465-1.6434-.7083-2.4286-.6941Zm.2858.7365c.5568.042 1.1696.2358 1.7787.5875.485.28.9757.7554 1.346 1.2696a5.6875 5.6875 0 0 0-.4969.4085c-.9201.8516-1.4615 1.9597-1.668 3.2335-.6809-.1402-1.3183-.3945-1.984-.7948-.7553-.5128-1.2159-1.1225-1.4004-1.7445-.1851-.624-.1074-1.2712.2776-1.9196.3743-.63.9275-.9534 1.6118-1.0322a2.796 2.796 0 0 1 .5352-.0076Zm17.5094 0a2.797 2.797 0 0 1 .5353.0075c.6842.0786 1.2374.4021 1.6117 1.0322.385.6484.4627 1.2957.2776 1.9196-.1845.622-.645 1.2317-1.4004 1.7445-.6578.3955-1.2881.6472-1.9598.7888-.1942-1.2968-.7375-2.4338-1.666-3.302a5.5639 5.5639 0 0 0-.4709-.3923c.3645-.49.8287-.9428 1.2938-1.2113.6091-.3515 1.2219-.5454 1.7787-.5875ZM12.006 6.0036a14.832 14.832 0 0 1 .487 0c2.3901.0393 4.0848.67 5.1631 1.678 1.1501 1.0754 1.6423 2.6006 1.499 4.467-.1311 1.7079-1.2203 3.2281-2.652 4.324-.694.5313-1.4626.9354-2.2254 1.2294.0031-.0453.014-.0888.014-.1349.0029-1.1964-.9313-2.2133-2.2918-2.2133-1.3606 0-2.3222 1.0154-2.2918 2.2213.0013.0507.014.0972.0181.1471-.781-.2933-1.5696-.7013-2.2777-1.2456-1.4239-1.0945-2.4997-2.6129-2.6037-4.322-.1129-1.8567.3778-3.3382 1.5212-4.3965C7.5094 6.7 9.352 6.047 12.006 6.0036Zm-3.6419 6.8291c-.6053 0-1.0966.4903-1.0966 1.0966 0 .6063.4913 1.0986 1.0966 1.0986s1.0966-.4923 1.0966-1.0986c0-.6063-.4913-1.0966-1.0966-1.0966zm7.2819.0113c-.5998 0-1.0866.4859-1.0866 1.0866s.4868 1.0885 1.0866 1.0885c.5997 0 1.0865-.4878 1.0865-1.0885s-.4868-1.0866-1.0865-1.0866zM12 16.0835c1.0237 0 1.5654.638 1.5634 1.4829-.0018.7849-.6723 1.485-1.5634 1.485-.9167 0-1.54-.5629-1.5634-1.493-.0212-.8347.5397-1.4749 1.5634-1.4749Z' },
  bluesky: { color: '#0085FF', glyph: 'M5.202 2.857C7.954 4.922 10.913 9.11 12 11.358c1.087-2.247 4.046-6.436 6.798-8.501C20.783 1.366 24 .213 24 3.883c0 .732-.42 6.156-.667 7.037-.856 3.061-3.978 3.842-6.755 3.37 4.854.826 6.089 3.562 3.422 6.299-5.065 5.196-7.28-1.304-7.847-2.97-.104-.305-.152-.448-.153-.327 0-.121-.05.022-.153.327-.568 1.666-2.782 8.166-7.847 2.97-2.667-2.737-1.432-5.473 3.422-6.3-2.777.473-5.899-.308-6.755-3.369C.42 10.04 0 4.615 0 3.883c0-3.67 3.217-2.517 5.202-1.026' },
  zulip: { color: '#6492FE', glyph: 'M22.767 3.589c0 1.209-.543 2.283-1.37 2.934l-8.034 7.174c-.149.128-.343-.078-.235-.25l2.946-5.9c.083-.165-.024-.368-.194-.368H4.452c-1.77 0-3.219-1.615-3.219-3.59C1.233 1.616 2.682 0 4.452 0h15.096c1.77-.001 3.219 1.614 3.219 3.589zM4.452 24h15.096c1.77 0 3.219-1.616 3.219-3.59 0-1.974-1.449-3.59-3.219-3.59H8.12c-.17 0-.277-.202-.194-.367l2.946-5.9c.108-.172-.086-.378-.235-.25l-8.033 7.173c-.828.65-1.37 1.725-1.37 2.934 0 1.974 1.448 3.59 3.218 3.59z' },
  lesswrong: { color: '#5F9B65', glyph: 'M1 5h2.6v11.6h5V19H1zm8 0h2.5l1.5 8.6L14.9 5h2.2l1.9 8.6L20.5 5H23l-3.1 14h-2.4L16 10.6 14.5 19h-2.4z' },
  luma: { color: '#E0399F', glyph: 'M12 1.5c.75 5.2 2.8 8.85 10.5 10.5-7.7 1.65-9.75 5.3-10.5 10.5-.75-5.2-2.8-8.85-10.5-10.5C9.2 10.35 11.25 6.7 12 1.5z' },
  partiful: { color: '#7C3AED', glyph: 'M12 1a7 7 0 0 0-7 7c0 4.3 3.4 8.4 5.9 9.5l-.9 1.5h1.4c-.2.9-.7 1.8-1.6 2.6l1 .9c1.1-1 1.7-2.2 2-3.5H14l-.9-1.5C15.6 16.4 19 12.3 19 8a7 7 0 0 0-7-7zm-2.6 3.2c.6 0 1 .5 1 1-1.4.4-2.3 1.4-2.6 2.8-.6 0-1-.4-1-1 .4-1.6 1.4-2.5 2.6-2.8z' },
  patreon: { color: '#FF424D', glyph: 'M0 .48h4.22v23.04H0zM15.385.48a8.64 8.64 0 1 0 0 17.27 8.64 8.64 0 0 0 0-17.27z' },
  substack: { color: '#FF6719', glyph: 'M22.539 8.242H1.46V5.406h21.08v2.836zM1.46 10.812V24L12 18.11 22.54 24V10.812H1.46zM22.54 0H1.46v2.836h21.08V0z' },
};

const pictures = new Map<string, string>();

/** A group's or channel's own picture (the push's conv.icon, as on Android), else the sender's. */
function pictureOf(d: Push) {
  return (d.conv && d.conv.shape !== 'direct' && d.conv.icon) || d.icon;
}

/**
 * The picture (pictureOf), round, with the network's badge in a corner, as the notification's icon; the network's
 * mark as its badge (the small monochrome icon Android puts in the status bar). Without a picture, the first letter
 * of the title on a plain disc. Wherever a worker cannot draw, the app's icon as before.
 */
async function looks(d: Push) {
  const out = { icon: '/icon-192.png', badge: '/icon-192.png' };
  if (!d.network) return out;
  const net = NETWORKS[d.network];
  if (!net || typeof OffscreenCanvas === 'undefined' || typeof Path2D === 'undefined' || typeof createImageBitmap === 'undefined') return out;
  try {
    const src = pictureOf(d);
    const key = `${d.network}|${src ?? d.title ?? ''}`;
    let icon = pictures.get(key);
    if (!icon) {
      let pic = null;
      if (src) {
        const res = await fetch(src, { signal: AbortSignal.timeout(4000) }).catch(() => null);
        if (res?.ok) pic = await createImageBitmap(await res.blob()).catch(() => null);
      }
      icon = await dataUrl(drawIcon(pic, net, d.title ?? ''));
      pictures.set(key, icon);
      while (pictures.size > 50) pictures.delete(pictures.keys().next().value!);
    }
    out.icon = icon;
    out.badge = pictures.get(d.network) ?? (await dataUrl(drawBadge(net)));
    pictures.set(d.network, out.badge);
  } catch {}
  return out;
}

const SIZE = 192;

function drawIcon(pic: ImageBitmap | null, net: Badge, title: string) {
  const c = new OffscreenCanvas(SIZE, SIZE);
  const g = c.getContext('2d')!;
  const r = SIZE / 2;
  g.save();
  g.beginPath();
  g.arc(r, r, r, 0, Math.PI * 2);
  g.clip();
  if (pic) {
    // Cover: the shorter side fills the circle.
    const k = SIZE / Math.min(pic.width, pic.height);
    g.drawImage(pic, (SIZE - pic.width * k) / 2, (SIZE - pic.height * k) / 2, pic.width * k, pic.height * k);
  } else {
    g.fillStyle = '#5c6370';
    g.fillRect(0, 0, SIZE, SIZE);
    g.fillStyle = '#fff';
    g.font = `600 ${SIZE * 0.45}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(([...title.trim()][0] ?? '?').toUpperCase(), r, r * 1.04);
  }
  g.restore();
  // The badge: the network's colour behind its white mark, ringed so it stands off any picture.
  const b = SIZE * 0.2;
  const x = SIZE - b;
  const y = SIZE - b;
  g.beginPath();
  g.arc(x, y, b + SIZE * 0.025, 0, Math.PI * 2);
  g.fillStyle = '#fff';
  g.fill();
  g.beginPath();
  g.arc(x, y, b, 0, Math.PI * 2);
  g.fillStyle = net.color;
  g.fill();
  glyph(g, net, x, y, b * 1.2);
  return c;
}

/** White on transparent: Android shows only the shape of a badge. */
function drawBadge(net: Badge) {
  const c = new OffscreenCanvas(96, 96);
  glyph(c.getContext('2d')!, net, 48, 48, 80);
  return c;
}

function glyph(g: OffscreenCanvasRenderingContext2D, net: Badge, cx: number, cy: number, size: number) {
  g.save();
  g.translate(cx - size / 2, cy - size / 2);
  g.scale(size / 24, size / 24);
  g.fillStyle = '#fff';
  g.fill(new Path2D(net.glyph));
  g.restore();
}

async function dataUrl(canvas: OffscreenCanvas) {
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(bin)}`;
}

/**
 * Your say from the notification (docs/notifications.md, "Answers"), by how it reached you: one that sounded ('push')
 * was worth it or could have waited; a silent Show ('quiet') or list row ('digest') quieter or louder. Each is an
 * answer (POST /api/loudness/answers). Mail keeps "Less like this" (POST /api/messages/:id/feedback); `wrong` and
 * `alert` are the marks from before, kept for a notification shown then.
 */
const MARKS: Record<string, Mark> = {
  worth: { title: 'Worth it', answer: 'worth', said: 'More like this will sound.' },
  could_wait: { title: 'Could have waited', answer: 'could_wait', said: 'More like this will wait.' },
  louder: { title: 'Louder', answer: 'louder', said: 'More like this will come louder.' },
  quieter: { title: 'Quieter', answer: 'quieter', said: 'More like this will come quieter.' },
  wrong: { title: 'Not urgent', body: { alert: false }, said: 'Fewer like this will alert.' },
  alert: { title: 'Should have alerted', body: { alert: true }, said: 'More like this will alert.' },
  less: { title: 'Less like this', body: { less: true }, said: 'Less like this will reach you.' },
};
/** How long "Noted" stays in an answered notification's place before it closes itself. */
const NOTED_MS = 4000;
const TIER_MARKS = { push: ['worth', 'could_wait'], quiet: ['quieter', 'louder'], digest: ['quieter', 'louder'] };
/** A notice (docs/notices.md) is not a message the scale weighs: it keeps the marks. */
const NOTICE_MARKS = { push: ['wrong'], quiet: ['alert'], digest: ['less', 'alert'] };

/** Title and body: a group's lines each say who wrote them, and the title counts them. */
function grouped(d: Push) {
  const lines = Array.isArray(d.lines) && d.lines.length ? d.lines : null;
  if (!lines) return { title: d.title ?? 'dither-chat', body: d.body ?? '' };
  const direct = d.conv?.shape === 'direct';
  const n = Math.max(d.count ?? 0, lines.length);
  return {
    title: direct || n < 2 ? d.title ?? 'dither-chat' : `${d.conv?.title ?? d.title} (${n})`,
    body: lines.map((l) => (direct ? l.body : `${l.author}: ${l.body}`)).join('\n'),
  };
}

// Chromium reads the entire registration even for a single tag. Keep reads and posts together across chats,
// with all picture fetches outside this queue. A failed post must not block the next one.
let posting = Promise.resolve();
function postInOrder<T>(post: () => Promise<T>): Promise<T> {
  const result = posting.then(post);
  posting = result.then(() => {}, () => {});
  return result;
}

const notificationsFor = (tag: string) => postInOrder(() => self.registration.getNotifications({ tag }));
const postStatus = (title: string, options: NotificationOptions) => postInOrder(() => self.registration.showNotification(title, options));

/**
 * Shows a notification from the hub's payload (webpush.ts pushPayload, or a page's notify event).
 * When a clear already supersedes this push (before or during `looks()`), posts silently on a throwaway tag and closes
 * it immediately so browser `userVisibleOnly` is satisfied without overwriting any newer or kept notification on `tag`.
 */
async function show(d: Push, startGen?: number, allowEqualDowngrade = false): Promise<{ tag: string; suppressed: boolean; stale?: boolean; alert?: boolean }> {
  // A request waiting on you (docs/add.md) has one of its own, and opens under Requests. A calendar reminder has one
  // per event (docs/calendar.md), so a second lead time takes the first one's place.
  const cal = d.calendar && typeof d.calendar.open === 'string' ? d.calendar : null;
  // A call ringing you (docs/calls.md "Ringing"): one per call, with Answer and Decline, kept up until it is handled.
  const ring = d.call && typeof d.call.id === 'string' ? d.call : null;
  if (ring) return { tag: await showRing(d, ring), suppressed: false, alert: true };
  const tag = cal ? `calendar:${cal.eventKey}` : d.conversationId ?? (d.requestId ? `request:${d.requestId}` : d.inbox ? 'dither-inbox' : 'dither');
  const suppressSilently = async (stale = false) => {
    // Only a Web Push event owes the browser a visible notification. A page request can simply stop.
    if (startGen === undefined) return { tag, suppressed: true, stale };
    const tmp = `dither:suppressed:${tag}`;
    await self.registration.showNotification(d.title ?? 'dither-chat', { body: d.body ?? '', tag: tmp, silent: true });
    (await self.registration.getNotifications({ tag: tmp })).forEach((n) => n.close());
    return { tag, suppressed: true, stale };
  };
  if (startGen !== undefined && wasCleared(d, startGen)) return postInOrder(() => suppressSilently());
  const look = await looks(d);
  // Its tier (docs/notifications.md): an alert, a Conversation or a list row. A hub from before the tiers says only
  // `level`: 'quiet' for what is silent, else an alert.
  const tier = d.tier ?? (d.level === 'quiet' ? 'quiet' : 'push');
  const reply = d.conversationId && d.canReply && CAN_REPLY ? [{ action: 'reply', type: 'text', title: 'Reply', placeholder: 'Message' }] : [];
  // Mail takes only "Less like this" (docs/mail.md).
  const marks = (d.messageId ? (d.mailThreadId ? (tier === 'push' ? [] : ['less']) : ((d.noticeId ? NOTICE_MARKS : TIER_MARKS)[tier] ?? [])) : []).map((a) => ({ action: a, title: MARKS[a].title }));
  // A browser shows two actions: Reply and the mark where there is one, both where there are two (an alert, a list row).
  const actions = cal ? (cal.meetingUrl ? [{ action: 'join', title: 'Join' }] : []) : d.conversationId ? (marks.length > 1 ? [...marks, ...reply] : [...reply, ...marks, ...(marks.length ? [] : [{ action: 'open', title: 'Open' }])]) : [];
  // One notification per conversation (docs/notifications.md): its unread lines. Only an alert may sound, and only
  // when the hub says so; an older hub does not say, and every alert sounds. A Conversation and a list row are shown
  // without sound or vibration.
  let alert = tier === 'push' && (d.alert ?? true) && (d.soundUntil === undefined || Date.now() < d.soundUntil);
  let soundRevision = alert ? d.soundRevision ?? d.revision : undefined;
  const { title, body } = grouped(d);
  const ts = newest(d);
  return postInOrder(async () => {
    if (!d.keep && ts !== undefined) {
      const active = await self.registration.getNotifications({ tag });
      // Serialize the durable watermark with posting so dismissal and worker eviction cannot replay a Sound.
      if (soundRevision && !heard) {
        try {
          sounds = await caches.open('dither-sounds');
          heard = new Map(await (await sounds.match('/'))?.json());
        } catch { heard = new Map(); }
      }
      const last = Math.max(heard?.get(tag) ?? 0, ...active.map(n => n.data?.soundRevision ?? 0));
      // Picture loading, the posting queue and reading the registration can all outlast the Sound.
      if (d.soundUntil !== undefined && Date.now() >= d.soundUntil) {
        alert = false;
        soundRevision = undefined;
      }
      if (soundRevision && soundRevision <= last) alert = false;
      if (last && d.revision && !alert) soundRevision = last;
      if (active.some(({ data }) => later(data, d) || data?.ts > ts || (!allowEqualDowngrade && data?.ts === ts &&
          ((d.revision && data.revision === d.revision) || (data.alert && !alert))))) {
        return suppressSilently(true);
      }
    }
    if (startGen !== undefined && wasCleared(d, startGen)) return suppressSilently();
    await self.registration.showNotification(title, {
      body,
      tag,
      renotify: alert,
      silent: !alert,
      icon: look.icon,
      badge: look.badge,
      // `ts`: the newest message it shows, so a clear that comes late closes it only up to where it was read (below).
      // `keep`: a reminder or a held summary, which no read closes, here or in a page (shade.ts).
      data: { conversationId: d.conversationId, request: d.requestId, notice: d.noticeId, approvalChat: d.approvalChat, inbox: d.inbox, test: d.test, replyTo: d.replyTo, nid: d.nid, device: d.device, messageId: d.messageId ?? d.tapMessageId, seenMessageId: d.seenMessageId, calendar: cal, ts, alert, revision: d.revision, soundRevision, keep: d.keep === true || undefined },
      actions: actions.slice(0, self.Notification?.maxActions ?? 2),
    });
    if (alert && soundRevision && heard) {
      remember(heard, tag, soundRevision);
      await sounds?.put('/', Response.json([...heard])).catch(() => {});
    }
    // On screen now. Chromium drops one still on its way from what getNotifications() lists (docs/notifications.md,
    // "Read elsewhere, gone here"), so scripts/verify-clear.ts waits for this mark before it looks.
    performance.mark('dither:shown', { detail: tag });
    return { tag, suppressed: false, alert };
  });
}

// A clear can arrive while the worker is fetching a picture or before the message/ring push arrives.
const stoppedRings = new Set<string>();
let sounds: Cache | undefined;
let heard: Map<string, number> | undefined;
type ReadMark = { upTo: number; revision?: number };
const clearedUpTo = new Map<string, ReadMark>();
const clearedGen = new Map<string, number>();

function remember(map: Map<string, number>, tag: string, value: number) {
  if (value <= (map.get(tag) ?? -Infinity)) return;
  map.delete(tag);
  map.set(tag, value);
  if (map.size > 128) map.delete(map.keys().next().value!);
}

function later(row: { revision?: number } | undefined, clear: { revision?: number }) {
  return !!row?.revision && !!clear.revision && row.revision > clear.revision;
}

function noteCleared(tag: string, upTo?: number, revision?: number) {
  if (typeof upTo !== 'number') return remember(clearedGen, tag, (clearedGen.get(tag) ?? 0) + 1);
  const old = clearedUpTo.get(tag);
  if (old && (later(old, { revision }) || (old.upTo > upTo && !later({ revision }, old)) ||
      (old.upTo === upTo && (old.revision ?? 0) >= (revision ?? 0)))) return;
  clearedUpTo.delete(tag);
  clearedUpTo.set(tag, { upTo, revision });
  if (clearedUpTo.size > 128) clearedUpTo.delete(clearedUpTo.keys().next().value!);
}

function wasCleared(d: Push, startGen: number): boolean {
  if (d.keep === true || d.test || !d.conversationId) return false;
  if ((clearedGen.get(d.conversationId) ?? 0) !== startGen) return true;
  const ts = newest(d);
  const mark = clearedUpTo.get(d.conversationId);
  return typeof ts === 'number' && !!mark && ts <= mark.upTo && !later(d, mark);
}

/** A call ringing you: Answer opens the chat and joins that call; Decline stops it ringing everywhere. */
async function showRing(d: Push, ring: NonNullable<Push['call']>) {
  const look = await looks(d);
  const tag = ring.tag || `call:${ring.id}`;
  await postInOrder(async () => {
    const alert = d.alert !== false && !stoppedRings.has(tag);
    const actions = [...(ring.canAnswer ? [{ action: 'answer', title: 'Answer' }] : []), ...(ring.canDecline ? [{ action: 'decline', title: 'Decline' }] : [])];
    await self.registration.showNotification(d.title ?? 'Incoming call', {
      body: d.body ?? '',
      tag,
      renotify: alert,
      silent: !alert,
      requireInteraction: true,
      icon: look.icon,
      badge: look.badge,
      data: { conversationId: d.conversationId, call: ring.id, device: d.device },
      actions: actions.slice(0, self.Notification?.maxActions ?? 2),
    });
  });
  return tag;
}

/** The newest message a push shows: the hub's `ts`, else its last line's. */
function newest(d: Push) {
  if (typeof d.ts === 'number') return d.ts;
  const last = Array.isArray(d.lines) ? d.lines[d.lines.length - 1] : null;
  return typeof last?.ts === 'number' ? last.ts : undefined;
}

/**
 * A clear closes its tag's notification, and those in `more` (one push carries everything still waiting for this
 * browser, clears.ts), each only when it shows nothing newer than `upTo`, where it was read: a clear that arrives
 * after a newer alert leaves that alert. Without `upTo` (an older hub), or a notification without `ts`, it closes.
 * One with `keep` (a reminder, a held summary, "Reply not sent" with what you typed) stays whatever was read.
 */
async function clear(d: Push) {
  const all = [d, ...(Array.isArray(d.more) ? d.more : [])];
  for (const c of all) {
    if (typeof c?.clear !== 'string') continue;
    if (c.clear.startsWith('call:')) {
      stoppedRings.add(c.clear);
      if (stoppedRings.size > 64) stoppedRings.delete(stoppedRings.values().next().value!);
    } else {
      noteCleared(c.clear, c.upTo, c.revision);
    }
    for (const n of await notificationsFor(c.clear)) {
      if (n.data?.keep === true || later(n.data, c)) continue;
      const ts = n.data?.ts;
      if (typeof c.upTo !== 'number' || typeof ts !== 'number' || ts <= c.upTo) n.close();
    }
  }
}

// Copies of the messages pushes were about, and reads elsewhere, kept for the page's next start (src/arrived.ts,
// docs/notifications.md "A copy in the push"): it shows them before the hub answers, and deletes them once it has; an
// open page gets them as they come. The newest ARRIVED_MAX, none older than ARRIVED_KEEP_MS. The key is the page's to
// agree with.
const ARRIVED_DB = 'dither-arrived';
const ARRIVED_MAX = 300;
const ARRIVED_KEEP_MS = 3 * 24 * 3600 * 1000;

/**
 * What a push leaves for the page: its message's copy, or each read it carries, one per conversation (a later read
 * replaces it, keeping the furthest `upTo`). A clear without `upTo` is not a read (the hub took a phone-list row back),
 * so it leaves nothing.
 */
function arrivedRecords(d: Push, at: number): ArrivedRecord[] {
  const a = d.arrived;
  if (a && typeof a.message?.id === 'string' && a.message.conversationId === d.conversationId) return [{ key: `m:${a.message.id}`, kind: 'message', conv: a.message.conversationId, arrived: a, at }];
  if (typeof d.clear !== 'string') return [];
  return [{ clear: d.clear, upTo: d.upTo }, ...(Array.isArray(d.more) ? d.more : [])]
    .filter((c) => typeof c?.clear === 'string' && typeof c.upTo === 'number')
    .map((c) => ({ key: `c:${c.clear}`, kind: 'clear', conv: c.clear, upTo: c.upTo, at }));
}

function keepArrived(records: ArrivedRecord[]) {
  const idb = self.indexedDB;
  if (!idb || !records.length) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const q = idb.open(ARRIVED_DB, 1);
    q.onupgradeneeded = () => q.result.createObjectStore('arrived');
    q.onerror = q.onblocked = () => resolve();
    q.onsuccess = () => {
      const d = q.result;
      try {
        const t = d.transaction('arrived', 'readwrite');
        const st = t.objectStore('arrived');
        for (const r of records) {
          if (r.kind !== 'clear') st.put(r, r.key);
          else {
            const was = st.get(r.key);
            was.onsuccess = () => st.put(was.result?.upTo > r.upTo! ? { ...r, upTo: was.result.upTo } : r, r.key);
          }
        }
        const all = st.getAll();
        all.onsuccess = () => {
          const now = Date.now();
          all.result.sort((x, y) => y.at - x.at).forEach((r, i) => (i >= ARRIVED_MAX || now - r.at > ARRIVED_KEEP_MS) && st.delete(r.key));
        };
        t.oncomplete = t.onerror = t.onabort = () => (d.close(), resolve());
      } catch {
        d.close();
        resolve();
      }
    };
  }).then(() => tellPages(records));
}

/** An open page that has not heard from the hub yet shows them now (src/arrived.ts). */
async function tellPages(records: ArrivedRecord[]) {
  for (const c of await self.clients.matchAll({ type: 'window' })) if (isAppWindow(c)) c.postMessage({ t: 'arrived', records } satisfies FromWorker);
}

/** A push whose newest message is at least this old when delivered (e.g. laptop waking from sleep) checks with the hub before buzzing. */
const STALE_CHECK_MS = 30_000;
const EPOCH_MS_FLOOR = 1_000_000_000_000;

/** For delayed pushes, ask the hub briefly whether the tag is still unread past `ts`; offline/timeout defaults to true. */
async function stillUnread(d: Push) {
  if (d.test || d.keep || !d.conversationId) return true;
  if (d.call) {
    // A sleeping device may receive the ring after another device already answered it.
    try {
      const res = await fetch(`/api/calls/ringing?conversation=${encodeURIComponent(d.conversationId)}`, { signal: AbortSignal.timeout(1500) });
      const body = res.ok && await res.json();
      return !Array.isArray(body?.calls) || body.calls.some((c: { id: string; ringing: boolean }) => c.id === d.call!.id && c.ringing);
    } catch {
      return true;
    }
  }
  const ts = newest(d);
  if (typeof ts !== 'number' || ts < EPOCH_MS_FLOOR || Date.now() - ts < STALE_CHECK_MS) return true;
  try {
    const res = await fetch(`/api/push/still-unread?tag=${encodeURIComponent(d.conversationId)}&ts=${ts}`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return true;
    const body = await res.json().catch(() => null);
    return body?.unread !== false;
  } catch {
    return true;
  }
}

self.addEventListener('push', (e) => {
  let d: Push = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {}
  // A test asks the device to say it arrived, so Settings can tell "the relay took it" from "it got here".
  const arrived = d.test && d.device ? fetch('/api/push/arrived', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: d.device }) }).catch(() => {}) : null;
  // Read somewhere else (docs/notifications.md, "Read elsewhere, gone here"): it shows nothing, and only closes.
  if (d.clear) {
    e.waitUntil(Promise.all([clear(d), keepArrived(arrivedRecords(d, Date.now()))]));
    return;
  }
  // Kept first: a push's work can be cut short (the hub's requests below may never be answered off its network), and a
  // tap can start the page at once.
  const startGen = d.conversationId ? (clearedGen.get(d.conversationId) ?? 0) : 0;
  const keeping = keepArrived(arrivedRecords(d, Date.now()));
  e.waitUntil(
    (async () => {
      await arrived;
      // Check for a focused app page (ignoring non-app hub paths like /calendar/) or a stale delayed push already read
      // elsewhere first: Safari revokes subscriptions that receive a push and show nothing, so show silently before closing.
      const clients = (await self.clients.matchAll({ type: 'window' })).filter(isAppWindow);
      const looking = clients.some((c) => c.focused && c.visibilityState === 'visible');
      const clearedEarly = wasCleared(d, startGen);
      const staleRead = !looking && !clearedEarly && !(await stillUnread(d));
      const quiet = (looking || clearedEarly || staleRead) && !d.test;
      const origAlert = (d.tier ?? (d.level === 'quiet' ? 'quiet' : 'push')) === 'push' && (d.alert ?? true);
      const { tag, suppressed: clearedInShow, stale, alert } = await show(quiet ? { ...d, alert: false } : d, startGen, staleRead);
      const suppress = quiet || clearedInShow || stoppedRings.has(tag) || wasCleared(d, startGen);
      if (suppress) {
        if (!clearedInShow) {
          for (const n of await notificationsFor(tag)) {
            const ts = newest(d);
            if (later(n.data, d)) continue;
            if (ts !== undefined && typeof n.data?.ts === 'number' && n.data.ts > ts) continue;
            // Do not close a replacement (e.g. an equal-timestamp Sound) posted while this focused-page push waited.
            if (looking && !staleRead && !clearedEarly && !stoppedRings.has(tag)) {
              if (d.nid && n.data?.nid && n.data.nid !== d.nid) continue;
              if (ts !== undefined && typeof n.data?.ts === 'number' && n.data.ts === ts && n.data?.alert && !origAlert) continue;
            }
            if (!looking && !staleRead && !stoppedRings.has(tag)) {
              if (n.data?.keep === true) continue;
              const upTo = clearedUpTo.get(tag)?.upTo;
              if ((clearedGen.get(tag) ?? 0) === startGen && typeof n.data?.ts === 'number' && upTo !== undefined && n.data.ts > upTo) continue;
            }
            n.close();
          }
        }
        performance.mark('dither:suppressed', { detail: tag });
      }
      await outcome(d, 'delivered');
      // A stale replacement left the newer row on screen. Only report delivery of the older push.
      if (!stale) await outcome(d, suppress ? 'suppressed' : 'shown', suppress ? { pageOpen: looking } : seenHere(!!alert, clients));
      await keeping;
    })(),
  );
});

self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(
    (async () => {
      const key = e.oldSubscription?.options?.applicationServerKey;
      const sub = e.newSubscription ?? (key ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null);
      if (sub) await fetch('/api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON(), oldEndpoint: e.oldSubscription?.endpoint }) });
    })(),
  );
});

/**
 * The hub's ordinary send, which decides whether this may go out at all. It takes this because a worker's fetch carries
 * this origin, like the page's: there is no token in the push and no endpoint that trusts one.
 */
async function sendReply(n: Notification, conv: string, text: string, replyTo?: string) {
  let error = null;
  let held = null;
  // A late alert answers the trigger but may already show messages that followed it.
  const seenId = n.data?.seenMessageId ?? n.data?.messageId;
  const seen = typeof seenId === 'string' ? { seenUpTo: { id: seenId } } : {};
  try {
    const res = await fetch(`/api/conversations/${conv}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: text, replyTo, ...seen }), signal: AbortSignal.timeout(60_000) });
    const answer = await res.json().catch(() => null);
    if (!res.ok) error = answer?.error ?? `The hub answered ${res.status}`;
    // 202: the hub has it and it waits for you, held itself or behind an earlier send of the chat that is.
    else if (res.status === 202) held = answer?.row ?? {};
  } catch (err) {
    error = (err as { name?: string } | null)?.name === 'TimeoutError' ? 'The hub did not answer in time, so it may or may not have gone out' : 'Could not reach the hub';
  }
  if (held) {
    const k = held.hold?.count ?? 0;
    const why = held.state === 'held' ? `${k} new message${k === 1 ? '' : 's'} came in` : 'It waits behind an earlier message of yours that is held or may not have gone out';
    await outcome(n.data, 'replied');
    await postStatus('Reply waiting', { body: `${why}. Open the chat to send it, edit it or cancel it. You wrote: ${text}`.slice(0, 1000), tag: n.tag, renotify: true, requireInteraction: true, icon: '/icon-192.png', badge: '/icon-192.png', data: { conversationId: conv, keep: true } });
    return;
  }
  if (!error) {
    await outcome(n.data, 'replied');
    n.close();
    for (const other of await notificationsFor(n.tag)) other.close();
    return;
  }
  // Same tag: it takes the place of the one replied to. What was typed stays readable, since nothing else kept it, so
  // no read of the chat closes it (`keep`: clear above, shade.ts), only a tap or a swipe.
  await postStatus('Reply not sent', { body: `${error}. You wrote: ${text}`.slice(0, 1000), tag: n.tag, renotify: true, requireInteraction: true, icon: '/icon-192.png', badge: '/icon-192.png', data: { conversationId: conv, keep: true } });
}

/**
 * An answer from a notification's button. A button that only closed the notification would look the same whether the
 * hub took it or not, so in its place a silent "Noted" says it did, and closes itself; or "Answer not saved" says why
 * not, and stays.
 */
async function sendMark(n: Notification, mark: Mark, mid: string) {
  const req = 'answer' in mark
    ? { url: http.loudAnswer.path, body: { messageId: mid, answer: mark.answer, source: 'notification' } }
    : { url: buildPath(http.feedback, { id: mid }, undefined), body: mark.body };
  let error = null;
  try {
    const res = await fetch(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) error = (await res.json().catch(() => null))?.error ?? `The hub answered ${res.status}`;
  } catch (err) {
    error = (err as { name?: string } | null)?.name === 'TimeoutError' ? 'The hub did not answer in time' : 'Could not reach the hub';
  }
  const o = { tag: n.tag, silent: true, icon: '/icon-192.png', badge: '/icon-192.png' };
  if (error) {
    await postStatus('Answer not saved', { ...o, body: `${mark.title}: ${error}.`, data: { conversationId: n.data?.conversationId } });
    return;
  }
  await postStatus(`Noted: ${mark.title}`, { ...o, body: mark.said, data: { conversationId: n.data?.conversationId, noted: true } });
  await new Promise((r) => setTimeout(r, NOTED_MS));
  // Only the "Noted": a push for the chat may have taken its place since.
  for (const shown of await notificationsFor(n.tag)) if (shown.data?.noted) shown.close();
}

self.addEventListener('notificationclick', (e) => {
  const { conversationId: conv, inbox, replyTo } = e.notification.data ?? {};
  const ringing = e.notification.data?.call;
  if (ringing && e.action === 'decline') {
    e.notification.close();
    e.waitUntil(fetch(`/api/calls/${encodeURIComponent(ringing)}/decline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {}));
    return;
  }
  // A platform that shows the action as a plain button gives no text: then it just opens, like any other click.
  const text = e.action === 'reply' && typeof e.reply === 'string' ? e.reply.trim() : '';
  if (conv && text) {
    e.waitUntil(sendReply(e.notification, conv, text, replyTo));
    return;
  }
  const mid = e.notification.data?.messageId;
  const mark = Object.hasOwn(MARKS, e.action) ? MARKS[e.action] : null;
  if (mark && mid) {
    e.notification.close();
    e.waitUntil(sendMark(e.notification, mark, mid));
    return;
  }
  e.notification.close();
  // Record the tap in parallel so hub latency or event-loop stalls never delay focusing or navigating the app.
  const record = outcome(e.notification.data, 'tapped');
  // A calendar reminder: Join opens the meeting; anything else, the calendar where the event is (docs/calendar.md).
  const cal = e.notification.data?.calendar;
  if (cal && e.action === 'join' && /^https?:\/\//i.test(cal.meetingUrl ?? '')) {
    e.waitUntil(Promise.all([self.clients.openWindow(cal.meetingUrl), record]));
    return;
  }
  // The push's id rides in the hash, so the page can say which visit the tap led to (activity.ts).
  const nid = e.notification.data?.nid;
  const request = e.notification.data?.request;
  // A notice (docs/notices.md) opens under Notices, not its group's "conversation".
  const notice = e.notification.data?.notice;
  const approvalChat = e.notification.data?.approvalChat;
  // A group of notices without its notice (quiet hours' summary from an older hub) opens Notices too.
  const noticesOnly = !notice && !approvalChat && typeof conv === 'string' && conv.startsWith('ntg_');
  // The message belongs to this tap only. Ordinary message links (?m=) and summaries have no inline bell.
  const query = new URLSearchParams();
  if (nid && (approvalChat || notice || conv || request || inbox)) query.set('n', nid);
  if (conv && !notice && !approvalChat && !noticesOnly && !e.notification.data.keep && typeof mid === 'string' && (mid.startsWith('msg_') || mid.startsWith('mml_'))) query.set('nm', mid);
  const params = query.toString();
  const target = cal
    ? '/#/calendar/' + String(cal.open).replace(/^#\/?/, '')
    : (approvalChat ? `/#/inbox/c/${encodeURIComponent(approvalChat)}` : notice ? `/#/notices/${notice}` : noticesOnly ? '/#/notices' : conv ? `/#/inbox/c/${conv}` : request ? `/#/requests/${request}` : inbox ? '/#/inbox' : '/') +
      (params ? '?' + params : '');
  const open = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (cs) => {
    const answer = ringing && conv && e.action === 'answer';
    const existing = pickAppWindow(cs);
    if (existing) {
      // Tell the open window before awaiting focus() so route switch, rendering, and timeline loads overlap window raise.
      existing.postMessage({ t: 'open', hash: target.slice(1), ...(answer ? { call: ringing, conversationId: conv } : {}) } satisfies FromWorker);
      await existing.focus().catch(() => {});
      return;
    }
    const c = await self.clients.openWindow(target);
    // A new window queues messages until its startup scripts run. Keep permission to answer out of the URL.
    if (c && answer) c.postMessage({ t: 'open', hash: target.slice(1), call: ringing, conversationId: conv } satisfies FromWorker);
  });
  e.waitUntil(Promise.all([open, record]));
});

// Swiped away. Browsers fire this only for some user dismissals (Chrome does on desktop and Android, Firefox on some
// systems, Safari not at all), and never for "clear all" everywhere: a missing dismissal means nothing.
self.addEventListener('notificationclose', (e) => {
  e.waitUntil(outcome(e.notification.data, 'dismissed'));
});
