import { afterEach, describe, expect, test } from 'bun:test';
import { deskPresent, HIDDEN_GRACE_MS, isDeskPresent, osIdleStatus, startDeskPresence } from '../src/deskpresence.ts';
import { enableOsIdle, initOsIdle, OS_IDLE_THRESHOLD_MS } from '../src/osidle.ts';

describe('isDeskPresent', () => {
  const base = { phone: false, active: false, visible: false, now: 1_000_000, lastSeenAt: 0, osIdle: null };

  test('phones only count while actively in use', () => {
    expect(isDeskPresent({ ...base, phone: true, active: true })).toBe(true);
    expect(isDeskPresent({ ...base, phone: true, active: false, visible: true, lastSeenAt: base.now - 1000, osIdle: { user: 'active', screen: 'unlocked' } })).toBe(false);
  });

  test('desktop visible unfocused counts as present', () => {
    expect(isDeskPresent({ ...base, active: false, visible: true })).toBe(true);
    expect(isDeskPresent({ ...base, active: true, visible: false })).toBe(true);
  });

  test('hidden desktop tab stays present during the post-hide grace window, then clears', () => {
    expect(isDeskPresent({ ...base, lastSeenAt: 0 })).toBe(false);
    expect(isDeskPresent({ ...base, lastSeenAt: base.now - 1000 })).toBe(true);
    expect(isDeskPresent({ ...base, lastSeenAt: base.now - HIDDEN_GRACE_MS + 1 })).toBe(true);
    expect(isDeskPresent({ ...base, lastSeenAt: base.now - HIDDEN_GRACE_MS })).toBe(false);
  });

  test('OS idle detector overrides visibility and grace when reporting active/idle/locked', () => {
    // Active & unlocked in another app long after hiding this tab: still present.
    expect(isDeskPresent({ ...base, lastSeenAt: base.now - 3 * 3_600_000, osIdle: { user: 'active', screen: 'unlocked' } })).toBe(true);
    // Locked screen clears presence even if the tab is still marked visible/active.
    expect(isDeskPresent({ ...base, active: true, visible: true, osIdle: { user: 'active', screen: 'locked' } })).toBe(false);
    // Idle user clears presence even if the tab was left visible on screen.
    expect(isDeskPresent({ ...base, visible: true, lastSeenAt: base.now - 1000, osIdle: { user: 'idle', screen: 'unlocked' } })).toBe(false);
    // Uninitialized detector falls back to visibility/grace.
    expect(isDeskPresent({ ...base, visible: true, osIdle: { user: null, screen: null } })).toBe(true);
    expect(isDeskPresent({ ...base, lastSeenAt: 0, osIdle: { user: null, screen: null } })).toBe(false);
  });
});

describe('deskpresence browser wiring', () => {
  const origWindow = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origNav = (globalThis as any).navigator;

  afterEach(() => {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDoc;
    (globalThis as any).navigator = origNav;
  });

  test('tracks visible -> hidden grace window and leaves never-shown background tabs non-present', () => {
    let vis: 'visible' | 'hidden' = 'hidden';
    (globalThis as any).document = { get visibilityState() { return vis; } };
    (globalThis as any).window = { isSecureContext: true };
    (globalThis as any).navigator = {};
    startDeskPresence(false, () => {});
    expect(osIdleStatus.value).toBe('unsupported');
    expect(deskPresent(false, false, 10_000)).toBe(false);

    vis = 'visible';
    expect(deskPresent(false, false, 20_000)).toBe(true);
    // Switched to another tab (e.g. a login page): stays present for HIDDEN_GRACE_MS.
    vis = 'hidden';
    expect(deskPresent(false, false, 25_000)).toBe(true);
    expect(deskPresent(false, false, 25_000 + HIDDEN_GRACE_MS - 1)).toBe(true);
    expect(deskPresent(false, false, 25_000 + HIDDEN_GRACE_MS)).toBe(false);
  });

  test('IdleDetector requests permission on demand and reacts to active/idle/locked changes', async () => {
    let vis: 'visible' | 'hidden' = 'hidden';
    let permState: 'prompt' | 'granted' | 'denied' = 'prompt';
    let requestResult: 'granted' | 'denied' = 'granted';
    let startedThreshold = 0;
    let instance: FakeIdleDetector | null = null;

    class FakeIdleDetector extends EventTarget {
      userState: 'active' | 'idle' | null = 'active';
      screenState: 'locked' | 'unlocked' | null = 'unlocked';
      async start(opts?: { threshold?: number; signal?: AbortSignal }) {
        startedThreshold = opts?.threshold ?? 0;
        instance = this;
      }
      static async requestPermission() {
        return requestResult;
      }
    }

    (globalThis as any).document = { get visibilityState() { return vis; } };
    (globalThis as any).window = { isSecureContext: true, IdleDetector: FakeIdleDetector };
    (globalThis as any).navigator = {
      permissions: {
        query: async () => ({
          get state() { return permState; },
          onchange: null as null | (() => void),
        }),
      },
    };

    let changes = 0;
    startDeskPresence(false, () => changes++);
    initOsIdle();
    await Promise.resolve();
    expect(osIdleStatus.value).toBe('prompt');
    expect(deskPresent(false, false, 10_000)).toBe(false);

    // User clicks "Detect activity in other apps".
    expect(await enableOsIdle()).toBe('granted');
    expect(osIdleStatus.value).toBe('granted');
    expect(startedThreshold).toBe(OS_IDLE_THRESHOLD_MS);
    expect(deskPresent(false, false, 10_000)).toBe(true);

    // Screen locks: presence clears immediately and notifies watcher.
    const before = changes;
    instance!.screenState = 'locked';
    instance!.dispatchEvent(new Event('change'));
    expect(changes).toBeGreaterThan(before);
    expect(deskPresent(false, false, 10_500)).toBe(false);

    // Screen unlocks while user active: presence returns even in a hidden tab.
    instance!.screenState = 'unlocked';
    instance!.userState = 'active';
    instance!.dispatchEvent(new Event('change'));
    expect(deskPresent(false, false, 11_000)).toBe(true);

    // Denied request sets status to denied and stops detector.
    requestResult = 'denied';
    expect(await enableOsIdle()).toBe('denied');
    expect(osIdleStatus.value).toBe('denied');
    expect(deskPresent(false, false, 12_000)).toBe(false);
  });
});
