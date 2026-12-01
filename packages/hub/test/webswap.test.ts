/** POST /api/web: a new web build served without a restart (server.ts swapWeb, docs/deploy.md "The web app alone"). */
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubServer, webDirBeside } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

function release(root: string, name: string, page: string): string {
  const dist = join(root, 'releases', name, 'packages/web/dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), `<!doctype html><title>${page}</title>`);
  writeFileSync(join(dist, 'sw.js'), `// ${page}`);
  return dist;
}

test('only the web build of a release beside the one the hub started from', () => {
  const root = mkdtempSync(join(tmpdir(), 'dither-webswap-dirs-'));
  try {
    const a = release(root, 'aaa', 'a');
    const b = release(root, 'bbb', 'b');
    mkdirSync(join(root, 'elsewhere/x/packages/web/dist'), { recursive: true });
    writeFileSync(join(root, 'elsewhere/x/packages/web/dist/index.html'), '');
    expect(webDirBeside(a, b)).toBe(b);
    expect(webDirBeside(a, a)).toBe(a);
    expect(webDirBeside(a, join(b, '..'))).toBeNull();
    expect(webDirBeside(a, join(root, 'elsewhere/x/packages/web/dist'))).toBeNull();
    expect(webDirBeside(a, join(root, 'releases/ccc/packages/web/dist'))).toBeNull();
    expect(webDirBeside(a, `${b}/../../../../bbb/packages/web/dist`)).toBe(b);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the service token swaps the build: pages hear it on the socket, and the next ask gets the new files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dither-webswap-'));
  const data = join(root, 'data');
  mkdirSync(data);
  const a = release(root, 'aaa', 'a');
  const b = release(root, 'bbb', 'b');
  const store = new Store(join(data, 'hub.sqlite'), (raw) => raw ?? null);
  const hub = new HubServer(store, { authorize: () => null, online: () => false } as any, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: data, webDist: a, secret: 's' });
  const port = hub.start().port!;
  const base = `http://127.0.0.1:${port}`;
  const token = { authorization: `Bearer ${readFileSync(join(data, 'api.token'), 'utf8').trim()}` };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: token } as any);
  const open = new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  try {
    const page = () => fetch(`${base}/`).then((r) => r.text());
    expect(await page()).toContain('<title>a</title>');
    await open;
    const heard = new Promise<string>((r) => (ws.onmessage = (e) => String(e.data).includes('webBuild') && r(String(e.data))));
    // Nobody else may, and never a folder that is not a release's web build.
    const post = (dir: string, headers: Record<string, string> = token) => fetch(`${base}/api/web`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ dir }) });
    expect((await post(b, {})).status).toBe(401);
    expect((await post(root)).status).toBe(400);
    expect(await page()).toContain('<title>a</title>');
    expect((await post(b)).status).toBe(200);
    expect(JSON.parse(await heard)).toEqual([{ t: 'webBuild' }]);
    expect(await page()).toContain('<title>b</title>');
    expect(await fetch(`${base}/sw.js`).then((r) => r.text())).toBe('// b');
    // And back, as a failed check does.
    expect((await post(a)).status).toBe(200);
    expect(await page()).toContain('<title>a</title>');
  } finally {
    ws.close();
    hub.stop();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
