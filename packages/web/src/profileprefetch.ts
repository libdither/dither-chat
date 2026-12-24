/**
 * Hub-only profile prefetching (docs/profile.md "Local cache and prefetching").
 *
 * Loaded lazily after the first screen is up (ahead.ts), so it adds zero bytes to startup.
 * Never triggers external network adapter commands — it only pulls hub-local bundles from SQLite via
 * `GET /api/profiles/:key` (on hover/press/DM open) and `POST /api/profiles/batch` (on idle background fill),
 * stopping once the local `profiles` store reaches 85% of its configured cache budget.
 */
import type * as P from '@dither-chat/protocol';
import { logoutHooks } from './login.ts';
import { Budget, linkAllows, type Link } from './prefetch.ts';
import { ensureProfileIndex, getProfileMeta, profileCacheStats, startProfileCache } from './profilecache.ts';
import { prefetchProfileBatch, PROFILE_BATCH_SIZE, warmProfile } from './profileloader.ts';
import { applyPagesBudget } from './snapshot.ts';
import { budgetHooks, currentPoolBudgets, refreshStorageEstimate } from './storage.ts';

/** How long nothing must have been touched before a background profile batch goes out. */
const QUIET_MS = 2500;
/** Delay after `dither:fresh` before background profile fill begins, so timeline prefetch goes first. */
const INITIAL_DELAY_MS = 4000;
/** Pause between consecutive idle batches so we never saturate slow mobile links. */
const BATCH_GAP_MS = 1200;
/** Stop background fill once cached profiles reach this share of the profile pool budget. */
const FILL_CEILING_RATIO = 0.85;
/** Max full bundles to prefetch in the background; the rest use compact `coreOnly` bundles. */
const MAX_FULL_PREFETCH = 40;
/** Hover / press debounce (matches prefetch.ts). */
const HOVER_MS = 120;
const PRESS_MS = 40;

export interface ProfilePrefetchDeps {
  loaded: () => boolean;
  connected: () => boolean;
  fresh: () => boolean;
  busy: () => boolean;
  selfPersonId: () => string | null;
  /** Top inbox profile keys in learned attention order (people and places). */
  inboxProfiles: () => P.ProfileBundleKey[];
  /** Remaining person & community space keys for opportunistic core-only fill, prioritized by recency. */
  allProfiles: () => P.ProfileBundleKey[];
  /** Resolve an identity id to its person key (`p:<pid>`) or loose identity key (`i:<id>`). */
  identityProfileKey: (identityId: string) => P.ProfileBundleKey | null;
  /** Resolve an opened timeline key (`c:...` or `p:...`) to the profile key most likely clicked next. */
  openedProfileKey: (timelineKey: string) => { key: P.ProfileBundleKey; coreOnly: boolean } | null;
  onOpen: (fn: (key: string, from: string) => void) => void;
}

/** Pure priority planner for tests and idle batching: separates Tier 1 (full) and Tier 2 (coreOnly) keys. */
export function planProfilePrefetch(input: {
  selfPersonId: string | null;
  inbox: P.ProfileBundleKey[];
  all: P.ProfileBundleKey[];
  maxFull?: number;
}): { full: P.ProfileBundleKey[]; core: P.ProfileBundleKey[] } {
  const maxFull = input.maxFull ?? MAX_FULL_PREFETCH;
  const seen = new Set<P.ProfileBundleKey>();
  const full: P.ProfileBundleKey[] = [];
  const core: P.ProfileBundleKey[] = [];
  const addFull = (k: P.ProfileBundleKey | null | undefined) => {
    if (!k || seen.has(k)) return;
    seen.add(k);
    if (full.length < maxFull) full.push(k);
    else core.push(k);
  };
  if (input.selfPersonId) addFull(`p:${input.selfPersonId}`);
  for (const k of input.inbox) addFull(k);
  for (const k of input.all) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    if (full.length < maxFull && k.startsWith('p:')) full.push(k);
    else core.push(k);
  }
  return { full, core };
}

export function startProfilePrefetch(d: ProfilePrefetchDeps): void {
  // Always hydrate `#index` after first paint so local caching works even when prefetching is disabled.
  startProfileCache();
  if (typeof window === 'undefined' || new URLSearchParams(location.search).get('ahead') === '0') return;
  // In perf harness runs (?perf=1), skip background idle profile crawl so ahead.requests / slow.stay measure timelines cleanly.
  const isPerf = new URLSearchParams(location.search).has('perf');

  const intentBudget = new Budget(30, 10 * 60_000);
  const link = () => (navigator as Navigator & { connection?: Link }).connection;
  const may = () => document.visibilityState === 'visible' && d.loaded() && d.connected() && d.fresh() && linkAllows(link());

  let lastInput = Date.now();
  let running = false;
  let kickTimer: ReturnType<typeof setTimeout> | undefined;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let batchCtl: AbortController | null = null;

  const abortBatch = () => {
    if (!batchCtl) return;
    batchCtl.abort();
    batchCtl = null;
  };

  const input = () => {
    lastInput = Date.now();
    abortBatch();
  };
  for (const t of ['keydown', 'wheel', 'scroll'] as const) addEventListener(t, input, { capture: true, passive: true });
  addEventListener('hashchange', input);

  // ------------------------------------------------------------------ 1. Intent warming (hover / press)

  const profileTarget = (el: EventTarget | null): P.ProfileBundleKey | null => {
    const e = el instanceof Element ? el : null;
    if (!e) return null;
    const hit = e.closest('[data-identity], [data-person]');
    if (!hit) return null;
    const person = hit.getAttribute('data-person');
    if (person) return `p:${person}`;
    const ident = hit.getAttribute('data-identity');
    if (ident) return d.identityProfileKey(ident);
    return null;
  };

  if (isPerf) return;

  const warmOnIntent = (key: P.ProfileBundleKey | null) => {
    if (!key || !may() || !intentBudget.take(Date.now())) return;
    void warmProfile(key).catch(() => {});
  };

  let hovering: ReturnType<typeof setTimeout> | undefined;
  let pressing: ReturnType<typeof setTimeout> | undefined;

  addEventListener(
    'pointerdown',
    (e) => {
      input();
      const key = profileTarget(e.target);
      clearTimeout(pressing);
      if (e.pointerType === 'mouse') warmOnIntent(key);
      else if (key) pressing = setTimeout(() => warmOnIntent(key), PRESS_MS);
    },
    { capture: true, passive: true },
  );
  addEventListener('pointercancel', () => clearTimeout(pressing), { capture: true, passive: true });
  addEventListener(
    'pointerover',
    (e) => {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(hovering);
      const key = profileTarget(e.target);
      if (key) hovering = setTimeout(() => warmOnIntent(key), HOVER_MS);
    },
    { capture: true, passive: true },
  );
  addEventListener('pointerout', () => clearTimeout(hovering), { capture: true, passive: true });

  // ------------------------------------------------------------------ 2. Contextual warming on chat open

  d.onOpen((timelineKey) => {
    clearTimeout(openTimer);
    const target = d.openedProfileKey(timelineKey);
    if (!target) return;
    openTimer = setTimeout(() => {
      if (!may() || d.busy()) return;
      void warmProfile(target.key, { coreOnly: target.coreOnly }).catch(() => {});
    }, 450);
  });

  // ------------------------------------------------------------------ 3. Idle background fill up to cache budget

  let loggedOut = false;
  logoutHooks.add(() => {
    loggedOut = true;
    clearTimeout(kickTimer);
    clearTimeout(openTimer);
    abortBatch();
  });

  const quiet = async (): Promise<void> => {
    for (;;) {
      const left = lastInput + QUIET_MS - Date.now();
      if (left <= 0 && !d.busy()) break;
      await new Promise((r) => setTimeout(r, Math.max(left, 350)));
    }
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
    await new Promise<void>((r) => (idle ? idle(() => r(), { timeout: 2000 }) : setTimeout(r, 80)));
  };

  const hasBudgetRoom = () => profileCacheStats().bytes < currentPoolBudgets().profilesBytes * FILL_CEILING_RATIO;

  const needsFetch = (key: P.ProfileBundleKey, coreOnly: boolean) => {
    const m = getProfileMeta(key);
    if (!m) return true;
    if (m.dirty) return true;
    if (!coreOnly && m.coreOnly) return true;
    return false;
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      await ensureProfileIndex();
      const plan = planProfilePrefetch({
        selfPersonId: d.selfPersonId(),
        inbox: d.inboxProfiles(),
        all: d.allProfiles(),
      });

      const runTier = async (keys: P.ProfileBundleKey[], coreOnly: boolean) => {
        let i = 0;
        while (i < keys.length) {
          await quiet();
          if (!may() || loggedOut || !hasBudgetRoom()) return;
          const start = i;
          const batch: P.ProfileBundleKey[] = [];
          while (i < keys.length && batch.length < PROFILE_BATCH_SIZE) {
            const k = keys[i++]!;
            if (needsFetch(k, coreOnly)) batch.push(k);
          }
          if (!batch.length) continue;
          const ctl = new AbortController();
          batchCtl = ctl;
          try {
            await prefetchProfileBatch(batch, { coreOnly, signal: ctl.signal }).catch(() => {});
          } finally {
            if (batchCtl === ctl) batchCtl = null;
          }
          // Interrupted by user interaction: rewind so these profiles are fetched once idle again.
          if (ctl.signal.aborted) {
            i = start;
            continue;
          }
          if (i < keys.length) await new Promise((r) => setTimeout(r, BATCH_GAP_MS));
        }
      };

      await runTier(plan.full, false);
      if (may() && !loggedOut && hasBudgetRoom()) await runTier(plan.core, true);
    } finally {
      running = false;
    }
  };

  const schedulePump = (delay = INITIAL_DELAY_MS) => {
    if (loggedOut) return;
    clearTimeout(kickTimer);
    kickTimer = setTimeout(() => {
      if (may() && !loggedOut && hasBudgetRoom()) void pump();
    }, delay);
  };

  new PerformanceObserver((l, obs) => {
    if (!l.getEntriesByName('dither:fresh').length) return;
    obs.disconnect();
    // Clamp device storage budgets against browser quota automatically without waiting for Settings to open.
    void refreshStorageEstimate();
    schedulePump(INITIAL_DELAY_MS);
  }).observe({ type: 'mark', buffered: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') schedulePump(QUIET_MS);
  });
  applyPagesBudget(currentPoolBudgets().pagesBytes);
  budgetHooks.add((b) => {
    applyPagesBudget(b.pagesBytes);
    schedulePump(QUIET_MS);
  });
}
