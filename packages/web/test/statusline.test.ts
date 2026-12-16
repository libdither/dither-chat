/**
 * The words beside "Inbox" (statusline.ts, docs/sync.md "What the inbox says"): nothing while all is well or quick, a
 * countdown while offline or a hub restarts, then a short "up to date" line.
 */
import { describe, expect, test } from 'bun:test';
import { statusLine, statusLive, type StatusInput } from '../src/statusline.ts';

const T = 1_700_000_000_000;
const base: StatusInput = { now: T, connected: true, offline: false, catching: null, caught: null, restarting: null, nextTry: null, from: null };
const at = (o: Partial<StatusInput>) => statusLine({ ...base, ...o });

describe('statusLine', () => {
  test('all well: nothing, and no clock ticking', () => {
    expect(at({})).toBeNull();
    expect(statusLive(base)).toBe(false);
  });

  test('a catch-up says nothing for its first 180 ms, then "Catching up…"', () => {
    expect(at({ catching: T - 100 })).toBeNull();
    expect(at({ catching: T - 200 })).toMatchObject({ icon: 'turn', title: 'Catching up…' });
  });

  test('a finished catch-up: how many came, for a moment, if the wait or connecting state showed', () => {
    expect(at({ caught: { at: T - 500, took: 600, fresh: 14 } })).toMatchObject({ icon: 'done', title: '14 new', more: 'up to date' });
    expect(at({ caught: { at: T - 500, took: 600, fresh: 0 } })).toMatchObject({ title: 'Up to date' });
    expect(at({ caught: { at: T - 500, took: 90, fresh: 3 } })).toBeNull();
    expect(at({ caught: { at: T - 500, took: 40, fresh: 2, shown: true } })).toMatchObject({ icon: 'done', title: '2 new', more: 'up to date' });
    expect(at({ caught: { at: T - 500, took: 40, fresh: 0, shown: true } })).toMatchObject({ icon: 'done', title: 'Up to date' });
    expect(at({ caught: { at: T - 2000, took: 600, fresh: 3 } })).toBeNull();
  });

  test('gradual connecting phases: connecting (accent) -> slow (warm amber) -> offline', () => {
    const conn = at({ connected: false, linkPhase: 'connecting', everConnected: true, nextTry: null })!;
    expect(conn).toMatchObject({ icon: 'turn', linkPhase: 'connecting', title: 'Reconnecting…', tap: true, action: 'offline', accent: true });
    expect(conn.amber).toBeUndefined();
    expect(conn.more).toBeUndefined();
    expect(statusLive({ ...base, connected: false, linkPhase: 'connecting' })).toBe(true);

    const cold = at({ connected: false, linkPhase: 'connecting', everConnected: false, nextTry: T + 1800 })!;
    expect(cold).toMatchObject({ icon: 'turn', linkPhase: 'connecting', title: 'Connecting…', more: 'next try 2 s', tap: true, accent: true });

    const slow = at({ connected: false, linkPhase: 'slow', nextTry: T + 3400, from: { at: T - 60_000, saved: false } })!;
    expect(slow).toMatchObject({ icon: 'turn', linkPhase: 'slow', title: 'Still connecting…', more: 'next try 3 s', tap: true, amber: true });
    expect(slow.aside).toMatch(/^since \d/);
    expect(statusLive({ ...base, connected: false, linkPhase: 'slow' })).toBe(true);

    const slowTrying = at({ connected: false, linkPhase: 'slow', nextTry: null, from: { at: T - 60_000, saved: true } })!;
    expect(slowTrying.aside).toMatch(/^saved \d/);
    expect(slowTrying.more).toBe('trying…');
  });

  test('offline: since when, and the next try counted down; the copy kept says "saved"', () => {
    const l = at({ connected: false, offline: true, nextTry: T + 2400, from: { at: T - 60_000, saved: false } })!;
    expect(l).toMatchObject({ icon: 'offline', linkPhase: 'offline', title: 'Offline', tap: true, amber: true, more: 'next try 2 s' });
    expect(l.aside).toMatch(/^since \d/);
    const saved = at({ connected: false, offline: true, nextTry: null, from: { at: T - 60_000, saved: true } })!;
    expect(saved.aside).toMatch(/^saved \d/);
    expect(saved.more).toBe('trying…');
    expect(at({ connected: false, offline: true, nextTry: null, from: null })!.aside).toBeUndefined();
  });

  test('a hub restarting: back in about its usual time, then over it, then caught up as "Hub updated"', () => {
    const r = { at: T - 3000, usualMs: 9000 };
    expect(at({ connected: false, restarting: r })).toMatchObject({ icon: 'turn', title: 'Hub restarting', more: 'back in about 6 s' });
    expect(at({ connected: false, restarting: { at: T - 12_000, usualMs: 9000 } })!.more).toBe('12 s · longer than usual');
    expect(at({ connected: false, restarting: { at: T - 4000 } })!.more).toBe('4 s');
    // Offline is not said while a restart is waited on.
    expect(at({ connected: false, offline: true, restarting: r })!.title).toBe('Hub restarting');
    expect(at({ catching: T - 50, restarting: r })).toMatchObject({ title: 'Catching up…', more: 'hub restarted' });
    expect(at({ caught: { at: T - 2500, took: 40, fresh: 0, after: 'updated' } })).toMatchObject({ title: 'Hub updated', more: 'up to date' });
    expect(at({ caught: { at: T - 100, took: 40, fresh: 0, after: 'restarted' } })!.title).toBe('Hub restarted');
    expect(at({ caught: { at: T - 100, took: 40, fresh: 5, after: 'app' } })!.title).toBe('New version');
  });

  test('new version waiting, switching with progress, stalled, and completed', () => {
    const upd = (o: Partial<NonNullable<StatusInput['update']>>): NonNullable<StatusInput['update']> => ({
      phase: 'ready',
      usualMs: 3200,
      startedAt: null,
      stalled: false,
      waitingBusy: false,
      lastDurationMs: null,
      doneAt: null,
      ...o,
    });
    // Calm waiting state: shows ETA, tappable, no ticking timer needed.
    const ready = at({ update: upd({}) })!;
    expect(ready).toMatchObject({ icon: 'update', title: 'New version', more: '~3.2 s', tap: true, action: 'update', accent: true });
    expect(statusLive({ ...base, update: upd({}) })).toBe(false);
    expect(at({ update: upd({ usualMs: null }) })!.more).toBe('ready');
    expect(at({ update: upd({ usualMs: 900, waitingBusy: true }) })!.more).toBe('~0.9 s · waiting');

    // Offline and hub restarting keep priority over an update waiting.
    expect(at({ offline: true, connected: false, update: upd({}) })!.title).toBe('Offline');
    expect(at({ connected: false, restarting: { at: T - 1000, usualMs: 9000 }, update: upd({}) })!.title).toBe('Hub restarting');

    // Actively switching: live timer, progress bar, stage titles, and stalled fallback.
    const act = at({ update: upd({ phase: 'activating', startedAt: T - 800, usualMs: 2500 }) })!;
    expect(act).toMatchObject({ icon: 'turn', title: 'Switching version…', more: '~2.5 s', tap: true, action: 'update', accent: true });
    expect(act.progress).toBeGreaterThan(0);
    expect(act.progress).toBeLessThan(0.6);
    expect(statusLive({ ...base, update: upd({ phase: 'activating', startedAt: T - 800 }) })).toBe(true);

    const stalled = at({ update: upd({ phase: 'activating', startedAt: T - 9000, usualMs: 2500, stalled: true }) })!;
    expect(stalled).toMatchObject({ title: 'Update taking longer', more: '9 s · tap to reload', amber: true });

    const rel = at({ update: upd({ phase: 'reloading', startedAt: T - 1200, usualMs: 2500 }) })!;
    expect(rel.title).toBe('Reloading…');
    expect(rel.progress).toBeGreaterThanOrEqual(0.55);

    const fin = at({ update: upd({ phase: 'finishing', startedAt: T - 1400, usualMs: 2500 }) })!;
    expect(fin.title).toBe('Finishing update…');
    expect(fin.progress).toBeGreaterThanOrEqual(0.72);

    // Done: shows measured duration for a few seconds, then disappears.
    const done = at({ update: upd({ phase: 'done', lastDurationMs: 1120, doneAt: T - 500 }) })!;
    expect(done).toMatchObject({ icon: 'done', title: 'New version', more: '1.1 s · up to date' });
    expect(statusLive({ ...base, update: upd({ phase: 'done', lastDurationMs: 1120, doneAt: T - 500 }) })).toBe(true);
    expect(at({ update: upd({ phase: 'done', lastDurationMs: 1120, doneAt: T - 4000 }) })).toBeNull();
  });
});
