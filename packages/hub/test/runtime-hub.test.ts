import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const processState = () => ({
  mask: process.umask(),
  listeners: (['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'] as const).map((s) => process.listeners(s)),
});

test('an embedded demo hub serves health and bootstrap and disposes without changing the process', async () => {
  const before = processState();
  const { startTestHub } = await import('./fixtures/hub.ts');
  expect(processState()).toEqual(before);
  const hub = await startTestHub();
  try {
    expect(processState()).toEqual(before);
    expect(hub.port).toBeGreaterThan(0);
    expect(hub.url).toBe(`http://127.0.0.1:${hub.port}`);
    const health = await fetch(hub.url + '/api/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });
    const response = await fetch(hub.url + '/api/bootstrap');
    expect(response.status).toBe(200);
    const boot = await response.json() as { accounts: { id: string }[]; conversations: unknown[] };
    expect(boot.accounts.map((a) => a.id).sort()).toEqual(hub.store.accounts().map((a) => a.id).sort());
    expect(boot.conversations.length).toBeGreaterThan(0);
    const organized = () => hub.store.one("SELECT 1 FROM meta WHERE key = 'demo_overlay'");
    expect(organized()).not.toBeNull();
    const reset = await fetch(hub.url + '/api/demo/reset', { method: 'POST', headers: { origin: hub.url } });
    expect(reset.status).toBe(200);
    expect(organized()).not.toBeNull();
  } finally {
    await Promise.all([hub.stop(), hub.stop()]);
  }
  expect(processState()).toEqual(before);
  expect(existsSync(hub.dataDir)).toBe(false);
  expect(() => hub.store.db.query('SELECT 1').get()).toThrow();
  await expect(fetch(hub.url + '/api/health')).rejects.toThrow();
}, 30_000);

test('an approval scores on change and remains readable through the final dirty flush', async () => {
  const { startTestHub } = await import('./fixtures/hub.ts');
  await using hub = await startTestHub();
  const approvals = hub.server['opts'].approvals!;
  const attention = hub.server['opts'].attention!;
  await attention.firstScores;
  const scored = Promise.withResolvers<void>();
  const broadcast = hub.server.broadcast.bind(hub.server);
  hub.server.broadcast = events => {
    if (events.some(e => e.t === 'attention' && e.items.some(x => x.id === 'apv_chat:example' && x.needs))) scored.resolve();
    return broadcast(events);
  };
  const made = approvals.create({ admin: true, page: true }, { kind: 'deploy', asker: 'example', title: 'Confirm' });
  await scored.promise;
  expect(attention.view(made.chatId)).toMatchObject({ score: 74, needs: true });
  const summaries = approvals.chatSummaries.bind(approvals);
  let flushing = false;
  let read = false;
  approvals.chatSummaries = () => {
    const list = summaries();
    if (flushing) read = list.some(a => a.id === made.chatId);
    return list;
  };
  const flush = hub.server.flush.bind(hub.server);
  hub.server.flush = all => {
    if (all) {
      flushing = true;
      approvals.onChange?.(made.id, made.chatId);
    }
    flush(all);
  };
  await hub.stop();
  expect(read).toBe(true);
  expect(approvals.chatSummaries()).toEqual([]);
}, 30_000);

test('immediate disposal leaves no timers, workers or listeners keeping a plain Bun process alive', async () => {
  // bun test exits even with live handles. A plain script must reach its last line and exit by itself.
  const child = Bun.spawn([process.execPath, '-e', `
    import { startTestHub } from './fixtures/hub.ts';
    const hub = await startTestHub();
    await hub.stop();
    console.log('disposed');
  `], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(0);
  expect(out).toContain('disposed');
  expect(err).not.toContain('closed database');
}, 35_000);

test('startup rollback finishes even when the checkpoint worker is the last handle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-hub-'));
  try {
    // Fail between opening the checkpoint writer and starting the hub's timers.
    mkdirSync(join(dir, 'embeddings.sqlite'));
    // Deliberately no top-level await. Bun would keep the process alive for it, masking an unreferenced worker.
    const child = Bun.spawn([process.execPath, '-e', `
      import { parseHubConfig } from '../src/runtime/config.ts';
      import { createHub } from '../src/runtime/create-hub.ts';
      const config = parseHubConfig(['--data', ${JSON.stringify(dir)}, '--host', '127.0.0.1', '--port', '0', '--embeddings'], { DITHER_TRACE: '0' });
      createHub(config).then(hub => hub.stop(), e => console.log('rollback finished', e.message));
    `], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(0);
    expect(out).toContain('rollback finished');
    expect(existsSync(join(dir, 'hub.sqlite'))).toBe(true);
    expect(existsSync(join(dir, 'hub.sqlite-wal'))).toBe(false);
    expect(existsSync(join(dir, 'hub.sqlite-shm'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 35_000);

test('a fresh private hub finishes its initial backup and closes the journal before disposal', async () => {
  const { parseHubConfig } = await import('../src/runtime/config.ts');
  const { createHub } = await import('../src/runtime/create-hub.ts');
  const { Store } = await import('../src/store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'empty-hub-'));
  try {
    const config = parseHubConfig(['--data', dir, '--host', '127.0.0.1', '--port', '0', '--web', join(dir, 'web')], {
      DITHER_CALENDAR_URL: 'off', DITHER_ALERT_MODEL: 'off', DITHER_SORT_MODEL: 'off', DITHER_CATEGORY_MODEL: 'keyword', DITHER_TRACE: '0',
    });
    const hub = await createHub(config);
    await hub.stop();
    expect(readdirSync(join(dir, 'backups'))).toEqual([expect.stringMatching(/^auto-.*\.sqlite$/)]);
    const next = new Store(join(dir, 'hub.sqlite'), () => null);
    try {
      expect(next.journal.started).toBe('continued');
      expect(next.accounts()).toEqual([]);
    } finally {
      next.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('startup recovers a committed message even if the adapter never woke triage', async () => {
  const { parseHubConfig } = await import('../src/runtime/config.ts');
  const { createHub } = await import('../src/runtime/create-hub.ts');
  const { Store } = await import('../src/store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'recover-hub-'));
  try {
    const config = parseHubConfig(['--data', dir, '--host', '127.0.0.1', '--port', '0', '--web', join(dir, 'web')], {
      DITHER_CALENDAR_URL: 'off', DITHER_ALERT_MODEL: 'off', DITHER_SORT_MODEL: 'off', DITHER_CATEGORY_MODEL: 'keyword', DITHER_TRACE: '0',
    });
    const s = new Store(join(dir, 'hub.sqlite'), () => null);
    let id: string;
    try {
      const account = s.createAccount({ network: 'discord', label: 'Example', color: '#000', adapter: 'demo' });
      s.updateAccount(account.id, { enabled: 0 });
      s.ingest(account, { t: 'conversation', conversation: { nativeId: 'room', name: 'Room', shape: 'group' } });
      const ts = Date.now();
      [id] = s.ingest(account, { t: 'message', live: true, message: { nativeId: 'pending', conversation: 'room', author: 'peer', body: 'Example', ts } });
      expect(s.takePendingTriage(0)).toContain(id);
    } finally {
      s.db.close();
    }
    const restarted = await createHub(config);
    await restarted.stop(); // Shutdown waits for the queue that startup scheduled.
    const check = new Store(join(dir, 'hub.sqlite'), () => null);
    try {
      expect(check.one('SELECT 1 FROM triage WHERE message_id = ?', id)).not.toBeNull();
      expect(check.takePendingTriage(0)).not.toContain(id);
    } finally {
      check.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
