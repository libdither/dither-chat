/**
 * Read here, not pushed there (docs/notifications.md): a chat open at its newest message on a computer in use gets no
 * push, unless a rule of yours made it an alert; and a busy chat's silent Conversations push at most once per ten
 * minutes. Each skip is logged.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { PRESENT_STALE_MS, WATCH_EVERY } from '@dither-chat/protocol';
import { ActivityStore } from '../src/activity.ts';
import { Notifier, type Hold, type Tier } from '../src/notify.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

describe('a page says what it watches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-watching-'));
  let store: Store;
  let hub: HubServer;
  let port = 0;
  const sockets: WebSocket[] = [];

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    const sup = { authorize: () => null, online: () => false, stop: async () => {}, command: async () => ({}) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
    port = hub.start().port!;
  });
  afterAll(() => {
    for (const s of sockets) s.close();
    hub.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function page(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`);
    sockets.push(ws);
    await new Promise((r) => (ws.onopen = r));
    return ws;
  }
  /** Says it, then waits for the hub's answer to a ping sent after it: the hub has taken it in by then. */
  async function say(ws: WebSocket, w: Omit<P.ClientWatching, 't'>) {
    ws.send(JSON.stringify({ t: 'watching', ...w } satisfies P.ClientWatching));
    const pong = new Promise<void>((r) => ws.addEventListener('message', function on(e) {
      if (e.data !== 'pong') return;
      ws.removeEventListener('message', on);
      r();
    }));
    ws.send('ping');
    await pong;
  }

  test("a computer's page at the newest message: watched; a phone's, or after it stops saying so, not", async () => {
    const desk = await page();
    const phone = await page();
    expect(hub.watched('c-1')).toBe(false);
    await say(desk, { label: 'Chrome on Linux', conversationIds: ['c-1', 'c-2'] });
    await say(phone, { label: 'Android app', conversationIds: ['c-3'] });
    expect(hub.watched('c-1')).toBe(true);
    expect(hub.watched('c-2')).toBe(true);
    expect(hub.watched('c-3')).toBe(false);
    // Not said again for longer than twice WATCH_EVERY: forgotten (a laptop that slept with the page open).
    expect(hub.watched('c-1', Date.now() + 2 * WATCH_EVERY + 1000)).toBe(false);
    // Scrolled up, went idle or hidden: the page says it watches nothing.
    await say(desk, { label: 'Chrome on Linux', conversationIds: [] });
    expect(hub.watched('c-1')).toBe(false);
    // Phone watching c-3 is tracked separately via watchedOnPhone.
    expect(hub.watchedOnPhone('c-3')).toBe(true);
    expect(hub.watchedOnPhone('c-1')).toBe(false);
  });

  test('live device presence tracks active desktops and phones even outside a chat timeline', async () => {
    const desk = await page();
    const phone = await page();
    await say(desk, { device: 'dev-desk', label: 'Firefox on Linux', active: true, conversationIds: [] });
    await say(phone, { device: 'dev-phone', label: 'Android app', active: true, conversationIds: [] });
    const p = hub.presence();
    expect(p.desktops).toBeGreaterThanOrEqual(1);
    expect(p.phones).toBeGreaterThanOrEqual(1);
    // Blur / idle clears presence immediately.
    await say(desk, { device: 'dev-desk', label: 'Firefox on Linux', active: false, conversationIds: [] });
    await say(phone, { device: 'dev-phone', label: 'Android app', active: false, conversationIds: [] });
    expect(hub.presence(Date.now() + 2 * WATCH_EVERY + 1000)).toEqual({ desktops: 0, phones: 0 });
  });

  test('desktop present keeps computer presence alive when unfocused/background without suppressing watched chats', async () => {
    const desk = await page();
    const phone = await page();
    const t0 = Date.now();
    const basePhones = hub.presence(t0).phones;
    await say(desk, { device: 'dev-bg', label: 'Chrome on Linux', active: false, present: true, conversationIds: ['c-unfocused'] });
    await say(phone, { device: 'dev-ph', label: 'Android app', active: false, present: true, conversationIds: [] });
    // Desktop present counts toward computer presence, survives background timer throttling (> 2 * WATCH_EVERY), and expires past PRESENT_STALE_MS.
    expect(hub.presence(t0)).toEqual({ desktops: 1, phones: basePhones });
    expect(hub.presence(t0 + 2 * WATCH_EVERY + 10_000)).toEqual({ desktops: 1, phones: 0 });
    expect(hub.presence(t0 + PRESENT_STALE_MS + 10_000)).toEqual({ desktops: 0, phones: 0 });
    // Unfocused desktop tab never suppresses chat notifications via watched().
    expect(hub.watched('c-unfocused', t0)).toBe(false);
    // Explicit present: false (e.g. screen locked / OS idle / grace expired) clears immediately.
    await say(desk, { device: 'dev-bg', label: 'Chrome on Linux', active: false, present: false, conversationIds: [] });
    expect(hub.presence().desktops).toBe(0);
  });

  test('hasDevice stays true while a socket is open even when blurred, and clears when it closes', async () => {
    const desk = await page();
    expect(hub.hasDevice('dev-stay')).toBe(false);
    await say(desk, { device: 'dev-stay', label: 'Chrome on Linux', active: true, conversationIds: [] });
    expect(hub.hasDevice('dev-stay')).toBe(true);
    await say(desk, { device: 'dev-stay', label: 'Chrome on Linux', active: false, conversationIds: [] });
    expect(hub.hasDevice('dev-stay')).toBe(true);
    const closed = new Promise<void>((r) => desk.addEventListener('close', () => r()));
    desk.close();
    await closed;
    // Ping another open socket to ensure the server's close handler has run.
    const probe = await page();
    await say(probe, { device: 'dev-probe', label: 'Chrome on Linux', active: false, conversationIds: [] });
    expect(hub.hasDevice('dev-stay')).toBe(false);
  });

  test('anything else on the socket is ignored', async () => {
    const ws = await page();
    ws.send('{not json');
    await say(ws, { label: 'Firefox on Linux', conversationIds: ['c-9'] });
    ws.send(JSON.stringify({ t: 'other', conversationIds: ['c-8'] }));
    await say(ws, { label: 'Firefox on Linux', conversationIds: ['c-9'] });
    expect(hub.watched('c-9')).toBe(true);
    expect(hub.watched('c-8')).toBe(false);
  });
});

describe('the notifier holds a push back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-watching-n-'));
  let store: Store;
  let activity: ActivityStore;
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    activity = new ActivityStore(store);
  });

  function notifier(watched: Set<string>, due: boolean, watchedOnPhone: Set<string> = new Set()) {
    const pushed: string[] = [];
    const pushes: { messageId: string; level: string; skip: string[] }[] = [];
    const live: Extract<P.ClientEvent, { t: 'notify' }>[] = [];
    const n = new Notifier({
      store,
      activity,
      devices: { addressed: () => false, quietOn: () => [] },
      push: {
        desktops: () => ['desk-push'],
        notify: async (_t, _b, _c, extra, skip, level) => {
          pushed.push(String(extra.messageId));
          pushes.push({ messageId: String(extra.messageId), level: level ?? 'push', skip: skip ?? [] });
          return { devices: 1, accepted: 1 };
        },
      },
      delivery: { listDue: () => true, conversationDue: () => due, plan: () => null },
      server: { notify: (ev) => live.push(ev), warm: async () => {}, watched: (cid) => watched.has(cid), watchedOnPhone: (cid) => watchedOnPhone.has(cid) },
    });
    const send = async (mid: string, cid: string, tier: Tier, hold: Hold = {}) => {
      n.message('t', 'b', cid, mid, ['why'], {}, 'message', tier, 0.5, hold);
      await n.last;
    };
    return { pushed, pushes, live, send };
  }
  const skips = () => store.db.query('SELECT message_id, conversation_id, why FROM push_skip ORDER BY rowid').all();

  test('watched on a computer: no push of any tier, logged; an alert by rule still goes', async () => {
    store.db.exec('DELETE FROM push_skip');
    const { pushed, send } = notifier(new Set(['c-open']), true);
    await send('m1', 'c-open', 'quiet');
    await send('m2', 'c-open', 'push');
    await send('m3', 'c-open', 'digest');
    await send('m4', 'c-open', 'push', { rule: true });
    await send('m5', 'c-other', 'quiet');
    expect(pushed).toEqual(['m4', 'm5']);
    expect(skips()).toEqual([
      { message_id: 'm1', conversation_id: 'c-open', why: 'watched' },
      { message_id: 'm2', conversation_id: 'c-open', why: 'watched' },
      { message_id: 'm3', conversation_id: 'c-open', why: 'watched' },
    ]);
  });

  test("a capped Conversation within its chat's ten minutes: not pushed, logged; DMs, about you and alerts are not capped", async () => {
    store.db.exec('DELETE FROM push_skip');
    const { pushed, send } = notifier(new Set(), false);
    await send('m1', 'c-busy', 'quiet', { capped: true });
    await send('m2', 'c-busy', 'quiet');
    await send('m3', 'c-busy', 'push');
    expect(pushed).toEqual(['m2', 'm3']);
    expect(skips()).toEqual([{ message_id: 'm1', conversation_id: 'c-busy', why: 'capped' }]);
    // Due again: it goes.
    const again = notifier(new Set(), true);
    await again.send('m4', 'c-busy', 'quiet', { capped: true });
    expect(again.pushed).toEqual(['m4']);
  });

  test('with the activity log off nothing is logged, and the push is still held', async () => {
    store.db.exec('DELETE FROM push_skip');
    activity.setSettings({ enabled: false });
    const { pushed, send } = notifier(new Set(['c-open']), true);
    await send('m1', 'c-open', 'quiet');
    expect(pushed).toEqual([]);
    expect(skips()).toEqual([]);
    activity.setSettings({ enabled: true });
  });

  test('deskToast shows a live toast on active desktops while keeping phone pushes silent', async () => {
    store.db.exec('DELETE FROM push_skip');
    const { pushes, live, send } = notifier(new Set(), true);
    await send('m-plain', 'c-dm', 'quiet');
    await send('m-desk', 'c-dm', 'quiet', { deskToast: true });
    // Plain Show carries level='quiet' (no desktop toast); deskToast omits level (desktop toast shows).
    expect(live[0].level).toBe('quiet');
    expect(live[1].level).toBeUndefined();
    // Both keep phone pushes silent and skip desktop web-push registrations.
    expect(pushes[1]).toEqual({ messageId: 'm-desk', level: 'quiet', skip: ['desk-push'] });
  });

  test('watched on a phone suppresses pushes for that chat unless a rule made it an alert', async () => {
    store.db.exec('DELETE FROM push_skip');
    const { pushes, send } = notifier(new Set(), true, new Set(['c-phone']));
    await send('p1', 'c-phone', 'push');
    await send('p2', 'c-phone', 'quiet');
    await send('p3', 'c-phone', 'push', { rule: true });
    expect(pushes.map((x) => x.messageId)).toEqual(['p3']);
    expect(skips()).toEqual([
      { message_id: 'p1', conversation_id: 'c-phone', why: 'watched' },
      { message_id: 'p2', conversation_id: 'c-phone', why: 'watched' },
    ]);
  });

  test('mail skips watched digest threads, and message passes ts, alert and quietPhones', async () => {
    store.db.exec('DELETE FROM push_skip');
    const calls: { extra: Record<string, unknown>; opts?: { desktopAlert?: boolean; quietPhones?: boolean } }[] = [];
    const live: Extract<P.ClientEvent, { t: 'notify' }>[] = [];
    let planOut: any = { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 4200 }], count: 1, conv: { title: 'Ann', shape: 'direct' }, sender: { name: 'Ann', key: 'k' }, alert: false, tier: 'push' };
    const n = new Notifier({
      store,
      activity,
      devices: { addressed: () => false, quietOn: () => [] },
      push: {
        desktops: () => ['desk-push'],
        notify: async (_t, _b, _c, extra, _skip, _level, opts) => {
          calls.push({ extra, opts });
          return { devices: 1, accepted: 1 };
        },
      },
      delivery: { listDue: () => true, conversationDue: () => true, plan: () => planOut, inUse: () => true },
      server: { notify: (ev) => live.push(ev), warm: async () => {}, watched: (cid) => cid === 'mth_open', watchedOnPhone: () => false },
    });
    n.mail({ accountId: 'acc_mail', threadId: 'mth_open', messageId: 'mml_1', title: 'Sub', body: 'hi', reasons: [], level: 'digest', importance: 0.8, addressed: false, look: { network: 'email' } });
    await n.last;
    expect(calls).toHaveLength(0);
    expect(skips()).toEqual([{ message_id: 'mml_1', conversation_id: 'mth_open', why: 'watched' }]);
    // Burst follow-up message: live event carries ts and alert: false.
    n.message('Ann', 'hi', 'c-dm', 'm-burst', ['why'], {}, 'message', 'push', 0.9);
    await n.last;
    expect(live.at(-1)).toMatchObject({ conversationId: 'c-dm', ts: 4200, alert: false });
    // desktopAlert=true: live event alerts on desktop, push forwards desktopAlert without leaking it into payload.
    planOut = { ...planOut, alert: false, desktopAlert: true };
    n.message('Ann', 'urgent', 'c-dm', 'm-desk', ['why'], {}, 'message', 'push', 0.9);
    await n.last;
    expect(live.at(-1)!.alert).toBeUndefined();
    expect(calls.at(-1)!.opts).toEqual({ desktopAlert: true });
    expect(calls.at(-1)!.extra.desktopAlert).toBeUndefined();
    // Held alert while computer is in use: phones receive quietPhones: true.
    n.message('Reminder', 'call back', 'c-rem', 'm-rem', ['why'], {}, 'held', 'push');
    await n.last;
    expect(calls.at(-1)!.opts).toEqual({ quietPhones: true });
    // Mail alert (e.g. a sign-in code) while computer is in use: desktopAlert keeps desktop sounding and phone silent.
    n.mail({ accountId: 'acc_mail', threadId: 'mth_code', messageId: 'mml_code', title: 'Service', body: 'Verification code', reasons: ['A sign-in code'], level: 'push', importance: 1, addressed: true, look: { network: 'email' } });
    await n.last;
    expect(calls.at(-1)!.opts).toEqual({ desktopAlert: true });
    expect(calls.at(-1)!.extra.alert).toBe(false);
    // Even if delivery.plan returns null while computer is in use, mail push still silences phones.
    planOut = null;
    n.mail({ accountId: 'acc_mail', threadId: 'mth_code2', messageId: 'mml_code2', title: 'Service', body: 'Verification code', reasons: ['A sign-in code'], level: 'push', importance: 1, addressed: true, look: { network: 'email' } });
    await n.last;
    expect(calls.at(-1)!.opts).toEqual({ quietPhones: true });
  });

  test('already-read and ancient messages are skipped even when a rule made them alerts', async () => {
    store.db.exec('DELETE FROM push_skip');
    const acc = store.createAccount({ network: 'signal', label: 'sig', color: '#000', adapter: 'signal' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm-read', shape: 'direct', participants: ['peer'] } });
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const [mRead] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'r1', conversation: 'dm-read', author: 'peer', ts: now - 60_000, body: 'seen' } });
    const [mUnread] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'r2', conversation: 'dm-read', author: 'peer', ts: now - 10_000, body: 'fresh' } });
    const [mStale] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'r3', conversation: 'dm-read', author: 'peer', ts: now - 48 * 3_600_000, body: 'ancient' } });
    const cid = store.one<{ conversation_id: string }>('SELECT conversation_id FROM message WHERE id = ?', mRead)!.conversation_id;
    const readAt = now - 30_000;
    const pushed: string[] = [];
    const n = new Notifier({
      store,
      activity,
      devices: { addressed: () => false, quietOn: () => [] },
      push: {
        desktops: () => [],
        notify: async (_t, _b, _c, extra) => {
          pushed.push(String(extra.messageId));
          return { devices: 1, accepted: 1 };
        },
      },
      delivery: {
        listDue: () => true,
        conversationDue: () => true,
        readTs: (id) => (id === cid ? readAt : id === 'mth_read' ? now : 0),
        plan: () => null,
      },
      server: { notify: () => {}, warm: async () => {}, watched: () => false },
      maxAgeMs: 24 * 3_600_000,
      now: () => now,
    });
    expect(n.message('Peer', 'seen', cid, mRead, ['why'], {}, 'message', 'push', 0.9, { rule: true })).toBe(false);
    expect(n.message('Peer', 'ancient', cid, mStale, ['why'], {}, 'message', 'quiet', 0.5)).toBe(false);
    expect(n.message('Peer', 'fresh', cid, mUnread, ['why'], {}, 'message', 'push', 0.9)).toBe(true);
    await n.last;
    expect(pushed).toEqual([mUnread]);
    expect(skips()).toEqual([
      { message_id: mRead, conversation_id: cid, why: 'read' },
      { message_id: mStale, conversation_id: cid, why: 'read' },
    ]);
    // Unread ancient message hits the stale guard instead of read.
    store.db.exec('DELETE FROM push_skip');
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'grp-old', shape: 'group', name: 'Old' } });
    const [mOldUnread] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: 'o1', conversation: 'grp-old', author: 'peer', ts: now - 48 * 3_600_000, body: 'from 2024' } });
    const oldCid = store.one<{ conversation_id: string }>('SELECT conversation_id FROM message WHERE id = ?', mOldUnread)!.conversation_id;
    expect(n.message('Old', 'from 2024', oldCid, mOldUnread, ['why'], {}, 'message', 'quiet', 0.5)).toBe(false);
    expect(skips()).toEqual([{ message_id: mOldUnread, conversation_id: oldCid, why: 'stale' }]);
    // Already-read mail thread skips notification too.
    store.db.exec('DELETE FROM push_skip');
    n.mail({ accountId: acc.id, threadId: 'mth_read', messageId: 'mml_read', title: 'A', body: 'Sub', reasons: [], level: 'push', importance: 0.9, addressed: true, ts: now - 5_000, look: { network: 'email' } });
    await n.last;
    expect(pushed).toEqual([mUnread]);
    expect(skips()).toEqual([{ message_id: 'mml_read', conversation_id: 'mth_read', why: 'read' }]);
  });
});
