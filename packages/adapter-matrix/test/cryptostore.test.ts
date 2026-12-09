import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CryptoStore, CryptoStoreCorruptError, decodeValue, encodeValue } from '../src/cryptostore.ts';
import { AdapterDb } from '../src/db.ts';
import { readSinceToken, writeFileAtomic, writeSinceToken } from '../src/files.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-cryptostore-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const req = <T = any>(r: any) => new Promise<T>((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
const txDone = (tx: any) => new Promise<void>((res, rej) => ((tx.oncomplete = () => res()), (tx.onabort = () => rej(tx.error))));
const idb = () => (globalThis as any).indexedDB;

function openDb(version = 1) {
  const r = idb().open('test', version);
  r.onupgradeneeded = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    if (!db.objectStoreNames.contains('rows')) {
      const rows = db.createObjectStore('rows', { keyPath: 'id' });
      rows.createIndex('by_tag', 'tag', { unique: false });
    }
    if (!db.objectStoreNames.contains('auto')) db.createObjectStore('auto', { autoIncrement: true });
  };
  return req(r);
}

describe('value encoding', () => {
  test('round trips what structured clone can hold', () => {
    const v = { s: 'x', n: 1.5, z: -0, inf: Infinity, nan: NaN, u: undefined, b: true, nil: null, big: 12345678901234567890n, bytes: new Uint8Array([1, 2, 255]), date: new Date(5), map: new Map([['a', new Uint8Array([9])]]), set: new Set([1, 'two']), arr: [1, [2, { deep: new Uint8Array([3]) }]], $: 'looks like a tag' };
    const back = decodeValue(JSON.parse(JSON.stringify(encodeValue(v))));
    expect(back).toEqual(v);
    expect(Object.is(back.z, -0)).toBe(true);
    expect(back.bytes).toBeInstanceOf(Uint8Array);
    expect('u' in back).toBe(true);
    const ab = decodeValue(JSON.parse(JSON.stringify(encodeValue(new Uint8Array([7, 8]).buffer))));
    expect(ab).toBeInstanceOf(ArrayBuffer);
  });
  test('refuses what it could not bring back', () => {
    class Odd {}
    expect(() => encodeValue(new Odd())).toThrow();
    expect(() => encodeValue(() => 1)).toThrow();
  });
});

describe('write-through IndexedDB', () => {
  const file = join(dir, 'crypto.sqlite');

  test('committed writes survive a restart; aborted ones do not', async () => {
    let store = await CryptoStore.open(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    let db = await openDb();
    let tx = db.transaction(['kv', 'rows', 'auto'], 'readwrite');
    tx.objectStore('kv').put(new Uint8Array([1, 2, 3]), 'bytes');
    tx.objectStore('kv').put({ nested: true }, ['array', 'key']);
    tx.objectStore('kv').put('gone', 'deleted-later');
    tx.objectStore('kv').put('ranged', 'r1');
    tx.objectStore('kv').put('ranged', 'r2');
    tx.objectStore('rows').add({ id: 'a', tag: 't', v: 1 });
    tx.objectStore('rows').add({ id: 'b', tag: 't', v: 2 });
    tx.objectStore('rows').add({ id: 'c', tag: 'u', v: 3 });
    tx.objectStore('auto').add({ first: true });
    await txDone(tx);

    tx = db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').delete('deleted-later');
    tx.objectStore('kv').delete((globalThis as any).IDBKeyRange.bound('r1', 'r2'));
    await txDone(tx);

    // A cursor update through an index, and a cursor delete.
    tx = db.transaction(['rows'], 'readwrite');
    const cursors = tx.objectStore('rows').index('by_tag').openCursor('t');
    cursors.onsuccess = () => {
      const c = cursors.result;
      if (!c) return;
      if (c.value.id === 'a') c.update({ ...c.value, v: 100 });
      else c.delete();
      c.continue();
    };
    await txDone(tx);

    tx = db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').put('must not persist', 'aborted');
    tx.abort();
    await txDone(tx).catch(() => {});
    db.close();
    store.close();

    store = await CryptoStore.open(file);
    db = await openDb();
    tx = db.transaction(['kv', 'rows', 'auto'], 'readwrite');
    const kv = tx.objectStore('kv');
    expect(await req(kv.get('bytes'))).toEqual(new Uint8Array([1, 2, 3]));
    expect(await req(kv.get(['array', 'key']))).toEqual({ nested: true });
    expect(await req(kv.get('deleted-later'))).toBeUndefined();
    expect(await req(kv.get('r1'))).toBeUndefined();
    expect(await req(kv.get('aborted'))).toBeUndefined();
    const rows = tx.objectStore('rows');
    expect(await req(rows.get('a'))).toEqual({ id: 'a', tag: 't', v: 100 });
    expect(await req(rows.get('b'))).toBeUndefined();
    expect((await req<any[]>(rows.index('by_tag').getAll('u'))).map((r) => r.id)).toEqual(['c']);
    // The key generator carries on after what was restored.
    const auto = tx.objectStore('auto');
    expect(await req(auto.get(1))).toEqual({ first: true });
    expect(await req(auto.add({ second: true }))).toBe(2);
    await txDone(tx);

    tx = db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').clear();
    await txDone(tx);
    db.close();
    store.close();

    store = await CryptoStore.open(file);
    db = await openDb();
    tx = db.transaction(['kv', 'auto']);
    expect(await req(tx.objectStore('kv').count())).toBe(0);
    expect(await req(tx.objectStore('auto').get(2))).toEqual({ second: true });
    db.close();
    store.close();
  });

  test('the real library keeps its identity and sessions across a restart', async () => {
    const M = await import('@matrix-org/matrix-sdk-crypto-wasm');
    await M.initAsync();
    const path = join(dir, 'machine.sqlite');
    const key = crypto.getRandomValues(new Uint8Array(32));
    const open = async () => M.OlmMachine.initFromStore(new M.UserId('@a:test'), new M.DeviceId('DEV'), await M.StoreHandle.openWithKey('dither', key));

    let store = await CryptoStore.open(path);
    let m = await open();
    const ed = m.identityKeys.ed25519.toBase64();
    const curve = m.identityKeys.curve25519.toBase64();
    const reqs = await m.outgoingRequests();
    expect(reqs.some((r) => r.type === M.RequestType.KeysUpload)).toBe(true);
    const up = reqs.find((r) => r.type === M.RequestType.KeysUpload)!;
    await m.markRequestAsSent(up.id!, up.type, JSON.stringify({ one_time_key_counts: { signed_curve25519: 50 } }));
    const backup = M.BackupDecryptionKey.createRandomKey();
    await m.saveBackupDecryptionKey(backup, '7');
    m.close();
    store.close();

    store = await CryptoStore.open(path);
    m = await open();
    expect(m.identityKeys.ed25519.toBase64()).toBe(ed);
    expect(m.identityKeys.curve25519.toBase64()).toBe(curve);
    const saved = await m.getBackupKeys();
    expect(saved.backupVersion).toBe('7');
    expect(saved.decryptionKey?.toBase64()).toBe(backup.toBase64());
    // The upload was recorded as sent, so a restart does not publish the same keys again.
    expect((await m.outgoingRequests()).some((r) => r.type === M.RequestType.KeysUpload)).toBe(false);
    m.close();
    store.close();
  });

  test('tightens existing looser permissions to 0600 on crypto.sqlite and WAL companions', async () => {
    const path = join(dir, 'tighten.sqlite');
    let store = await CryptoStore.open(path);
    const db = await openDb();
    const tx = db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').put('val', 'k');
    await txDone(tx);
    db.close();
    store.close();

    chmodSync(path, 0o644);
    expect(statSync(path).mode & 0o777).toBe(0o644);

    store = await CryptoStore.open(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(path + suffix)) expect(statSync(path + suffix).mode & 0o777).toBe(0o600);
    }
    store.close();
  });

  test('reports clear diagnostics on truncated or corrupt JSON without leaking secret values or locking the store', async () => {
    const path = join(dir, 'corrupt-value.sqlite');
    const store = await CryptoStore.open(path);
    const db = await openDb();
    const tx = db.transaction(['kv'], 'readwrite');
    tx.objectStore('kv').put('secret-value', 'k1');
    await txDone(tx);
    db.close();
    store.close();

    // Corrupt a stored value row with truncated JSON.
    const raw = new Database(path);
    raw.query("UPDATE idb_row SET value = '{\"truncated\": \"super-secret-leak' WHERE db = 'test' AND store = 'kv'").run();
    raw.close();

    let caught: unknown;
    try {
      await CryptoStore.open(path);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CryptoStoreCorruptError);
    const err = caught as CryptoStoreCorruptError;
    expect(err.info.dbName).toBe('test');
    expect(err.info.storeName).toBe('kv');
    expect(err.info.field).toBe('value');
    expect(err.message).toContain('corrupt-value.sqlite');
    expect(err.message).toContain('db=test store=kv');
    expect(err.message).toContain('field=value');
    expect(err.message).not.toContain('super-secret-leak');

    // Corrupt schema row also throws CryptoStoreCorruptError with field=schema, and previous failed open closed cleanly.
    const schemaPath = join(dir, 'corrupt-schema.sqlite');
    const s2 = await CryptoStore.open(schemaPath);
    const db2 = await openDb();
    db2.close();
    s2.close();

    const raw2 = new Database(schemaPath);
    raw2.query("UPDATE idb_database SET schema = '[{\"name\":' WHERE name = 'test'").run();
    raw2.close();

    let caught2: unknown;
    try {
      await CryptoStore.open(schemaPath);
    } catch (e) {
      caught2 = e;
    }
    expect(caught2).toBeInstanceOf(CryptoStoreCorruptError);
    expect((caught2 as CryptoStoreCorruptError).info.field).toBe('schema');

    // A fresh healthy store can still open after failed corrupt opens (no leaked `active` handle).
    const healthy = await CryptoStore.open(join(dir, 'healthy-after-corrupt.sqlite'));
    healthy.close();
  });
});

describe('atomic file & since token persistence', () => {
  test('writes since token atomically with 0600 and cleans up temp files', () => {
    const sub = mkdtempSync(join(dir, 'since-'));
    const path = join(sub, 'since.json');

    expect(readSinceToken(path)).toEqual({ ok: true, token: null });

    writeSinceToken(path, 's123_456');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readSinceToken(path)).toEqual({ ok: true, token: 's123_456' });
    expect(readdirSync(sub)).toEqual(['since.json']);

    // Overwrite atomically and verify looser permissions are tightened on read.
    writeSinceToken(path, 's789_000');
    chmodSync(path, 0o644);
    expect(readSinceToken(path)).toEqual({ ok: true, token: 's789_000' });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // Clearing removes the file.
    writeSinceToken(path, null);
    expect(existsSync(path)).toBe(false);
    expect(readSinceToken(path)).toEqual({ ok: true, token: null });
  });

  test('reports explicit diagnostics for empty, truncated, or malformed since.json', () => {
    const sub = mkdtempSync(join(dir, 'since-bad-'));
    const path = join(sub, 'since.json');

    writeFileSync(path, '', { mode: 0o644 });
    const empty = readSinceToken(path);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain('empty/truncated');
    expect(statSync(path).mode & 0o777).toBe(0o600);

    writeFileAtomic(path, '{"since": "s123', 0o600);
    const trunc = readSinceToken(path);
    expect(trunc.ok).toBe(false);
    if (!trunc.ok) expect(trunc.error).toContain('corrupt JSON');

    writeFileAtomic(path, '{"since": 42}', 0o600);
    const badType = readSinceToken(path);
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.error).toContain('invalid "since"');
  });

  test('AdapterDb enforces 0600 and survives corrupt stored JSON rows cleanly', () => {
    const dbPath = join(dir, 'matrix.sqlite');
    writeFileSync(dbPath, '', { mode: 0o644 });
    const adb = new AdapterDb(dbPath);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    adb.db.query("INSERT INTO room (id, membership, summary) VALUES ('!r:test', 'join', '{bad')").run();
    adb.db.query("INSERT INTO event (id, room, conv, type, sender, ts, json) VALUES ('$e1', '!r:test', '!r:test', 'm.room.message', '@u:test', 1, '{bad')").run();
    const rooms = adb.loadRooms();
    expect(rooms).toHaveLength(1);
    expect(rooms[0].summary).toEqual({});
    expect(adb.eventJson('$e1')).toBeNull();
    adb.close();
  });
});
