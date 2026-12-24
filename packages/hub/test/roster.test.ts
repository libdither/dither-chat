import { expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { validateAdapterEvent } from '@dither-chat/protocol/validate';
import { Store } from '../src/store.ts';
import { placeOtherApprovers, ROSTER_STEP } from '../src/store/members.ts';
import { PENDING_EVENTS, Supervisor } from '../src/supervisor.ts';
import { FakeClock } from './fixtures/clock.ts';
import { memTempDir } from './fixtures/memdir.ts';
import { recordPlans } from './fixtures/query-plans.ts';

type Members = Extract<P.AdapterEvent, { t: 'members' }>;
const target = { kind: 'conversation', nativeId: 'room' } as const;
const admin: P.MemberFact = { who: 'tail', capabilities: ['admin', 'approveJoins'] };
const old: P.MemberFact = { who: 'old', capabilities: ['admin', 'approveJoins', 'moderate'] };
const roster = (n: number, options: Partial<Members> = {}): Members => ({
  t: 'members', target, source: 'roster', complete: true, total: n,
  members: [...Array.from({ length: n - 1 }, (_, i) => ({ who: 'person' + i })), admin],
  ...options,
});

function room() {
  const dir = memTempDir('roster-');
  const s = new Store(':memory:', () => null);
  const a = s.createAccount({ network: 'matrix', label: 'Example', adapter: 'matrix', color: '#000' });
  const cid = hubId('cnv', 'matrix', target.nativeId);
  const iid = (who: string) => hubId('idn', 'matrix', who);
  const ingest = (e: Members) => s.ingest(a, e);
  s.ingest(a, { t: 'conversation', conversation: { nativeId: target.nativeId, shape: 'group', name: 'Room' } });
  ingest(roster(2, { members: [old, admin] }));
  return {
    s, a, cid, iid, ingest,
    pending: join(dir, PENDING_EVENTS),
    supervisor: (clock?: FakeClock) => new Supervisor(s, { clock, hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} }),
    state: () => s.one('SELECT total, complete, admins_known FROM place_member_state WHERE place_id = ?', cid),
    count: () => s.one<{ n: number }>('SELECT COUNT(*) n FROM place_member WHERE place_id = ?', cid)!.n,
    caps: (who: string) => s.one<{ capabilities: string }>('SELECT capabilities FROM place_member WHERE place_id = ? AND identity_id = ?', cid, iid(who))?.capabilities,
    approvers: () => placeOtherApprovers(s.db, 'conversation', cid, null)?.otherApprovers,
    [Symbol.dispose]() {
      s.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const n of [1999, 2000, 2001]) {
  for (const complete of [false, true]) {
    test(`${n} members, last is an admin, ${complete ? 'full roster' : 'admins only'}`, async () => {
      using f = room();
      const ev = roster(n, { complete, adminsComplete: complete ? undefined : true, total: complete ? n : n + 100 });
      expect(validateAdapterEvent(ev).ok).toBe(true);
      const sup = f.supervisor();
      sup.apply(f.a.id, [ev]);
      await sup.drained();
      expect(f.count()).toBe(complete ? n : n + 1);
      expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
      expect(f.caps('old')).toBe(complete ? undefined : '["moderate"]');
      expect(f.approvers()).toEqual([f.iid('tail')]);
      expect(f.state()).toEqual({ total: ev.total, complete: +complete, admins_known: 1 });
    });
  }
}

test('an incomplete list cannot remove missing people, strip capabilities or reuse earlier certainty', () => {
  using f = room();
  for (const members of [[{ who: 'one' }], [{ who: 'one' }, { who: '' }], [{ who: 'one' }, { who: 'one' }]]) {
    f.ingest(roster(2, { members: [old, admin] }));
    f.ingest(roster(2, { members, adminsComplete: true }));
    expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
    expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
    expect(f.state()).toEqual({ total: 2, complete: 0, admins_known: 0 });
    expect(f.approvers()).toBeUndefined();
  }
  f.ingest(roster(1));
  expect(f.caps('old')).toBeUndefined();
  expect(f.state()).toEqual({ total: 1, complete: 1, admins_known: 1 });
});

test('between chunks absence means nothing, and only the final commit passes the barrier', async () => {
  using f = room();
  const sup = f.supervisor();
  const gate = Promise.withResolvers<void>();
  sup.slices = { budgetMs: 0, pause: () => gate.promise };
  f.s.ingest(f.a, {
    t: 'request',
    request: { nativeId: 'join', kind: 'join', from: 'new', target: { ...target, name: 'Room' }, ts: 100, answers: ['accept', 'decline'] },
  });
  const refreshed = () => f.s.flush().find((e) => e.t === 'requests')?.requests.find((r) => r.nativeId === 'join');
  f.s.flush();
  const applied: number[] = [];
  sup.onApplied = (n) => applied.push(n);
  sup.apply(f.a.id, [roster(4001)]);
  const finished = sup.settled(f.a.id);
  try {
    expect(sup.backlog).toBe(2);
    expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
    expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
    expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
    expect(f.approvers()).toBeUndefined();
    const request = refreshed();
    expect(request).toBeDefined();
    expect(request?.otherApprovers).toBeUndefined();
    expect(applied).toEqual([]);
  } finally {
    gate.resolve();
    await sup.drained();
  }
  expect(await finished).toBe(true);
  expect(f.count()).toBe(4001);
  expect(f.caps('old')).toBeUndefined();
  expect(f.approvers()).toEqual([f.iid('tail')]);
  expect(f.state()).toEqual({ total: 4001, complete: 1, admins_known: 1 });
  expect(refreshed()?.otherApprovers).toEqual([f.iid('tail')]);
  expect(applied).toEqual([1, 1]);
});

test('a stop between chunks carries the whole admin list, including members in the first chunk', () => {
  using f = room();
  const sup = f.supervisor();
  // The stopped worker never gets a second turn, as in carry-over.test.ts.
  sup.slices = { budgetMs: 0, pause: () => new Promise(() => {}) };
  const ev = roster(2001, { complete: false, adminsComplete: true, total: 3000 });
  ev.members[0] = { who: 'first', capabilities: ['approveJoins'] };
  sup.apply(f.a.id, [ev]);
  expect(sup.settle(0, () => 0)).toEqual({ applied: 0, carried: 1, lost: 0 });
  expect(f.approvers()).toBeUndefined();
  expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
  const next = f.supervisor();
  expect(next.resume(1, () => 0)).toBe(1);
  expect(f.state()).toEqual({ total: 3000, complete: 0, admins_known: 1 });
  expect(f.approvers()).toEqual([f.iid('first'), f.iid('tail')].sort());
  expect(f.caps('old')).toBe('["moderate"]');
  expect(f.count()).toBe(2002);
});

test('a failed final upsert preserves the old roster until a new complete snapshot replaces it', async () => {
  using f = room();
  const sup = f.supervisor();
  f.s.db.exec(`CREATE TEMP TRIGGER interrupt_roster BEFORE INSERT ON place_member
    WHEN new.nick = 'interrupt' BEGIN SELECT RAISE(ABORT, 'interrupted roster'); END`);
  const ev = roster(2001);
  ev.members[2000] = { ...admin, nick: 'interrupt' };
  sup.apply(f.a.id, [ev]);
  await sup.drained();
  expect(f.count()).toBe(2002);
  expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
  expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
  expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
  expect(f.approvers()).toBeUndefined();

  const replacement = roster(2001);
  replacement.members[0] = { who: 'replacement' };
  sup.apply(f.a.id, [replacement]);
  await sup.drained();
  expect(f.caps('person0')).toBeUndefined();
  expect(f.caps('old')).toBeUndefined();
  expect(f.count()).toBe(2001);
  expect(f.state()).toEqual({ total: 2001, complete: 1, admins_known: 1 });
  expect(f.approvers()).toEqual([f.iid('tail')]);
});

test('a blocked last upsert replays from the beginning before a later removal and barrier', async () => {
  using f = room();
  const sup = f.supervisor();
  sup.slices = { budgetMs: 0, pause: async () => {} };
  const ingest = f.s.ingest.bind(f.s);
  let locked = true;
  const offsets: number[] = [];
  f.s.ingest = (a, ev, recovered, progress) => {
    if (progress) {
      offsets.push(progress.offset);
      if (progress.offset && locked) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return ingest(a, ev, recovered, progress);
  };
  const remove: Members = { t: 'members', target, source: 'roster', members: [], removed: ['person1'] };
  sup.apply(f.a.id, [roster(2001), remove]);
  const finished = sup.settled(f.a.id);
  await sup.drained();
  try {
    expect(sup.heldEvents).toBe(3);
    expect(f.approvers()).toBeUndefined();
    expect(f.count()).toBe(2002);
  } finally {
    locked = false;
    sup.retryHeld();
    await sup.drained();
  }
  expect(await finished).toBe(true);
  expect(offsets).toEqual([0, 2000, 0, 2000, 4000]);
  expect(f.count()).toBe(2000);
  expect(f.caps('person1')).toBeUndefined();
  expect(f.approvers()).toEqual([f.iid('tail')]);
});

test('even without a reported total a duplicate across chunks invalidates an admin list', async () => {
  using f = room();
  const sup = f.supervisor();
  const ev = roster(2001, { complete: false, adminsComplete: true, total: undefined });
  ev.members[2000] = ev.members[0]!;
  sup.apply(f.a.id, [ev]);
  await sup.drained();
  expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
  expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
  expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
  expect(f.approvers()).toBeUndefined();
});

test('direct ingestion keeps the admin beyond the queue chunk size and removes only real absences', () => {
  using f = room();
  f.ingest(roster(2001, { complete: false, adminsComplete: true, total: 2500 }));
  expect(f.approvers()).toEqual([f.iid('tail')]);
  expect(f.caps('old')).toBe('["moderate"]');
  f.ingest(roster(2001));
  expect(f.caps('old')).toBeUndefined();
  expect(f.approvers()).toEqual([f.iid('tail')]);
  expect(f.count()).toBe(2001);
});

for (const flags of [{ complete: true, adminsComplete: false }, { complete: false }, { adminsComplete: false }]) {
  test(`uncertain roster coverage at either side of a chunk boundary ${JSON.stringify(flags)}`, async () => {
    using f = room();
    const sup = f.supervisor();
    for (const n of [2000, 2001]) {
      f.ingest(roster(2, { members: [old, admin] }));
      sup.apply(f.a.id, [roster(n, { complete: undefined, ...flags })]);
      await sup.drained();
      expect(f.state()).toEqual({ total: n, complete: 0, admins_known: 0 });
      expect(f.approvers()).toBeUndefined();
      expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
    }
  });
}

for (const total of [-1, NaN, 1.5]) {
  test(`invalid reported total ${total} cannot establish a complete roster`, () => {
    using f = room();
    f.ingest(roster(1, { total }));
    expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
    expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
    expect(f.approvers()).toBeUndefined();
  });
}

for (const at of [0, 2000]) {
  test(`when chunk at offset ${at} blocks, newer events cannot pass earlier removals`, async () => {
    using f = room();
    const sup = f.supervisor();
    const ingest = f.s.ingest.bind(f.s);
    let locked = true;
    f.s.ingest = (a, ev, recovered, progress) => {
      if (progress?.offset === at && locked) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return ingest(a, ev, recovered, progress);
    };
    const remove: Members = { t: 'members', target, source: 'roster', members: [], removed: ['person1'] };
    const add: Members = { t: 'members', target, source: 'roster', members: [{ who: 'person1', capabilities: ['moderate'] }] };
    let finished: Promise<boolean> | undefined;
    sup.slices = {
      budgetMs: 0,
      pause: async () => {
        if (!sup.heldEvents || finished) return;
        sup.apply(f.a.id, [add]);
        finished = sup.settled(f.a.id);
      },
    };
    sup.apply(f.a.id, [roster(2001), remove]);
    await sup.drained();
    locked = false;
    sup.retryHeld();
    await sup.drained();
    expect(await finished).toBe(true);
    expect(f.caps('person1')).toBe('["moderate"]');
    expect(f.count()).toBe(2001);
  });
}

test('a repeatedly blocked second chunk persists the original event and slows down', async () => {
  using f = room();
  const clock = new FakeClock(0);
  const sup = f.supervisor(clock);
  sup.slices = { budgetMs: 0, pause: async () => {} };
  const ingest = f.s.ingest.bind(f.s);
  let blocked = 0;
  let full = true;
  f.s.ingest = (a, ev, recovered, progress) => {
    if (progress && full) {
      if (progress.offset) {
        blocked++;
        throw Object.assign(new Error('full'), { code: 'SQLITE_FULL' });
      }
      // Simulate the successful first chunk without writing the same 2,000 members sixty times.
      progress.offset = 2000;
      return [];
    }
    return ingest(a, ev, recovered, progress);
  };
  const events = [roster(2001), roster(1)];
  sup.apply(f.a.id, events);
  await sup.drained();
  for (let i = 0; i < 60; i++) {
    sup.retryHeld();
    await sup.drained();
  }
  expect(blocked).toBe(61);
  expect(existsSync(f.pending)).toBe(true);
  expect(JSON.parse(readFileSync(f.pending, 'utf8'))).toEqual({ account: f.a.id, events });
  // One slow retry must not delay a different account's first retry, or be pulled forward by it.
  const other = f.s.createAccount({ network: 'matrix', label: 'Another', adapter: 'matrix', color: '#000' });
  let failed = false;
  const original = f.s.ingest;
  f.s.ingest = (a, ...args) => {
    if (a.id === other.id && !failed) {
      failed = true;
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return original(a, ...args);
  };
  sup.apply(other.id, [{ t: 'status', status: 'online' }]);
  expect(sup.heldEvents).toBe(3);
  await clock.advance(1000);
  expect(f.s.account(other.id)?.status).toBe('online');
  expect(sup.heldEvents).toBe(2);
  await clock.advance(28_999);
  expect(blocked).toBe(61);
  full = false;
  await clock.advance(1);
  await sup.drained();
  expect(sup.backlog).toBe(0);
  expect(f.count()).toBe(1);
  expect(existsSync(f.pending)).toBe(false);
});

test('a large update without coverage flags leaves the roster and approvers unknown', async () => {
  using f = room();
  const sup = f.supervisor();
  sup.apply(f.a.id, [roster(2001, { complete: undefined })]);
  await sup.drained();
  expect(f.count()).toBe(2002);
  expect(f.state()).toEqual({ total: 2001, complete: 0, admins_known: 0 });
  expect(f.approvers()).toBeUndefined();
  expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
});

test('an admin list larger than the reported member count cannot demote absent admins', () => {
  using f = room();
  f.ingest(roster(2, { complete: false, adminsComplete: true, total: 1 }));
  expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
  expect(f.approvers()).toBeUndefined();
  expect(f.caps('old')).toBe(JSON.stringify(old.capabilities));
});

test('an outer commit failure cannot publish approvers from the rolled-back final chunk', async () => {
  using f = room();
  const sup = f.supervisor(new FakeClock(0));
  const gate = Promise.withResolvers<void>();
  sup.slices = { budgetMs: 0, pause: () => gate.promise };
  f.s.ingest(f.a, {
    t: 'request',
    request: { nativeId: 'join', kind: 'join', from: 'new', target: { ...target, name: 'Room' }, ts: 100, answers: ['accept', 'decline'] },
  });
  const flushed = () => f.s.flush().find((e) => e.t === 'requests')?.requests.find((r) => r.nativeId === 'join');
  sup.apply(f.a.id, [roster(2001)]);
  const first = flushed();
  const db = f.s.db;
  const tx = db.transaction.bind(db);
  try {
    db.transaction = ((fn: () => void) => db.inTransaction ? tx(fn) : tx(() => {
      fn();
      // Fail the transaction publishing coverage, even when cleanup takes another turn.
      if (f.state()!.admins_known) throw Object.assign(new Error('commit failed'), { code: 'SQLITE_FULL' });
    })) as typeof db.transaction;
    gate.resolve();
    await sup.drained();
  } finally {
    db.transaction = tx;
  }
  expect(first).toBeDefined();
  expect(first?.otherApprovers).toBeUndefined();
  expect(sup.heldEvents).toBe(1);
  expect(f.approvers()).toBeUndefined();
  expect(flushed()?.otherApprovers).toBeUndefined();
  sup.retryHeld();
  await sup.drained();
  expect(flushed()?.otherApprovers).toEqual([f.iid('tail')]);
});

for (const mode of ['full', 'admins', 'sparse admins', 'removed']) {
  test(`${mode} reconciliation bounds every turn, including the last scan of the old roster`, async () => {
    using f = room();
    const n = 2 * ROSTER_STEP + 7;
    const initial = roster(n);
    if (mode === 'admins') for (const m of initial.members) m.capabilities = old.capabilities;
    f.ingest(initial);
    const ev = mode === 'removed' ? roster(1, { complete: undefined, removed: initial.members.slice(0, -1).map((m) => m.who) })
      : mode === 'full' ? roster(1) : roster(1, { complete: false, adminsComplete: true, total: n });
    const sup = f.supervisor();
    const changes = () => f.s.one<{ n: number }>('SELECT total_changes() n')!.n;
    let previous = changes();
    const turns: { rows: number; writes: number; known: number }[] = [];
    sup.slices = {
      clock: () => 0, pause: async () => {},
      onSlice: (rows) => {
        const now = changes();
        turns.push({ rows, writes: now - previous, known: f.state()!.admins_known });
        previous = now;
      },
    };
    const plans = recordPlans(f.s.db);
    try {
      sup.apply(f.a.id, [ev]);
      await sup.drained();
    } finally {
      const scans = plans().filter((q) => /^SELECT .*FROM place_member\b/.test(q.sql));
      expect(scans.length).toBe(mode === 'removed' ? 0 : 1);
      for (const q of scans) {
        expect(q.plan.join(' ')).toContain('USING PRIMARY KEY (place_kind=? AND place_id=? AND identity_id>?)');
        expect(q.sorts).toBe(false);
      }
    }
    // The upsert, explicit removals and every row visited (even null capabilities) share a budget.
    expect(turns.map((t) => t.rows)).toEqual([ROSTER_STEP, ROSTER_STEP, mode === 'removed' ? 7 : 8]);
    for (const t of turns) expect(t.writes).toBeLessThanOrEqual(t.rows + 1); // plus coverage
    const admins = mode.endsWith('admins');
    expect(turns.map((t) => t.known)).toEqual([0, 0, mode === 'removed' ? 0 : 1]);
    expect(f.count()).toBe(admins ? n : 1);
    expect(f.caps('tail')).toBe(JSON.stringify(admin.capabilities));
    if (mode === 'admins') {
      expect(f.caps('person0')).toBe('["moderate"]');
      expect(f.caps('person' + (n - 2))).toBe('["moderate"]');
    }
    expect(f.approvers()).toEqual(mode === 'removed' ? undefined : [f.iid('tail')]);
  });
}

test('a stop during cleanup carries the complete event and publishes coverage only after replay', () => {
  using f = room();
  f.ingest(roster(ROSTER_STEP * 2));
  const sup = f.supervisor();
  sup.slices = { budgetMs: 0, pause: () => new Promise(() => {}) };
  const ev = roster(1);
  sup.apply(f.a.id, [ev]);
  expect(sup.settle(0, () => 0)).toEqual({ applied: 0, carried: 1, lost: 0 });
  expect(JSON.parse(readFileSync(f.pending, 'utf8'))).toEqual({ account: f.a.id, events: [ev] });
  expect(f.state()).toMatchObject({ complete: 0, admins_known: 0 });
  expect(f.approvers()).toBeUndefined();
  expect(f.supervisor().resume(1, () => 0)).toBe(1);
  expect(f.count()).toBe(1);
  expect(f.approvers()).toEqual([f.iid('tail')]);
});

test('a room detail written behind the cleanup cursor cannot survive a complete roster', async () => {
  using f = room();
  const initial = roster(ROSTER_STEP + 1);
  f.ingest(initial);
  const first = f.s.one<{ native_id: string }>(
    'SELECT native_id FROM identity WHERE id != ? AND id IN (SELECT identity_id FROM place_member) ORDER BY id LIMIT 1',
    f.iid('tail'),
  )!.native_id;
  const sup = f.supervisor();
  const gate = Promise.withResolvers<void>();
  sup.slices = { budgetMs: 0, pause: () => gate.promise };
  sup.apply(f.a.id, [roster(1)]);
  try {
    expect(f.count()).toBeLessThan(initial.members.length);
    f.s.ingestAboutMembers('conversation', f.cid, f.a.id, { fields: {}, members: { complete: false, list: [{ id: first }] } });
    expect(f.caps(first)).toBeNull();
  } finally {
    gate.resolve();
    await sup.drained();
  }
  expect(f.count()).toBe(1);
  expect(f.state()).toEqual({ total: 1, complete: 1, admins_known: 1 });
});

test('a walk bounds removals across both membership tables without lifting its input cap', async () => {
  using f = room();
  f.s.ingest(f.a, { t: 'space', space: { nativeId: 'group', kind: 'community', name: 'Group' } });
  const members = Array.from({ length: ROSTER_STEP + 1 }, (_, i) => ({ who: 'walker' + i }));
  for (let i = 0; i < members.length; i += 500)
    f.ingest({ t: 'members', space: 'group', source: 'walk', members: members.slice(i, i + 500) });
  const turns: number[] = [];
  const sup = f.supervisor();
  sup.slices = { clock: () => 0, pause: async () => {}, onSlice: (rows) => turns.push(rows) };
  const extra = Array.from({ length: 501 }, (_, i) => ({ who: 'extra' + i }));
  sup.apply(f.a.id, [{ t: 'members', space: 'group', source: 'walk', members: extra, removed: members.map((m) => m.who) }]);
  await sup.drained();
  expect(turns).toEqual([ROSTER_STEP, 501]);
  expect(f.s.one("SELECT COUNT(*) n FROM place_member WHERE place_kind = 'space'")).toEqual({ n: 500 });
  expect(f.s.one('SELECT COUNT(*) n FROM membership')).toEqual({ n: 500 });
});
