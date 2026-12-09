/**
 * Service worker lifecycle: register it, notice new builds, and swap to them.
 *
 * The shell comes from the worker's cache (sw.js), so a new build never shows up by itself, and an installed
 * PWA rarely navigates, so the browser's own update check rarely runs. We ask shortly after every start, on
 * every return to the app, every reconnect to the hub (a restart often brings a new build), and hourly.
 *
 * A new build goes in by itself once nothing is in progress and the page has gone untouched for a few seconds, or is
 * out of sight (update.ts); until then the bar offers it. A tab that another tab updated follows the same rule.
 */
import { signal } from '@preact/signals';
import { noteOpen } from './activity.ts';
import { activeCall } from './call.ts';
import { layerCount } from './phone.ts';
import { db, go, parseHash, pending, toast } from './state.ts';
import { busyReasons, nextStep, QUIET_MS } from './update.ts';

export const updateReady = signal(false);

let registration: ServiceWorkerRegistration | null = null;
/** A newer worker controls this page, which still runs the old build. */
let stale = false;
/** The bar was tapped here. */
let asked = false;
let reloading = false;
/** The last touch, click, key or wheel on the page (not scroll: the chat scrolls itself as messages come). */
let touched = performance.now();

export function serviceWorkerSupported() {
  return 'serviceWorker' in navigator && window.isSecureContext;
}

/** The bar: go to the new build now, whatever is open. */
export function applyUpdate() {
  asked = true;
  // Said once the new version has caught up (state.ts caughtUp): "New version, up to date".
  try {
    sessionStorage.setItem('dither-chat:app-updated', '1');
  } catch {}
  step();
}

/** What a reload would lose now (update.ts). */
function busy(): string[] {
  const typed = [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea, input[type=text], input[type=password], input[type=search], input:not([type])')].some(
    (el) => el.value.trim() !== '' && !el.readOnly,
  );
  return busyReasons({
    typed,
    call: !!activeCall.value || !!document.querySelector('[data-call-phase]'),
    verifying: !!document.querySelector('.verify-device'),
    layers: layerCount(),
    menus: document.querySelectorAll('.menu-anchor > .menu').length,
    detached: !!document.querySelector('.jump-latest'),
    // Half a screen or more up from the newest (column-reverse: scrollTop 0 there, negative above): a reload would put
    // you back at the bottom.
    scrolledUp: [...document.querySelectorAll<HTMLElement>('.timeline-scroll')].some((el) => el.clientHeight > 0 && Math.abs(el.scrollTop) > el.clientHeight / 2),
    sending: pending.value.filter((p) => !p.failed).length,
  });
}

let idleCheck: ReturnType<typeof setInterval> | undefined;

/** Look at where things stand and take the next step, if there is one. */
function step() {
  const waiting = !!registration?.waiting && !!navigator.serviceWorker.controller;
  const hidden = document.visibilityState === 'hidden';
  const quiet = !hidden && performance.now() - touched >= QUIET_MS;
  const s = nextStep({ waiting, stale, asked, hidden, quiet, busy: !asked && busy().length > 0 });
  updateReady.value = waiting || stale;
  // Waiting for the page to be idle (a send on its way, a menu open, a hand on it), or for skipWaiting
  // (including unlessSeen while another window is finishing hiding) to take effect: look again now and then.
  if (s === 'offer' || s === 'apply') idleCheck ??= setInterval(step, 2000);
  else if (idleCheck) (clearInterval(idleCheck), (idleCheck = undefined));
  if (s === 'apply') {
    // From the bar or in sight, at once: the other windows of the app take it by the same rule once they are idle.
    // Out of sight, only if no other window of the app is in sight either (sw.js), so none is left on the old build
    // while it is in use; that window lets it in once it is idle itself.
    registration?.waiting?.postMessage(asked || !hidden ? 'skipWaiting' : { t: 'skipWaiting', unlessSeen: true });
  } else if (s === 'reload' && !reloading) {
    reloading = true;
    location.reload();
  }
}

function watch(reg: ServiceWorkerRegistration) {
  step();
  reg.installing?.addEventListener('statechange', step);
  reg.addEventListener('updatefound', () => {
    reg.installing?.addEventListener('statechange', step);
  });
  document.addEventListener('visibilitychange', step);
  const touch = () => (touched = performance.now());
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove'])
    window.addEventListener(type, touch, { capture: true, passive: true });
}

export function registerServiceWorker() {
  if (!import.meta.env.PROD || !serviceWorkerSupported()) return;
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first install claims this page, and nothing about the page is stale; every later swap is a new build. This
    // page reloads once it is idle (update.ts), or at once if it asked; meanwhile it offers the bar.
    if (!controlled) return void (controlled = true);
    stale = true;
    step();
  });
  // A stale page asking for a part of the app it has not loaded yet (the call, the live view, the emoji list) may
  // find that the new build no longer has it: say so rather than fail without a word.
  window.addEventListener('vite:preloadError', () => {
    if (!stale) return;
    updateReady.value = true;
    toast({ kind: 'info', title: 'A new version is ready', body: 'This part of the app changed with it. Tap the bar at the top to reload.' });
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.t === 'open') {
      noteOpen(e.data.hash);
      go(parseHash(e.data.hash), false);
    }
  });
  // Each time the hub's data is in, the worker hears which accounts there are: pictures kept for one that left go.
  new PerformanceObserver((list) => {
    if (list.getEntriesByName('dither:fresh').length) navigator.serviceWorker.controller?.postMessage({ t: 'keepAccounts', ids: [...db.accounts.keys()] });
  }).observe({ type: 'mark', buffered: true });
  let pendingCheck = false;
  let last = 0;
  const check = (force: boolean) => {
    if (!registration) {
      if (force) pendingCheck = true;
      return;
    }
    if (!navigator.onLine || (!force && Date.now() - last < 10 * 60_000)) return;
    last = Date.now();
    registration.update().catch(() => {});
  };
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check(false));
  window.addEventListener('dither:reconnected', () => check(true));
  window.addEventListener('dither:webbuild', () => check(true));
  navigator.serviceWorker
    .register('/sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      registration = reg;
      watch(reg);
      if (pendingCheck) {
        pendingCheck = false;
        check(true);
      }
      setInterval(() => check(true), 3_600_000);
      // Off the startup path: the first paint should not share the link with sw.js.
      setTimeout(() => check(true), 3000);
    })
    .catch((e) => console.warn('service worker registration failed', e));
}
