/**
 * Whether someone is at this computer (docs/notifications.md, "Elsewhere"): active in the page, visible on screen
 * (even unfocused, e.g. tiled or on another monitor), within a short grace window after hiding the tab, or reported
 * active & unlocked by Chromium's optional IdleDetector API (`osidle.ts`, loaded lazily on desktop Chromium only).
 */
import { signal } from '@preact/signals';

/** How long a hidden desktop tab still counts as present without OS idle detection (switching tabs to e.g. a login form). */
export const HIDDEN_GRACE_MS = 10 * 60_000;

type OsIdleState = { user: 'active' | 'idle' | null; screen: 'locked' | 'unlocked' | null };
export type OsIdleStatus = 'unsupported' | 'prompt' | 'granted' | 'denied' | 'error';

interface DeskPresenceInput {
  phone: boolean;
  active: boolean;
  visible: boolean;
  now: number;
  /** Last time the desktop tab was visible (0 if loaded hidden and never shown). */
  lastSeenAt: number;
  /** Live state from Chromium IdleDetector when running, else null. */
  osIdle: OsIdleState | null;
}

/** Pure desktop presence rule (also unit tested directly). */
export function isDeskPresent(s: DeskPresenceInput): boolean {
  if (s.phone) return s.active;
  if (s.osIdle) {
    if (s.osIdle.screen === 'locked') return false;
    if (s.osIdle.user === 'active' && s.osIdle.screen === 'unlocked') return true;
    if (s.osIdle.user === 'idle') return false;
  }
  if (s.active || s.visible) return true;
  return s.lastSeenAt > 0 && s.now - s.lastSeenAt < HIDDEN_GRACE_MS;
}

export const osIdleStatus = signal<OsIdleStatus>('unsupported');

let lastSeenAt = 0;
let wasVisible = false;
let osIdle: OsIdleState | null = null;
let onChangeCb: (() => void) | null = null;

export function setOsIdle(state: OsIdleState | null) {
  osIdle = state;
  onChangeCb?.();
}

/**
 * Current desktop presence for `ClientWatching.present`. Tracks `visible -> hidden` transitions so switching to another
 * tab starts the grace window from the moment this tab left view, while a restored background tab never shown stays 0.
 */
export function deskPresent(active: boolean, phone: boolean, now = Date.now()): boolean {
  const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
  if (visible) {
    lastSeenAt = now;
    wasVisible = true;
  } else if (wasVisible) {
    lastSeenAt = now;
    wasVisible = false;
  }
  return isDeskPresent({ phone, active, visible, now, lastSeenAt, osIdle });
}

/** Wires optional OS idle detection lazily on desktop browsers that support `IdleDetector`. */
export function startDeskPresence(phone: boolean, onChange: () => void) {
  onChangeCb = onChange;
  const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
  wasVisible = visible;
  lastSeenAt = visible ? Date.now() : 0;
  osIdle = null;
  if (phone || typeof window === 'undefined' || !window.isSecureContext || !('IdleDetector' in window)) {
    osIdleStatus.value = 'unsupported';
    return;
  }
  void import('./osidle.ts').then((m) => m.initOsIdle());
}
