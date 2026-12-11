import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BridgeServer } from '../src/server.ts';

const servers: BridgeServer[] = [];
const sockets: WebSocket[] = [];

afterEach(() => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.close();
    } catch {}
  }
  for (const s of servers.splice(0)) s.stop();
});

function startBridge(opts: { token?: string; onConnect?: () => void; onDisconnect?: () => void; onMessage?: (m: any) => void } = {}) {
  const srv = new BridgeServer({
    port: 0,
    token: opts.token ?? 'bridge-test-token',
    onMessage: opts.onMessage ?? (() => {}),
    onConnect: opts.onConnect,
    onDisconnect: opts.onDisconnect,
    log: () => {},
  });
  srv.start();
  servers.push(srv);
  return srv;
}

function upgradeRequest(port: number, token: string, origin?: string) {
  const headers: Record<string, string> = {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'sec-websocket-version': '13',
  };
  if (origin !== undefined) headers.origin = origin;
  return fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { headers });
}

function openWs(port: number, token: string, origin?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const url = `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;
    const ws = origin !== undefined ? new WebSocket(url, { headers: { origin } } as any) : new WebSocket(url);
    sockets.push(ws);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error('websocket failed to open')), { once: true });
  });
}

describe('extension manifest', () => {
  test('does not expose config.json as a web-accessible resource', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../src/extension/manifest.json'), 'utf8'));
    const resources = (manifest.web_accessible_resources ?? []).flatMap((r: { resources?: string[] }) => r.resources ?? []);
    expect(resources).not.toContain('config.json');
  });
});

describe('BridgeServer', () => {
  test('rejects web and malformed Origin headers even with a valid token', async () => {
    const srv = startBridge({ token: 'secret-tok' });
    for (const bad of ['https://discord.com', 'https://evil.example', 'http://127.0.0.1:8080', 'null', '', 'file://', 'chrome-extension://id/path']) {
      const res = await upgradeRequest(srv.port, 'secret-tok', bad);
      expect(res.status).toBe(403);
    }
    const wrongTok = await upgradeRequest(srv.port, 'wrong', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
    expect(wrongTok.status).toBe(403);
  });

  test('accepts absent Origin and browser extension origins', async () => {
    const srv = startBridge({ token: 'secret-tok' });
    for (const origin of [undefined, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'moz-extension://12345678-1234-1234-1234-123456789abc']) {
      const ws = await openWs(srv.port, 'secret-tok', origin);
      expect(srv.connected).toBe(true);
      const closed = new Promise<void>((r) => ws.addEventListener('close', () => r(), { once: true }));
      ws.close();
      await closed;
    }
  });

  test('closes prior socket cleanly on reconnect without triggering a spurious disconnect', async () => {
    let connects = 0;
    let disconnects = 0;
    let disconnectResolve: (() => void) | null = null;
    const srv = startBridge({
      token: 'secret-tok',
      onConnect: () => {
        connects++;
      },
      onDisconnect: () => {
        disconnects++;
        disconnectResolve?.();
      },
    });

    const ws1 = await openWs(srv.port, 'secret-tok', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
    expect(connects).toBe(1);
    expect(srv.connected).toBe(true);

    const ws1Closed = new Promise<CloseEvent>((r) => ws1.addEventListener('close', (e) => r(e), { once: true }));
    const ws2 = await openWs(srv.port, 'secret-tok', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
    const closeEv = await ws1Closed;
    expect(closeEv.code).toBe(1000);
    expect(connects).toBe(2);
    expect(disconnects).toBe(0);
    expect(srv.connected).toBe(true);

    // Commands go to the replacement socket and resolve normally.
    ws2.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.t === 'cmd') ws2.send(JSON.stringify({ t: 'reply', id: msg.id, ok: true, result: { pong: true } }));
    });
    const res = await srv.request({ kind: 'ping' } as any);
    expect(res).toEqual({ pong: true });

    const disconnected = new Promise<void>((r) => {
      disconnectResolve = r;
    });
    ws2.close();
    await disconnected;
    expect(disconnects).toBe(1);
    expect(srv.connected).toBe(false);
  });
});
