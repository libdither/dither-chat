import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityStore } from '../src/activity.ts';
import { Delivery, CONVERSATION_EVERY } from '../src/delivery.ts';
import { Devices } from '../src/devices.ts';
import { STALE_LIVE_MS, STALE_SOUND_MS } from '../src/latenews.ts';
import { Notifier } from '../src/notify.ts';
import { NotifyQueue } from '../src/notify-queue.ts';
import { PushService } from '../src/push.ts';
import { createNotifications } from '../src/runtime/notifications.ts';
import { Store } from '../src/store.ts';
import type { TableRow } from '../src/store/rows.generated.ts';
import { Triage } from '../src/triage.ts';
import { generateVapidKeys } from '../src/webpush.ts';
import { memTempDir } from './fixtures/memdir.ts';

const start = Date.UTC(2026, 2, 1);
const time = (ms: number) => setSystemTime(new Date(start + ms));
beforeEach(() => time(0));
afterEach(() => setSystemTime());

function world() {
  const dir = memTempDir('notification-jobs-');
  const open = () => new Store(join(dir, 'queue.sqlite'), () => null);
  let store = open();
  const account = store.createAccount({ network: 'matrix', label: 'Test', color: '#000', adapter: 'matrix' });
  store.ingest(account, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
  const tag = store.one<{ id: string }>('SELECT id FROM conversation')!.id;
  let serial = 0;
  let desk = false;
  const attempts: { id: string; extra: Record<string, unknown>; ttl?: number }[] = [];
  const responses: (number | Error)[] = [];
  const keys = generateVapidKeys();
  const sub = (name: string) => ({ endpoint: 'https://relay.invalid/' + name, p256dh: keys.publicKey, auth: Buffer.alloc(16, 2).toString('base64url') });
  function setup() {
    const activity = new ActivityStore(store);
    const triage = new Triage(store, activity);
    const devices = new Devices(store, triage);
    const delivery = new Delivery(store, triage);
    delivery.liveDesktop = () => desk;
    delivery.keepTop = 3_600_000;
    delivery.restore();
    const push = new PushService(store, generateVapidKeys(), 'test', {});
    push.allow = () => true;
    const send = push.sendOne.bind(push);
    push.sendOne = (row, title, body, tag, extra, ts, sound, ttl) => {
      attempts.push({ id: row.id, extra, ttl });
      return send(row, title, body, tag, extra, ts, sound, ttl);
    };
    push.transport = (async () => {
      const result = responses.shift() ?? 201;
      if (result instanceof Error) throw result;
      return new Response('', { status: result });
    }) as unknown as typeof fetch;
    const server = {
      watched: () => false, watchedOnPhone: () => false, warm: async () => {}, notify() {}, hasDevice: () => false,
      presence: () => ({ desktops: +desk }), usingChat: () => false, replyFields: () => ({}),
    };
    const deps = { store, activity, delivery, push, devices, server, onSound: () => {} };
    const jobs = new NotifyQueue(deps);
    const notifier = new Notifier({ ...deps, jobs });
    return { ...deps, triage, jobs, notifier };
  }
  let hub = setup();
  const phone = hub.push.subscribe(sub('mobile'), 'Android', true)!;
  const ingest = () => store.ingest(account, { t: 'message', live: true,
    message: { nativeId: String(++serial), conversation: 'room', author: 'peer', ts: Date.now(), body: 'Line ' + serial } })[0];
  function plan(decision: 'push' | 'quiet' = 'push', capped = false) {
    const id = ingest();
    store.db.transaction(() => {
      store.triageDone(id);
      store.setTriage(id, { decision, reasons: [], score: 1, decidedBy: 'rules' });
      hub.notifier.message('Room', 'Update', tag, id, [], {}, 'message', decision, 1, { capped });
    })();
    return id;
  }
  return {
    get hub() { return hub; }, tag, phone, attempts, responses, plan, ingest, sub,
    job: (device = phone) => store.one<TableRow<'notify_job'>>('SELECT * FROM notify_job WHERE device = ? AND tag = ?', device, tag),
    state: () => hub.delivery.state(tag)!,
    holdNext() {
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<Response>();
      const transport = hub.push.transport;
      hub.push.transport = (() => {
        hub.push.transport = transport;
        entered.resolve();
        return reply.promise;
      }) as unknown as typeof fetch;
      return { entered: entered.promise, answer(status: number) { reply.resolve(new Response('', { status })); } };
    },
    async run() { hub.jobs.start(); await hub.jobs.wake(); },
    away(value: boolean) { desk = !value; hub.delivery.presenceChanged(); },
    read(ts = Date.now()) { store.markRead(tag, ts); hub.jobs.read(tag); },
    reopen() {
      hub.jobs.stop();
      store.db.close();
      store = open();
      hub = setup();
    },
    [Symbol.dispose]() {
      hub.jobs.stop();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a committed decision survives shutdown before the first relay request, with activity disabled', async () => {
  using w = world();
  const { store, triage, activity, server, push } = w.hub;
  activity.setSettings({ enabled: false });
  const warm = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  server.warm = () => { entered.resolve(); return warm.promise; };
  const id = w.ingest();
  triage.decide = async () => ({ decision: 'push', score: 1, title: 'Room', body: 'Example', reasons: [], decidedBy: 'rules' });
  const runtime = createNotifications({ ...w.hub, attention: { triaged() {} }, loud: { prefs: () => ({ computerFirst: true }) },
    timers: { every() {} } } as unknown as Parameters<typeof createNotifications>[0]);
  runtime.connect(server as unknown as Parameters<typeof runtime.connect>[0], push);
  runtime.start();
  await entered.promise;
  await runtime.pending();
  expect(store.one('SELECT decision FROM triage WHERE message_id = ?', id)).toEqual({ decision: 'push' });
  expect(store.takePendingTriage(0)).toBeEmpty();
  expect(w.state()).toMatchObject({ message_id: id, revision: 1, nid: null });
  expect(w.job()).toMatchObject({ revision: 1, sound: 1 });
  runtime.stop();
  warm.resolve();
  w.reopen();
  await w.run();
  expect(w.attempts).toHaveLength(1);
  expect(w.attempts[0].extra).toMatchObject({ revision: 1, messageId: id, alert: true, ts: start });
  expect(w.job()).toBeNull();
});

test('network, 502 and 429 back off durably, without sending early or extending the TTL', async () => {
  using w = world();
  w.responses.push(new Error('offline'), 502, 429);
  w.plan();
  await w.run();
  expect(w.job()).toMatchObject({ attempts: 1, not_before: start + 1000, expires_at: start + STALE_LIVE_MS });
  expect(w.job()!.last_error).toContain('offline');
  w.reopen();
  time(999);
  await w.run();
  expect(w.attempts).toHaveLength(1);
  time(1000);
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ attempts: 2, not_before: start + 3000 });
  expect(w.job()!.last_error).toContain('502');
  time(3000);
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ attempts: 3, not_before: start + 7000 });
  time(7000);
  await w.hub.jobs.wake();
  expect(w.attempts.map(x => x.ttl)).toEqual([86400, 86399, 86397, 86393]);
  expect(w.job()).toBeNull();
});

for (const status of [404, 410, 413]) test('permanent refusal ' + status + ' removes the job', async () => {
  using w = world();
  w.plan();
  w.responses.push(status);
  await w.run();
  expect(w.job()).toBeNull();
  expect(w.hub.push.devices()).toHaveLength(status === 413 ? 1 : 0);
});

test('subscription renewal moves a backed-off job and removal cancels it', async () => {
  using w = world();
  w.plan();
  w.responses.push(502);
  await w.run();
  const next = w.hub.push.subscribe(w.sub('next'), '', true, w.sub('mobile').endpoint)!;
  expect(w.job()).toBeNull();
  expect(w.job(next)).toMatchObject({ device: next, attempts: 1, revision: 1, sound: 1 });
  w.hub.push.remove({ endpoint: w.sub('next').endpoint });
  expect(w.job(next)).toBeNull();
});

test('desktop and phone deadlines expire independently, and a stale Sound can only update silently', async () => {
  using w = world();
  const desktop = w.hub.push.subscribe(w.sub('desk'), 'Desktop')!;
  w.plan();
  expect(w.job(desktop)!.expires_at).toBe(start + 600_000);
  time(STALE_SOUND_MS + 1);
  w.responses.push(502);
  await w.run();
  expect(w.attempts).toHaveLength(1);
  expect(w.attempts[0]).toMatchObject({ id: w.phone, extra: { alert: false } });
  expect(w.job(desktop)).toBeNull();
  expect(w.job()!.sound).toBe(0);
  time(STALE_LIVE_MS);
  await w.hub.jobs.wake();
  expect(w.job()).toBeNull();
  expect(w.attempts).toHaveLength(1);
});

test('a silent replacement keeps an unaccepted Sound, with its original deadline', async () => {
  using w = world();
  w.plan();
  time(1000);
  const id = w.plan('quiet');
  expect(w.job()).toMatchObject({ revision: 2, sound: 1, sound_revision: 1, sound_ts: start });
  await w.run();
  expect(w.attempts).toHaveLength(1);
  expect(w.attempts[0].extra).toMatchObject({ messageId: id, revision: 2, soundRevision: 1, alert: true, tier: 'push' });
});

for (const status of [201, 502]) test('a late ' + status + ' leaves the newer preview and settles only the original Sound', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  time(1000);
  const id = w.plan('quiet');
  expect(w.job()).toMatchObject({ revision: 2, sound_revision: 1 });
  relay.answer(status);
  await drained;
  expect(w.attempts).toHaveLength(2);
  expect(w.attempts[1].extra).toMatchObject({ messageId: id, alert: status !== 201, revision: 2 });
  expect(w.job()).toBeNull();
});

for (const swept of [false, true]) test('a read during relay delivery queues a targeted clear, read sweep ran=' + swept, async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  w.hub.store.markRead(w.tag, start);
  if (swept) {
    w.hub.jobs.read(w.tag);
    expect(w.job()).toBeNull();
  }
  w.responses.push(502);
  relay.answer(201);
  await drained;
  expect(w.job()).toMatchObject({ action: 'clear', attempts: 1, up_to: start });
  expect(w.state().read_ts).toBe(start);
  expect(w.hub.store.dirty.extra.filter(e => e.t === 'cleared')).toEqual([{ t: 'cleared', reads: [{ id: w.tag, upTo: start }] }]);
  w.reopen();
  time(1000);
  await w.run();
  expect(w.job()).toBeNull();
  expect(w.hub.store.one('SELECT 1 FROM active_notification WHERE tag = ?', w.tag)).toBeNull();
});

test('an old endpoint disappearing during rotation cannot retire the replacement job', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  const next = w.hub.push.subscribe(w.sub('next'), '', true, w.sub('mobile').endpoint)!;
  relay.answer(410);
  await drained;
  expect(w.attempts.map(a => a.id)).toEqual([w.phone, next]);
  expect(w.job(next)).toBeNull();
  expect(w.hub.store.one('SELECT ts FROM active_notification WHERE target_id = ? AND tag = ?', next, w.tag)).toEqual({ ts: start });
});

test('an Android preview accepted after a read gets a clear through the refreshed line', async () => {
  using w = world();
  w.hub.devices.hello('phone', 'Android', w.sub('mobile').endpoint, start, true, true);
  w.plan('quiet', true);
  await w.run();
  time(1000);
  w.plan('quiet', true);
  time(6000);
  const relay = w.holdNext();
  const refreshing = w.hub.notifier.flushRefreshes();
  await relay.entered;
  w.read();
  await w.hub.jobs.wake();
  expect(w.job()).toBeNull();
  w.responses.push(502);
  relay.answer(201);
  await refreshing;
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ action: 'clear', up_to: start + 1000, attempts: 1 });
});

for (const read of [true, false]) test('only the newest capped line flushes at the original deadline, read=' + read, async () => {
  using w = world();
  w.plan('quiet', true);
  await w.run();
  time(1000);
  w.plan('quiet', true);
  time(2000);
  const id = w.plan('quiet', true);
  expect(w.state()).toMatchObject({ flush_at: start + CONVERSATION_EVERY, flush_id: id });
  w.reopen();
  if (read) w.read();
  time(CONVERSATION_EVERY - 1);
  await w.run();
  expect(w.attempts).toHaveLength(1);
  time(CONVERSATION_EVERY);
  await w.hub.jobs.wake();
  await w.hub.jobs.wake();
  expect(w.state().flush_at).toBeNull();
  expect(w.attempts).toHaveLength(read ? 1 : 2);
  if (!read) expect(w.attempts[1].extra).toMatchObject({ messageId: id, alert: false, ts: start + 2000 });
});

for (const mode of ['unread', 'read', 'expired']) test('computer-first phone handoff after restart when ' + mode, async () => {
  using w = world();
  w.away(false);
  w.plan();
  await w.run();
  expect(w.attempts[0].extra.alert).toBe(false);
  expect(w.state().desk_muted_ts).toBe(start);
  w.reopen();
  if (mode === 'read') w.read();
  time(mode === 'expired' ? STALE_SOUND_MS : 60_000);
  w.away(true);
  await w.run();
  await w.hub.jobs.wake();
  expect(w.state().desk_muted_ts).toBeNull();
  expect(w.attempts).toHaveLength(mode === 'unread' ? 2 : 1);
  if (mode === 'unread') expect(w.attempts[1].extra).toMatchObject({ alert: true, revision: 2, soundRevision: 1 });
});

test('presence changes during warm-up keep the same Sound identity across phones and previews', async () => {
  using w = world();
  w.hub.push.subscribe(w.sub('other'), 'Android', true);
  const { push } = w.hub;
  const send = push.sendOne.bind(push);
  push.sendOne = (...args) => {
    w.away(false);
    return send(...args);
  };
  w.plan();
  await w.run();
  expect(w.attempts.map(a => a.extra.alert)).toEqual([true, false]);
  push.sendOne = send;
  time(1000);
  const id = w.plan('quiet');
  await w.hub.jobs.wake();
  expect(w.state()).toMatchObject({ desk_muted_ts: start, desk_muted_revision: 1 });
  w.away(true);
  await w.hub.jobs.wake();
  const handoff = w.attempts.filter(a => a.extra.revision === 3);
  expect(handoff).toHaveLength(1);
  expect(handoff[0].id).toBe(w.attempts[1].id);
  expect(handoff[0].extra).toMatchObject({ alert: true, messageId: id, soundRevision: 1 });
});

test('a rule set during warm-up wins, and a read cancels a failed send before restart', async () => {
  using w = world();
  const { devices, server } = w.hub;
  server.warm = async () => { devices.setRule(w.phone, 'conversation', w.tag, 'none'); };
  w.plan();
  await w.run();
  expect(w.attempts).toBeEmpty();
  expect(w.job()).toBeNull();
  devices.setRule(w.phone, 'conversation', w.tag, null);
  server.warm = async () => {};
  time(1000);
  w.responses.push(502);
  w.plan();
  await w.hub.jobs.wake();
  expect(w.job()!.attempts).toBe(1);
  w.read();
  expect(w.state().read_ts).toBe(start + 1000);
  expect(w.job()).toBeNull();
  w.reopen();
  await w.run();
  expect(w.attempts).toHaveLength(1);
});
