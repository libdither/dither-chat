/**
 * When a new build may replace the page (pwa.ts), how long switches usually take on this device, and the progress
 * curve shown while switching — all pure, so they can be tested without a browser.
 *
 * A new build goes in by itself only when past switches on this device have taken under AUTO_MAX_MS (2 s), nothing
 * would be lost (no call, incoming ring, playing media, active upload, typed text, open layer/menu, scrolled-back
 * timeline, device verification or pending send), the hub is reachable, and the page is either out of sight or
 * untouched for QUIET_MS. Before the first measured switch, or on devices where switches take 2 s or more, it waits
 * in the quiet status indicator so you can switch whenever you want.
 */

export interface UpdateState {
  /** A new worker is installed and waiting to take over (registration.waiting). */
  waiting: boolean;
  /** A new worker already controls this page, which still runs the old build (another tab let it in). */
  stale: boolean;
  /** You asked to switch in this page. */
  asked: boolean;
  /** Out of sight: the app is in the background, or the tab is not shown. */
  hidden: boolean;
  /** In sight, but untouched for a while (QUIET_MS): no touch, click, key or wheel. */
  quiet: boolean;
  /** Something a reload would interrupt or lose (busyReasons). */
  busy: boolean;
  /** Usual foreground switch duration on this device (ms), or null before any switch has been timed. */
  usualMs: number | null;
  /** Offline or hub restarting: do not auto-switch while disconnected. */
  offline?: boolean;
}

export type UpdatePhase = 'idle' | 'ready' | 'activating' | 'reloading' | 'finishing' | 'done';

export interface SwitchPending {
  /** Wall-clock start (Date.now) before skipWaiting / reload, carried across location.reload() in sessionStorage. */
  startedAt: number;
  /** Device median known when the switch began, for continuous progress across the reload. */
  usualMs: number | null;
  /** Started while visible: only foreground switches count toward the device's usual time. */
  foreground: boolean;
}

/** How long a page in sight must go untouched before a fast new build replaces it. */
export const QUIET_MS = 4000;
/** Only auto-switch when past foreground switches on this device typically finish strictly under this time. */
export const AUTO_MAX_MS = 2000;
/** localStorage key holding recent foreground switch durations (ms) on this device. */
export const SWITCH_HISTORY_KEY = 'dither-chat:update-switch-ms';
/** sessionStorage key carrying an in-progress switch across location.reload(). */
export const SWITCH_PENDING_KEY = 'dither-chat:update-switch';
/** How many recent foreground switches the usual duration is taken from. */
export const SWITCH_KEEP = 9;
/** Ignore outliers longer than this (e.g. a suspended machine or stalled reload). */
export const SWITCH_MAX_MS = 60_000;
/** Minimum wait during activation before offering the "Reload anyway" fallback. */
export const STALL_MIN_MS = 8_000;
/** How long the post-switch completion note stays visible. */
export const UPDATE_DONE_MS = 3200;

type UpdateStep =
  /** Ask the waiting worker to take over (sw.js 'skipWaiting'); the controller change comes next. */
  | 'apply'
  /** Load the page again: the worker in control already serves the new build. */
  | 'reload'
  /** Show the quiet update indicator and wait for a tap or for conditions to allow an auto-switch. */
  | 'offer'
  | 'none';

/** Whether this device may switch automatically right now (fast enough, not busy, and connected). */
export function canAutoSwitch(s: Pick<UpdateState, 'usualMs' | 'busy' | 'offline'>): boolean {
  return s.usualMs !== null && s.usualMs < AUTO_MAX_MS && !s.busy && !s.offline;
}

export function nextStep(s: UpdateState): UpdateStep {
  if (!s.waiting && !s.stale) return 'none';
  if (s.asked) return s.stale ? 'reload' : 'apply';
  if ((s.hidden || s.quiet) && canAutoSwitch(s)) return s.stale ? 'reload' : 'apply';
  return 'offer';
}

/** Append one measured foreground switch duration (ms), ignoring invalid values and extreme outliers. */
export function recordSwitchTime(history: readonly number[], durationMs: number): number[] {
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > SWITCH_MAX_MS) return [...history];
  return [...history, Math.round(durationMs)].slice(-SWITCH_KEEP);
}

/** Median of recorded foreground switch durations on this device, or null before the first measured switch. */
export function usualSwitchMs(history: readonly number[]): number | null {
  const valid = history.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= SWITCH_MAX_MS);
  if (!valid.length) return null;
  const s = [...valid].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** How long activation may wait before surfacing the "Reload anyway" escape hatch. */
export function stallAfterMs(usualMs: number | null): number {
  return Math.max(STALL_MIN_MS, usualMs !== null ? Math.round(usualMs * 2.5) : STALL_MIN_MS);
}

const fmtSeconds = (ms: number): string => {
  if (ms >= 10_000) return `${Math.round(ms / 1000)} s`;
  const s = Math.max(0.1, Math.round(ms / 100) / 10);
  return `${s % 1 === 0 ? s.toFixed(0) : s.toFixed(1)} s`;
};

/** Short human estimate from past experience ("~0.8 s", "~3.2 s"), or empty string when unknown. */
export function formatSwitchEta(ms: number | null): string {
  return ms === null ? '' : `~${fmtSeconds(ms)}`;
}

/** Exact measured duration of a finished switch ("0.8 s", "3.2 s"). */
export function formatSwitchTook(ms: number): string {
  return fmtSeconds(ms);
}

/**
 * Smooth, monotonic 0..1 progress estimate across the real switch phases:
 * activating (0.06..0.55) -> reloading (0.55..0.85) -> finishing (0.72..0.94) -> done (1).
 * Never claims 100% until actually done.
 */
export function switchProgress(elapsedMs: number, usualMs: number | null, phase: UpdatePhase): number {
  if (phase === 'idle' || phase === 'ready') return 0;
  if (phase === 'done') return 1;
  const base = Math.max(800, usualMs ?? 2000);
  const raw = 1 - Math.exp((-1.6 * Math.max(0, elapsedMs)) / base);
  if (phase === 'activating') return 0.06 + raw * 0.49;
  if (phase === 'reloading') return 0.55 + raw * 0.3;
  return 0.72 + raw * 0.22;
}

export interface BusyInput {
  /** Text in a text box: a half-written message, note or key. */
  typed: boolean;
  /** A call on this device. */
  call: boolean;
  /** An incoming call currently ringing on this device. */
  ringing: boolean;
  /** Audio or video currently playing on this device. */
  playing: boolean;
  /** Files currently packing or uploading to the hub. */
  uploading: boolean;
  /** A device verification on screen. */
  verifying: boolean;
  /** Open sheets, dialogs, menus, the picture viewer, the phone's details panel (phone.ts layers). */
  layers: number;
  /** Desktop menus, which are not layers. */
  menus: number;
  /** The conversation on screen is a window around an old message. */
  detached: boolean;
  /** A conversation on screen is scrolled up from its newest message: you are reading back. */
  scrolledUp: boolean;
  /** Messages not yet through to the hub: waiting for it, or on their way. */
  sending: number;
}

/** What a reload would lose or interrupt now, in words; nothing means it may reload. */
export function busyReasons(b: BusyInput): string[] {
  const out: string[] = [];
  if (b.call) out.push('a call');
  if (b.ringing) out.push('an incoming call');
  if (b.playing) out.push('media playing');
  if (b.uploading) out.push('an upload in progress');
  if (b.typed) out.push('text typed');
  if (b.verifying) out.push('a device verification');
  if (b.layers > 0 || b.menus > 0) out.push('something open');
  if (b.detached) out.push('an older message on screen');
  if (b.scrolledUp) out.push('reading back');
  if (b.sending > 0) out.push('a message sending');
  return out;
}
