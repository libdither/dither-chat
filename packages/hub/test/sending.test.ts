/**
 * Sending with more than words (docs/sending.md): Send later's waits, holds and refusals (sendlater.ts), the send's
 * silent and no-ping flags passed only where the account says it can (server.ts), and saved messages, reminders,
 * previews off and a network's own scheduled messages through the routes (sendextras.ts) against the demo world's
 * Discord account run in process.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { SEND_LATER_LATE_MS } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { createDemoAccounts, demoFactory } from '../src/demo.ts';
import { type DueReminder } from '../src/saved.ts';
import { SendExtras } from '../src/sendextras.ts';
import { type LaterSend, SendLater } from '../src/sendlater.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-sending-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const MIN = 60_000;

describe('Send later', () => {
  let store: Store;
  let later: SendLater;
  let t = Date.UTC(2026, 10, 12, 12);
  const clock = { now: () => t, setTimeout: () => 0, clearTimeout: () => {} };
  let online = true;
  let answer: () => Response = () => Response.json({ ok: true, accountId: 'x', messageId: 'msg_sent' });
  const sends: { cid: string; b: LaterSend }[] = [];
  const dropped: string[][] = [];
  const events: P.ClientEvent[] = [];
  let acc = '';
  let cid = '';

  beforeAll(() => {
    store = new Store(join(dir, 'later.sqlite'), mediaSigner('s'));
    const a = store.createAccount({ network: 'discord', label: 'main', color: '#000', adapter: 'discord' });
    acc = a.id;
    store.ingest(a, { t: 'conversation', conversation: { nativeId: '100', shape: 'direct', participants: ['1', '2'] } });
    cid = hubId('cnv', 'discord', '100');
    later = new SendLater(store, {
      send: async (c, b) => (sends.push({ cid: c, b }), answer()),
      online: () => online,
      files: (ids) => (ids.includes('gone') ? null : ids.map((i) => `${i}.png`)),
      dropFiles: (ids) => dropped.push(ids),
      broadcast: (evs) => events.push(...evs),
      clock,
    });
  });
  afterAll(() => store.db.close());

  test('a time that is not ahead, or too far, is refused before anything is kept', () => {
    expect(() => later.create({ conversationId: cid, accountId: acc, body: 'x', dueAt: t - MIN })).toThrow('at least a minute');
    expect(() => later.create({ conversationId: cid, accountId: acc, body: 'x', dueAt: t + 400 * 24 * 60 * MIN })).toThrow('within a year');
    expect(() => later.create({ conversationId: cid, accountId: acc, body: ' ', dueAt: t + 10 * MIN })).toThrow('empty');
    expect(() => later.create({ conversationId: cid, accountId: acc, body: 'x', attachments: ['gone'], dueAt: t + 10 * MIN })).toThrow('expired');
    expect(later.list()).toEqual([]);
  });

  test('it goes out at its time through the send, once, under its own id, with its flags', async () => {
    const v = later.create({ conversationId: cid, accountId: acc, body: 'hello later', replyTo: 'msg_q', attachments: ['u1'], silent: true, mentionReplied: false, dueAt: t + 10 * MIN });
    expect(v).toMatchObject({ where: 'hub', state: 'waiting', files: ['u1.png'], silent: true, mentionReplied: false });
    expect(later.heldUploads().has('u1')).toBe(true);
    expect(events.at(-1)).toMatchObject({ t: 'scheduled' });
    await later.tick();
    expect(sends.length).toBe(0);
    t += 10 * MIN;
    await later.tick();
    expect(sends).toEqual([{ cid, b: { body: 'hello later', accountId: acc, clientId: v.id, replyTo: 'msg_q', attachments: ['u1'], silent: true, mentionReplied: false } }]);
    expect(later.get(v.id)).toMatchObject({ state: 'sent', messageId: 'msg_sent' });
    expect(later.heldUploads().has('u1')).toBe(false);
    await later.tick();
    expect(sends.length).toBe(1);
    // Gone from the list a while after.
    t += 11 * MIN;
    expect(later.list().find((x) => x.id === v.id)).toBeUndefined();
  });

  test('with its account away it waits and says so, and goes once it is back', async () => {
    const v = later.create({ conversationId: cid, accountId: acc, body: 'when you are back', dueAt: t + 5 * MIN });
    online = false;
    t += 5 * MIN;
    await later.tick();
    expect(later.get(v.id)).toMatchObject({ state: 'waiting', note: 'Waiting for Discord · main to connect' });
    online = true;
    t += 10 * MIN;
    await later.tick();
    expect(later.get(v.id)!.state).toBe('sent');
  });

  test('never sent more than a set time late without asking: held, then Send now sends it', async () => {
    const before = sends.length;
    const v = later.create({ conversationId: cid, accountId: acc, body: 'too late?', dueAt: t + 5 * MIN });
    online = false;
    t += 5 * MIN + SEND_LATER_LATE_MS + MIN;
    await later.tick();
    expect(later.get(v.id)!.state).toBe('held');
    expect(later.get(v.id)!.note).toContain('Send it now, or cancel it');
    online = true;
    await later.tick();
    expect(sends.length).toBe(before);
    expect(() => later.edit(v.id, { body: 'still too late' })).toThrow('pick a new time');
    expect((await later.sendNow(v.id)).state).toBe('sent');
    expect(sends.length).toBe(before + 1);
  });

  test('a refusal leaves it failed with the reason; a new time makes it wait again; cancel lets its files go', async () => {
    answer = () => Response.json({ error: 'Accept the message request first' }, { status: 409 });
    const v = later.create({ conversationId: cid, accountId: acc, body: 'refused', attachments: ['u2'], dueAt: t + 2 * MIN });
    t += 2 * MIN;
    await later.tick();
    expect(later.get(v.id)).toMatchObject({ state: 'failed', note: 'Accept the message request first' });
    expect(later.edit(v.id, { body: 'refused, again', dueAt: t + 3 * MIN })).toMatchObject({ state: 'waiting', note: null, body: 'refused, again' });
    later.cancel(v.id);
    expect(dropped.at(-1)).toEqual(['u2']);
    expect(later.get(v.id)).toBeNull();
    answer = () => Response.json({ ok: true, accountId: acc, messageId: 'msg_sent2' });
  });

  test('gone offline between the look and the send: it waits again rather than failing', async () => {
    answer = () => Response.json({ error: 'no connected account can send here' }, { status: 409 });
    const v = later.create({ conversationId: cid, accountId: acc, body: 'race', dueAt: t + 2 * MIN });
    t += 2 * MIN;
    await later.tick();
    expect(later.get(v.id)!.state).toBe('waiting');
    answer = () => Response.json({ ok: true, accountId: acc, messageId: 'msg_sent3' });
    later.cancel(v.id);
  });

  test('more files than Discord takes in one message go as several, in order, the words and the reply with the first', async () => {
    const ids = Array.from({ length: 23 }, (_, k) => `f${k}`);
    const v = later.create({ conversationId: cid, accountId: acc, body: 'the album', replyTo: 'msg_q', attachments: ids, silent: true, mentionReplied: false, dueAt: t + 2 * MIN });
    const before = sends.length;
    t += 2 * MIN;
    await later.tick();
    const went = sends.slice(before).map((x) => x.b);
    expect(went.map((b) => b.attachments)).toEqual([ids.slice(0, 10), ids.slice(10, 20), ids.slice(20)]);
    expect(went.map((b) => b.clientId)).toEqual([v.id, `${v.id}#1`, `${v.id}#2`]);
    expect(went.map((b) => b.body)).toEqual(['the album', '', '']);
    expect(went.map((b) => b.replyTo)).toEqual(['msg_q', undefined, undefined]);
    expect(went.map((b) => b.mentionReplied)).toEqual([false, undefined, undefined]);
    expect(went.every((b) => b.silent)).toBe(true);
    expect(later.get(v.id)).toMatchObject({ state: 'sent' });
  });

  test('a batch refused after the first went says how many went', async () => {
    let n = 0;
    answer = () => (n++ ? Response.json({ error: 'Discord takes files up to 10 MB' }, { status: 413 }) : Response.json({ ok: true, accountId: acc, messageId: 'msg_b1' }));
    const v = later.create({ conversationId: cid, accountId: acc, body: '', attachments: Array.from({ length: 12 }, (_, k) => `g${k}`), dueAt: t + 2 * MIN });
    t += 2 * MIN;
    await later.tick();
    expect(later.get(v.id)).toMatchObject({ state: 'failed', note: '1 of 2 messages went; the rest did not: Discord takes files up to 10 MB' });
    answer = () => Response.json({ ok: true, accountId: acc, messageId: 'msg_sent4' });
    later.cancel(v.id);
  });

  test('a restart in the middle of a send never sends it again by itself', () => {
    const v = later.create({ conversationId: cid, accountId: acc, body: 'mid-send', dueAt: t + 2 * MIN });
    store.db.query(`UPDATE send_later SET state = 'sending' WHERE id = ?`).run(v.id);
    const again = new SendLater(store, { send: async () => answer(), online: () => true, files: () => [], dropFiles: () => {}, broadcast: () => {}, clock });
    expect(again.get(v.id)).toMatchObject({ state: 'failed' });
    expect(again.get(v.id)!.note).toContain('may have been sent');
    later.cancel(v.id);
  });
});

describe('Repeating, conditional and auto sends', () => {
  let store: Store;
  let later: SendLater;
  let t = Date.UTC(2026, 10, 12, 8, 0); // Thu 2026-11-12 08:00 UTC
  const clock = { now: () => t, setTimeout: () => 0, clearTimeout: () => {} };
  let online = true;
  const sends: { cid: string; b: LaterSend }[] = [];
  const dropped: string[][] = [];
  const readies: { v: P.ScheduledSendView; triggerMsgId?: string }[] = [];
  let acc = '';
  let cid = '';
  let sigAcc = '';
  let sigCid = '';
  let peerId = '';
  let botId = '';
  let selfId = '';

  beforeAll(() => {
    store = new Store(join(dir, 'auto.sqlite'), mediaSigner('s'));
    const a = store.createAccount({ network: 'discord', label: 'main', color: '#000', adapter: 'discord' });
    acc = a.id;
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'self1', displayName: 'Me', isSelf: true } });
    store.ingest(a, { t: 'identity', identity: { nativeId: 'peer1', displayName: 'Alice' } });
    store.ingest(a, { t: 'identity', identity: { nativeId: 'bot1', displayName: 'HelperBot', isBot: true } });
    store.ingest(a, { t: 'conversation', conversation: { nativeId: 'c1', shape: 'direct', participants: ['self1', 'peer1'] } });
    cid = hubId('cnv', 'discord', 'c1');
    selfId = hubId('idn', 'discord', 'self1');
    peerId = hubId('idn', 'discord', 'peer1');
    botId = hubId('idn', 'discord', 'bot1');

    const s = store.createAccount({ network: 'signal', label: 'phone', color: '#00f', adapter: 'signal' });
    sigAcc = s.id;
    store.ingest(s, { t: 'status', status: 'online', self: { nativeId: '+1000', isSelf: true } });
    store.ingest(s, { t: 'conversation', conversation: { nativeId: '+2000', shape: 'direct', participants: ['+1000', '+2000'] } });
    sigCid = hubId('cnv', 'signal', '+2000');

    later = new SendLater(store, {
      send: async (c, b) => {
        sends.push({ cid: c, b });
        return Response.json({ ok: true, accountId: b.accountId, messageId: `msg_${sends.length}` });
      },
      online: () => online,
      files: (ids) => ids.map((i) => `${i}.png`),
      dropFiles: (ids) => dropped.push(ids),
      broadcast: () => {},
      onReady: (v, triggerMsgId) => readies.push({ v, triggerMsgId }),
      clock,
    });
  });
  afterAll(() => store.db.close());

  test('repeating schedule sends with distinct clientIds, keeps uploads until final run, then finishes done', async () => {
    const before = sends.length;
    const v = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Standup check-in',
      attachments: ['rep1'],
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC', maxSends: 2 },
    });
    expect(v.dueAt).toBe(Date.UTC(2026, 10, 12, 9, 0));
    expect(later.heldUploads().has('rep1')).toBe(true);

    // First send at 09:00
    t = Date.UTC(2026, 10, 12, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before + 1);
    expect(sends.at(-1)!.b).toMatchObject({ clientId: `${v.id}@0`, keepUploads: true });
    expect(later.get(v.id)).toMatchObject({ state: 'waiting', sentCount: 1, dueAt: Date.UTC(2026, 10, 13, 9, 0) });
    expect(later.heldUploads().has('rep1')).toBe(true);

    // Second (final) send next day at 09:00
    t = Date.UTC(2026, 10, 13, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before + 2);
    expect(sends.at(-1)!.b).toMatchObject({ clientId: `${v.id}@1` });
    expect(sends.at(-1)!.b.keepUploads).toBeUndefined();
    expect(later.get(v.id)).toMatchObject({ state: 'done', sentCount: 2 });
    expect(later.heldUploads().has('rep1')).toBe(false);
    later.cancel(v.id);
  });

  test('repeating schedule skips missed slots after downtime instead of burst-firing, and supports pause/resume', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 14, 8, 0);
    const v = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Daily ping',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
    });
    // Offline for 3 days -> must skip missed slots, never burst-send
    online = false;
    t = Date.UTC(2026, 10, 17, 10, 0);
    await later.tick();
    expect(sends.length).toBe(before);
    expect(later.get(v.id)).toMatchObject({ state: 'waiting', dueAt: Date.UTC(2026, 10, 18, 9, 0) });
    expect(later.get(v.id)!.note).toContain('Skipped missed slot');
    online = true;

    // Pause prevents sending at due time; resume advances cleanly to next slot
    expect(later.edit(v.id, { paused: true })).toMatchObject({ state: 'paused', note: 'Paused' });
    t = Date.UTC(2026, 10, 18, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before);
    expect(later.edit(v.id, { paused: false })).toMatchObject({ state: 'waiting', dueAt: Date.UTC(2026, 10, 19, 9, 0) });
    later.cancel(v.id);
  });

  test('noReply with onMiss=stop cancels immediately when peer replies; onMiss=skip skips one repeat turn', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 20, 8, 0);
    const nudge = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Just checking in!',
      dueAt: t + 60 * MIN,
      conditions: [{ kind: 'noReply' }],
      onMiss: 'stop',
    });
    const periodic = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Weekly bump',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
      conditions: [{ kind: 'noReply' }],
      onMiss: 'skip',
    });

    // Alice replies at 08:30
    t = Date.UTC(2026, 10, 20, 8, 30);
    store.ingest(store.account(acc)!, { t: 'message', message: { nativeId: 'm_alice1', conversation: 'c1', author: 'peer1', ts: t, body: 'Got it, thanks!' } });
    await later.onMessage({ id: hubId('msg', 'discord', 'm_alice1'), conversationId: cid, authorId: peerId, ts: t, body: 'Got it, thanks!' });

    // One-shot stopped immediately
    expect(later.get(nudge.id)).toMatchObject({ state: 'done' });
    expect(later.get(nudge.id)!.note).toContain('Alice replied');

    // Periodic skips 09:00 today, then fires tomorrow at 09:00 when nobody replies
    t = Date.UTC(2026, 10, 20, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before);
    expect(later.get(periodic.id)).toMatchObject({ state: 'waiting', dueAt: Date.UTC(2026, 10, 21, 9, 0) });
    expect(later.get(periodic.id)!.note).toContain('Skipped: Alice replied');

    t = Date.UTC(2026, 10, 21, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before + 1);
    // nudge finished > 24h earlier and was auto-pruned on list()
    expect(later.get(nudge.id)).toBeNull();
    later.cancel(periodic.id);
  });

  test('noSelfMessage stops when you already sent a message in the chat', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 22, 8, 0);
    const v = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Dont forget!',
      dueAt: t + 60 * MIN,
      conditions: [{ kind: 'noSelfMessage' }],
    });
    t += 10 * MIN;
    store.ingest(store.account(acc)!, { t: 'message', message: { nativeId: 'm_self1', conversation: 'c1', author: 'self1', ts: t, body: 'Already handled' } });
    await later.onMessage({ id: hubId('msg', 'discord', 'm_self1'), conversationId: cid, authorId: selfId, ts: t, body: 'Already handled' });
    expect(later.get(v.id)).toMatchObject({ state: 'done', note: 'Stopped: You already messaged here' });
    t += 60 * MIN;
    await later.tick();
    expect(sends.length).toBe(before);
    later.cancel(v.id);
  });

  test('online trigger waits until peer comes online, refuses non-presence network, and expires cleanly', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 23, 8, 0);
    expect(() => later.create({ conversationId: sigCid, accountId: sigAcc, body: 'hi', trigger: { kind: 'online' } })).toThrow('does not report online status');

    store.presenceNow.set(peerId, 'offline', [], acc, t);
    const v = later.create({ conversationId: cid, accountId: acc, body: 'Got a minute?', trigger: { kind: 'online' }, expiresAt: t + 120 * MIN });
    const expiring = later.create({ conversationId: cid, accountId: acc, body: 'Too late', trigger: { kind: 'online' }, expiresAt: t + 5 * MIN });
    await later.tick();
    expect(sends.length).toBe(before);

    // Expire the short-lived one
    t += 6 * MIN;
    await later.tick();
    expect(later.get(expiring.id)).toMatchObject({ state: 'done', note: 'Expired before sending' });

    // Peer comes online -> fires immediately on onPresence
    store.presenceNow.set(peerId, 'online', ['desktop'], acc, t);
    await later.onPresence([{ identityId: peerId, state: 'online', at: t }]);
    expect(sends.length).toBe(before + 1);
    expect(later.get(v.id)).toMatchObject({ state: 'sent' });
    later.cancel(expiring.id);
  });

  test('message trigger auto-replies safely: ignores self/bots/old messages, enforces cooldown, supports confirm', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 24, 10, 0);
    const auto = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Guest wifi is sunshine42',
      trigger: { kind: 'message', match: 'wifi', matchMode: 'contains', replyToTrigger: true, cooldownMs: 30 * MIN },
      repeat: { unit: 'each' },
      conditions: [{ kind: 'window', start: '09:00', end: '18:00', tz: 'UTC' }],
    });

    // Old message (before armedAt) ignored
    await later.onMessage({ id: 'msg_old', conversationId: cid, authorId: peerId, ts: t - 1000, body: 'whats the wifi?' });
    // Self message ignored
    await later.onMessage({ id: 'msg_self', conversationId: cid, authorId: selfId, ts: t + 1000, body: 'wifi check' });
    // Bot message ignored
    await later.onMessage({ id: 'msg_bot', conversationId: cid, authorId: botId, ts: t + 2000, body: 'wifi status' });
    // Non-matching text ignored
    await later.onMessage({ id: 'msg_other', conversationId: cid, authorId: peerId, ts: t + 3000, body: 'hello there' });
    expect(sends.length).toBe(before);

    // Matching message from Alice fires and replies directly to it
    t += 1 * MIN;
    await later.onMessage({ id: 'msg_ask1', conversationId: cid, authorId: peerId, ts: t, body: 'Hey what is the WiFi password?' });
    expect(sends.length).toBe(before + 1);
    expect(sends.at(-1)!.b).toMatchObject({ body: 'Guest wifi is sunshine42', replyTo: 'msg_ask1', clientId: `${auto.id}@0` });

    // Within 30m cooldown -> ignored
    t += 5 * MIN;
    await later.onMessage({ id: 'msg_ask2', conversationId: cid, authorId: peerId, ts: t, body: 'wifi again?' });
    expect(sends.length).toBe(before + 1);

    // Outside active window (19:00 UTC) -> ignored
    t = Date.UTC(2026, 10, 24, 19, 0);
    await later.onMessage({ id: 'msg_ask3', conversationId: cid, authorId: peerId, ts: t, body: 'wifi?' });
    expect(sends.length).toBe(before + 1);

    // Next day inside window, past cooldown -> fires again
    t = Date.UTC(2026, 10, 25, 10, 0);
    await later.onMessage({ id: 'msg_ask4', conversationId: cid, authorId: peerId, ts: t, body: 'wifi please' });
    expect(sends.length).toBe(before + 2);
    expect(sends.at(-1)!.b).toMatchObject({ replyTo: 'msg_ask4', clientId: `${auto.id}@1` });
    later.cancel(auto.id);

    // Confirm-before-sending holds and notifies instead of auto-sending, then sendNow sends with replyToTrigger
    const confirmRule = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Sure, on my way!',
      trigger: { kind: 'message', match: 'ready\\?', matchMode: 'regex', replyToTrigger: true },
      confirm: true,
    });
    const beforeConfirm = sends.length;
    const beforeReady = readies.length;
    t += 2 * MIN;
    await later.onMessage({ id: 'msg_ready_q', conversationId: cid, authorId: peerId, ts: t, body: 'Are you READY?' });
    expect(sends.length).toBe(beforeConfirm);
    expect(readies.length).toBe(beforeReady + 1);
    expect(later.get(confirmRule.id)).toMatchObject({ state: 'held' });
    expect(later.get(confirmRule.id)!.note).toContain('Alice wrote');
    await later.sendNow(confirmRule.id);
    expect(sends.length).toBe(beforeConfirm + 1);
    expect(sends.at(-1)!.b).toMatchObject({ replyTo: 'msg_ready_q' });
  });

  test('quiet trigger waits until conversation has been silent for quietMs', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 26, 12, 0);
    store.ingest(store.account(acc)!, { t: 'message', message: { nativeId: 'm_chatty', conversation: 'c1', author: 'peer1', ts: t, body: 'chatting' } });
    const v = later.create({ conversationId: cid, accountId: acc, body: 'Topic change!', trigger: { kind: 'quiet', quietMs: 30 * MIN } });
    t += 15 * MIN;
    await later.tick();
    expect(sends.length).toBe(before);
    expect(later.get(v.id)!.note).toContain('Waiting for 30 min quiet');
    t += 15 * MIN;
    await later.tick();
    expect(sends.length).toBe(before + 1);
    expect(later.get(v.id)!.state).toBe('sent');
  });

  test('custom stopOn endings: keyword, reaction on last sent, presence, and calendar deadline', async () => {
    const before = sends.length;
    t = Date.UTC(2026, 10, 27, 8, 0);

    // 1. Stop on keyword ("done") from others
    const kw = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Checklist reminder',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
      stopOn: [{ kind: 'keyword', match: 'done', who: 'others' }],
    });
    // Self saying "done" ignored when who=others
    t += 5 * MIN;
    await later.onMessage({ id: 'm_kw_self', conversationId: cid, authorId: selfId, ts: t, body: 'not done yet' });
    expect(later.get(kw.id)!.state).toBe('waiting');
    // Alice saying "All DONE!" stops it immediately
    t += 5 * MIN;
    await later.onMessage({ id: 'm_kw_peer', conversationId: cid, authorId: peerId, ts: t, body: 'All DONE!' });
    expect(later.get(kw.id)).toMatchObject({ state: 'done' });
    expect(later.get(kw.id)!.note).toContain('matched “done”');
    later.cancel(kw.id);

    // 2. Stop on ✅ reaction to the last sent message
    const rx = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'React ✅ when complete',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
      stopOn: [{ kind: 'reaction', emoji: '✅', on: 'lastSent', who: 'others' }],
    });
    t = Date.UTC(2026, 10, 27, 9, 0);
    await later.tick();
    expect(sends.length).toBe(before + 1);
    const sentId = later.get(rx.id)!.messageId!;
    // Reaction on another message or different emoji does not stop it
    await later.onReaction({ conversationId: cid, messageId: 'msg_unrelated', authorId: peerId, key: '✅', ts: t + 1000 });
    await later.onReaction({ conversationId: cid, messageId: sentId, authorId: peerId, key: '👀', ts: t + 2000 });
    expect(later.get(rx.id)!.state).toBe('waiting');
    // ✅ reaction on the last sent message stops it immediately
    await later.onReaction({ conversationId: cid, messageId: sentId, authorId: peerId, key: '✅', ts: t + 3000 });
    expect(later.get(rx.id)).toMatchObject({ state: 'done' });
    expect(later.get(rx.id)!.note).toContain('reacted ✅');
    later.cancel(rx.id);

    // 3. Stop on presence (offline) and calendar deadline
    store.presenceNow.set(peerId, 'online', ['desktop'], acc, t);
    const pr = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Ping while online',
      repeat: { unit: 'interval', every: 30 * MIN },
      dueAt: t + 30 * MIN,
      stopOn: [{ kind: 'presence', state: 'offline' }],
    });
    const cal = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Prep before demo',
      repeat: { unit: 'daily', time: '10:00', tz: 'UTC' },
      stopOn: [{ kind: 'calendar', title: 'Friday Demo', when: 'start', at: t + 20 * MIN }],
    });
    store.presenceNow.set(peerId, 'offline', [], acc, t + 5 * MIN);
    await later.onPresence([{ identityId: peerId, state: 'offline', at: t + 5 * MIN }]);
    expect(later.get(pr.id)).toMatchObject({ state: 'done', note: 'Stopped: They went offline' });
    t += 20 * MIN;
    await later.tick();
    expect(later.get(cal.id)).toMatchObject({ state: 'done', note: 'Stopped: Friday Demo started' });
    later.cancel(pr.id);
    later.cancel(cal.id);
  });

  test('own echoed message, bots, pre-armed reactions, static presence, and imminent deadlines on body edit', async () => {
    t = Date.UTC(2026, 10, 28, 8, 55);
    // 1. Repeating rule with selfMessage + keyword(any) does NOT kill itself when its own echoed message arrives with ts > armed_at
    const rep = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Daily standup ping',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
      conditions: [{ kind: 'noSelfMessage' }],
      stopOn: [
        { kind: 'selfMessage' },
        { kind: 'keyword', match: 'standup', who: 'any' },
      ],
    });
    t = Date.UTC(2026, 10, 28, 9, 0);
    await later.tick();
    const sentId = later.get(rep.id)!.messageId!;
    // Server echoes the rule's own message with +500ms clock skew, persisted in DB too
    store.db
      .query(`INSERT INTO message (id, network, native_id, conversation_id, author_id, ts, body) VALUES (?, 'discord', ?, ?, ?, ?, ?)`)
      .run(sentId, `nat_${sentId}`, cid, selfId, t + 500, 'Daily standup ping');
    await later.onMessage({ id: sentId, conversationId: cid, authorId: selfId, ts: t + 500, body: 'Daily standup ping' });
    expect(later.get(rep.id)!.state).toBe('waiting');
    // Next day's tick still fires (DB fallback in checkConditions & checkMessageStopsFallback also skips r.message_id)
    const beforeNext = sends.length;
    t = Date.UTC(2026, 10, 29, 9, 0);
    await later.tick();
    expect(sends.length).toBe(beforeNext + 1);
    expect(later.get(rep.id)!.state).toBe('waiting');
    later.cancel(rep.id);

    // 2. Bot messages do not trip reply/keyword stop rules, and pre-armed / bot reactions do not trip reaction stop rules
    t = Date.UTC(2026, 10, 30, 8, 0);
    const botSafe = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Reminder',
      repeat: { unit: 'daily', time: '09:00', tz: 'UTC' },
      stopOn: [
        { kind: 'reply' },
        { kind: 'keyword', match: 'done', who: 'others' },
        { kind: 'reaction', emoji: '✅', on: 'any', who: 'others' },
      ],
    });
    await later.onMessage({ id: 'm_bot_1', conversationId: cid, authorId: botId, ts: t + 1000, body: 'done!' });
    await later.onReaction({ conversationId: cid, messageId: 'm_old', authorId: peerId, key: '✅', ts: t - 5000 });
    await later.onReaction({ conversationId: cid, messageId: 'm_bot_rx', authorId: botId, key: '✅', ts: t + 2000 });
    expect(later.get(botSafe.id)!.state).toBe('waiting');
    later.cancel(botSafe.id);

    // 3. Presence stop ("until offline") ignores pre-existing offline state on tick() until a real transition occurs
    store.presenceNow.set(peerId, 'offline', [], acc, t - 60_000);
    const pr = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Ping',
      repeat: { unit: 'interval', every: 30 * MIN },
      dueAt: t + 30 * MIN,
      stopOn: [{ kind: 'presence', state: 'offline' }],
    });
    t += 5 * MIN;
    await later.tick();
    expect(later.get(pr.id)!.state).toBe('waiting');
    // Real transition: online -> offline stops it
    store.presenceNow.set(peerId, 'online', ['desktop'], acc, t + 1000);
    await later.onPresence([{ identityId: peerId, state: 'online', at: t + 1000 }]);
    expect(later.get(pr.id)!.state).toBe('waiting');
    store.presenceNow.set(peerId, 'offline', [], acc, t + 2000);
    await later.onPresence([{ identityId: peerId, state: 'offline', at: t + 2000 }]);
    expect(later.get(pr.id)).toMatchObject({ state: 'done', note: 'Stopped: They went offline' });
    later.cancel(pr.id);

    // 4. Editing body on a rule whose calendar stop is 30 seconds away succeeds
    const calEdit = later.create({
      conversationId: cid,
      accountId: acc,
      body: 'Initial draft',
      dueAt: t + 10 * MIN,
      stopOn: [{ kind: 'calendar', title: 'Sync', when: 'start', at: t + 2 * MIN }],
    });
    t += 90_000; // calendar deadline is now 30s away
    const edited = later.edit(calEdit.id, { body: 'Updated draft' });
    expect(edited.body).toBe('Updated draft');
    later.cancel(calEdit.id);
  });
});

describe('the send passes silent and no-ping only where the account can', () => {
  const sent: any[] = [];
  let hub: HubServer;
  let store: Store;
  let port = 0;
  let dc = '';
  const send = (conv: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify(body) });

  beforeAll(() => {
    store = new Store(join(dir, 'flags.sqlite'), mediaSigner('s'));
    const sup = { authorize: () => null, online: () => true, command: async (_: string, c: any) => (sent.push(c), { nativeId: 'x' }) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: join(dir, 'flags'), webDist: dir, open: true, secret: 's' });
    port = hub.start().port!;
    const a = store.createAccount({ network: 'discord', label: 'dc', color: '#000', adapter: 'discord' });
    store.ingest(a, { t: 'hello', network: 'discord', version: '1', capabilities: ['send'] });
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: '1', isSelf: true } });
    store.ingest(a, { t: 'conversation', conversation: { nativeId: '200', shape: 'group', name: 'g', participants: ['1', '2'] } });
    store.ingest(a, { t: 'message', message: { nativeId: '300', conversation: '200', author: '2', ts: Date.now(), body: 'q' } });
    dc = hubId('cnv', 'discord', '200');
  });
  afterAll(() => {
    hub.stop();
    store.db.close();
  });

  test('without the capabilities: refused, and the adapter is never asked', async () => {
    const r1 = await send(dc, { body: 'shh', silent: true });
    expect(r1.status).toBe(409);
    expect(((await r1.json()) as any).error).toContain('cannot send silently');
    const r2 = await send(dc, { body: 'no ping', replyTo: hubId('msg', 'discord', '300'), mentionReplied: false });
    expect(r2.status).toBe(409);
    expect(sent.length).toBe(0);
    // A plain send carries neither.
    expect((await send(dc, { body: 'plain', replyTo: hubId('msg', 'discord', '300'), mentionReplied: true })).status).toBe(200);
    expect(sent.at(-1).silent).toBeUndefined();
    expect(sent.at(-1).mentionReplied).toBeUndefined();
  });

  test('with them: both go to the adapter; no-ping only on a reply', async () => {
    const a = store.accounts()[0];
    store.ingest(a, { t: 'hello', network: 'discord', version: '1', capabilities: ['send', 'silentSend', 'replyMention'] });
    expect((await send(dc, { body: 'shh', silent: true, replyTo: hubId('msg', 'discord', '300'), mentionReplied: false })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ t: 'send', body: 'shh', replyTo: '300', silent: true, mentionReplied: false });
    expect((await send(dc, { body: 'not a reply', mentionReplied: false })).status).toBe(200);
    expect(sent.at(-1).mentionReplied).toBeUndefined();
  });

  test('Send later through the route: a chat or a conversation, its account picked now, refusals as words', async () => {
    const post = (b: unknown) => fetch(`http://127.0.0.1:${port}/api/scheduled`, { method: 'POST', body: JSON.stringify(b) });
    const r = await post({ conversationId: dc, body: 'later', dueAt: Date.now() + 10 * MIN, silent: true });
    expect(r.status).toBe(200);
    const v = (await r.json()) as P.ScheduledSendView;
    expect(v).toMatchObject({ where: 'hub', conversationId: dc, accountId: store.accounts()[0].id, silent: true, state: 'waiting' });
    const bad = await post({ conversationId: dc, body: 'later', dueAt: Date.now() - 1 });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toContain('at least a minute');
    const list = (await (await fetch(`http://127.0.0.1:${port}/api/scheduled`)).json()) as { items: P.ScheduledSendView[] };
    expect(list.items.map((x) => x.id)).toEqual([v.id]);
    const del = await fetch(`http://127.0.0.1:${port}/api/scheduled/${v.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    // Repeating + conditional schedule through HTTP routes, including pause/resume
    const repRes = await post({
      conversationId: dc,
      body: 'Weekly check-in',
      repeat: { unit: 'weekdays', time: '09:00', tz: 'UTC' },
      conditions: [{ kind: 'noReply' }],
      onMiss: 'skip',
      confirm: true,
    });
    expect(repRes.status).toBe(200);
    const rep = (await repRes.json()) as P.ScheduledSendView;
    expect(rep).toMatchObject({ repeat: { unit: 'weekdays', time: '09:00', tz: 'UTC' }, conditions: [{ kind: 'noReply' }], onMiss: 'skip', confirm: true, state: 'waiting' });
    const pausedRes = await fetch(`http://127.0.0.1:${port}/api/scheduled/${rep.id}`, { method: 'PATCH', body: JSON.stringify({ paused: true }) });
    expect(pausedRes.status).toBe(200);
    expect((await pausedRes.json()) as P.ScheduledSendView).toMatchObject({ state: 'paused', note: 'Paused' });
    const resumedRes = await fetch(`http://127.0.0.1:${port}/api/scheduled/${rep.id}`, { method: 'PATCH', body: JSON.stringify({ paused: false }) });
    expect(resumedRes.status).toBe(200);
    expect((await resumedRes.json()) as P.ScheduledSendView).toMatchObject({ state: 'waiting', note: null });
    expect((await fetch(`http://127.0.0.1:${port}/api/scheduled/${rep.id}`, { method: 'DELETE' })).status).toBe(200);
  });
});

describe('saved on the network, reminders, previews off, its own scheduled messages (demo Discord)', () => {
  const dd = join(dir, 'demo');
  let store: Store;
  let extras: SendExtras;
  const adapters = new Map<string, { command: (c: P.AdapterCommand) => void; stop(): void }>();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const due: DueReminder[] = [];
  const MAIN = 'acc_demo-discord-main';

  const req = (method: string, path: string, body?: unknown) =>
    extras.route(new Request(`http://hub${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), new URL(`http://hub${path}`), path.split('?')[0]).then(async (r) => ({ status: r!.status, body: (await r!.json()) as any }));

  beforeAll(() => {
    mkdirSync(dd, { recursive: true });
    store = new Store(join(dd, 'hub.sqlite'), mediaSigner('s'));
    store.reminderDue = (r) => due.push(r);
    store.db.transaction(() => {
      for (const acc of createDemoAccounts(store)) {
        const adir = join(dd, acc.id);
        mkdirSync(adir, { recursive: true });
        const a = demoFactory(acc, adir)! as unknown as { command: (c: P.AdapterCommand) => void; stop(): void; start(e: (ev: P.AdapterEvent) => void): void };
        adapters.set(acc.id, a);
        a.start((ev) => {
          if (ev.t === 'reply') {
            const p = pending.get(ev.id);
            pending.delete(ev.id);
            if (ev.ok) p?.resolve(ev.result);
            else p?.reject(new Error(ev.error));
            return;
          }
          store.ingest(store.account(acc.id)!, ev);
        });
      }
    })();
    store.flush();
    extras = new SendExtras({
      store,
      online: () => true,
      command: <T>(account: string, cmd: any) =>
        new Promise<T>((resolve, reject) => {
          const id = crypto.randomUUID();
          pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
          adapters.get(account)!.command({ ...cmd, id });
        }),
      send: async () => Response.json({ ok: true }),
      chatRoute: () => 'no chats here',
      pickAccount: (c, requested) => {
        const vs = store.vantageAccounts('conversation', c);
        return requested && vs.includes(requested) ? requested : (vs.find((a) => a === MAIN) ?? vs[0] ?? null);
      },
      files: () => [],
      dropFiles: () => {},
      broadcast: () => {},
      flush: () => store.flush(),
      messages: (ids) => {
        const views = store.messageViews(store.raw(`SELECT * FROM message WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)));
        return { messages: views, identities: store.identitiesOf(views) };
      },
    });
  });
  afterAll(() => {
    for (const a of adapters.values()) a.stop();
    store.db.close();
  });

  const someMessage = (own: boolean) => {
    const self = store.account(MAIN)!.self_identity;
    const r = store.one<{ id: string }>(
      `SELECT m.id FROM message m JOIN vantage v ON v.target_kind = 'conversation' AND v.target_id = m.conversation_id AND v.account_id = ? WHERE m.network = 'discord' AND m.author_id ${own ? '=' : '!='} ? ORDER BY m.ts DESC LIMIT 1`,
      MAIN,
      self,
    );
    if (!r) throw new Error('no message');
    return r.id;
  };

  test('save with a reminder, list it fresh with its message, then remove it', async () => {
    const mid = someMessage(false);
    const dueAt = Date.now() + 60 * MIN;
    const saved = await req('POST', `/api/messages/${mid}/save`, { dueAt });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ accountId: MAIN, messageId: mid, dueAt });
    const page = await req('GET', '/api/saved?fresh=1');
    expect(page.body.saved.map((s: P.SavedView) => s.messageId)).toEqual([mid]);
    expect(page.body.messages.map((m: P.MessageView) => m.id)).toEqual([mid]);
    expect(page.body.errors).toEqual([]);
    expect((await req('POST', `/api/messages/${mid}/save`, { remove: true })).status).toBe(200);
    expect((await req('GET', '/api/saved')).body.saved).toEqual([]);
  });

  test('a reminder that comes due on the network is handed on to notify', () => {
    const acc = store.account(MAIN)!;
    store.ingest(acc, { t: 'reminderDue', saved: { conversation: '1', message: '424242', savedAt: 1, dueAt: 2, summary: { author: 'Kai', text: 'call me' } } });
    expect(due.at(-1)).toMatchObject({ accountId: MAIN, messageId: hubId('msg', 'discord', '424242'), dueAt: 2 });
  });

  test('previews come off your own message only', async () => {
    expect((await req('POST', `/api/messages/${someMessage(false)}/remove-previews`)).status).toBe(403);
    expect((await req('POST', `/api/messages/${someMessage(true)}/remove-previews`)).status).toBe(200);
  });

  test("the hub's copy keeps no previews once the network took them off, even when the edit comes back without any", async () => {
    const mid = someMessage(true);
    const row = store.one<{ native_id: string; conversation_id: string }>('SELECT native_id, conversation_id FROM message WHERE id = ?', mid)!;
    const conv = store.nativeOf('conversation', row.conversation_id)!.nativeId;
    const author = store.nativeOf('identity', store.account(MAIN)!.self_identity!)!.nativeId;
    const fact = { nativeId: row.native_id, conversation: conv, author, ts: Date.now(), body: 'see https://example.com/a' };
    store.ingest(store.account(MAIN)!, { t: 'message', message: { ...fact, extra: { embeds: [{ url: 'https://example.com/a', title: 'A page' }], quote: { author: null, ts: 1, text: 'q' } } } });
    store.flush();
    expect(store.messageView(mid)!.embeds.length).toBe(1);
    // Answered as Signal's and Telegram's edits are: the message again with its words and no extra, which leaves what
    // is stored.
    const a = adapters.get(MAIN)!;
    const real = a.command;
    const seen: P.AdapterCommand[] = [];
    a.command = (cmd: P.AdapterCommand) => {
      seen.push(cmd);
      store.ingest(store.account(MAIN)!, { t: 'message', live: true, message: { ...fact, editedTs: Date.now() } });
      if ('id' in cmd) {
        const p = pending.get(cmd.id);
        pending.delete(cmd.id);
        p?.resolve({});
      }
    };
    try {
      expect((await req('POST', `/api/messages/${mid}/remove-previews`)).status).toBe(200);
    } finally {
      a.command = real;
    }
    expect(seen).toMatchObject([{ t: 'suppressEmbeds', conversation: conv, message: row.native_id, body: 'see https://example.com/a' }]);
    expect(store.messageView(mid)!.embeds).toEqual([]);
    // What else it kept stays.
    expect(JSON.parse(store.one<{ extra: string }>('SELECT extra FROM message WHERE id = ?', mid)!.extra).quote).toMatchObject({ text: 'q' });
  });

  test("the network's own scheduled messages sit beside the hub's, and can be cancelled", async () => {
    const list = (await req('GET', '/api/scheduled?network=1')).body.items as P.ScheduledSendView[];
    const native = list.filter((x) => x.where === 'network');
    expect(native.length).toBeGreaterThan(0);
    expect(native[0]).toMatchObject({ accountId: MAIN, body: 'Happy birthday! 🎂' });
    expect((await req('DELETE', `/api/scheduled/${native[0].id}`)).status).toBe(200);
    const again = (await req('GET', '/api/scheduled?network=1')).body.items as P.ScheduledSendView[];
    expect(again.filter((x) => x.where === 'network' && x.accountId === MAIN)).toEqual([]);
  });

  test('silent is refused for an account that cannot, before it is kept', async () => {
    const sig = store.accounts().find((a) => a.network === 'signal')!;
    const conv = store.one<{ target_id: string }>(`SELECT target_id FROM vantage WHERE account_id = ? AND target_kind = 'conversation' LIMIT 1`, sig.id)!.target_id;
    const r = await req('POST', '/api/scheduled', { conversationId: conv, accountId: sig.id, body: 'x', silent: true, dueAt: Date.now() + 10 * MIN });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('cannot send silently');
  });
});
