import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { MAX_UPLOAD } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const MB = 1024 * 1024;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('Store dynamic upload limits', () => {
  test('persists and clears account and space uploadLimits and resolves across threads and categories', () => {
    const store = new Store(':memory:', mediaSigner('s'));
    const free = store.createAccount({ network: 'discord', label: 'free', color: '#111', adapter: 'discord' });
    const nitro = store.createAccount({ network: 'discord', label: 'nitro', color: '#222', adapter: 'discord' });
    store.ingest(nitro, { t: 'uploadLimits', limits: { bytes: 500 * MB, source: 'Nitro' } });

    // Guild -> category -> channel -> thread
    store.ingest(free, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild', uploadLimits: { bytes: 50 * MB, source: 'server boost level 2' } } });
    store.ingest(free, { t: 'space', space: { nativeId: 'cat1', kind: 'section', name: 'Cat', parents: [{ nativeId: 'g1' }] } });
    store.ingest(free, { t: 'conversation', conversation: { nativeId: 'ch1', shape: 'channel', name: 'general', spaces: [{ nativeId: 'cat1' }] } });
    store.ingest(free, { t: 'conversation', conversation: { nativeId: 'th1', shape: 'thread', name: 'thread', parentConversation: 'ch1' } });
    store.ingest(free, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct' } });
    store.ingest(nitro, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct' } });

    const thId = hubId('cnv', 'discord', 'th1');
    const dmId = hubId('cnv', 'discord', 'dm1');
    const gId = hubId('spc', 'discord', 'g1');

    // Thread inherits boosted guild limit even for the free account.
    expect(store.effectiveAttachmentLimit(thId, free.id)).toEqual({
      bytes: MAX_UPLOAD,
      platformBytes: 50 * MB,
      files: 10,
      source: 'server boost level 2',
    });
    // DM uses each account's own limit.
    expect(store.effectiveAttachmentLimit(dmId, free.id)).toEqual({ bytes: 10 * MB, files: 10 });
    expect(store.effectiveAttachmentLimit(dmId, nitro.id)).toEqual({
      bytes: MAX_UPLOAD,
      platformBytes: 500 * MB,
      files: 10,
      source: 'Nitro',
    });

    // Views expose the limits.
    expect(store.accountView(store.account(nitro.id)!).uploadLimits).toEqual({ bytes: 500 * MB, source: 'Nitro' });
    expect(store.spaceView(store.one('SELECT * FROM space WHERE id = ?', gId)!).uploadLimits).toEqual({ bytes: 50 * MB, source: 'server boost level 2' });

    // Omitting uploadLimits on a SpaceFact preserves the stored value; passing null clears it.
    store.ingest(free, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild renamed' } });
    expect(store.effectiveAttachmentLimit(thId, free.id)?.source).toBe('server boost level 2');
    store.ingest(free, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild renamed', uploadLimits: null } });
    expect(store.effectiveAttachmentLimit(thId, free.id)).toEqual({ bytes: 10 * MB, files: 10 });

    // Clearing Nitro returns DM to default 10 MB.
    store.ingest(nitro, { t: 'uploadLimits', limits: null });
    expect(store.effectiveAttachmentLimit(dmId, nitro.id)).toEqual({ bytes: 10 * MB, files: 10 });
    store.db.close();
  });
});

describe('HubServer enforces dynamic limits on send, queue accept, and Send later', () => {
  test('accepts 15 MB on Discord once Nitro is reported, refuses without it, and enforces lower Matrix homeserver limits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-limits-'));
    dirs.push(dir);
    const store = new Store(join(dir, 'hub.sqlite'), mediaSigner('secret'));
    const sent: any[] = [];
    const acc = store.createAccount({ network: 'discord', label: 'main', color: '#5865F2', adapter: 'discord' });
    store.ingest(acc, { t: 'hello', network: 'discord', version: '1', capabilities: ['send', 'sendMedia'] });
    store.ingest(acc, { t: 'status', status: 'online' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct' } });

    const mx = store.createAccount({ network: 'matrix', label: 'mx', color: '#0DBD8B', adapter: 'matrix' });
    store.ingest(mx, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send', 'sendMedia'] });
    store.ingest(mx, { t: 'status', status: 'online' });
    store.ingest(mx, { t: 'uploadLimits', limits: { bytes: 4 * MB, source: 'homeserver' } });
    store.ingest(mx, { t: 'conversation', conversation: { nativeId: '!r:example', shape: 'group', name: 'Room' } });

    const sup = {
      authorize: () => null,
      online: () => true,
      command: async (_aid: string, cmd: any) => {
        sent.push(cmd);
        return { nativeId: `m${sent.length}` };
      },
    } as any;
    const srv = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 'secret' });
    const port = srv.start().port!;
    const base = `http://127.0.0.1:${port}`;
    const dmId = hubId('cnv', 'discord', 'dm1');
    const mxConv = hubId('cnv', 'matrix', '!r:example');
    try {
      const startUpload = async (size: number) => {
        const r = await fetch(`${base}/api/uploads/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'clip.mp4', mime: 'video/mp4', size }),
        });
        expect(r.status).toBe(200);
        return (await r.json()) as P.UploadState;
      };

      // 15 MB declared upload is refused immediately at send queue accept (waitForFiles) when Discord is at 10 MB default.
      const u1 = await startUpload(15 * MB);
      const r1 = await fetch(`${base}/api/conversations/${dmId}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ attachments: [u1.id], ack: 'hub', waitForFiles: true, clientId: 'c1' }),
      });
      expect(r1.status).toBe(413);
      expect((await r1.json()).error).toContain('10 MB');

      // Once Nitro is reported, the same 15 MB upload is accepted (clamped to 25 MB transport cap).
      store.ingest(acc, { t: 'uploadLimits', limits: { bytes: 500 * MB, source: 'Nitro' } });
      const r2 = await fetch(`${base}/api/conversations/${dmId}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ attachments: [u1.id], ack: 'hub', waitForFiles: true, clientId: 'c2' }),
      });
      expect(r2.status).toBe(200);
      expect((await r2.json()).row?.filesComing).toBe(true);

      // Send later rejects a 5 MB upload on a Matrix account whose homeserver cap is 4 MB.
      const u2 = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { 'x-file-name': 'big.bin', 'content-type': 'application/octet-stream' },
        body: new Uint8Array(5 * MB),
      });
      expect(u2.status).toBe(200);
      const { id: up2 } = (await u2.json()) as P.UploadView;
      const sch = await fetch(`${base}/api/scheduled`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: mxConv, accountId: mx.id, attachments: [up2], dueAt: Date.now() + 10 * 60_000 }),
      });
      expect(sch.status).toBe(413);
      expect((await sch.json()).error).toContain('4 MB');
    } finally {
      srv.stop();
      store.db.close();
    }
  });
});
