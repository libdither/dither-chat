/**
 * The send queue (sendqueue.ts, docs/sync.md "The send queue"): order within a chat, a repeat after a restart, a
 * restart mid-send, a held or in-doubt head blocking what is behind it, holds when the chat moved on, the countdown
 * while a device watches, and the answer older callers still get. A real hub over HTTP and its live socket, with a fake
 * account whose sends the test answers by hand, and a FakeClock for the countdown.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { FakeClock } from './fixtures/clock.ts';
import { memTempDir } from './fixtures/memdir.ts';

const dir = memTempDir('dither-sendq-');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A send the fake account was asked to make, to answer when the test says. */
interface Call {
  accountId: string;
  body: string;
  answer: (nativeId?: string) => void;
  fail: (e: Error) => void;
}

const lost = (code: string, message: string) => Object.assign(new Error(message), { code });

let worlds = 0;
/** A hub on a fresh store, whose account answers sends by hand (`auto` answers each at once, with an echo). */
function world(jxl?: () => Promise<null>) {
  const n = ++worlds;
  const store = new Store(':memory:', mediaSigner('s'));
  const clock = new FakeClock(1_000_000);
  const calls: Call[] = [];
  const callWaiters: (() => void)[] = [];
  const told: { title: string; body: string; conversationId: string }[] = [];
  let auto = true;
  let ts = 10_000;
  let native = 0;
  const sup = {
    authorize: () => null,
    online: () => true,
    command: (accountId: string, c: any) => {
      if (c.t !== 'send') return Promise.resolve({});
      return new Promise((resolve, reject) => {
        const call: Call = {
          accountId,
          body: c.body,
          answer: (nativeId = `out-${++native}`) => {
            // The network's echo, as an adapter sends it after a send.
            const sender = store.account(accountId);
            if (sender) message(nativeId, sender.id === acc.id ? 'me' : 'other', c.body, sender);
            resolve({ nativeId });
          },
          fail: reject,
        };
        calls.push(call);
        for (const w of callWaiters.splice(0)) w();
        if (auto) call.answer();
      });
    },
    created: async () => {},
  } as any;
  const acc: AccountRow = store.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
  store.ingest(acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send'] });
  store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c', shape: 'group', name: 'Chat' } });
  const conv = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'c'`)!.id;
  /** A message into the chat; its hub id. */
  const message = (nativeId: string, author: string, body: string, sender = acc) => {
    store.ingest(sender, { t: 'message', live: true, message: { nativeId, conversation: 'c', author, ts: (ts += 1000), body } });
    return store.one<{ id: string; ts: number }>(`SELECT id, ts FROM message WHERE native_id = ?`, nativeId)!;
  };
  let hub: HubServer;
  let url = '';
  const sockets: WebSocket[] = [];
  const open = () => {
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: join(dir, `w${n}`), webDist: dir, open: true, secret: 's', clock, jxl, onSendHeld: (t) => told.push(t) });
    url = `http://127.0.0.1:${hub.start().port}`;
  };
  open();
  const w = {
    acc,
    store,
    clock,
    calls,
    told,
    conv,
    message,
    get hub() {
      return hub;
    },
    get url() {
      return url;
    },
    set auto(on: boolean) {
      auto = on;
    },
    /** The next time the account is asked to send: once `calls` has `count` of them. */
    callCount: (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => (calls.length >= count ? resolve() : callWaiters.push(check));
        check();
      }),
    send: (b: Record<string, unknown>) => fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify(b) }),
    act: (clientId: string, action: P.SendAction['action']) => fetch(`${url}/api/sends/${clientId}`, { method: 'POST', body: JSON.stringify({ action }) }),
    row: (clientId: string) => hub.queue.get(clientId)!,
    /** A hub stopped and a new one started over the same store, as a restart. */
    restart() {
      // The hub stops first, closing its sockets, as a real restart does.
      w.stop();
      w.start();
    },
    /** The two halves of a restart, for what happens between them. */
    stop() {
      hub.stop();
      sockets.splice(0);
    },
    start: () => open(),
    /** What /api/sync answers a page that last saw the journal at `from`. */
    sync: async (from: { v: number; epoch: string; seq: number }) =>
      (await (await fetch(`${url}/api/sync`, { method: 'POST', body: JSON.stringify({ v: from.v, epoch: from.epoch, since: from.seq, timelines: [] } satisfies P.SyncRequest) })).json()) as P.SyncResponse,
    /** A page's live socket, with the `sends` frames it got. */
    async socket() {
      const ws = new WebSocket(`${url.replace('http', 'ws')}/api/live`);
      sockets.push(ws);
      const frames: P.SendRow[][] = [];
      const waiters: (() => void)[] = [];
      const pongs: (() => void)[] = [];
      ws.onmessage = (e) => {
        if (e.data === 'pong') return void pongs.shift()?.();
        if (typeof e.data !== 'string') return;
        for (const ev of JSON.parse(e.data) as P.ClientEvent[]) if (ev.t === 'sends') frames.push(ev.rows);
        for (const f of waiters.splice(0)) f();
      };
      await new Promise((r) => (ws.onopen = r));
      return {
        ws,
        /**
         * Says it shows these chats at their newest message (P.ClientWatching). Resolves once the hub has taken it in:
         * a ping after it is answered after it.
         */
        watch: (ids: string[]) => {
          ws.send(JSON.stringify({ t: 'watching', label: 'Computer', conversationIds: ids } satisfies P.ClientWatching));
          ws.send('ping');
          return new Promise<void>((r) => pongs.push(r));
        },
        /** The first `sends` frame from now on whose rows pass `f`. */
        frame: (f: (rows: P.SendRow[]) => boolean) =>
          new Promise<P.SendRow[]>((resolve) => {
            const from = frames.length;
            const check = () => {
              const hit = frames.slice(from).find(f);
              if (hit) resolve(hit);
              else waiters.push(check);
            };
            check();
          }),
      };
    },
    close() {
      for (const s of sockets.splice(0)) s.close();
      hub.stop();
    },
  };
  return w;
}

let current: ReturnType<typeof world> | null = null;
const fresh = (jxl?: () => Promise<null>) => (current = world(jxl));
afterEach(() => {
  current?.close();
  current = null;
});

const byId = (rows: P.SendRow[], id: string) => rows.find((r) => r.clientId === id);

const day = 86_400_000;

describe('durable send receipts', () => {
  for (const action of ['Forget', 'self-delete'] as const) {
    for (const late of [false, true]) {
      test(`${action} replaces a sent payload with its receipt when the answer comes ${late ? 'after' : 'before'} erasure`, async () => {
        const w = fresh();
        if (action === 'Forget') w.store.setRetention({ ...w.store.retention(), adversarial: true, disappearing: true });
        w.auto = false;
        const b = { clientId: 'forgotten', body: 'outgoing' };
        const pending = w.send(b);
        await w.callCount(1);
        const { id } = w.message('delivered', 'me', b.body);
        if (!late) {
          w.calls[0].answer('delivered');
          await w.hub.queue.settled(b.clientId);
        }
        const deletion = { t: 'delete', nativeId: 'delivered', conversation: 'c' } as const;
        if (action === 'Forget') {
          w.store.ingest(w.acc, { ...deletion, reason: 'expired' });
          const from = w.store.journal.position();
          const erased = await fetch(w.url + '/api/retention/erase', { method: 'POST', body: JSON.stringify({ what: 'disappeared' }) });
          expect(await erased.json()).toEqual({ erased: 1 });
          expect(await w.sync(from)).toEqual({ full: true, reason: 'the journal started over' });
        } else {
          w.store.ingest(w.acc, deletion);
          expect(w.store.one('SELECT 1 FROM message_forget')).toBeNull();
        }
        if (late) w.calls[0].answer('delivered');
        const first = await (await pending).json();
        expect(first).toMatchObject({ ok: true, messageId: id });
        expect(w.store.keptKinds()).toMatchObject({ deleted: false, disappeared: false });
        expect(w.row(b.clientId)).toMatchObject({ state: 'sent', body: '', files: [], messageId: id });
        expect(w.hub.queue.rows()).toEqual([]);
        expect(w.store.messageView(id)?.body).toBe('');
        w.restart();
        w.auto = true;
        expect(await (await w.send(b)).json()).toEqual(first);
        expect(w.calls).toHaveLength(1);
      });
    }
  }

  test('self-deletion clears the sent payload on live and reconnecting devices', async () => {
    const w = fresh();
    const page = await w.socket();
    const sent = page.frame((rows) => byId(rows, 'gone')?.state === 'sent');
    await w.send({ body: 'outgoing', clientId: 'gone' });
    expect(byId(await sent, 'gone')?.body).toBe('outgoing');
    w.hub.flush();
    const from = w.store.journal.position();
    const cleared = page.frame((rows) => rows.length === 0);
    w.store.ingest(w.acc, { t: 'delete', nativeId: 'out-1', conversation: 'c' });
    w.hub.flush();
    const delta = await w.sync(from);
    if (delta.full) throw new Error(delta.reason);
    expect(delta.events.find((e) => e.t === 'sends')).toMatchObject({ rows: [] });
    expect(await cleared).toEqual([]);
  });

  test('a lost answer survives a restart, pruning and another restart without keeping the payload', async () => {
    const w = fresh();
    const body = { clientId: 'lost', body: 'old text', pressedAt: w.clock.now() };
    const result = await (await w.send(body)).json();
    expect(result).toMatchObject({ ok: true, result: { nativeId: 'out-1' } });
    w.restart();
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    expect(w.store.one('SELECT * FROM send_queue WHERE client_id = ?', 'lost')).toBeNull();
    w.restart();
    expect(await (await w.send(body)).json()).toEqual(result);
    const replay = await w.send({ ...body, ack: 'hub', body: 'replacement', attachments: ['expired'] });
    expect(await replay.json()).toMatchObject({ queued: true, row: {
      clientId: 'lost', state: 'sent', accountId: w.acc.id, body: '', files: [], filesComing: false,
    } });
    expect(w.hub.queue.rows()).toEqual([]);
    expect(w.hub.queue.prune(w.clock.now() + 30 * day)).toBe(0);
    expect(w.calls).toHaveLength(1);

    w.store.ingest(w.acc, { t: 'conversation', conversation: { nativeId: 'second', shape: 'group', name: 'Other' } });
    const { id } = w.store.one<{ id: string }>("SELECT id FROM conversation WHERE native_id = 'second'")!;
    const conflict = await fetch(w.url + '/api/conversations/' + id + '/send', { method: 'POST', body: JSON.stringify(body) });
    expect(conflict.status).toBe(409);
    expect(w.calls).toHaveLength(1);
    expect((await w.send({ ...body, clientId: 'different' })).ok).toBe(true);
    expect(w.calls).toHaveLength(2);
    expect(w.row('different').seq).toBeGreaterThan(w.row('lost').seq);
  });

  test('a direct answer uses the same canonical client ID as acceptance', async () => {
    const w = fresh();
    const clientId = 'long'.repeat(18);
    const first = await (await w.send({ clientId, body: 'only once' })).json();
    expect(first).toMatchObject({ result: { nativeId: 'out-1' } });
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    expect(await (await w.hub.queue.answer(clientId)).json()).toEqual(first);
  });

  test('cleanup cannot erase the queue entry if the receipt write fails', async () => {
    const w = fresh();
    const b = { clientId: 'atomic', body: 'once' };
    const first = await (await w.send(b)).json();
    w.store.db.exec(`CREATE TEMP TRIGGER refuse_receipt BEFORE INSERT ON send_receipt
      BEGIN SELECT RAISE(ABORT, 'cannot save receipt'); END;`);
    expect(() => w.hub.queue.prune(w.clock.now() + 15 * day)).toThrow('cannot save receipt');
    expect(w.row(b.clientId)).toMatchObject({ state: 'sent', body: b.body });
    expect(await (await w.send(b)).json()).toEqual(first);
    expect(w.calls).toHaveLength(1);
  });

  test('a device watching an old copy cannot release it by countdown', async () => {
    const w = fresh();
    const seenUpTo = w.message('seen', 'peer', 'first');
    w.message('later', 'peer', 'later');
    const page = await w.socket();
    await page.watch([w.conv]);
    const b = { clientId: 'verify', body: 'old', pressedAt: w.clock.now() - 15 * day, seenUpTo };
    expect((await w.send(b)).status).toBe(504);
    await w.clock.advance(11_000);
    expect(w.row(b.clientId)).toMatchObject({ state: 'unsure', holdUntil: null });
    expect(w.calls).toHaveLength(0);
  });

  test('a person still owns the outcome of a direct message after its only route is archived', async () => {
    const w = fresh();
    w.store.ingest(w.acc, { t: 'identity', identity: { nativeId: 'peer', displayName: 'Peer' } });
    w.store.ingest(w.acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['me', 'peer'] } });
    w.store.ingest(w.acc, { t: 'message', message: { nativeId: 'first', conversation: 'dm', author: 'peer', body: 'hi', ts: 1000 } });
    const cid = w.store.one<{ id: string }>("SELECT id FROM conversation WHERE native_id = 'dm'")!.id;
    const person = w.store.one<{ person_id: string }>("SELECT person_id FROM identity WHERE native_id = 'peer'")!.person_id;
    const send = (ack?: 'hub') => fetch(w.url + '/api/chats/person:' + person + '/messages', {
      method: 'POST', body: JSON.stringify({ clientId: 'archive', body: 'once', ack }),
    });
    const first = await (await send()).json();
    expect(first).toMatchObject({ ok: true, accountId: w.acc.id });
    w.store.ingest(w.acc, { t: 'leave', kind: 'conversation', nativeId: 'dm' });
    expect(w.store.one("SELECT id FROM place_archive WHERE kind = 'conversation' AND id = ?", cid)).toBeTruthy();
    expect(await (await send()).json()).toEqual(first);
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    w.restart();
    expect(await (await send()).json()).toEqual(first);
    expect(await (await send('hub')).json()).toMatchObject({ row: { state: 'sent', conversationId: cid } });
    expect(w.calls).toHaveLength(1);
  });

  test('a cancelled send stays cancelled after pruning for hub and network acknowledgements', async () => {
    const w = fresh();
    const before = w.message('m1', 'other', 'first');
    w.message('m2', 'other', 'later');
    const b = { clientId: 'cancelled', body: 'text', seenUpTo: before };
    expect((await w.send(b)).status).toBe(202);
    expect((await w.act(b.clientId, 'cancel')).ok).toBe(true);
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    w.restart();
    const retry = { clientId: b.clientId, body: 'text' };
    expect((await w.send(retry)).status).toBe(409);
    expect(await (await w.send({ ...retry, ack: 'hub' })).json()).toMatchObject({ row: { state: 'cancelled', body: '' } });
    expect((await w.act(b.clientId, 'send')).ok).toBe(false);
    expect(w.calls).toHaveLength(0);
  });

  test('an old device copy with no surviving record needs a decision, even with no seen marker', async () => {
    const w = fresh();
    const b = { clientId: 'legacy', ack: 'hub', body: 'check first', pressedAt: w.clock.now() - 15 * day };
    expect(await (await w.send(b)).json()).toMatchObject({ row: { state: 'unsure' } });
    w.restart();
    expect((await w.send({ ...b, ack: undefined })).status).toBe(504);
    expect(w.calls).toHaveLength(0);
    expect((await w.act(b.clientId, 'send')).ok).toBe(true);
    expect((await w.hub.queue.settled(b.clientId)).state).toBe('sent');
    expect(w.calls).toHaveLength(1);
  });
});

describe('sender identity', () => {
  function addAccount(w: ReturnType<typeof world>) {
    const other = w.store.createAccount({ network: 'discord', label: 'second', color: '#fff', adapter: 'discord' });
    w.store.ingest(other, { t: 'hello', network: 'discord', version: '1', capabilities: ['send'] });
    w.store.ingest(other, { t: 'status', status: 'online', self: { nativeId: 'other', displayName: 'Other' } });
    w.store.ingest(other, { t: 'conversation', conversation: { nativeId: 'c', shape: 'group', name: 'Chat' } });
    return other.id;
  }

  function switchAccounts(w: ReturnType<typeof world>) {
    const other = addAccount(w);
    w.store.ingest(w.acc, { t: 'leave', kind: 'conversation', nativeId: 'c' });
    return other;
  }

  test('removing a sender cannot turn an uncertain send into a new one on another account', async () => {
    const w = fresh();
    const body = { clientId: 'lost-sender', body: 'did it go?' };
    w.auto = false;
    const pending = w.send(body);
    await w.callCount(1);
    w.calls[0].fail(lost('timeout', 'no answer to send'));
    expect((await pending).status).toBe(504);
    addAccount(w);
    w.store.deleteAccount(w.acc.id);
    w.restart();
    w.auto = true;
    expect((await w.send(body)).status).toBe(504);
    expect(await (await w.send({ ...body, ack: 'hub' })).json()).toMatchObject({ row: { state: 'unsure', accountId: null } });
    expect((await w.act(body.clientId, 'cancel')).ok).toBe(true);
    expect((await w.send(body)).status).toBe(409);
    expect(w.calls).toHaveLength(1);
  });

  test('a pending adapter answer survives account removal without restoring the deleted sender', async () => {
    const w = fresh();
    const body = { clientId: 'in-flight', body: 'only once' };
    w.auto = false;
    expect((await w.send({ ...body, ack: 'hub' })).ok).toBe(true);
    await w.callCount(1);
    addAccount(w);
    w.store.deleteAccount(w.acc.id);
    w.auto = true;
    const replay = await w.send({ ...body, ack: 'hub' });
    expect((await w.act(body.clientId, 'send')).status).toBe(409);
    expect((await w.act(body.clientId, 'cancel')).status).toBe(409);
    w.calls[0].answer('final');
    expect(await replay.json()).toMatchObject({ row: { state: 'sending', accountId: null } });
    expect(await w.hub.queue.settled(body.clientId)).toMatchObject({ state: 'sent', accountId: null });
    w.restart();
    expect(await (await w.send(body)).json()).toMatchObject({ result: { nativeId: 'final' }, accountId: '' });
    expect(w.calls).toHaveLength(1);
  });

  test('an account removed during a timeout cannot be replaced when the device reconnects', async () => {
    const w = fresh();
    const body = { clientId: 'late-timeout', body: 'only once' };
    w.auto = false;
    const pending = w.send(body);
    await w.callCount(1);
    addAccount(w);
    w.store.deleteAccount(w.acc.id);
    w.calls[0].fail(lost('timeout', 'no answer to send'));
    expect((await pending).status).toBe(504);
    w.restart();
    w.auto = true;
    expect((await w.send(body)).status).toBe(504);
    expect(w.row(body.clientId)).toMatchObject({ accountId: null, state: 'unsure' });
    expect(w.calls).toHaveLength(1);
  });

  test('removing a held sender updates devices and unblocks the surviving account immediately', async () => {
    const w = fresh();
    const other = addAccount(w);
    const seenUpTo = w.message('seen', 'peer', 'first');
    w.message('later', 'peer', 'later');
    expect((await w.send({ clientId: 'held', body: 'withdrawn', accountId: w.acc.id, seenUpTo })).status).toBe(202);
    expect((await w.send({ clientId: 'next', body: 'ready', accountId: other })).status).toBe(202);
    expect(w.calls).toHaveLength(0);
    const page = await w.socket();
    const sent = page.frame((rows) => !byId(rows, 'held') && byId(rows, 'next')?.state === 'sent');
    w.store.deleteAccount(w.acc.id);
    w.hub.flush();
    expect(byId(await sent, 'next')?.accountId).toBe(other);
    expect(w.calls.map((c) => c.accountId)).toEqual([other]);
  });

  test('a held row removed with the account stays cancelled on replay', async () => {
    const w = fresh();
    const seenUpTo = w.message('seen', 'peer', 'first');
    w.message('later', 'peer', 'later');
    const body = { clientId: 'removed-held', body: 'only here' };
    expect((await w.send({ ...body, seenUpTo })).status).toBe(202);
    addAccount(w);
    w.store.deleteAccount(w.acc.id);
    expect((await w.send(body)).status).toBe(409);
    expect(w.calls).toHaveLength(0);
  });

  test('account removal clears the sender on an existing receipt', async () => {
    const w = fresh();
    const body = { clientId: 'pruned', body: 'once' };
    expect((await w.send(body)).ok).toBe(true);
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    expect(w.row(body.clientId).accountId).toBe(w.acc.id);
    addAccount(w);
    w.store.deleteAccount(w.acc.id);
    expect(w.row(body.clientId)).toMatchObject({ state: 'sent', accountId: null });
    expect((await w.send(body)).ok).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  test('removing the sending account keeps the receipt only while the conversation exists', async () => {
    const w = fresh();
    addAccount(w);
    const body = { clientId: 'shared', body: 'only once' };
    expect((await w.send({ ...body, accountId: w.acc.id })).ok).toBe(true);
    w.store.deleteAccount(w.acc.id);
    expect(w.row(body.clientId)).toMatchObject({ state: 'sent', accountId: null, body: '' });
    expect((await w.send(body)).ok).toBe(true);
    expect(w.calls).toHaveLength(1);
    w.store.db.query('DELETE FROM conversation WHERE id = ?').run(w.conv);
    expect(w.hub.queue.get(body.clientId)).toBeNull();
  });

  test('a scheduled send can recover from a definite adapter refusal', async () => {
    const w = fresh();
    const later = w.hub.sendExtras.later;
    const { id } = later.create({ conversationId: w.conv, accountId: w.acc.id, body: 'later', dueAt: Date.now() + 600_000 });
    w.auto = false;
    const result = later.sendNow(id);
    await w.callCount(1);
    w.calls[0].fail(new Error('not permitted'));
    expect(await result).toMatchObject({ state: 'failed', note: 'not permitted' });
    w.restart();
    w.auto = true;
    expect(await w.hub.sendExtras.later.sendNow(id)).toMatchObject({ state: 'sent' });
    expect(w.calls).toHaveLength(2);
  });

  test('a chat retry returns its original result after pruning and losing that sender', async () => {
    const w = fresh();
    const route = { conversationId: w.conv, accountId: w.acc.id };
    const send = (conversationId = w.conv) => fetch(w.url + '/api/chats/' + w.conv + '/messages', {
      method: 'POST', body: JSON.stringify({ route: { ...route, conversationId }, clientId: 'chat-retry', body: 'reply' }),
    });
    const result = await (await send()).json();
    expect(result).toMatchObject({ ok: true, accountId: w.acc.id });
    switchAccounts(w);
    expect(await (await send()).json()).toEqual(result);
    expect(w.hub.queue.prune(w.clock.now() + 15 * day)).toBe(1);
    w.restart();
    expect(await (await send()).json()).toEqual(result);
    expect((await send('elsewhere')).status).toBe(409);
    expect(w.calls).toHaveLength(1);
  });

  test('losing the account answer to a scheduled send cannot trigger another dispatch after restart', async () => {
    const w = fresh();
    const { id } = w.hub.sendExtras.later.create({ conversationId: w.conv, accountId: w.acc.id, body: 'later', dueAt: Date.now() + 600_000 });
    w.auto = false;
    const result = w.hub.sendExtras.later.sendNow(id);
    await w.callCount(1);
    w.calls[0].fail(lost('timeout', 'no answer to send'));
    expect(await result).toMatchObject({ state: 'failed', note: expect.stringContaining('may have been sent') });
    w.restart();
    w.auto = true;
    await expect(w.hub.sendExtras.later.sendNow(id)).rejects.toMatchObject({ status: 409 });
    expect(w.calls).toHaveLength(1);
  });

  test('a stale sender is refused while an omitted sender can use the remaining account', async () => {
    const w = fresh();
    const other = switchAccounts(w);
    const body = { clientId: 'new', body: 'hello' };
    expect((await w.send({ ...body, accountId: w.acc.id })).status).toBe(409);
    expect((await w.send({ ...body, accountId: '' })).status).toBe(409);
    expect(w.hub.queue.get(body.clientId)).toBeNull();
    expect(w.calls).toHaveLength(0);
    expect(await (await w.send(body)).json()).toMatchObject({ ok: true, accountId: other });
    expect(w.calls.map((c) => c.accountId)).toEqual([other]);
  });

  test('chat routes respect a supplied sender and reject conflicting or stale choices', async () => {
    const w = fresh();
    const other = addAccount(w);
    const send = (accountId: string, route?: P.ScheduleBody['route']) => fetch(w.url + '/api/chats/' + w.conv + '/messages', {
      method: 'POST', body: JSON.stringify({ accountId, route, body: 'reply' }),
    });
    expect((await send(w.acc.id, { conversationId: w.conv, accountId: other })).status).toBe(409);
    expect((await send(other, { conversationId: w.conv, accountId: '' })).status).toBe(409);
    expect(await (await send(other)).json()).toMatchObject({ ok: true, accountId: other });
    w.store.ingest(w.acc, { t: 'leave', kind: 'conversation', nativeId: 'c' });
    expect((await send(w.acc.id)).status).toBe(409);
    expect((await send(other, { conversationId: w.conv, accountId: w.acc.id })).status).toBe(409);
    const scheduled = await fetch(w.url + '/api/scheduled', { method: 'POST', body: JSON.stringify({
      chatId: w.conv, accountId: w.acc.id, body: 'later', dueAt: Date.now() + 600_000,
    }) });
    expect(scheduled.status).toBe(409);
    expect(w.calls.map((c) => c.accountId)).toEqual([other]);
  });

  for (const explicit of [true, false]) {
    test(`a held ${explicit ? 'explicit' : 'default'} sender stays bound across restart, release and replay`, async () => {
      const w = fresh();
      const seen = w.message('one', 'peer', 'first');
      w.message('two', 'peer', 'next');
      const body = { clientId: 'held', body: 'reply', seenUpTo: seen, ...(explicit ? { accountId: w.acc.id } : {}) };
      expect((await w.send(body)).status).toBe(202);
      expect(w.row('held')).toMatchObject({ state: 'held', accountId: w.acc.id });
      switchAccounts(w);
      w.restart();
      expect((await w.act('held', 'send')).ok).toBe(true);
      expect(await w.hub.queue.settled('held')).toMatchObject({ state: 'failed', accountId: w.acc.id });
      expect((await w.send(body)).status).toBe(409);
      expect(w.calls).toHaveLength(0);
    });
  }

  test('a sender leaving during file preparation is checked again before dispatch', async () => {
    const started = Promise.withResolvers<void>();
    const tools = Promise.withResolvers<null>();
    const w = fresh(() => {
      started.resolve();
      return tools.promise;
    });
    w.store.ingest(w.acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send', 'sendMedia'] });
    const upload = await fetch(w.url + '/api/uploads', { method: 'POST', headers: { 'x-file-name': 'note.txt' }, body: 'text' });
    expect(upload.ok).toBe(true);
    const { id } = await upload.json() as P.UploadView;
    const response = w.send({ body: 'pending', attachments: [id], accountId: w.acc.id });
    await started.promise;
    switchAccounts(w);
    tools.resolve(null);
    expect((await response).status).toBe(409);
    expect(w.calls).toHaveLength(0);
  });

  test('a legacy queue entry without a saved account fails closed on restart', async () => {
    const w = fresh();
    const seen = w.message('one', 'peer', 'first');
    w.message('two', 'peer', 'next');
    expect((await w.send({ clientId: 'old', body: 'reply', seenUpTo: seen })).status).toBe(202);
    w.stop();
    w.store.db.query(`UPDATE send_queue SET account_id = NULL WHERE client_id = 'old'`).run();
    w.start();
    expect((await w.act('old', 'send')).ok).toBe(true);
    expect(await w.hub.queue.settled('old')).toMatchObject({ state: 'failed', accountId: null });
    expect(w.calls).toHaveLength(0);
  });

  test('an automatic schedule keeps the default sender when it comes due', async () => {
    const w = fresh();
    const res = await fetch(w.url + '/api/scheduled', { method: 'POST', body: JSON.stringify({
      conversationId: w.conv, body: 'later', dueAt: Date.now() + 600_000,
    }) });
    const row = await res.json() as P.ScheduledSendView;
    expect(row.accountId).toBe(w.acc.id);
    switchAccounts(w);
    w.store.db.query('UPDATE send_later SET due_at = ? WHERE id = ?').run(Date.now(), row.id);
    await w.hub.sendExtras.later.tick();
    expect(w.hub.sendExtras.later.get(row.id)).toMatchObject({ state: 'failed', accountId: w.acc.id });
    expect(w.calls).toHaveLength(0);
  });

  test('a schedule cannot switch accounts after its sender leaves', async () => {
    const w = fresh();
    const schedule = () => fetch(w.url + '/api/scheduled', { method: 'POST', body: JSON.stringify({
      conversationId: w.conv, accountId: w.acc.id, body: 'later', dueAt: Date.now() + 600_000,
    }) });
    const row = await (await schedule()).json() as P.ScheduledSendView;
    switchAccounts(w);
    expect((await schedule()).status).toBe(409);
    expect(await w.hub.sendExtras.later.sendNow(row.id)).toMatchObject({ state: 'failed', accountId: w.acc.id });
    expect(w.calls).toHaveLength(0);
  });
});

describe('order and keeping', () => {
  test('two sends in a chat go in order: the second waits while the first is slow', async () => {
    const w = fresh();
    w.auto = false;
    const a = (await (await w.send({ body: 'first', clientId: 'a', ack: 'hub' })).json()) as P.SendAccepted;
    expect(a.row.state).toBe('queued');
    const b = (await (await w.send({ body: 'second', clientId: 'b', ack: 'hub' })).json()) as P.SendAccepted;
    expect(b.row.state).toBe('queued');
    await w.callCount(1);
    expect(w.calls.map((c) => c.body)).toEqual(['first']);
    expect(w.row('a').state).toBe('sending');
    expect(w.row('b').state).toBe('queued');
    w.calls[0].answer();
    await w.callCount(2);
    expect(w.calls.map((c) => c.body)).toEqual(['first', 'second']);
    w.calls[1].answer();
    await w.hub.queue.settled('b');
    expect(w.row('a')).toMatchObject({ state: 'sent', messageId: expect.stringMatching(/^msg_/) });
    expect(w.row('b').state).toBe('sent');
  });

  test('a repeat of a send after a restart is the same send: answered, not sent again', async () => {
    const w = fresh();
    const first = await w.send({ body: 'once', clientId: 'r1' });
    expect(first.status).toBe(200);
    const { messageId } = (await first.json()) as P.SendResult;
    w.restart();
    const again = await w.send({ body: 'once', clientId: 'r1' });
    expect(again.status).toBe(200);
    expect(((await again.json()) as P.SendResult).messageId).toBe(messageId!);
    const hubAck = (await (await w.send({ body: 'once', clientId: 'r1', ack: 'hub' })).json()) as P.SendAccepted;
    expect(hubAck.row.state).toBe('sent');
    expect(w.calls.length).toBe(1);
  });

  test('a restart while a send is with the account leaves it in doubt, not sent again', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'cut off', clientId: 'cut', ack: 'hub' });
    await w.callCount(1);
    w.restart();
    expect(w.row('cut')).toMatchObject({ state: 'unsure', error: expect.stringContaining('restarted') });
    const repeat = await w.send({ body: 'cut off', clientId: 'cut' });
    expect(repeat.status).toBe(504);
    expect(w.calls.length).toBe(1);
  });

  test('a page that catches up after the restart gets the send in doubt, though nothing was journaled since', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'cut off', clientId: 'cut', ack: 'hub' });
    await w.callCount(1);
    const from = w.store.journal.position();
    w.restart();
    const r = await w.sync(from);
    if (r.full) throw new Error(`a full bootstrap: ${r.reason}`);
    const sends = r.events.find((e): e is Extract<P.ClientEvent, { t: 'sends' }> => e.t === 'sends');
    expect(byId(sends!.rows, 'cut')?.state).toBe('unsure');
  });

  test('an answer that comes while the hub stops is kept: the send is sent, not in doubt', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'late answer', clientId: 'late', ack: 'hub' });
    await w.callCount(1);
    const before = w.hub.queue;
    w.stop();
    w.calls[0].answer();
    await before.settled('late');
    w.start();
    expect(w.row('late').state).toBe('sent');
  });

  test('queued sends go after a restart', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'head', clientId: 'h', ack: 'hub' });
    await w.callCount(1);
    await w.send({ body: 'behind', clientId: 'q', ack: 'hub' });
    w.restart();
    // The head is in doubt now and holds up the one behind it, until you say.
    expect(w.row('h').state).toBe('unsure');
    expect(w.row('q').state).toBe('queued');
    expect(w.hub.queue.blockedBy(w.conv, w.row('q').seq)?.clientId).toBe('h');
    w.auto = true;
    await w.act('h', 'cancel');
    await w.hub.queue.settled('q');
    expect(w.row('q').state).toBe('sent');
    expect(w.calls.map((c) => c.body)).toEqual(['head', 'behind']);
  });

  test('a head in doubt blocks the sends behind it; Send again sends it, then them', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'doubt', clientId: 'd', ack: 'hub' });
    await w.callCount(1);
    w.calls[0].fail(lost('timeout', 'the manager did not answer'));
    await w.hub.queue.settled('d');
    expect(w.row('d').state).toBe('unsure');
    // An older caller behind it is told the hub has it (202), not left waiting.
    const behind = await w.send({ body: 'behind' });
    expect(behind.status).toBe(202);
    const row = ((await behind.json()) as P.SendAccepted).row;
    expect(row.state).toBe('queued');
    expect(w.calls.length).toBe(1);
    w.auto = true;
    expect((await w.act('d', 'send')).status).toBe(200);
    await w.hub.queue.settled(row.clientId);
    expect(w.calls.map((c) => c.body)).toEqual(['doubt', 'doubt', 'behind']);
  });

  test('a refused head does not block: nothing went out, so the next goes', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'no', clientId: 'no', ack: 'hub' });
    await w.send({ body: 'yes', clientId: 'yes', ack: 'hub' });
    await w.callCount(1);
    w.calls[0].fail(lost('offline', 'the account is not connected'));
    await w.callCount(2);
    w.calls[1].answer();
    await w.hub.queue.settled('yes');
    expect(w.row('no')).toMatchObject({ state: 'failed', error: 'the account is not connected' });
    expect(w.row('yes').state).toBe('sent');
  });

  test('a repeat of a refused send is answered with the refusal, not sent again; Try again sends it', async () => {
    const w = fresh();
    w.auto = false;
    await w.send({ body: 'refused', clientId: 'f', ack: 'hub' });
    await w.callCount(1);
    // An error the hub cannot read: it may hide one that went out, so only you send it again.
    w.calls[0].fail(new Error('socket hang up'));
    await w.hub.queue.settled('f');
    expect(w.row('f').state).toBe('failed');
    const repeat = (await (await w.send({ body: 'refused', clientId: 'f', ack: 'hub' })).json()) as P.SendAccepted;
    expect(repeat.row.state).toBe('failed');
    expect(w.calls.length).toBe(1);
    w.auto = true;
    await w.act('f', 'send');
    await w.hub.queue.settled('f');
    expect(w.row('f').state).toBe('sent');
    expect(w.calls.length).toBe(2);
  });
});

describe('held when the chat moved on', () => {
  for (const [label, delta, live, held] of [
    ['same time', 0, true, true],
    ['clock behind', -100, true, true],
    ['newer history', 100, false, false],
  ] as const) {
    test(`send holds follow live arrivals: ${label}`, async () => {
      const w = fresh();
      const seenUpTo = w.message('seen', 'peer', 'seen');
      w.store.ingest(w.acc, { t: 'message', live, message: { nativeId: 'another', conversation: 'c', author: 'peer', ts: seenUpTo.ts + delta, body: 'next' } });
      const res = await w.send({ clientId: 'answer', body: 'ok', seenUpTo });
      expect(res.status).toBe(held ? 202 : 200);
      expect(w.row('answer').state).toBe(held ? 'held' : 'sent');
      expect(w.calls).toHaveLength(held ? 0 : 1);
    });
  }

  test('a history anchor remembers prior live arrivals, while replays, edits, moves and deletions do not count', async () => {
    const w = fresh();
    const earlier = w.message('first', 'peer', 'hi');
    const fact = { nativeId: 'backfill', conversation: 'c', author: 'peer', ts: earlier.ts - 500, body: 'earlier' };
    w.store.ingest(w.acc, { t: 'message', live: false, message: fact });
    const history = w.store.messages(w.conv, null, 10).messages;
    expect(history.map((m) => m.liveSeq)).toEqual([undefined, 1]);
    w.store.ingest(w.acc, { t: 'message', live: true, message: fact });
    w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, nativeId: 'edit', editedTs: earlier.ts } });
    w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, nativeId: 'move', moved: true } });
    w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, nativeId: 'first', editedTs: earlier.ts, body: 'edited' } });
    expect(w.store.messageView(earlier.id)?.liveSeq).toBe(1);
    w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, nativeId: 'moved-in', conversation: 'other' } });
    w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, nativeId: 'moved-in', moved: true } });
    expect(w.store.messages(w.conv, null, 10).messages.find((m) => m.nativeId === 'moved-in')).toMatchObject({ conversationId: w.conv });
    expect(w.store.one("SELECT arrival_seq, arrived_live FROM message WHERE native_id = 'moved-in'")).toEqual({ arrival_seq: 1, arrived_live: 0 });
    w.message('removed', 'peer', 'gone');
    w.store.ingest(w.acc, { t: 'delete', nativeId: 'removed', conversation: 'c' });
    expect((await w.send({ body: 'answer', seenUpTo: { id: history[0]!.id } })).status).toBe(200);
    expect(w.calls).toHaveLength(1);
  });

  for (const anchor of ['time', 'foreign route', 'moved', 'removed'] as const) {
    test(`legacy time boundary for ${anchor} ignores prior arrivals and later backfill, but counts new live and old-format messages`, async () => {
      const w = fresh();
      w.message('prior', 'peer', 'before');
      const seen = w.message('anchor', 'peer', 'seen');
      const fact = { nativeId: 'anchor', conversation: 'other', author: 'peer', ts: seen.ts, body: 'seen' };
      if (anchor === 'moved' || anchor === 'foreign route') w.store.ingest(w.acc, { t: 'message', live: true, message: { ...fact, moved: true } });
      if (anchor === 'removed') w.store.db.query('DELETE FROM message WHERE id = ?').run(seen.id);
      const seenUpTo = anchor === 'time' ? { ts: seen.ts } : anchor === 'moved' ? { id: seen.id } : seen;
      w.store.ingest(w.acc, { t: 'message', live: false, message: { ...fact, conversation: 'c', nativeId: 'history', ts: seen.ts + 1 } });
      const old = w.message('old-format', 'peer', 'from an older hub');
      w.store.db.query('UPDATE message SET arrival_seq = NULL, arrived_live = 0 WHERE id = ?').run(old.id);
      const next = w.message('next', 'peer', 'new');
      expect((await w.send({ body: 'answer', clientId: 'test', seenUpTo })).status).toBe(202);
      expect(w.row('test').hold).toEqual({ count: 2, ids: [old.id, next.id] });
      expect(w.calls).toHaveLength(0);
    });
  }

  test('an old merged-chat client can send to a quiet route, even when the notification anchor is gone', async () => {
    const w = fresh();
    w.message('prior', 'peer', 'before');
    const seen = w.message('seen', 'peer', 'later');
    w.store.ingest(w.acc, { t: 'message', live: true, message: { nativeId: 'seen', conversation: 'other', author: 'peer', ts: seen.ts, body: 'later', moved: true } });
    expect((await w.send({ body: 'answer', seenUpTo: seen })).status).toBe(200);
    w.store.db.query('DELETE FROM message WHERE id = ?').run(seen.id);
    expect((await w.send({ body: 'also', seenUpTo: { id: seen.id } })).status).toBe(200);
    expect(w.calls).toHaveLength(2);
  });

  test('pre-upgrade anchors count new live arrivals even if their timestamps tie', async () => {
    const w = fresh();
    const seen = w.message('old', 'peer', 'before upgrade');
    w.store.db.exec('UPDATE message SET arrival_seq = NULL, arrived_live = 0; UPDATE conversation SET live_seq = 0');
    w.store.ingest(w.acc, { t: 'message', live: true, message: { nativeId: 'later', conversation: 'c', author: 'peer', ts: seen.ts, body: 'after upgrade' } });
    expect((await w.send({ body: 'response', seenUpTo: seen })).status).toBe(202);
    expect(w.calls).toHaveLength(0);
  });

  for (const mode of ['live', 'time only', 'rollback'] as const) {
    test(`capping a hold at 200 leaves the next chat's send usable (${mode})`, async () => {
      const w = fresh();
      const seen = w.message('seen', 'peer', 'before');
      for (let i = 0; i < 201; i++) w.message('peer-' + i, 'peer', 'next');
      if (mode === 'rollback') w.store.db.query('UPDATE message SET arrival_seq = NULL, arrived_live = 0 WHERE id != ?').run(seen.id);
      w.store.ingest(w.acc, { t: 'message', live: true, message: { nativeId: 'quiet', conversation: 'other', author: 'peer', ts: seen.ts, body: 'last' } });
      const other = w.store.one<{ id: string; conversation_id: string }>("SELECT id, conversation_id FROM message WHERE native_id = 'quiet'")!;
      const answer = (id: string, body: string) => ({ body, accountId: w.acc.id, seenUpTo: { ts: seen.ts, id: mode === 'time only' ? undefined : id } });
      // Exercise reuse both behind another hold and in an unrelated conversation.
      for (const body of ['first', 'second']) expect(w.hub.queue.accept(w.conv, answer(seen.id, body)).hold?.count).toBe(200);
      const next = w.hub.queue.accept(other.conversation_id, answer(other.id, 'unrelated'));
      expect((await w.hub.queue.settled(next.clientId)).state).toBe('sent');
      expect(w.calls.map((c) => c.body)).toEqual(['unrelated']);
    });
  }

  test("a run of this device's echoes cannot hide the next peer message", async () => {
    const w = fresh();
    const seen = w.message('first', 'peer', 'before');
    const insert = w.store.db.query(`INSERT INTO send_queue (client_id, seq, conversation_id, device, body, pressed_at, updated_at, state, message_id)
      VALUES (?, ?, ?, 'dev', 'mine', 0, 0, 'sent', ?)`);
    for (let i = 1; i <= 200; i++) {
      const m = w.message('echo-' + i, 'me', 'mine');
      insert.run('local-' + i, i, w.conv, m.id);
    }
    const next = w.message('peer', 'peer', 'new');
    const res = await w.send({ clientId: 'answer', device: 'dev', body: 'reply', seenUpTo: seen });
    expect(res.status).toBe(202);
    expect(w.row('answer').hold).toEqual({ count: 1, ids: [next.id] });
    expect(w.calls).toHaveLength(0);
  });

  test('a message written by a rolled-back hub still counts against an earlier tracked anchor', async () => {
    const w = fresh();
    const seen = w.message('seen', 'peer', 'before rollback');
    const during = w.message('during', 'peer', 'during rollback');
    w.store.db.query('UPDATE message SET arrival_seq = NULL, arrived_live = 0 WHERE id = ?').run(during.id);
    expect((await w.send({ clientId: 'old', body: 'answer', seenUpTo: seen })).status).toBe(202);
    expect(w.row('old').hold?.ids).toEqual([during.id]);
    await w.act('old', 'cancel');
    expect((await w.send({ body: 'later', seenUpTo: during })).status).toBe(200);
    expect(w.calls).toHaveLength(1);
  });

  test('an offline queued send remembers its position after the anchor is removed and the hub restarts', async () => {
    const w = fresh();
    const prior = w.message('prior', 'peer', 'before');
    // The old row has a later network time but was stored before the removed anchor.
    w.store.db.query('UPDATE message SET arrival_seq = NULL, arrived_live = 0, ts = ts + 2000 WHERE id = ?').run(prior.id);
    const seen = w.message('seen', 'peer', 'anchor');
    w.stop();
    w.hub.queue.accept(w.conv, { body: 'answer', clientId: 'paused', accountId: w.acc.id, seenUpTo: seen });
    w.store.db.query('DELETE FROM message WHERE id = ?').run(seen.id);
    w.store.ingest(w.acc, { t: 'message', live: true, message: { nativeId: 'next', conversation: 'c', author: 'peer', ts: seen.ts, body: 'new' } });
    const next = w.store.one<{ id: string }>("SELECT id FROM message WHERE native_id = 'next'")!;
    w.start();
    expect(await w.hub.queue.settled('paused')).toMatchObject({ state: 'held', hold: { count: 1, ids: [next.id] } });
    expect(w.calls).toHaveLength(0);
  });

  for (const stop of [false, true]) {
    test(`a tied arrival during file preparation holds the send ${stop ? 'quietly on shutdown' : 'with files available for confirmation'}`, async () => {
      const started = Promise.withResolvers<void>();
      const tools = Promise.withResolvers<null>();
      const w = fresh(() => {
        started.resolve();
        return tools.promise;
      });
      w.store.ingest(w.acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send', 'sendMedia'] });
      const seen = w.message('seen', 'peer', 'first');
      const upload = await fetch(w.url + '/api/uploads', { method: 'POST', headers: { 'x-file-name': 'note.txt' }, body: 'text' });
      const { id } = await upload.json() as P.UploadView;
      const accepted = await w.send({ body: 'pending', clientId: 'prep', ack: 'hub', attachments: [id], seenUpTo: { id: seen.id } });
      expect(accepted.ok).toBe(true);
      await started.promise;
      w.store.ingest(w.acc, { t: 'message', live: true, message: { nativeId: 'another', conversation: 'c', author: 'peer', ts: seen.ts, body: 'new' } });
      const settled = w.hub.queue.settled('prep');
      if (stop) w.hub.queue.stop();
      tools.resolve(null);
      expect((await settled).state).toBe('held');
      expect(w.told).toHaveLength(stop ? 0 : 1);
      expect(w.row('prep')).toMatchObject({ state: 'held', hold: { count: 1 }, files: ['note.txt'] });
      expect(w.calls).toHaveLength(0);
      if (stop) return;
      await w.act('prep', 'send');
      expect((await w.hub.queue.settled('prep')).state).toBe('sent');
      expect(w.calls).toHaveLength(1);
    });
  }

  test('a message after what you saw holds it at once; the sends behind it wait with it', async () => {
    const w = fresh();
    const seen = w.message('m1', 'bob', 'hi');
    w.message('m2', 'bob', 'actually, wait');
    const a = (await (await w.send({ body: 'sure', clientId: 'a', ack: 'hub', seenUpTo: seen, device: 'dev1' })).json()) as P.SendAccepted;
    expect(a.row).toMatchObject({ state: 'held', hold: { count: 1 }, holdUntil: null });
    // Without seenUpTo it is never held, but it waits behind the held one.
    const b = await w.send({ body: 'and this', clientId: 'b' });
    expect(b.status).toBe(202);
    expect(w.row('b').state).toBe('queued');
    expect(w.calls.length).toBe(0);
    // Nobody watches the chat: you are told it waits.
    expect(w.told).toEqual([expect.objectContaining({ conversationId: w.conv, title: expect.stringContaining('waiting') })]);
    await w.act('a', 'cancel');
    await w.hub.queue.settled('b');
    expect(w.row('a').state).toBe('cancelled');
    expect(w.calls.map((c) => c.body)).toEqual(['and this']);
  });

  test("held right before it goes when someone wrote while it waited; this device's own earlier send is not news", async () => {
    const w = fresh();
    w.auto = false;
    const seen = w.message('m1', 'bob', 'hi');
    await w.send({ body: 'one', clientId: 'x', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.send({ body: 'two', clientId: 'a', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.callCount(1);
    w.message('m2', 'bob', 'new thought');
    w.calls[0].answer();
    await w.hub.queue.settled('a');
    // Its echo came too, and is this queue's own: only bob's counts.
    expect(w.row('a')).toMatchObject({ state: 'held', hold: { count: 1, ids: [w.store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm2'`)!.id] } });
    expect(w.calls.length).toBe(1);
  });

  test('no hold when only its own earlier sends came in', async () => {
    const w = fresh();
    w.auto = false;
    const seen = w.message('m1', 'bob', 'hi');
    await w.send({ body: 'one', clientId: 'x', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.send({ body: 'two', clientId: 'a', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.callCount(1);
    w.calls[0].answer();
    await w.callCount(2);
    w.calls[1].answer();
    await w.hub.queue.settled('a');
    expect(w.row('a').state).toBe('sent');
  });

  test('your own message from another device (or another app) counts', async () => {
    const w = fresh();
    w.auto = false;
    const seen = w.message('m1', 'bob', 'hi');
    await w.send({ body: 'one', clientId: 'x', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.send({ body: 'two', clientId: 'a', ack: 'hub', seenUpTo: seen, device: 'dev1' });
    await w.callCount(1);
    // Written on the phone's own Discord app meanwhile.
    w.message('m-phone', 'me', 'said it there already');
    w.calls[0].answer();
    await w.hub.queue.settled('a');
    expect(w.row('a')).toMatchObject({ state: 'held', hold: { count: 1 } });
  });

  test("another device's send through the hub counts too", async () => {
    const w = fresh();
    w.auto = false;
    const seen = w.message('m1', 'bob', 'hi');
    await w.send({ body: 'from the phone', clientId: 'p', ack: 'hub', seenUpTo: seen, device: 'phone' });
    await w.send({ body: 'from the laptop', clientId: 'l', ack: 'hub', seenUpTo: seen, device: 'laptop' });
    await w.callCount(1);
    w.calls[0].answer();
    await w.hub.queue.settled('l');
    expect(w.row('l')).toMatchObject({ state: 'held', hold: { count: 1 } });
  });

  test('a message the hub already had that only got a later time is not news', async () => {
    const w = fresh();
    w.message('old', 'bob', 'from before');
    const seen = w.message('m1', 'bob', 'hi');
    // The same message again, dated later (a demo world dated again at its start).
    w.message('old', 'bob', 'from before');
    const a = (await (await w.send({ body: 'fine', clientId: 'a', ack: 'hub', seenUpTo: seen })).json()) as P.SendAccepted;
    expect(a.row.state).not.toBe('held');
    await w.hub.queue.settled('a');
    expect(w.row('a').state).toBe('sent');
  });

  test('Edit cancels it and gives its text back; Send sends it as it is', async () => {
    const w = fresh();
    const seen = w.message('m1', 'bob', 'hi');
    w.message('m2', 'bob', 'more');
    await w.send({ body: 'to change', clientId: 'e', ack: 'hub', seenUpTo: seen });
    await w.send({ body: 'as it is', clientId: 's', ack: 'hub', seenUpTo: seen });
    const edited = (await (await w.act('e', 'edit')).json()) as P.SendRow;
    expect(edited).toMatchObject({ state: 'cancelled', body: 'to change' });
    // The one behind was held on its own account too: Send sends it, unchecked.
    expect(w.row('s').state).toBe('held');
    expect((await w.act('s', 'send')).status).toBe(200);
    await w.hub.queue.settled('s');
    expect(w.row('s').state).toBe('sent');
    expect(w.calls.map((c) => c.body)).toEqual(['as it is']);
    expect((await w.act('s', 'cancel')).status).toBe(409);
  });
});

describe('the countdown', () => {
  /** A chat where a send is held at once. */
  async function held(w: ReturnType<typeof world>, clientId: string) {
    const seen = w.message(`seen-${clientId}`, 'bob', 'hi');
    w.message(`new-${clientId}`, 'bob', 'more');
    await w.send({ body: `held ${clientId}`, clientId, ack: 'hub', seenUpTo: seen });
  }

  test('only while a device shows the chat; it goes at the end, by the hub clock', async () => {
    const w = fresh();
    await held(w, 'h');
    expect(w.row('h').holdUntil).toBeNull();
    const page = await w.socket();
    const started = page.frame((rows) => byId(rows, 'h')?.holdUntil != null);
    await page.watch([w.conv]);
    expect(byId(await started, 'h')!.holdUntil).toBe(w.clock.now() + 10_000);
    await w.clock.advance(9_999);
    expect(w.row('h').state).toBe('held');
    expect(w.calls.length).toBe(0);
    await w.clock.advance(1);
    await w.hub.queue.settled('h');
    expect(w.row('h').state).toBe('sent');
    expect(w.calls.length).toBe(1);
  });

  test('stops when no device shows the chat any more: nothing goes, and you are told', async () => {
    const w = fresh();
    const page = await w.socket();
    await page.watch([w.conv]);
    const started = page.frame((rows) => byId(rows, 'h')?.holdUntil != null);
    await held(w, 'h');
    await started;
    expect(w.told).toEqual([]);
    const stopped = page.frame((rows) => byId(rows, 'h')?.holdUntil === null);
    await page.watch([]);
    await stopped;
    await w.clock.advance(60_000);
    expect(w.row('h').state).toBe('held');
    expect(w.calls.length).toBe(0);
    expect(w.told.length).toBe(1);
  });

  test('survives a restart, starting again from the start; a device back in time sees it go', async () => {
    const w = fresh();
    const page = await w.socket();
    await page.watch([w.conv]);
    const started = page.frame((rows) => byId(rows, 'h')?.holdUntil != null);
    await held(w, 'h');
    await started;
    await w.clock.advance(9_000);
    w.restart();
    const until = w.clock.now() + 10_000;
    expect(w.row('h')).toMatchObject({ state: 'held', holdUntil: until });
    const again = await w.socket();
    // The page says again what it shows; the countdown is the one the restart started, not another.
    await again.watch([w.conv]);
    expect(w.row('h').holdUntil).toBe(until);
    expect(w.told).toEqual([]);
    await w.clock.advance(until - w.clock.now() - 1);
    expect(w.row('h').state).toBe('held');
    await w.clock.advance(1);
    await w.hub.queue.settled('h');
    expect(w.row('h').state).toBe('sent');
  });

  test('one that ran out while the hub was down counts down again from the start, and nobody is told meanwhile', async () => {
    const w = fresh();
    const page = await w.socket();
    await page.watch([w.conv]);
    const started = page.frame((rows) => byId(rows, 'h')?.holdUntil != null);
    await held(w, 'h');
    await started;
    w.stop();
    await w.clock.advance(60_000);
    w.start();
    expect(w.row('h')).toMatchObject({ state: 'held', holdUntil: w.clock.now() + 10_000 });
    expect(w.told).toEqual([]);
    const again = await w.socket();
    await again.watch([w.conv]);
    await w.clock.advance(10_000);
    await w.hub.queue.settled('h');
    expect(w.row('h').state).toBe('sent');
    expect(w.told).toEqual([]);
  });

  test('Cancel and Send now stop it', async () => {
    const w = fresh();
    const page = await w.socket();
    await page.watch([w.conv]);
    const both = page.frame((rows) => byId(rows, 'c')?.holdUntil != null && byId(rows, 'n')?.holdUntil != null);
    await held(w, 'c');
    await held(w, 'n');
    await both;
    await w.act('c', 'cancel');
    expect(w.row('c')).toMatchObject({ state: 'cancelled', holdUntil: null });
    await w.act('n', 'send');
    await w.hub.queue.settled('n');
    expect(w.row('n').state).toBe('sent');
    await w.clock.advance(20_000);
    expect(w.calls.map((c) => c.body)).toEqual(['held n']);
  });

  test('0 seconds: no countdown, it waits for you even while watched', async () => {
    const w = fresh();
    const set = await fetch(`${w.url}/api/send-settings`, { method: 'PUT', body: JSON.stringify({ holdSeconds: 0 }) });
    expect(await set.json()).toEqual({ holdSeconds: 0 });
    const page = await w.socket();
    await page.watch([w.conv]);
    const shown = page.frame((rows) => byId(rows, 'z')?.state === 'held');
    await held(w, 'z');
    expect(byId(await shown, 'z')!.holdUntil).toBeNull();
    await w.clock.advance(60_000);
    expect(w.row('z').state).toBe('held');
    const bad = await fetch(`${w.url}/api/send-settings`, { method: 'PUT', body: JSON.stringify({ holdSeconds: 121 }) });
    expect(bad.status).toBe(400);
  });
});

describe('callers from before the queue', () => {
  test('no ack and no clientId: answered after the network, as before, with the message id', async () => {
    const w = fresh();
    const res = await w.send({ body: 'from a notification' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, messageId: expect.stringMatching(/^msg_/) });
  });

  test('a notification reply that names the message it answers is held when more came after it', async () => {
    const w = fresh();
    const notified = w.message('m1', 'bob', 'dinner?');
    w.message('m2', 'bob', 'never mind');
    // As sw.js sends it: no clientId, no time, only the notified message's id.
    const res = await w.send({ body: 'yes!', seenUpTo: { id: notified.id } });
    expect(res.status).toBe(202);
    expect(((await res.json()) as P.SendAccepted).row).toMatchObject({ state: 'held', hold: { count: 1 } });
    expect(w.calls.length).toBe(0);
    // The notification says so itself: the hub sends none of its own.
    expect(w.told).toEqual([]);
  });

  test('a notification reply to the newest message goes as before', async () => {
    const w = fresh();
    const notified = w.message('m1', 'bob', 'dinner?');
    const res = await w.send({ body: 'yes!', seenUpTo: { id: notified.id } });
    expect(res.status).toBe(200);
    expect(w.calls.map((c) => c.body)).toEqual(['yes!']);
  });

  test('a send with nothing in it, or files the hub no longer has, makes no row', async () => {
    const w = fresh();
    expect((await w.send({ body: '  ', clientId: 'empty', ack: 'hub' })).status).toBe(400);
    expect((await w.send({ body: 'x', attachments: ['gone'], clientId: 'files', ack: 'hub' })).status).toBe(410);
    expect(w.hub.queue.get('empty')).toBeNull();
    expect(w.hub.queue.get('files')).toBeNull();
  });

  test('every device gets the rows: in the bootstrap and on the socket', async () => {
    const w = fresh();
    w.auto = false;
    const page = await w.socket();
    const queued = page.frame((rows) => byId(rows, 'k')?.state === 'queued');
    await w.send({ body: 'shared', clientId: 'k', ack: 'hub' });
    await queued;
    const boot = (await (await fetch(`${w.url}/api/bootstrap`)).json()) as P.Bootstrap;
    expect(byId(boot.sends!.rows, 'k')).toMatchObject({ body: 'shared', conversationId: w.conv });
    await w.callCount(1);
    const sent = page.frame((rows) => byId(rows, 'k')?.state === 'sent');
    w.calls[0].answer();
    expect(byId(await sent, 'k')!.messageId).toMatch(/^msg_/);
  });
});
