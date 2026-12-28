/**
 * What the phone layout needs beyond CSS: the input and window it fits, layers that the back button
 * closes before it leaves a page, the keyboard, and a haptic tick.
 */
import { batch, computed, effect, signal } from '@preact/signals';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { layoutMedia } from './layoutMedia.ts';
import { appHeight, clampPanel, fitsOverKeyboard, followBrowser, slideProgress, type BrowserKeyboard } from './keyboardroom.ts';
import { rideKeyboard, type KeyboardSlide } from './keyboardride.ts';
import {
  blockingEntryCount,
  closeTopEntry,
  dropEntry,
  entryCount,
  isTopEntry,
  leaveEntry,
  pushEntry,
  pushTransient,
  takeOverEntries,
  targetInTopEntry,
  useStackEntry,
  useTransientEntry,
} from './overlayStack.ts';

function mediaSignal(query: string) {
  const mq = typeof matchMedia === 'function' ? matchMedia(query) : null;
  const matches = signal(!!mq?.matches);
  mq?.addEventListener('change', () => (matches.value = mq.matches));
  return matches;
}

const media = layoutMedia(import.meta.env.VITE_STATIC_DEMO === '1');
/** Navigation, composer and sheets. CSS uses @media (--phone) and its exact inverse (--desktop). */
export const phone = mediaSignal(media.phone);
/** Hover-only affordances stay off even on a tablet with room for multiple panes. */
export const touchOnly = mediaSignal(media.touchOnly);
/** Target sizes and the on-screen keyboard follow the primary pointer, independent of pane layout. */
export const coarsePointer = mediaSignal(media.coarse);

export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A short tick where the platform has one. Used sparingly: long-press, and a swipe crossing its threshold. */
export const haptic = (ms = 8) => {
  try {
    navigator.vibrate?.(ms);
  } catch {}
};

// ------------------------------------------------------------------ layers and the back button

/**
 * Unified LIFO overlay stack (overlayStack.ts): history-backed layers (`pushLayer` / `useLayer`) own one
 * browser history entry so Android back, browser back, and Escape dismiss the topmost layer first; transient
 * popovers (`pushOverlay` / `useOverlay`) join the same LIFO Escape & swipe-blocking stack without pushing
 * a history entry.
 */
export const pushLayer = pushEntry;
export const pushOverlay = pushTransient;
export const dropLayer = dropEntry;
export const takeOverLayers = takeOverEntries;
export const leaveLayerEntry = leaveEntry;
export const layerCount = entryCount;
export const blockingLayerCount = blockingEntryCount;
export const isTopLayer = isTopEntry;
export const targetInTopLayer = targetInTopEntry;
export const closeTopLayer = closeTopEntry;
export const useLayer = useStackEntry;
export const useOverlay = useTransientEntry;

// ------------------------------------------------------------------ keyboard

/**
 * The Android app (4.x and later) leaves the keyboard's room to the page and reports the keyboard's height on every
 * frame of its slide (android.ts, apps/android MainActivity.edgeToEdge): the message box rides on the keyboard, and a
 * panel can take the keyboard's place without the box moving (docs/phone.md "The keyboard and the panel").
 */
export const appKeyboard = signal(false);
/** The keyboard's height as the app reports it, in CSS pixels; 0 while it is down. */
export const imeHeight = signal(0);
/** A panel in the keyboard's place (ui/panel/Panel.tsx): open, and how far it has slid in (0 to 1). */
export const panelOpen = signal(false);
export const panelShown = signal(0);
/** Any of it is in sight. Unlike panelShown it does not change on every frame of the slide. */
export const panelThere = computed(() => panelOpen.value || panelShown.value > 0);
/**
 * While a field of the panel's own has the keyboard up (a search, a poll's lines): the panel sits on the keyboard at
 * its own height, this, and the chat keeps what is left above the box (Panel.tsx). 0 otherwise.
 */
export const panelLift = signal(0);
/** What a browser still keeps for a keyboard the panel is replacing: the panel waits that far below the page's end. */
export const panelBelow = signal(0);

const KB_KEY = 'dither-chat:keyboard-height';
const orientation = () => (innerWidth > innerHeight ? 'wide' : 'tall');
function remembered(): number {
  try {
    const v = Number(JSON.parse(localStorage.getItem(KB_KEY) ?? '{}')[orientation()]);
    if (v > 0) return v;
  } catch {}
  return 0;
}
/** The keyboard's last height in this orientation, which the panel takes; 40% of the screen before it was ever seen. */
const keyboardHeight = signal(remembered());
export const panelHeight = () => clampPanel(keyboardHeight.value, browser.up ? browser.tallest : innerHeight);
function remember(h: number) {
  h = Math.round(h);
  if (h < 120 || Math.abs(h - keyboardHeight.value) < 2) return;
  keyboardHeight.value = h;
  try {
    const all = JSON.parse(localStorage.getItem(KB_KEY) ?? '{}');
    all[orientation()] = h;
    localStorage.setItem(KB_KEY, JSON.stringify(all));
  } catch {}
}

let relayout: (resized?: boolean, slide?: KeyboardSlide) => void = () => {};
const inPanel = () => !!(document.activeElement as HTMLElement | null)?.closest?.('.kp');
/** Whether focus on it brings the on-screen keyboard up. */
export function typesIn(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const f = el as HTMLInputElement;
  if (f.readOnly || f.inputMode === 'none') return false;
  return f.tagName === 'TEXTAREA' || (f.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|range|color|file|image)$/.test(f.type)) || f.isContentEditable;
}
const typing = () => typesIn(document.activeElement);
let browser: BrowserKeyboard = { tallest: 0, up: false };
/** The keyboard is up now (the app's report, or the browser's resize). */
export const keyboardShown = () => (appKeyboard.peek() ? imeHeight.peek() > 0 : browser.up);
/** The keyboard is up, and leaves room for a sheet of quick actions over it. */
export const roomOverKeyboard = () => keyboardShown() && fitsOverKeyboard(appKeyboard.peek() ? innerHeight - imeHeight.peek() : (window.visualViewport?.height ?? innerHeight));
/** How often the keyboard was put away by hand (Android's Back): it went down while its field kept the focus. */
export const keyboardPutAway = signal(0);
let sliding = 0;
/** The panel's slide and the keyboard's, under way: what they move is then moved by itself (trackViewport). */
const moving = { panel: false, keyboard: false };

/** Slide the panel to `to` (0 or 1), or jump there: where the keyboard is (or is about to be) it takes the same room. */
function slide(to: number, jump: boolean) {
  cancelAnimationFrame(sliding);
  if (jump || reducedMotion()) {
    moving.panel = false;
    // Told even when it stands there already: a slide cut short has yet to settle.
    if (panelShown.peek() === to) relayout();
    panelShown.value = to;
    return;
  }
  const from = panelShown.value;
  let t0: number | undefined;
  const step = (t: number) => {
    // From the first frame it is drawn in, which a busy page can be late with.
    const k = slideProgress(t, (t0 ??= t), 180);
    const e = 1 - (1 - k) ** 3;
    moving.panel = k < 1;
    panelShown.value = from + (to - from) * e;
    if (k < 1) sliding = requestAnimationFrame(step);
  };
  sliding = requestAnimationFrame(step);
}

/**
 * The panel in the keyboard's place: where the keyboard is up it takes its room at once, then the keyboard goes. The box
 * loses the focus either way: after Android's Back it still has it with the keyboard down, and the tap that opened the
 * panel would bring the keyboard back over it.
 */
export function openPanel() {
  const swap = keyboardShown();
  // In one go: a box seen still focused with the panel open is the keyboard coming back over it, which closes it.
  batch(() => {
    panelOpen.value = true;
    slide(1, swap);
    if (typing() && !inPanel()) (document.activeElement as HTMLElement).blur();
  });
}

/** `forKeyboard`: the keyboard is coming up over it, so it goes at once. */
export function closePanel(forKeyboard = false) {
  if (!panelOpen.value && !panelShown.value) return;
  panelOpen.value = false;
  slide(0, forKeyboard);
}

/**
 * The app's keyboard report: its height now, and `done` once it stopped moving (android.ts). The first of a slide has
 * all of it (`slide`), and one more if the slide turns out otherwise.
 */
export function onIme(h: number, done: boolean, slide?: KeyboardSlide) {
  if (!h && imeHeight.peek() > 0 && typing()) keyboardPutAway.value++;
  moving.keyboard = !done;
  imeHeight.value = h;
  if (done && h > 0) {
    remember(h);
    // The keyboard is up over the panel for a field outside it (the box): the panel goes, and the room stays the
    // keyboard's. Not for a field of the panel's own (its search), which has it open to the whole screen above the
    // keyboard; and not for a last report from the keyboard that is on its way down for the panel (its suggestion
    // strip can change as it goes), when no field has focus at all.
    if (panelOpen.value && typing() && !inPanel()) closePanel(true);
    revealFocused();
  }
  relayout(false, slide);
}

/** The page now keeps the keyboard's room itself. */
export function keepKeyboardRoom() {
  appKeyboard.value = true;
  relayout();
}

/** A field the keyboard now covers is scrolled into what is left (the browser did this while it resized the page). */
function revealFocused() {
  requestAnimationFrame(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return;
    const r = el.getBoundingClientRect();
    if (r.bottom > innerHeight - imeHeight.value) el.scrollIntoView({ block: 'nearest' });
  });
}

/**
 * Keep the app the size of what is visible. Chromium resizes the layout for the keyboard
 * (interactive-widget=resizes-content); iOS Safari only shrinks the visual viewport, and scrolls it; the Android app
 * leaves the keyboard's room to the page (above). An open panel takes the keyboard's room too. iOS's shrinking only
 * counts while a field has focus, so pinch zoom on a desktop never shrinks the app.
 */
export function trackViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement;
  // Every element inherits these from the root: a change of one, not a mere repeat, works out the whole page's styles.
  const set = (name: '--app-h' | '--app-top' | '--kb-room' | '--kb-cover', px: number | null) => {
    const v = px === null ? '' : `${px}px`;
    if (root.style.getPropertyValue(name) === v) return;
    if (v) root.style.setProperty(name, v);
    else root.style.removeProperty(name);
  };
  const held = new Map<HTMLElement, 'height' | 'border-bottom-width' | 'padding-bottom'>();
  const hold = (el: HTMLElement | null, prop: 'height' | 'border-bottom-width' | 'padding-bottom', value: string) => {
    if (!el) return;
    held.set(el, prop);
    el.style.setProperty(prop, value);
  };
  /**
   * One frame of a slide: the same room as the root's properties give (layout.css, ChatTimeline.css, sheets.css), set
   * on the few elements that move. None of it is inherited, so the messages and the emoji are left alone.
   */
  const frame = (app: HTMLElement, height: number, room: number, cover: number) => {
    const card = app.classList.contains('narrow') && !app.querySelector(':scope > .sidebar')?.contains(document.activeElement);
    if (card) for (const el of app.querySelectorAll<HTMLElement>(':scope > .center, :scope > .details')) hold(el, 'border-bottom-width', `${Math.max(0, innerHeight - height)}px`);
    else hold(document.getElementById('app'), 'height', `${height}px`);
    for (const el of app.querySelectorAll<HTMLElement>('.composer')) hold(el, 'padding-bottom', `max(0px, 10px + env(safe-area-inset-bottom) - ${room}px)`);
    for (const el of document.querySelectorAll<HTMLElement>('.sheet-layer, .modal-backdrop')) hold(el, 'padding-bottom', `${cover}px`);
  };
  /** Ends the ride under way (keyboardride.ts). */
  let ride: (() => void) | undefined;
  /** Whether the compositor has the keyboard's slide, so there is nothing to lay out until it ends. */
  const riding = (resized: boolean, slide?: KeyboardSlide) => {
    // Only while nothing but the keyboard has a say in the room: no panel, and no sheet that stands on the keyboard.
    const on = moving.keyboard && !resized && !panelThere.value && !panelLift.value && !document.querySelector('.sheet-layer, .modal-backdrop');
    if (ride && on && !slide) return true;
    ride?.();
    ride = undefined;
    if (!slide || !on) return false;
    const card = document.querySelector<HTMLElement>('.app.phone.narrow > .center');
    // The full height once, for the whole slide; the frame that ends it, or the next report, sets the room again.
    if (card && !reducedMotion() && !document.activeElement?.closest('.sidebar')) ride = rideKeyboard(card, slide, () => frame(card.parentElement!, innerHeight, 0, 0));
    return !!ride;
  };
  const update = (resized = false, slide?: KeyboardSlide) => {
    const app = appKeyboard.value;
    if (app && riding(resized, slide)) return;
    const field = typing();
    // Only a field's keyboard makes the visual viewport count, so pinch zoom does not.
    const h = field ? Math.min(vv?.height ?? innerHeight, innerHeight) : innerHeight;
    if (!app) {
      const was = browser.up;
      browser = followBrowser(browser, { height: h, typing: field, resized, panel: panelOpen.value });
      if (was && !browser.up && field) keyboardPutAway.value++;
      if (browser.up && field) {
        remember(browser.tallest - h);
        // The keyboard came up over the panel (a tap in the box): the panel goes.
        if (panelOpen.value && !inPanel()) closePanel(true);
      }
    }
    // onIme lays out once per report, including the final one at an unchanged height.
    // Reading the signal reactively here would lay out twice on every moving frame.
    const ime = app ? imeHeight.peek() : 0;
    const a = appHeight({
      inner: innerHeight,
      visible: h,
      typing: field,
      app,
      ime,
      panel: Math.round(panelHeight() * panelShown.value),
      lift: panelLift.value,
      full: !app && browser.up ? browser.tallest : undefined,
    });
    panelBelow.value = !app && browser.up ? Math.max(0, browser.tallest - innerHeight) : 0;
    root.classList.toggle('kb-open', a.kb);
    const top = !app && vv && field ? Math.round(vv.offsetTop) : 0;
    // The room below the box, which its own space at the bottom is part of; and what the keyboard covers of the page,
    // which a sheet stays above.
    const cover = app ? ime : Math.max(0, Math.round(innerHeight - h - top));
    // At zero the card stops overriding the app's height. Release the old root height in the
    // same frame, even when Android hasn't sent the end of the animation yet.
    const layout = a.kb && (moving.panel || moving.keyboard) ? document.querySelector<HTMLElement>('.app.phone') : null;
    if (layout) return frame(layout, a.h ?? innerHeight, a.room, cover);
    for (const [el, prop] of held) el.style.removeProperty(prop);
    held.clear();
    set('--kb-room', a.room || null);
    set('--kb-cover', cover || null);
    const sized = a.h !== null || top > 0;
    set('--app-h', sized ? (a.h ?? Math.round(h)) : null);
    set('--app-top', sized ? top : null);
    if (!sized) {
      // iOS leaves the page scrolled after the keyboard goes away.
      if (window.scrollY) window.scrollTo(0, 0);
    }
  };
  relayout = update;
  vv?.addEventListener('resize', () => update(true));
  vv?.addEventListener('scroll', () => update());
  let wide = innerWidth;
  window.addEventListener('resize', () => {
    // A rotation changes what "full height" means, and the keyboard's height; a keyboard only changes the height.
    if (innerWidth !== wide) {
      browser = { tallest: 0, up: false };
      keyboardHeight.value = remembered();
    }
    wide = innerWidth;
    update(true);
  });
  document.addEventListener('focusin', () => update());
  document.addEventListener('focusout', () => setTimeout(update, 50));
  effect(() => {
    void panelShown.value;
    void panelLift.value;
    update();
  });
}

// ------------------------------------------------------------------ dragging a sheet down

/**
 * Drag a bottom sheet down to dismiss it. Starts from the grabber or header with mouse or finger, and from
 * anywhere in the sheet with a finger once its content is scrolled to the top. Follows the finger, and
 * decides by distance or by how fast it was let go.
 */
export function useSheetDrag(panel: { current: HTMLElement | null }, onDismiss: () => void, enabled = true) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || !enabled) return;
    let start: { x: number; y: number; t: number } | null = null;
    let dragging = false;
    let samples: { y: number; t: number }[] = [];
    /** The sheet's height, read once when a drag starts rather than on every move. */
    let h = 0;
    /**
     * While a finger drags, the shade behind lightens through a paused animation of the layer's ::before alone.
     * Setting --sheet-fade on the layer instead restyled the whole sheet under it on every move, since custom
     * properties are inherited.
     */
    let shade: Animation | null = null;
    const fade = (f: number, live: boolean) => {
      const back = el.parentElement;
      if (!back) return;
      if (live) {
        if (!shade) {
          try {
            shade = back.animate([{ opacity: 0 }, { opacity: 0.5 }], { duration: 1000, fill: 'both', pseudoElement: '::before' });
            shade.pause();
          } catch {
            shade = null;
          }
        }
        if (shade) return void (shade.currentTime = f * 1000);
      } else if (shade) {
        shade.cancel();
        shade = null;
      }
      back.style.setProperty('--sheet-fade', String(f));
    };
    const scrolledAway = (t: EventTarget | null) => {
      for (let n = t as HTMLElement | null; n && n !== el; n = n.parentElement) {
        if (n.scrollTop > 0) return true;
        if (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT') return true;
      }
      return false;
    };
    const set = (y: number, ms = 0) => {
      el.style.transition = ms ? `transform ${ms}ms cubic-bezier(.2,.8,.2,1)` : 'none';
      el.style.transform = y ? `translateY(${y}px)` : '';
      fade(Math.max(0, 1 - y / Math.max(1, h)), !ms && dragging);
    };
    const begin = (x: number, y: number, target: EventTarget | null, fromGrip: boolean) => {
      if (!fromGrip && scrolledAway(target)) return false;
      start = { x, y, t: performance.now() };
      dragging = false;
      samples = [{ y, t: start.t }];
      return true;
    };
    const move = (x: number, y: number): boolean => {
      if (!start) return false;
      const dy = y - start.y;
      const dx = x - start.x;
      if (!dragging) {
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return false;
        if (dy <= 0 || Math.abs(dx) > dy) {
          start = null;
          return false;
        }
        dragging = true;
        h = el.offsetHeight;
      }
      const t = performance.now();
      samples.push({ y, t });
      if (samples.length > 5) samples.shift();
      set(Math.max(0, dy));
      return true;
    };
    const end = () => {
      if (!start) return;
      const was = dragging;
      const dy = (samples[samples.length - 1]?.y ?? start.y) - start.y;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const v = last && first && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
      start = null;
      dragging = false;
      if (!was) return;
      if (dy > h * 0.3 || v > 0.5) {
        const ms = reducedMotion() ? 0 : Math.max(90, Math.min(240, (h - dy) / Math.max(v, 1)));
        set(h + 24, ms);
        const done = () => dismiss.current();
        if (ms) setTimeout(done, ms);
        else done();
      } else set(0, reducedMotion() ? 0 : 220);
    };
    const isGrip = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.('.sheet-grip, .modal-head, .sheet-head');
    const ts = (e: TouchEvent) => {
      if (e.touches.length !== 1) return void (start = null);
      begin(e.touches[0].clientX, e.touches[0].clientY, e.target, isGrip(e.target));
    };
    const tm = (e: TouchEvent) => {
      if (move(e.touches[0].clientX, e.touches[0].clientY) && e.cancelable) e.preventDefault();
    };
    const pd = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !isGrip(e.target)) return;
      if ((e.target as HTMLElement).closest('button, input, a')) return;
      begin(e.clientX, e.clientY, e.target, true);
      const mm = (ev: PointerEvent) => move(ev.clientX, ev.clientY);
      const mu = () => {
        window.removeEventListener('pointermove', mm);
        window.removeEventListener('pointerup', mu);
        end();
      };
      window.addEventListener('pointermove', mm);
      window.addEventListener('pointerup', mu);
    };
    el.addEventListener('touchstart', ts, { passive: true });
    el.addEventListener('touchmove', tm, { passive: false });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    el.addEventListener('pointerdown', pd);
    return () => {
      el.removeEventListener('touchstart', ts);
      el.removeEventListener('touchmove', tm);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
      el.removeEventListener('pointerdown', pd);
    };
  }, [enabled]);
}

/** Slide a sheet out of view, then let it go. */
export function slideAway(panel: HTMLElement | null, done: () => void) {
  if (!panel || reducedMotion()) return done();
  panel.style.transition = 'transform 200ms cubic-bezier(.4,0,1,1)';
  panel.style.transform = `translateY(${panel.offsetHeight + 24}px)`;
  panel.parentElement?.style.setProperty('--sheet-fade', '0');
  setTimeout(done, 200);
}
