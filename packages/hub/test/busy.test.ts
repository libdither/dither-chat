/**
 * Another process with the hub's database open (a backup's VACUUM INTO, the sqlite3 shell) can hold a lock for a moment.
 * The hub's writes wait for it (busy_timeout, store.ts) instead of failing; an adapter event the database stayed locked
 * for waits with everything after it and is applied again, in order; one that fails for another reason is skipped and
 * the rest of its batch goes on (supervisor.ts); and a flush whose attention part fails still sends what the store
 * gave up (server.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Attention } from '../src/attention.ts';
import { MailHub } from '../src/mail/index.ts';
import { HubServer } from '../src/server.ts';
import { BUSY_MS, Store, type AccountRow } from '../src/store.ts';
import { Supervisor } from '../src/supervisor.ts';
import { Triage } from '../src/triage.ts';

let dir: string;
let store: Store;
let acc: AccountRow;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dither-busy-'));
  store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  acc = store.createAccount({ network: 'matrix', label: 'm', color: '#000', adapter: 'matrix' });
  store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const msg = (n: string): P.AdapterEvent => ({ t: 'message', message: { nativeId: n, conversation: 'room', author: 'ann', ts: 1_700_000_000_000 + n.length, body: n } });
const have = (n: string) => !!store.one('SELECT 1 AS x FROM message WHERE native_id = ?', n);

/** Another process takes the write lock, says so, and releases on a timer or when the parent closes stdin. */
async function lockFromAnotherProcess(file: string, holdMs: number | 'until-release') {
  const script = `import { Database } from 'bun:sqlite';
    const db = new Database(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    console.log('locked');
    const release = () => { db.exec('COMMIT'); db.close(); console.log('released'); };
    if (process.argv[2] === 'until-release') await Bun.stdin.text().then(release);
    else setTimeout(release, Number(process.argv[2]));`;
  const proc = Bun.spawn(['bun', '-e', script, file, String(holdMs)], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  const reader = proc.stdout.getReader();
  let out = '';
  while (!out.includes('locked')) {
    const { value, done } = await reader.read();
    if (done) throw new Error('the locking process ended first');
    out += new TextDecoder().decode(value);
  }
  return { proc, done: proc.exited };
}

describe('a lock held by another process', () => {
  test("the hub's writes wait for it and go in, instead of failing", async () => {
    expect(BUSY_MS).toBeGreaterThanOrEqual(1000);
    const lock = await lockFromAnotherProcess(join(dir, 'hub.sqlite'), 300);
    // The lock is held now: this write waits for it.
    store.ingest(acc, msg('while-locked'));
    expect(have('while-locked')).toBe(true);
    await lock.done;
  });

  test('without the wait the same lock fails a write: what the live hub saw during a backup', async () => {
    store.db.exec('PRAGMA busy_timeout = 0');
    try {
      // Even a descheduled test must still own the lock when the write is attempted.
      const lock = await lockFromAnotherProcess(join(dir, 'hub.sqlite'), 'until-release');
      let code: string | undefined;
      try {
        store.ingest(acc, msg('no-wait'));
      } catch (e) {
        code = (e as { code?: string }).code;
      } finally {
        lock.proc.stdin.end();
        await lock.done;
      }
      expect(code).toBe('SQLITE_BUSY');
      expect(have('no-wait')).toBe(false);
    } finally {
      store.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    }
  });
});

describe("an adapter's events", () => {
  const sup = () => new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });

  test('one that fails is skipped, and the events after it in the batch still go in', () => {
    const s = sup();
    const ingest = store.ingest.bind(store);
    store.ingest = (a, ev) => {
      if (ev.t === 'message' && ev.message.nativeId === 'bad') throw new Error('something else went wrong');
      return ingest(a, ev);
    };
    try {
      s.apply(acc.id, [msg('a1'), msg('bad'), msg('a3')]);
    } finally {
      store.ingest = ingest;
    }
    expect([have('a1'), have('bad'), have('a3')]).toEqual([true, false, true]);
    expect(s.heldEvents).toBe(0);
  });

  test('one the database stayed locked for waits, with all that came after it, and goes in again in order', () => {
    const s = sup();
    const ingest = store.ingest.bind(store);
    const order: string[] = [];
    let locked = true;
    store.ingest = (a, ev) => {
      if (ev.t === 'message' && ev.message.nativeId === 'b2' && locked) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      if (ev.t === 'message') order.push(ev.message.nativeId);
      return ingest(a, ev);
    };
    try {
      s.apply(acc.id, [msg('b1'), msg('b2'), msg('b3')]);
      expect([have('b1'), have('b2'), have('b3')]).toEqual([true, false, false]);
      expect(s.heldEvents).toBe(2);
      // A later batch waits behind them.
      s.apply(acc.id, [msg('b4')]);
      expect(s.heldEvents).toBe(3);
      expect(have('b4')).toBe(false);
      locked = false;
      s.retryHeld();
      expect(s.heldEvents).toBe(0);
      expect(order).toEqual(['b1', 'b2', 'b3', 'b4']);
    } finally {
      store.ingest = ingest;
    }
  });

  test('SQLITE_BUSY_SNAPSHOT (and other SQLITE_BUSY_* subtypes) is held and retried instead of dropped', () => {
    const s = sup();
    const ingest = store.ingest.bind(store);
    const order: string[] = [];
    let locked = true;
    store.ingest = (a, ev) => {
      if (ev.t === 'message' && ev.message.nativeId === 'snap2' && locked) {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY_SNAPSHOT' });
      }
      if (ev.t === 'message') order.push(ev.message.nativeId);
      return ingest(a, ev);
    };
    try {
      s.apply(acc.id, [msg('snap1'), msg('snap2'), msg('snap3')]);
      expect([have('snap1'), have('snap2'), have('snap3')]).toEqual([true, false, false]);
      expect(s.heldEvents).toBe(2);
      locked = false;
      s.retryHeld();
      expect(s.heldEvents).toBe(0);
      expect([have('snap1'), have('snap2'), have('snap3')]).toEqual([true, true, true]);
      expect(order).toEqual(['snap1', 'snap2', 'snap3']);
    } finally {
      store.ingest = ingest;
    }
  });

  test('applyNow holds BEGIN IMMEDIATE from the start so another process cannot commit mid-batch', () => {
    const s = sup();
    const ingest = store.ingest.bind(store);
    let other = '';
    store.ingest = (a, ev) => {
      if (ev.t === 'message' && ev.message.nativeId === 'imm1') {
        store.db.query('SELECT count(*) FROM message').get();
        other = writeFromAnotherProcess(join(dir, 'hub.sqlite'));
      }
      return ingest(a, ev);
    };
    try {
      s.apply(acc.id, [msg('imm1')]);
    } finally {
      store.ingest = ingest;
    }
    expect(other).toBe('SQLITE_BUSY');
    expect(have('imm1')).toBe(true);
    expect(s.heldEvents).toBe(0);
  });

  test('onFresh is deferred until commit and never called when the transaction rolls back', () => {
    const freshCalls: { ids: string[]; inTx: boolean }[] = [];
    const s = new Supervisor(store, {
      hubAdapterUrl: '',
      dataDir: dir,
      repoRoot: dir,
      inproc: () => null,
      onFresh: (ids) => void freshCalls.push({ ids: [...ids], inTx: store.db.inTransaction }),
    });
    const liveMsg = (n: string): P.AdapterEvent => ({
      t: 'message',
      live: true,
      message: { nativeId: n, conversation: 'room', author: 'ann', ts: 1_700_000_000_000 + n.length, body: n },
    });
    const tx = store.db.transaction.bind(store.db);
    let rollbackCommit = true;
    store.db.transaction = ((fn: () => void) =>
      tx(() => {
        fn();
        if (rollbackCommit) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY_SNAPSHOT' });
      })) as typeof store.db.transaction;
    try {
      s.apply(acc.id, [liveMsg('rb1'), liveMsg('rb2')]);
      expect([have('rb1'), have('rb2')]).toEqual([false, false]);
      expect(freshCalls).toEqual([]);
      expect(s.heldEvents).toBe(2);

      rollbackCommit = false;
      s.retryHeld();
      expect(s.heldEvents).toBe(0);
      expect([have('rb1'), have('rb2')]).toEqual([true, true]);
      expect(freshCalls).toEqual([
        { ids: [hubId('msg', 'matrix', 'rb1'), hubId('msg', 'matrix', 'rb2')], inTx: false },
      ]);
    } finally {
      store.db.transaction = tx;
    }
  });
});

test("a flush whose attention part fails still sends what the store gave up", () => {
  const sent: P.ClientEvent[][] = [];
  const attention = {
    sync: () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    },
  };
  const hub = new HubServer(store, { authorize: () => null, online: () => false } as any, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's', attention: attention as any });
  // A device on the live socket: what it is sent.
  (hub as unknown as { clients: Set<{ send(f: string): void }> }).clients.add({ send: (f) => void sent.push(JSON.parse(f)) });
  store.flush();
  store.ingest(acc, msg('flushed'));
  hub.flush();
  // The conversation's new last message: what attention would have scored, sent though attention failed.
  const room = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'room'`)!.id;
  expect(sent.flat().some((e) => e.t === 'conversation' && e.conversation.id === room)).toBe(true);
});

/** Another process writes to the database now and says how it went: 'wrote', or the error's code. */
function writeFromAnotherProcess(file: string): string {
  const script = `import { Database } from 'bun:sqlite';
    const db = new Database(process.argv[1]);
    db.exec('PRAGMA busy_timeout = 0');
    try { db.exec("INSERT INTO meta (key, value) VALUES ('other', '1') ON CONFLICT (key) DO UPDATE SET value = value + 1"); console.log('wrote'); }
    catch (e) { console.log(e.code); }
    db.close();`;
  return Bun.spawnSync(['bun', '-e', script, file], { stdout: 'pipe', stderr: 'inherit' }).stdout.toString().trim();
}

describe('a commit from another connection while a flush is under way', () => {
  test('a transaction that read first cannot write after it, and fails at once: what the live hub saw at a stop', () => {
    let code: string | undefined;
    try {
      store.db.transaction(() => {
        store.db.query('SELECT count(*) FROM message').get();
        expect(writeFromAnotherProcess(join(dir, 'hub.sqlite'))).toBe('wrote');
        store.db.query("INSERT INTO meta (key, value) VALUES ('mine', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
      })();
    } catch (e) {
      code = (e as { code?: string }).code;
    }
    expect(code).toBe('SQLITE_BUSY_SNAPSHOT');
  });

  test('a flush holds the write lock from its start: another write cannot come in between, and the flush commits whole', () => {
    let other = '';
    const attention = {
      sync: () => {
        // Inside the flush, after its reads: another process tries to commit.
        store.db.query('SELECT count(*) FROM message').get();
        other = writeFromAnotherProcess(join(dir, 'hub.sqlite'));
        return [];
      },
    };
    const hub = new HubServer(store, { authorize: () => null, online: () => false } as any, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's', attention: attention as any });
    const failed: unknown[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void failed.push(a);
    try {
      store.flush();
      store.ingest(acc, msg('during-another-write'));
      hub.flush();
    } finally {
      console.error = error;
    }
    expect(other).toBe('SQLITE_BUSY');
    expect(failed).toEqual([]);
  });
});

describe('idle flush and rule updates', () => {
  test('an idle flush skips opening a write transaction, while any dirty source still flushes', () => {
    const subDir = mkdtempSync(join(tmpdir(), 'dither-idle-flush-'));
    const s = new Store(join(subDir, 'hub.sqlite'), (raw) => raw ?? null);
    const triage = new Triage(s);
    const attention = new Attention(s, triage);
    const mail = new MailHub({ db: s.db, backend: null, log: () => {} });
    const a = s.createAccount({ network: 'matrix', label: 'm', color: '#000', adapter: 'matrix' });
    s.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
    s.ingest(a, { t: 'conversation', conversation: { nativeId: 'c1', shape: 'group', name: 'One' } });
    s.ingest(a, { t: 'message', message: { nativeId: 'im1', conversation: 'c1', author: 'ann', ts: 1_700_000_000_000, body: 'hi' } });
    attention.rescoreAll();
    const hub = new HubServer(s, { authorize: () => null, online: () => false } as any, triage, {
      port: 0,
      hostname: '127.0.0.1',
      dataDir: subDir,
      webDist: subDir,
      open: true,
      secret: 's',
      attention,
      mail,
    });
    // Drain initial dirty state completely.
    hub.flush(true);
    let txCalls = 0;
    const origTx = s.db.transaction.bind(s.db);
    s.db.transaction = ((fn: () => unknown) => {
      txCalls++;
      return origTx(fn);
    }) as typeof s.db.transaction;
    try {
      for (let i = 0; i < 5; i++) hub.flush();
      expect(txCalls).toBe(0);

      // Store dirty -> opens transaction.
      s.ingest(a, { t: 'message', message: { nativeId: 'im2', conversation: 'c1', author: 'ann', ts: 1_700_000_001_000, body: 'two' } });
      hub.flush();
      const afterStore = txCalls;
      expect(afterStore).toBeGreaterThan(0);
      hub.flush();
      expect(txCalls).toBe(afterStore);

      // Mail dirty -> opens transaction.
      mail.store.dirty.access = true;
      hub.flush();
      const afterMail = txCalls;
      expect(afterMail).toBeGreaterThan(afterStore);
      hub.flush();
      expect(txCalls).toBe(afterMail);

      // Attention pending (ingested without store.dirty) -> opens transaction.
      const cid = hubId('cnv', 'matrix', 'c1');
      s.ingested.set(cid, 1_700_000_002_000);
      hub.flush();
      const afterAttn = txCalls;
      expect(afterAttn).toBeGreaterThan(afterMail);
      hub.flush();
      expect(txCalls).toBe(afterAttn);

      // all = true always runs the flush path.
      hub.flush(true);
      expect(txCalls).toBeGreaterThan(afterAttn);
    } finally {
      s.db.transaction = origTx;
      mail.stop();
      s.db.close();
      rmSync(subDir, { recursive: true, force: true });
    }
  });

  test('PUT /api/rules does not dirty or broadcast every conversation, and rescores attention outside the write lock', async () => {
    const subDir = mkdtempSync(join(tmpdir(), 'dither-rules-flush-'));
    const s = new Store(join(subDir, 'hub.sqlite'), (raw) => raw ?? null);
    const triage = new Triage(s);
    const now = Date.UTC(2026, 0, 5, 12);
    const attention = new Attention(s, triage, () => now);
    const a = s.createAccount({ network: 'matrix', label: 'm', color: '#000', adapter: 'matrix' });
    s.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
    for (let i = 0; i < 4; i++) {
      s.ingest(a, { t: 'conversation', conversation: { nativeId: `r${i}`, shape: 'group', name: `Room ${i}` } });
      s.ingest(a, { t: 'message', message: { nativeId: `rm${i}`, conversation: `r${i}`, author: 'ann', ts: now - 1000, body: `msg ${i}` } });
    }
    attention.rescoreAll();
    const hub = new HubServer(s, { authorize: () => null, online: () => false } as any, triage, {
      port: 0,
      hostname: '127.0.0.1',
      dataDir: subDir,
      webDist: subDir,
      open: true,
      secret: 's',
      attention,
    });
    const port = hub.start().port!;
    const sent: P.ClientEvent[][] = [];
    const inTxDuringRescore: boolean[] = [];
    let rescoreDone: Promise<P.ClientEvent[]> | null = null;
    const origSliced = attention.rescoreAllSliced.bind(attention);
    attention.rescoreAllSliced = ((...args: Parameters<typeof origSliced>) => {
      inTxDuringRescore.push(s.db.inTransaction);
      const p = origSliced(...args);
      rescoreDone = p;
      return p;
    }) as typeof attention.rescoreAllSliced;
    try {
      hub.flush(true);
      (hub as unknown as { clients: Set<{ send(f: string): void }> }).clients.add({
        send: (f) => void sent.push(JSON.parse(f)),
      });
      const target = hubId('cnv', 'matrix', 'r0');
      const res = await fetch(`http://127.0.0.1:${port}/api/rules`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'conversation', target, level: 'none' }),
      });
      expect(res.status).toBe(200);
      expect(s.dirty.conversations.size).toBe(0);
      hub.flush();
      expect(rescoreDone).not.toBeNull();
      await rescoreDone;
      // Flush microtask queue so scheduleRulesRescore's .then(broadcast) runs.
      await Promise.resolve();
      const events = sent.flat();
      expect(events.some((e) => e.t === 'rules')).toBe(true);
      expect(events.some((e) => e.t === 'conversation')).toBe(false);
      expect(inTxDuringRescore).toEqual([false]);
      expect(events.some((e) => e.t === 'attention' && e.items.some((v) => v.id === target))).toBe(true);
    } finally {
      hub.stop();
      s.db.close();
      rmSync(subDir, { recursive: true, force: true });
    }
  });
});
