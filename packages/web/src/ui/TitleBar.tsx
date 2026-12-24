/**
 * The bar across the top of the desktop layout: where you are, and a few app-wide buttons.
 *
 * In an installed app with the window controls overlay (manifest display_override), this bar is the window's
 * title bar: the browser keeps only its own minimize/maximize/close buttons (and a button to bring the normal
 * title bar back), and gives us the rest through env(titlebar-area-*). Its empty parts move the window
 * (app-region: drag); buttons opt out. Anywhere else it is a plain bar. There are no buttons of our own for the
 * window: the browser's are always drawn in this mode, the web has no minimize or maximize, and window.close()
 * only works on windows a script opened.
 */
import { useEffect, useState } from 'preact/hooks';
import { afterContent } from '../boot.ts';
import { convTitle } from '../model/conversation.ts';
import { routeTitle } from '../routes.ts';
import { db, mailRev, pref, rev, route, type Route } from '../state.ts';
import { variantIcon } from './bits.tsx';
import { Icon } from './icons.tsx';
import { lazyChunk } from './lazy.ts';
import { openPaletteLazy as openPalette } from './paletteOpen.tsx';

const themesChunk = lazyChunk(() => import('./Themes.tsx'));

/** Lightweight startup stub for ThemeButton so the 20-theme catalog (themes.ts) stays out of the startup bundle. */
function ThemeButtonLazy() {
  const [clicked, setClicked] = useState(false);
  const [ready, setReady] = useState(() => !!themesChunk.use(false).mod);
  // Load Themes.tsx once after first paint when no theme cache exists yet or prefs change, keeping theme tokens synced.
  const themePref = pref('theme');
  const darkPref = pref('themeDark');
  const lightPref = pref('themeLight');
  useEffect(() => {
    let hasCached = false;
    try {
      hasCached = !!localStorage.getItem('dither-chat:theme-vars');
    } catch {}
    if (!hasCached || themePref !== 'system' || darkPref || lightPref) {
      return afterContent(() => {
        void themesChunk.load().then(() => setReady(true)).catch(() => {});
      });
    }
  }, [themePref, darkPref, lightPref]);
  const { mod } = themesChunk.use(clicked || ready);
  if (mod) return <mod.ThemeButton initialOpen={clicked} />;
  return (
    <div class="theme-anchor">
      <button class="tb-btn" title="Theme" aria-label="Theme" aria-expanded={false} onClick={() => setClicked(true)}>
        <Icon name="palette" size={16} />
      </button>
    </div>
  );
}

function placeTitle(r: Route): { title: string; icon: string } {
  return routeTitle(r, {
    conv: (id) => {
      const c = db.conversations.get(id);
      return c ? { title: convTitle(c), icon: c.shape === 'direct' ? 'user' : c.shape === 'group' ? 'groups' : variantIcon(c.variant, c.shape) } : undefined;
    },
    convTitle: (id) => convTitle(db.conversations.get(id)),
    person: (id) => db.persons.get(id)?.name,
    space: (id) => db.spaces.get(id)?.name,
    folder: (id) => db.folders.find((f) => f.id === id)?.name,
  });
}

export function TitleBar({ listShown, toggleList }: { listShown: boolean; toggleList?: () => void }) {
  rev.value;
  mailRev.value;
  const { title, icon } = placeTitle(route.value);
  useEffect(() => {
    document.title = title === 'Inbox' ? 'dither-chat' : `${title} · dither-chat`;
  }, [title]);
  return (
    <header class="titlebar">
      <div class="titlebar-in">
        {toggleList && (
          <button class="tb-btn tb-list" aria-label="Toggle list" title={listShown ? 'Show page' : 'Show list'} aria-expanded={listShown} onClick={toggleList}>
            <Icon name="panel" size={16} />
          </button>
        )}
        <span class="tb-title">
          <Icon name={icon} size={14} />
          <span>{title}</span>
        </span>
        <div class="tb-actions">
          <button class="tb-btn tb-jump" title="Jump to a conversation (Ctrl+K)" aria-label="Jump to a conversation" aria-keyshortcuts="Control+K" onClick={() => openPalette()}>
            <Icon name="search" size={14} />
            <kbd class="tb-kbd" aria-hidden="true">Ctrl K</kbd>
          </button>
          <ThemeButtonLazy />
        </div>
      </div>
    </header>
  );
}
