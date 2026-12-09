/** Network-aware gating and recovery re-arming for speculative background preloads (src/link.ts). */
import { expect, test } from 'bun:test';
import { connectionAllows, schedulePreload } from '../src/link.ts';

test('connectionAllows blocks offline, Save-Data, and 2G/slow-2g, while allowing normal 4G/5G cellular and fast/unknown links', () => {
  expect(connectionAllows(undefined)).toBe(true);
  expect(connectionAllows({})).toBe(true);
  expect(connectionAllows({ onLine: true, connection: undefined })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { type: 'wifi', effectiveType: '4g' } })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { type: 'cellular', effectiveType: '4g' } })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { type: 'cellular', effectiveType: '3g' } })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: '3g' } })).toBe(true);

  expect(connectionAllows({ onLine: false, connection: { type: 'wifi', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { saveData: true, type: 'wifi', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { saveData: true, type: 'cellular', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { type: 'cellular', effectiveType: '2g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: '2g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: 'slow-2g' } })).toBe(false);
});

function fakePreloadEnv() {
  const g = globalThis as Record<string, unknown>;
  const savedTimeout = g.setTimeout;
  const savedClear = g.clearTimeout;
  const savedWindow = g.window;
  const savedConn = Object.getOwnPropertyDescriptor(navigator, 'connection');
  const savedOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');

  let nextId = 1;
  const pending = new Map<number, () => void>();
  g.setTimeout = ((fn: () => void) => {
    const id = nextId++;
    pending.set(id, fn);
    return id;
  }) as unknown as typeof setTimeout;
  g.clearTimeout = ((id: number) => void pending.delete(id)) as unknown as typeof clearTimeout;

  const winListeners = new Map<string, Set<() => void>>();
  g.window = {
    addEventListener: (type: string, fn: () => void) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
  };

  const connListeners = new Set<() => void>();
  const conn = {
    saveData: false,
    type: 'wifi' as string | undefined,
    effectiveType: '4g' as string | undefined,
    addEventListener: (_type: 'change', fn: () => void) => void connListeners.add(fn),
    removeEventListener: (_type: 'change', fn: () => void) => void connListeners.delete(fn),
  };

  const setNav = (onLine: boolean, next: { saveData?: boolean; type?: string; effectiveType?: string } | undefined) => {
    Object.defineProperty(navigator, 'onLine', { value: onLine, configurable: true });
    if (!next) {
      Object.defineProperty(navigator, 'connection', { value: undefined, configurable: true });
    } else {
      conn.saveData = next.saveData ?? false;
      conn.type = next.type;
      conn.effectiveType = next.effectiveType;
      Object.defineProperty(navigator, 'connection', { value: conn, configurable: true });
    }
  };
  const flush = () => {
    for (const [id, fn] of [...pending.entries()]) {
      pending.delete(id);
      fn();
    }
  };
  const fireOnline = () => {
    for (const fn of [...(winListeners.get('online') ?? [])]) fn();
  };
  const fireConnChange = () => {
    for (const fn of [...connListeners]) fn();
  };
  const restore = () => {
    g.setTimeout = savedTimeout;
    g.clearTimeout = savedClear;
    if (savedWindow === undefined) delete g.window;
    else g.window = savedWindow;
    if (savedConn) Object.defineProperty(navigator, 'connection', savedConn);
    else delete (navigator as unknown as Record<string, unknown>).connection;
    if (savedOnLine) Object.defineProperty(navigator, 'onLine', savedOnLine);
    else delete (navigator as unknown as Record<string, unknown>).onLine;
  };
  return { setNav, flush, fireOnline, fireConnChange, winListeners, connListeners, restore };
}

test('schedulePreload allows normal cellular, blocks saveData/2g/offline/guard/cancel, and re-arms on online and connection.change', () => {
  const env = fakePreloadEnv();
  try {
    let ran = 0;

    // Normal 4G cellular runs immediately once timer fires.
    env.setNav(true, { type: 'cellular', effectiveType: '4g' });
    schedulePreload(() => ran++, 3000);
    env.flush();
    expect(ran).toBe(1);

    // Guard returning false (e.g. updateReady.value === true) skips on a fast link and leaves no recovery listeners.
    env.setNav(true, { type: 'wifi', effectiveType: '4g' });
    schedulePreload(() => ran++, 3000, () => false);
    env.flush();
    expect(ran).toBe(1);
    expect(env.winListeners.get('online')?.size ?? 0).toBe(0);

    // Cancelling before timer fires skips.
    const cancelEarly = schedulePreload(() => ran++, 3000);
    cancelEarly();
    env.flush();
    expect(ran).toBe(1);

    // Boot offline: defers, listens for `online`, and re-arms once back online.
    env.setNav(false, { type: 'wifi', effectiveType: '4g' });
    const stopOffline = schedulePreload(() => ran++, 3000);
    env.flush();
    expect(ran).toBe(1);
    expect(env.winListeners.get('online')?.size).toBe(1);
    expect(env.connListeners.size).toBe(1);

    // Flapping online -> offline before re-armed timer fires re-listens cleanly.
    env.setNav(true, { type: 'wifi', effectiveType: '4g' });
    env.fireOnline();
    expect(env.winListeners.get('online')?.size).toBe(0);
    env.setNav(false, { type: 'wifi', effectiveType: '4g' });
    env.flush();
    expect(ran).toBe(1);
    expect(env.winListeners.get('online')?.size).toBe(1);

    // Stable recovery fires the deferred preload and cleans up listeners.
    env.setNav(true, { type: 'cellular', effectiveType: '4g' });
    env.fireOnline();
    env.flush();
    expect(ran).toBe(2);
    expect(env.winListeners.get('online')?.size).toBe(0);
    expect(env.connListeners.size).toBe(0);
    stopOffline();

    // Save-Data / 2G: defers and re-arms on navigator.connection `change` once upgraded.
    env.setNav(true, { saveData: true, effectiveType: '2g' });
    const stopSlow = schedulePreload(() => ran++, 3000);
    env.flush();
    expect(ran).toBe(2);
    expect(env.connListeners.size).toBe(1);

    // Still 2g on change -> stays waiting.
    env.setNav(true, { saveData: false, effectiveType: '2g' });
    env.fireConnChange();
    env.flush();
    expect(ran).toBe(2);
    expect(env.connListeners.size).toBe(1);

    // Upgraded to 4g -> re-arms and runs.
    env.setNav(true, { saveData: false, effectiveType: '4g' });
    env.fireConnChange();
    env.flush();
    expect(ran).toBe(3);
    expect(env.connListeners.size).toBe(0);
    stopSlow();

    // Disposing while waiting on recovery removes all listeners so later recovery does not run.
    env.setNav(true, { effectiveType: 'slow-2g' });
    const stopDisposed = schedulePreload(() => ran++, 3000);
    env.flush();
    expect(env.winListeners.get('online')?.size).toBe(1);
    expect(env.connListeners.size).toBe(1);
    stopDisposed();
    expect(env.winListeners.get('online')?.size).toBe(0);
    expect(env.connListeners.size).toBe(0);
    env.setNav(true, { effectiveType: '4g' });
    env.fireConnChange();
    env.fireOnline();
    env.flush();
    expect(ran).toBe(3);
  } finally {
    env.restore();
  }
});
