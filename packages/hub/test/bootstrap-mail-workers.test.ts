/**
 * Off-main-thread GET /api/bootstrap (bootstrap-thread.ts) and local mail search (mail/search-thread.ts):
 * - file-backed databases run reads on dedicated read-only workers and match direct main-thread output exactly;
 * - live main-thread overlays (accounts, presence, sync position, sends) merge cleanly on top of worker bootstrap;
 * - in-memory (`:memory:`) databases fall back transparently to the main thread;
 * - aborted requests skip queued worker jobs cleanly (HTTP 499 / MailSearchCalledOff);
 * - `.stop()` tears down workers cleanly without leaks.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { requestViews } from '../src/add.ts';
import { applyDemoOverlay, createDemoAccounts, demoFactory } from '../src/demo.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailSearchOf } from '../src/mail/search.ts';
import { MailSearchCalledOff } from '../src/mail/search-thread.ts';
import { mediaSigner } from '../src/mediasign.ts';
import { HubServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Supervisor } from '../src/supervisor.ts';
import { Triage } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {}
  }
});

function seedDemo(store: Store, dir: string) {
  const adapters: { stop(): void }[] = [];
  store.db.transaction(() => {
    for (const acc of createDemoAccounts(store)) {
      const adir = join(dir, acc.id);
      mkdirSync(adir, { recursive: true });
      const a = demoFactory(acc, adir)!;
      adapters.push(a);
      a.start((ev) => (ev.t === 'reply' ? undefined : store.ingest(store.account(acc.id)!, ev)));
    }
  })();
  for (const a of adapters) a.stop();
  store.flush();
}

function makeServer(store: Store, dir: string, secret = 'test-secret') {
  const sup = new Supervisor(store, { hubAdapterUrl: '', dataDir: dir, repoRoot: dir, inproc: () => null, onFresh: () => {} });
  const webDist = join(dir, 'web');
  mkdirSync(webDist, { recursive: true });
  const server = new HubServer(store, sup, new Triage(store), {
    port: 0,
    hostname: '127.0.0.1',
    webDist,
    dataDir: dir,
    secret,
    open: true,
  });
  const port = server.start().port;
  cleanups.push(() => {
    server.stop();
    store.db.close();
  });
  return { server, base: `http://127.0.0.1:${port}` };
}

describe('BootstrapThread (GET /api/bootstrap)', () => {
  test('file-backed hub builds bootstrap on worker thread and merges live overlays identically', async () => {
    const dir = memTempDir('dither-boot-worker-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'hub.sqlite');
    const store = new Store(file, mediaSigner('test-secret'));
    seedDemo(store, dir);
    applyDemoOverlay(store);
    // Seed non-empty placePrefs, categories, placeCategories, reactionUsage, and requests so all fields compare real rows.
    const convId = store.one<{ id: string }>('SELECT id FROM conversation LIMIT 1')!.id;
    const msgId = store.one<{ id: string }>('SELECT id FROM message LIMIT 1')!.id;
    const selfAcc = store.one<{ id: string; self_identity: string }>('SELECT id, self_identity FROM account WHERE self_identity IS NOT NULL LIMIT 1')!;
    store.patchPlacePrefs([{ kind: 'conversation', id: convId, pinned: true, open: true }]);
    const catId = store.putCategory({ name: 'Priority', question: 'Is this priority?', keywords: ['urgent'], color: '#d97706', threshold: null });
    store.setCategoryOverride(catId, 'conversation', convId, true);
    store.db.query(`INSERT OR IGNORE INTO reaction (message_id, identity_id, key, style, at, at_exact) VALUES (?, ?, '🔥', 'unicode', ?, 1)`).run(msgId, selfAcc.self_identity, 1_750_000_000_000);
    store.db
      .query(`INSERT INTO add_request (id, account_id, native_id, kind, from_id, target_kind, target_id, target_name, ts, answers) VALUES (?, ?, 'req-boot-1', 'message', NULL, 'conversation', ?, 'Invite chat', ?, '["accept","decline"]')`)
      .run('req_boot_worker_1', selfAcc.id, convId, 1_750_000_000_000);
    store.flush();
    // Add live in-memory presence so we verify main-thread overlays merge on top of the worker snapshot.
    const idn = store.one<{ id: string }>('SELECT id FROM identity LIMIT 1')!.id;
    store.presenceNow.set(idn, 'online', ['desktop'], 'acc_demo-signal');

    const { server, base } = makeServer(store, dir);
    // Publish the pending presence frame before the worker snapshots the journal. Otherwise
    // the frame can become due between that snapshot and the comparison on the main thread.
    server.flush(true);
    expect(server.bootstrapThread.usingWorker).toBe(true);

    const res = await fetch(`${base}/api/bootstrap`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as P.Bootstrap & { sync: P.SyncPosition; boot: string; build: string };
    expect(server.bootstrapThread.ran.length).toBe(1);

    // Compare against synchronous Store.bootstrap() + requestViews() for every read-only table + live overlay.
    const direct = store.bootstrap();
    const directRequests = requestViews(store);
    expect(direct.selfPersonId).not.toBeNull();
    expect(direct.folders.length).toBeGreaterThan(0);
    expect(direct.placePrefs?.length).toBeGreaterThan(0);
    expect(direct.categories?.length).toBeGreaterThan(0);
    expect(direct.placeCategories?.length).toBeGreaterThan(0);
    expect(direct.reactionUsage?.length).toBeGreaterThan(0);
    expect(directRequests.length).toBeGreaterThan(0);
    expect(body.selfPersonId).toEqual(direct.selfPersonId);
    expect(body.accounts).toEqual(direct.accounts);
    expect(body.spaces).toEqual(direct.spaces);
    expect(body.edges).toEqual(direct.edges);
    expect(body.conversations).toEqual(direct.conversations);
    expect(body.identities).toEqual(direct.identities);
    expect(body.persons).toEqual(direct.persons);
    expect(body.folders).toEqual(direct.folders);
    expect(body.placePrefs).toEqual(direct.placePrefs);
    expect(body.categories).toEqual(direct.categories);
    expect(body.placeCategories).toEqual(direct.placeCategories);
    expect(body.rules).toEqual(direct.rules);
    expect(body.reactionUsage).toEqual(direct.reactionUsage);
    expect(body.requests).toEqual(directRequests);
    expect(body.presence).toEqual(direct.presence);
    expect(body.presence?.some((p) => p.identityId === idn && p.state === 'online')).toBe(true);
    expect(body.sync.v).toBe(store.journal.position().v);
    expect(body.sync.epoch).toBe(store.journal.position().epoch);
    expect(body.sync.seq).toBe(store.journal.position().seq);

    // Fresh writes committed on the main thread are immediately visible to the next worker bootstrap.
    const acc = store.account('acc_demo-signal')!;
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'boot-fresh-1', displayName: 'Cinder Vale' } });
    store.ingest(acc, {
      t: 'conversation',
      conversation: { nativeId: 'boot-fresh-dm', shape: 'direct', name: 'Cinder Vale', participants: ['boot-fresh-1'] },
    });
    store.flush();
    const res2 = await fetch(`${base}/api/bootstrap`);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as P.Bootstrap;
    expect(server.bootstrapThread.ran.length).toBe(2);
    expect(body2.identities.some((i) => i.displayName === 'Cinder Vale')).toBe(true);
  });

  test('in-memory (:memory:) database falls back transparently to main thread', async () => {
    const dir = memTempDir('dither-boot-mem-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(':memory:', mediaSigner('test-secret'));
    seedDemo(store, dir);

    const { server, base } = makeServer(store, dir);
    expect(server.bootstrapThread.usingWorker).toBe(false);

    const res = await fetch(`${base}/api/bootstrap`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as P.Bootstrap;
    const direct = store.bootstrap();
    expect(body.conversations.length).toBe(direct.conversations.length);
    expect(body.identities.length).toBe(direct.identities.length);
    expect(server.bootstrapThread.ran.length).toBe(0);
  });

  test('aborted bootstrap request is skipped before worker starts it', async () => {
    const dir = memTempDir('dither-boot-abort-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'hub.sqlite');
    const store = new Store(file, mediaSigner('test-secret'));
    seedDemo(store, dir);

    const { server } = makeServer(store, dir);
    expect(server.bootstrapThread.usingWorker).toBe(true);

    const release = await server.bootstrapThread.hold();
    const ac = new AbortController();
    const pending = server.bootstrapThread.run({ edgesInConversations: false }, { signal: ac.signal });
    const id = server.bootstrapThread.lastAsked;
    ac.abort();
    await expect(pending).rejects.toThrow('the request went away');
    release();

    // A follow-up request drains the queue and confirms the cancelled job was skipped.
    const after = await server.bootstrapThread.run({ edgesInConversations: false });
    expect(after.boot.conversations.length).toBeGreaterThan(0);
    expect(server.bootstrapThread.skipped).toContain(id);
    expect(server.bootstrapThread.ran).not.toContain(id);
  });

  test('refuses to spawn new workers after stop()', async () => {
    const dir = memTempDir('dither-boot-stopped-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'hub.sqlite');
    const store = new Store(file, mediaSigner('test-secret'));
    seedDemo(store, dir);

    const { server } = makeServer(store, dir);
    expect(server.bootstrapThread.usingWorker).toBe(true);
    server.bootstrapThread.stop();
    expect(server.bootstrapThread.isStopped).toBe(true);
    expect(server.bootstrapThread.usingWorker).toBe(false);

    await expect(server.bootstrapThread.run({ edgesInConversations: false })).rejects.toThrow('bootstrap stopped');
    await expect(server.bootstrapThread.hold()).rejects.toThrow('stopped');
    expect((server.bootstrapThread as unknown as { worker: Worker | null }).worker).toBeNull();
  });
});

describe('MailSearchThread (off-main-thread mail search)', () => {
  async function seedMail(db: Database) {
    const fake = new FakeMailBackend();
    const ACC = 'acc_mail_w1';
    fake.addAccount(ACC, { kind: 'imap', label: 'Work', email: 'me@work.example', name: 'Me', online: true, level: 'read' });
    fake.put(ACC, { messageId: '<w1@x>', from: [{ name: 'Nora Finch', email: 'nora@studio.example' }], subject: 'Quarterly budget review', text: 'Attached is the quince ledger for Q4.', receivedAt: 1_700_000_100_000 });
    fake.put(ACC, { messageId: '<w2@x>', from: [{ name: 'Owen Pike', email: 'owen@studio.example' }], subject: 'Ship schedule', text: 'The ferry departs from dock nine.', receivedAt: 1_700_000_200_000 });
    const hub = new MailHub({ db, backend: fake, log: () => {} });
    cleanups.push(() => {
      hub.stop();
      db.close();
    });
    hub.start();
    await hub.sync(ACC)!.whenSynced();
    // Fetch bodies so full-text index holds body text.
    const msgs = hub.store.all<{ id: string }>('SELECT id FROM mail_message');
    for (const m of msgs) await hub.body(m.id);
    const search = mailSearchOf(hub)!;
    return { hub, search };
  }

  test('file-backed mail search runs on worker thread, matches sync local(), and skips aborted requests', async () => {
    const dir = memTempDir('dither-mail-search-w-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'mail.sqlite');
    const db = new Database(file, { create: true, strict: true });
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    const { hub, search } = await seedMail(db);

    expect(search.thread.usingWorker).toBe(true);
    for (const q of ['quince', 'uince', 'qionce', 'from:nora', 'budget']) {
      const asyncPage = await search.search(q);
      const syncPage = search.local(q);
      expect(asyncPage).toEqual(syncPage);
    }
    expect(search.thread.ran.length).toBeGreaterThanOrEqual(5);

    // Abort while worker is held -> MailSearchCalledOff & skipped by worker.
    const release = await search.thread.hold();
    const ac = new AbortController();
    const p = search.search('ferry', { signal: ac.signal });
    const id = search.thread.lastAsked;
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(MailSearchCalledOff);
    release();

    const after = await search.search('ferry');
    expect(after.hits.length).toBe(1);
    expect(search.thread.skipped).toContain(id);
    expect(search.thread.ran).not.toContain(id);

    // Route returns HTTP 499 when request signal is already aborted.
    const aborted = new AbortController();
    aborted.abort();
    const url = new URL('http://hub/api/mail/search?q=ferry');
    const resp = await hub.route(new Request(url, { signal: aborted.signal }), url);
    expect(resp?.status).toBe(499);
  });

  test('in-memory (:memory:) mail search falls back transparently to main thread', async () => {
    const db = new Database(':memory:', { strict: true });
    db.exec('PRAGMA foreign_keys = ON;');
    const { search } = await seedMail(db);

    expect(search.thread.usingWorker).toBe(false);
    const page = await search.search('quince');
    expect(page).toEqual(search.local('quince'));
    expect(page.hits.length).toBe(1);
    expect(search.thread.ran.length).toBe(0);
  });

  test('refuses to spawn new workers after stop()', async () => {
    const dir = memTempDir('dither-mail-search-stopped-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'mail.sqlite');
    const db = new Database(file, { create: true, strict: true });
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    const { search } = await seedMail(db);

    expect(search.thread.usingWorker).toBe(true);
    search.thread.stop();
    expect(search.thread.isStopped).toBe(true);
    expect(search.thread.usingWorker).toBe(false);

    await expect(search.search('quince')).rejects.toThrow('mail search stopped');
    await expect(search.thread.hold()).rejects.toThrow('stopped');
    expect((search.thread as unknown as { worker: Worker | null }).worker).toBeNull();
  });
});
