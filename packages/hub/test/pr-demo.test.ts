/**
 * Static before/after PR demo helpers and harvester (scripts/pr-demo.ts, scripts/static-demo/harvest.ts,
 * docs/testing.md "Interactive demo for a pull request").
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBuildArgs, parseDemoPubUrl, parseRoutes, patchIndexHtml, prMarkdown, refreshWrapper } from '../../../scripts/pr-demo.ts';
import { collectMediaUrls, extForMedia, harvestDemo, mergeMessagePages, rewriteMediaUrls } from '../../../scripts/static-demo/harvest.ts';
import {
  areRoleFamiliesCompatible,
  isEphemeralId,
  normalizeRoleFamily,
  pickBestCandidate,
  scoreTargetMatch,
  type CandidateEntry,
  type TargetDescriptor,
} from '../../../scripts/static-demo/action-sync.ts';
import { installHashBridge, isDivergentBounce, screenKeyOfHash, type HashBridgeOutbound } from '../../../scripts/static-demo/hash-bridge.ts';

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

describe('parseBuildArgs', () => {
  test('parses --pr as a positive integer without double-consuming the flag', () => {
    const parsed = parseBuildArgs(['--out', '/tmp/demo', '--base', 'origin/main', '--pr', '999', '--routes', 'Settings=#/settings,Inbox=#/inbox', '--env', 'FOO=bar', '--no-verify']);
    expect(parsed.out).toBe('/tmp/demo');
    expect(parsed.base).toBe('origin/main');
    expect(parsed.prNum).toBe(999);
    expect(parsed.routesSpec).toBe('Settings=#/settings,Inbox=#/inbox');
    expect(parsed.extraEnv).toEqual({ FOO: 'bar' });
    expect(parsed.noVerify).toBe(true);
  });

  test('leaves prNum undefined when --pr is omitted and rejects non-positive or non-integer values', () => {
    expect(parseBuildArgs([]).prNum).toBeUndefined();
    expect(() => parseBuildArgs(['--pr', '0'])).toThrow('--pr wants a positive integer');
    expect(() => parseBuildArgs(['--pr', '-3'])).toThrow('--pr wants a positive integer');
    expect(() => parseBuildArgs(['--pr', 'abc'])).toThrow('--pr wants a positive integer');
    expect(() => parseBuildArgs(['--pr', '1.5'])).toThrow('--pr wants a positive integer');
  });
});

describe('installHashBridge', () => {
  function createMockFrame(side: 'before' | 'after', initialHash = '#/inbox') {
    let hash = initialHash;
    const baseHref = `https://demo.example.invalid/${side}/`;
    const listeners = {
      hashchange: [] as ((ev: any) => void)[],
      popstate: [] as ((ev: any) => void)[],
      message: [] as ((ev: any) => void)[],
    };
    const posted: HashBridgeOutbound[] = [];
    const microtasks: (() => void)[] = [];
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const pendingHashChanges: { oldURL: string; newURL: string }[] = [];

    const history = {
      pushState(_data: any, _unused: string, url?: string | URL | null) {
        if (typeof url === 'string') {
          const i = url.indexOf('#');
          hash = i >= 0 ? url.slice(i) : '';
        }
      },
      replaceState(_data: any, _unused: string, url?: string | URL | null) {
        if (typeof url === 'string') {
          const i = url.indexOf('#');
          hash = i >= 0 ? url.slice(i) : '';
        }
      },
    };

    installHashBridge(
      {
        getHash: () => hash,
        setHash: (next) => {
          const oldURL = `${baseHref}${hash}`;
          hash = next;
          const newURL = `${baseHref}${hash}`;
          pendingHashChanges.push({ oldURL, newURL });
        },
        getHref: () => `${baseHref}${hash}`,
        hasParent: () => true,
        postToParent: (msg) => posted.push(msg),
        addEventListener: (type, fn) => listeners[type].push(fn),
        removeEventListener: (type, fn) => {
          const idx = listeners[type].indexOf(fn);
          if (idx >= 0) listeners[type].splice(idx, 1);
        },
        history,
        setTimeout: (fn) => {
          const id = nextTimerId++;
          timers.set(id, fn);
          return id;
        },
        clearTimeout: (id) => {
          timers.delete(id);
        },
        queueMicrotask: (fn) => microtasks.push(fn),
      },
      side,
    );

    const flushMicrotasks = () => {
      while (microtasks.length) {
        const fn = microtasks.shift()!;
        fn();
      }
    };

    const fireNextHashChange = () => {
      const ev = pendingHashChanges.shift();
      if (!ev) return false;
      for (const fn of [...listeners.hashchange]) fn(ev);
      flushMicrotasks();
      return true;
    };

    const fireAllTimers = () => {
      for (const [id, fn] of [...timers.entries()]) {
        timers.delete(id);
        fn();
      }
      flushMicrotasks();
    };

    const deliverMessage = (data: unknown) => {
      for (const fn of [...listeners.message]) fn({ data });
      flushMicrotasks();
    };

    return {
      history,
      posted,
      listeners,
      getHash: () => hash,
      flushMicrotasks,
      fireNextHashChange,
      fireAllTimers,
      deliverMessage,
    };
  }

  test('coalesces synchronous replaceState + pushState pairs into one settled hash message', () => {
    const frame = createMockFrame('before', '#/inbox');
    // Simulate phone-width `state.ts` `write()` -> `listUnder()`: replaceState('#/inbox') then pushState('#/inbox/c/cnv_1')
    frame.history.replaceState({ prev: null }, '', '#/inbox');
    frame.history.pushState({ prev: '#/inbox' }, '', '#/inbox/c/cnv_1');
    expect(frame.posted).toEqual([]);
    frame.flushMicrotasks();
    expect(frame.posted).toEqual([{ type: 'dither-demo:hash', side: 'before', hash: '#/inbox/c/cnv_1' }]);
  });

  test('keeps notifications suppressed through the async hashchange macrotask and its phone-layout listUnder writes', () => {
    const frame = createMockFrame('after', '#/inbox');
    // Register a simulated `state.ts` hashchange handler (added after shim loads) that calls
    // `history.replaceState('#/inbox')` then `history.pushState(currentHash)` on phone layout.
    frame.listeners.hashchange.push(() => {
      const target = frame.getHash();
      if (target.startsWith('#/inbox/c/')) {
        frame.history.replaceState({ prev: '#/inbox' }, '', '#/inbox');
        frame.history.pushState({ prev: '#/inbox' }, '', target);
      }
    });

    // Parent syncs `after` to `#/inbox/c/cnv_1`.
    frame.deliverMessage({ type: 'dither-demo:set-hash', hash: '#/inbox/c/cnv_1' });
    // Even after microtasks flush, hashchange macrotask hasn't fired yet and nothing was posted.
    expect(frame.posted).toEqual([]);

    // Now the browser fires the `hashchange` macrotask: `state.ts` runs replaceState + pushState.
    expect(frame.fireNextHashChange()).toBe(true);
    expect(frame.getHash()).toBe('#/inbox/c/cnv_1');
    // Zero echo back to parent (no ping-pong!).
    expect(frame.posted).toEqual([]);

    // Subsequent user navigation in `after` notifies parent normally.
    frame.history.pushState({ prev: '#/inbox/c/cnv_1' }, '', '#/people');
    frame.flushMicrotasks();
    expect(frame.posted).toEqual([{ type: 'dither-demo:hash', side: 'after', hash: '#/people' }]);
  });

  test('stays suppressed across rapid back-to-back set-hash messages and falls back on timer if no hashchange fires', () => {
    const frame = createMockFrame('after', '#/inbox');
    frame.listeners.hashchange.push(() => {
      const target = frame.getHash();
      if (target.startsWith('#/inbox/c/')) {
        frame.history.replaceState({ prev: '#/inbox' }, '', '#/inbox');
        frame.history.pushState({ prev: '#/inbox' }, '', target);
      }
    });

    frame.deliverMessage({ type: 'dither-demo:set-hash', hash: '#/inbox/c/cnv_1' });
    frame.deliverMessage({ type: 'dither-demo:set-hash', hash: '#/inbox/c/cnv_2' });
    // First hashchange (for cnv_1) must not re-enable notify early.
    expect(frame.fireNextHashChange()).toBe(true);
    expect(frame.posted).toEqual([]);
    // Second hashchange (for cnv_2) settles cleanly.
    expect(frame.fireNextHashChange()).toBe(true);
    expect(frame.posted).toEqual([]);

    // Now simulate a set-hash where no hashchange fires: fallback timer clears suppression.
    frame.deliverMessage({ type: 'dither-demo:set-hash', hash: '#/settings' });
    frame.fireAllTimers();
    expect(frame.posted).toEqual([]);
    frame.history.pushState({}, '', '#/feed');
    frame.flushMicrotasks();
    expect(frame.posted).toEqual([{ type: 'dither-demo:hash', side: 'after', hash: '#/feed' }]);
  });
});

describe('refreshWrapper and wrapper.html viewport scaling', () => {
  test('refreshWrapper updates index.html while leaving before/, after/ and meta.json intact, and rejects non-demo dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-refresh-wrapper-'));
    try {
      expect(() => refreshWrapper(dir)).toThrow('has no meta.json');

      mkdirSync(join(dir, 'before'), { recursive: true });
      mkdirSync(join(dir, 'after'), { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ title: 'Keep me' }));
      writeFileSync(join(dir, 'before', 'index.html'), 'before-body');
      writeFileSync(join(dir, 'after', 'index.html'), 'after-body');
      writeFileSync(join(dir, 'index.html'), 'stale-wrapper');

      const out = refreshWrapper(dir);
      expect(out).toBe(join(dir, 'index.html'));
      const html = readFileSync(out, 'utf8');
      expect(html).toContain('viewport-select');
      expect(html).toContain('1440x900');
      expect(html).toContain('1920x1080');
      expect(html).toContain('2560x1440');
      expect(html).toContain('960x1020');
      expect(html).toContain('1280x1380');
      expect(html).toContain('data-vp-group="full"');
      expect(html).toContain('data-vp-group="half"');
      expect(html).toContain('ResizeObserver');
      expect(html).toContain('sync-actions');
      expect(html).toContain('sync-note');
      expect(html).not.toContain('border-radius: 999px');
      expect(readFileSync(join(dir, 'before', 'index.html'), 'utf8')).toBe('before-body');
      expect(readFileSync(join(dir, 'after', 'index.html'), 'utf8')).toBe('after-body');
      expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))).toEqual({ title: 'Keep me' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('hash divergence guard and screenKeyOfHash', () => {
  test('screenKeyOfHash distinguishes Mail from Inbox and strips benign query params', () => {
    expect(screenKeyOfHash('#/inbox')).toBe('#/inbox');
    expect(screenKeyOfHash('#/inbox?mail=v:all:*')).toBe('#/mail');
    expect(screenKeyOfHash('#/inbox?mail=v:updates:*')).toBe('#/mail');
    expect(screenKeyOfHash('#/settings?section=appearance')).toBe('#/settings');
    expect(screenKeyOfHash('#/feed/')).toBe('#/feed');
  });

  test('isDivergentBounce suppresses fallback redirect echoes without blocking normal user navigation', () => {
    const pending = { from: 'after' as const, to: 'before' as const, expected: '#/new-feature', at: 1000 };
    // Before redirected unknown #/new-feature back to #/inbox 80ms later -> divergent bounce!
    expect(isDivergentBounce(pending, 'before', '#/inbox', '#/new-feature', 1080)).toBe(true);
    // After the divergence window expires, user navigating Before is a real navigation.
    expect(isDivergentBounce(pending, 'before', '#/inbox', '#/new-feature', 2500)).toBe(false);
    // Navigation originating from the source side itself is never a bounce.
    expect(isDivergentBounce(pending, 'after', '#/feed', '#/inbox', 1080)).toBe(false);
  });

  test('installHashBridge emits hash-diverged when a router redirects a requested route', () => {
    let hash = '#/inbox';
    const listeners: Record<string, ((ev: any) => void)[]> = { hashchange: [], popstate: [], message: [] };
    const posted: HashBridgeOutbound[] = [];
    const microtasks: (() => void)[] = [];
    const history = {
      pushState(_d: any, _u: string, url?: string | URL | null) {
        if (typeof url === 'string') hash = url.slice(url.indexOf('#'));
      },
      replaceState(_d: any, _u: string, url?: string | URL | null) {
        if (typeof url === 'string') hash = url.slice(url.indexOf('#'));
      },
    };
    installHashBridge(
      {
        getHash: () => hash,
        setHash: (h) => {
          hash = h;
          // Simulate Before's router not knowing `#/new-feature` and redirecting back to `#/inbox`.
          for (const fn of [...listeners.hashchange]) fn({ newURL: `https://demo.example.invalid/before/${h}` });
          if (h === '#/new-feature') history.replaceState({}, '', '#/inbox');
        },
        getHref: () => `https://demo.example.invalid/before/${hash}`,
        hasParent: () => true,
        postToParent: (m) => posted.push(m),
        addEventListener: (t, fn) => listeners[t].push(fn),
        removeEventListener: (t, fn) => {
          listeners[t] = listeners[t].filter((f) => f !== fn);
        },
        history,
        setTimeout: () => 1,
        clearTimeout: () => {},
        queueMicrotask: (fn) => microtasks.push(fn),
      },
      'before',
    );
    for (const fn of listeners.message) fn({ data: { type: 'dither-demo:set-hash', hash: '#/new-feature' } });
    while (microtasks.length) microtasks.shift()!();
    expect(posted).toEqual([
      { type: 'dither-demo:hash-diverged', side: 'before', requested: '#/new-feature', actual: '#/inbox' },
    ]);
  });
});

describe('semantic action-sync matcher', () => {
  test('filters ephemeral generated IDs and normalizes role families', () => {
    expect(isEphemeralId(':r1:')).toBe(true);
    expect(isEphemeralId('kit-pop-4')).toBe(true);
    expect(isEphemeralId('settings-theme')).toBe(false);

    expect(normalizeRoleFamily('button', 'combobox', null, 'listbox', ['kit-trigger'])).toBe('picker');
    expect(normalizeRoleFamily('select')).toBe('picker');
    expect(normalizeRoleFamily('button', 'option')).toBe('option');
    expect(normalizeRoleFamily('input', null, 'checkbox')).toBe('toggle');
    expect(normalizeRoleFamily('textarea')).toBe('input');
    expect(areRoleFamiliesCompatible('picker', 'action')).toBe(true);
    expect(areRoleFamiliesCompatible('input', 'action')).toBe(false);
  });

  test('matches a refactored picker across Before button and After combobox even with different selected text', () => {
    const afterClick: TargetDescriptor = {
      roleFamily: 'picker',
      role: 'combobox',
      rowLabel: 'Pictures in chats',
      ariaLabel: 'Pictures in chats',
      text: 'Rows, uncropped',
      section: 'Appearance',
      inOverlay: false,
    };
    const beforeCandidates: CandidateEntry<string>[] = [
      {
        el: 'dates-picker',
        desc: { roleFamily: 'picker', rowLabel: 'Dates in chats', ariaLabel: 'Dates in chats', text: 'Relative', section: 'Appearance', inOverlay: false },
      },
      {
        el: 'pictures-btn',
        desc: { roleFamily: 'action', ariaLabel: 'Pictures in chats', text: 'Mosaic, six and +N', section: 'Appearance', inOverlay: false },
      },
    ];
    const picked = pickBestCandidate(afterClick, beforeCandidates);
    expect(picked.match).toBe('pictures-btn');
  });

  test('disambiguates identical button labels by section and safely skips missing or overlay-mismatched controls', () => {
    const resetPrivacy: TargetDescriptor = { roleFamily: 'action', text: 'Reset', section: 'Privacy', inOverlay: false };
    const cands: CandidateEntry<string>[] = [
      { el: 'reset-appearance', desc: { roleFamily: 'action', text: 'Reset', section: 'Appearance', inOverlay: false } },
      { el: 'reset-privacy', desc: { roleFamily: 'action', text: 'Reset', section: 'Privacy', inOverlay: false } },
    ];
    expect(pickBestCandidate(resetPrivacy, cands).match).toBe('reset-privacy');

    // Control only in After -> must skip safely instead of clicking a random button.
    const afterOnly: TargetDescriptor = { roleFamily: 'action', text: 'Export graph', section: 'Graph', inOverlay: false };
    expect(pickBestCandidate(afterOnly, cands).match).toBeNull();

    // Overlay option click must never match a non-overlay page button when the overlay is closed on the other side.
    const overlayOpt: TargetDescriptor = { roleFamily: 'option', text: 'Reset', inOverlay: true, overlayLabel: 'Order' };
    expect(scoreTargetMatch(overlayOpt, cands[0].desc)).toBe(-1);
    expect(pickBestCandidate(overlayOpt, cands).match).toBeNull();
  });
});
