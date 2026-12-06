/**
 * Static before/after PR demo helpers and harvester (scripts/pr-demo.ts, scripts/static-demo/harvest.ts,
 * docs/testing.md "Interactive demo for a pull request").
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDemoPubUrl, parseRoutes, patchIndexHtml, prMarkdown } from '../../../scripts/pr-demo.ts';
import { collectMediaUrls, extForMedia, harvestDemo, mergeMessagePages, rewriteMediaUrls } from '../../../scripts/static-demo/harvest.ts';

describe('patchIndexHtml', () => {
  test('injects demo-shim.js first in <head>, rewrites icons, and strips manifest', () => {
    const input = [
      '<!doctype html>',
      '<html>',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <link rel="manifest" href="/manifest.webmanifest" />',
      '    <link rel="icon" href="/icon.svg" type="image/svg+xml" />',
      '    <link rel="apple-touch-icon" href="/icon-180.png" />',
      '    <script>window.__ditherEarly = {};</script>',
      '  </head>',
      '  <body></body>',
      '</html>',
    ].join('\n');

    const out = patchIndexHtml(input);
    expect(out).not.toContain('manifest.webmanifest');
    expect(out).toContain('href="./icon.svg"');
    expect(out).toContain('href="./icon-180.png"');
    const shimIdx = out.indexOf('<script src="./demo-shim.js"></script>');
    const headIdx = out.indexOf('<head>');
    const earlyIdx = out.indexOf('window.__ditherEarly');
    expect(shimIdx).toBeGreaterThan(headIdx);
    expect(shimIdx).toBeLessThan(earlyIdx);
    // Idempotent if called twice
    expect(patchIndexHtml(out)).toBe(out);
  });
});

describe('parseRoutes, parseDemoPubUrl, prMarkdown', () => {
  test('parseRoutes handles plain hashes and Label=hash pairs', () => {
    expect(parseRoutes('#/inbox, People Graph=#/people/graph, #/settings')).toEqual([
      { label: 'Inbox', hash: '#/inbox' },
      { label: 'People Graph', hash: '#/people/graph' },
      { label: 'Settings', hash: '#/settings' },
    ]);
  });

  test('parseDemoPubUrl prefers stdout URL, then baseUrl, then placeholder', () => {
    expect(parseDemoPubUrl('uploaded to https://demos.example.test/pr-42\n', 'pr-42', 'https://fallback.example.test')).toBe('https://demos.example.test/pr-42/');
    expect(parseDemoPubUrl('ok', 'pr-42', 'https://fallback.example.test/')).toBe('https://fallback.example.test/pr-42/');
    expect(parseDemoPubUrl('', 'pr-42', '')).toBe('https://demo.example.invalid/pr-42/');
  });

  test('prMarkdown formats both-sides and single-side demos', () => {
    const both = prMarkdown('https://demos.example.test/pr-10', { title: 'Test', sides: ['before', 'after'], about: 'Sidebar layout tweak' });
    expect(both).toContain('**[Open interactive before/after demo](https://demos.example.test/pr-10/)**');
    expect(both).toContain('[Before](https://demos.example.test/pr-10/before/)');
    expect(both).toContain('[After](https://demos.example.test/pr-10/after/)');
    expect(both).toContain('[Phone view](https://demos.example.test/pr-10/?viewport=phone)');
    expect(both).toContain('Sidebar layout tweak');

    const single = prMarkdown('https://demos.example.test/pr-11/', { title: 'New view', sides: ['after'] });
    expect(single).toContain('**[Open interactive demo](https://demos.example.test/pr-11/)**');
    expect(single).not.toContain('[Before]');
    expect(single).toContain('[After](https://demos.example.test/pr-11/after/)');
  });
});

describe('media rewriting and message pagination helpers', () => {
  test('collectMediaUrls and rewriteMediaUrls walk nested structures and HTML strings', () => {
    const payload = {
      avatar: '/media/signal/abc123?a=acc_1',
      nested: [{ url: '/emoji/discord/123456' }, { html: '<img src="/media/signal/abc123?a=acc_1" />' }],
      sound: '/voice/sounds/join.mp3',
    };
    const found = collectMediaUrls(payload);
    expect([...found].sort()).toEqual(['/emoji/discord/123456', '/media/signal/abc123?a=acc_1', '/voice/sounds/join.mp3']);

    const rewritten = rewriteMediaUrls(payload, {
      '/media/signal/abc123?a=acc_1': './demo-data/media/deadbeef.png',
      '/emoji/discord/123456': './demo-data/media/cafebabe.webp',
      '/voice/sounds/join.mp3': './demo-data/media/11223344.mp3',
    });
    expect(rewritten.avatar).toBe('./demo-data/media/deadbeef.png');
    expect(rewritten.nested[0].url).toBe('./demo-data/media/cafebabe.webp');
    expect(rewritten.nested[1].html).toBe('<img src="./demo-data/media/deadbeef.png" />');
    expect(rewritten.sound).toBe('./demo-data/media/11223344.mp3');
  });

  test('extForMedia resolves extension from MIME or URL fallback', () => {
    expect(extForMedia('/media/demo/x', 'image/png; charset=utf-8')).toBe('png');
    expect(extForMedia('/media/demo/x?name=report.pdf', 'application/octet-stream')).toBe('pdf');
    expect(extForMedia('/media/demo/x', null)).toBe('bin');
  });

  test('mergeMessagePages deduplicates and sorts oldest-first', () => {
    const merged = mergeMessagePages(
      {
        messages: [
          { id: 'm2', ts: 200 },
          { id: 'm3', ts: 300 },
        ],
        identities: [{ id: 'idn_2' }],
        hasMore: true,
      },
      {
        messages: [
          { id: 'm1', ts: 100 },
          { id: 'm2', ts: 200 },
        ],
        identities: [{ id: 'idn_1' }, { id: 'idn_2' }],
        hasMore: false,
      },
    );
    expect(merged.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(merged.identities.map((i) => i.id).sort()).toEqual(['idn_1', 'idn_2']);
    expect(merged.hasMore).toBe(false);
  });
});

describe('harvestDemo against a mock hub', () => {
  test('harvests bootstrap, paginated messages, deduplicated media, mediaInfo, and tolerates 404 optional endpoints', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        const p = u.pathname;
        if (p === '/api/health') return Response.json({ ok: true });
        if (p === '/api/attention/waiting') return Response.json({ waiting: false });
        if (p === '/api/bootstrap') {
          return Response.json({
            selfPersonId: 'per_self',
            accounts: [{ id: 'acc_1', network: 'signal', selfIdentityId: 'idn_self' }],
            persons: [{ id: 'per_1', name: 'Alex' }],
            identities: [{ id: 'idn_1', personId: 'per_1', displayName: 'Alex', avatar: '/media/signal/av1?a=acc_1' }],
            spaces: [],
            conversations: [{ id: 'cnv_1', network: 'signal', shape: 'direct', variant: 'text', peerPersonId: 'per_1', vantages: [{ accountId: 'acc_1', unread: 1, mentions: 0 }] }],
          });
        }
        if (p === '/api/inbox') return Response.json({ items: [], identities: [] });
        if (p === '/api/conversations/cnv_1/messages') {
          if (u.searchParams.get('before')) {
            return Response.json({
              messages: [{ id: 'msg_1', conversationId: 'cnv_1', ts: 1000, body: 'older', attachments: [{ url: '/media/signal/av2' }] }],
              identities: [],
              hasMore: false,
            });
          }
          return Response.json({
            messages: [{ id: 'msg_2', conversationId: 'cnv_1', ts: 2000, body: 'newer', attachments: [] }],
            identities: [],
            hasMore: true,
          });
        }
        if (p === '/media/signal/av1' || p === '/media/signal/av2') {
          if (u.searchParams.get('as') === 'info') {
            return Response.json({ type: 'image/png', size: pngBytes.length, kept: { type: 'image/png', size: pngBytes.length }, sent: 'image/png', as: ['original'] });
          }
          return new Response(pngBytes, { headers: { 'content-type': 'image/png' } });
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    const outDir = mkdtempSync(join(tmpdir(), 'dither-harvest-test-'));
    try {
      const manifest = await harvestDemo(`http://127.0.0.1:${srv.port}`, outDir, { scenario: 'unit' });
      expect(manifest.scenario).toBe('unit');
      expect(manifest.conversations.cnv_1).toBe('conv/cnv_1.json');

      // Both media URLs had identical bytes -> deduplicated to one file on disk
      const rewritten1 = manifest.mediaMap['/media/signal/av1?a=acc_1'];
      const rewritten2 = manifest.mediaMap['/media/signal/av2'];
      expect(rewritten1).toBeDefined();
      expect(rewritten1).toBe(rewritten2);
      expect(rewritten1.startsWith('./demo-data/media/')).toBe(true);
      expect(rewritten1.endsWith('.png')).toBe(true);
      expect(existsSync(join(outDir, rewritten1.slice(2)))).toBe(true);
      expect(manifest.mediaInfo[rewritten1]).toEqual({
        type: 'image/png',
        size: pngBytes.length,
        kept: { type: 'image/png', size: pngBytes.length },
        sent: 'image/png',
        as: ['original'],
      });

      // Conversation merged both pages and rewrote attachment URL
      const convData = JSON.parse(readFileSync(join(outDir, 'demo-data', manifest.conversations.cnv_1), 'utf8'));
      expect(convData.messages.map((m: any) => m.id)).toEqual(['msg_1', 'msg_2']);
      expect(convData.hasMore).toBe(false);
      expect(convData.messages[0].attachments[0].url).toBe(rewritten1);

      // Bootstrap rewrote identity avatar
      const bootData = JSON.parse(readFileSync(join(outDir, 'demo-data/bootstrap.json'), 'utf8'));
      expect(bootData.identities[0].avatar).toBe(rewritten1);
    } finally {
      srv.stop(true);
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
