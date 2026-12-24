import { expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { AdapterQueue } from '../src/adapter-queue.ts';
import { Store } from '../src/store.ts';
import { ROSTER_STEP } from '../src/store/members.ts';
import { EVENTS_STEP, PENDING_EVENTS, Supervisor } from '../src/supervisor.ts';
import { memTempDir } from './fixtures/memdir.ts';

const batch = (name: string, n: number): P.AdapterEvent[] =>
  Array.from({ length: n }, (_, i) => ({ t: 'typing', conversation: 'room', author: name + i }));

function fixture() {
  const dir = memTempDir('turns-');
  const s = new Store(':memory:', () => null);
  function account(label: string) {
    const a = s.createAccount({ network: 'matrix', adapter: 'matrix', color: '#000', label });
    s.ingest(a, { t: 'status', status: 'online' });
    return a.id;
  }
  const [a, b, c] = [account('bulk'), account('live'), account('other')];
  const sup = new Supervisor(s, { dataDir: dir, repoRoot: dir, hubAdapterUrl: '', inproc: () => null, onFresh: () => {} });
  const gate = Promise.withResolvers<void>();
  sup.slices = { budgetMs: 0, pause: () => gate.promise };
  const order: string[] = [];
  const ingest = s.ingest.bind(s);
  s.ingest = (acc, ev, ...args) => {
    const ids = ingest(acc, ev, ...args);
    if (ev.t === 'typing') order.push(ev.author);
    if (ev.t === 'status') order.push(ev.status);
    return ids;
  };
  return {
    a, b, c, s, sup, order, gate, dir,
    async [Symbol.asyncDispose]() {
      gate.resolve();
      await sup.drained();
      s.db.close();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

test('later accounts get a turn after one slice, even behind many earlier batches', async () => {
  await using f = fixture();
  const { a, b, c, sup, order, gate } = f;
  sup.apply(a, batch('history', EVENTS_STEP * 100));
  expect(order).toHaveLength(EVENTS_STEP);
  for (let i = 0; i < 10; i++) sup.apply(a, batch('tail' + i + '-', 1));
  sup.apply(b, [{ t: 'status', status: 'offline' }]);
  sup.apply(c, batch('other', 1));
  const settled = sup.settled(b).then((done) => ({ done, status: f.s.account(b)?.status, at: order.length }));
  gate.resolve();
  await sup.drained();
  expect(order.slice(EVENTS_STEP, EVENTS_STEP + 3)).toEqual(['offline', 'other0', 'history' + EVENTS_STEP]);
  expect(await settled).toEqual({ done: true, status: 'offline', at: EVENTS_STEP + 1 });
  expect(order.slice(-10)).toEqual(Array.from({ length: 10 }, (_, i) => 'tail' + i + '-0'));
  expect(order).toHaveLength(100 * EVENTS_STEP + 12);
  expect(sup.backlog).toBe(0);
});

test('three busy accounts alternate at transaction boundaries and keep their own order', async () => {
  await using f = fixture();
  const { a, b, c, sup, order, gate } = f;
  const n = EVENTS_STEP;
  sup.apply(a, batch('a', 3 * n));
  sup.apply(b, batch('b', 3 * n));
  sup.apply(c, batch('c', 3 * n));
  gate.resolve();
  await sup.drained();
  const expected: string[] = [];
  for (let turn = 0; turn < 3; turn++)
    for (const name of ['a', 'b', 'c'])
      for (let i = 0; i < n; i++) expected.push(name + (turn * n + i));
  expect(order).toEqual(expected);
});

test('new work and a barrier stay behind the entire blocked account, other accounts still run', async () => {
  await using f = fixture();
  const { a, b, sup, order, gate, s } = f;
  const ingest = s.ingest.bind(s);
  let locked = true;
  s.ingest = (acc, ev, ...args) => {
    if (locked && ev.t === 'typing' && ev.author === 'bulk' + (EVENTS_STEP + 1))
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    return ingest(acc, ev, ...args);
  };
  let finished: Promise<boolean> | undefined;
  sup.slices.pause = () => {
    if (sup.heldEvents && !finished) {
      sup.apply(a, batch('new', 1));
      finished = sup.settled(a);
    }
    return gate.promise;
  };
  sup.apply(a, batch('bulk', EVENTS_STEP * 3));
  sup.apply(a, batch('prior', 1));
  sup.apply(b, batch('live', 1));
  gate.resolve();
  await sup.drained();
  const before = order.slice();
  locked = false;
  sup.retryHeld();
  await sup.drained();
  expect(await finished).toBe(true);
  expect(before).toContain('live0');
  expect(before).not.toContain('prior0');
  expect(order.filter((name) => name !== 'live0')).toEqual([
    ...Array.from({ length: 3 * EVENTS_STEP }, (_, i) => 'bulk' + i), 'prior0', 'new0',
  ]);
  expect(sup.backlog).toBe(0);
});

test('a marker saved by an earlier process cannot release a new barrier on restart', async () => {
  await using f = fixture();
  const { a, sup, s, dir, gate } = f;
  const events = [...batch('prior', 4 * EVENTS_STEP - 1), { t: 'hub.settled', id: 1 }];
  writeFileSync(join(dir, PENDING_EVENTS), JSON.stringify({ account: a, events }));
  expect(sup.resume(0, () => 0)).toBe(events.length);
  sup.apply(a, [{ t: 'status', status: 'offline' }]);
  const atBarrier = sup.settled(a).then((done) => ({ done, state: s.account(a)?.status }));
  gate.resolve();
  await sup.drained();
  expect(await atBarrier).toEqual({ done: true, state: 'offline' });
});

test('a synchronous arrival during the first transaction cannot start a second worker', async () => {
  await using f = fixture();
  const { a, b, sup, s, gate, order } = f;
  const ingest = s.ingest.bind(s);
  s.ingest = (acc, ev, ...args) => {
    if (ev.t === 'typing' && ev.author === 'bulk0') sup.apply(b, batch('live', 1));
    return ingest(acc, ev, ...args);
  };
  sup.apply(a, batch('bulk', 2 * EVENTS_STEP));
  expect(order).toHaveLength(EVENTS_STEP);
  gate.resolve();
  await sup.drained();
  expect(order[EVENTS_STEP]).toBe('live0');
  expect(order).toHaveLength(2 * EVENTS_STEP + 1);
});

test('two accounts cannot reconcile the same roster between chunks, but other work still runs', async () => {
  await using f = fixture();
  const { a, b, c, sup, s, gate, order } = f;
  const target = { kind: 'conversation', nativeId: 'room' } as const;
  s.ingest(s.account(a)!, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
  const ingest = s.ingest.bind(s);
  s.ingest = (acc, ev, ...args) => {
    if (ev.t === 'members') order.push(acc.label);
    return ingest(acc, ev, ...args);
  };
  const members = Array.from({ length: 2 * ROSTER_STEP + 1 }, (_, i) => ({ who: 'member' + i }));
  sup.apply(a, [{ t: 'members', source: 'roster', target, members, complete: true }]);
  sup.apply(b, [
    { t: 'status', status: 'offline' },
    { t: 'members', source: 'roster', target, members: [{ who: 'new' }], complete: true },
  ]);
  sup.apply(c, batch('third', 1));
  gate.resolve();
  await sup.drained();
  // The first snapshot takes three turns to insert and two more to finish its scan.
  // The second takes three turns to shrink that same roster to one member.
  expect(order).toEqual(['bulk', 'offline', 'third0', 'bulk', 'bulk', 'bulk', 'bulk', 'live', 'live', 'live']);
  expect(s.one('SELECT COUNT(*) AS n FROM place_member')).toEqual({ n: 1 });
  expect(s.one('SELECT complete FROM place_member_state')).toEqual({ complete: 1 });
});

test('a stop after rotation carries both tails forward in account order ahead of newer events', async () => {
  await using f = fixture();
  const { a, b, sup: next, s, dir, order, gate } = f;
  // The old process never resumes its background worker. Give the synchronous drain one more turn.
  const sup = new Supervisor(s, { dataDir: dir, repoRoot: dir, hubAdapterUrl: '', inproc: () => null, onFresh: () => {} });
  sup.slices = { budgetMs: 0, pause: () => new Promise(() => {}) };
  sup.apply(a, batch('a', EVENTS_STEP + 3));
  sup.apply(b, batch('b', EVENTS_STEP + 2));
  sup.apply(a, batch('tail', 1));
  let turn = 0;
  expect(sup.settle(1, () => turn++)).toEqual({ applied: EVENTS_STEP, carried: 6, lost: 0 });
  expect(order[EVENTS_STEP]).toBe('b0');
  expect(next.resume(0, () => 0)).toBe(6);
  next.apply(b, batch('recent', 1));
  gate.resolve();
  await next.drained();
  const n = EVENTS_STEP;
  expect(order.slice(2 * n)).toEqual(['a' + n, 'a' + (n + 1), 'a' + (n + 2), 'tail0', 'b' + n, 'b' + (n + 1), 'recent0']);
  expect(next.backlog).toBe(0);
  expect(existsSync(join(dir, PENDING_EVENTS))).toBe(false);
});

test('a later edit and deletion cannot pass the original messages queued by another account', async () => {
  await using f = fixture();
  const { a, b, c, s, sup, order, gate } = f;
  const msg = (nativeId: string, body: string): P.AdapterEvent => ({
    t: 'message', message: { nativeId, body, author: 'peer', conversation: 'room', ts: 10 },
  });
  sup.apply(a, [...batch('bulk', 2 * EVENTS_STEP), msg('first', 'before'), msg('second', 'before'), ...batch('tail', 2 * EVENTS_STEP)]);
  sup.apply(b, [
    ...batch('free', 1),
    msg('first', 'after'),
    { t: 'delete', conversation: 'room', nativeId: 'second' },
    ...batch('done', 1),
  ]);
  sup.apply(c, batch('third', 1));
  gate.resolve();
  await sup.drained();
  expect(order.slice(EVENTS_STEP, EVENTS_STEP + 2)).toEqual(['free0', 'third0']);
  expect(order.indexOf('done0')).toBeLessThan(order.indexOf('tail' + EVENTS_STEP));
  expect(s.one("SELECT body FROM message WHERE native_id = 'first'")).toEqual({ body: 'after' });
  expect(s.one("SELECT deleted, body FROM message WHERE native_id = 'second'")).toEqual({ deleted: 1, body: '' });
  expect(s.droppedTargets()).toHaveLength(0);
});

test('matching native IDs on different networks are independent', async () => {
  await using f = fixture();
  const { a, sup, s, order, gate } = f;
  const other = s.createAccount({ network: 'discord', adapter: 'discord', color: '#000', label: 'Another' });
  const msg: P.AdapterEvent = { t: 'message', message: { nativeId: 'matching', body: 'text', author: 'peer', conversation: 'room', ts: 10 } };
  sup.apply(a, [...batch('bulk', 2 * EVENTS_STEP), msg]);
  sup.apply(other.id, [msg, ...batch('free', 1)]);
  gate.resolve();
  await sup.drained();
  expect(order[EVENTS_STEP]).toBe('free0');
  expect(s.one("SELECT COUNT(*) AS n FROM message WHERE native_id = 'matching'")).toEqual({ n: 2 });
});

test('queued duplicate typing and presence reports collapse without losing changes, stops or messages', async () => {
  await using f = fixture();
  const { a, sup, s, gate } = f;
  const typing: P.AdapterEvent = { t: 'typing', conversation: 'room', author: 'sender' };
  const presence: P.AdapterEvent = { t: 'presence', who: 'sender', state: 'online', devices: ['mobile'], ts: 10 };
  const message: P.AdapterEvent = { t: 'message', message: { nativeId: 'post', author: 'sender', conversation: 'room', body: 'text', ts: 10 } };
  const seen: P.AdapterEvent[] = [];
  const ingest = s.ingest.bind(s);
  s.ingest = (acc, ev, ...args) => {
    seen.push(ev);
    return ingest(acc, ev, ...args);
  };
  const stop = { ...typing, stop: true };
  const later = { ...presence, ts: 15 };
  const away = { ...presence, state: 'idle' } as const;
  const desktop: P.AdapterEvent = { ...presence, devices: ['desktop'] };
  sup.apply(a, [
    ...Array.from({ length: 100 * EVENTS_STEP }, () => ({ ...typing })),
    stop, typing, presence, { ...presence, devices: ['mobile'] }, later, away, desktop, message, message,
  ]);
  gate.resolve();
  await sup.drained();
  expect(seen).toEqual([typing, stop, typing, presence, later, away, desktop, message, message]);
});

test('one hundred single frames get the same turns as a batch, with the barrier on the last commit', async () => {
  await using f = fixture();
  const { a, b, sup, order, gate } = f;
  const n = EVENTS_STEP;
  const commits: number[] = [];
  sup.onApplied = (size) => commits.push(size);
  sup.apply(a, batch('a', 100 * n));
  for (const ev of batch('b', 100)) sup.apply(b, [ev]);
  const done = sup.settled(b).then(() => ({ at: order.length, commits: commits.slice() }));
  gate.resolve();
  await sup.drained();
  expect(await done).toEqual({ at: 4 * n + 100, commits: [n, n, n, n, n, n, n, 5] });
  expect(order.slice(n, 2 * n)).toEqual(Array.from({ length: n }, (_, i) => 'b' + i));
});

test('a failed worker yields control and preserves the tail until the next arrival', async () => {
  await using f = fixture();
  const { a, sup, order, gate } = f;
  let pauses = 0;
  sup.slices.pause = async () => {
    if (++pauses === 1) throw new Error('interrupted slice');
  };
  sup.apply(a, batch('work', 3 * EVENTS_STEP));
  await sup.drained();
  expect(pauses).toBe(1);
  expect(sup.backlog).toBe(2 * EVENTS_STEP);
  gate.resolve();
  sup.apply(a, batch('next', 1));
  await sup.drained();
  expect(order).toEqual([...Array.from({ length: 3 * EVENTS_STEP }, (_, i) => 'work' + i), 'next0']);
});

test('a throw before a commit leaves the original queue head available for recovery', () => {
  const queue = new AdapterQueue(() => 'matrix');
  const events = batch('first', 2);
  queue.push({ account: 'bulk', events: [...events] });
  expect(() => queue.step(() => { throw new Error('interrupted'); })).toThrow('interrupted');
  const seen: P.AdapterEvent[] = [];
  queue.step((_account, part) => void seen.push(...part));
  expect(seen).toEqual(events);
  expect(queue.batches.size).toBe(0);
});

test('prepending earlier work restarts a partial roster from its first member', async () => {
  await using f = fixture();
  const { a, sup, s, dir, gate } = f;
  s.ingest(s.account(a)!, { t: 'space', space: { nativeId: 'shared', kind: 'community', name: 'Shared' } });
  const members = Array.from({ length: ROSTER_STEP + 1 }, (_, i) => ({ who: 'member' + i }));
  sup.apply(a, [{ t: 'members', source: 'roster', space: 'shared', complete: true, members }]);
  const earlier = { t: 'members', source: 'roster', target: { kind: 'space', nativeId: 'shared' }, complete: true, members: [{ who: 'old' }] };
  writeFileSync(join(dir, PENDING_EVENTS), JSON.stringify({ account: a, events: [earlier] }));
  expect(sup.resume(0, () => 0)).toBe(1);
  gate.resolve();
  await sup.drained();
  expect(s.one('SELECT COUNT(*) AS n FROM place_member')).toEqual({ n: members.length });
  expect(sup.backlog).toBe(0);
});

test('multiple medium rosters take separate turns even when the queue starts empty', async () => {
  await using f = fixture();
  const { a, b, s, sup, gate, order } = f;
  const ingest = s.ingest.bind(s);
  s.ingest = (acc, ev, ...args) => {
    if (ev.t === 'members') order.push('members');
    return ingest(acc, ev, ...args);
  };
  const members = Array.from({ length: ROSTER_STEP }, (_, i) => ({ who: 'member' + i }));
  const list: P.AdapterEvent = { t: 'members', space: 'shared', source: 'roster', members, complete: true };
  sup.apply(a, [list, list, list]);
  sup.apply(b, batch('live', 1));
  gate.resolve();
  await sup.drained();
  expect(order).toEqual(['members', 'live0', 'members', 'members']);
});

test('mixed history keeps its messages, presence and typing transitions while another account commits', async () => {
  await using f = fixture();
  const { a, b, s, sup, gate } = f;
  s.ingest(s.account(a)!, { t: 'identity', identity: { nativeId: 'sender', displayName: 'Sender' } });
  const n = 100 * EVENTS_STEP;
  const events: P.AdapterEvent[] = [];
  for (let i = 0; i < n; i += 4) {
    events.push(
      { t: 'message', live: false, message: { conversation: 'room', author: 'sender', nativeId: 'post' + i, body: 'history', ts: 10 + i } },
      { t: 'typing', conversation: 'room', author: 'sender' },
      { t: 'presence', who: 'sender', state: i === n - 4 ? 'idle' : 'online', ts: i + 1 },
      { t: 'typing', conversation: 'room', author: 'sender', stop: true },
    );
  }
  const stored = () => s.one<{ n: number }>('SELECT COUNT(*) AS n FROM message')!.n;
  sup.apply(a, events);
  sup.apply(b, [{ t: 'message', live: true, message: { conversation: 'other', author: 'peer', nativeId: 'live', body: 'new', ts: 42 } }]);
  const atCommit = sup.settled(b).then(stored);
  gate.resolve();
  await sup.drained();
  expect(await atCommit).toBe(EVENTS_STEP / 4 + 1);
  expect(stored()).toBe(n / 4 + 1);
  const sender = hubId('idn', 'matrix', 'sender');
  expect(s.presenceNow.get(sender)?.state).toBe('idle');
  expect(s.typers.typing(hubId('cnv', 'matrix', 'room'), sender)).toBe(false);
  expect(s.flush().filter((e) => e.t === 'typing').length).toBe(n / 2);
});

for (const busy of [true, false]) {
  test(`a ${busy ? 'locked' : 'failed'} roster frees the shared place for a waiting account`, async () => {
    await using f = fixture();
    const { a, b, sup, s, gate } = f;
    const target = { kind: 'space', nativeId: 'shared' } as const;
    s.ingest(s.account(a)!, { t: 'space', space: { nativeId: 'shared', kind: 'community', name: 'Shared' } });
    const seen: string[] = [];
    const ingest = s.ingest.bind(s);
    s.ingest = (acc, ev, ...args) => {
      if (ev.t === 'members') {
        seen.push(acc.label);
        if (seen.length === 1)
          throw Object.assign(new Error('interrupted first chunk'), { code: busy ? 'SQLITE_BUSY' : 'SQLITE_CONSTRAINT' });
      }
      return ingest(acc, ev, ...args);
    };
    const members = Array.from({ length: ROSTER_STEP + 1 }, (_, i) => ({ who: 'member' + i }));
    sup.apply(a, [...batch('bulk', EVENTS_STEP), { t: 'members', source: 'roster', space: 'shared', members, complete: true }]);
    sup.apply(b, [{ t: 'members', source: 'roster', target, members: [{ who: 'other' }], complete: true }]);
    gate.resolve();
    await sup.drained();
    expect(seen).toEqual(['bulk', 'live']);
    expect(sup.heldEvents).toBe(busy ? 1 : 0);
    if (busy) {
      sup.retryHeld();
      await sup.drained();
      expect(seen).toEqual(['bulk', 'live', 'bulk', 'bulk', 'bulk']);
    }
    expect(sup.backlog).toBe(0);
  });
}

test('a roster continuation that does no work does not count the previous chunk twice', () => {
  const q = new AdapterQueue(() => 'matrix');
  q.push({ account: 'first', events: [{ t: 'members', source: 'roster', space: 'shared', members: [], complete: true }] });
  const first = q.step((_account, _events, progress) => {
    progress!.work = ROSTER_STEP;
    return true;
  });
  expect(first).toBe(ROSTER_STEP);
  // The place disappeared between turns, so the store returns before visiting any members.
  expect(q.step(() => {})).toBe(1);
});

test('a held account resuming midway through a competing roster restarts that snapshot', () => {
  let held = true;
  const q = new AdapterQueue(() => 'matrix', (id) => held && id === 'first');
  const members = Array.from({ length: ROSTER_STEP + 1 }, (_, i) => ({ who: 'member' + i }));
  for (const account of ['first', 'second']) {
    q.push({ account, events: [{ t: 'members', source: 'roster', space: 'shared', members, complete: true }] });
  }
  q.step((id, _, progress) => {
    expect(id).toBe('second');
    progress!.offset = ROSTER_STEP;
    return true;
  });
  held = false;
  q.restartBlockedRosters();
  const turns: [string, number][] = [];
  while (q.runnable) q.step((id, _, progress) => void turns.push([id, progress!.offset]));
  expect(turns).toEqual([['first', 0], ['second', 0]]);
});

test('a held turn spanning frames replays the failed suffix once and passes its barrier after commit', async () => {
  await using f = fixture();
  const { a, b, sup, order, s, gate } = f;
  const ingest = s.ingest.bind(s);
  let locked = true;
  s.ingest = (acc, ev, ...args) => {
    if (locked && ev.t === 'typing' && ev.author === 'frame7')
      throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
    return ingest(acc, ev, ...args);
  };
  sup.apply(a, batch('bulk', 2 * EVENTS_STEP));
  for (const ev of batch('frame', 40)) sup.apply(b, [ev]);
  const done = sup.settled(b);
  gate.resolve();
  await sup.drained();
  expect(sup.heldEvents).toBe(40 - 7 + 1);
  locked = false;
  sup.retryHeld();
  await sup.drained();
  expect(await done).toBe(true);
  expect(order.filter((name) => name.startsWith('frame'))).toEqual(Array.from({ length: 40 }, (_, i) => 'frame' + i));
  expect(sup.backlog).toBe(0);
});

test('a live message from a second account stops typing after an earlier queued start', async () => {
  await using f = fixture();
  const { a, b, s, sup, gate } = f;
  sup.apply(a, [...batch('bulk', 2 * EVENTS_STEP), { t: 'typing', conversation: 'room', author: 'sender' }]);
  sup.apply(b, [{ t: 'message', live: true, message: { conversation: 'room', author: 'sender', nativeId: 'post', body: 'done', ts: 10 } }]);
  gate.resolve();
  await sup.drained();
  expect(s.typers.typing(hubId('cnv', 'matrix', 'room'), hubId('idn', 'matrix', 'sender'))).toBe(false);
});

for (const createdBy of ['conversation', 'message']) {
  test(`a read waits for another account's queued ${createdBy} to create the chat`, async () => {
    await using f = fixture();
    const { a, b, s, sup, gate } = f;
    const first: P.AdapterEvent = { t: 'message', message: { nativeId: 'post', body: 'text', author: 'peer', conversation: 'room', ts: 10 } };
    sup.apply(a, [
      ...batch('bulk', 2 * EVENTS_STEP),
      createdBy === 'message' ? first : { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } },
    ]);
    sup.apply(b, [{ t: 'read', conversation: 'room', upToTs: 10 }, first]);
    gate.resolve();
    await sup.drained();
    expect(s.one('SELECT last_read_ts, unread FROM vantage WHERE account_id = ?', b)).toEqual({ last_read_ts: 10, unread: 0 });
  });
}

test('a reply cannot pass a queued original and report a missing target', async () => {
  await using f = fixture();
  const { a, b, s, sup, gate } = f;
  const post = { nativeId: 'original', body: 'text', author: 'peer', conversation: 'room', ts: 10 };
  sup.apply(a, [...batch('bulk', 2 * EVENTS_STEP), { t: 'message', message: post }]);
  sup.apply(b, [{ t: 'message', message: { ...post, nativeId: 'response', replyTo: post.nativeId, ts: 20 } }]);
  gate.resolve();
  await sup.drained();
  expect(s.one("SELECT reply_to_id FROM message WHERE native_id = 'response'")).toEqual({ reply_to_id: hubId('msg', 'matrix', 'original') });
  expect(s.droppedTargets()).toHaveLength(0);
});

test('the last voice snapshot and status win across accounts, including moves between channels', async () => {
  await using f = fixture();
  const { a, b, c, s, sup, gate } = f;
  s.setRetention({ ...s.retention(), adversarial: true, voice: true });
  const voice = (conversation: string, who: string): P.AdapterEvent => ({ t: 'voice', conversation, members: [{ who }] });
  sup.apply(a, [
    ...batch('bulk', 2 * EVENTS_STEP),
    { t: 'voiceStatus', conversation: 'room', text: 'Earlier' },
    voice('room', 'first'),
    voice('left', 'moving'),
  ]);
  sup.apply(b, [{ t: 'voiceStatus', conversation: 'room', text: 'Later' }, voice('room', 'second')]);
  sup.apply(c, [voice('right', 'moving')]);
  gate.resolve();
  await sup.drained();
  const room = hubId('cnv', 'matrix', 'room');
  expect(s.one('SELECT status FROM voice_channel WHERE conversation_id = ?', room)).toEqual({ status: 'Later' });
  expect(s.one('SELECT identity_id FROM voice_member WHERE conversation_id = ?', room)).toEqual({ identity_id: hubId('idn', 'matrix', 'second') });
  expect(s.one('SELECT conversation_id FROM voice_member WHERE identity_id = ?', hubId('idn', 'matrix', 'moving')))
    .toEqual({ conversation_id: hubId('cnv', 'matrix', 'right') });
});

test('shared events keep their order across frames even when network lookup fails', () => {
  const queue = new AdapterQueue(() => { throw new Error('database is locked'); });
  for (const account of ['a', 'b', 'a']) queue.push({ account, events: batch('shared', 1) });
  queue.push({ account: 'c', events: batch('other', 1) });
  const order: string[] = [];
  while (queue.batches.size) queue.step((id) => void order.push(id));
  expect(order).toEqual(['a', 'b', 'c', 'a']);
});

test('a failed outer commit holds every frame including its marker until replay', async () => {
  await using f = fixture();
  const { a, b, s, sup, gate } = f;
  sup.apply(a, batch('bulk', EVENTS_STEP + 1));
  for (let i = 0; i < 4; i++) {
    sup.apply(b, [{ t: 'message', message: { nativeId: 'post' + i, body: 'text', author: 'peer', conversation: 'room', ts: 10 + i } }]);
  }
  let finished = false;
  const done = sup.settled(b).then((ok) => finished = ok);
  const db = s.db;
  const tx = db.transaction.bind(db);
  let full = true;
  try {
    db.transaction = ((fn: () => void) => db.inTransaction || !full ? tx(fn) : tx(() => {
      fn();
      full = false;
      throw Object.assign(new Error('commit failed'), { code: 'SQLITE_FULL' });
    })) as typeof db.transaction;
    gate.resolve();
    await sup.drained();
  } finally {
    db.transaction = tx;
  }
  expect(sup.heldEvents).toBe(5);
  expect(finished).toBe(false);
  expect(s.one('SELECT COUNT(*) AS n FROM message')).toEqual({ n: 0 });
  sup.retryHeld();
  await sup.drained();
  expect(await done).toBe(true);
  expect(s.one('SELECT COUNT(*) AS n FROM message')).toEqual({ n: 4 });
  expect(sup.backlog).toBe(0);
});
