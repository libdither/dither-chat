/**
 * Unified HTTP router (router.ts) and its live integration in HubServer + Approvals:
 * method/path matching, automatic 405 + Allow, 400 malformed JSON, and 413 body-size caps
 * (both Content-Length and chunked/streamed without Content-Length).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Approvals, type ApprovalLink } from '../src/approvals.ts';
import { TOKEN_FILE } from '../src/auth.ts';
import { MAIL_JSON_MAX_BYTES, MailHub } from '../src/mail/index.ts';
import { DEFAULT_JSON_MAX_BYTES, HttpError, readJsonBody, Router } from '../src/router.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

function streamReq(url: string, chunks: Uint8Array[], method = 'POST'): Request {
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(c);
      ctrl.close();
    },
  });
  return new Request(url, { method, body });
}

describe('Router unit', () => {
  test('matches static, :param, :param(regex), RegExp, and explicit HEAD', async () => {
    const r = new Router<Record<string, never>>();
    r.on(['GET', 'HEAD'], '/api/items', () => Response.json({ list: true }));
    r.post('/api/items', async (c) => Response.json({ created: await c.json() }, { status: 201 }));
    r.get('/api/items/:id', (c) => Response.json({ id: c.params.id }));
    r.get('/api/digits/:n(\\d+)', (c) => Response.json({ n: c.params.n }));
    r.put(/^\/api\/raw\/([^/]+)\/end$/, (c) => Response.json({ raw: decodeURIComponent(c.match[1]!) }));

    const resGet = await r.dispatch(new Request('http://local/api/items'), new URL('http://local/api/items'), {});
    expect(resGet?.status).toBe(200);
    expect(await resGet?.json()).toEqual({ list: true });

    const resHead = await r.dispatch(new Request('http://local/api/items', { method: 'HEAD' }), new URL('http://local/api/items'), {});
    expect(resHead?.status).toBe(200);

    const resParam = await r.dispatch(new Request('http://local/api/items/hello%20world'), new URL('http://local/api/items/hello%20world'), {});
    expect(await resParam?.json()).toEqual({ id: 'hello world' });

    const resDigits = await r.dispatch(new Request('http://local/api/digits/42'), new URL('http://local/api/digits/42'), {});
    expect(await resDigits?.json()).toEqual({ n: '42' });
    const resDigitsMiss = await r.dispatch(new Request('http://local/api/digits/abc'), new URL('http://local/api/digits/abc'), {});
    expect(resDigitsMiss).toBeNull();

    const resRaw = await r.dispatch(new Request('http://local/api/raw/a%2Fb/end', { method: 'PUT' }), new URL('http://local/api/raw/a%2Fb/end'), {});
    expect(await resRaw?.json()).toEqual({ raw: 'a/b' });
  });

  test('returns 405 Method Not Allowed with deterministic Allow header when path matches other methods', async () => {
    const r = new Router<Record<string, never>>();
    r.post('/api/thing', () => Response.json({ ok: true }));
    r.get('/api/thing', () => Response.json({ ok: true }));

    const res = await r.dispatch(new Request('http://local/api/thing', { method: 'DELETE' }), new URL('http://local/api/thing'), {});
    expect(res?.status).toBe(405);
    expect(res?.headers.get('allow')).toBe('GET, POST');
    expect(((await res?.json()) as any).error).toContain('Method not allowed');

    const miss = await r.dispatch(new Request('http://local/api/nope', { method: 'DELETE' }), new URL('http://local/api/nope'), {});
    expect(miss).toBeNull();
  });

  test('readJsonBody enforces 400 on malformed or non-object JSON and handles empty bodies', async () => {
    await expect(readJsonBody(new Request('http://local/', { method: 'POST', body: '{broken' }))).rejects.toMatchObject({ status: 400 });
    await expect(readJsonBody(new Request('http://local/', { method: 'POST', body: '[]' }), DEFAULT_JSON_MAX_BYTES, { requireObject: true })).rejects.toMatchObject({ status: 400 });
    await expect(readJsonBody(new Request('http://local/', { method: 'POST', body: 'null' }), DEFAULT_JSON_MAX_BYTES, { requireObject: true })).rejects.toMatchObject({ status: 400 });
    expect(await readJsonBody<number[]>(new Request('http://local/', { method: 'POST', body: '[1,2]' }))).toEqual([1, 2]);
    expect(await readJsonBody(new Request('http://local/', { method: 'POST', body: '' }))).toEqual({});
    await expect(readJsonBody(new Request('http://local/', { method: 'POST', body: '' }), DEFAULT_JSON_MAX_BYTES, { allowEmpty: false })).rejects.toMatchObject({ status: 400 });
  });

  test('readJsonBody enforces 413 via Content-Length and via streamed chunks without Content-Length', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(200) });
    const reqWithHeader = new Request('http://local/', {
      method: 'POST',
      headers: { 'content-length': String(big.length) },
      body: big,
    });
    await expect(readJsonBody(reqWithHeader, 128)).rejects.toBeInstanceOf(HttpError);
    await expect(readJsonBody(reqWithHeader, 128)).rejects.toMatchObject({ status: 413 });

    const enc = new TextEncoder();
    const streamed = streamReq('http://local/', [enc.encode('{"a":"'), enc.encode('x'.repeat(100)), enc.encode('x'.repeat(100)), enc.encode('"}')]);
    expect(streamed.headers.get('content-length')).toBeNull();
    await expect(readJsonBody(streamed, 128)).rejects.toMatchObject({ status: 413 });
  });
});

describe('HubServer + Approvals live router guards', () => {
  let dir: string;
  let store: Store;
  let approvals: Approvals;
  let hub: HubServer;
  let base: string;
  let serviceToken: string;
  let askerToken: string;

  beforeAll(() => {
    dir = memTempDir('dither-router-');
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>app</title>');
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    const link: ApprovalLink = {
      devices: async () => [],
      ask: async () => ({ devices: 0 }),
      cancel: async () => {},
      intent: async () => ({ sent: 0 }),
      answers: async () => ({ answers: [] }),
    };
    approvals = new Approvals({ dataDir, link });
    const sup = { authorize: () => null, online: () => false, command: async () => ({}) } as any;
    hub = new HubServer(store, sup, new Triage(store), {
      port: 0,
      hostname: '127.0.0.1',
      dataDir,
      webDist: dir,
      secret: 's',
      approvals,
    });
    base = `http://127.0.0.1:${hub.start().port!}`;
    serviceToken = readFileSync(join(dataDir, TOKEN_FILE), 'utf8').trim();
    askerToken = approvals.askers.add('tester', ['rebuild']);
  });

  afterAll(() => {
    hub.stop();
    approvals.stop();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('returns 405 with Allow header on wrong methods for hub and approvals routes', async () => {
    const healthDel = await fetch(`${base}/api/health`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    expect(healthDel.status).toBe(405);
    expect(healthDel.headers.get('allow')).toBe('GET, HEAD');

    const rulesGet = await fetch(`${base}/api/rules`, {
      method: 'GET',
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    expect(rulesGet.status).toBe(405);
    expect(rulesGet.headers.get('allow')).toBe('PUT');

    const approvalsDel = await fetch(`${base}/api/approvals`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${askerToken}` },
    });
    expect(approvalsDel.status).toBe(405);
    expect(approvalsDel.headers.get('allow')).toBe('GET, POST');
  });

  test('returns 400 (never 500) on malformed JSON for hub and approvals routes', async () => {
    const hubBad = await fetch(`${base}/api/rules`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
      body: '{not valid json',
    });
    expect(hubBad.status).toBe(400);
    expect(((await hubBad.json()) as any).error).toBeTruthy();

    const appBad = await fetch(`${base}/api/approvals`, {
      method: 'POST',
      headers: { authorization: `Bearer ${askerToken}`, 'content-type': 'application/json' },
      body: '{not valid json',
    });
    expect(appBad.status).toBe(400);
    expect(((await appBad.json()) as any).error).toBeTruthy();
  });

  test('returns 413 Payload Too Large on oversized JSON bodies for hub (>1 MiB) and approvals (>256 KiB)', async () => {
    const overHub = JSON.stringify({ pad: 'a'.repeat(DEFAULT_JSON_MAX_BYTES + 1024) });
    const hubBig = await fetch(`${base}/api/rules`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
      body: overHub,
    });
    expect(hubBig.status).toBe(413);

    const overApprovals = JSON.stringify({ kind: 'rebuild', title: 'big', payload: 'p'.repeat(260 * 1024) });
    const appBig = await fetch(`${base}/api/approvals`, {
      method: 'POST',
      headers: { authorization: `Bearer ${askerToken}`, 'content-type': 'application/json' },
      body: overApprovals,
    });
    expect(appBig.status).toBe(413);

    // Also verify chunked/streamed upload without Content-Length hits the same 413 cap on approvals.
    const enc = new TextEncoder();
    const streamed = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('{"kind":"rebuild","title":"big","payload":"'));
        for (let i = 0; i < 10; i++) ctrl.enqueue(enc.encode('p'.repeat(32 * 1024)));
        ctrl.enqueue(enc.encode('"}'));
        ctrl.close();
      },
    });
    const appStreamBig = await fetch(`${base}/api/approvals`, {
      method: 'POST',
      headers: { authorization: `Bearer ${askerToken}`, 'content-type': 'application/json' },
      body: streamed,
    });
    expect(appStreamBig.status).toBe(413);
  });

  test('returns 400 (never 500) on malformed percent-encoding in /api/chats/:id routes', async () => {
    for (const [method, suffix] of [
      ['GET', ''],
      ['PATCH', ''],
      ['GET', '/messages'],
      ['POST', '/messages'],
      ['POST', '/read'],
    ] as const) {
      const res = await fetch(`${base}/api/chats/bad%ZZid${suffix}`, {
        method,
        headers: { authorization: `Bearer ${serviceToken}` },
      });
      expect(res.status, `${method} /api/chats/bad%ZZid${suffix}`).toBe(400);
      expect(((await res.json()) as any).error).toBe('Invalid URL encoding');
    }
  });

  test('MailHub allows >8 MiB JSON payloads (base64 inline photos) and rejects >40 MiB with 413', async () => {
    expect(MAIL_JSON_MAX_BYTES).toBe(40 * 1024 * 1024);
    const mailStore = new Store(':memory:', (u) => u ?? null);
    const mail = new MailHub({ db: mailStore.db, backend: null });
    try {
      // >8 MiB JSON payload must NOT be rejected with 413 (reaches send handler validation instead).
      const nineMiB = JSON.stringify({ accountId: 'acc_missing', html: 'a'.repeat(9 * 1024 * 1024) });
      const okSizeRes = await mail.route(
        new Request('http://local/api/mail/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: nineMiB,
        }),
        new URL('http://local/api/mail/send'),
      );
      expect(okSizeRes).not.toBeNull();
      expect(okSizeRes!.status).not.toBe(413);

      // >40 MiB via Content-Length is rejected with 413.
      const overHeaderRes = await mail.route(
        new Request('http://local/api/mail/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(MAIL_JSON_MAX_BYTES + 1) },
          body: '{}',
        }),
        new URL('http://local/api/mail/send'),
      );
      expect(overHeaderRes?.status).toBe(413);

      // >40 MiB via streamed body without Content-Length is also rejected with 413 (reuse one 1 MiB chunk).
      const oneMiB = new Uint8Array(1024 * 1024).fill(97); // 'a'
      const enc = new TextEncoder();
      const chunks: Uint8Array[] = [enc.encode('{"html":"')];
      for (let i = 0; i < 41; i++) chunks.push(oneMiB);
      chunks.push(enc.encode('"}'));
      const overStreamRes = await mail.route(
        streamReq('http://local/api/mail/send', chunks),
        new URL('http://local/api/mail/send'),
      );
      expect(overStreamRes?.status).toBe(413);
    } finally {
      mail.stop();
      mailStore.db.close();
    }
  });
});
