/**
 * Unit tests for packages/approvals/src/client.ts (Hub HTTP client, readKeys, verifyAnswer).
 * Runs against an in-process port-0 Bun.serve server and real WebCrypto P-256 keys via FakeDevice.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandHome, Hub, HubError, readKeys, type RequestView, verifyAnswer } from '../src/client.ts';
import { cleanTitle, displayHash, keysLine, type Kind, sha256hex } from '../src/statement.ts';
import { FakeDevice } from './helpers.ts';

let dir: string;
let savedUrl: string | undefined;
let savedTokenFile: string | undefined;
let servers: ReturnType<typeof Bun.serve>[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'approvals-client-'));
  savedUrl = process.env.DITHER_ASK_URL;
  savedTokenFile = process.env.DITHER_ASK_TOKEN_FILE;
  servers = [];
});

afterEach(() => {
  for (const s of servers) s.stop(true);
  if (savedUrl === undefined) delete process.env.DITHER_ASK_URL;
  else process.env.DITHER_ASK_URL = savedUrl;
  if (savedTokenFile === undefined) delete process.env.DITHER_ASK_TOKEN_FILE;
  else process.env.DITHER_ASK_TOKEN_FILE = savedTokenFile;
  rmSync(dir, { recursive: true, force: true });
});

const TEST_ID = 'apv_0123456789abcdef012345';

function makeView(overrides: Partial<RequestView> = {}): RequestView {
  const created = 1_700_000_000_000;
  return {
    id: TEST_ID,
    kind: 'deploy',
    asker: 'agent',
    title: 'Deploy release',
    body: 'Ship build #42',
    payload: 'release=42',
    actions: [
      { id: 'approve', needs: 'signed' },
      { id: 'deny', needs: 'any' },
    ],
    topic: 'deploy',
    created,
    expires: created + 300_000,
    state: 'waiting',
    action: null,
    message: null,
    signed: false,
    device: null,
    via: null,
    statement: null,
    signature: null,
    cancelReason: null,
    ask: '',
    ...overrides,
  };
}

async function signedView(device: FakeDevice, overrides: Partial<RequestView> = {}): Promise<RequestView> {
  const base = makeView({
    state: 'answered',
    action: 'approve',
    message: 'looks good',
    signed: true,
    device: { id: device.id, name: 'Test phone', kind: 'phone' },
    via: 'device',
    ...overrides,
  });
  const title = cleanTitle(base.title);
  const { statement, signature } = await device.answer(
    {
      id: base.id,
      kind: base.kind as Kind,
      asker: base.asker,
      created: base.created,
      expires: base.expires,
      payloadSha256: sha256hex(base.payload),
      displaySha256: displayHash(title, base.body.replace(/\r\n/g, '\n')),
    },
    base.action!,
    base.message,
    base.created + 1000,
  );
  return { ...base, statement, signature };
}

test('expandHome and Hub.from validate URL, token file, and env fallbacks', () => {
  expect(expandHome('~/keys.txt')).toBe(`${homedir()}/keys.txt`);
  expect(expandHome('/tmp/keys.txt')).toBe('/tmp/keys.txt');

  delete process.env.DITHER_ASK_URL;
  delete process.env.DITHER_ASK_TOKEN_FILE;
  expect(() => Hub.from({})).toThrow('no hub');
  expect(() => Hub.from({ url: 'http://127.0.0.1/' })).toThrow('no token');
  expect(() => Hub.from({ url: 'http://127.0.0.1/', tokenFile: join(dir, 'missing.tok') })).toThrow('cannot read the token file');

  const tokFile = join(dir, 'ask.token');
  writeFileSync(tokFile, '  tok_demo_secret \n');
  process.env.DITHER_ASK_URL = 'http://127.0.0.1///';
  process.env.DITHER_ASK_TOKEN_FILE = tokFile;
  const hub = Hub.from({});
  expect(hub.url).toBe('http://127.0.0.1');
});

test('Hub create, get, wait polling, cancel, byTopic, text, and HTTP/network errors against port-0 server', async () => {
  const seen: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  let polls = 0;

  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const raw = req.method === 'POST' ? await req.text() : '';
      seen.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.get('authorization'), body: raw ? JSON.parse(raw) : null });

      if (url.pathname === '/api/approvals' && req.method === 'POST') {
        return Response.json(makeView({ id: 'apr_new', state: 'waiting' }));
      }
      if (url.pathname === '/api/approvals' && url.searchParams.has('topic')) {
        return Response.json({ items: [makeView({ topic: url.searchParams.get('topic') })] });
      }
      if (url.pathname === '/api/approvals/apr_new' && req.method === 'GET') {
        polls++;
        return Response.json(makeView({ id: 'apr_new', state: polls >= 2 ? 'answered' : 'waiting', action: polls >= 2 ? 'approve' : null }));
      }
      if (url.pathname === '/api/approvals/apr_new/cancel' && req.method === 'POST') {
        return Response.json(makeView({ id: 'apr_new', state: 'cancelled', cancelReason: 'obsolete' }));
      }
      if (url.pathname === '/api/approvals/keys') {
        return new Response('keys-body\n', { headers: { 'content-type': 'text/plain' } });
      }
      if (url.pathname === '/api/err-json') {
        return Response.json({ error: 'bad request body' }, { status: 400 });
      }
      if (url.pathname === '/api/err-text') {
        return new Response('upstream crashed', { status: 502 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(srv);

  const hub = new Hub(`http://127.0.0.1:${srv.port}`, 'tok_abc');

  const created = await hub.create({ kind: 'deploy', title: 'Deploy', body: 'Body', payload: 'p1' });
  expect(created.id).toBe('apr_new');
  expect(seen[0]).toMatchObject({ method: 'POST', path: '/api/approvals', auth: 'Bearer tok_abc' });

  // get() clamps wait query to max 60 and rounds up.
  await hub.get('apr_new', 120.4);
  expect(seen[1]?.path).toBe('/api/approvals/apr_new?wait=60');

  // wait() polls until answered (polls resets: poll 1 waiting -> poll 2 answered).
  polls = 0;
  const waited = await hub.wait('apr_new', 30);
  expect(waited.state).toBe('answered');
  expect(polls).toBe(2);

  const cancelled = await hub.cancel('apr_new', 'obsolete');
  expect(cancelled.state).toBe('cancelled');
  expect(seen.at(-1)?.body).toEqual({ reason: 'obsolete' });

  const topicRes = await hub.byTopic('deploy/prod');
  expect(topicRes.items).toHaveLength(1);
  expect(seen.at(-1)?.path).toBe('/api/approvals?topic=deploy%2Fprod');

  expect(await hub.text('/api/approvals/keys')).toBe('keys-body\n');

  // JSON error message & status preserved on HubError.
  await expect(hub.call('GET', '/api/err-json')).rejects.toMatchObject({ message: 'bad request body', status: 400 });
  // Plain text error falls back to HTTP status + text snippet.
  await expect(hub.call('GET', '/api/err-text')).rejects.toMatchObject({ message: 'HTTP 502: upstream crashed', status: 502 });

  // Unreachable hub throws HubError with status 0.
  srv.stop(true);
  try {
    await hub.call('GET', '/api/approvals/keys', undefined, 500);
    expect.unreachable();
  } catch (e) {
    expect(e).toBeInstanceOf(HubError);
    expect((e as HubError).status).toBe(0);
    expect((e as HubError).message).toContain('cannot be reached');
  }
});

test('readKeys parses valid keys file and rejects malformed keys', async () => {
  const dev = await FakeDevice.make('dev_KeysTest001');
  const validFile = join(dir, 'keys.txt');
  writeFileSync(validFile, `${keysLine(dev.key())}\n`);
  const loaded = readKeys(validFile);
  expect(loaded).toHaveLength(1);
  expect(loaded[0]?.id).toBe('dev_KeysTest001');

  const badFile = join(dir, 'bad-keys.txt');
  writeFileSync(badFile, 'not a valid key line\n');
  expect(() => readKeys(badFile)).toThrow('the keys file');
});

test('verifyAnswer verifies signed approvals, unsigned allow-any/deny, and rejects every tampering vector', async () => {
  const trusted = await FakeDevice.make('dev_Trusted0001');
  const rogue = await FakeDevice.make('dev_Rogue000001');
  const keys = [trusted.key()];

  const valid = await signedView(trusted);
  expect(
    await verifyAnswer(valid, keys, {
      id: valid.id,
      kind: valid.kind,
      title: valid.title,
      body: valid.body,
      payload: valid.payload,
      actions: valid.actions,
    }),
  ).toEqual({ ok: true });

  // Deny is accepted even without a signature.
  const denied = makeView({ state: 'answered', action: 'deny', signed: false });
  expect(await verifyAnswer(denied, keys, { id: denied.id, actions: denied.actions })).toEqual({ ok: true });

  // Unsigned action with needs:'any' is accepted only when caller explicitly supplied actions.
  const anyActions = [{ id: 'ack', needs: 'any' as const }, { id: 'deny', needs: 'any' as const }];
  const unsignedAck = makeView({ state: 'answered', action: 'ack', actions: anyActions });
  expect(await verifyAnswer(unsignedAck, keys, { actions: anyActions })).toEqual({ ok: true });
  expect((await verifyAnswer(unsignedAck, keys, {})).ok).toBe(false);

  // Unsigned action requiring signature fails.
  const unsignedApprove = makeView({ state: 'answered', action: 'approve' });
  expect((await verifyAnswer(unsignedApprove, keys, { actions: unsignedApprove.actions })).reason).toContain("without a device's signature");

  // Expectation mismatches.
  expect((await verifyAnswer(valid, keys, { id: 'apr_other' })).reason).toContain('another request');
  expect((await verifyAnswer(valid, keys, { kind: 'policy' })).reason).toContain('not a policy');
  expect((await verifyAnswer(valid, keys, { payload: 'release=999' })).reason).toContain('payload is not the one requested');
  expect((await verifyAnswer(makeView({ state: 'expired' }), keys, {})).reason).toBe('it is expired');
  expect((await verifyAnswer(valid, keys, { actions: [{ id: 'other', needs: 'signed' }] })).reason).toContain('unexpected action');

  // Untrusted device key fails signature verification.
  const rogueSigned = await signedView(rogue);
  expect((await verifyAnswer(rogueSigned, keys, {})).ok).toBe(false);

  // Tampered message / title / body / action fails hash & field bindings.
  expect((await verifyAnswer({ ...valid, message: 'tampered note' }, keys, {})).reason).toContain('message is not the one signed');
  expect((await verifyAnswer(valid, keys, { title: 'Different Title' })).reason).toContain('what the device showed');
  expect((await verifyAnswer(valid, keys, { body: 'Different Body' })).reason).toContain('what the device showed');
  expect((await verifyAnswer({ ...valid, action: 'other_action' }, keys, {})).reason).toContain('signed action is not the answer');
});
