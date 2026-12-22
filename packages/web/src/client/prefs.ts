import { computed, signal, type ReadonlySignal } from '@preact/signals';
import { parseStoredPrefs, type Prefs } from '../prefs.ts';

const PREFS_KEY = 'dither-chat:prefs';

export function createPreferences(storage?: Storage, defaults?: Partial<Prefs>) {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(PREFS_KEY) ?? null;
  } catch {}
  const initialPrefs = { ...parseStoredPrefs(raw), ...defaults };

  /**
   * Every setting in one signal, kept to this file: a component that read it whole would render again on every
   * setPrefs, whatever it changed. Opening the details panel drew every message, the list and the rail again that way,
   * and set the theme's colours again (docs/perf.md, "One setting at a time"). Read a setting with pref().
   */
  const prefs = signal<Prefs>(structuredClone(initialPrefs));
  const prefFields = new Map<keyof Prefs, ReadonlySignal<unknown>>();
  /** One setting. What reads it while it renders renders again when this setting changes, and for no other. */
  function pref<K extends keyof Prefs>(k: K): Prefs[K] {
    let s = prefFields.get(k);
    if (!s) prefFields.set(k, (s = computed(() => prefs.value[k])));
    return s.value as Prefs[K];
  }
  function setPrefs(p: Partial<Prefs>) {
    prefs.value = { ...prefs.value, ...p };
    try {
      storage?.setItem(PREFS_KEY, JSON.stringify(prefs.value));
    } catch {}
  }

  function resetPrefs() {
    prefs.value = structuredClone(initialPrefs);
    try {
      if (raw === null) storage?.removeItem(PREFS_KEY);
      else storage?.setItem(PREFS_KEY, raw);
    } catch {}
  }
  return { pref, setPrefs, resetPrefs };
}
