/**
 * Per-device local cache budget (docs/profile.md "Local cache and prefetching").
 *
 * Unifies the three evictable device caches — kept message pages (`keptpages.ts`), cached profile bundles
 * (`profilecache.ts`), and the service worker's picture cache (`sw.js`) — under one user-configurable cap in
 * `localStorage` (survives 401s like theme/layout, never synced to the hub), clamped safely against browser quota.
 */
import type { ToWorker, FromWorker } from './worker/messages.ts';
import { signal } from '@preact/signals';

const MB = 1024 * 1024;
const BUDGET_KEY = 'dither-chat:cache-budget-mb';

/** Default total cache budget on this device (MB): ~15 MB pages, ~35 MB profiles, ~50 MB pictures. */
const DEFAULT_CACHE_BUDGET_MB = 100;
export const MIN_CACHE_BUDGET_MB = 10;
export const MAX_CACHE_BUDGET_MB = 4096;
/** Presets offered in Settings (0 = Auto, up to 25% of available browser quota). */
export const CACHE_BUDGET_PRESETS = [25, 100, 250, 500, 0] as const;

export interface StorageEstimateLike {
  quota?: number;
  usage?: number;
}

interface PoolBudgets {
  totalBytes: number;
  pagesBytes: number;
  profilesBytes: number;
  mediaBytes: number;
}

export interface MediaCacheStats {
  bytes: number;
  count: number;
  budget: number;
}

function readStoredMb(): number {
  if (typeof localStorage === 'undefined') return DEFAULT_CACHE_BUDGET_MB;
  try {
    const raw = localStorage.getItem(BUDGET_KEY);
    if (raw === null || raw === '') return DEFAULT_CACHE_BUDGET_MB;
    const n = Number(raw);
    if (n === 0) return 0;
    if (Number.isFinite(n) && n >= MIN_CACHE_BUDGET_MB && n <= MAX_CACHE_BUDGET_MB) return Math.round(n);
  } catch {}
  return DEFAULT_CACHE_BUDGET_MB;
}

/** Reactive per-device cache cap in MB (`0` means Auto: up to 25% of available browser quota). */
export const cacheBudgetMb = signal<number>(readStoredMb());

/** Hooks notified whenever the user changes the cache budget (profilecache, snapshot, sw.js). */
export const budgetHooks = new Set<(budgets: PoolBudgets) => void>();

/** Soft ceiling lowered temporarily if the browser throws QuotaExceededError. */
let quotaPressureBytes: number | null = null;

/** Effective total byte ceiling after clamping to browser quota and any observed quota pressure. */
export function effectiveCacheBudget(capMb: number, estimate?: StorageEstimateLike | null): number {
  const autoDefault = 250 * MB;
  let bytes = capMb === 0 ? autoDefault : Math.max(MIN_CACHE_BUDGET_MB, Math.min(MAX_CACHE_BUDGET_MB, capMb)) * MB;
  if (estimate && typeof estimate.quota === 'number' && Number.isFinite(estimate.quota) && estimate.quota > 0) {
    // Allow up to 25% of browser origin quota so we stay well away from OS eviction thresholds.
    const safeShare = Math.max(8 * MB, Math.floor(estimate.quota * 0.25));
    bytes = capMb === 0 ? Math.min(MAX_CACHE_BUDGET_MB * MB, safeShare) : Math.min(bytes, safeShare);
  }
  if (quotaPressureBytes !== null) bytes = Math.min(bytes, quotaPressureBytes);
  return Math.max(8 * MB, Math.floor(bytes));
}

/** Split the total evictable budget across kept pages (15%), profiles (35%), and SW pictures (50%). */
export function poolBudgets(totalBytes: number): PoolBudgets {
  const total = Math.max(8 * MB, Math.floor(totalBytes));
  const pagesBytes = Math.min(20 * MB, Math.max(1.5 * MB, Math.floor(total * 0.15)));
  const profilesBytes = Math.max(3 * MB, Math.floor(total * 0.35));
  const mediaBytes = Math.max(4 * MB, total - pagesBytes - profilesBytes);
  return { totalBytes: total, pagesBytes, profilesBytes, mediaBytes };
}

let lastEstimate: StorageEstimateLike | null = null;

/** Current effective pool budgets synchronously (uses the latest known storage estimate). */
export function currentPoolBudgets(): PoolBudgets {
  return poolBudgets(effectiveCacheBudget(cacheBudgetMb.value, lastEstimate));
}

/** Refresh `navigator.storage.estimate()` and return updated pool budgets, notifying pools if the cap tightened. */
export async function refreshStorageEstimate(): Promise<{ estimate: StorageEstimateLike | null; budgets: PoolBudgets }> {
  const prev = currentPoolBudgets().totalBytes;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      lastEstimate = await navigator.storage.estimate();
    }
  } catch {}
  const budgets = currentPoolBudgets();
  if (budgets.totalBytes !== prev) {
    syncMediaBudget(budgets.mediaBytes);
    for (const h of budgetHooks) h(budgets);
  }
  return { estimate: lastEstimate, budgets };
}

/** Called when an IDB write fails with QuotaExceededError: halves the soft ceiling and notifies caches to trim. */
export function noteQuotaPressure(): PoolBudgets {
  const cur = currentPoolBudgets().totalBytes;
  quotaPressureBytes = Math.max(8 * MB, Math.floor(cur * 0.5));
  const next = currentPoolBudgets();
  syncMediaBudget(next.mediaBytes);
  for (const h of budgetHooks) h(next);
  return next;
}

/** Set the per-device cache limit in MB (`0` for Auto) and notify every cache pool to enforce it. */
export function setCacheBudgetMb(mb: number): PoolBudgets {
  const clean = mb === 0 ? 0 : Math.max(MIN_CACHE_BUDGET_MB, Math.min(MAX_CACHE_BUDGET_MB, Math.round(mb)));
  quotaPressureBytes = null;
  cacheBudgetMb.value = clean;
  try {
    localStorage.setItem(BUDGET_KEY, String(clean));
  } catch {}
  const next = currentPoolBudgets();
  syncMediaBudget(next.mediaBytes);
  for (const h of budgetHooks) h(next);
  return next;
}

/** Tell the active service worker the current picture cache byte budget. */
export function syncMediaBudget(bytes = currentPoolBudgets().mediaBytes): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({ t: 'setMediaBudget', bytes } satisfies ToWorker);
  } catch {}
}

/** Ask the active service worker for its picture cache stats (null when no SW controls the page). */
export function readMediaStats(timeoutMs = 1500): Promise<MediaCacheStats | null> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.controller || typeof MessageChannel === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const done = (val: MediaCacheStats | null) => {
      clearTimeout(timer);
      ch.port1.onmessage = null;
      try {
        ch.port1.close();
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    ch.port1.onmessage = (e: MessageEvent<Extract<FromWorker, { t: 'mediaStats' }>>) => {
      const d = e.data;
      if (d && typeof d.bytes === 'number' && typeof d.count === 'number') {
        done({ bytes: d.bytes, count: d.count, budget: typeof d.budget === 'number' ? d.budget : currentPoolBudgets().mediaBytes });
      } else {
        done(null);
      }
    };
    try {
      navigator.serviceWorker.controller!.postMessage({ t: 'mediaStats' } satisfies ToWorker, [ch.port2]);
    } catch {
      done(null);
    }
  });
}

/** Clear the service worker's cached pictures (`dither-media-v1`) without signing out. Returns true when confirmed. */
export async function clearMediaCache(): Promise<boolean> {
  let acked = false;
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller && typeof MessageChannel === 'undefined' === false) {
    acked = await new Promise<boolean>((resolve) => {
      const ch = new MessageChannel();
      const done = (ok: boolean) => {
        clearTimeout(timer);
        ch.port1.onmessage = null;
        try {
          ch.port1.close();
        } catch {}
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 1500);
      ch.port1.onmessage = (e: MessageEvent<Extract<FromWorker, { t: 'clearMedia' }>>) => done(e.data?.ok === true);
      try {
        navigator.serviceWorker.controller!.postMessage({ t: 'clearMedia' } satisfies ToWorker, [ch.port2]);
      } catch {
        done(false);
      }
    });
  }
  if (acked) return true;
  // Fallback: delete media caches directly when SW is absent, older, or timed out.
  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      for (const k of keys) {
        if (k.startsWith('dither-media-')) await caches.delete(k);
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Human-readable byte size ("420 KB", "18.4 MB", "1.2 GB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
}
