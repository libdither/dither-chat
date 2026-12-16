/**
 * Reconnection policy and gradual disconnect escalation (docs/sync.md): pure, deterministic rules so every threshold,
 * wake race, hedged connect, interaction cooldown, and backoff curve is tested without a browser
 * (test/reconnect.test.ts).
 */

/** Gradual visual state while the live socket is not connected (and the hub is not restarting). */
export type LinkPhase = 'quiet' | 'connecting' | 'slow' | 'offline';

/** Why the app is checking or nudging its live connection. */
export type NudgeReason = 'heartbeat' | 'wake' | 'network' | 'interact' | 'action' | 'manual';

export type SocketState = 'none' | 'connecting' | 'open' | 'closing' | 'closed';

/** 0–1.5 s: silent; 1.5–6 s: calm connecting; 6–12 s: warming slow; 12 s+: offline. */
export const CONNECTING_AFTER_MS = 1500;
export const SLOW_AFTER_MS = 6000;
export const OFFLINE_AFTER_MS = 12_000;
/** A queued send surfaces calm "Connecting" sooner, while still skipping sub-half-second blips. */
export const QUEUED_CONNECTING_AFTER_MS = 500;
/** When the OS itself reports offline (navigator.onLine === false), keep brief handoff grace then escalate sooner. */
export const NAV_OFFLINE_SLOW_MS = 2000;
export const NAV_OFFLINE_AFTER_MS = 4000;

export const INITIAL_BACKOFF_MS = 500;
/** Cap automatic backoff short while the user is looking so the app recovers on its own without Retry clicks. */
export const VISIBLE_BACKOFF_MAX_MS = 5000;
export const HIDDEN_BACKOFF_MAX_MS = 30_000;

/** A CONNECTING socket that lingers triggers an HTTP /api/health probe (to avoid RFC 6455 CONNECTING serialization) and a hard timeout. */
export const CONNECT_PROBE_MIN_MS = 1800;
export const CONNECT_PROBE_MAX_MS = 3500;
export const CONNECT_PROBE_DEFAULT_MS = 2500;
export const CONNECT_TIMEOUT_MS = 7000;

/** Near or past the hub's 120 s idle timeout: race a replacement socket immediately on wake. */
export const HUB_IDLE_AWAY_MS = 110_000;
export const WAKE_AWAY_MS = 5000;

/** Passive interaction guardrails: avoid retry storms while genuinely offline and extra pings during active use. */
export const INTERACT_STALE_HEARD_MS = 10_000;
export const INTERACT_PING_COOLDOWN_MS = 5000;
export const INTERACT_RECONNECT_COOLDOWN_MS = 2000;
export const NAV_OFFLINE_INTERACT_COOLDOWN_MS = 4000;
export const ACTION_RECONNECT_COOLDOWN_MS = 800;

export interface LinkPhaseInput {
  now: number;
  connected: boolean;
  restarting: boolean;
  /** When the disconnect was first seen while visible (resets on returning to the app). */
  visibleDownSince: number | null;
  hasQueuedSend: boolean;
  navigatorOffline: boolean;
}

/** Current gradual visual phase for the hub link. */
export function linkPhaseAt(s: LinkPhaseInput): LinkPhase {
  if (s.connected || s.restarting || s.visibleDownSince === null) return 'quiet';
  const elapsed = Math.max(0, s.now - s.visibleDownSince);
  const slowAt = s.navigatorOffline ? NAV_OFFLINE_SLOW_MS : SLOW_AFTER_MS;
  const offlineAt = s.navigatorOffline ? NAV_OFFLINE_AFTER_MS : OFFLINE_AFTER_MS;
  if (elapsed >= offlineAt) return 'offline';
  if (elapsed >= slowAt) return 'slow';
  const connectAt = s.hasQueuedSend ? QUEUED_CONNECTING_AFTER_MS : CONNECTING_AFTER_MS;
  if (elapsed >= connectAt) return 'connecting';
  return 'quiet';
}

/** Milliseconds until `linkPhaseAt` changes to the next phase, or null if no timer is needed. */
export function nextPhaseDelayMs(s: LinkPhaseInput): number | null {
  if (s.connected || s.restarting || s.visibleDownSince === null) return null;
  const elapsed = Math.max(0, s.now - s.visibleDownSince);
  const slowAt = s.navigatorOffline ? NAV_OFFLINE_SLOW_MS : SLOW_AFTER_MS;
  const offlineAt = s.navigatorOffline ? NAV_OFFLINE_AFTER_MS : OFFLINE_AFTER_MS;
  const connectAt = s.hasQueuedSend ? QUEUED_CONNECTING_AFTER_MS : CONNECTING_AFTER_MS;
  if (elapsed < connectAt) return connectAt - elapsed;
  if (elapsed < slowAt) return slowAt - elapsed;
  if (elapsed < offlineAt) return offlineAt - elapsed;
  return null;
}

/** Next backoff delay after a dropped/failed socket attempt. */
export function nextBackoffMs(prevMs: number, o: { restarting: boolean; visible: boolean }): number {
  if (o.restarting) return 1000;
  const cap = o.visible ? VISIBLE_BACKOFF_MAX_MS : HIDDEN_BACKOFF_MAX_MS;
  return Math.min(Math.max(INITIAL_BACKOFF_MS, prevMs) * 2, cap);
}

/** Delay before probing /api/health while a CONNECTING socket is still pending. */
export function connectProbeDelayMs(openMs: number): number {
  if (openMs <= 0) return CONNECT_PROBE_DEFAULT_MS;
  return Math.max(CONNECT_PROBE_MIN_MS, Math.min(CONNECT_PROBE_MAX_MS, openMs * 4));
}

export interface NudgeInput {
  now: number;
  reason: NudgeReason;
  socket: SocketState;
  connectStartedAt: number;
  /** When a stale CONNECTING socket was last replaced (0 if none), to avoid livelocking slow handshakes. */
  lastConnectReplaceAt: number;
  lastAttemptAt: number;
  hasRetryTimer: boolean;
  raceStartedAt: number;
  lastHeardAt: number;
  lastPingAt: number;
  pongPending: boolean;
  awayMs: number;
  navigatorOffline: boolean;
  heartbeatPongWaitMs: number;
}

type NudgePlan =
  | { kind: 'noop' }
  | { kind: 'connect'; resetBackoff: boolean; dropExisting: boolean }
  | { kind: 'schedule'; waitMs: number; resetBackoff: boolean }
  | { kind: 'ping'; pongWaitMs: number }
  | { kind: 'race_now'; restart: boolean };

/** Decide what a wake, network change, user interaction, app action, or heartbeat should do to the socket. */
export function planNudge(s: NudgeInput): NudgePlan {
  const { now, reason, socket } = s;

  if (socket === 'none' || socket === 'closed' || socket === 'closing') {
    const dropExisting = socket === 'closing';
    if (reason === 'manual' || reason === 'wake' || reason === 'network') {
      return { kind: 'connect', resetBackoff: true, dropExisting };
    }
    if (reason === 'action') {
      const wait = ACTION_RECONNECT_COOLDOWN_MS - Math.max(0, now - s.lastAttemptAt);
      if (wait <= 0) return { kind: 'connect', resetBackoff: true, dropExisting };
      return { kind: 'schedule', waitMs: wait, resetBackoff: true };
    }
    if (reason === 'interact') {
      const cd = s.navigatorOffline ? NAV_OFFLINE_INTERACT_COOLDOWN_MS : INTERACT_RECONNECT_COOLDOWN_MS;
      if (now - s.lastAttemptAt >= cd) return { kind: 'connect', resetBackoff: true, dropExisting };
      return { kind: 'noop' };
    }
    return s.hasRetryTimer ? { kind: 'noop' } : { kind: 'connect', resetBackoff: false, dropExisting };
  }

  if (socket === 'connecting') {
    if (reason === 'manual') return { kind: 'connect', resetBackoff: true, dropExisting: true };
    if (reason === 'heartbeat') return { kind: 'noop' };
    // RFC 6455 §4.1 serializes CONNECTING WebSockets to the same host, so unblocking a hung handshake requires closing
    // it before opening a replacement. Gate by age and replace cooldown so slow-but-healthy links are never livelocked.
    const age = Math.max(0, now - s.connectStartedAt);
    const sinceReplace = s.lastConnectReplaceAt > 0 ? Math.max(0, now - s.lastConnectReplaceAt) : Infinity;
    if (reason === 'network') {
      if (age >= 250 && sinceReplace >= 1000) return { kind: 'connect', resetBackoff: true, dropExisting: true };
      return { kind: 'noop' };
    }
    if (reason === 'wake') {
      if (age >= 500 && sinceReplace >= 1500) return { kind: 'connect', resetBackoff: true, dropExisting: true };
      return { kind: 'noop' };
    }
    if (age >= 2000 && sinceReplace >= 3000) return { kind: 'connect', resetBackoff: true, dropExisting: true };
    return { kind: 'noop' };
  }

  // socket === 'open'
  if (s.raceStartedAt > 0) {
    if (reason === 'manual') return { kind: 'connect', resetBackoff: true, dropExisting: true };
    if ((reason === 'network' || reason === 'wake') && now - s.raceStartedAt >= 400) {
      return { kind: 'race_now', restart: true };
    }
    return { kind: 'noop' };
  }

  if (reason === 'manual') return { kind: 'ping', pongWaitMs: 600 };
  if (reason === 'network') return { kind: 'ping', pongWaitMs: 400 };
  if (reason === 'wake') {
    if (s.awayMs >= HUB_IDLE_AWAY_MS) return { kind: 'race_now', restart: false };
    if (s.awayMs >= WAKE_AWAY_MS) return { kind: 'ping', pongWaitMs: 600 };
    if (s.pongPending && now - s.lastPingAt < 800) return { kind: 'noop' };
    return { kind: 'ping', pongWaitMs: 1200 };
  }
  if (reason === 'action') {
    if (s.pongPending && now - s.lastPingAt < 800) return { kind: 'noop' };
    return { kind: 'ping', pongWaitMs: 600 };
  }
  if (reason === 'interact') {
    if (s.pongPending) return { kind: 'noop' };
    if (now - s.lastHeardAt >= INTERACT_STALE_HEARD_MS && now - s.lastPingAt >= INTERACT_PING_COOLDOWN_MS) {
      return { kind: 'ping', pongWaitMs: 1500 };
    }
    return { kind: 'noop' };
  }
  if (s.pongPending) return { kind: 'noop' };
  return { kind: 'ping', pongWaitMs: s.heartbeatPongWaitMs };
}
