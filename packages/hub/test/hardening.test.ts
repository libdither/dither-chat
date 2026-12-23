/**
 * What keeps the hub up and its data safe: names it answers to, where it fetches media from, which adapters it starts
 * and with what, secrets written whole, triage that survives a crash, migrations copied first, and the upkeep.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { readSecretFile, writeSecretFile } from '@dither-chat/protocol/secret-file';
import { hostAllowed, hostNames } from '../src/hosts.ts';
import { fetchPublicToFile } from '../src/fetchsafe.ts';
import { adapterEntry, adapterEnv } from '../src/supervisor.ts';
import { HubServer, mediaSigner, validAdapterName } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { NightlyBackup, pruneMediaCache, rotateAdapterLogs, tightenPermissions } from '../src/housekeeping.ts';
import { memTempDir } from './fixtures/memdir.ts';

// In memory: secret files, the server's token file, databases closed and opened again, the copy before a migration and
// the nightly copy all sync to disk, and on a busy disk each sync can take seconds (memdir.ts).
const dir = memTempDir('dither-hard-');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the names the hub answers to', () => {
  const names = hostNames({ DITHER_PUBLIC_URL: 'https://chat.example.net', DITHER_ALLOWED_HOSTS: 'hub.lan, other.example' }, 'box');

  test('IP literals, localhost, this machine, its MagicDNS name and the configured names', () => {
    for (const h of ['127.0.0.1:8460', '100.64.0.10:8460', '[::1]:8460', '[fd7a:115c:a1e0::4]', 'localhost:5173', 'app.localhost', 'box', 'box:8460', 'box.tail1234.ts.net', 'chat.example.net', 'CHAT.example.net.', 'hub.lan', 'other.example:443', null])
      expect(hostAllowed(h, names)).toBe(true);
  });

  test('a rebound domain is refused', () => {
    for (const h of ['evil.example', 'evil.example:8460', 'chat.example.net.evil.example', 'box.evil.example', 'other.tail1234.ts.net', 'a.box.tail1234.ts.net'])
      expect(hostAllowed(h, names)).toBe(false);
  });
});

describe('fetching media someone else named', () => {
  const lookup = async (h: string) => ({ 'cdn.example': ['203.0.113.5'], 'inside.example': ['10.0.0.8'], 'moves.example': ['203.0.113.9'] })[h] ?? [];
  const body = (n: number) => new Uint8Array(n).fill(7);
  const fake = (routes: Record<string, () => Response>, seen?: { url: string; headers: Headers; init: RequestInit }[]) =>
    (async (input: string | URL | Request, init: RequestInit = {}) => {
      const raw = String(input);
      const headers = new Headers(init.headers);
      seen?.push({ url: raw, headers, init });
      const u = new URL(raw);
      const host = headers.get('host');
      if (host) u.host = host;
      return routes[u.href]?.() ?? new Response('nope', { status: 404 });
    }) as typeof fetch;
  const file = (name: string) => join(dir, name);

  test('a public URL lands in the file whole, pinned to its resolved IP without proxy or cookies', async () => {
    const seen: { url: string; headers: Headers; init: RequestInit }[] = [];
    const r = await fetchPublicToFile('https://cdn.example/a.png', file('a'), {
      lookup,
      fetch: fake({ 'https://cdn.example/a.png': () => new Response(body(1000), { headers: { 'content-type': 'image/png' } }) }, seen),
    });
    expect(r).toEqual({ ok: true, mime: 'image/png', bytes: 1000 });
    expect(readFileSync(file('a')).length).toBe(1000);
    expect(statSync(file('a')).mode & 0o077).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://203.0.113.5/a.png');
    expect(seen[0].headers.get('host')).toBe('cdn.example');
    expect((seen[0].init as any).tls).toEqual({ serverName: 'cdn.example' });
    expect((seen[0].init as any).proxy).toBe(false);
    expect(seen[0].init.credentials).toBe('omit');
    expect(seen[0].init.redirect).toBe('manual');
  });

  test('DNS rebinding after lookup cannot redirect the fetch to a private address', async () => {
    let calls = 0;
    const flip = async () => (calls++ === 0 ? ['203.0.113.5'] : ['127.0.0.1']);
    const seen: { url: string; headers: Headers; init: RequestInit }[] = [];
    const r = await fetchPublicToFile('https://rebind.example/a.png', file('rebind'), {
      lookup: flip,
      fetch: fake({ 'https://rebind.example/a.png': () => new Response(body(16), { headers: { 'content-type': 'image/png' } }) }, seen),
    });
    expect(r).toEqual({ ok: true, mime: 'image/png', bytes: 16 });
    expect(calls).toBe(1);
    expect(seen[0].url).toBe('https://203.0.113.5/a.png');
    expect(seen[0].headers.get('host')).toBe('rebind.example');
  });

  test('loopback, the LAN, the tailnet and names that do not resolve are refused, before any request', async () => {
    let asked = 0;
    const counting = (async () => (asked++, new Response('x'))) as unknown as typeof fetch;
    for (const u of ['http://127.0.0.1:8460/api/accounts', 'http://[::1]/', 'http://10.1.2.3/', 'http://100.64.0.10/', 'http://169.254.169.254/latest', 'http://inside.example/', 'http://nowhere.example/', 'file:///etc/passwd', 'http://user:pw@cdn.example/'])
      expect((await fetchPublicToFile(u, file('b'), { lookup, fetch: counting })).ok).toBe(false);
    expect(asked).toBe(0);
    expect(existsSync(file('b'))).toBe(false);
  });

  test('a redirect is checked like the first address, and a malformed Location returns 502 instead of throwing', async () => {
    const routes = {
      'https://moves.example/x': () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8460/api/accounts' } }),
      'https://moves.example/y': () => new Response(null, { status: 301, headers: { location: '/z' } }),
      'https://moves.example/z': () => new Response(body(10), { headers: { 'content-type': 'image/gif' } }),
      'https://moves.example/bad-loc': () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
      'https://moves.example/bad-port': () => new Response(null, { status: 302, headers: { location: 'http://bad:port/x' } }),
    };
    expect(await fetchPublicToFile('https://moves.example/x', file('c'), { lookup, fetch: fake(routes) })).toMatchObject({ ok: false, status: 403 });
    expect(await fetchPublicToFile('https://moves.example/y', file('c'), { lookup, fetch: fake(routes) })).toMatchObject({ ok: true, bytes: 10 });
    expect(await fetchPublicToFile('https://moves.example/bad-loc', file('c-bad'), { lookup, fetch: fake(routes) })).toEqual({ ok: false, status: 502, error: 'bad redirect' });
    expect(await fetchPublicToFile('https://moves.example/bad-port', file('c-bad'), { lookup, fetch: fake(routes) })).toEqual({ ok: false, status: 502, error: 'bad redirect' });
  });

  test('past the size limit nothing is kept, declared or streamed', async () => {
    const declared = fake({ 'https://cdn.example/big': () => new Response(body(10), { headers: { 'content-length': '999999' } }) });
    expect(await fetchPublicToFile('https://cdn.example/big', file('d'), { lookup, fetch: declared, maxBytes: 100 })).toMatchObject({ ok: false, status: 413 });
    const streamed = fake({
      'https://cdn.example/stream': () =>
        new Response(new ReadableStream({ pull: (c) => c.enqueue(body(64)) }), { headers: { 'content-type': 'video/mp4' } }),
    });
    expect(await fetchPublicToFile('https://cdn.example/stream', file('d'), { lookup, fetch: streamed, maxBytes: 1000 })).toMatchObject({ ok: false, status: 413 });
    expect(readdirSync(dir).filter((f) => f.startsWith('d'))).toEqual([]);
  });
});

describe('adapters the hub starts', () => {
  test('a kind is a plain name, never a path', () => {
    for (const a of ['discord', 'matrix', 'chat-fake']) expect(validAdapterName(a)).toBe(true);
    for (const a of ['../x', 'x/../../y', 'Discord', '', 'a b', 'x'.repeat(40), 3]) expect(validAdapterName(a)).toBe(false);
    expect(adapterEntry(dir, 'x/../../../etc')).toBeNull();
  });

  test("dither-accounts' extractors come first, then DITHER_ADAPTERS_DIR, then this repo's copy", () => {
    const root = join(dir, 'repo');
    const mk = (p: string) => (mkdirSync(join(p, 'src'), { recursive: true }), writeFileSync(join(p, 'src', 'main.ts'), ''), join(p, 'src', 'main.ts'));
    const own = mk(join(root, 'packages', 'adapter-signal'));
    expect(adapterEntry(root, 'signal', {})).toBe(own);
    const sibling = mk(join(dir, 'dither-accounts', 'extractors', 'signal'));
    expect(adapterEntry(root, 'signal', {})).toBe(sibling);
    const custom = mk(join(dir, 'custom', 'signal'));
    expect(adapterEntry(root, 'signal', { DITHER_ADAPTERS_DIR: join(dir, 'custom') })).toBe(custom);
    expect(adapterEntry(root, 'matrix', {})).toBeNull();
  });

  test("the hub's own secrets stay out of an adapter's environment", () => {
    const env = adapterEnv({ PATH: '/bin', HOME: '/h', DITHER_TURN_SECRET: 'x', DITHER_NTFY_TOKEN: 'y', GITHUB_TOKEN: 'z', DITHER_DAVE_DIR: '/d', SOME_PASSWORD: 'p', DITHER_DATA: '/data' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', DITHER_DAVE_DIR: '/d', DITHER_DATA: '/data' });
  });
});

describe('secret.json', () => {
  const acct = join(dir, 'secret');
  mkdirSync(acct);
  const p = join(acct, 'secret.json');

  test('written whole, private, with the last good copy kept', () => {
    writeSecretFile(p, { a: 1 });
    writeSecretFile(p, { a: 2 });
    expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({ a: 2 });
    expect(JSON.parse(readFileSync(p + '.bak', 'utf8'))).toEqual({ a: 1 });
    expect(statSync(p).mode & 0o077).toBe(0);
    expect(readdirSync(acct).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  test('a torn file reads as the backup, and a missing one as {}', () => {
    writeFileSync(p, '{"a": 3, "storeKe');
    expect(readSecretFile(p)).toEqual({ a: 1 });
    // A torn file is not saved as the backup.
    writeSecretFile(p, { a: 4 });
    expect(JSON.parse(readFileSync(p + '.bak', 'utf8'))).toEqual({ a: 1 });
    expect(readSecretFile(p)).toEqual({ a: 4 });
    expect(readSecretFile(join(acct, 'none.json'))).toEqual({});
  });
});

describe('the store', () => {
  test('a database meeting a new schema is copied before it is migrated, and not again', () => {
    const d = join(dir, 'mig');
    mkdirSync(d);
    const path = join(d, 'hub.sqlite');
    new Store(path, mediaSigner('s')).db.close();
    expect(existsSync(join(d, 'backups'))).toBe(false);
    // As if opened by an older hub: its schema signature differs.
    const db = new Database(path);
    db.exec(`UPDATE meta SET value = 'old' WHERE key = 'schema_sig'`);
    db.close();
    new Store(path, mediaSigner('s')).db.close();
    const copies = readdirSync(join(d, 'backups'));
    expect(copies.length).toBe(1);
    expect(copies[0]).toMatch(/^pre-migrate-.*\.sqlite$/);
    new Store(path, mediaSigner('s')).db.close();
    expect(readdirSync(join(d, 'backups')).length).toBe(1);
  });

  test('no second copy before migrating when the deployer copied the database just before this start; two kept', () => {
    const d = join(dir, 'mig-fresh');
    mkdirSync(d);
    const path = join(d, 'hub.sqlite');
    new Store(path, mediaSigner('s')).db.close();
    const older = () => {
      const db = new Database(path);
      db.exec(`UPDATE meta SET value = 'old' WHERE key = 'schema_sig'`);
      db.close();
    };
    mkdirSync(join(d, 'backups'));
    const preDeploy = join(d, 'backups', 'pre-deploy.sqlite');
    writeFileSync(preDeploy, 'copied by the deployer');
    older();
    new Store(path, mediaSigner('s')).db.close();
    expect(readdirSync(join(d, 'backups'))).toEqual(['pre-deploy.sqlite']);
    // A pre-deploy copy from hours ago is not this start's: the hub copies it itself, and keeps the newest two.
    const hoursAgo = new Date(Date.now() - 6 * 3_600_000);
    utimesSync(preDeploy, hoursAgo, hoursAgo);
    for (let i = 0; i < 3; i++) {
      older();
      new Store(path, mediaSigner('s')).db.close();
    }
    expect(readdirSync(join(d, 'backups')).filter((f) => /^pre-migrate-.*\.sqlite$/.test(f))).toHaveLength(2);
  });

  test('stars set before stars left the app are cleared once, the column kept; a star sent since is ignored', () => {
    const d = join(dir, 'stars');
    mkdirSync(d);
    const path = join(d, 'hub.sqlite');
    let s = new Store(path, mediaSigner('s'));
    const acc = s.createAccount({ network: 'signal', label: 'a', color: '#000', adapter: 'signal' });
    s.ingest(acc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann' } });
    const pid = s.ensurePerson(s.one<{ id: string }>(`SELECT id FROM identity WHERE native_id = 'ann'`)!.id);
    s.db.close();
    // As if an older hub starred her and never cleared anything.
    const db = new Database(path);
    db.exec(`UPDATE person SET starred = 1; DELETE FROM meta WHERE key = 'stars_cleared'; UPDATE meta SET value = 'old' WHERE key = 'schema_sig'`);
    db.close();
    s = new Store(path, mediaSigner('s'));
    expect(s.one<{ starred: number }>('SELECT starred FROM person WHERE id = ?', pid)!.starred).toBe(0);
    expect(readdirSync(join(d, 'backups')).length).toBe(1);
    // Once: a star written later (by hand, say) is not cleared on the next start.
    s.db.exec('UPDATE person SET starred = 1');
    s.db.close();
    s = new Store(path, mediaSigner('s'));
    expect(s.one<{ starred: number }>('SELECT starred FROM person WHERE id = ?', pid)!.starred).toBe(1);
    expect(s.personView(s.one('SELECT * FROM person WHERE id = ?', pid)!).starred).toBe(false);
    s.db.exec('UPDATE person SET starred = 0');
    // An old client's PATCH still works, and its star is ignored.
    s.updatePerson(pid, { name: 'Ann B.', starred: true } as { name: string });
    expect(s.one<{ starred: number; name: string }>('SELECT starred, name FROM person WHERE id = ?', pid)).toEqual({ starred: 0, name: 'Ann B.' });
    s.db.close();
  });

  describe('triage', () => {
    let store: Store;
    let acc: AccountRow;
    const msg = (conv: string, id: string, author: string, ts: number) => {
      store.ingest(acc, { t: 'message', message: { nativeId: id, conversation: conv, author, body: 'hi', ts }, live: true });
      return store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', id)!.id;
    };
    beforeAll(() => {
      store = new Store(':memory:', mediaSigner('s'));
      acc = store.createAccount({ network: 'discord', label: 'a', color: '#000', adapter: 'discord' });
      store.ingest(acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send'] });
      store.ingest(acc, { t: 'identity', identity: { nativeId: 'me', displayName: 'me', isSelf: true } } as any);
      for (const c of ['busy', 'mine']) store.ingest(acc, { t: 'conversation', conversation: { nativeId: c, shape: 'group', name: c } });
    });

    test('what a crash left undecided comes back in order; what is too old to notify is let go', () => {
      const [a, b, c] = ['p1', 'p2', 'p3'].map((n, i) => msg('busy', n, 'someone', 1000 + i));
      store.db.query('UPDATE triage_pending SET at = CASE WHEN message_id = ? THEN 1000 ELSE 50000 END').run(a);
      store.triageDone(c);
      expect(store.takePendingTriage(10_000)).toEqual([b]);
      expect(store.takePendingTriage(0)).toEqual([b]);
    });

    test('only rows nobody learns from are let go: old, below the list or silent, in a place you never wrote, never marked', () => {
      const old = 1_000;
      const now = old + 100 * 86_400_000;
      const t = (id: string, decision: P.TriageDecision) => store.setTriage(id, { decision, score: 0.1, reasons: [], decidedBy: 'rules' });
      const ids = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9'].map((n, i) => msg('busy', n, 'someone', 2000 + i));
      const [below, silent, listed, conversation, alert, less, alerted, voted, explored] = ids;
      const mine = msg('mine', 'm1', 'someone', 3000);
      msg('mine', 'm2', 'me', 3001);
      const recent = msg('busy', 'r1', 'someone', 4000);
      t(below, 'drop');
      t(silent, 'silent');
      // On the list or above: kept, what you did after it is learned from.
      t(listed, 'digest');
      t(conversation, 'quiet');
      t(alert, 'push');
      // Your marks, of either kind.
      t(less, 'drop');
      store.triageMark(less, { less: true }, old);
      t(alerted, 'drop');
      store.triageMark(alerted, { alert: true }, old);
      // From before the tiers: a vote, and a row exploration changed.
      t(voted, 'drop');
      store.db.query(`UPDATE triage SET feedback = 'push', feedback_at = ? WHERE message_id = ?`).run(old, voted);
      t(explored, 'drop');
      store.db.query(`UPDATE triage SET explore = 'up' WHERE message_id = ?`).run(explored);
      t(mine, 'drop');
      t(recent, 'drop');
      store.db.query('UPDATE triage SET created_at = ? WHERE message_id != ?').run(old, recent);
      store.db.query('UPDATE triage SET created_at = ? WHERE message_id = ?').run(now - 86_400_000, recent);
      expect(store.pruneTriage(now, 90)).toBe(2);
      const left = new Set((store.db.query('SELECT message_id FROM triage').all() as { message_id: string }[]).map((r) => r.message_id));
      expect(left.has(below) || left.has(silent)).toBe(false);
      for (const id of [listed, conversation, alert, less, alerted, voted, explored, mine, recent]) expect(left.has(id)).toBe(true);
      // A mark taken back leaves nothing to learn from: the row goes with the next pass.
      store.triageMark(less, { less: false }, now);
      expect(store.one<{ marked_at: number | null }>('SELECT marked_at FROM triage WHERE message_id = ?', less)!.marked_at).toBeNull();
      expect(store.pruneTriage(now, 90)).toBe(1);
      expect(store.one('SELECT 1 FROM triage WHERE message_id = ?', less)).toBeNull();
    });

    test('the prune walks triage by age, not every row below the list', () => {
      const q = store.db.prepare('EXPLAIN QUERY PLAN ' + Store.pruneTriageSql('SELECT NULL WHERE 0'));
      const plan = (q.all(0, 5000) as { detail: string }[]).map((r) => r.detail);
      q.finalize();
      expect(plan.some((d) => /SEARCH t USING INDEX triage_created \(created_at<\?\)/.test(d))).toBe(true);
      expect(plan.some((d) => d.includes('triage_tier_score'))).toBe(false);
    });

    test('marks: each key given is set, null takes it back, the others stay', () => {
      const id = msg('busy', 'k1', 'someone', 5000);
      store.setTriage(id, { decision: 'quiet', score: 0.4, reasons: [], decidedBy: 'rules' });
      const row = () => store.one<{ alert_mark: number | null; less_mark: number | null; marked_at: number | null }>('SELECT alert_mark, less_mark, marked_at FROM triage WHERE message_id = ?', id)!;
      store.triageMark(id, { alert: true }, 10);
      expect(row()).toEqual({ alert_mark: 1, less_mark: null, marked_at: 10 });
      store.triageMark(id, { less: true }, 20);
      expect(row()).toEqual({ alert_mark: 1, less_mark: 1, marked_at: 20 });
      store.triageMark(id, { alert: false }, 30);
      expect(row()).toEqual({ alert_mark: 0, less_mark: 1, marked_at: 30 });
      // The app reads them with the decision.
      expect(store.messageViews([store.one('SELECT * FROM message WHERE id = ?', id)!])[0].triage).toMatchObject({ decision: 'quiet', score: 0.4, marks: { alert: false, less: true } });
      store.triageMark(id, { alert: null }, 40);
      expect(row()).toEqual({ alert_mark: null, less_mark: 1, marked_at: 40 });
      store.triageMark(id, { less: false }, 50);
      expect(row()).toEqual({ alert_mark: null, less_mark: null, marked_at: null });
      // A decision made again keeps the marks; a message triage never decided on has nothing to mark.
      store.triageMark(id, { alert: true }, 60);
      store.setTriage(id, { decision: 'push', score: 0.5, reasons: [], decidedBy: 'learned' });
      expect(row()).toMatchObject({ alert_mark: 1, marked_at: 60 });
      store.triageMark(msg('busy', 'k2', 'someone', 5001), { alert: true }, 70);
      expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM triage WHERE marked_at = 70')!.n).toBe(0);
    });
  });
});

describe('the server', () => {
  let port = 0;
  let url = '';
  let hub: HubServer;
  let store: Store;
  /** What the next send's command does: answer, or fail with this error. */
  let answer: 'ok' | Error = 'ok';
  const sent: unknown[] = [];

  beforeAll(() => {
    store = new Store(':memory:', mediaSigner('s'));
    const sup = {
      authorize: () => null,
      online: () => true,
      command: async (_id: string, c: any) => {
        sent.push(c);
        if (answer !== 'ok') throw answer;
        return { nativeId: 'n' };
      },
      created: async () => {},
    } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: join(dir, 'srv'), webDist: dir, open: true, secret: 's' });
    port = hub.start().port!;
    url = `http://127.0.0.1:${port}`;
    const acc = store.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    store.ingest(acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send'] });
    store.ingest(acc, { t: 'status', status: 'online' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c', shape: 'group', name: 'c' } });
  });
  afterAll(() => hub.stop());

  test('a request under a name the hub does not have gets nothing', async () => {
    expect((await fetch(`${url}/api/health`)).status).toBe(200);
    const rebound = await fetch(`${url}/api/accounts`, { headers: { host: `evil.example:${port}` } });
    expect(rebound.status).toBe(421);
    expect(await rebound.text()).not.toContain('acc_');
  });

  test('an account cannot name an adapter outside the adapters', async () => {
    const res = await fetch(`${url}/api/accounts`, { method: 'POST', body: JSON.stringify({ network: 'discord', adapter: '../../../tmp/x' }) });
    expect(res.status).toBe(400);
    expect(store.accounts().length).toBe(1);
  });

  /** A conversation of its own for each test: an earlier test's send in doubt holds up the ones behind it (sendqueue.ts). */
  const convOf = (nativeId: string) => {
    const acc = store.accounts()[0];
    store.ingest(acc, { t: 'conversation', conversation: { nativeId, shape: 'group', name: nativeId } });
    return store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = ?`, nativeId)!.id;
  };

  test('a send whose answer never came is not sent again by a retry', async () => {
    const conv = convOf('c-lost');
    const send = () => fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify({ body: 'once', clientId: 'tmp-1' }) });
    answer = new Error('adapter timed out on send');
    const first = await send();
    expect(first.status).toBe(504);
    expect((await first.json()).unknown).toBe(true);
    answer = 'ok';
    const retry = await send();
    expect(retry.status).toBe(504);
    expect(sent.filter((c: any) => c.body === 'once').length).toBe(1);
  });

  // As the accounts manager's client and the manager fail a call (dither-accounts client CallFailed: a code and a
  // message): each may have been carried out.
  const lost = (code: string, message: string) => Object.assign(new Error(message), { code });
  const inDoubt: [string, Error][] = [
    ["the manager's client gave up waiting (its call timer)", lost('timeout', 'the manager did not answer')],
    ['the connection to the manager dropped mid-call', lost('unsure', 'the connection to the manager dropped while this was under way: it may or may not have gone through, and it was not sent again')],
    ["the manager's client was closed with the call waiting", lost('offline', 'closed')],
    ['the manager gave up on the account', lost('timeout', 'no answer to send in 120 s')],
    ["the account's connection was lost while it had the call", lost('offline', 'the account was lost while it had this call (closed): it may or may not have happened, and it was not sent again')],
    ['an adapter of the hub dropped mid-send', new Error('adapter disconnected mid-command')],
  ];
  for (const [n, [what, err]] of inDoubt.entries()) {
    test(`in doubt when ${what}: 504 unsure, a repeat under the same clientId is not sent again, Send again is`, async () => {
      const conv = convOf(`c-doubt${n}`);
      const body = `doubt ${what}`;
      const send = (clientId: string) => fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify({ body, clientId }) });
      answer = err;
      const first = await send(`tmp-doubt${n}`);
      expect(first.status).toBe(504);
      expect(await first.json()).toMatchObject({ unknown: true, code: 'unsure' } satisfies Partial<P.SendUnsure>);
      answer = 'ok';
      const repeat = await send(`tmp-doubt${n}`);
      expect(repeat.status).toBe(504);
      expect((await repeat.json()).code).toBe('unsure');
      expect(sent.filter((c: any) => c.body === body).length).toBe(1);
      // A new send waits behind the one in doubt (the chat's order): the hub has it, nothing goes.
      const behind = await send(`tmp-doubt${n}-next`);
      expect(behind.status).toBe(202);
      expect(sent.filter((c: any) => c.body === body).length).toBe(1);
      // Send again is the person's call: the same row goes, then the one behind it.
      const again = await fetch(`${url}/api/sends/tmp-doubt${n}`, { method: 'POST', body: JSON.stringify({ action: 'send' }) });
      expect(again.status).toBe(200);
      await hub.queue.settled(`tmp-doubt${n}-next`);
      expect(hub.queue.get(`tmp-doubt${n}`)!.state).toBe('sent');
      expect(hub.queue.get(`tmp-doubt${n}-next`)!.state).toBe('sent');
      expect(sent.filter((c: any) => c.body === body).length).toBe(3);
    });
  }

  test('a refusal is not in doubt; a repeat of its clientId is answered with the refusal, and Try again sends it', async () => {
    const conv = convOf('c-refused');
    const send = () => fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify({ body: 'refused first', clientId: 'tmp-refused' }) });
    answer = lost('offline', 'the account is not connected');
    const first = await send();
    expect(first.status).toBe(500);
    answer = 'ok';
    // Never again by itself: an error the hub cannot read may hide one that went out.
    expect((await send()).status).toBe(500);
    expect(sent.filter((c: any) => c.body === 'refused first').length).toBe(1);
    expect((await fetch(`${url}/api/sends/tmp-refused`, { method: 'POST', body: JSON.stringify({ action: 'send' }) })).status).toBe(200);
    await hub.queue.settled('tmp-refused');
    expect(hub.queue.get('tmp-refused')!.state).toBe('sent');
    expect(sent.filter((c: any) => c.body === 'refused first').length).toBe(2);
  });

  test('without a clientId, a send in doubt still answers 504 unsure (the hub made it an id)', async () => {
    const conv = convOf('c-noid');
    answer = lost('timeout', 'the manager did not answer');
    const res = await fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify({ body: 'no id' }) });
    answer = 'ok';
    expect(res.status).toBe(504);
    expect((await res.json()).code).toBe('unsure');
  });

  test('media from a private address is refused, and forged or unequal-length signatures return 403', async () => {
    const path = mediaSigner('s')(`http://127.0.0.1:${port}/api/accounts`, null)!;
    expect((await fetch(`${url}${path}`)).status).toBe(403);
    const b64 = Buffer.from('https://cdn.example/a.png').toString('base64url');
    expect((await fetch(`${url}/media/short/${b64}`)).status).toBe(403);
    expect((await fetch(`${url}/media/0123456789abcdef012345/${b64}`)).status).toBe(403);
    expect((await fetch(`${url}/media/0000000000000000/${b64}`)).status).toBe(403);
  });

  let mergeRun = 0;
  test('Store.mergePersons and POST /api/persons/merge reject merging is_self as from and invalid payloads', async () => {
    const tag = ++mergeRun;
    const acc = store.accounts()[0];
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me-merge', displayName: 'Me', isSelf: true } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: `ann-merge-${tag}`, displayName: 'Ann' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: `ben-merge-${tag}`, displayName: 'Ben' } });
    const selfPid = store.one<{ id: string }>('SELECT id FROM person WHERE is_self = 1')!.id;
    const annPid = store.ensurePerson(store.one<{ id: string }>('SELECT id FROM identity WHERE native_id = ?', `ann-merge-${tag}`)!.id);
    const benPid = store.ensurePerson(store.one<{ id: string }>('SELECT id FROM identity WHERE native_id = ?', `ben-merge-${tag}`)!.id);

    expect(() => store.mergePersons(annPid, selfPid)).toThrow();
    expect(store.one<{ is_self: number }>('SELECT is_self FROM person WHERE id = ?', selfPid)).toEqual({ is_self: 1 });

    const merge = (body: unknown) => fetch(`${url}/api/persons/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await merge({ into: annPid, from: selfPid })).status).toBe(409);
    expect(store.one<{ is_self: number }>('SELECT is_self FROM person WHERE id = ?', selfPid)).toEqual({ is_self: 1 });
    expect((await merge({})).status).toBe(400);
    expect((await merge({ into: annPid, from: annPid })).status).toBe(400);
    expect((await merge({ into: 'per_missing', from: annPid })).status).toBe(404);
    expect((await merge({ into: annPid, from: 'per_missing' })).status).toBe(404);
    expect((await merge({ into: annPid, from: benPid })).status).toBe(200);
    expect(store.one('SELECT 1 FROM person WHERE id = ?', benPid)).toBeNull();
  });
});

describe('upkeep', () => {
  test("files other users could read are closed to them", () => {
    const d = join(dir, 'perm');
    mkdirSync(join(d, 'backups'), { recursive: true });
    writeFileSync(join(d, 'hub.sqlite'), '');
    writeFileSync(join(d, 'backups', 'old.sqlite'), '');
    chmodSync(join(d, 'hub.sqlite'), 0o644);
    chmodSync(join(d, 'backups', 'old.sqlite'), 0o644);
    chmodSync(join(d, 'backups'), 0o755);
    expect(tightenPermissions(d).length).toBe(4);
    for (const p of ['hub.sqlite', 'backups', 'backups/old.sqlite']) expect(statSync(join(d, p)).mode & 0o077).toBe(0);
    expect(tightenPermissions(d)).toEqual([]);
  });

  test('the media cache keeps the most recently shown files under its size', () => {
    const d = join(dir, 'media');
    mkdirSync(d);
    const now = Date.now();
    for (const [n, age] of [['a', 3], ['b', 2], ['c', 1]] as const) {
      writeFileSync(join(d, n), new Uint8Array(100));
      writeFileSync(join(d, n + '.mime'), 'image/png');
      const t = new Date(now - age * 3_600_000);
      utimesSync(join(d, n), t, t);
    }
    writeFileSync(join(d, 'x.123.tmp'), 'part');
    utimesSync(join(d, 'x.123.tmp'), new Date(now - 7_200_000), new Date(now - 7_200_000));
    expect(pruneMediaCache(d, 250, now)).toEqual({ removed: 2, bytes: 200 });
    expect(readdirSync(d).sort()).toEqual(['b', 'b.mime', 'c', 'c.mime']);
  });

  test('nightly copies: when due, the newest kept, a copy you made never touched', async () => {
    const d = join(dir, 'nightly');
    mkdirSync(join(d, 'backups'), { recursive: true });
    writeFileSync(join(d, 'backups', 'hub-before-x.sqlite'), 'mine');
    let now = new Date(2026, 10, 6, 4, 5).getTime();
    const b = new NightlyBackup({ dataDir: d, db: 'unused', hour: 4, keep: 2, now: () => now, copy: async (_from, to) => writeFileSync(to, String(now)) });
    expect(b.due()).toBe(true);
    for (let day = 0; day < 4; day++) {
      expect(await b.tick()).not.toBeNull();
      // Same night: not again.
      expect(await b.tick()).toBeNull();
      now += 86_400_000;
    }
    // Two days down: the first tick after, whatever the hour.
    now += 2 * 86_400_000 + 5 * 3_600_000;
    expect(await b.tick()).not.toBeNull();
    expect(b.list().length).toBe(2);
    expect(existsSync(join(d, 'backups', 'hub-before-x.sqlite'))).toBe(true);
    expect(readdirSync(join(d, 'backups')).some((f) => f.endsWith('.part'))).toBe(false);
  });

  test('a real copy of a live database', async () => {
    const d = join(dir, 'real');
    mkdirSync(d);
    const s = new Store(join(d, 'hub.sqlite'), mediaSigner('s'));
    s.db.exec(`INSERT INTO meta (key, value) VALUES ('probe', 'yes')`);
    const to = await new NightlyBackup({ dataDir: d, db: join(d, 'hub.sqlite') }).tick(true);
    s.db.close();
    expect(to).not.toBeNull();
    const copy = new Database(to!, { readonly: true });
    expect((copy.query(`SELECT value FROM meta WHERE key = 'probe'`).get() as { value: string }).value).toBe('yes');
    copy.close();
    expect(statSync(to!).mode & 0o077).toBe(0);
  });

  test('a nightly copy keeps message_fts intact after deletions and rebuilds drifted FTS entries', async () => {
    const d = join(dir, 'fts-backup');
    mkdirSync(d);
    const s = new Store(join(d, 'hub.sqlite'), mediaSigner('s'));
    const acc = s.createAccount({ network: 'matrix', label: 'm', color: '#000', adapter: 'matrix' });
    s.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group', name: 'Room' } });
    s.ingest(acc, { t: 'message', message: { nativeId: 'm1', conversation: 'room', author: 'ann', ts: 1_700_000_001_000, body: 'deleted alpha token' } });
    s.ingest(acc, { t: 'message', message: { nativeId: 'm2', conversation: 'room', author: 'ann', ts: 1_700_000_002_000, body: 'kept beta token' } });
    s.ingest(acc, { t: 'message', message: { nativeId: 'm3', conversation: 'room', author: 'ann', ts: 1_700_000_003_000, body: 'kept gamma token' } });
    s.db.exec(`DELETE FROM message WHERE native_id = 'm1'`);
    // Simulate drifted FTS state (as from compacted message.rowid) to prove vacuumInto rebuilds message_fts in the copy.
    s.db.exec(`INSERT INTO message_fts(message_fts) VALUES ('delete-all')`);
    const to = await new NightlyBackup({ dataDir: d, db: join(d, 'hub.sqlite') }).tick(true);
    s.db.close();
    expect(to).not.toBeNull();
    const copy = new Database(to!);
    try {
      expect(() => copy.exec(`INSERT INTO message_fts(message_fts) VALUES ('integrity-check')`)).not.toThrow();
      const hits = (q: string) =>
        (copy.query(`SELECT m.native_id FROM message_fts JOIN message m ON m.rowid = message_fts.rowid WHERE message_fts MATCH ? ORDER BY m.native_id`).all(q) as { native_id: string }[]).map((r) => r.native_id);
      expect(hits('alpha')).toEqual([]);
      expect(hits('beta')).toEqual(['m2']);
      expect(hits('gamma')).toEqual(['m3']);
      expect(hits('token')).toEqual(['m2', 'm3']);
    } finally {
      copy.close();
    }
  });

  test('an adapter log past its size is rotated', () => {
    const d = join(dir, 'accounts', 'acc_1');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'adapter.log'), 'x'.repeat(2000));
    expect(rotateAdapterLogs(join(dir, 'accounts'), 1000)).toBe(1);
    expect(existsSync(join(d, 'adapter.log'))).toBe(false);
    expect(existsSync(join(d, 'adapter.log.1'))).toBe(true);
  });
});

describe('the protocol version an adapter speaks', () => {
  test('another version is flagged and stays flagged until a matching hello; none at all is taken as it is', async () => {
    const { PROTOCOL_VERSION } = await import('@dither-chat/protocol');
    const store = new Store(':memory:', mediaSigner('s'));
    const acc = store.createAccount({ network: 'matrix', label: 'm', color: '#000', adapter: 'matrix' });
    const attention = () => store.account(acc.id)!.attention;
    store.ingest(acc, { t: 'hello', network: 'matrix', version: '1', capabilities: [] });
    store.ingest(acc, { t: 'status', status: 'online' });
    expect(attention()).toBeNull();
    store.ingest(acc, { t: 'hello', network: 'matrix', version: '1', capabilities: [], protocol: PROTOCOL_VERSION + 1 });
    expect(JSON.parse(attention()!).message).toContain('update this hub');
    store.ingest(acc, { t: 'status', status: 'online' });
    expect(JSON.parse(attention()!).message).toContain(`protocol ${PROTOCOL_VERSION + 1}`);
    store.ingest(acc, { t: 'hello', network: 'matrix', version: '1', capabilities: [], protocol: PROTOCOL_VERSION });
    expect(attention()).toBeNull();
  });
});
