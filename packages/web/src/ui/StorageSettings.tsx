/**
 * Settings → Storage on this device (docs/profile.md "Local cache and prefetching"):
 * per-device cap for locally cached profiles, kept chat pages and pictures, a breakdown of what is stored now, and a
 * one-click clear that leaves your session, settings and unsent messages untouched.
 */
import { useEffect, useState } from 'preact/hooks';
import { askConfirm } from '../confirm.ts';
import { clearProfileCache, ensureProfileIndex, profileCacheStats } from '../profilecache.ts';
import { applyPagesBudget, dropPages, keptPagesStats } from '../snapshot.ts';
import { toast } from '../state.ts';
import {
  CACHE_BUDGET_PRESETS,
  cacheBudgetMb,
  clearMediaCache,
  currentPoolBudgets,
  formatBytes,
  MAX_CACHE_BUDGET_MB,
  MIN_CACHE_BUDGET_MB,
  readMediaStats,
  refreshStorageEstimate,
  setCacheBudgetMb,
  type MediaCacheStats,
  type StorageEstimateLike,
} from '../storage.ts';
import { Picker } from './kit/index.ts';

interface Breakdown {
  profiles: ReturnType<typeof profileCacheStats>;
  pages: ReturnType<typeof keptPagesStats>;
  media: MediaCacheStats | null;
  estimate: StorageEstimateLike | null;
}

const PRESET_LABEL: Record<number, string> = {
  25: '25 MB (small)',
  100: '100 MB (default)',
  250: '250 MB (large)',
  500: '500 MB (generous)',
  0: 'Auto (up to 25% of free space)',
};

export function StorageSettings() {
  const capMb = cacheBudgetMb.value;
  const isPreset = (CACHE_BUDGET_PRESETS as readonly number[]).includes(capMb);
  const [customMode, setCustomMode] = useState(!isPreset);
  const [draftMb, setDraftMb] = useState(String(capMb || 100));
  const [info, setInfo] = useState<Breakdown | null>(null);
  const [clearing, setClearing] = useState(false);

  const measure = async () => {
    await ensureProfileIndex();
    const [{ estimate }, media] = await Promise.all([refreshStorageEstimate(), readMediaStats()]);
    setInfo({
      profiles: profileCacheStats(),
      pages: keptPagesStats(),
      media,
      estimate,
    });
  };

  useEffect(() => {
    void measure();
  }, [capMb]);

  const budgets = currentPoolBudgets();
  const pickerVal = customMode ? 'custom' : String(capMb);

  const applyCustom = () => {
    const n = Number(draftMb);
    if (!Number.isFinite(n)) return;
    const clamped = Math.max(MIN_CACHE_BUDGET_MB, Math.min(MAX_CACHE_BUDGET_MB, Math.round(n)));
    setDraftMb(String(clamped));
    const next = setCacheBudgetMb(clamped);
    applyPagesBudget(next.pagesBytes);
    void measure();
  };

  const clearAll = async () => {
    const ok = await askConfirm({
      title: 'Clear cached data on this device?',
      body: 'Removes cached profiles, kept chat pages and pictures from this browser. Your login, settings and unsent messages stay, and everything reloads from the hub when opened.',
      confirmLabel: 'Clear cache',
      danger: true,
    });
    if (!ok) return;
    setClearing(true);
    try {
      const [profilesOk, pagesOk, mediaOk] = await Promise.all([
        clearProfileCache(),
        dropPages().then(() => true, () => false),
        clearMediaCache(),
      ]);
      await measure();
      if (profilesOk && pagesOk && mediaOk) {
        toast({ kind: 'info', title: 'Cache cleared', body: 'Cached profiles, pages and pictures were removed from this device.' }, 3000);
      } else {
        const failed = [!profilesOk && 'profiles', !pagesOk && 'pages', !mediaOk && 'pictures'].filter(Boolean).join(', ');
        toast({ kind: 'error', title: 'Some cached data could not be cleared', body: `Still remaining: ${failed}.` }, 4500);
      }
    } finally {
      setClearing(false);
    }
  };

  const usedCache = info ? info.profiles.bytes + info.pages.bytes + (info.media?.bytes ?? 0) : 0;

  return (
    <section class="set-block" id="set-storage">
      <h3>Storage on this device</h3>
      <div class="set-rule">
        <span class="set-rule-label">Local cache limit</span>
        <Picker
          aria-label="Local cache limit"
          title="Local cache limit"
          data-track="settings: cache budget"
          value={pickerVal}
          onChange={(v) => {
            if (v === 'custom') {
              setCustomMode(true);
              setDraftMb(String(capMb || 100));
              return;
            }
            setCustomMode(false);
            const next = setCacheBudgetMb(Number(v));
            applyPagesBudget(next.pagesBytes);
          }}
          options={[
            ...CACHE_BUDGET_PRESETS.map((mb) => ({ value: String(mb), label: PRESET_LABEL[mb] ?? `${mb} MB` })),
            { value: 'custom', label: 'Custom…' },
          ]}
        />
      </div>
      {customMode && (
        <div class="set-rule">
          <span class="set-rule-label">Custom limit (MB)</span>
          <div class="btn-row">
            <input
              type="number"
              class="input"
              aria-label="Custom cache limit in megabytes"
              min={MIN_CACHE_BUDGET_MB}
              max={MAX_CACHE_BUDGET_MB}
              value={draftMb}
              onInput={(e) => setDraftMb((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && applyCustom()}
              style={{ width: '6rem' }}
            />
            <button class="btn small" onClick={applyCustom}>
              Apply
            </button>
          </div>
        </div>
      )}
      <p class="set-help">
        Profiles, kept chat pages and pictures are prefetched from your hub in the background so opening someone does not wait on the network. Effective ceiling on this device:{' '}
        <b>{formatBytes(budgets.totalBytes)}</b> ({formatBytes(budgets.profilesBytes)} profiles · {formatBytes(budgets.pagesBytes)} chats · {formatBytes(budgets.mediaBytes)} pictures).
      </p>
      {info && (
        <p class="set-help">
          Cached now: <b>{formatBytes(usedCache)}</b> — {info.profiles.count.toLocaleString()} profiles ({formatBytes(info.profiles.bytes)}
          {info.profiles.count > 0 ? `, ${info.profiles.fullCount} full / ${info.profiles.coreCount} compact` : ''}), {info.pages.count.toLocaleString()} chat pages (
          {formatBytes(info.pages.bytes)})
          {info.media ? `, ${info.media.count.toLocaleString()} pictures (${formatBytes(info.media.bytes)})` : ''}.
          {info.estimate?.usage !== undefined && info.estimate?.quota !== undefined
            ? ` Browser storage: ${formatBytes(info.estimate.usage)} of ${formatBytes(info.estimate.quota)}.`
            : ''}
        </p>
      )}
      <div class="btn-row">
        <button class="btn ghost small" data-track="settings: clear cache" disabled={clearing} onClick={() => void clearAll()}>
          {clearing ? 'Clearing…' : 'Clear cached data'}
        </button>
      </div>
    </section>
  );
}
