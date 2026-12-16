/**
 * The hub over real sockets: TLS, the plaintext side listener, and who gets refused.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ATTACHMENT_LIMITS, MAX_RAW_UPLOAD, MAX_UPLOAD, UPLOAD_CHUNK } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { HubServer, isTailnet, mediaSigner, sameOrigin } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-srv-'));
let port = 0;
/** The plain HTTP side listener beside TLS. */
let plain = 0;
let server: HubServer;
let store: Store;

beforeAll(() => {
  Bun.spawnSync(['sh', resolve(import.meta.dir, '../../../scripts/tls-init.sh'), dir, 'hub.test.example'], { stdout: 'ignore' });
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  const sup = { authorize: () => null, online: () => false } as any;
  server = new HubServer(store, sup, new Triage(store), {
    port: 0,
    plainPort: 0,
    hostname: '127.0.0.1',
    dataDir: dir,
    webDist: dir,
    open: true,
    secret: 's',
    tls: { cert: join(dir, 'tls/server.crt'), key: join(dir, 'tls/server.key'), ca: join(dir, 'tls/ca.crt') },
  });
  port = server.start().port!;
  plain = server.plain!.port!;
});

afterAll(() => {
  server.stop();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const ca = () => Bun.file(join(dir, 'tls/ca.crt')).text();

// Bun's TLS client cannot evaluate name constraints, so chain checks go through openssl and the rest skip them.
const tls = { rejectUnauthorized: false };

test('HTTPS verifies against the private CA and only against it', async () => {
  // Async: the server under test runs on this very event loop.
  const handshake = async (...args: string[]) => {
    const p = Bun.spawn(['openssl', 's_client', '-connect', `127.0.0.1:${port}`, '-verify_hostname', 'hub.test.example', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    return new Response(p.stdout).text();
  };
  expect(await handshake('-CAfile', join(dir, 'tls/ca.crt'))).toContain('Verify return code: 0 (ok)');
  expect(await handshake('-no-CAfile', '-no-CApath')).not.toContain('Verify return code: 0 (ok)');
  expect((await fetch(`https://127.0.0.1:${port}/api/health`, { tls })).status).toBe(200);
});

test('key files are private', async () => {
  for (const f of ['ca.key', 'server.key']) expect((await Bun.file(join(dir, 'tls', f)).stat()).mode & 0o077).toBe(0);
});

test('the plain listener serves the CA and sends everything else to HTTPS', async () => {
  const crt = await fetch(`http://127.0.0.1:${plain}/ca.crt`);
  expect(await crt.text()).toBe(await ca());
  const page = await fetch(`http://127.0.0.1:${plain}/trust`);
  expect(await page.text()).toContain('fingerprint');
  const res = await fetch(`http://127.0.0.1:${plain}/api/bootstrap?x=1`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  expect(res.headers.get('location')).toBe(`https://127.0.0.1:${port}/api/bootstrap?x=1`);
});

test('the adapter socket still works in plaintext from this machine', async () => {
  const res = await fetch(`http://127.0.0.1:${plain}/adapter?account=a&token=t`);
  expect(res.status).toBe(401); // reached the token check
});

test('other sites cannot drive the hub', async () => {
  const opts = { method: 'POST', body: '{}', tls };
  const res = await fetch(`https://127.0.0.1:${port}/api/persons/merge`, { ...opts, headers: { origin: 'https://evil.example' } });
  expect(res.status).toBe(403);
  const mk = (origin: string | null, host: string) => new Request('https://x/', { headers: { host, ...(origin ? { origin } : {}) } });
  expect(sameOrigin(mk('https://hub:8460', 'hub:8460'))).toBe(true);
  // No Origin is no browser's write: refused (docs/login.md "Cross-site requests"); programs send the service token.
  expect(sameOrigin(mk(null, 'hub:8460'))).toBe(false);
  expect(sameOrigin(mk('https://hub:1', 'hub:8460'))).toBe(false);
  expect(sameOrigin(mk('null', 'hub:8460'))).toBe(false);
});

test('a missing hashed asset is a 404, not the app shell', async () => {
  const res = await fetch(`https://127.0.0.1:${port}/assets/gone.js`, { tls });
  expect(res.status).toBe(404);
});

test('tailnet ranges', () => {
  expect(isTailnet('100.64.0.20')).toBe(true);
  expect(isTailnet('fd7a:115c:a1e0::20')).toBe(true);
  expect(isTailnet('192.168.68.57')).toBe(false);
  expect(isTailnet('100.128.0.1')).toBe(false);
});

test('sidebar arrangement persists, field by field', () => {
  store.patchPlacePrefs([{ kind: 'space', id: 's1', position: 2 }]);
  store.patchPlacePrefs([{ kind: 'space', id: 's1', pinned: true }, { kind: 'conversation', id: 'c1', hidden: true, railed: true }]);
  const reopened = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  const prefs = reopened.bootstrap().placePrefs;
  reopened.db.close();
  expect(prefs.find((p) => p.id === 's1')).toEqual({ kind: 'space', id: 's1', position: 2, pinned: true, hidden: false, open: false, railed: false });
  expect(prefs.find((p) => p.id === 'c1')).toMatchObject({ hidden: true, railed: true, position: null });
  store.patchPlacePrefs([{ kind: 'space', id: 's1', position: null }]);
  expect(store.placePrefs().find((p) => p.id === 's1')?.position).toBeNull();
  expect(store.flush().some((e) => e.t === 'placePrefs')).toBe(true);
});

test('deleting a folder forgets its arrangement', () => {
  store.setFolders([{ id: 'f1', name: 'F', icon: null, color: null, items: [] }]);
  store.patchPlacePrefs([{ kind: 'folder', id: 'f1', open: true }]);
  store.setFolders([]);
  expect(store.placePrefs().some((p) => p.id === 'f1')).toBe(false);
});

describe('starting a direct conversation', () => {
  const sent: any[] = [];
  let answer: (c: any) => unknown = () => ({});
  let online = true;
  let p3 = 0;
  let hub: HubServer;
  let acc: AccountRow;
  let bare: AccountRow;
  const open = (body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${p3}/api/directs`, { method: 'POST', body: JSON.stringify(body), headers });
  beforeAll(() => {
    const sup = { authorize: () => null, online: () => online, command: async (id: string, c: any) => (sent.push([id, c]), answer(c)) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
    p3 = hub.start().port!;
    acc = store.createAccount({ network: 'matrix', label: 'mx', color: '#000', adapter: 'matrix' });
    bare = store.createAccount({ network: 'matrix', label: 'old', color: '#111', adapter: 'matrix' });
    store.ingest(acc, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send', 'openDirect'] });
    store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: '@me:x.org', isSelf: true } });
    store.ingest(bare, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send'] });
  });
  afterAll(() => hub.stop());

  test('the adapter is asked, and its conversation comes back with a person on the other end', async () => {
    answer = () => {
      store.ingest(store.account(acc.id)!, { t: 'conversation', conversation: { nativeId: '!new:x.org', shape: 'direct', participants: ['@me:x.org', '@ann:x.org'] } });
      return { conversation: '!new:x.org', existed: false };
    };
    const res = await open({ accountId: acc.id, peer: ' @ann:x.org ' });
    expect(res.status).toBe(200);
    const r = (await res.json()) as any;
    expect(sent.at(-1)).toEqual([acc.id, { t: 'openDirect', peer: '@ann:x.org' }]);
    expect(r).toMatchObject({ existed: false, startsAtFirstSend: false, conversation: { shape: 'direct', nativeId: '!new:x.org' } });
    expect(r.conversation.peerPersonId).toBeTruthy();
    expect(r.conversation.lastMessageAt).toBeGreaterThan(0); // sorts as recent with no message yet
  });
  test('what cannot work is refused before any adapter hears of it', async () => {
    const asked = sent.length;
    expect((await open({ accountId: 'nope', peer: '@a:x.org' })).status).toBe(404);
    expect((await open({ accountId: bare.id, peer: '@a:x.org' })).status).toBe(409);
    expect((await open({ accountId: acc.id, peer: 'not an address' })).status).toBe(400);
    expect((await open({ accountId: acc.id, peer: '@me:x.org' })).status).toBe(400);
    online = false;
    expect((await open({ accountId: acc.id, peer: '@a:x.org' })).status).toBe(409);
    online = true;
    expect((await open({ accountId: acc.id, peer: '@a:x.org' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(sent.length).toBe(asked);
  });
  test("the network's refusal reaches the person who asked", async () => {
    answer = () => {
      throw new Error('There is no Matrix user @a:x.org');
    };
    const res = await open({ accountId: acc.id, peer: '@a:x.org' });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toContain('no Matrix user');
  });
});

describe('what a reply from outside the composer may do', () => {
  const sent: any[] = [];
  let p4 = 0;
  let hub: HubServer;
  let mx: AccountRow;
  const send = (cnv: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${p4}/api/conversations/${hubId('cnv', 'matrix', cnv)}/send`, { method: 'POST', body: JSON.stringify(body), headers });
  beforeAll(() => {
    const sup = { authorize: () => null, online: () => true, command: async (_: string, c: any) => (sent.push(c), { nativeId: 'x' }) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
    p4 = hub.start().port!;
    mx = store.createAccount({ network: 'matrix', label: 'mxr', color: '#000', adapter: 'matrix' });
    store.ingest(mx, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send'] });
    store.ingest(mx, { t: 'status', status: 'online', self: { nativeId: '@r:x.org', isSelf: true } });
    store.ingest(mx, { t: 'conversation', conversation: { nativeId: '!plain:x.org', shape: 'direct', participants: ['@r:x.org', '@ann:x.org'] } });
    store.ingest(mx, { t: 'conversation', conversation: { nativeId: '!group:x.org', shape: 'group', name: 'g' } });
    store.ingest(mx, { t: 'conversation', conversation: { nativeId: '!secret:x.org', shape: 'group', name: 's', encrypted: true } });
    store.ingest(mx, { t: 'conversation', conversation: { nativeId: '!forum:x.org', shape: 'channel', variant: 'forum', name: 'f' } });
  });
  afterAll(() => hub.stop());

  test('nothing goes out plaintext to an encrypted room, and the adapter is never asked', async () => {
    const before = sent.length;
    const res = await send('!secret:x.org', { body: 'hi' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toContain('Set up encryption');
    expect(sent.length).toBe(before);
  });
  test('the other composer rules hold here too', async () => {
    expect((await send('!forum:x.org', { body: 'hi' })).status).toBe(409);
    store.updateAccount(mx.id, { status: 'attention' });
    expect((await send('!plain:x.org', { body: 'hi' })).status).toBe(409);
    store.updateAccount(mx.id, { status: 'online' });
    expect((await send('!plain:x.org', { body: 'hi' })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ t: 'send', conversation: '!plain:x.org', body: 'hi' });
  });
  test('another site cannot use this send, whatever it knows', async () => {
    const before = sent.length;
    expect((await send('!plain:x.org', { body: 'hi' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(sent.length).toBe(before);
  });
  test('a push offers a reply only where a send would pass, and quotes outside DMs', () => {
    const f = (cnv: string) => hub.replyFields(hubId('cnv', 'matrix', cnv), 'msg_1');
    expect(f('!plain:x.org')).toEqual({ canReply: true });
    expect(f('!group:x.org')).toEqual({ canReply: true, replyTo: 'msg_1' });
    expect(f('!secret:x.org')).toEqual({});
    expect(f('!forum:x.org')).toEqual({});
    store.updateAccount(mx.id, { status: 'offline' });
    expect(f('!plain:x.org')).toEqual({});
    store.updateAccount(mx.id, { status: 'online' });
  });
  test('an adapter that can encrypt lifts the refusal, once it says so', async () => {
    store.ingest(store.account(mx.id)!, { t: 'hello', network: 'matrix', version: '2', capabilities: ['send', 'e2ee'] });
    expect((await send('!secret:x.org', { body: 'hi' })).status).toBe(200);
  });
});

test('edit and delete go through the account that wrote it, where the network allows', async () => {
  const sent: any[] = [];
  const sup = { authorize: () => null, online: () => true, command: async (id: string, c: any) => (sent.push([id, c]), undefined) } as any;
  const hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
  const p2 = hub.start().port;
  const a = store.createAccount({ network: 'discord', label: 'mine', color: '#000', adapter: 'discord' });
  const n = store.createAccount({ network: 'signal', label: 'noedit', color: '#111', adapter: 'signal' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  store.ingest(n, { t: 'status', status: 'online', self: { nativeId: 'sigme', isSelf: true } });
  store.ingest(a, { t: 'hello', network: 'discord', version: '1', capabilities: ['edit', 'redact'] });
  store.ingest(a, { t: 'conversation', conversation: { nativeId: 'cc', shape: 'group', name: 'c' } });
  store.ingest(n, { t: 'conversation', conversation: { nativeId: 'nc', shape: 'group', name: 'n' } });
  const fresh = store.account(a.id)!;
  store.ingest(fresh, { t: 'message', message: { nativeId: 'mine1', conversation: 'cc', author: 'me', ts: 5, body: 'x' } });
  store.ingest(fresh, { t: 'message', message: { nativeId: 'theirs', conversation: 'cc', author: 'them', ts: 6, body: 'y' } });
  store.ingest(store.account(n.id)!, { t: 'message', message: { nativeId: 'sig1', conversation: 'nc', author: 'sigme', ts: 7, body: 'z' } });
  const post = (id: string, verb: string, body: unknown = {}) => fetch(`http://127.0.0.1:${p2}/api/messages/${hubIdMsg(id)}/${verb}`, { method: 'POST', body: JSON.stringify(body) });
  const hubIdMsg = (nid: string) => store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nid)!.id;
  expect((await post('theirs', 'edit', { body: 'hacked' })).status).toBe(403);
  expect((await post('sig1', 'delete')).status).toBe(409);
  expect((await post('mine1', 'edit', { body: ' ' })).status).toBe(400);
  expect((await post('mine1', 'edit', { body: 'new' })).status).toBe(200);
  expect((await post('mine1', 'delete')).status).toBe(200);
  expect(sent.map(([id, c]) => [id, c.t, c.message, c.body])).toEqual([
    [a.id, 'edit', 'mine1', 'new'],
    [a.id, 'redact', 'mine1', undefined],
  ]);
  hub.stop();
});

test('your own bio: only yours, only where the adapter can, within the network limit', async () => {
  const sent: any[] = [];
  const sup = {
    authorize: () => null,
    online: () => true,
    command: async (id: string, c: any) => {
      sent.push([id, c]);
      if (c.change.bio === 'refused') throw new Error('bio rejected');
      return { bio: c.change.bio, pronouns: 'they/them' };
    },
  } as any;
  const hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
  const p6 = hub.start().port;
  const d = store.createAccount({ network: 'discord', label: 'bio', color: '#000', adapter: 'discord' });
  const w = store.createAccount({ network: 'whatsapp', label: 'wa', color: '#000', adapter: 'whatsapp' });
  const m = store.createAccount({ network: 'matrix', label: 'mx', color: '#000', adapter: 'matrix' });
  store.ingest(d, { t: 'hello', network: 'discord', version: '1', capabilities: ['profile', 'editProfile'] });
  store.ingest(w, { t: 'hello', network: 'whatsapp', version: '1', capabilities: ['profile', 'editProfile'] });
  store.ingest(m, { t: 'hello', network: 'matrix', version: '1', capabilities: ['profile'] });
  store.ingest(store.account(d.id)!, { t: 'status', status: 'online', self: { nativeId: 'biome', isSelf: true } });
  store.ingest(store.account(d.id)!, { t: 'identity', identity: { nativeId: 'someoneelse', displayName: 'Them' } });
  store.ingest(store.account(w.id)!, { t: 'status', status: 'online', self: { nativeId: 'wame', isSelf: true } });
  store.ingest(store.account(m.id)!, { t: 'status', status: 'online', self: { nativeId: '@me:x.org', isSelf: true } });
  store.flush();
  const iid = (native: string) => store.one<{ id: string }>('SELECT id FROM identity WHERE native_id = ?', native)!.id;
  const put = (native: string, bio: unknown) => fetch(`http://127.0.0.1:${p6}/api/identities/${iid(native)}/about`, { method: 'PUT', body: JSON.stringify({ bio }) });

  expect((await put('someoneelse', 'hi')).status).toBe(403);
  const mx = await put('@me:x.org', 'hi');
  expect(mx.status).toBe(409);
  expect((await mx.json()).error).toContain('Matrix');
  expect((await put('biome', 42)).status).toBe(400);
  // Discord takes 190 characters; an emoji counts once.
  const long = await put('biome', 'x'.repeat(191));
  expect(long.status).toBe(400);
  expect((await long.json()).error).toBe('Too long for Discord: 191 characters, and it takes 190.');
  expect((await put('wame', 'x'.repeat(140))).status).toBe(400);
  expect(sent).toEqual([]);
  const ok = await put('biome', '🧗'.repeat(190));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ bio: '🧗'.repeat(190), pronouns: 'they/them', accountId: d.id, network: 'discord' });
  expect(sent).toEqual([[d.id, { t: 'setProfile', change: { bio: '🧗'.repeat(190) } }]]);
  // Kept, so the profile's first paint has it.
  const kept = await (await fetch(`http://127.0.0.1:${p6}/api/identities/${iid('biome')}/profile`)).json();
  expect(kept.abouts[0].bio).toBe('🧗'.repeat(190));
  // The network's refusal, said plainly; an empty bio clears it.
  const no = await put('biome', 'refused');
  expect(no.status).toBe(502);
  expect((await no.json()).error).toBe('Discord did not take it: bio rejected');
  expect((await put('biome', '')).status).toBe(200);
  // On WhatsApp the About is the status line too.
  expect((await put('wame', 'at the beach')).status).toBe(200);
  expect(store.one<{ status: string }>('SELECT status FROM identity WHERE id = ?', iid('wame'))!.status).toContain('at the beach');
  hub.stop();
});

describe('sending files', () => {
  let url = '';
  const sent: any[] = [];
  let hub: HubServer;
  let d: AccountRow;
  let sup: any;
  const up = (body: BodyInit, headers: Record<string, string> = {}) => fetch(`${url}/api/uploads`, { method: 'POST', body, headers: { 'content-type': 'image/png', 'x-file-name': 'a%20b.png', ...headers } });
  const send = (conv: string, body: object) => fetch(`${url}/api/conversations/${conv}/send`, { method: 'POST', body: JSON.stringify(body) });
  const cid = (native: string) => store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', native)!.id;

  beforeAll(() => {
    sup = {
      authorize: () => null,
      online: () => true,
      command: async (_id: string, c: any) => {
        if (c.conversation === 'fails') throw new Error('network said no');
        sent.push({ ...c, seen: c.attachments?.map((f: any) => readFileSync(f.path, 'utf8')) });
        return { nativeId: 'x' };
      },
    };
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: join(dir, 'files'), webDist: dir, open: true, secret: 's' });
    url = `http://127.0.0.1:${hub.start().port}`;
    d = store.createAccount({ network: 'discord', label: 'files', color: '#000', adapter: 'discord' });
    store.ingest(d, { t: 'hello', network: 'discord', version: '1', capabilities: ['send', 'sendMedia'] });
    store.ingest(d, { t: 'status', status: 'online' });
    store.ingest(d, { t: 'conversation', conversation: { nativeId: 'ff', shape: 'group', name: 'f' } });
    store.ingest(d, { t: 'conversation', conversation: { nativeId: 'fails', shape: 'group', name: 'f' } });
  });
  afterAll(() => hub.stop());

  test('uploads, sends by id, and cleans up', async () => {
    const u = await (await up('png bytes')).json();
    expect(u).toMatchObject({ name: 'a b.png', mime: 'image/png', size: 9 });
    const res = await send(cid('ff'), { body: '', attachments: [u.id] });
    expect(res.status).toBe(200);
    const c = sent.at(-1);
    expect(c).toMatchObject({ t: 'send', conversation: 'ff', body: '' });
    expect(c.attachments[0]).toMatchObject({ name: 'a b.png', mime: 'image/png', size: 9, kind: 'image' });
    expect(c.seen).toEqual(['png bytes']);
    expect(existsSync(c.attachments[0].path)).toBe(false);
    expect((await send(cid('ff'), { body: '', attachments: [u.id] })).status).toBe(410);
  });
  test('a failed send keeps the file for a retry', async () => {
    const u = await (await up('again')).json();
    expect((await send(cid('fails'), { body: 'x', attachments: [u.id] })).status).toBe(500);
    expect((await send(cid('ff'), { body: 'x', attachments: [u.id] })).status).toBe(200);
  });
  test('refuses a cross-site page, an oversized file, a bad name and a network limit', async () => {
    expect((await up('x', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await up(new Uint8Array(MAX_UPLOAD + 1))).status).toBe(413);
    const named = await (await up('x', { 'x-file-name': '..%2F..%2Fetc%2Fpasswd' })).json();
    expect(named.name).toBe('passwd');
    const big = await (await up(new Uint8Array(ATTACHMENT_LIMITS.discord.bytes + 1))).json();
    expect((await send(cid('ff'), { attachments: [big.id] })).status).toBe(413);
  });
  test('an account without the capability is told so', async () => {
    const n = store.createAccount({ network: 'matrix', label: 'plain', color: '#111', adapter: 'matrix' });
    store.ingest(n, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send'] });
    store.ingest(n, { t: 'status', status: 'online' });
    store.ingest(n, { t: 'conversation', conversation: { nativeId: 'mm', shape: 'group', name: 'm' } });
    const u = await (await up('x')).json();
    const res = await send(cid('mm'), { attachments: [u.id] });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('cannot send files');
  });
  test('an empty message is still refused', async () => {
    expect((await send(cid('ff'), { body: '  ' })).status).toBe(400);
  });
  test('a stream with no length is cut off at the cap, and nothing is kept', async () => {
    const before = readdirSync(join(dir, 'files/uploads')).length;
    let left = MAX_UPLOAD + 1;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        const n = Math.min(left, 1024 * 1024);
        left -= n;
        if (n) c.enqueue(new Uint8Array(n));
        else c.close();
      },
    });
    const res = await fetch(`${url}/api/uploads`, { method: 'POST', body: stream, headers: { 'x-file-name': 'big' } });
    expect(res.status).toBe(413);
    expect(readdirSync(join(dir, 'files/uploads')).length).toBe(before);
  });
  test('a connection dropped midway leaves no file', async () => {
    const before = readdirSync(join(dir, 'files/uploads')).length;
    const ctl = new AbortController();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (sent++ < 3) return c.enqueue(new Uint8Array(64 * 1024));
        ctl.abort();
        await Bun.sleep(1000);
      },
    });
    await fetch(`${url}/api/uploads`, { method: 'POST', body: stream, signal: ctl.signal }).catch(() => null);
    for (let i = 0; i < 50 && readdirSync(join(dir, 'files/uploads')).length !== before; i++) await Bun.sleep(20);
    expect(readdirSync(join(dir, 'files/uploads')).length).toBe(before);
  });
  test('in pieces: offsets, a resumed piece, then sent by id, and asked after it is told it went', async () => {
    const put = (id: string, offset: number, b: BodyInit) => fetch(`${url}/api/uploads/${id}?offset=${offset}`, { method: 'PUT', body: b });
    const start = await fetch(`${url}/api/uploads/start`, { method: 'POST', body: JSON.stringify({ name: '50%20off/../q.txt', mime: 'text/plain', size: 10 }) });
    const s = await start.json();
    expect(s).toMatchObject({ name: 'q.txt', mime: 'text/plain', size: 10, received: 0 });
    expect(await (await put(s.id, 0, 'hello')).json()).toMatchObject({ received: 5 });
    const wrong = await put(s.id, 0, 'hello');
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ received: 5 });
    expect(await (await fetch(`${url}/api/uploads/${s.id}`)).json()).toMatchObject({ received: 5, size: 10 });
    // Not all there: the send is told it is gone, and the app uploads it again.
    expect((await send(cid('ff'), { attachments: [s.id] })).status).toBe(410);
    expect(await (await put(s.id, 5, 'world')).json()).toMatchObject({ received: 10 });
    expect((await send(cid('ff'), { attachments: [s.id] })).status).toBe(200);
    expect(sent.at(-1).seen).toEqual(['helloworld']);
    // Deleted once sent, and the queue's row says it went: a page asking after it ends it as sent.
    const asked = await fetch(`${url}/api/uploads/${s.id}`);
    expect(asked.status).toBe(410);
    expect(await asked.json()).toMatchObject({ sent: true });
  });
  test('a send while its file still comes: taken at once, sent when the last piece lands, then its pieces are told it went', async () => {
    const put = (id: string, offset: number, b: BodyInit) => fetch(`${url}/api/uploads/${id}?offset=${offset}`, { method: 'PUT', body: b });
    const s = await (await fetch(`${url}/api/uploads/start`, { method: 'POST', body: JSON.stringify({ name: 'h.txt', mime: 'text/plain', size: 10 }) })).json();
    await put(s.id, 0, 'hello');
    const before = sent.length;
    const held = await send(cid('ff'), { body: 'held', attachments: [s.id], clientId: 'held-1', waitForFiles: true, ack: 'hub' });
    expect(held.status).toBe(200);
    expect((await held.json()).row).toMatchObject({ state: 'queued', filesComing: true, files: ['h.txt'] });
    expect(sent.length).toBe(before);
    expect((await put(s.id, 5, 'world')).status).toBe(200);
    // The same send again, by a caller that waits for the network's answer: the one row, sent once.
    const again = await send(cid('ff'), { body: 'held', attachments: [s.id], clientId: 'held-1', waitForFiles: true });
    expect(again.status).toBe(200);
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)).toMatchObject({ body: 'held', seen: ['helloworld'] });
    const late = await put(s.id, 10, 'x');
    expect(late.status).toBe(410);
    expect(await late.json()).toMatchObject({ sent: true });
    // A phone back after a cut asks how much the hub has first: it is told it went, not that the upload is gone.
    const asked = await fetch(`${url}/api/uploads/${s.id}`);
    expect(asked.status).toBe(410);
    expect(await asked.json()).toMatchObject({ sent: true });
    // Without waitForFiles, a file not all there is still 410, as before.
    const t = await (await fetch(`${url}/api/uploads/start`, { method: 'POST', body: JSON.stringify({ name: 't', size: 4 }) })).json();
    expect((await send(cid('ff'), { attachments: [t.id], clientId: 'plain' })).status).toBe(410);
  });
  test('the cut setting: read, changed, and refused outside its choices', async () => {
    const cut = (b?: object) => fetch(`${url}/api/sending/cut`, b ? { method: 'PUT', body: JSON.stringify(b) } : {});
    expect(await (await cut()).json()).toEqual({ afterMs: 300_000, atLeast: 'fair' });
    expect(await (await cut({ afterMs: null, atLeast: 'good' })).json()).toEqual({ afterMs: null, atLeast: 'good' });
    expect((await cut({ afterMs: 7, atLeast: 'good' })).status).toBe(400);
    expect((await cut({ afterMs: 60_000, atLeast: 'full' })).status).toBe(400);
    await cut({ afterMs: 300_000, atLeast: 'fair' });
  });
  test('in pieces: refused sizes, an oversized piece, and a cancel', async () => {
    const start = (size: number) => fetch(`${url}/api/uploads/start`, { method: 'POST', body: JSON.stringify({ name: 'x', size }) });
    expect((await start(MAX_RAW_UPLOAD + 1)).status).toBe(413);
    expect(await (await start(0)).json()).toMatchObject({ error: 'empty file' });
    const s = await (await start(UPLOAD_CHUNK * 2)).json();
    expect((await fetch(`${url}/api/uploads/${s.id}?offset=0`, { method: 'PUT', body: new Uint8Array(UPLOAD_CHUNK + 1) })).status).toBe(413);
    expect((await fetch(`${url}/api/uploads/${s.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${url}/api/uploads/${s.id}`)).status).toBe(404);
    expect(existsSync(join(dir, 'files/uploads', s.id))).toBe(false);
  });
  test('a restart keeps what was uploaded: the send still goes', async () => {
    const u = await (await up('survives')).json();
    hub.stop();
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: join(dir, 'files'), webDist: dir, open: true, secret: 's' });
    url = `http://127.0.0.1:${hub.start().port}`;
    expect((await send(cid('ff'), { body: 'after', attachments: [u.id] })).status).toBe(200);
    expect(sent.at(-1).seen).toEqual(['survives']);
  });
});

test('a link tap checks current connected accounts and maps a stored message without calling an adapter', async () => {
  const a = store.createAccount({ network: 'discord', label: 'links', color: '#000', adapter: 'discord' });
  let running = true;
  const sup = { authorize: () => null, online: (id: string) => running && id === a.id } as any;
  const hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
  const url = `http://127.0.0.1:${hub.start().port}/api/links/check`;
  const check = (body: unknown) => fetch(url, { method: 'POST', body: JSON.stringify(body) });
  try {
    store.ingest(a, { t: 'hello', network: 'discord', version: '1', capabilities: ['resolve'] });
    store.ingest(a, { t: 'status', status: 'online' });
    store.ingest(a, { t: 'conversation', conversation: { nativeId: 'club', shape: 'group' } });
    store.ingest(a, { t: 'message', message: { nativeId: 'note', conversation: 'club', author: 'someone', ts: 5, body: 'Hello' } });
    const tap = { network: 'discord', message: 'note' };
    const accounts = [{ id: a.id, capabilities: ['resolve'] }];
    expect(await (await check(tap)).json()).toEqual({ accounts, target: { id: hubId('msg', 'discord', 'note'), conversationId: hubId('cnv', 'discord', 'club') } });
    expect(await (await check({ ...tap, message: 'unknown' })).json()).toEqual({ accounts, target: null });
    expect((await check({ ...tap, network: 'unknown' })).status).toBe(400);
    expect((await check({ ...tap, message: [] })).status).toBe(400);
    running = false;
    expect(await (await check(tap)).json()).toEqual({ accounts: [], target: null });
    running = true;
    store.updateAccount(a.id, { enabled: 0 });
    expect(await (await check(tap)).json()).toEqual({ accounts: [], target: null });
  } finally {
    hub.stop();
  }
});
