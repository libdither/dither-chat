import { expect, setSystemTime, test } from 'bun:test';
import { worker } from '../../../scripts/push-worker-fixture.ts';
import { createNotifications } from '../src/runtime/notifications.ts';
import { ActivityStore } from '../src/activity.ts';
import { ALERT_PIN, Attention, type ConvState } from '../src/attention.ts';
import { BrowserClears } from '../src/clears.ts';
import { Delivery } from '../src/delivery.ts';
import { Devices } from '../src/devices.ts';
import { Notifier } from '../src/notify.ts';
import { loadWorld, Rebuild, seenAt } from '../src/rankhistory.ts';
import { inboxImportance, storedValue } from '../src/value.ts';
import { SendQueue } from '../src/sendqueue.ts';
import { pushPayload } from '../src/webpush.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const MIN = 60_000;
const start = new Date(2026, 4, 12, 14).getTime();

function timeline() {
  const store = new Store(':memory:', () => null);
  const account = store.createAccount({ network: 'matrix', label: 'Test', color: '#000', adapter: 'matrix' });
  store.ingest(account, { t: 'status', status: 'online', self: { nativeId: 'self', displayName: 'Me' } });
  const acc = store.account(account.id)!;
  for (const peer of ['left', 'right']) {
    store.ingest(acc, { t: 'identity', identity: { nativeId: peer, displayName: peer, contact: true } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: peer, shape: 'direct', participants: ['self', peer] } });
  }
  const cid = (name: string) => store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', name)!.id;
  let now = start;
  const activity = new ActivityStore(store);
  activity.setSettings({ enabled: true, retentionDays: 365 });
  const phone = { watching: null as string | null };
  activity.usingChat = () => phone.watching !== null;
  const triage = new Triage(store, activity);
  triage.judge = async (body) => body.includes('now') ? 0.9 : 0.01;
  const delivery = new Delivery(store, triage);
  delivery.keepTop = 60 * MIN;
  triage.momentOf = (at) => ({ desk: delivery.inUse(at), sinceSound: null });
  const att = new Attention(store, triage, () => now);
  att.rescoreAll();
  const sync = () => {
    const changes = store.flush();
    att.sync(changes.flatMap((ev) => ev.t === 'conversation' ? [ev.conversation.id] : []));
    while (att.busy) att.sync([]);
  };
  const ingest = (minute: number, name: string, body: string) => {
    now = start + minute * MIN;
    const [id] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'line-' + minute, conversation: name, author: name, body, ts: now } });
    sync();
    return id;
  };
  const pushes: { phone: boolean; desk: boolean; tier: unknown }[] = [];
  const notifier = new Notifier({
    store, activity, delivery, devices: new Devices(store, triage), now: () => now,
    server: { watched: () => false, watchedOnPhone: (id) => id === phone.watching, notify: () => {}, warm: async () => {} },
    push: {
      desktops: () => ['desktop'],
      notify: async (_title, _body, _cid, extra, skip, level, opts) => {
        const phone = level === 'push' && extra.alert !== false;
        const desk = !skip?.includes('desktop') && (opts?.desktopAlert ?? phone);
        pushes.push({ phone, desk, tier: extra.tier });
        return { devices: 2, accepted: 2 };
      },
    },
  });
  async function arrive(minute: number, name: string, body: string) {
    const id = ingest(minute, name, body);
    const d = (await triage.decide(id, now))!;
    store.setTriage(id, d, d.facts);
    att.triaged(id, d);
    if (d.decision === 'push' || d.decision === 'quiet') {
      notifier.message(d.title, d.body, cid(name), id, d.reasons, {}, 'message', d.decision, d.score, { rule: d.forced });
      await notifier.last;
    }
    sync();
    return d;
  }
  return { store, att, activity, triage, delivery, sync, ingest, arrive, pushes, phone, left: cid('left'), right: cid('right'), [Symbol.dispose]: () => store.db.close() };
}

test('DM timeline through triage, grouped delivery, read receipts, presence and inbox ordering', async () => {
  using f = timeline();
  const score = (cid: string) => f.att.view(cid)!.score;
  expect((await f.arrive(0, 'left', 'call now')).decision).toBe('push');
  expect((await f.arrive(1, 'right', 'later')).decision).toBe('quiet');
  expect(score(f.left)).toBeGreaterThan(score(f.right) + 900);
  expect((await f.arrive(30, 'left', 'later')).decision).toBe('quiet');
  expect(score(f.left)).toBeGreaterThan(ALERT_PIN);
  expect((await f.arrive(33, 'left', 'call now')).decision).toBe('push');
  expect(f.pushes[2]).toEqual({ tier: 'push', phone: false, desk: false });
  expect(f.pushes[3]).toEqual({ tier: 'push', phone: true, desk: true });

  const read = start + 33 * MIN;
  f.store.markRead(f.left, read);
  f.sync();
  expect(f.delivery.read(read)).toEqual([{ id: f.left, upTo: read }]);
  expect(score(f.left)).toBeLessThan(ALERT_PIN);
  expect(score(f.left)).toBeLessThan(score(f.right));

  f.delivery.liveDesktop = () => true;
  f.store.setRule('conversation', f.left, 'all');
  expect((await f.arrive(40, 'left', 'at the desk')).forced).toBe(true);
  expect(f.pushes[4]).toEqual({ tier: 'push', phone: false, desk: true });
  f.store.setRule('conversation', f.left, null);
  f.delivery.liveDesktop = () => false;
  expect((await f.arrive(42, 'left', 'call now')).decision).toBe('push');
  expect(f.pushes[5]).toEqual({ tier: 'push', phone: true, desk: false });
  expect(score(f.left)).toBeGreaterThan(ALERT_PIN);
  f.store.setRule('conversation', f.left, 'all');
  await f.arrive(43, 'left', 'another alert');
  expect(f.pushes[6]).toEqual({ tier: 'push', phone: true, desk: true });

  f.phone.watching = f.right;
  await f.arrive(44, 'right', 'call now');
  expect(f.pushes).toHaveLength(7);
  expect(score(f.right)).toBeLessThan(ALERT_PIN);
  expect(f.store.one('SELECT why FROM push_skip WHERE conversation_id = ?', f.right)).toEqual({ why: 'watched' });
  f.store.markRead(f.right, start + 44 * MIN);
  f.sync();
  expect(score(f.left)).toBeGreaterThan(score(f.right) + 900);
});

test('an older escalation pins across an Inbox follow-up without counting either message twice', () => {
  using f = timeline();
  const first = f.ingest(1, 'left', 'please call');
  const next = f.ingest(2, 'left', 'ok');
  const apply = (id: string, decision: 'quiet' | 'digest' | 'push', previous?: 'quiet') => {
    const d = { decision, reasons: [decision === 'push' ? 'Call' : 'Update'], score: 0.8, decidedBy: 'model' as const };
    f.store.setTriage(id, d);
    f.att.triaged(id, d, previous);
    f.sync();
  };
  const state = (): ConvState => JSON.parse(f.store.one<{ state: string }>('SELECT state FROM conv_feature WHERE conversation_id = ?', f.left)!.state);
  apply(first, 'quiet');
  apply(next, 'digest');
  const before = state().pushed;
  apply(first, 'push', 'quiet');
  expect(state().pushed).toBe(before);
  expect(state().lastPush?.id).toBe(next);
  expect(f.att.view(f.left)!.score).toBeGreaterThan(ALERT_PIN);
  expect(f.att.view(f.left)!.reasons).toContain('Alerted you: Call');
  // A swipe between the two timestamps applies to the alert, even with the newer unread Inbox row.
  f.store.db.query("INSERT INTO notification (id, kind, conversation_id, sent_at, dismissed_at) VALUES ('swipe', 'message', ?, ?, ?)").run(f.left, start + MIN, start + MIN + 1);
  f.att.rescoreAll(start + 2 * MIN);
  expect(f.att.view(f.left)!.score).toBeLessThan(ALERT_PIN);
});

test('a read on one account settles the shared alert even while another badge lags', async () => {
  using f = timeline();
  const other = f.store.createAccount({ network: 'matrix', label: 'Second', color: '#111', adapter: 'matrix' });
  f.store.ingest(other, { t: 'conversation', conversation: { nativeId: 'left', shape: 'direct' } });
  await f.arrive(0, 'left', 'call now');
  expect(f.att.view(f.left)!.score).toBeGreaterThan(ALERT_PIN);
  f.store.ingest(other, { t: 'read', conversation: 'left', upToTs: start });
  f.sync();
  expect(f.delivery.read(start)).toEqual([{ id: f.left, upTo: start }]);
  expect(f.att.view(f.left)!.score).toBeLessThan(ALERT_PIN);
});

test('a recovered Sound for A updates the row through B and reaches the worker as an audible escalation', async () => {
  setSystemTime(new Date(start));
  try {
    using f = timeline();
    const { store, activity, triage, delivery } = f;
    let offline = true;
    triage.judge = async (body) => {
      if (offline) throw new Error('offline');
      return body.includes('now') ? 0.9 : 0.01;
    };
    const checks = new Map<number, () => Promise<void>>();
    const deps = {
      store, activity, triage, delivery, attention: f.att, devices: new Devices(store, triage),
      loud: { prefs: () => ({ computerFirst: true }) },
      timers: { every() {}, after(fn: () => Promise<void>, ms: number) { checks.set(ms, fn); } },
    };
    const runtime = createNotifications(deps as unknown as Parameters<typeof createNotifications>[0]);
    const visible: { tag: string; data: { ts: number } }[] = [];
    const client = worker({ showing: visible });
    const accepted = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const sent = activity.sentOne.bind(activity);
    activity.sentOne = (nid, result) => {
      sent(nid, result);
      const { message_id } = store.one<{ message_id: string }>('SELECT message_id FROM notification WHERE id = ?', nid)!;
      accepted.get(message_id + (result.sounds ? '/sound' : '/show'))?.resolve();
    };
    const server = {
      presence: () => ({ desktops: 0 }), usingChat: () => false, watched: () => false,
      replyFields: (_cid: string, id: string) => ({ canReply: true, replyTo: id }), warm: async () => {}, notify() {},
    };
    store.db.exec(`INSERT INTO push_subscription (id,endpoint,p256dh,auth,label,created_at,clears)
      VALUES ('phone','mock','stub','stub','Android',0,1)`);
    const relay = {
      browsers: new BrowserClears(store.db),
      async sendOne(_registration: unknown, title: string, body: string, conversationId: string, extra: Record<string, unknown>) {
        await client.push(pushPayload(title, body, conversationId, extra));
        return { ok: true, device: 'phone' };
      },
    };
    runtime.connect(server as any, relay as any);
    const a = f.ingest(0, 'left', 'call now');
    accepted.set(a + '/show', Promise.withResolvers<void>());
    runtime.start();
    await runtime.pending();
    await runtime.judgments();
    await accepted.get(a + '/show')!.promise;
    expect(client.shown[0].o).toMatchObject({ tag: f.left, silent: true, data: { ts: start, messageId: a } });
    expect(checks.has(20_000)).toBe(true);

    offline = false;
    setSystemTime(new Date(start + 10_000));
    const b = f.ingest(1 / 6, 'left', 'later');
    accepted.set(b + '/show', Promise.withResolvers<void>());
    runtime.triageLater([b]);
    await runtime.pending();
    await runtime.judgments();
    await accepted.get(b + '/show')!.promise;
    expect(client.shown[1].o).toMatchObject({ tag: f.left, silent: true, data: { ts: start + 10_000, messageId: b } });
    visible.push({ tag: f.left, data: client.shown[1].o.data });

    setSystemTime(new Date(start + 20_000));
    accepted.set(a + '/sound', Promise.withResolvers<void>());
    await checks.get(20_000)!();
    await accepted.get(a + '/sound')!.promise;
    expect(client.shown[2].o).toMatchObject({ tag: f.left, silent: false, renotify: true, data: { ts: start + 10_000, messageId: a } });
    expect(client.shown[2].o.body).toContain('later');
    const data = client.shown[2].o.data;
    expect(data).toMatchObject({ messageId: a, replyTo: a, seenMessageId: b });
    await client.click(data, 'reply', 'Ready');
    const reply = client.fetched.find((r) => r.url === '/api/conversations/' + f.left + '/send')!.body;
    expect(reply).toEqual({ body: 'Ready', replyTo: a, seenUpTo: { id: b } });
    const queue = new SendQueue(store, {
      send: async () => Response.json({}), watched: () => false, broadcast() {}, files: () => [], dropFiles() {},
    });
    try {
      const row = queue.accept(f.left, reply, { answered: true });
      expect((await queue.settled(row.clientId)).state).toBe('sent');
      // The old watermark would have held it for B.
      expect(queue.accept(f.left, { ...reply, seenUpTo: { id: a } }, { answered: true }).state).toBe('held');
    } finally {
      queue.stop();
    }
    expect(store.metaValue('last_sound_at')).toBe(start + 20_000);
    runtime.stop();
    const restarted = createNotifications(deps as unknown as Parameters<typeof createNotifications>[0]);
    expect(triage.momentOf!(start + 30_000).sinceSound).toBe(10_000);
    restarted.stop();
  } finally {
    setSystemTime();
  }
});

test('inline reply watermark follows live arrival order when two messages share a timestamp', async () => {
  using f = timeline();
  const acc = f.store.accounts()[0]!;
  const ts = start + 10 * MIN;
  const [a] = f.store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'tied-1', conversation: 'left', author: 'left', body: 'first', ts } });
  const [b] = f.store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'tied-2', conversation: 'left', author: 'left', body: 'second', ts } });
  // Give the lexicographically larger ID the earlier arrival_seq and the smaller ID the later arrival_seq.
  const [firstId, secondId] = a > b ? [a, b] : [b, a];
  f.store.db.query('UPDATE message SET arrival_seq = 1001 WHERE id = ?').run(firstId);
  f.store.db.query('UPDATE message SET arrival_seq = 1002 WHERE id = ?').run(secondId);
  expect(firstId > secondId).toBe(true);
  for (const id of [firstId, secondId]) {
    const d = (await f.triage.decide(id, ts))!;
    f.store.setTriage(id, d, d.facts);
  }
  const g = f.delivery.gather(f.left, firstId, 'push');
  expect(g?.seenMessageId).toBe(secondId);
  // Even when triggered by secondId itself, seenMessageId is omitted (defaults to secondId), never reversed to firstId.
  expect(f.delivery.gather(f.left, secondId, 'push')?.seenMessageId).toBeUndefined();
  const queue = new SendQueue(f.store, {
    send: async () => Response.json({}), watched: () => false, broadcast() {}, files: () => [], dropFiles() {},
  });
  try {
    const row = queue.accept(f.left, { body: 'Got both', seenUpTo: { id: g!.seenMessageId! } }, { answered: true });
    expect((await queue.settled(row.clientId)).state).toBe('sent');
    // The lexicographically larger firstId would have held the reply for secondId.
    expect(queue.accept(f.left, { body: 'Stale watermark', seenUpTo: { id: firstId } }, { answered: true }).state).toBe('held');
  } finally {
    queue.stop();
  }
});

test('a full model pool never stalls fast delivery, then judges a DM before one coalesced group burst', async () => {
  setSystemTime(new Date(start));
  using f = timeline();
  const { store, activity, triage, delivery } = f;
  const account = store.accounts()[0]!;
  const calls: string[] = [];
  const blocked = Promise.withResolvers<number>();
  activity.featuresInTriage = true;
  const warmed = Promise.withResolvers<boolean>();
  const scan = activity.featuresSliced.bind(activity);
  activity.featuresSliced = async (cid, ...args) => {
    if (cid === f.left) warmed.resolve(!!store.one(`SELECT 1 FROM triage JOIN notification USING(message_id)
      WHERE conversation_id = ? AND value_json IS NOT NULL`, cid));
    return scan(cid, ...args);
  };
  const bothStarted = Promise.withResolvers<void>();
  const dmStarted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<number>();
  const events: { messageId: string; level?: string; alert?: boolean }[] = [];
  const shutdownStarted = Promise.withResolvers<AbortSignal>();
  triage.judge = async (body, signal) => {
    calls.push(body);
    if (calls.length === 2) bothStarted.resolve();
    if (body.startsWith('busy')) return blocked.promise;
    if (body === 'dm') {
      dmStarted.resolve();
      return answer.promise;
    }
    if (body === 'shutdown') {
      shutdownStarted.resolve(signal!);
      return new Promise<number>(() => {});
    }
    return 0.01;
  };
  const add = (room: string, body: string) => store.ingest(account, {
    t: 'message', live: true, message: { nativeId: body, conversation: room, author: 'peer', ts: start, body, mentionsSelf: true },
  })[0]!;
  const server = {
    presence: () => ({ desktops: 0 }), usingChat: () => false, watched: () => false,
    notify: (event: typeof events[number]) => events.push(event), warm: async () => {},
  };
  const runtime = createNotifications({
    store, activity, triage, delivery, attention: f.att, devices: new Devices(store, triage),
    loud: { prefs: () => ({ computerFirst: true }) }, timers: { every() {} },
  } as unknown as Parameters<typeof createNotifications>[0]);
  runtime.connect(server as any, { browsers: new BrowserClears(store.db) } as any);
  try {
    for (const nativeId of ['a', 'b', 'burst']) {
      store.ingest(account, { t: 'conversation', conversation: { nativeId, shape: 'group', participants: ['self', 'peer'] } });
    }
    add('a', 'busy-a');
    add('b', 'busy-b');
    runtime.start();
    await bothStarted.promise;
    const burst = Array.from({ length: 10 }, (_, i) => add('burst', 'group-' + i));
    const dm = f.ingest(0, 'left', 'dm');
    runtime.triageLater([...burst, dm]);
    await runtime.pending();
    expect(store.takePendingTriage(0)).toEqual([]);
    expect(calls).toEqual(['busy-a', 'busy-b']);
    const row = () => store.one(`SELECT decision, json_extract(value_json, '$.confidence') AS confidence FROM triage WHERE message_id = ?`, dm);
    expect(row()).toEqual({ decision: 'quiet', confidence: 0.5 });
    expect(delivery.state(f.left)).toMatchObject({ band: 'quiet', revision: 1 });
    expect(events.filter((e) => e.messageId === dm)).toMatchObject([{ level: 'quiet' }]);
    expect(await warmed.promise).toBe(true);
    const initial = storedValue(store.one<{ value_json: string }>('SELECT value_json FROM triage WHERE message_id = ?', dm)!.value_json)!;
    blocked.resolve(0.01);
    await dmStarted.promise;
    expect(calls[2]).toBe('dm');
    setSystemTime(new Date(start + 10_000));
    answer.resolve(0.95);
    await runtime.judgments();
    expect(calls).toEqual(['busy-a', 'busy-b', 'dm', 'group-9']);
    expect(row()).toEqual({ decision: 'push', confidence: 0.9 });
    expect(delivery.state(f.left)).toMatchObject({ band: 'push', revision: 2, alert_id: dm });
    expect(events.filter((e) => e.messageId === dm && !e.level && e.alert !== false)).toHaveLength(1);
    expect(store.one('SELECT created_at, alert_at FROM triage WHERE message_id = ?', dm))
      .toEqual({ created_at: start, alert_at: start + 10_000 });
    expect(store.db.query('SELECT tier FROM notification WHERE message_id = ? ORDER BY sent_at').all(dm))
      .toEqual([{ tier: 'quiet' }, { tier: 'push' }]);
    store.db.query("UPDATE notification SET dismissed_at = ? WHERE message_id = ? AND tier = 'push'").run(start + 20_000, dm);
    const world = loadWorld(store.db, () => null);
    world.logStart = start - 1;
    const inputs: ReturnType<typeof seenAt>[number]['input'][] = [];
    const replay = new Rebuild(store.db, world, [start + 5000, start + 15_000, start + 25_000], (t, w) => {
      inputs.push(seenAt(w, t).find(x => x.conv.id === f.left)!.input);
    });
    while (!replay.step(Infinity)) {}
    expect(inputs).toMatchObject([
      { unread: 1, level: 'quiet', importance: inboxImportance(initial, 5000), alerted: false },
      { unread: 1, level: 'push', pinged: 'a push', alerted: true },
      { unread: 1, level: 'push', pinged: null, alerted: false, importance: null },
    ]);
    const stopping = f.ingest(1, 'right', 'shutdown');
    runtime.triageLater([stopping]);
    await runtime.pending();
    const stoppingSignal = await shutdownStarted.promise;
    await runtime.stop();
    expect(stoppingSignal.aborted).toBe(true);
  } finally {
    await runtime.stop();
    setSystemTime();
  }
});
