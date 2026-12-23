/**
 * Reconnection policy and gradual disconnect escalation (reconnect.ts, docs/sync.md): pure clock-driven checks for
 * every gradual stage, backoff curve, hedged connect timing, wake race, and interaction cooldown.
 */
import { describe, expect, test } from 'bun:test';
import {
  ACTION_RECONNECT_COOLDOWN_MS,
  CONNECT_PROBE_DEFAULT_MS,
  CONNECT_PROBE_MAX_MS,
  CONNECT_PROBE_MIN_MS,
  CONNECTING_AFTER_MS,
  HIDDEN_BACKOFF_MAX_MS,
  HUB_IDLE_AWAY_MS,
  INITIAL_BACKOFF_MS,
  INTERACT_PING_COOLDOWN_MS,
  INTERACT_RECONNECT_COOLDOWN_MS,
  INTERACT_STALE_HEARD_MS,
  NAV_OFFLINE_AFTER_MS,
  NAV_OFFLINE_INTERACT_COOLDOWN_MS,
  NAV_OFFLINE_SLOW_MS,
  OFFLINE_AFTER_MS,
  QUEUED_CONNECTING_AFTER_MS,
  SLOW_AFTER_MS,
  VISIBLE_BACKOFF_MAX_MS,
  WAKE_AWAY_MS,
  connectProbeDelayMs,
  linkPhaseAt,
  nextBackoffMs,
  nextPhaseDelayMs,
  planNudge,
  type LinkPhaseInput,
  type NudgeInput,
} from '../src/reconnect.ts';

const T = 1_700_000_000_000;

const phaseBase: LinkPhaseInput = {
  now: T,
  connected: false,
  restarting: false,
  visibleDownSince: T,
  hasQueuedSend: false,
  navigatorOffline: false,
};

const nudgeBase: NudgeInput = {
  now: T,
  reason: 'wake',
  socket: 'closed',
  connectStartedAt: 0,
  lastConnectReplaceAt: 0,
  lastAttemptAt: 0,
  hasRetryTimer: true,
  raceStartedAt: 0,
  lastHeardAt: T - 1000,
  lastPingAt: 0,
  pongPending: false,
  awayMs: 0,
  navigatorOffline: false,
  heartbeatPongWaitMs: 3000,
};

describe('linkPhaseAt and nextPhaseDelayMs', () => {
  test('quiet while connected, restarting, or hidden', () => {
    expect(linkPhaseAt({ ...phaseBase, connected: true, now: T + 60_000 })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, connected: true, now: T + 60_000 })).toBeNull();
    expect(linkPhaseAt({ ...phaseBase, restarting: true, now: T + 60_000 })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, restarting: true, now: T + 60_000 })).toBeNull();
    expect(linkPhaseAt({ ...phaseBase, visibleDownSince: null, now: T + 60_000 })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, visibleDownSince: null, now: T + 60_000 })).toBeNull();
  });

  test('gradual progression: quiet -> connecting -> slow -> offline with exact timer delays', () => {
    expect(linkPhaseAt({ ...phaseBase, now: T })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, now: T })).toBe(CONNECTING_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, now: T + CONNECTING_AFTER_MS - 1 })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, now: T + CONNECTING_AFTER_MS - 1 })).toBe(1);

    expect(linkPhaseAt({ ...phaseBase, now: T + CONNECTING_AFTER_MS })).toBe('connecting');
    expect(nextPhaseDelayMs({ ...phaseBase, now: T + CONNECTING_AFTER_MS })).toBe(SLOW_AFTER_MS - CONNECTING_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, now: T + SLOW_AFTER_MS - 1 })).toBe('connecting');
    expect(linkPhaseAt({ ...phaseBase, now: T + SLOW_AFTER_MS })).toBe('slow');
    expect(nextPhaseDelayMs({ ...phaseBase, now: T + SLOW_AFTER_MS })).toBe(OFFLINE_AFTER_MS - SLOW_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, now: T + OFFLINE_AFTER_MS - 1 })).toBe('slow');
    expect(linkPhaseAt({ ...phaseBase, now: T + OFFLINE_AFTER_MS })).toBe('offline');
    expect(nextPhaseDelayMs({ ...phaseBase, now: T + OFFLINE_AFTER_MS })).toBeNull();
  });

  test('a queued send promotes to calm connecting after 500 ms without snapping straight to offline', () => {
    expect(linkPhaseAt({ ...phaseBase, hasQueuedSend: true, now: T })).toBe('quiet');
    expect(nextPhaseDelayMs({ ...phaseBase, hasQueuedSend: true, now: T })).toBe(QUEUED_CONNECTING_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, hasQueuedSend: true, now: T + QUEUED_CONNECTING_AFTER_MS - 1 })).toBe('quiet');
    expect(linkPhaseAt({ ...phaseBase, hasQueuedSend: true, now: T + QUEUED_CONNECTING_AFTER_MS })).toBe('connecting');
    expect(nextPhaseDelayMs({ ...phaseBase, hasQueuedSend: true, now: T + QUEUED_CONNECTING_AFTER_MS })).toBe(SLOW_AFTER_MS - QUEUED_CONNECTING_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, hasQueuedSend: true, now: T + SLOW_AFTER_MS })).toBe('slow');
    expect(linkPhaseAt({ ...phaseBase, hasQueuedSend: true, now: T + OFFLINE_AFTER_MS })).toBe('offline');
  });

  test('OS offline keeps brief handoff grace, then escalates faster to slow and offline', () => {
    expect(linkPhaseAt({ ...phaseBase, navigatorOffline: true, now: T + CONNECTING_AFTER_MS - 1 })).toBe('quiet');
    expect(linkPhaseAt({ ...phaseBase, navigatorOffline: true, now: T + CONNECTING_AFTER_MS })).toBe('connecting');
    expect(nextPhaseDelayMs({ ...phaseBase, navigatorOffline: true, now: T + CONNECTING_AFTER_MS })).toBe(NAV_OFFLINE_SLOW_MS - CONNECTING_AFTER_MS);

    expect(linkPhaseAt({ ...phaseBase, navigatorOffline: true, now: T + NAV_OFFLINE_SLOW_MS })).toBe('slow');
    expect(nextPhaseDelayMs({ ...phaseBase, navigatorOffline: true, now: T + NAV_OFFLINE_SLOW_MS })).toBe(NAV_OFFLINE_AFTER_MS - NAV_OFFLINE_SLOW_MS);

    expect(linkPhaseAt({ ...phaseBase, navigatorOffline: true, now: T + 3999 })).toBe('slow');
    expect(linkPhaseAt({ ...phaseBase, navigatorOffline: true, now: T + NAV_OFFLINE_AFTER_MS })).toBe('offline');
    expect(nextPhaseDelayMs({ ...phaseBase, navigatorOffline: true, now: T + NAV_OFFLINE_AFTER_MS })).toBeNull();
  });
});

describe('nextBackoffMs and connectProbeDelayMs', () => {
  test('caps automatic backoff short while visible, longer while hidden, and fixed at 1 s on restart', () => {
    let b = INITIAL_BACKOFF_MS;
    const vis: number[] = [];
    for (let i = 0; i < 6; i++) vis.push((b = nextBackoffMs(b, { restarting: false, visible: true })));
    expect(vis).toEqual([1000, 2000, 4000, VISIBLE_BACKOFF_MAX_MS, VISIBLE_BACKOFF_MAX_MS, VISIBLE_BACKOFF_MAX_MS]);

    b = INITIAL_BACKOFF_MS;
    const hid: number[] = [];
    for (let i = 0; i < 7; i++) hid.push((b = nextBackoffMs(b, { restarting: false, visible: false })));
    expect(hid).toEqual([1000, 2000, 4000, 8000, 16_000, HIDDEN_BACKOFF_MAX_MS, HIDDEN_BACKOFF_MAX_MS]);

    expect(nextBackoffMs(5000, { restarting: true, visible: true })).toBe(1000);
    expect(nextBackoffMs(30_000, { restarting: true, visible: false })).toBe(1000);
  });

  test('connectProbeDelayMs defaults cleanly and clamps to [min, max]', () => {
    expect(connectProbeDelayMs(0)).toBe(CONNECT_PROBE_DEFAULT_MS);
    expect(connectProbeDelayMs(100)).toBe(CONNECT_PROBE_MIN_MS);
    expect(connectProbeDelayMs(600)).toBe(2400);
    expect(connectProbeDelayMs(2000)).toBe(CONNECT_PROBE_MAX_MS);
  });
});

describe('planNudge', () => {
  test('closed/none/closing sockets: wake, network, manual connect immediately; closing is retired', () => {
    expect(planNudge({ ...nudgeBase, socket: 'none', reason: 'wake' })).toEqual({ kind: 'connect', resetBackoff: true, dropExisting: false });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'network' })).toEqual({ kind: 'connect', resetBackoff: true, dropExisting: false });
    expect(planNudge({ ...nudgeBase, socket: 'closing', reason: 'wake' })).toEqual({ kind: 'connect', resetBackoff: true, dropExisting: true });
    expect(planNudge({ ...nudgeBase, socket: 'closing', reason: 'manual' })).toEqual({ kind: 'connect', resetBackoff: true, dropExisting: true });
  });

  test('closed socket: action and interact honor cooldowns without hammering', () => {
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'action', lastAttemptAt: T - ACTION_RECONNECT_COOLDOWN_MS })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: false,
    });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'action', lastAttemptAt: T - 300 })).toEqual({
      kind: 'schedule',
      waitMs: ACTION_RECONNECT_COOLDOWN_MS - 300,
      resetBackoff: true,
    });

    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'interact', lastAttemptAt: T - 500 })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'interact', lastAttemptAt: T - INTERACT_RECONNECT_COOLDOWN_MS })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: false,
    });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'interact', navigatorOffline: true, lastAttemptAt: T - INTERACT_RECONNECT_COOLDOWN_MS })).toEqual({
      kind: 'noop',
    });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'interact', navigatorOffline: true, lastAttemptAt: T - NAV_OFFLINE_INTERACT_COOLDOWN_MS })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: false,
    });

    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'heartbeat', hasRetryTimer: true })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'closed', reason: 'heartbeat', hasRetryTimer: false })).toEqual({
      kind: 'connect',
      resetBackoff: false,
      dropExisting: false,
    });
  });

  test('connecting socket: manual drops it; wake/network/interact replace only once stale and outside replace cooldown', () => {
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 50, reason: 'manual' })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 100, reason: 'network' })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 300, reason: 'network' })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 2000, lastConnectReplaceAt: T - 500, reason: 'network' })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 2000, lastConnectReplaceAt: T - 1100, reason: 'network' })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });

    // Duplicate visibilitychange + focus within 500 ms does not interrupt the handshake.
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 200, reason: 'wake' })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 600, reason: 'wake' })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });

    // Passive interaction leaves fresh handshakes alone (< 2000 ms) and honors 3 s replace cooldown.
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 1500, reason: 'interact' })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 2100, reason: 'interact' })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 2100, lastConnectReplaceAt: T - 2000, reason: 'interact' })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'connecting', connectStartedAt: T - 5000, reason: 'heartbeat' })).toEqual({ kind: 'noop' });
  });

  test('open socket: fast wake races, network probes, idle interaction pings, and stale-race restart', () => {
    // Away past hub's idle window: immediate parallel race (while still pinging old).
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', awayMs: HUB_IDLE_AWAY_MS })).toEqual({
      kind: 'race_now',
      restart: false,
    });
    // Shorter background return: fast 600 ms pong grace before racing.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', awayMs: WAKE_AWAY_MS })).toEqual({
      kind: 'ping',
      pongWaitMs: 600,
    });
    // Focus without backgrounding: 1200 ms grace, deduped if a ping was just sent.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', awayMs: 0 })).toEqual({
      kind: 'ping',
      pongWaitMs: 1200,
    });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', awayMs: 0, pongPending: true, lastPingAt: T - 200 })).toEqual({ kind: 'noop' });
    // Network change: 400 ms grace.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'network' })).toEqual({ kind: 'ping', pongWaitMs: 400 });
    // Failed action / API call: 600 ms grace.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'action' })).toEqual({ kind: 'ping', pongWaitMs: 600 });

    // Passive interaction on open socket: silent while recently heard, pings once idle >= 10 s.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'interact', lastHeardAt: T - 2000 })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'interact', lastHeardAt: T - INTERACT_STALE_HEARD_MS, lastPingAt: T - INTERACT_PING_COOLDOWN_MS })).toEqual({
      kind: 'ping',
      pongWaitMs: 1500,
    });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'interact', lastHeardAt: T - INTERACT_STALE_HEARD_MS, lastPingAt: T - 1000 })).toEqual({ kind: 'noop' });

    // Heartbeat uses full PONG_WAIT (3000 ms).
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'heartbeat' })).toEqual({ kind: 'ping', pongWaitMs: 3000 });

    // Pre-sleep stale race is restarted on wake/network after 400 ms; fresh race is left alone.
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', raceStartedAt: T - 100 })).toEqual({ kind: 'noop' });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'wake', raceStartedAt: T - 500 })).toEqual({ kind: 'race_now', restart: true });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'network', raceStartedAt: T - 500 })).toEqual({ kind: 'race_now', restart: true });
    expect(planNudge({ ...nudgeBase, socket: 'open', reason: 'manual', raceStartedAt: T - 100 })).toEqual({
      kind: 'connect',
      resetBackoff: true,
      dropExisting: true,
    });
  });
});
