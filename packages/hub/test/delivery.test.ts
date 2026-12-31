import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BURST_MS, capped, CONVERSATION_EVERY, Delivery, FORGET_MS, LIST_EVERY } from '../src/delivery.ts';
import { Notifier } from '../src/notify.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

describe('one notification per conversation', () => {
  let dir: string;
  let store: Store;
  let delivery: Delivery;
  let sg: AccountRow;
  const conv = (nativeId: string) => store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', nativeId)!.id;
  const msg = (nativeId: string) => store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!.id;
  const say = (nativeId: string, conversation: string, author: string, ts: number, body: string, decision = 'push') => {
    store.ingest(sg, { t: 'message', message: { nativeId, conversation, author, ts, body }, live: true });
    store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, ?, '[]', 'rules', ?)`).run(msg(nativeId), decision, ts);
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dither-delivery-'));
    store = new Store(join(dir, 'hub.sqlite'), (raw, a) => (raw ? `/media/${a ?? ''}/${raw}` : null));
    delivery = new Delivery(store, new Triage(store));
    sg = store.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
    store.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
    sg = store.accounts().find((a) => a.id === sg.id)!;
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', avatarUrl: 'ann.png', contact: true } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'bo', displayName: 'Bo', contact: true } });
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann'] } });
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'fam', shape: 'group', name: 'Family', avatarUrl: 'fam.png', participants: ['ann', 'bo'] } });
    for (const g of ['club', 'crew', 'band', 'team', 'updates']) store.ingest(sg, { t: 'conversation', conversation: { nativeId: g, shape: 'group', name: g, participants: ['ann', 'bo'] } });
  });
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the rule: only an alert sounds, on the first of a burst, a rise to an alert, or one to you', () => {
    const t = 1_000_000;
    expect(Delivery.alert(undefined, 'push', false, t)).toBe(true);
    const prev = t;
    expect(Delivery.alert(prev, 'push', false, t + 60_000)).toBe(false);
    expect(Delivery.alert(prev, 'push', true, t + 60_000)).toBe(true);
    expect(Delivery.alert(prev, 'push', false, t + BURST_MS)).toBe(true);
    // A Conversation and a list row never sound: first of a burst or not, to you or not, whatever came before.
    for (const tier of ['quiet', 'digest'] as const) {
      expect(Delivery.alert(undefined, tier, true, t)).toBe(false);
      expect(Delivery.alert(undefined, tier, false, t)).toBe(false);
      expect(Delivery.alert(prev, tier, true, t + 60_000)).toBe(false);
      expect(Delivery.alert(prev, tier, true, t + BURST_MS)).toBe(false);
    }
  });

  test('a burst buzzes once, and its lines are what you have not read, oldest first', () => {
    const t = Date.now();
    say('f1', 'fam', 'ann', t - 3000, 'old, before you wrote');
    say('f2', 'fam', 'me', t - 2500, 'my answer');
    store.ingest(sg, { t: 'message', live: true, message: {
      nativeId: 'update', conversation: 'fam', author: 'me', ts: t - 2200, kind: 'system', body: 'Group updated',
    } });
    say('f3', 'fam', 'ann', t - 2000, 'are you coming');
    const beforeRead = delivery.gather(conv('fam'), msg('f3'))!;
    expect(beforeRead.count).toBe(2);
    expect(beforeRead.lines.map((l) => l.body)).toEqual(['old, before you wrote', 'are you coming']);
    store.ingest(sg, { t: 'read', conversation: 'fam', upToTs: t - 3000 });
    say('f4', 'fam', 'bo', t - 1500, 'channel noise', 'drop');
    say('f5', 'fam', 'bo', t - 1000, 'leaving at 6');
    const a = delivery.plan(conv('fam'), msg('f3'), 'push', false, t - 2000)!;
    expect(a.alert).toBe(true);
    expect(a.lines.map((l) => l.body)).toEqual(['are you coming']);
    const b = delivery.plan(conv('fam'), msg('f5'), 'push', false, t - 1000)!;
    expect(b.alert).toBe(false);
    expect(b.lines.map((l) => `${l.author}: ${l.body}`)).toEqual(['Ann: are you coming', 'Bo: leaving at 6']);
    expect(b.count).toBe(3);
    expect(b.conv).toEqual({ title: 'Family', shape: 'group', icon: `/media/${sg.id}/fam.png` });
    expect(b.sender.name).toBe('Bo');
    expect(b.icons[a.sender.key]).toBe(`/media/${sg.id}/ann.png`);
  });

  test('reading the conversation anywhere clears it, once', () => {
    expect(delivery.read()).toEqual([]);
    store.markRead(conv('fam'), Date.now());
    // Up to the newest message a notification showed (f5, the last planned), so a late clear never closes a newer alert.
    const newest = store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ?', msg('f5'))!.ts;
    expect(delivery.read()).toEqual([{ id: conv('fam'), upTo: newest }]);
    expect(delivery.read()).toEqual([]);
  });

  test('after a restart, what went out lately still leaves the phones when read; older and unsent notifications are not followed', () => {
    const t = Date.now() + 4 * 60 * 60_000;
    for (const g of ['pod', 'den']) store.ingest(sg, { t: 'conversation', conversation: { nativeId: g, shape: 'group', name: g, participants: ['ann', 'bo'] } });
    say('k1', 'pod', 'ann', t, 'are you around', 'quiet');
    say('k2', 'den', 'bo', t, 'long ago', 'digest');
    const sent = (id: string, cid: string, at: number) =>
      store.db.query(`INSERT INTO notification (id, kind, message_id, conversation_id, sent_at) VALUES (?, 'message', ?, ?, ?)`).run(id, msg(id), cid, at);
    sent('k1', conv('pod'), t);
    sent('k2', conv('den'), t - FORGET_MS - 1);
    const d = new Delivery(store, new Triage(store));
    expect(d.restore(t + 1)).toBe(1);
    expect(d.read(t + 2)).toEqual([]);
    store.markRead(conv('den'), t);
    expect(d.read(t + 3)).toEqual([]);
    store.markRead(conv('pod'), t);
    expect(d.read(t + 4).map((r) => r.id)).toEqual([conv('pod')]);
    // The burst it was in is known too: a Conversation's, so an alert in it sounds.
    const again = new Delivery(store, new Triage(store));
    again.restore(t + 1);
    say('k3', 'pod', 'bo', t + 60_000, 'come now', 'push');
    expect(again.plan(conv('pod'), msg('k3'), 'push', false, t + 60_000)!.alert).toBe(true);
  });

  test('active_notification persists burst and clear state across restarts without the activity log, including mail and notices', () => {
    const t = Date.now() + 12 * 60 * 60_000;
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'pers', shape: 'group', name: 'Pers', participants: ['ann', 'bo'] } });
    // Clear any rows from earlier tests so counts are exact.
    store.db.exec(`DELETE FROM active_notification; DELETE FROM notification;`);
    let mailRead = 0;
    const other = {
      gather: (id: string) => (id === 'mth_1' ? { count: 1, conv: { title: 'Subject', shape: 'group' as const }, sender: { name: 'Ann', key: 'k' }, lines: [{ author: 'Ann', key: 'k', body: 'mail', ts: t }], icons: {} } : null),
      readTs: (id: string) => (id === 'mth_1' ? mailRead : null),
    };
    const restart = () => {
      const triage = new Triage(store);
      triage.inbox.register({ id: 'mail', gatherDelivery: other.gather, readTs: other.readTs });
      return new Delivery(store, triage);
    };
    const first = restart();
    say('p_a', 'pers', 'ann', t, 'ping', 'push');
    expect(first.plan(conv('pers'), msg('p_a'), 'push', false, t)!.alert).toBe(true);
    expect(first.plan('mth_1', 'mml_1', 'digest', false, t)).not.toBeNull();
    // Restart with an empty activity log (`notification` has 0 rows): both chat and mail thread restore cleanly.
    const second = restart();
    expect(second.restore(t + 1000)).toBe(2);
    // Burst and rate-limit state survived the restart.
    say('p_b', 'pers', 'bo', t + 30_000, 'follow-up', 'push');
    expect(second.plan(conv('pers'), msg('p_b'), 'push', false, t + 30_000)!.alert).toBe(false);
    expect(second.listDue('mth_1', t + 60_000)).toBe(false);
    // Reading both clears them and removes their persisted rows so another restart does not resurrect them.
    store.markRead(conv('pers'), t + 30_000);
    mailRead = t;
    expect(second.read(t + 60_000).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: conv('pers'), upTo: t + 30_000 },
      { id: 'mth_1', upTo: t },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    const third = restart();
    expect(third.restore(t + 61_000)).toBe(0);
  });

  test('desk and phone bursts survive restart, extend on Sound only, and respect a full lull', () => {
    const t = Date.now() + 15 * 3_600_000;
    const cid = conv('dm');
    const initial = new Delivery(store, new Triage(store));
    initial.liveDesktop = () => true;
    say('desk', 'dm', 'ann', t, 'First');
    expect(initial.plan(cid, msg('desk'), 'push', false, t)).toMatchObject({ alert: false, desktopAlert: true });
    const d = new Delivery(store, new Triage(store));
    d.restore(t + 1);
    d.keepTop = 3_600_000;
    const send = (minute: number, level: 'push' | 'quiet') => {
      const at = t + minute * 60_000;
      const id = 'burst-' + minute;
      say(id, 'dm', 'ann', at, 'Update', level);
      return d.plan(cid, msg(id), level, false, at)!;
    };
    expect(send(2, 'push')).toMatchObject({ alert: true, desktopAlert: false });
    expect(send(6, 'push').alert).toBe(false);
    expect(send(10, 'push').alert).toBe(false);
    expect(send(14, 'quiet')).toMatchObject({ alert: false, tier: 'push' });
    expect(send(15, 'push').alert).toBe(true);
  });

  test('a burst keeps its highest tier: after an alert, a silent row in between does not make the next alert sound again', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 60 * 60_000;
    say('c1', 'club', 'ann', t, 'come now', 'push');
    say('c2', 'club', 'bo', t + 60_000, 'on my way', 'quiet');
    say('c3', 'club', 'ann', t + 120_000, 'hurry', 'push');
    expect(d.plan(conv('club'), msg('c1'), 'push', false, t)!.alert).toBe(true);
    const silent = d.plan(conv('club'), msg('c2'), 'quiet', false, t + 60_000)!;
    expect(silent.alert).toBe(false);
    // The row shows every tier's lines; the burst is still an alert's.
    expect(silent.lines.map((l) => l.body)).toEqual(['come now', 'on my way']);
    expect(d.plan(conv('club'), msg('c3'), 'push', false, t + 120_000)!.alert).toBe(false);
    // To you by name, it sounds whatever came before.
    expect(d.plan(conv('club'), msg('c3'), 'push', true, t + 130_000)!.alert).toBe(true);
    // Five minutes after the last of it, a new burst: an alert sounds, a list row does not.
    say('c4', 'club', 'bo', t + 130_000 + BURST_MS, 'where are you', 'push');
    expect(d.plan(conv('club'), msg('c4'), 'push', false, t + 130_000 + BURST_MS)!.alert).toBe(true);
  });

  test('only repeated directed pings from the same sender share one sound', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 15 * 60 * 60_000;
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'repeat', shape: 'group', name: 'Repeat', participants: ['ann', 'bo'] } });
    const ping = (sec: number, sender: string, forced = false) => {
      const key = `ping${sec}`;
      const at = t + sec * 1000;
      say(key, 'repeat', sender, at, 'ping', 'push');
      return d.plan(conv('repeat'), msg(key), 'push', true, at, forced)!.alert;
    };
    expect(ping(0, 'ann')).toBe(true);
    expect(ping(10, 'ann')).toBe(false);
    expect(ping(45, 'ann')).toBe(true);
    expect(ping(46, 'bo')).toBe(true);
    expect(ping(47, 'bo', true)).toBe(true);
  });

  test('a burst that rises: list row, Conversation, then an alert, which sounds once', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 2 * 60 * 60_000;
    say('r1', 'crew', 'ann', t, 'photos from Sunday', 'digest');
    say('r2', 'crew', 'bo', t + 30_000, 'nice ones', 'quiet');
    say('r3', 'crew', 'ann', t + 60_000, 'the car is being towed', 'push');
    say('r4', 'crew', 'ann', t + 90_000, 'come quick', 'push');
    say('r5', 'crew', 'bo', t + 100_000, 'not worth a row', 'drop');
    expect(d.plan(conv('crew'), msg('r1'), 'digest', false, t)!.alert).toBe(false);
    expect(d.plan(conv('crew'), msg('r2'), 'quiet', false, t + 30_000)!.alert).toBe(false);
    expect(d.plan(conv('crew'), msg('r3'), 'push', false, t + 60_000)!.alert).toBe(true);
    const last = d.plan(conv('crew'), msg('r4'), 'push', false, t + 90_000)!;
    expect(last.alert).toBe(false);
    expect(last.lines.map((l) => l.body)).toEqual(['photos from Sunday', 'nice ones', 'the car is being towed', 'come quick']);
    // What fell below the list is counted as unread and is no line of the row.
    say('r6', 'crew', 'ann', t + 110_000, 'still there?', 'quiet');
    const after = d.plan(conv('crew'), msg('r6'), 'quiet', false, t + 110_000)!;
    expect(after.lines.map((l) => l.body)).not.toContain('not worth a row');
    expect(after.count).toBe(6);
  });

  test('a list row for a chat goes out at most every ten minutes; another chat’s is its own', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 3 * 60 * 60_000;
    expect(LIST_EVERY).toBe(10 * 60_000);
    expect(d.listDue(conv('band'), t)).toBe(true);
    say('b1', 'band', 'ann', t, 'new song is up', 'digest');
    expect(d.plan(conv('band'), msg('b1'), 'digest', false, t)).not.toBeNull();
    // A second message a minute later: its row is not due. Nor at nine minutes; at ten it is.
    expect(d.listDue(conv('band'), t + 60_000)).toBe(false);
    expect(d.listDue(conv('band'), t + LIST_EVERY - 1)).toBe(false);
    expect(d.listDue(conv('band'), t + LIST_EVERY)).toBe(true);
    expect(d.listDue(conv('crew'), t + 60_000)).toBe(true);
    // Whatever went out for the chat counts: a Conversation row or an alert a moment ago shows it already.
    say('b2', 'band', 'bo', t + LIST_EVERY, 'listening now', 'quiet');
    d.plan(conv('band'), msg('b2'), 'quiet', false, t + LIST_EVERY);
    expect(d.listDue(conv('band'), t + LIST_EVERY + 60_000)).toBe(false);
    // Read anywhere: the row is gone from the phones, and the next list message brings a new one at once.
    store.markRead(conv('band'), t + LIST_EVERY + 1);
    expect(d.read(t + LIST_EVERY + 2).map((r) => r.id)).toEqual([conv('band')]);
    expect(d.listDue(conv('band'), t + LIST_EVERY + 60_000)).toBe(true);
  });

  test('silent updates coalesce, respect reads and leave the ten-minute clock alone', async () => {
    const chat = conv('updates');
    const d = new Delivery(store, new Triage(store));
    const t = Date.now();
    say('first', 'updates', 'ann', t, 'Hello', 'quiet');
    d.plan(chat, msg('first'), 'quiet', false, t);
    let now = t;
    const sent: object[] = [];
    const notifier = new Notifier({
      now: () => now, delivery: d, store,
      devices: { addressed: () => false, quietOn: () => [] },
      activity: { notification: () => { throw Error('unexpected alert'); }, sent: () => {}, skipped: () => {} },
      server: { watched: () => false, notify: () => {}, warm: async () => {} },
      push: { desktops: () => [], notify: async () => { throw Error('unexpected push'); },
        refresh: async (_chat, _ts, payload) => { sent.push(payload); return true; } },
    });
    const follow = (id: string, ms: number) => {
      now = t + ms;
      say(id, 'updates', 'bo', now, id, 'quiet');
      notifier.message('Bo', id, chat, msg(id), [], {}, 'message', 'quiet', null, { capped: true });
    };
    follow('second', 1000);
    follow('third', 2000);
    await notifier.flushRefreshes(t + 5000);
    expect(sent).toBeEmpty();
    await notifier.flushRefreshes(t + 10000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ alert: false, messageId: msg('third'), arrived: { message: { id: msg('third') } } });
    expect(d.conversationDue(chat, t + CONVERSATION_EVERY)).toBe(true);
    follow('fourth', 12000);
    await notifier.flushRefreshes(t + 20000);
    expect(sent).toHaveLength(1);
    store.markRead(chat, t + 12000);
    await notifier.flushRefreshes(t + 40000);
    expect(sent).toHaveLength(1);
    expect(d.read(t + 40000)).toEqual([{ id: chat, upTo: t + 2000 }]);
  });

  test('which pushes are capped: a silent Conversation in a group or channel, not a DM and not about you', () => {
    expect(capped('quiet', { shape: 'channel' })).toBe(true);
    expect(capped('quiet', { shape: 'group' })).toBe(true);
    expect(capped('quiet', { shape: 'direct' })).toBe(false);
    for (const about of ['mention', 'reply', 'keyword', 'followed'] as const) expect(capped('quiet', { shape: 'channel', [about]: true })).toBe(false);
    expect(capped('push', { shape: 'channel' })).toBe(false);
    expect(capped('digest', { shape: 'channel' })).toBe(false);
    expect(capped('quiet', null)).toBe(false);
  });

  test('a capped Conversation for a chat goes out at most every ten minutes, and at once after a read', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 5 * 60 * 60_000;
    expect(CONVERSATION_EVERY).toBe(10 * 60_000);
    expect(d.conversationDue(conv('team'), t)).toBe(true);
    say('q1', 'team', 'ann', t, 'anyone around', 'quiet');
    d.plan(conv('team'), msg('q1'), 'quiet', false, t);
    expect(d.conversationDue(conv('team'), t + 60_000)).toBe(false);
    expect(d.conversationDue(conv('team'), t + CONVERSATION_EVERY - 1)).toBe(false);
    expect(d.conversationDue(conv('team'), t + CONVERSATION_EVERY)).toBe(true);
    expect(d.conversationDue(conv('fam'), t + 60_000)).toBe(true);
    // A held one's line goes with the next push: what has not been read since.
    say('q2', 'team', 'bo', t + 60_000, 'me', 'quiet');
    say('q3', 'team', 'ann', t + CONVERSATION_EVERY, 'ok then', 'quiet');
    expect(d.plan(conv('team'), msg('q3'), 'quiet', false, t + CONVERSATION_EVERY)!.lines.map((l) => l.body)).toEqual(['anyone around', 'me', 'ok then']);
    store.markRead(conv('team'), t + CONVERSATION_EVERY + 1);
    expect(d.read(t + CONVERSATION_EVERY + 2).map((r) => r.id)).toEqual([conv('team')]);
    expect(d.conversationDue(conv('team'), t + CONVERSATION_EVERY + 60_000)).toBe(true);
  });

  test('a computer in use: nothing buzzes', () => {
    const t = Date.now();
    say('d1', 'dm', 'ann', t, 'hello?');
    store.db
      .query(`INSERT INTO visit (id, device, device_label, view, start_at, end_at, active, source, updated_at) VALUES ('v1', 'dev-l', 'Linux, Chrome', 'inbox', ?, ?, 30, 'rail', 0)`)
      .run(t - 60_000, t - 10_000);
    const p = delivery.plan(conv('dm'), msg('d1'), 'push', true, t)!;
    expect(p.alert).toBe(false);
    expect(p.conv.shape).toBe('direct');
    expect(p.conv.icon).toBe(p.sender.icon!);
  });

  test('live desktop presence via socket immediately marks computer inUse and silences phone buzz', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 9 * 60 * 60_000;
    let active = false;
    d.liveDesktop = () => active;
    expect(d.inUse(t)).toBe(false);
    active = true;
    expect(d.inUse(t)).toBe(true);
    say('ld1', 'dm', 'ann', t, 'live presence check');
    const planned = d.plan(conv('dm'), msg('ld1'), 'push', true, t)!;
    expect(planned.alert).toBe(false);
    // Desktops still get desktopAlert=true when only computerFirst silenced phones.
    expect(planned.desktopAlert).toBe(true);
    active = false;
    expect(d.inUse(t + 10_000)).toBe(false);
  });

  test('hidden or closed visit exits do not keep computer inUse, and computerFirst=false lets phones buzz', () => {
    const d = new Delivery(store, new Triage(store));
    const t = Date.now() + 10 * 60 * 60_000;
    try {
      store.db
        .query(`INSERT INTO visit (id, device, device_label, view, start_at, end_at, active, source, exit, closed, updated_at) VALUES ('v_hid', 'dev-h', 'Linux, Chrome', 'inbox', ?, ?, 30, 'rail', 'hidden', 0, ?)`)
        .run(t - 60_000, t - 5_000, t - 5_000);
      expect(d.inUse(t)).toBe(false);
      // Live active visit without exit: inUse is true (past IN_USE_FOR cache), and turning computerFirst off lets phones buzz.
      const t2 = t + 30_000;
      store.db
        .query(`INSERT INTO visit (id, device, device_label, view, start_at, end_at, active, source, exit, closed, updated_at) VALUES ('v_live', 'dev-h', 'Linux, Chrome', 'inbox', ?, ?, 30, 'rail', NULL, 0, ?)`)
        .run(t2 - 30_000, t2 - 2_000, t2 - 2_000);
      expect(d.inUse(t2)).toBe(true);
      d.computerFirst = () => false;
      say('cf1', 'dm', 'ann', t2, 'ring my phone anyway');
      const p = d.plan(conv('dm'), msg('cf1'), 'push', false, t2)!;
      expect(p.alert).toBe(true);
      expect(p.desktopAlert).toBeUndefined();
      // Follow-up in same burst: not rawAlert, so desktopAlert stays undefined even when computerFirst is back on.
      d.computerFirst = () => true;
      say('cf2', 'dm', 'ann', t2 + 1000, 'follow-up');
      const p2 = d.plan(conv('dm'), msg('cf2'), 'push', false, t2 + 1000)!;
      expect(p2.alert).toBe(false);
      expect(p2.desktopAlert).toBeUndefined();
    } finally {
      store.db.query(`DELETE FROM visit WHERE id IN ('v_hid', 'v_live')`).run();
    }
  });

  test("a Discord group with no picture: the sender's until the extractor names Discord's default one, then that, logged as no change", () => {
    let dc = store.createAccount({ network: 'discord', label: 'dc', color: '#111', adapter: 'discord' });
    store.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'dme', displayName: 'Me' } });
    dc = store.accounts().find((a) => a.id === dc.id)!;
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'cy', displayName: 'Cy', avatarUrl: 'https://cdn.example/cy.png' } });
    const group = { nativeId: 'gdm', shape: 'group' as const, name: 'Trip', participants: ['cy'] };
    store.ingest(dc, { t: 'conversation', conversation: group });
    const t = Date.now() + 20_000;
    const sayIn = (nativeId: string, ts: number) => {
      store.ingest(dc, { t: 'message', message: { nativeId, conversation: 'gdm', author: 'cy', ts, body: 'tickets?' }, live: true });
      store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'rules', ?)`).run(msg(nativeId), ts);
      return delivery.plan(conv('gdm'), msg(nativeId), 'push', false, ts)!;
    };
    const before = sayIn('g1', t);
    expect(before.conv).toEqual({ title: 'Trip', shape: 'group' });
    expect(before.sender.icon).toBe(`/media/${dc.id}/https://cdn.example/cy.png`);
    expect(store.conversationView(conv('gdm'))!.avatar).toBeNull();

    // The extractor (contracts: group DM icons) names the picture Discord's own client shows for such a group.
    const DEFAULT = 'https://discord.com/assets/placeholder-group-icon.png';
    store.ingest(dc, { t: 'conversation', conversation: { ...group, avatarUrl: DEFAULT } });
    const after = sayIn('g2', t + 1);
    expect(after.conv.icon).toBe(`/media/${dc.id}/${DEFAULT}`);
    expect(after.sender.icon).toBe(`/media/${dc.id}/https://cdn.example/cy.png`);
    expect(store.conversationView(conv('gdm'))!.avatar).toBe(`/media/${dc.id}/${DEFAULT}`);
    expect(store.one(`SELECT COUNT(*) AS n FROM change_log WHERE target_id = ? AND field = 'avatar'`, conv('gdm'))!.n).toBe(0);
    // A fact without one keeps it; a real change is still logged.
    store.ingest(dc, { t: 'conversation', conversation: { ...group, name: 'Trip!' } });
    expect(store.conversationView(conv('gdm'))!.avatar).toBe(`/media/${dc.id}/${DEFAULT}`);
    expect(store.one(`SELECT COUNT(*) AS n FROM change_log WHERE target_id = ? AND field = 'name'`, conv('gdm'))!.n).toBe(1);
  });

  test('mentions and channels read as names, never as ids', () => {
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'pals', shape: 'group', name: 'Pals', participants: ['ann', 'bo'] } });
    const t = Date.now();
    say('p1', 'pals', 'ann', t, 'hey <@bo> and <@nobody>, see <#fam>');
    const p = delivery.plan(conv('pals'), msg('p1'), 'push', false, t)!;
    expect(p.lines.map((l) => l.body)).toEqual(['hey @Bo and @someone, see #Family']);
  });

  test('a long burst keeps under the push budget', () => {
    const t = Date.now() + 10_000;
    for (let i = 0; i < 12; i++) say(`L${i}`, 'fam', i % 2 ? 'ann' : 'bo', t + i, 'x'.repeat(400));
    const p = delivery.plan(conv('fam'), msg('L11'), 'push', false, t + 11)!;
    expect(p.lines.length).toBe(6);
    expect(p.lines.at(-1)!.body.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(p).length).toBeLessThan(3500);
  });
});

test('a clear push goes only to devices that said they take it', async () => {
  const { PushService } = await import('../src/push.ts');
  const { generateVapidKeys } = await import('../src/webpush.ts');
  const dir = mkdtempSync(join(tmpdir(), 'dither-clear-'));
  const store = new Store(join(dir, 'hub.sqlite'), () => null);
  const sent: string[] = [];
  const push = new PushService(store, generateVapidKeys(), 's');
  push.transport = (async (url: string) => (sent.push(url), new Response('', { status: 201 }))) as unknown as typeof fetch;
  const ecdh = (await import('node:crypto')).createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') };
  push.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/old-app', ...keys }, 'Android app, Pixel');
  push.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/new-app', ...keys }, 'Android app, Pixel', true);
  await push.clear('cnv_1');
  expect(sent).toEqual(['https://fcm.googleapis.com/fcm/send/new-app']);
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('Notifier enforces STALE_SOUND_MS downgrade and mail/notice read, stale and watched guards', async () => {
  const { Notifier } = await import('../src/notify.ts');
  const { STALE_LIVE_MS, STALE_SOUND_MS } = await import('../src/latenews.ts');
  const now = Date.UTC(2026, 11, 10, 12, 0);
  const pushed: { level: string; tier: unknown; conv: string }[] = [];
  const skipped: { conversationId: string; why: string }[] = [];
  const watchedSet = new Set<string>();
  const readMap = new Map<string, number>();
  const msgTsMap = new Map<string, number>();
  const noticeUnreadMap = new Map<string, number>();

  const notifier = new Notifier({
    store: {
      notifyLook: () => ({ network: 'signal' }),
      one: (sql: string, id: string) => {
        if (sql.includes('FROM notice')) return noticeUnreadMap.has(id) ? { unread: noticeUnreadMap.get(id)! } : null;
        return msgTsMap.has(id) ? { ts: msgTsMap.get(id)! } : null;
      },
    } as any,
    activity: {
      notification: () => 'nid_1',
      sent: () => {},
      skipped: (s: { conversationId: string; why: string }) => skipped.push(s),
    } as any,
    devices: { addressed: () => false, quietOn: () => [] } as any,
    push: {
      desktops: () => ['desk1'],
      notify: async (_t: string, _b: string, conv: string, extra: Record<string, unknown>, _skip: string[], level: string) => {
        pushed.push({ level, tier: extra.tier, conv });
        return { accepted: 1, failed: 0 };
      },
    } as any,
    delivery: {
      listDue: () => true,
      conversationDue: () => true,
      plan: () => null,
      readTs: (id: string) => readMap.get(id) ?? 0,
    } as any,
    server: {
      notify: () => {},
      warm: async () => {},
      watched: (id: string) => watchedSet.has(id),
    } as any,
    maxAgeMs: STALE_LIVE_MS,
    maxSoundAgeMs: STALE_SOUND_MS,
    now: () => now,
  });

  // 1. Reconnect message older than 30m (but < 24h): non-rule Sound downgrades to silent Show; forced rule stays Sound.
  msgTsMap.set('m_old', now - 2 * 3_600_000);
  expect(notifier.message('Ann', 'reconnect msg', 'c1', 'm_old', [], {}, 'message', 'push')).toBe(true);
  await notifier.last;
  expect(pushed.at(-1)).toEqual({ level: 'quiet', tier: 'quiet', conv: 'c1' });
  expect(notifier.message('Ann', 'forced rule', 'c1', 'm_old', [], {}, 'message', 'push', null, { rule: true })).toBe(true);
  await notifier.last;
  expect(pushed.at(-1)).toEqual({ level: 'push', tier: 'push', conv: 'c1' });

  // 2. Mail push skips when watchedHere (unless forced rule), and downgrades stale non-rule push to quiet.
  watchedSet.add('mth_1');
  expect(notifier.mail({ messageId: 'mm1', threadId: 'mth_1', accountId: 'a1', title: 'Sam', body: 'hi', reasons: [], level: 'push', importance: 0.9, addressed: true, ts: now - 1000, look: { network: 'email' } })).toBe(false);
  expect(skipped.at(-1)).toMatchObject({ conversationId: 'mth_1', why: 'watched' });
  expect(notifier.mail({ messageId: 'mm2', threadId: 'mth_1', accountId: 'a1', title: 'Sam', body: 'code', reasons: [], level: 'push', importance: 0.9, addressed: true, ts: now - 1000, rule: true, look: { network: 'email' } })).toBe(true);
  await notifier.last;
  expect(pushed.at(-1)).toEqual({ level: 'push', tier: 'push', conv: 'mth_1' });
  watchedSet.delete('mth_1');
  expect(notifier.mail({ messageId: 'mm3', threadId: 'mth_1', accountId: 'a1', title: 'Sam', body: 'old', reasons: [], level: 'push', importance: 0.9, addressed: true, ts: now - 2 * 3_600_000, look: { network: 'email' } })).toBe(true);
  await notifier.last;
  expect(pushed.at(-1)).toEqual({ level: 'quiet', tier: 'quiet', conv: 'mth_1' });

  // 3. Notice guards: alreadyRead, stale (>24h), watchedHere, and stale-sound downgrade (>30m).
  const baseNotice = { id: 'ntc_1', group: 'ntg_1', title: 'GH', body: 'PR', reasons: [], level: 'push' as const, importance: 0.9, addressed: true, ts: now - 1000, look: { network: 'notice' as const } };
  noticeUnreadMap.set('ntc_1', 0);
  expect(notifier.notice(baseNotice)).toBe(false);
  expect(skipped.at(-1)).toMatchObject({ conversationId: 'ntg_1', why: 'read' });
  noticeUnreadMap.set('ntc_1', 1);
  expect(notifier.notice({ ...baseNotice, ts: now - STALE_LIVE_MS - 1000 })).toBe(false);
  expect(skipped.at(-1)).toMatchObject({ conversationId: 'ntg_1', why: 'stale' });
  watchedSet.add('ntg_1');
  expect(notifier.notice(baseNotice)).toBe(false);
  expect(skipped.at(-1)).toMatchObject({ conversationId: 'ntg_1', why: 'watched' });
  watchedSet.delete('ntg_1');
  expect(notifier.notice({ ...baseNotice, ts: now - 2 * 3_600_000 })).toBe(true);
  await notifier.last;
  expect(pushed.at(-1)).toEqual({ level: 'quiet', tier: 'quiet', conv: 'ntg_1' });
});

test('stale Sound downgrade through real Delivery keeps quiet tier/channel, clears deskToast, and never updates onSound', async () => {
  const { Notifier } = await import('../src/notify.ts');
  const { STALE_LIVE_MS, STALE_SOUND_MS } = await import('../src/latenews.ts');
  const dir = mkdtempSync(join(tmpdir(), 'dither-stale-real-'));
  const st = new Store(join(dir, 'hub.sqlite'), () => null);
  try {
    const acc = st.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
    st.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
    const liveAcc = st.account(acc.id)!;
    st.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    st.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann', 'me'] } });
    const cid = st.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', 'dm')!.id;
    let clock = Date.UTC(2026, 11, 10, 12, 0);
    const now = clock;
    // Stored triage decision is 'push', but the message is 2 hours old (adapter reconnect).
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_stale', conversation: 'dm', author: 'ann', ts: now - 2 * 3_600_000, body: 'urgent earlier' }, live: true });
    const mid = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_stale')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(mid, now);

    const tr = new Triage(st);
    const del = new Delivery(st, tr);
    del.keepTop = 3_600_000;
    const pushes: { level: string; extra: Record<string, unknown> }[] = [];
    const pages: Record<string, unknown>[] = [];
    const sounds: number[] = [];
    const notifier = new Notifier({
      store: st,
      activity: { notification: () => 'nid_real', sent: () => {}, skipped: () => {} } as any,
      devices: { addressed: () => false, quietOn: () => [] } as any,
      push: {
        desktops: () => ['desk1'],
        notify: async (_t: string, _b: string, _c: string, extra: Record<string, unknown>, _s: string[], level: string) => {
          pushes.push({ level, extra });
          return { accepted: 1, failed: 0 };
        },
      } as any,
      delivery: del,
      server: { notify: (ev: Record<string, unknown>) => pages.push(ev), warm: async () => {}, watched: () => false } as any,
      maxAgeMs: STALE_LIVE_MS,
      maxSoundAgeMs: STALE_SOUND_MS,
      onSound: (at) => sounds.push(at),
      now: () => clock,
    });

    // Stale push (even with deskToast) must stay quiet across transport, payload tier/level, page event, and onSound.
    expect(notifier.message('Ann', 'urgent earlier', cid, mid, [], {}, 'message', 'push', 0.9, { deskToast: true })).toBe(true);
    await notifier.last;
    expect(pushes).toHaveLength(1);
    expect(pushes[0].level).toBe('quiet');
    expect(pushes[0].extra.tier).toBe('quiet');
    expect(pushes[0].extra.level).toBe('quiet');
    expect(pushes[0].extra.alert).toBe(false);
    expect(pages[0].level).toBe('quiet');
    expect(sounds).toEqual([]);

    // A genuinely fresh quiet message after a downgraded stale push must NOT resurrect the stored 'push' tier.
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_fresh_q', conversation: 'dm', author: 'ann', ts: now - 20_000, body: 'follow up' }, live: true });
    const midFreshQ = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_fresh_q')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'quiet', '[]', 'model', ?)`).run(midFreshQ, now);
    expect(notifier.message('Ann', 'follow up', cid, midFreshQ, [], {}, 'message', 'quiet', 0.5)).toBe(true);
    await notifier.last;
    expect(pushes[1].level).toBe('quiet');
    expect(pushes[1].extra.tier).toBe('quiet');
    expect(pushes[1].extra.level).toBe('quiet');
    expect(pushes[1].extra.alert).toBe(false);
    expect(sounds).toEqual([]);

    // A genuinely fresh push afterwards DOES sound and updates onSound.
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_fresh', conversation: 'dm', author: 'ann', ts: now - 10_000, body: 'urgent now' }, live: true });
    const midFresh = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_fresh')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(midFresh, now);
    expect(notifier.message('Ann', 'urgent now', cid, midFresh, [], {}, 'message', 'push', 0.9)).toBe(true);
    await notifier.last;
    expect(pushes[2].level).toBe('push');
    expect(pushes[2].extra.tier).toBe('push');
    expect(pushes[2].extra.alert).toBe(true);
    expect(sounds).toEqual([now]);

    // A late downgraded push (`capTier = true`) arriving during an active 5-min burst must NOT reset burst suppression
    // or demote the active alert row: a subsequent unaddressed fresh push still stays silent (1 sound total for burst).
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_late_p', conversation: 'dm', author: 'ann', ts: now - 45 * 60_000, body: 'late catchup push' }, live: true });
    const midLateP = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_late_p')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(midLateP, now);
    expect(notifier.message('Ann', 'late catchup push', cid, midLateP, [], {}, 'message', 'push', 0.9)).toBe(true);
    await notifier.last;
    expect(pushes[3].extra.tier).toBe('push');
    expect(pushes[3].extra.alert).toBe(false);

    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_fresh2', conversation: 'dm', author: 'ann', ts: now - 5_000, body: 'second fresh' }, live: true });
    const midFresh2 = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_fresh2')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(midFresh2, now);
    expect(notifier.message('Ann', 'second fresh', cid, midFresh2, [], {}, 'message', 'push', 0.9)).toBe(true);
    await notifier.last;
    expect(pushes[4].extra.alert).toBe(false);
    expect(sounds).toEqual([now]);

    // 40 minutes later (past 5-min burst, within 1-hour keepTop): a silenced 35-min-old reconnect push must NOT
    // refresh the old alert's burst window and mute a genuine fresh Sound arriving 1 minute afterwards.
    clock = now + 40 * 60_000;
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_recon', conversation: 'dm', author: 'ann', ts: clock - 35 * 60_000, body: 'reconnect old' }, live: true });
    const midRecon = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_recon')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(midRecon, clock);
    expect(notifier.message('Ann', 'reconnect old', cid, midRecon, [], {}, 'message', 'push', 0.9)).toBe(true);
    await notifier.last;
    expect(pushes[5].extra.alert).toBe(false);
    expect(sounds).toEqual([now]);

    clock = now + 41 * 60_000;
    st.ingest(liveAcc, { t: 'message', message: { nativeId: 'm_after_recon', conversation: 'dm', author: 'ann', ts: clock - 5_000, body: 'fresh after reconnect' }, live: true });
    const midAfter = st.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', 'm_after_recon')!.id;
    st.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'model', ?)`).run(midAfter, clock);
    expect(notifier.message('Ann', 'fresh after reconnect', cid, midAfter, [], {}, 'message', 'push', 0.9)).toBe(true);
    await notifier.last;
    expect(pushes[6].extra.alert).toBe(true);
    expect(sounds).toEqual([now, clock]);
  } finally {
    st.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onSound skips pushes cancelled during warm() and fires for desktop-only alerts', async () => {
  const { Notifier } = await import('../src/notify.ts');
  const now = Date.UTC(2026, 11, 10, 12, 0);
  let readTs = 0;
  let desktopOnly = false;
  let nextTo: { ok: boolean; sounds: boolean }[] | undefined;
  const sounds: number[] = [];
  let pushCalls = 0;
  const pending = new Set<number>();
  const notifier = new Notifier({
    store: {
      one: () => ({ ts: now - 1000 }),
      notifyLook: () => ({}),
    } as any,
    activity: { notification: () => 'nid_sound', sent: () => {}, skipped: () => {} } as any,
    devices: { addressed: () => false, quietOn: () => [] } as any,
    push: {
      desktops: () => ['desk1'],
      notify: async () => {
        pushCalls++;
        return { accepted: 1, failed: 0, ...(nextTo ? { to: nextTo } : {}) };
      },
    } as any,
    delivery: {
      listDue: () => true,
      conversationDue: () => true,
      readTs: () => readTs,
      plan: () => ({
        count: 1,
        conv: { title: 'Ann', shape: 'direct' as const },
        sender: { name: 'Ann', key: 'ann' },
        lines: [{ author: 'Ann', key: 'ann', body: 'hi', ts: now - 1000 }],
        icons: {},
        tier: 'push' as const,
        alert: !desktopOnly,
        ...(desktopOnly ? { desktopAlert: true } : {}),
      }),
    } as any,
    server: {
      notify: () => {},
      warm: async () => {
        if (!desktopOnly) readTs = now; // becomes read mid-warm on first case
      },
      watched: () => false,
    } as any,
    reserveSound: (at) => {
      pending.add(at);
      return () => pending.delete(at);
    },
    onSound: (at) => sounds.push(at),
    now: () => now,
  });

  // 1. Read during warm(): push is skipped, so onSound must NOT fire.
  expect(notifier.message('Ann', 'hi', 'c1', 'm1', [], {}, 'message', 'push', 0.9)).toBe(true);
  expect(pending.has(now)).toBe(true);
  await notifier.last;
  expect(pending.size).toBe(0);
  expect(pushCalls).toBe(0);
  expect(sounds).toEqual([]);

  // 2. Mixed delivery: silent phone succeeded while sounding desktop failed -> onSound must NOT fire.
  readTs = 0;
  desktopOnly = true;
  nextTo = [
    { ok: true, sounds: false },
    { ok: false, sounds: true },
  ];
  expect(notifier.message('Ann', 'hi mixed', 'c1', 'm2', [], {}, 'message', 'push', 0.9)).toBe(true);
  expect(pending.has(now)).toBe(true);
  await notifier.last;
  expect(pending.size).toBe(0);
  expect(pushCalls).toBe(1);
  expect(sounds).toEqual([]);

  // 3. Desktop-only alert succeeds (`ok: true, sounds: true`) -> onSound MUST fire.
  nextTo = [
    { ok: true, sounds: false },
    { ok: true, sounds: true },
  ];
  expect(notifier.message('Ann', 'hi again', 'c1', 'm3', [], {}, 'message', 'push', 0.9)).toBe(true);
  expect(pending.has(now)).toBe(true);
  await notifier.last;
  expect(pending.size).toBe(0);
  expect(pushCalls).toBe(2);
  expect(sounds).toEqual([now]);
});

test('a notice group read during relay delivery clears both device types through the shown timestamp', async () => {
  const { Notifier } = await import('../src/notify.ts');
  const st = new Store(':memory:', () => null);
  try {
    const sent = Promise.withResolvers<{ accepted: number; devices: number }>();
    const cleared: unknown[] = [];
    let read = 0;
    const notifier = new Notifier({
      store: st,
      activity: { notification: () => null, sent: () => {}, skipped: () => {} },
      devices: { addressed: () => false, quietOn: () => [] },
      delivery: { listDue: () => true, conversationDue: () => true, plan: () => null, readTs: () => read },
      push: {
        desktops: () => [], notify: () => sent.promise,
        clear: async (id, upTo) => { cleared.push({ id, upTo }); },
        clearBrowsers: async (reads) => { cleared.push(...reads); },
      },
      server: { watched: () => false, warm: async () => {}, notify: () => {} },
    });
    notifier.notice({ id: 'notice', group: 'group', title: 'Update', body: 'Ready', reasons: [], level: 'push', importance: 1, addressed: true, ts: 50, look: { network: 'notice' } });
    read = 60;
    sent.resolve({ devices: 2, accepted: 2 });
    await notifier.last;
    expect(cleared).toEqual(Array(2).fill({ id: 'group', upTo: 50 }));
  } finally {
    st.db.close();
  }
});
