/**
 * Self-contained unit & integration tests for packages/hub/src/remote.ts (RoutedSupervisor).
 * Spins up an in-process mock dither-accounts HTTP + WebSocket manager on port 0 and injects
 * test/fixtures/mock-accounts-client.ts via DITHER_ACCOUNTS_CLIENT — requires zero external
 * ../dither-accounts checkout.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ASKED_KINDS, asksOf, kindsToAsk, noticesAccessOf, noticesToAsk, RoutedSupervisor } from '../src/remote.ts';
import { Supervisor } from '../src/supervisor.ts';
import { Store } from '../src/store.ts';
import type { MailSink } from '../src/mail/backend.ts';
import type { NoticeSink } from '../src/notices/index.ts';
import type { Approvals, DeviceAnswer } from '../src/approvals.ts';
import { FakeClock } from './fixtures/clock.ts';
import { clearClientWaiters, type MockAccountView, waitClientEvent } from './fixtures/mock-accounts-client.ts';

const MOCK_CLIENT = resolve(import.meta.dir, './fixtures/mock-accounts-client.ts');

interface MockManager {
  url: string;
  allowWs: boolean;
  sockets: Bun.ServerWebSocket<unknown>[];
  registrations: unknown[];
  accessRequests: unknown[][];
  calls: { account: string; op: string; input: Record<string, unknown>; trace: string | null }[];
  admins: Record<string, unknown>[];
  selfResponse: () => Response;
  callHandler: (account: string, op: string, input: Record<string, unknown>) => Response;
  adminHandler: (action: Record<string, unknown>) => Response;
  push: (msg: unknown, socketIndex?: number) => void;
  waitSocket: (count?: number) => Promise<Bun.ServerWebSocket<unknown>>;
  waitAdmin: (pred: (a: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>>;
  stop: () => void;
}

function startMockManager(): MockManager {
  const sockets: Bun.ServerWebSocket<unknown>[] = [];
  const registrations: unknown[] = [];
  const accessRequests: unknown[][] = [];
  const calls: MockManager['calls'] = [];
  const admins: Record<string, unknown>[] = [];
  const sockWaiters: { count: number; resolve: (ws: Bun.ServerWebSocket<unknown>) => void }[] = [];
  const adminWaiters: { pred: (a: Record<string, unknown>) => boolean; resolve: (a: Record<string, unknown>) => void }[] = [];

  const mgr: MockManager = {
    url: '',
    allowWs: true,
    sockets,
    registrations,
    accessRequests,
    calls,
    admins,
    selfResponse: () =>
      Response.json({
        grants: [
          { interface: 'chat', kinds: null },
          { interface: 'accounts', kinds: ASKED_KINDS },
          { interface: 'mail', kinds: null },
          { interface: 'notifications', kinds: null },
          { interface: 'approvals', kinds: null },
        ],
        requests: [],
      }),
    callHandler: (_account, op, input) => {
      if (op === 'fail_op') return Response.json({ error: 'adapter exploded' }, { status: 500 });
      if (op === 'approvals.devices') return Response.json({ devices: [{ id: 'dev_1', kind: 'phone', name: 'Phone', key: 'k', fingerprint: 'fp' }] });
      return Response.json({ ok: true, op, input });
    },
    adminHandler: (action) => {
      if (action.do === 'kinds') {
        return Response.json({
          kinds: [
            { kind: 'discord', name: 'Discord', interfaces: ['chat'], add: { kind: 'token' }, manages: true },
            { kind: 'signal', name: 'Signal', interfaces: ['chat'], add: { kind: 'qr' }, manages: false },
          ],
        });
      }
      if (action.do === 'create') return Response.json({ id: action.id ?? 'acc_new1' });
      if (action.do === 'log') return Response.json({ lines: ['[manager] adapter started', '[manager] synced'] });
      return Response.json({ ok: true });
    },
    push(msg, socketIndex) {
      const sock = socketIndex === undefined ? sockets.at(-1) : sockets[socketIndex];
      sock?.send(JSON.stringify(msg));
    },
    waitSocket(count = 1) {
      if (sockets.length >= count) return Promise.resolve(sockets[count - 1]!);
      return new Promise((resolve) => sockWaiters.push({ count, resolve }));
    },
    waitAdmin(pred) {
      const hit = admins.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => adminWaiters.push({ pred, resolve }));
    },
    stop() {
      server.stop(true);
    },
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/ws')) {
        if (!mgr.allowWs) return new Response('unavailable', { status: 503 });
        if (srv.upgrade(req)) return;
      }
      const bodyText = req.method === 'POST' ? await req.text() : '';
      const body = bodyText ? JSON.parse(bodyText) : {};

      if (url.pathname === '/api/apps/register' && req.method === 'POST') {
        registrations.push(body);
        return Response.json({ app: 'app_dither_chat', token: `tok_${registrations.length}` });
      }
      if (/^\/api\/apps\/[^/]+$/.test(url.pathname) && req.method === 'GET') {
        return mgr.selfResponse();
      }
      if (url.pathname.endsWith('/requests') && req.method === 'POST') {
        accessRequests.push((body as { requests: unknown[] }).requests ?? []);
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith('/call') && req.method === 'POST') {
        const c = body as { account: string; op: string; input: Record<string, unknown> };
        calls.push({ account: c.account, op: c.op, input: c.input, trace: req.headers.get('traceparent') });
        return mgr.callHandler(c.account, c.op, c.input);
      }
      if (url.pathname.endsWith('/admin') && req.method === 'POST') {
        const a = body as Record<string, unknown>;
        admins.push(a);
        for (let i = adminWaiters.length - 1; i >= 0; i--) {
          if (adminWaiters[i]!.pred(a)) {
            const w = adminWaiters.splice(i, 1)[0]!;
            w.resolve(a);
          }
        }
        return mgr.adminHandler(a);
      }
      return new Response('not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.push(ws);
        for (let i = sockWaiters.length - 1; i >= 0; i--) {
          if (sockets.length >= sockWaiters[i]!.count) {
            const w = sockWaiters.splice(i, 1)[0]!;
            w.resolve(sockets[w.count - 1]!);
          }
        }
      },
      message() {},
    },
  });

  mgr.url = `http://127.0.0.1:${server.port}`;
  return mgr;
}

function makeAccount(id: string, extra: Partial<MockAccountView> = {}): MockAccountView {
  return {
    id,
    kind: 'discord',
    label: 'Work Discord',
    interfaces: ['chat'],
    running: true,
    online: true,
    enabled: true,
    grants: { chat: 'manage' },
    dryRun: false,
    manages: true,
    liveView: true,
    origin: 'self',
    ...extra,
  };
}

let dir: string;
let store: Store;
let mgr: MockManager;
let sup: RoutedSupervisor | null;
let savedClientEnv: string | undefined;
let freshIds: string[];
let freshWaiters: ((ids: string[]) => void)[];

beforeEach(() => {
  clearClientWaiters();
  dir = mkdtempSync(join(tmpdir(), 'dither-remote-unit-'));
  store = new Store(':memory:', () => null);
  mgr = startMockManager();
  sup = null;
  freshIds = [];
  freshWaiters = [];
  savedClientEnv = process.env.DITHER_ACCOUNTS_CLIENT;
  process.env.DITHER_ACCOUNTS_CLIENT = MOCK_CLIENT;
});

afterEach(async () => {
  clearClientWaiters();
  if (sup) await sup.stopAll();
  mgr.stop();
  store.db.close();
  if (savedClientEnv === undefined) delete process.env.DITHER_ACCOUNTS_CLIENT;
  else process.env.DITHER_ACCOUNTS_CLIENT = savedClientEnv;
  rmSync(dir, { recursive: true, force: true });
});

function waitFresh(): Promise<string[]> {
  return new Promise((resolve) => freshWaiters.push(resolve));
}

function makeSupervisor(publicUrl: string | null = 'https://accounts.example.test') {
  const s = new RoutedSupervisor(
    store,
    {
      hubAdapterUrl: 'ws://127.0.0.1:1/adapter',
      dataDir: dir,
      repoRoot: dir,
      inproc: () => null,
      onFresh: (ids) => {
        freshIds.push(...ids);
        const pending = freshWaiters.splice(0);
        for (const resolve of pending) resolve(ids);
      },
    },
    { url: mgr.url, dataDir: dir, repoRoot: dir, firstListMs: 10, publicUrl },
  );
  sup = s;
  return s;
}

test('pure helpers: asksOf, noticesAccessOf, noticesToAsk, and kindsToAsk', () => {
  const info: Parameters<typeof asksOf>[0] = {
    grants: [{ interface: 'accounts', kinds: ['discord', 'matrix'] }],
    requests: [
      { interface: 'accounts', kinds: ['signal'], state: 'pending' },
      { interface: 'mail', accounts: '*', state: 'denied' },
      { interface: 'notifications', accounts: '*', state: 'pending' },
      { interface: 'chat', accounts: ['acc_1'], state: 'approved' },
    ],
  };
  expect(asksOf(info)).toEqual([
    { interface: 'accounts', accounts: '*', kinds: ['signal'], state: 'pending' },
    { interface: 'mail', accounts: '*', kinds: null, state: 'denied' },
    { interface: 'notifications', accounts: '*', kinds: null, state: 'pending' },
  ]);
  expect(noticesAccessOf(info)).toBe('pending');
  expect(noticesToAsk(info)).toBe(false);
  expect(noticesAccessOf({ grants: [{ interface: 'notifications', kinds: null }] })).toBe('granted');
  expect(noticesToAsk({})).toBe(true);
  expect(kindsToAsk(info, ['discord', 'matrix', 'signal', 'telegram'])).toEqual(['telegram']);
  expect(kindsToAsk({ grants: [{ interface: 'accounts', kinds: null }] }, ['discord', 'telegram'])).toEqual([]);
});

test('first-time registration persists credentials, discovers remote accounts, follows updates, and handles removal', async () => {
  const mailAccounts: unknown[][] = [];
  const mailAccessStates: string[] = [];
  const noticeAccessStates: string[] = [];
  const s = makeSupervisor();
  s.mail = {
    accounts: (a: unknown[]) => mailAccounts.push(a),
    events: () => {},
    gap: () => false,
    connection: () => {},
    setAccess: (st: string) => mailAccessStates.push(st),
  } as unknown as MailSink;
  s.notices = {
    accounts: () => {},
    events: () => {},
    gap: () => false,
    connection: () => {},
    setAccess: (st: string) => noticeAccessStates.push(st),
  } as unknown as NoticeSink;

  const pConnected = waitClientEvent((e) => e.t === 'connection' && e.connected);
  await s.connect();
  await Promise.all([mgr.waitSocket(1), pConnected]);

  expect(mgr.registrations).toHaveLength(1);
  expect(existsSync(join(dir, 'accounts-app.json'))).toBe(true);
  const saved = JSON.parse(readFileSync(join(dir, 'accounts-app.json'), 'utf8'));
  expect(saved).toMatchObject({ app: 'app_dither_chat', token: 'tok_1', url: mgr.url });
  expect(mailAccessStates.at(-1)).toBe('pending');
  expect(noticeAccessStates.at(-1)).toBe('pending');

  // Manager pushes a remote chat account + a non-chat mail account.
  const chatAcc = makeAccount('acc_rem1', { kind: 'discord', label: 'Team Chat', online: true });
  const mailOnly = makeAccount('acc_ml1', { kind: 'imap', label: 'Inbox', interfaces: ['mail'], grants: { mail: 'write' } });
  const pAcc1 = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [chatAcc, mailOnly] });
  await pAcc1;

  expect(s.isRemote('acc_rem1')).toBe(true);
  expect(store.account('acc_rem1')?.label).toBe('Team Chat');
  expect(s.online('acc_rem1')).toBe(true);
  expect(s.managed('acc_rem1')).toEqual({ url: 'https://accounts.example.test/#/accounts/acc_rem1', origin: 'self' });
  expect(s.managedOnly('acc_ml1')?.id).toBe('acc_ml1');
  expect(s.liveViewUrl('acc_rem1')).toContain('/api/accounts/acc_rem1/live?token=tok_1');
  expect(mailAccounts.length).toBeGreaterThanOrEqual(1);
  // Newly discovered online account is restarted once for a fresh snapshot.
  await mgr.waitAdmin((a) => a.do === 'restart' && a.account === 'acc_rem1');

  // Follow rename, error attention, recovery, and disable from manager account updates.
  const pAcc2 = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [{ ...chatAcc, label: 'Renamed Chat', running: false, online: false, error: 'token revoked' }] });
  await pAcc2;
  expect(store.account('acc_rem1')?.label).toBe('Renamed Chat');
  expect(store.account('acc_rem1')?.status).toBe('error');
  expect(store.account('acc_rem1')?.attention).toContain('Not running in dither-accounts: token revoked');

  // Recovery clears our manager error attention.
  const pAcc3 = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [{ ...chatAcc, label: 'Renamed Chat', running: true, online: true, error: null }] });
  await pAcc3;
  expect(store.account('acc_rem1')?.attention).toBeNull();

  // Removing a remote account that has no local session sets the GONE error attention.
  const pAcc4 = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [] });
  await pAcc4;
  expect(s.isRemote('acc_rem1')).toBe(false);
  expect(store.account('acc_rem1')?.attention ?? '').toContain('Removed from dither-accounts');
});

test('event routing ingests chat events, isolates mail/notices sink errors, routes approver answers, and handles gaps', async () => {
  const receivedMail: { account: string; n: number }[] = [];
  const receivedNotices: { account: string; n: number }[] = [];
  const mailGaps: string[] = [];
  const answered: DeviceAnswer[] = [];
  const answeredWaiters: ((ans: DeviceAnswer) => void)[] = [];
  let approvalsConnected = 0;
  const connectedWaiters: (() => void)[] = [];

  const s = makeSupervisor();
  s.mail = {
    accounts: () => {},
    events: (account: string, events: unknown[]) => {
      receivedMail.push({ account, n: events.length });
      throw new Error('mail sink boom');
    },
    gap: (account: string) => {
      mailGaps.push(account);
      return account === 'acc_ml1';
    },
    connection: () => {},
    setAccess: () => {},
  } as unknown as MailSink;
  s.notices = {
    accounts: () => {},
    events: (account: string, events: unknown[]) => {
      receivedNotices.push({ account, n: events.length });
      throw new Error('notices sink boom');
    },
    gap: () => false,
    connection: () => {},
    setAccess: () => {},
  } as unknown as NoticeSink;
  s.approvals = {
    answered: async (ans: DeviceAnswer) => {
      answered.push(ans);
      const pending = answeredWaiters.splice(0);
      for (const resolve of pending) resolve(ans);
    },
    connected: async () => {
      approvalsConnected++;
      const pending = connectedWaiters.splice(0);
      for (const resolve of pending) resolve();
    },
  } as unknown as Approvals;

  const realErr = console.error;
  const realWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    const pConnected = waitClientEvent((e) => e.t === 'connection' && e.connected);
    await s.connect();
    await Promise.all([mgr.waitSocket(1), pConnected]);

    const pAcc = waitClientEvent((e) => e.t === 'accounts');
    mgr.push({ t: 'accounts', accounts: [makeAccount('acc_chat_1', { online: false }), makeAccount('acc_ml1', { online: false })] });
    await pAcc;
    expect(s.isRemote('acc_chat_1')).toBe(true);
    expect(s.isRemote('acc_ml1')).toBe(true);
    expect(store.account('acc_chat_1')).toBeTruthy();

    // Even though mail & notices sinks throw, chat events still ingest into SQLite!
    const pFresh = waitFresh();
    mgr.push({
      t: 'events',
      account: 'acc_chat_1',
      events: [
        { t: 'hello', network: 'discord', capabilities: ['edit'] },
        { t: 'status', status: 'online' },
        { t: 'identity', identity: { nativeId: 'u_alice', displayName: 'Alice', handle: 'alice' } },
        { t: 'conversation', conversation: { nativeId: 'c_1', shape: 'direct', name: 'Alice', participants: ['u_alice'] } },
        { t: 'message', message: { nativeId: 'm_1', conversation: 'c_1', author: 'u_alice', ts: 1_700_000_000_000, body: 'Routed hello!' }, live: true },
      ],
    });
    await pFresh;
    expect(receivedMail.some((x) => x.account === 'acc_chat_1')).toBe(true);
    expect(receivedNotices.some((x) => x.account === 'acc_chat_1')).toBe(true);
    const storedMsg = store.db.query('SELECT body FROM message WHERE id = ?').get(freshIds[0]!) as { body: string } | null;
    expect(storedMsg?.body).toBe('Routed hello!');

    // Approver account routes approvals.answer directly to approvals.answered().
    const pAnswered = new Promise<DeviceAnswer>((resolve) => answeredWaiters.push(resolve));
    mgr.push({
      t: 'events',
      account: 'approver',
      events: [{ t: 'approvals.answer', id: 'apv_1', action: 'approve', statement: 's', signature: 'sig', device: 'd1' }],
    });
    const ans = await pAnswered;
    expect(ans).toMatchObject({ id: 'apv_1', action: 'approve' });
    expect(answered).toHaveLength(1);

    // Gaps: approver calls approvals.connected(), mail gap doesn't restart, chat gap schedules staggered restart.
    const connBefore = approvalsConnected;
    const pApprovalsConn = new Promise<void>((resolve) => connectedWaiters.push(resolve));
    mgr.push({ t: 'gap', account: 'approver', dropped: 2 });
    await pApprovalsConn;
    expect(approvalsConnected).toBeGreaterThan(connBefore);

    // Push the mail gap first, then push the chat gap and await the chat restart admin HTTP round-trip
    // so any unintended restart for acc_ml1 would have arrived in mgr.admins before we assert.
    const pMailGap = waitClientEvent((e) => e.t === 'gap' && e.account === 'acc_ml1');
    mgr.push({ t: 'gap', account: 'acc_ml1', dropped: 4 });
    await pMailGap;
    expect(mailGaps).toContain('acc_ml1');

    const pChatRestart = mgr.waitAdmin((a) => a.do === 'restart' && a.account === 'acc_chat_1');
    mgr.push({ t: 'gap', account: 'acc_chat_1', dropped: 15 });
    await pChatRestart;
    expect(mgr.admins.some((a) => a.do === 'restart' && a.account === 'acc_ml1')).toBe(false);
  } finally {
    console.error = realErr;
    console.warn = realWarn;
  }
});

test('command forwarding, admin actions, approvalLink, 401 re-registration, and disconnect/reconnect recovery', async () => {
  // Pre-seed accounts-app.json with a stale token that returns 401 so connect() re-registers automatically.
  writeFileSync(join(dir, 'accounts-app.json'), JSON.stringify({ app: 'old_app', token: 'stale_tok', url: mgr.url, remote: ['acc_cmd_1'] }));
  let selfChecks = 0;
  mgr.selfResponse = () => {
    selfChecks++;
    if (selfChecks === 1) return new Response('unauthorized', { status: 401 });
    return Response.json({
      grants: [{ interface: 'chat', kinds: null }, { interface: 'accounts', kinds: ['discord'] }],
      requests: [{ interface: 'accounts', kinds: ['signal'], state: 'pending' }],
    });
  };

  const s = makeSupervisor();
  const pConn1 = waitClientEvent((e) => e.t === 'connection' && e.connected);
  await s.connect();
  const [ws1] = await Promise.all([mgr.waitSocket(1), pConn1]);
  expect(mgr.registrations).toHaveLength(1);

  const acc = makeAccount('acc_cmd_1', { online: true, manages: true });
  const unManaged = makeAccount('acc_ro_1', { kind: 'github', interfaces: ['notifications'], grants: { notifications: 'read' }, manages: false });
  const pAcc = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [acc, unManaged] });
  await pAcc;
  expect(s.isRemote('acc_cmd_1')).toBe(true);

  // Command forwarding + error propagation.
  const res = await s.command<{ ok: boolean; op: string; input: Record<string, unknown> }>('acc_cmd_1', { t: 'send', conversationNativeId: 'c1', body: 'hi' } as unknown as Parameters<RoutedSupervisor['command']>[1]);
  expect(res).toMatchObject({ ok: true, op: 'send', input: { conversationNativeId: 'c1', body: 'hi' } });
  await expect(s.command('acc_cmd_1', { t: 'fail_op' } as unknown as Parameters<RoutedSupervisor['command']>[1])).rejects.toThrow('HTTP 500');

  // approvalLink proxies through the built-in approver account.
  const link = s.approvalLink();
  expect((await link.devices())[0]?.id).toBe('dev_1');
  await link.cancel('apv_1', 'done');
  expect(mgr.calls.find((c) => c.account === 'approver' && c.op === 'approvals.cancel')).toMatchObject({
    account: 'approver',
    op: 'approvals.cancel',
    input: { id: 'apv_1', reason: 'done' },
  });

  // kinds() returns manager kinds with pending ask annotation, and caches subsequent calls.
  const kinds = await s.kinds();
  expect(kinds?.find((k) => k.kind === 'discord')?.manages).toBe(true);
  expect(kinds?.find((k) => k.kind === 'signal')?.asked).toBe('pending');

  // Admin operations & permission guards.
  expect(await s.create('discord', 'New Acc', { token: 'x' })).toBe('acc_new1');
  await s.setEnabled('acc_cmd_1', false);
  expect(mgr.admins).toContainEqual({ do: 'update', account: 'acc_cmd_1', enabled: false });
  await s.renamed('acc_cmd_1', 'New Name');
  expect(mgr.admins).toContainEqual({ do: 'update', account: 'acc_cmd_1', label: 'New Name' });
  expect(await s.log('acc_cmd_1')).toContain('[manager] synced');
  await expect(s.remove('acc_ro_1', false)).rejects.toMatchObject({ status: 403 });
  await expect(s.setEnabled('acc_ro_1', true)).rejects.toMatchObject({ status: 403 });

  // Disconnect marks remote account offline and blocks created() with 503; reconnect brings it back online.
  const pDown = waitClientEvent((e) => e.t === 'connection' && !e.connected);
  mgr.allowWs = false;
  ws1.close();
  await pDown;
  expect(s.online('acc_cmd_1')).toBe(false);
  expect(store.account('acc_cmd_1')?.status).toBe('offline');
  await expect(s.created(store.account('acc_cmd_1')!, {})).rejects.toMatchObject({ status: 503 });

  // Mock client automatically reconnects once WS upgrades are allowed again -> ws2 opens -> online() returns true again.
  const pUp = waitClientEvent((e) => e.t === 'connection' && e.connected);
  mgr.allowWs = true;
  await Promise.all([mgr.waitSocket(2), pUp]);
  expect(s.online('acc_cmd_1')).toBe(true);
  expect(s.view().reachable).toBe(true);
});

function writeCrashingAdapter(rootDir: string, kind: string): void {
  const srcDir = join(rootDir, 'packages', `adapter-${kind}`, 'src');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'main.ts'),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.DITHER_ACCOUNT_DIR + '/spawns.log', '1\\n');\nprocess.exit(1);\n`,
  );
}

function makeObservedClock() {
  const clock = new FakeClock();
  const waiters: (() => void)[] = [];
  const orig = clock.setTimeout;
  clock.setTimeout = (fn, ms) => {
    const t = orig(fn, ms);
    for (const w of waiters.splice(0)) w();
    return t;
  };
  return {
    clock,
    waitScheduled: () => (clock.pending > 0 ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))),
  };
}

function spawnCount(dataDir: string, accountId: string): number {
  const p = join(dataDir, 'accounts', accountId, 'spawns.log');
  if (!existsSync(p)) return 0;
  return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).length;
}

test('Supervisor.stop cancels pending crash-restart timer and onRestart intercepts crash restarts', async () => {
  const kind = 'crash-probe';
  writeCrashingAdapter(dir, kind);

  const { clock, waitScheduled } = makeObservedClock();
  const restarted: string[] = [];
  const local = new Supervisor(store, {
    hubAdapterUrl: 'ws://127.0.0.1:1/adapter',
    dataDir: dir,
    repoRoot: dir,
    inproc: () => null,
    onFresh: () => {},
    onRestart: (id) => restarted.push(id),
    clock,
  });

  // 1. Crash schedules a backoff retry timer; stop() must cancel it and release the lock.
  store.createAccount({ id: 'acc_crash_stop', network: 'discord', label: 'Crash 1', color: '#5CC8FF', adapter: kind });
  const pScheduled1 = waitScheduled();
  local.start('acc_crash_stop');
  await pScheduled1;
  expect(spawnCount(dir, 'acc_crash_stop')).toBe(1);
  expect(clock.pending).toBe(1);

  await local.stop('acc_crash_stop');
  expect(clock.pending).toBe(0);
  expect(existsSync(join(dir, 'accounts', 'acc_crash_stop', 'extractor.lock'))).toBe(false);

  await clock.advance(120_000);
  expect(restarted).toEqual([]);
  expect(spawnCount(dir, 'acc_crash_stop')).toBe(1);

  // 2. When not stopped, the crash-restart timer routes through onRestart rather than respawning directly.
  store.createAccount({ id: 'acc_crash_hook', network: 'discord', label: 'Crash 2', color: '#FF8C61', adapter: kind });
  const pScheduled2 = waitScheduled();
  local.start('acc_crash_hook');
  await pScheduled2;
  expect(spawnCount(dir, 'acc_crash_hook')).toBe(1);
  expect(clock.pending).toBe(1);

  await clock.advance(1_000);
  expect(restarted).toEqual(['acc_crash_hook']);
  expect(spawnCount(dir, 'acc_crash_hook')).toBe(1);
  await local.stopAll();
});

test('RoutedSupervisor cancels pending local crash-restart timer on manager takeover and never spawns a duplicate local adapter', async () => {
  const kind = 'crash-takeover';
  writeCrashingAdapter(dir, kind);

  const { clock, waitScheduled } = makeObservedClock();
  const s = new RoutedSupervisor(
    store,
    {
      hubAdapterUrl: 'ws://127.0.0.1:1/adapter',
      dataDir: dir,
      repoRoot: dir,
      inproc: () => null,
      onFresh: () => {},
      clock,
    },
    { url: mgr.url, dataDir: dir, repoRoot: dir, firstListMs: 10, publicUrl: 'https://accounts.example.test' },
  );
  sup = s;

  const pConnected = waitClientEvent((e) => e.t === 'connection' && e.connected);
  await s.connect();
  await Promise.all([mgr.waitSocket(1), pConnected]);

  // Account starts locally and crashes, arming Supervisor's crash-restart backoff timer.
  store.createAccount({ id: 'acc_takeover', network: 'discord', label: 'Takeover', color: '#5CC8FF', adapter: kind });
  const pScheduled = waitScheduled();
  s.start('acc_takeover');
  await pScheduled;
  expect(spawnCount(dir, 'acc_takeover')).toBe(1);
  expect(clock.pending).toBe(1);

  // Manager takes over the account before the crash-restart timer fires.
  const pAcc = waitClientEvent((e) => e.t === 'accounts');
  mgr.push({ t: 'accounts', accounts: [makeAccount('acc_takeover', { kind: 'discord', online: false })] });
  await pAcc;

  expect(s.isRemote('acc_takeover')).toBe(true);
  expect(clock.pending).toBe(0);
  expect(existsSync(join(dir, 'accounts', 'acc_takeover', 'extractor.lock'))).toBe(false);

  // Advancing past all backoff delays must never respawn the local adapter.
  await clock.advance(120_000);
  expect(spawnCount(dir, 'acc_takeover')).toBe(1);

  // Calling RoutedSupervisor.start() on the taken-over account routes to the manager, not local spawn.
  s.start('acc_takeover');
  await mgr.waitAdmin((a) => a.do === 'update' && a.account === 'acc_takeover' && a.enabled === true);
  expect(spawnCount(dir, 'acc_takeover')).toBe(1);
});

test('inbound manager frames are validated and malformed entries are dropped without breaking valid events', async () => {
  const s = makeSupervisor();
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    const pConn = waitClientEvent((e) => e.t === 'connection' && e.connected);
    await s.connect();
    await Promise.all([mgr.waitSocket(1), pConn]);

    // Push a mix of malformed account frame + valid chat account frame.
    const validAcc = makeAccount('acc_val_1', { online: false });
    const pAcc = waitClientEvent((e) => e.t === 'accounts');
    mgr.push({ t: 'accounts', accounts: [{ id: '', kind: 'discord' }, validAcc] });
    await pAcc;
    expect(s.isRemote('acc_val_1')).toBe(true);

    // Push invalid chat event + valid chat events in one batch.
    const pFresh = waitFresh();
    mgr.push({
      t: 'events',
      account: 'acc_val_1',
      events: [
        { t: '' },
        { t: 'message', message: { nativeId: 'broken' } },
        { t: 'mail.ignored', id: 'm0' },
        { t: 'identity', identity: { nativeId: 'u_bob', displayName: 'Bob' } },
        { t: 'conversation', conversation: { nativeId: 'c_val', shape: 'direct', participants: ['u_bob'] } },
        { t: 'message', message: { nativeId: 'm_val', conversation: 'c_val', author: 'u_bob', ts: 1_700_000_000_000, body: 'Valid after invalid' }, live: true },
      ],
    });
    await pFresh;

    const row = store.db.query('SELECT body FROM message WHERE native_id = ?').get('m_val') as { body: string } | null;
    expect(row?.body).toBe('Valid after invalid');
    expect(warnings.some((w) => w.includes('invalid account frame'))).toBe(true);
    expect(warnings.some((w) => w.includes('invalid manager event'))).toBe(true);
    expect(warnings.some((w) => w.includes('invalid chat event'))).toBe(true);
  } finally {
    console.warn = realWarn;
  }
});
