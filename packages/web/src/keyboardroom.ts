/** The room the keyboard and the panel in its place take from the app (phone.ts), apart from the page so tests can run it. */

/** The panel's height: the keyboard's, 40% of the screen before one was seen, and never under 200 or over 60%. */
export const clampPanel = (kb: number, screen: number) => Math.round(Math.min(screen * 0.6, Math.max(200, kb || screen * 0.4)));

interface Room {
  /** The layout's height. */
  inner: number;
  /** What iOS's visual viewport leaves (else `inner`). */
  visible: number;
  typing: boolean;
  /** The Android app: it leaves the keyboard's room to the page. */
  app: boolean;
  ime: number;
  /** The panel in the keyboard's place: how much of its height is in. */
  panel: number;
  /** The panel on top of the keyboard instead, for a field of its own: its height there. */
  lift?: number;
  /** The layout's height before a browser shrank it for a keyboard that is still up. */
  full?: number;
}

/**
 * How tall the app is drawn, whether it counts as "keyboard open" (the tab bar hides), and the `room` taken from the
 * bottom of the screen in all. The keyboard and the panel in its place share one room, the taller of the two: in the app the
 * page keeps it, elsewhere the browser already took the keyboard's part of it out of `inner`, and only what the
 * panel needs beyond that is taken here. Null height: the full height.
 */
export function appHeight(o: Room): { h: number | null; kb: boolean; room: number } {
  const lift = o.lift ?? 0;
  if (o.app) {
    const room = lift > 0 ? o.ime + lift : Math.max(o.ime, o.panel);
    return { h: room > 0 ? Math.round(o.inner - room) : null, kb: room > 0, room };
  }
  const base = o.typing && o.visible < o.inner - 1 ? o.visible : o.inner;
  const taken = Math.max(0, (o.full ?? base) - base);
  const own = lift > 0 ? lift : Math.max(0, o.panel - taken);
  const h = base - own;
  return { h: h < o.inner - 1 ? Math.round(h) : null, kb: taken > 0 || o.panel > 0 || lift > 0, room: taken + own };
}

/** A browser says nothing about its keyboard: it is up when a field has focus and the page lost this much height. */
const KEYBOARD_MIN = 120;

/** What is known of a browser's keyboard: the page's full height, and whether the keyboard is up. */
export interface BrowserKeyboard {
  tallest: number;
  up: boolean;
}

/**
 * Follow a browser's keyboard. `height` is what is visible now, `resized` whether that is why this runs, `panel` whether
 * the panel is open. The keyboard a panel replaces stays "up" after its field loses the focus, until the page has its
 * height back: the two must not take the same room twice meanwhile. While a panel takes over, the viewport can grow in several steps.
 * Only the final step clears the remaining keyboard space.
 */
export function followBrowser(s: BrowserKeyboard, o: { height: number; typing: boolean; resized: boolean; panel?: boolean }): BrowserKeyboard {
  if (s.up && o.panel && !o.typing && o.height < s.tallest - 1) return s;
  if (o.resized && !o.typing) return { tallest: o.height, up: false };
  const tallest = Math.max(s.tallest, o.height);
  const short = tallest - o.height > KEYBOARD_MIN;
  return { tallest, up: short && o.typing };
}

/** How far a slide of `ms` is, 0 to 1. A frame's own time can be before the time the slide was asked for. */
export const slideProgress = (t: number, start: number, ms: number) => Math.min(1, Math.max(0, (t - start) / ms));

/** Whether a sheet of quick actions has room over the keyboard; without it, the keyboard makes way. */
export const fitsOverKeyboard = (visible: number) => visible >= 320;
