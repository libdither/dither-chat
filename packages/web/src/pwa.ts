/**
 * Service worker lifecycle: register it, notice new builds, time switches, and swap to them.
 *
 * The shell comes from the worker's cache (sw.js), so a new build never shows up by itself, and an installed
 * PWA rarely navigates, so the browser's own update check rarely runs. We ask shortly after every start, on
 * every return to the app, every reconnect to the hub (a restart often brings a new build), and hourly.
 *
 * A new build goes in by itself only when past foreground switches on this device have taken under 2 s (update.ts),
 * nothing would be interrupted or lost, the hub is reachable, and the page is hidden or untouched for a few seconds.
 * Otherwise it waits quietly in the same slots as the offline indicator until the user asks to switch.
 */
import type { ToWorker, FromWorker } from './worker/messages.ts';
import { signal } from '@preact/signals';
import { noteOpen } from './activity.ts';
import { activeCall } from './callState.ts';
import { isPlayingMedia } from './nowplaying.ts';
import { layerCount } from './phone.ts';
import { hasRingingCall } from './ringing.ts';
import { connected, db, linkPhase, openFromNotification, pending, restarting, toast, unreachable } from './state.ts';
import {
  busyReasons,
  nextStep,
  QUIET_MS,
  recordSwitchTime,
  stallAfterMs,
  SWITCH_HISTORY_KEY,
  SWITCH_MAX_MS,
  SWITCH_PENDING_KEY,
  UPDATE_DONE_MS,
  usualSwitchMs,
  type BusyInput,
  type SwitchPending,
  type UpdatePhase,
} from './update.ts';
import { activeUploadCount } from './upload.ts';

interface UpdateUiState {
  phase: UpdatePhase;
  /** Median foreground switch duration (ms) from past switches on this device, or null before the first. */
  usualMs: number | null;
  /** Wall-clock start (Date.now) of the switch currently under way, or null when not switching. */
  startedAt: number | null;
  /** True when activation has taken much longer than usual and "Reload anyway" should be offered. */
  stalled: boolean;
  /** Human reasons why an auto-switch is waiting right now (excluding the update popover itself). */
  waitReasons: string[];
  /** Whether a call is active on this device (for warning in the popover). */
  inCall: boolean;
  /** Whether an incoming call is currently ringing (for warning in the popover). */
  ringing: boolean;
  /** Measured duration (ms) of the switch that just completed, if it ran in the foreground. */
  lastDurationMs: number | null;
  /** Wall-clock time (Date.now) when the switch finished, for auto-clearing the completion note. */
  doneAt: number | null;
}

const APP_UPDATED_KEY = 'dither-chat:app-updated';

function readHistory(): number[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SWITCH_HISTORY_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
  } catch {
    return [];
  }
}

function writeHistory(xs: number[]) {
  try {
    localStorage.setItem(SWITCH_HISTORY_KEY, JSON.stringify(xs));
  } catch {}
}

function readPending(): SwitchPending | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SWITCH_PENDING_KEY) ?? 'null');
    if (!raw || typeof raw.startedAt !== 'number' || !Number.isFinite(raw.startedAt)) return null;
    return {
      startedAt: raw.startedAt,
      usualMs: typeof raw.usualMs === 'number' && Number.isFinite(raw.usualMs) ? raw.usualMs : null,
      foreground: raw.foreground === true,
    };
  } catch {
    return null;
  }
}

function writePending(p: SwitchPending) {
  try {
    sessionStorage.setItem(SWITCH_PENDING_KEY, JSON.stringify(p));
    sessionStorage.setItem(APP_UPDATED_KEY, '1');
  } catch {}
}

function clearPending() {
  try {
    sessionStorage.removeItem(SWITCH_PENDING_KEY);
  } catch {}
}

const emptyUi = (usualMs: number | null): UpdateUiState => ({
  phase: 'idle',
  usualMs,
  startedAt: null,
  stalled: false,
  waitReasons: [],
  inCall: false,
  ringing: false,
  lastDurationMs: null,
  doneAt: null,
});

/** True while a new build is waiting or actively switching (pauses non-essential background preloads). */
export const updateReady = signal(false);
/** Full UI state for the quiet update indicator, popover and inbox status line. */
export const updateUi = signal<UpdateUiState>(emptyUi(typeof localStorage !== 'undefined' ? usualSwitchMs(readHistory()) : null));

let registration: ServiceWorkerRegistration | null = null;
/** A newer worker controls this page, which still runs the old build. */
let stale = false;
/** The user asked to switch in this page. */
let asked = false;
let reloading = false;
/** The last touch, click, key or wheel on the page (not scroll: the chat scrolls itself as messages come). */
let touched = typeof performance !== 'undefined' ? performance.now() : 0;
/** Switch currently in flight before reload (wall-clock start + whether started in foreground). */
let switchStartedAt: number | null = null;
let switchForeground: boolean | null = null;
let isStalled = false;
let stallTimer: ReturnType<typeof setTimeout> | undefined;
let doneTimer: ReturnType<typeof setTimeout> | undefined;
/** Post-reload switch waiting for `dither:content` to record its end-to-end foreground duration. */
let recovering: SwitchPending | null = null;
/** Whether the update popover is open (excluded from display waitReasons while still pausing auto-switch). */
let updatePopoverOpen = false;

export function serviceWorkerSupported() {
  return 'serviceWorker' in navigator && window.isSecureContext;
}

function clearStallTimer() {
  if (stallTimer) (clearTimeout(stallTimer), (stallTimer = undefined));
}

function armStallTimer(usualMs: number | null) {
  if (stallTimer || isStalled) return;
  stallTimer = setTimeout(() => {
    stallTimer = undefined;
    if (reloading || updateUi.peek().phase !== 'activating') return;
    isStalled = true;
    // Retry skipWaiting once in case the worker was busy, while surfacing the manual reload fallback.
    registration?.waiting?.postMessage('skipWaiting' satisfies ToWorker);
    updateUi.value = { ...updateUi.peek(), stalled: true };
  }, stallAfterMs(usualMs));
}

/** Called early on page boot (main.tsx) so a reload from an update continues showing progress seamlessly. */
export function initUpdateRecovery(now = Date.now()) {
  const usualMs = usualSwitchMs(readHistory());
  const p = readPending();
  clearPending();
  if (p && now >= p.startedAt && now - p.startedAt <= SWITCH_MAX_MS) {
    recovering = p;
    updateUi.value = {
      ...emptyUi(p.usualMs ?? usualMs),
      phase: 'finishing',
      startedAt: p.startedAt,
    };
  } else {
    updateUi.value = emptyUi(usualMs);
  }
}

/**
 * Called once the new build's UI is usable (`dither:content`, main.tsx): records foreground switch duration on this
 * device and shows a brief completion state.
 */
export function finishUpdateSwitch(now = Date.now()) {
  if (!recovering) return;
  const p = recovering;
  recovering = null;
  const durationMs = Math.max(0, Math.round(now - p.startedAt));
  let history = readHistory();
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
  if (p.foreground && visible && durationMs <= SWITCH_MAX_MS) {
    history = recordSwitchTime(history, durationMs);
    writeHistory(history);
  }
  const usualMs = usualSwitchMs(history);
  // If another build already appeared during boot, keep showing it without clobbering.
  const cur = updateUi.peek();
  if (cur.phase === 'ready' || cur.phase === 'activating' || cur.phase === 'reloading') {
    updateUi.value = { ...cur, usualMs };
    return;
  }
  if (!p.foreground) {
    updateUi.value = emptyUi(usualMs);
    return;
  }
  updateUi.value = {
    ...emptyUi(usualMs),
    phase: 'done',
    lastDurationMs: durationMs,
    doneAt: now,
  };
  clearTimeout(doneTimer);
  doneTimer = setTimeout(() => {
    if (updateUi.peek().phase === 'done') updateUi.value = emptyUi(usualSwitchMs(readHistory()));
  }, UPDATE_DONE_MS);
}

/** Tell pwa.ts when the update popover opens or closes so it never lists itself as a wait reason. */
export function setUpdatePopoverOpen(open: boolean) {
  updatePopoverOpen = open;
  if (registration || stale) step();
}

/** Ask to switch to the new build now (from the popover or preload-error toast). Idempotent while switching. */
export function applyUpdate() {
  const phase = updateUi.peek().phase;
  if (reloading || phase === 'activating' || phase === 'reloading') return;
  asked = true;
  switchStartedAt = Date.now();
  switchForeground = document.visibilityState === 'visible';
  isStalled = false;
  const usualMs = usualSwitchMs(readHistory());
  writePending({ startedAt: switchStartedAt, usualMs, foreground: switchForeground });
  const waiting = !!registration?.waiting && !!navigator.serviceWorker.controller;
  if (!waiting && !stale) {
    // Fallback (e.g. vite:preloadError when no waiting worker is attached): reload directly with progress.
    reloading = true;
    updateUi.value = { ...emptyUi(usualMs), phase: 'reloading', startedAt: switchStartedAt };
    setTimeout(() => location.reload(), 0);
    return;
  }
  step();
}

/** Escape hatch when activation takes much longer than usual: reload directly. */
export function forceReload() {
  if (reloading) return;
  reloading = true;
  clearStallTimer();
  if (idleCheck) (clearInterval(idleCheck), (idleCheck = undefined));
  const usualMs = usualSwitchMs(readHistory());
  const startedAt = switchStartedAt ?? Date.now();
  writePending({ startedAt, usualMs, foreground: switchForeground ?? document.visibilityState === 'visible' });
  updateUi.value = { ...emptyUi(usualMs), phase: 'reloading', startedAt };
  setTimeout(() => location.reload(), 0);
}

/** What a reload would lose or interrupt now (update.ts). */
function busyInput(): BusyInput {
  const typed = [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea, input[type=text], input[type=password], input[type=search], input:not([type])')].some(
    (el) => el.value.trim() !== '' && !el.readOnly,
  );
  return {
    typed,
    call: !!activeCall.peek() || !!document.querySelector('[data-call-phase]'),
    ringing: hasRingingCall(),
    playing: isPlayingMedia(),
    uploading: activeUploadCount() > 0,
    verifying: !!document.querySelector('.verify-device'),
    layers: layerCount(),
    menus: document.querySelectorAll('.menu-anchor > .menu').length,
    detached: !!document.querySelector('.jump-latest[data-detached]'),
    // Half a screen or more up from the newest (column-reverse: scrollTop 0 there, negative above): a reload would put
    // you back at the bottom.
    scrolledUp: [...document.querySelectorAll<HTMLElement>('.timeline-scroll')].some((el) => el.clientHeight > 0 && Math.abs(el.scrollTop) > el.clientHeight / 2),
    sending: pending.peek().filter((p) => !p.failed).length,
  };
}

let idleCheck: ReturnType<typeof setInterval> | undefined;

/** Look at where things stand and take the next step, if there is one. */
function step() {
  const waiting = !!registration?.waiting && !!navigator.serviceWorker.controller;
  // Between skipWaiting() and controllerchange, registration.waiting drops to null as the worker enters `activating`.
  // Keep the active switch state alive across that handoff so the progress UI and popover never blink closed.
  const handingOff = switchStartedAt !== null && !reloading && (registration?.active?.state === 'activating' || updateUi.peek().phase === 'activating');
  const hasUpdate = waiting || stale || handingOff;
  const usualMs = usualSwitchMs(readHistory());
  if (!hasUpdate) {
    updateReady.value = false;
    clearStallTimer();
    if (idleCheck) (clearInterval(idleCheck), (idleCheck = undefined));
    const cur = updateUi.peek();
    if (cur.phase === 'ready' || cur.phase === 'activating' || cur.phase === 'reloading') {
      updateUi.value = emptyUi(usualMs);
    }
    return;
  }
  if (!waiting && !stale && handingOff) return;

  const hidden = document.visibilityState === 'hidden';
  const quiet = !hidden && performance.now() - touched >= QUIET_MS;
  const b = busyInput();
  const allReasons = busyReasons(b);
  const displayReasons = busyReasons({ ...b, layers: Math.max(0, b.layers - (updatePopoverOpen ? 1 : 0)) });
  const off = !!restarting.peek() || linkPhase.peek() !== 'quiet' || unreachable.peek() || (!connected.peek() && pending.peek().some((x) => x.queued));
  const s = nextStep({ waiting, stale, asked, hidden, quiet, busy: allReasons.length > 0, usualMs, offline: off });

  updateReady.value = true;
  // Waiting for the page to be idle or for skipWaiting (including unlessSeen while another window is finishing hiding)
  // to take effect: look again now and then.
  if (s === 'offer' || s === 'apply') idleCheck ??= setInterval(step, 2000);
  else if (idleCheck) (clearInterval(idleCheck), (idleCheck = undefined));

  if (s === 'offer') {
    clearStallTimer();
    isStalled = false;
    switchStartedAt = null;
    switchForeground = null;
    updateUi.value = {
      phase: 'ready',
      usualMs,
      startedAt: null,
      stalled: false,
      waitReasons: displayReasons,
      inCall: b.call,
      ringing: b.ringing,
      lastDurationMs: null,
      doneAt: null,
    };
  } else if (s === 'apply') {
    if (asked || !hidden) {
      if (switchStartedAt === null) {
        switchStartedAt = Date.now();
        switchForeground = !hidden;
        isStalled = false;
        writePending({ startedAt: switchStartedAt, usualMs, foreground: switchForeground });
      }
      armStallTimer(usualMs);
      updateUi.value = {
        phase: 'activating',
        usualMs,
        startedAt: switchStartedAt,
        stalled: isStalled,
        waitReasons: displayReasons,
        inCall: b.call,
        ringing: b.ringing,
        lastDurationMs: null,
        doneAt: null,
      };
      // From the popover or in sight, at once: the other windows take it by the same rule once they are idle.
      registration?.waiting?.postMessage('skipWaiting' satisfies ToWorker);
    } else {
      // Out of sight, only if no other window of the app is in sight either (sw.js), so none is left on the old build
      // while it is in use; that window lets it in once it is idle itself.
      updateUi.value = {
        phase: 'ready',
        usualMs,
        startedAt: null,
        stalled: false,
        waitReasons: displayReasons,
        inCall: b.call,
        ringing: b.ringing,
        lastDurationMs: null,
        doneAt: null,
      };
      registration?.waiting?.postMessage({ t: 'skipWaiting', unlessSeen: true } satisfies ToWorker);
    }
  } else if (s === 'reload' && !reloading) {
    reloading = true;
    clearStallTimer();
    if (idleCheck) (clearInterval(idleCheck), (idleCheck = undefined));
    const startedAt = switchStartedAt ?? Date.now();
    const foreground = switchForeground ?? !hidden;
    writePending({ startedAt, usualMs, foreground });
    updateUi.value = {
      phase: 'reloading',
      usualMs,
      startedAt,
      stalled: false,
      waitReasons: [],
      inCall: b.call,
      ringing: b.ringing,
      lastDurationMs: null,
      doneAt: null,
    };
    if (hidden) location.reload();
    else setTimeout(() => location.reload(), 0);
  }
}

function watch(reg: ServiceWorkerRegistration) {
  step();
  reg.installing?.addEventListener('statechange', step);
  reg.addEventListener('updatefound', () => {
    reg.installing?.addEventListener('statechange', step);
  });
  document.addEventListener('visibilitychange', step);
  window.addEventListener('storage', (e) => {
    if (e.key === SWITCH_HISTORY_KEY) step();
  });
  const touch = () => (touched = performance.now());
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove'])
    window.addEventListener(type, touch, { capture: true, passive: true });
}

let openListening = false;

/**
 * Listen for `{ t: 'open' }` messages from the service worker right at startup (main.tsx), before
 * `afterContent()` + `registerServiceWorker()`. A hidden tab that just reloaded (e.g. an automatic update)
 * pauses `requestAnimationFrame`, so deferring this listener behind `afterContent()` would drop notification
 * clicks sent to that tab.
 */
export function listenServiceWorkerOpen() {
  if (openListening || !import.meta.env.PROD || !serviceWorkerSupported()) return;
  openListening = true;
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent<FromWorker>) => {
    const data = e.data;
    if (data?.t === 'open' && typeof data.hash === 'string') {
      noteOpen(data.hash);
      openFromNotification(data.hash);
      if (data.call) void import('./call.ts').then((m) => m.answerNotification(data));
    }
  });
}

export function registerServiceWorker() {
  if (!import.meta.env.PROD || !serviceWorkerSupported()) return;
  listenServiceWorkerOpen();
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first install claims this page, and nothing about the page is stale; every later swap is a new build. This
    // page reloads once it is idle and fast enough (update.ts), or at once if it asked; meanwhile it shows the quiet indicator.
    if (!controlled) return void (controlled = true);
    stale = true;
    step();
  });
  // A page asking for a part of the app it has not loaded yet (the call, the live view, the emoji list) while a new
  // build is waiting or active may find that the hub no longer has the old chunk: say so rather than fail without a word.
  window.addEventListener('vite:preloadError', () => {
    if (stale || updateReady.peek() || !!registration?.waiting) {
      updateReady.value = true;
      toast({
        kind: 'info',
        title: 'A new version is ready',
        body: 'This part of the app changed with it.',
        action: applyUpdate,
        actionLabel: 'Switch now',
      });
      return;
    }
    if (navigator.onLine) check(true);
  });
  // Each time the hub's data is in, the worker hears which accounts there are: pictures kept for one that left go.
  new PerformanceObserver((list) => {
    if (list.getEntriesByName('dither:fresh').length) {
      navigator.serviceWorker.controller?.postMessage({ t: 'keepAccounts', ids: [...db.accounts.keys()] } satisfies ToWorker);
      void import('./storage.ts').then((m) => m.syncMediaBudget());
    }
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
