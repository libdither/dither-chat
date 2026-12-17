/**
 * Lazily loads `ui/Themes.tsx` only when the active theme preference differs from what `index.html` already applied
 * (or when prefs / OS `prefers-color-scheme` change at runtime), keeping the theme catalog out of `startup.js`.
 */
import { effect } from '@preact/signals';
import { pref } from './state.ts';

export function startThemeSync(): Promise<unknown> | null {
  const lightMq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;
  const targetId = () => {
    const t = pref('theme');
    if (t === 'system') return lightMq?.matches ? (pref('themeLight') ?? 'dither-light') : (pref('themeDark') ?? 'dither-dark');
    return t || 'dither-dark';
  };
  let loaded = false;
  const sync = (): Promise<unknown> | null => {
    if (loaded) return null;
    const want = targetId();
    const cur = document.documentElement.dataset.themeId;
    const hasVars = !!document.documentElement.style.getPropertyValue('--bg');
    if (hasVars && (cur ? cur === want : want === 'dither-dark')) return null;
    loaded = true;
    return import('./ui/Themes.tsx').catch(() => {});
  };
  const initial = sync();
  lightMq?.addEventListener('change', () => void sync());
  effect(() => {
    targetId();
    void sync();
  });
  return initial;
}
