import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityStore } from '../src/activity.ts';
import { Delivery, ACTIVE_MS, CONVERSATION_EVERY } from '../src/delivery.ts';
import { Devices } from '../src/devices.ts';
import { STALE_LIVE_MS, STALE_SOUND_MS } from '../src/latenews.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailTriage } from '../src/mail/triage.ts';
import { FakeNoticeSource } from '../src/notices/fake.ts';
import { Notices } from '../src/notices/index.ts';
import { FakeClock } from './fixtures/clock.ts';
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

function world(clock?: FakeClock) {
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
    const deps = { store, activity, delivery, push, devices, server, clock, onSound: () => {} };
    const jobs = new NotifyQueue(deps);
    const notifier = new Notifier({ ...deps, jobs });
    return { ...deps, triage, jobs, notifier };
  }
  let hub = setup();
  const phone = hub.push.subscribe(sub('mobile'), 'Android', true)!;
  const ingest = (ts = Date.now(), room = 'room') => store.ingest(account, { t: 'message', live: true,
    message: { nativeId: String(++serial), conversation: room, author: 'peer', ts, body: 'Line ' + serial } })[0];
  function plan(decision: 'push' | 'quiet' = 'push', capped = false,
    options: { ts?: number; room?: string; mention?: boolean; forced?: boolean } = {}) {
    const room = options.room ?? 'room';
    if (options.room) store.ingest(account, { t: 'conversation', conversation: { nativeId: room, shape: 'group', name: 'Room' } });
    const target = store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', room)!.id;
    const id = ingest(options.ts, room);
    if (options.mention) store.db.query('UPDATE message SET mentions_self = 1 WHERE id = ?').run(id);
    store.db.transaction(() => {
      store.triageDone(id);
      store.setTriage(id, { decision, reasons: [], score: 1, decidedBy: 'rules' });
      hub.notifier.message('Room', 'Update', target, id, [], {}, 'message', decision, 1, { capped, rule: options.forced });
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
  expect(w.attempts[0]).toMatchObject({ id: w.phone, extra: { alert: false, tier: 'quiet' } });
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
    expect(w.job()).toMatchObject({ action: 'clear', up_to: start });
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

test('a failed flush waits for its error timer without blocking another tag', async () => {
  const clock = new FakeClock(start);
  using w = world(clock);
  for (const room of ['one', 'two']) {
    w.plan('quiet', true, { room });
    w.plan('quiet', true, { room, ts: start + 1 });
  }
  await w.run();
  const { delivery } = w.hub;
  const plan = delivery.plan.bind(delivery);
  let calls = 0;
  delivery.plan = (...args) => {
    if (++calls === 2) throw new Error('second trailing update failed');
    return plan(...args);
  };
  await clock.advance(CONVERSATION_EVERY);
  expect(calls).toBe(2);
  expect(w.hub.store.raw('SELECT tag FROM notify_state WHERE flush_at IS NOT NULL')).toHaveLength(1);
  expect(clock.pending).toBe(1);
  await clock.advance(4999);
  expect(w.attempts).toHaveLength(3);
  await clock.advance(1);
  expect(w.attempts).toHaveLength(4);
  expect(clock.pending).toBe(0);
});

test('rollback after planning cannot publish a live page event', async () => {
  using w = world();
  let events = 0;
  w.hub.server.notify = () => { events++; };
  await w.run();
  expect(() => w.hub.store.db.transaction(() => {
    w.plan();
    throw new Error('abort');
  })()).toThrow('abort');
  await w.hub.jobs.wake();
  expect(events).toBe(0);
  expect(w.attempts).toBeEmpty();
  w.plan();
  await w.hub.jobs.wake();
  expect(events).toBe(1);
});

test('a dropped replacement restores the earlier failed clear', async () => {
  using w = world();
  w.plan();
  await w.run();
  w.responses.push(502);
  w.read();
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ action: 'clear', attempts: 1 });
  time(100);
  w.plan();
  w.hub.server.warm = async () => { w.hub.devices.setRule(w.phone, 'conversation', w.tag, 'none'); };
  w.responses.push(502);
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ action: 'clear', up_to: start, attempts: 1 });
  time(1100);
  await w.hub.jobs.wake();
  expect(w.job()).toBeNull();
  expect(w.hub.store.one('SELECT 1 FROM active_notification WHERE target_id = ?', w.phone)).toBeNull();
});

test('startup clears a device accepted after a read and shutdown', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  w.read();
  w.hub.jobs.stop();
  relay.answer(201);
  await drained;
  expect(w.job()).toMatchObject({ action: 'clear', up_to: start });
  expect(w.hub.store.one('SELECT ts FROM active_notification WHERE target_id = ?', w.phone)).toEqual({ ts: start });
  w.reopen();
  w.responses.push(502);
  await w.run();
  expect(w.job()).toMatchObject({ action: 'clear', up_to: start, attempts: 1 });
});

for (const handoff of [true, false]) test('a mention keeps eligibility through an unaddressed Show, handoff=' + handoff, async () => {
  using w = world();
  w.hub.devices.setRule(w.phone, 'conversation', w.tag, 'mentions');
  w.away(!handoff);
  if (!handoff) w.responses.push(502);
  const id = w.plan('push', false, { mention: true, forced: true });
  await w.run();
  time(1000);
  w.plan('quiet');
  w.hub.server.watched = () => true;
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(2);
  expect(w.attempts[1].extra).toMatchObject({ messageId: id, alert: true, soundRevision: 1, soundUntil: start + STALE_SOUND_MS });
});

test('a partial read of an out-of-order preview cannot retire its newer Sound', async () => {
  using w = world();
  const id = w.plan();
  w.plan('quiet', false, { ts: start - 1000 });
  w.read(start - 1000);
  expect(w.job()).toMatchObject({ sound: 1, sound_message_id: id });
  await w.run();
  expect(w.attempts[0].extra).toMatchObject({ messageId: id, alert: true, ts: start });
});

test('a deleted silent follow-up falls back to the unread desk-muted trigger', async () => {
  using w = world();
  w.away(false);
  const id = w.plan();
  await w.run();
  time(1000);
  const follow = w.plan('quiet');
  w.hub.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(follow);
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts[1].extra).toMatchObject({ messageId: id, alert: true, soundRevision: 1 });
});

test('handoff covers an Android preview refresh but keeps the original sound deadline', async () => {
  using w = world();
  w.hub.devices.hello('phone', 'Android', w.sub('mobile').endpoint, start, true, true);
  w.away(false);
  const id = w.plan();
  await w.run();
  time(1000);
  w.plan('quiet', true);
  time(6000);
  await w.hub.notifier.flushRefreshes();
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts[1].extra).toMatchObject({ messageId: id, ts: start + 1000, alert: true, soundUntil: start + STALE_SOUND_MS });
});

test('a mobile browser that sounded gets no duplicate handoff when another phone was muted', async () => {
  using w = world();
  w.hub.push.remove({ id: w.phone });
  const mobile = w.hub.push.subscribe(w.sub('pwa'), 'Safari on iOS')!;
  w.plan();
  await w.run();
  expect(w.hub.store.one('SELECT phone_sound_at FROM active_notification WHERE target_id = ?', mobile)).toEqual({ phone_sound_at: start });
  const other = w.hub.push.subscribe(w.sub('other'), 'Android', true)!;
  w.hub.store.db.query(`UPDATE notify_state SET desk_muted_id = message_id, desk_muted_ts = trigger_ts, desk_muted_revision = revision`).run();
  await w.hub.jobs.wake();
  expect(w.attempts.map(a => a.id)).toEqual([mobile, other]);
});

test('a cached active visit cannot delay handoff at the scheduled idle deadline', async () => {
  const clock = new FakeClock(start);
  using w = world(clock);
  const { store, delivery } = w.hub;
  store.db.query(`INSERT INTO visit (id, device, device_label, view, start_at, end_at, active, source, updated_at)
    VALUES ('example', 'desk', 'Desktop', 'inbox', ?, ?, 1, 'rail', ?)`).run(start, start, start);
  w.plan();
  await w.run();
  await clock.advance(ACTIVE_MS);
  expect(delivery.inUse(clock.now())).toBe(true);
  expect(w.attempts).toHaveLength(1);
  await clock.advance(1);
  expect(w.attempts.map(a => a.extra.alert)).toEqual([false, true]);
});

test('computer presence during warm-up does not start the phone burst until handoff', async () => {
  using w = world();
  w.hub.server.warm = async () => w.away(false);
  w.plan();
  await w.run();
  expect(w.state().phone_sound_at).toBeNull();
  w.hub.server.warm = async () => {};
  time(1000);
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.state().phone_sound_at).toBe(start + 1000);
});

test('one backed-off job cannot retire a subscription in an hour', async () => {
  using w = world();
  w.hub.store.db.query('UPDATE push_subscription SET created_at = 0').run();
  w.responses.push(...Array(21).fill(502));
  w.plan();
  await w.run();
  for (let attempt = 1; attempt <= 20; attempt++) {
    expect(w.job()?.attempts).toBe(attempt);
    time(w.job()!.not_before - start);
    await w.hub.jobs.wake();
  }
  expect(w.hub.push.devices()).toHaveLength(1);
  expect(w.job()!.attempts).toBe(21);
});

test('a stale 410 cannot delete fresh keys registered at the same endpoint', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  const keys = generateVapidKeys();
  w.hub.push.subscribe({ ...w.sub('mobile'), p256dh: keys.publicKey }, 'Android', true);
  relay.answer(410);
  await drained;
  expect(w.attempts.map(a => a.id)).toEqual([w.phone, w.phone]);
  expect(w.hub.push.devices()).toHaveLength(1);
  expect(w.job()).toBeNull();
});

test('a nearly day-old chat expires at its source deadline', async () => {
  using w = world();
  w.plan('push', false, { ts: start - STALE_LIVE_MS + 1000 });
  expect(w.job()?.expires_at).toBe(start + 1000);
  time(1000);
  await w.run();
  expect(w.attempts).toBeEmpty();
});

// Use the actual inbox sources and schemas, with no adapter or sync running.
function sources(w: ReturnType<typeof world>) {
  const { triage, store, notifier } = w.hub;
  const db = store.db;
  const mail = new MailHub({ db, backend: new FakeMailBackend(), log() {} });
  triage.inbox.register(mailTriage(mail)!.source());
  const notices = new Notices({ store, triage, link: new FakeNoticeSource() });
  triage.inbox.register(notices.source());
  db.query("INSERT INTO mail_account (id, kind, label, color, created_at) VALUES ('box', 'imap', 'Mail', '#000', ?)").run(start);
  db.query(`INSERT INTO mail_thread (id, account_id, subject_key, subject, first_at, last_at)
    VALUES ('mth_test', 'box', 'news', 'News', ?, ?)`).run(start, start);
  const common = { title: 'Update', body: 'Example', reasons: [], level: 'push' as const, importance: 1, addressed: true };
  return {
    mail(id: string, ts: number, subject = 'News', notify = true) {
      db.query(`INSERT INTO mail_message (id, account_id, thread_id, thread_by, subject, date, received_at, from_name)
        VALUES (?, 'box', 'mth_test', 'new', ?, ?, ?, 'Sender')`).run(id, subject, ts, ts);
      if (notify) expect(notifier.mail({ ...common, ts, threadId: 'mth_test', accountId: 'box', messageId: id, look: { network: 'email' } })).toBe(true);
    },
    notice(id: string, ts: number) {
      db.transaction(() => {
        db.query(`INSERT OR REPLACE INTO notice (id, account, native_id, grp, source, title, urgency, at, decision, created_at)
          VALUES (?, 'alerts', ?, 'ntg_test', 'github', 'Update', 'high', ?, 'push', ?)`).run(id, id, ts, ts);
        expect(notifier.notice({ ...common, id, ts, group: 'ntg_test', look: { network: 'notice' } })).toBe(true);
        db.query('UPDATE notice SET delivered = 1, shown_ts = at WHERE id = ?').run(id);
      })();
    },
    job: () => store.one<TableRow<'notify_job'>>('SELECT * FROM notify_job WHERE device = ?', w.phone),
    [Symbol.dispose]() { mail.stop(); },
  };
}

for (const kind of ['mail', 'notice'] as const) test('a new unread ' + kind + ' can move the read watermark backwards', async () => {
  using w = world();
  using items = sources(w);
  items[kind]('first', start);
  await w.run();
  for (const [id, ts] of [['same', start], ['earlier', start - 1000]] as const) {
    w.hub.store.db.exec('UPDATE mail_message SET seen = 1; UPDATE notice SET unread = 0, shown_ts = NULL');
    w.hub.jobs.read();
    await w.hub.jobs.wake();
    items[kind](kind === 'notice' ? 'first' : id, ts);
    await w.hub.jobs.wake();
  }
  expect(w.attempts.map(a => a.extra.ts)).toEqual([start, start, start - 1000]);
});

test('a retry drops the specific mail marked seen with earlier unread mail in the same thread', async () => {
  using w = world();
  using items = sources(w);
  items.mail('older', start - 1000, 'Earlier', false);
  items.mail('newer', start);
  w.responses.push(502);
  await w.run();
  expect(items.job()?.attempts).toBe(1);
  w.hub.store.db.exec("UPDATE mail_message SET seen_local = 1 WHERE id = 'newer'");
  time(1000);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(1);
  expect(items.job()).toBeNull();
});

for (const change of ['decision', 'rule']) test('a muted notice is rechecked before retry after a changed ' + change, async () => {
  using w = world();
  using items = sources(w);
  items.notice('first', start);
  w.responses.push(502);
  await w.run();
  expect(items.job()?.attempts).toBe(1);
  if (change === 'decision') w.hub.store.db.exec("UPDATE notice SET decision = 'silent', title = 'Muted'");
  else w.hub.store.setRule('conversation', 'ntg_test', 'none');
  time(1000);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(1);
  expect(items.job()).toBeNull();
});

for (const kind of ['mail', 'notice', 'code'] as const) test(kind + ' expires at its original freshness limit', async () => {
  using w = world();
  using items = sources(w);
  const ts = start - (kind === 'code' ? 15 : 60) * 60_000 + 1000;
  if (kind === 'notice') items.notice('first', ts);
  else items.mail('first', ts, kind === 'code' ? 'Re: Verification code' : 'Update');
  expect(items.job()?.expires_at).toBe(start + 1000);
  time(1000);
  await w.run();
  expect(w.attempts).toBeEmpty();
  expect(items.job()).toBeNull();
});

test('failed phone attempts leave the durable burst untouched for a fresh Sound', async () => {
  using w = world();
  const first = w.plan('push', false, { mention: true });
  w.responses.push(502, 502);
  await w.run();
  time(1000);
  await w.hub.jobs.wake();
  expect(w.state()).toMatchObject({ phone_sound_at: null, phone_sender: null, phone_ping_at: null });
  expect(w.hub.store.one("SELECT phone_sound_at FROM active_notification WHERE target_id = ''")).toEqual({ phone_sound_at: null });
  expect(w.hub.store.one('SELECT 1 FROM active_notification WHERE target_id = ?', w.phone)).toBeNull();
  w.hub.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(first);
  time(2000);
  const next = w.plan();
  await w.hub.jobs.wake();
  expect(w.attempts[2].extra).toMatchObject({ messageId: next, alert: true, soundRevision: 2 });
  expect(w.state().phone_sound_at).toBe(start + 2000);
});

test('a phone burst is reserved during delivery and committed only on acceptance', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  expect(w.state().phone_sound_at).toBeNull();
  time(1000);
  w.plan();
  expect(w.job()).toMatchObject({ revision: 2, sound_revision: 1 });
  relay.answer(201);
  await drained;
  expect(w.attempts.map(a => a.extra.alert)).toEqual([true, false]);
  expect(w.state().phone_sound_at).toBe(start + 1000);
});

test('a partial read cancelling a replacement restores a clear even while newer lines are unread', async () => {
  using w = world();
  w.plan();
  await w.run();
  w.responses.push(502, 502, 502);
  w.read();
  await w.hub.jobs.wake();
  expect(w.job()?.action).toBe('clear');
  time(2000);
  w.plan('quiet');
  w.plan('quiet', false, { ts: start + 1000 });
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ action: 'send', attempts: 1 });
  w.read(start + 1000);
  await w.hub.jobs.wake();
  expect(w.job()).toMatchObject({ action: 'clear', attempts: 1, up_to: start + 1000 });
  expect(w.hub.store.one("SELECT ts FROM active_notification WHERE target_id = ''")).toEqual({ ts: start + 2000 });
});

test('a hard stop before relay acceptance leaves a recoverable device row even without a global row', async () => {
  using w = world();
  const relay = w.holdNext();
  w.plan();
  const drained = w.run();
  await relay.entered;
  expect(w.hub.store.one('SELECT ts, dispatching FROM active_notification WHERE target_id = ?', w.phone))
    .toEqual({ ts: start, dispatching: 1 });
  w.hub.store.markRead(w.tag, start);
  w.hub.delivery.read(start);
  expect(w.job()).toBeNull();
  w.reopen();
  relay.answer(201);
  await drained;
  w.responses.push(502);
  await w.run();
  expect(w.job()).toMatchObject({ action: 'clear', attempts: 1, up_to: start, revision: 2 });
});

test('a refresh accepted during handoff warm-up advances the last displayed line', async () => {
  using w = world();
  w.hub.devices.hello('phone', 'Android', w.sub('mobile').endpoint, start, true, true);
  w.away(false);
  w.plan();
  await w.run();
  time(1000);
  const line = w.plan('quiet', true);
  time(6000);
  w.away(true);
  w.hub.server.warm = () => w.hub.notifier.flushRefreshes();
  await w.hub.jobs.wake();
  expect(w.attempts[1].extra).toMatchObject({ alert: true, seenMessageId: line, ts: start + 1000 });
});

test('a deleted delivered preview keeps the visible watermark and the original activity ID through handoff and clear', async () => {
  using w = world();
  w.hub.activity.setSettings({ enabled: true, retentionDays: 30 });
  w.away(false);
  const id = w.plan();
  await w.run();
  const nid = w.state().nid;
  expect(nid).toBeTruthy();
  time(1000);
  const preview = w.plan('quiet');
  await w.hub.jobs.wake();
  expect(w.state().nid).not.toBe(nid);
  w.hub.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(preview);
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts[2].extra).toMatchObject({ alert: true, ts: start + 1000, messageId: id, nid });
  w.read(start);
  expect(w.job()).toMatchObject({ action: 'clear', up_to: start + 1000 });
  expect(w.hub.store.one("SELECT 1 FROM active_notification WHERE target_id = ''")).toBeNull();
  await w.hub.jobs.wake();
  expect(w.job()).toBeNull();
});

for (const forced of [false, true]) test('a weaker Sound at the desk cannot erase stronger handoff eligibility, forced=' + forced, async () => {
  using w = world();
  if (!forced) w.hub.devices.setRule(w.phone, 'conversation', w.tag, 'mentions');
  w.away(false);
  const id = w.plan('push', false, { mention: !forced, forced });
  await w.run();
  time(1000);
  w.plan();
  await w.hub.jobs.wake();
  expect(w.state()).toMatchObject({ desk_muted_id: id, desk_muted_revision: 1 });
  w.hub.server.watched = () => forced;
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts.find(a => a.extra.alert)?.extra).toMatchObject({ messageId: id, soundRevision: 1 });
});

test('distinct forced handoffs with equal timestamps retain different Sound revisions', async () => {
  using w = world();
  for (let i = 0; i < 2; i++) {
    w.away(false);
    w.plan('push', false, { forced: true });
    await w.run();
    w.away(true);
    await w.hub.jobs.wake();
  }
  expect(w.attempts.filter(a => a.extra.alert).map(a => a.extra.soundRevision)).toEqual([1, 3]);
});

test('a handoff blocked by a device rule cannot resend an allowed silent preview', async () => {
  using w = world();
  w.away(false);
  w.plan();
  await w.run();
  time(1000);
  w.plan('quiet', false, { mention: true });
  await w.hub.jobs.wake();
  w.hub.devices.setRule(w.phone, 'conversation', w.tag, 'mentions');
  w.away(true);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(2);
  expect(w.job()).toBeNull();
});

test('a deleted carried Sound cannot deliver a silent follow-up to desktop', async () => {
  using w = world();
  const desk = w.hub.push.subscribe(w.sub('desk'), 'Desktop')!;
  const sound = w.plan();
  time(1000);
  w.plan('quiet');
  expect(w.job(desk)?.sound).toBe(1);
  w.hub.store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(sound);
  await w.run();
  expect(w.attempts.map(a => a.id)).toEqual([w.phone]);
});

test('an expired carried Sound stays quiet on later retries even under a retained push tier', async () => {
  using w = world();
  w.plan();
  time(STALE_SOUND_MS - 1000);
  w.plan('quiet');
  time(STALE_SOUND_MS);
  w.responses.push(502);
  await w.run();
  expect(w.job()).toMatchObject({ sound: 0, quiet_only: 1 });
  time(STALE_SOUND_MS + 1000);
  await w.hub.jobs.wake();
  expect(w.attempts.map(a => a.extra.tier)).toEqual(['quiet', 'quiet']);
});

for (const cap of ['none', 'digest', 'quiet'] as const) test('a retry respects a new chat cap of ' + cap, async () => {
  using w = world();
  w.plan();
  w.responses.push(502);
  await w.run();
  if (cap === 'quiet') w.hub.delivery.chatLevel = () => cap;
  else w.hub.store.setRule('conversation', w.tag, cap);
  time(1000);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(cap === 'quiet' ? 2 : 1);
  if (cap === 'quiet') expect(w.attempts[1].extra).toMatchObject({ tier: 'quiet', alert: false });
  expect(w.job()).toBeNull();
});

test('a muted mail thread drops its retry', async () => {
  using w = world();
  using items = sources(w);
  items.mail('first', start);
  w.responses.push(502);
  await w.run();
  w.hub.store.db.exec('UPDATE mail_thread SET muted = 1');
  time(1000);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(1);
  expect(items.job()).toBeNull();
});

for (const cap of ['quiet', 'digest', 'rule']) test('a retry respects a changed notice cap of ' + cap, async () => {
  using w = world();
  using items = sources(w);
  items.notice('first', start);
  w.responses.push(502);
  await w.run();
  if (cap === 'rule') w.hub.store.setRule('conversation', 'ntg_test', 'digest');
  else w.hub.store.db.query('UPDATE notice SET decision = ?').run(cap);
  time(1000);
  await w.hub.jobs.wake();
  expect(w.attempts).toHaveLength(cap === 'quiet' ? 2 : 1);
  if (cap === 'quiet') expect(w.attempts[1].extra).toMatchObject({ tier: 'quiet', alert: false });
  expect(items.job()).toBeNull();
});

test('a source already past its deadline creates no job', () => {
  using w = world();
  w.plan('quiet', false, { ts: start - STALE_LIVE_MS });
  expect(w.job()).toBeNull();
});

test('a broken handoff waits on its own deadline while an unrelated send proceeds', async () => {
  const clock = new FakeClock(start);
  using w = world(clock);
  w.away(false);
  const first = w.plan();
  await w.run();
  const { devices } = w.hub;
  const quiet = devices.quietOn.bind(devices);
  devices.quietOn = (tag, addressed) => {
    if (tag === w.tag) throw new Error('device lookup failed');
    return quiet(tag, addressed);
  };
  w.away(true);
  const other = w.plan('push', false, { room: 'other' });
  await w.hub.jobs.wake();
  expect(w.attempts[1].extra).toMatchObject({ messageId: other, alert: true });
  expect(w.state()).toMatchObject({ desk_muted_id: first, handoff_retry_at: start + 5000 });
  devices.quietOn = quiet;
  await clock.advance(5000);
  expect(w.attempts[2].extra).toMatchObject({ messageId: first, soundRevision: 1, alert: true });
  expect(clock.pending).toBe(0);
});

test('a recent mobile browser Sound refreshes both pruning and handoff markers', async () => {
  using w = world();
  w.hub.push.remove({ id: w.phone });
  const mobile = w.hub.push.subscribe(w.sub('pwa'), 'Safari on iOS')!;
  w.plan();
  await w.run();
  time(1000);
  w.plan('push', false, { forced: true });
  await w.hub.jobs.wake();
  expect(w.hub.store.one('SELECT at, ts, phone_sound_at, phone_sound_revision FROM active_notification WHERE target_id = ?', mobile))
    .toEqual({ at: start + 1000, ts: start + 1000, phone_sound_at: start + 1000, phone_sound_revision: 2 });
});

test('the second concurrent DM is priced after the first Sound reaches the relay', async () => {
  using w = world();
  const { store, server, push, triage } = w.hub;
  const at = new Date(2026, 4, 12, 14).getTime();
  setSystemTime(new Date(at));
  const account = store.accounts()[0]!;
  store.ingest(account, { t: 'status', status: 'online', self: { nativeId: 'self', isSelf: true } });
  const add = (name: string) => {
    store.ingest(account, { t: 'identity', identity: { nativeId: name, contact: true, displayName: name } });
    store.ingest(account, { t: 'conversation', conversation: { nativeId: name, shape: 'direct', participants: ['self', name] } });
    return store.ingest(account, { t: 'message', live: true, message: {
      nativeId: name, conversation: name, author: name, ts: at, body: name,
    } })[0]!;
  };
  const first = add('first');
  const second = add('second');
  const started = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  const left = Promise.withResolvers<number>();
  const right = Promise.withResolvers<number>();
  let active = 0;
  triage.judge = async body => {
    if (++active === 2) started.resolve();
    return body === 'first' ? left.promise : right.promise;
  };
  const save = store.setMetaValue;
  store.setMetaValue = (key, value) => {
    save(key, value);
    if (key === 'last_sound_at') accepted.resolve();
  };
  const runtime = createNotifications({ ...w.hub, attention: { triaged() {} }, loud: { prefs: () => ({ computerFirst: true }) },
    timers: { every() {} } } as unknown as Parameters<typeof createNotifications>[0]);
  runtime.connect(server as unknown as Parameters<typeof runtime.connect>[0], push);
  try {
    runtime.start();
    await started.promise;
    setSystemTime(new Date(at + 1000));
    left.resolve(0.95);
    await accepted.promise;
    setSystemTime(new Date(at + 61_000));
    right.resolve(0.06);
    await runtime.judgments();
    const row = (id: string) => store.one<{ decision: string; moment: string }>(
      "SELECT decision, json_extract(loud_view, '$.moment') AS moment FROM triage WHERE message_id = ?", id,
    )!;
    expect(row(first).decision).toBe('push');
    expect(JSON.parse(row(second).moment)).toContain('burst5');
    expect(row(second).decision).toBe('quiet');
    expect(w.attempts.filter(a => a.extra.alert === true)).toHaveLength(1);
  } finally {
    await runtime.stop();
  }
});

for (const phase of ['warm', 'retry', 'handoff']) {
  test(`dismissing Show cancels an upgraded Sound during ${phase}`, async () => {
    using w = world();
    const { activity, store, notifier, server } = w.hub;
    activity.setSettings({ enabled: true, retentionDays: 365 });
    const id = w.plan('quiet');
    await w.run();
    const show = w.state().nid!;
    expect(w.attempts[0].extra.alert).toBe(false);
    const dismiss = () => store.db.query('UPDATE notification SET dismissed_at = ? WHERE id = ?').run(Date.now(), show);
    if (phase === 'warm') server.warm = async () => { dismiss(); };
    if (phase === 'retry') w.responses.push(502);
    if (phase === 'handoff') w.away(false);
    time(1000);
    store.setTriage(id, { decision: 'push', reasons: [], score: 1, decidedBy: 'rules' });
    notifier.message('Room', 'Update', w.tag, id, [], {}, 'message', 'push', 1);
    await w.run();
    if (phase !== 'warm') {
      expect(phase === 'retry' ? w.job()?.attempts : w.state().desk_muted_id).toBe(phase === 'retry' ? 1 : id);
      dismiss();
      w.away(true);
      time(ACTIVE_MS + 10_000);
      await w.run();
    }
    expect(w.attempts.filter(a => a.extra.alert === true)).toHaveLength(phase === 'retry' ? 1 : 0);
    expect(w.job()).toBeNull();
  });
}

test('dismissing an older notification does not suppress a delayed new message', async () => {
  using w = world();
  const { activity, store, notifier } = w.hub;
  activity.setSettings({ enabled: true, retentionDays: 365 });
  w.plan('quiet');
  await w.run();
  const shown = w.state().nid!;
  time(2000);
  store.db.query('UPDATE notification SET dismissed_at = ? WHERE id = ?').run(Date.now(), shown);
  time(1000);
  const acc = store.accounts()[0]!;
  const [second] = store.ingest(acc, { t: 'message', live: true, message: {
    nativeId: 'delayed-b', conversation: 'room', author: 'ann', ts: start + 1000, body: 'delayed urgent',
  } });
  store.setTriage(second!, { decision: 'push', reasons: [], score: 1, decidedBy: 'rules' });
  notifier.message('Room', 'delayed urgent', w.tag, second!, [], {}, 'message', 'push', 1, { rule: true });
  await w.run();
  expect(w.attempts.filter(a => a.extra.messageId === second && a.extra.alert === true)).toHaveLength(1);
});

test('concurrent DM model answers released together serialize burst pricing', async () => {
  using w = world();
  const { store, server, push, triage } = w.hub;
  const at = new Date(2026, 4, 12, 14).getTime();
  setSystemTime(new Date(at));
  const account = store.accounts()[0]!;
  store.ingest(account, { t: 'status', status: 'online', self: { nativeId: 'self', isSelf: true } });
  const add = (name: string) => {
    store.ingest(account, { t: 'identity', identity: { nativeId: name, contact: true, displayName: name } });
    store.ingest(account, { t: 'conversation', conversation: { nativeId: name, shape: 'direct', participants: ['self', name] } });
    return store.ingest(account, { t: 'message', live: true, message: {
      nativeId: name, conversation: name, author: name, ts: at, body: name,
    } })[0]!;
  };
  const first = add('first-sim');
  const second = add('second-sim');
  const started = Promise.withResolvers<void>();
  const left = Promise.withResolvers<number>();
  const right = Promise.withResolvers<number>();
  let active = 0;
  triage.judge = async body => {
    if (++active === 2) started.resolve();
    return body === 'first-sim' ? left.promise : right.promise;
  };
  const runtime = createNotifications({ ...w.hub, attention: { triaged() {} }, loud: { prefs: () => ({ computerFirst: true }) },
    timers: { every() {} } } as unknown as Parameters<typeof createNotifications>[0]);
  runtime.connect(server as unknown as Parameters<typeof runtime.connect>[0], push);
  try {
    runtime.start();
    await started.promise;
    setSystemTime(new Date(at + 1000));
    left.resolve(0.95);
    right.resolve(0.06);
    await runtime.judgments();
    const row = (id: string) => store.one<{ decision: string; moment: string }>(
      "SELECT decision, json_extract(loud_view, '$.moment') AS moment FROM triage WHERE message_id = ?", id,
    )!;
    expect(row(first).decision).toBe('push');
    expect(JSON.parse(row(second).moment)).toContain('burst5');
    expect(row(second).decision).toBe('quiet');
    expect(w.attempts.filter(a => a.extra.alert === true)).toHaveLength(1);
  } finally {
    await runtime.stop();
  }
});
