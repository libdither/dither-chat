/**
 * When a new build may replace the page (pwa.ts), as pure decisions, so they can be tested without a browser.
 *
 * A new build goes in by itself once nothing would be lost: no text typed, no call, nothing open, no old message jumped
 * to or scrolled back to, nothing sending (busyReasons), and, while the page is in sight, no touch, click, key or wheel for a few seconds,
 * so it never reloads under your hand. Until then the bar offers it, and a tap on the bar takes it at once. That holds
 * for every tab: a tab that another one updated reloads by the same rule.
 */

export interface UpdateState {
  /** A new worker is installed and waiting to take over (registration.waiting). */
  waiting: boolean;
  /** A new worker already controls this page, which still runs the old build (another tab let it in). */
  stale: boolean;
  /** You tapped the bar in this page. */
  asked: boolean;
  /** Out of sight: the app is in the background, or the tab is not shown. */
  hidden: boolean;
  /** In sight, but untouched for a while (QUIET_MS): no touch, click, key or wheel. */
  quiet: boolean;
  /** Something a reload would lose (busyReasons). */
  busy: boolean;
}

/** How long a page in sight must go untouched before a new build replaces it. */
export const QUIET_MS = 4000;

type UpdateStep =
  /** Ask the waiting worker to take over (sw.js 'skipWaiting'); the controller change comes next. */
  | 'apply'
  /** Load the page again: the worker in control already serves the new build. */
  | 'reload'
  /** Show the bar, and wait for a tap, or for the page to be idle. */
  | 'offer'
  | 'none';

export function nextStep(s: UpdateState): UpdateStep {
  if (!s.waiting && !s.stale) return 'none';
  if (s.asked || ((s.hidden || s.quiet) && !s.busy)) return s.stale ? 'reload' : 'apply';
  return 'offer';
}

export interface BusyInput {
  /** Text in a text box: a half-written message, note or key. */
  typed: boolean;
  /** A call on this device. */
  call: boolean;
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

/** What a reload would lose now, in words; nothing means it may reload. */
export function busyReasons(b: BusyInput): string[] {
  const out: string[] = [];
  if (b.typed) out.push('text typed');
  if (b.call) out.push('a call');
  if (b.verifying) out.push('a device verification');
  if (b.layers > 0 || b.menus > 0) out.push('something open');
  if (b.detached) out.push('an older message on screen');
  if (b.scrolledUp) out.push('reading back');
  if (b.sending > 0) out.push('a message sending');
  return out;
}
