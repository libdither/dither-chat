/** Network-aware gating for speculative background preloads (src/link.ts, used by LazyPane.tsx, Rail.tsx, App.tsx). */
import { expect, test } from 'bun:test';
import { connectionAllows, schedulePreload } from '../src/link.ts';

test('connectionAllows blocks Save-Data, cellular, 2G/slow-2g, and offline, and allows fast/unknown connections', () => {
  expect(connectionAllows(undefined)).toBe(true);
  expect(connectionAllows({})).toBe(true);
  expect(connectionAllows({ onLine: true, connection: undefined })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { type: 'wifi', effectiveType: '4g' } })).toBe(true);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: '3g' } })).toBe(true);

  expect(connectionAllows({ onLine: false, connection: { type: 'wifi', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { saveData: true, type: 'wifi', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { type: 'cellular', effectiveType: '4g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: '2g' } })).toBe(false);
  expect(connectionAllows({ onLine: true, connection: { effectiveType: 'slow-2g' } })).toBe(false);
});

test('schedulePreload skips background preloads on saveData, 2g, slow-2g, cellular, offline, or when guarded/cancelled, and runs on fast links', () => {
  const g = globalThis as Record<string, unknown>;
  const savedTimeout = g.setTimeout;
  const savedClear = g.clearTimeout;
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

  const setNav = (onLine: boolean, connection: { saveData?: boolean; type?: string; effectiveType?: string } | undefined) => {
    Object.defineProperty(navigator, 'onLine', { value: onLine, configurable: true });
    Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
  };
  const flush = () => {
    for (const [id, fn] of [...pending.entries()]) {
      pending.delete(id);
      fn();
    }
  };

  try {
    let ran = 0;
    for (const [onLine, conn] of [
      [true, { saveData: true, effectiveType: '4g' }],
      [true, { effectiveType: '2g' }],
      [true, { effectiveType: 'slow-2g' }],
      [true, { type: 'cellular', effectiveType: '4g' }],
      [false, { type: 'wifi', effectiveType: '4g' }],
    ] as const) {
      setNav(onLine, conn);
      schedulePreload(() => ran++, 3000);
      flush();
    }
    expect(ran).toBe(0);

    // Guard returning false (e.g. updateReady.value === true) also skips on a fast link.
    setNav(true, { type: 'wifi', effectiveType: '4g' });
    schedulePreload(() => ran++, 3000, () => false);
    flush();
    expect(ran).toBe(0);

    // Cancelling before timer fires skips.
    const cancel = schedulePreload(() => ran++, 3000);
    cancel();
    flush();
    expect(ran).toBe(0);

    // Fast link without guard block runs the preload.
    schedulePreload(() => ran++, 3000, () => true);
    flush();
    expect(ran).toBe(1);
  } finally {
    g.setTimeout = savedTimeout;
    g.clearTimeout = savedClear;
    if (savedConn) Object.defineProperty(navigator, 'connection', savedConn);
    else delete (navigator as unknown as Record<string, unknown>).connection;
    if (savedOnLine) Object.defineProperty(navigator, 'onLine', savedOnLine);
    else delete (navigator as unknown as Record<string, unknown>).onLine;
  }
});
