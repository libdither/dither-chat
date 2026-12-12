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
import { useEffect } from 'preact/hooks';
import { convTitle } from '../model.ts';
import { routeTitle } from '../routes.ts';
import { db, mailRev, rev, route, type Route } from '../state.ts';
import { variantIcon } from './bits.tsx';
import { Icon } from './icons.tsx';
import { openPalette } from './Palette.tsx';
import { ThemeButton } from './Themes.tsx';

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

export function TitleBar() {
  rev.value;
  mailRev.value;
  const { title, icon } = placeTitle(route.value);
  useEffect(() => {
    document.title = title === 'Inbox' ? 'dither-chat' : `${title} · dither-chat`;
  }, [title]);
  return (
    <header class="titlebar">
      <div class="titlebar-in">
        <span class="tb-title">
          <Icon name={icon} size={14} />
          <span>{title}</span>
        </span>
        <div class="tb-actions">
          <button class="tb-btn tb-jump" title="Jump to a conversation (Ctrl+K)" aria-label="Jump to a conversation" aria-keyshortcuts="Control+K" onClick={() => openPalette()}>
            <Icon name="search" size={14} />
            <kbd class="tb-kbd" aria-hidden="true">Ctrl K</kbd>
          </button>
          <ThemeButton />
        </div>
      </div>
    </header>
  );
}
