/**
 * In-browser-only static before/after interactive demos for pull requests (docs/testing.md "Interactive demo for a pull request").
 *
 *   bun scripts/pr-demo.ts build [--out <dir>] [--base origin/main] [--only before|after]
 *                                [--scenario <list>] [--routes <hash1,hash2>] [--pr <number>]
 *                                [--title <text>] [--env KEY=VALUE]... [--no-verify]
 *                                [--publish --slug <slug> [--about <text>] [--dry-run]]
 *   bun scripts/pr-demo.ts publish <dir> --slug <slug> [--about <text>] [--dry-run]
 *   bun scripts/pr-demo.ts refresh-wrapper <dir> [dir2...]
 *
 * build: builds the web app with `--base ./` for `before` (at `git merge-base <base> HEAD` in a temp worktree) and
 * `after` (this checkout, into a temp output dir without touching `packages/web/dist`), harvests an ephemeral `--demo`
 * hub for each side into `demo-data/`, injects the standalone browser shim (`demo-shim.js`), writes `meta.json` and
 * the comparison wrapper `index.html`, and verifies the static bundle in headless Chromium with no hub running.
 *
 * publish: uploads `<dir>` via `demo-pub put <slug> <dir>` (override binary with `DEMO_PUB_CMD`) and prints
 * ready-to-paste PR Markdown using the URL returned by `demo-pub` (or `DEMO_PUB_BASE_URL`).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { launch, type Page } from './browser.ts';
import { harvestDemo } from './static-demo/harvest.ts';
import type { DemoMeta, DemoRoutePreset, DemoSide } from './static-demo/types.ts';

const ROOT = resolve(import.meta.dir, '..');
const STATIC_DEMO_DIR = join(import.meta.dir, 'static-demo');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.jxl': 'image/jxl',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const DEFAULT_ROUTES: DemoRoutePreset[] = [
  { label: 'Inbox', hash: '#/inbox' },
  { label: 'Mail', hash: '#/inbox?mail=v:all:*' },
  { label: 'Feed', hash: '#/feed' },
  { label: 'People Graph', hash: '#/people/graph' },
  { label: 'Settings', hash: '#/settings' },
];

/** Patch a built `index.html` to load `./demo-shim.js` first, use relative icon paths, and drop the PWA manifest. */
export function patchIndexHtml(html: string): string {
  let out = html;
  // Remove `<link rel="manifest" ...>` so browsers don't request `/manifest.webmanifest` on a shared origin.
  out = out.replace(/<link\b[^>]*\brel=["']manifest["'][^>]*>\s*/gi, '');
  // Rewrite root-relative icon links (`/icon...`, `/favicon...`) to relative `./...`.
  out = out.replace(/(<link\b[^>]*\bhref=["'])\/((?:icon|favicon)[^"']*["'])/gi, '$1./$2');
  // Inject `./demo-shim.js` as the very first element in `<head>` (before any inline scripts).
  if (!out.includes('./demo-shim.js')) {
    out = out.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n    <script src="./demo-shim.js"></script>`);
  }
  return out;
}

/** Parse `--routes` comma-separated specs (`#/inbox,#/settings` or `Inbox=#/inbox,Graph=#/people/graph`). */
export function parseRoutes(spec: string): DemoRoutePreset[] {
  const parts = spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((part) => {
    const eq = part.indexOf('=');
    const hasLabel = eq > 0 && part.slice(eq + 1).trim().startsWith('#');
    const rawHash = (hasLabel ? part.slice(eq + 1) : part).trim();
    const hash = rawHash.startsWith('#') ? rawHash : `#${rawHash}`;
    if (hasLabel) return { label: part.slice(0, eq).trim(), hash };
    return { label: labelForHash(hash), hash };
  });
}

function labelForHash(hash: string): string {
  const clean = hash.replace(/^#\/?/, '');
  if (!clean || clean === 'inbox') return 'Inbox';
  if (clean.startsWith('inbox?mail=')) return 'Mail';
  if (clean.startsWith('feed')) return 'Feed';
  if (clean === 'people/graph') return 'People Graph';
  if (clean === 'people/same') return 'Same Person';
  if (clean.startsWith('people')) return 'People';
  if (clean.startsWith('settings')) return 'Settings';
  if (clean.startsWith('notices')) return 'Notices';
  if (clean.startsWith('requests')) return 'Requests';
  if (clean.startsWith('search')) return 'Search';
  if (clean.startsWith('model')) return 'How It Sorts';
  if (clean.startsWith('attention')) return 'Attention';
  return clean.split('/')[0].replace(/^\w/, (c) => c.toUpperCase());
}

/** Extract the published URL from `demo-pub` output, falling back to `DEMO_PUB_BASE_URL`. */
export function parseDemoPubUrl(stdout: string, slug: string, baseUrl = process.env.DEMO_PUB_BASE_URL): string {
  const m = /https?:\/\/[^\s"'<>)]+/i.exec(stdout);
  if (m) return m[0].endsWith('/') ? m[0] : `${m[0]}/`;
  const cleanBase = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (cleanBase) return `${cleanBase}/${encodeURIComponent(slug)}/`;
  return `https://demo.example.invalid/${encodeURIComponent(slug)}/`;
}

/** Render ready-to-paste PR Markdown for a published static demo. */
export function prMarkdown(url: string, meta: Pick<DemoMeta, 'title' | 'sides' | 'about'>): string {
  const base = url.endsWith('/') ? url : `${url}/`;
  const hasBefore = meta.sides.includes('before');
  const hasAfter = meta.sides.includes('after');
  const label = hasBefore && hasAfter ? 'Open interactive before/after demo' : 'Open interactive demo';
  const links = [`**[${label}](${base})**`];
  if (hasBefore) links.push(`[Before](${base}before/)`);
  if (hasAfter) links.push(`[After](${base}after/)`);
  links.push(`[Phone view](${base}?viewport=phone)`);
  const lines = ['### Interactive Demo', ''];
  if (meta.about) lines.push(meta.about, '');
  lines.push(links.join(' · '), '', '<sub>Static client-side demo using invented data (no live hub or real accounts).</sub>', '');
  return lines.join('\n');
}

const sh = (cmd: string[], cwd = ROOT, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed in ${cwd}:\n${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
  return r.stdout.toString().trim();
};

function freePort(): number {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

/** Start a clean ephemeral `--demo` hub for harvesting (no ambient DITHER_* vars). */
async function startDemoHub(repoDir: string, webDir: string, dataDir: string, env: Record<string, string>) {
  const port = freePort();
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DITHER_')));
  const proc = Bun.spawn(['bun', 'packages/hub/src/main.ts', '--demo', '--data', dataDir, '--port', String(port), '--host', '127.0.0.1', '--web', webDir], {
    cwd: repoDir,
    env: {
      ...cleanEnv,
      DITHER_CALENDAR_URL: 'off',
      DITHER_DEMO_CHATTER: '0',
      DITHER_INBOX_EXPLORE: '0',
      DITHER_CATEGORY_MODEL: 'keyword',
      ...env,
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  const onExit = () => proc.kill();
  process.on('exit', onExit);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) {
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`demo hub in ${repoDir} did not start`);
    await Bun.sleep(150);
  }
  return {
    url,
    stop: async () => {
      process.off('exit', onExit);
      proc.kill('SIGTERM');
      await proc.exited;
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Bundle `scripts/static-demo/shim.ts` once into browser IIFE JS text. */
export async function bundleShim(): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(STATIC_DEMO_DIR, 'shim.ts')],
    target: 'browser',
    format: 'iife',
    minify: true,
  });
  if (!built.success) {
    throw new Error(`bundling demo-shim.js failed:\n${built.logs.map((l) => l.message).join('\n')}`);
  }
  return built.outputs[0].text();
}

/** Build one side's web app with `--base ./`, patch `index.html`, drop SW/source maps, and write `demo-shim.js`. */
function buildStaticWeb(repoDir: string, sideOutDir: string, shimJs: string): void {
  mkdirSync(sideOutDir, { recursive: true });
  sh(['bunx', '--bun', 'vite', 'build', '--base', './', '--outDir', sideOutDir, '--emptyOutDir'], join(repoDir, 'packages/web'), { VITE_STATIC_DEMO: '1' });
  // Remove service worker & manifest so static demos never register on a shared origin.
  rmSync(join(sideOutDir, 'sw.js'), { force: true });
  rmSync(join(sideOutDir, 'manifest.webmanifest'), { force: true });
  // Drop source maps to keep published bundles compact.
  const assetsDir = join(sideOutDir, 'assets');
  if (existsSync(assetsDir)) {
    for (const f of readdirSync(assetsDir)) {
      if (f.endsWith('.map')) rmSync(join(assetsDir, f), { force: true });
    }
  }
  writeFileSync(join(sideOutDir, 'demo-shim.js'), shimJs);
  const indexPath = join(sideOutDir, 'index.html');
  writeFileSync(indexPath, patchIndexHtml(readFileSync(indexPath, 'utf8')));
}

/** Plain static HTTP server (no hub!) for verifying the built demo directory. */
function serveStatic(rootDir: string) {
  const absRoot = resolve(rootDir);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const target = resolve(absRoot, '.' + normalize('/' + rel));
      if (!target.startsWith(absRoot) || !existsSync(target) || statSync(target).isDirectory()) {
        return new Response('Not found', { status: 404 });
      }
      const ct = CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
      return new Response(Bun.file(target), { headers: { 'content-type': ct, 'cache-control': 'no-store' } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

/** Verify the static demo in headless Chromium against a plain static HTTP server (zero hub). */
async function verifyStaticDemo(outDir: string, sides: DemoSide[]): Promise<void> {
  const srv = serveStatic(outDir);
  const browser = await launch({ jank: null });
  const problems: string[] = [];
  let stage = 'init';
  // Requests and notices are ranked alongside chats and can occupy the first row.
  const conversation = '.sidebar .conv-row:is([data-row^="person:"], [data-row^="cnv_"])';
  try {
    const page: Page = browser.page;
    const urls = new Map<string, string>();
    const say = (msg: string) => problems.push(`${stage}: ${msg}`);
    page.on('Runtime.exceptionThrown', (p) => say(`page error: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`));
    page.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'assert') {
        say(`console.${p.type}: ${p.args.map((a: any) => a.value ?? a.description ?? a.type).join(' ')}`);
      }
    });
    page.on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error' && p.entry.source !== 'network') say(`${p.entry.source}: ${p.entry.text}`);
    });
    page.on('Network.requestWillBeSent', (p) => urls.set(p.requestId, p.request.url));
    page.on('Network.responseReceived', (p) => {
      if (p.response.status >= 400) say(`request failed: ${p.response.status} ${p.response.url}`);
    });
    page.on('Network.loadingFailed', (p) => {
      if (!p.canceled) say(`network failed: ${p.errorText} ${urls.get(p.requestId) ?? '?'}`);
    });

    await page.size(1280, 800, false);

    for (const side of sides) {
      stage = side;
      await page.goto('about:blank');
      await page.goto(`${srv.url}/${side}/#/inbox`);
      await page.until(`!!document.querySelector('.app') && !!document.querySelector('${conversation}')`, 20_000);
      // Click the first conversation row and verify messages load cleanly.
      const clicked = await page.eval<boolean>(`(() => {
        const el = document.querySelector('${conversation}');
        if (!el) return false;
        el.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`${side}: could not click .sidebar .conv-row`);
      await page.until(`!!document.querySelector('.timeline-scroll .msg')`, 15_000);
      // Wait briefly for any late background fetches to settle.
      await Bun.sleep(600);
      console.log(`  verified ${side}/ (app rendered, conversation opened)`);
    }

    // Verify root comparison wrapper
    stage = 'wrapper';
    await page.goto('about:blank');
    await page.goto(`${srv.url}/`);
    await page.until(`!!document.querySelector('.topbar') && document.querySelectorAll('.route-btn').length > 0`, 15_000);
    for (const side of sides) {
      await page.until(
        `(() => {
          const f = document.getElementById('frame-${side}');
          try { return !!f?.contentDocument?.querySelector('.app'); } catch { return false; }
        })()`,
        20_000,
      );
    }
    await Bun.sleep(500);
    // Verify desktop monitor scaling: default full-screen preset (1440x900) scales cleanly in split view
    // so both panes show real desktop layout (innerWidth 1440, not phone layout) without overflow.
    const defaultVp = await page.eval<{ w: string; h: string; scale: number; innerW: number; wrapOverflow: number }>(`(() => {
      const st = document.getElementById('stage');
      const f = document.getElementById('frame-${sides[0]}');
      const w = document.getElementById('wrap-${sides[0]}');
      return {
        w: st?.dataset.viewportW || '',
        h: st?.dataset.viewportH || '',
        scale: Number(st?.dataset.scale || '0'),
        innerW: f?.contentWindow?.innerWidth || 0,
        wrapOverflow: w ? Math.max(w.scrollWidth - w.clientWidth, w.scrollHeight - w.clientHeight) : -1,
      };
    })()`);
    if (defaultVp.w !== '1440' || defaultVp.h !== '900' || defaultVp.innerW !== 1440 || !(defaultVp.scale > 0.2 && defaultVp.scale <= 1) || defaultVp.wrapOverflow > 2) {
      throw new Error(`wrapper: unexpected default desktop scaling state: ${JSON.stringify(defaultVp)}`);
    }
    // Switch to Half screen (960x1020) and Phone (390x844), verifying virtual innerWidth and scaling update cleanly.
    await page.eval(`document.querySelector('[data-vp-group="half"]').click()`);
    await page.until(`document.getElementById('frame-${sides[0]}')?.contentWindow?.innerWidth === 960`, 5_000);
    await page.eval(`document.querySelector('[data-vp-group="phone"]').click()`);
    await page.until(`document.getElementById('frame-${sides[0]}')?.contentWindow?.innerWidth === 390`, 5_000);
    for (const side of sides) await page.until(`!!document.getElementById('frame-${side}')?.contentDocument?.querySelector('.app.phone')`);
    await page.eval(`document.querySelector('[data-vp-group="full"]').click()`);
    await page.until(`document.getElementById('frame-${sides[0]}')?.contentWindow?.innerWidth === 1440`, 5_000);
    console.log(`  verified wrapper index.html (${sides.join(' + ')}, scaled ${defaultVp.w}x${defaultVp.h} @ ${Math.round(defaultVp.scale * 100)}%)`);

    if (sides.includes('before') && sides.includes('after')) {
      // Sync nav in the Phone preset (exercising state.ts listUnder() replaceState+pushState):
      // verify clicking a conversation in `before` syncs `after` with no hash-message ping-pong loop.
      stage = 'wrapper-sync-nav';
      await page.goto('about:blank');
      await page.goto(`${srv.url}/?viewport=phone&route=%23%2Finbox`);
      for (const side of ['before', 'after'] as const) {
        await page.until(
          `(() => {
            const f = document.getElementById('frame-${side}');
            try { return !!f?.contentDocument?.querySelector('.app') && !!f?.contentDocument?.querySelector('${conversation}'); } catch { return false; }
          })()`,
          20_000,
        );
      }
      await page.eval(`(() => {
        window.__demoHashMsgs = [];
        window.addEventListener('message', (ev) => {
          if (ev.data && typeof ev.data === 'object' && ev.data.type === 'dither-demo:hash') {
            window.__demoHashMsgs.push({ side: ev.data.side, hash: ev.data.hash });
          }
        });
      })()`);
      const clickedBefore = await page.eval<boolean>(`(() => {
        const el = document.getElementById('frame-before')?.contentDocument?.querySelector('${conversation}');
        if (!el) return false;
        el.click();
        return true;
      })()`);
      if (!clickedBefore) throw new Error('wrapper-sync-nav: could not click .sidebar .conv-row in before');
      await page.until(
        `(() => {
          const b = document.getElementById('frame-before');
          const a = document.getElementById('frame-after');
          try {
            const bh = b?.contentWindow?.location.hash || '';
            const ah = a?.contentWindow?.location.hash || '';
            return bh.startsWith('#/inbox/c/') && bh === ah && !!a?.contentDocument?.querySelector('.timeline-scroll .msg');
          } catch { return false; }
        })()`,
        15_000,
      );
      await Bun.sleep(300); // wall-clock: allow any postMessage ping-pong loop to surface
      const syncState = await page.eval<{ count: number; msgs: { side: string; hash: string }[]; beforeHash: string; afterHash: string }>(`(() => ({
        count: window.__demoHashMsgs.length,
        msgs: window.__demoHashMsgs,
        beforeHash: document.getElementById('frame-before').contentWindow.location.hash,
        afterHash: document.getElementById('frame-after').contentWindow.location.hash,
      }))()`);
      if (!syncState.beforeHash.startsWith('#/inbox/c/') || syncState.beforeHash !== syncState.afterHash) {
        throw new Error(`wrapper-sync-nav: expected matching #/inbox/c/... hashes, got before=${syncState.beforeHash} after=${syncState.afterHash}`);
      }
      if (syncState.count > 4) {
        throw new Error(`wrapper-sync-nav: expected <= 4 dither-demo:hash messages (no ping-pong), got ${syncState.count}: ${JSON.stringify(syncState.msgs.slice(0, 10))}`);
      }
      console.log(`  verified Sync nav (${syncState.beforeHash}, ${syncState.count} hash msg)`);

      // Sync nav OFF: navigate in `before`, assert `after` stays on the conversation, then re-check and assert snap.
      stage = 'wrapper-sync-off';
      const convHash = syncState.beforeHash;
      const unchecked = await page.eval<boolean>(`(() => {
        const cb = document.getElementById('sync-nav');
        if (!cb) return false;
        cb.click();
        return !cb.checked;
      })()`);
      if (!unchecked) throw new Error('wrapper-sync-off: could not uncheck #sync-nav');
      const clickedPeople = await page.eval<boolean>(`(() => {
        const el = document.getElementById('frame-before')?.contentDocument?.querySelector('.rail button[data-track="people"], .rail button[aria-label="People"], .rail button[title="People"]');
        if (!el) return false;
        el.click();
        return true;
      })()`);
      if (!clickedPeople) throw new Error('wrapper-sync-off: could not click People in before .rail');
      await page.until(
        `(() => {
          try { return (document.getElementById('frame-before')?.contentWindow?.location.hash || '').startsWith('#/people'); } catch { return false; }
        })()`,
        15_000,
      );
      await Bun.sleep(200); // wall-clock: confirm unsynced pane does not receive delayed navigation
      const offState = await page.eval<{ beforeHash: string; afterHash: string }>(`(() => ({
        beforeHash: document.getElementById('frame-before').contentWindow.location.hash,
        afterHash: document.getElementById('frame-after').contentWindow.location.hash,
      }))()`);
      if (!offState.beforeHash.startsWith('#/people')) {
        throw new Error(`wrapper-sync-off: expected before to navigate to #/people, got ${offState.beforeHash}`);
      }
      if (offState.afterHash !== convHash) {
        throw new Error(`wrapper-sync-off: expected after to stay at ${convHash}, got ${offState.afterHash}`);
      }
      const rechecked = await page.eval<boolean>(`(() => {
        const cb = document.getElementById('sync-nav');
        if (!cb) return false;
        cb.click();
        return cb.checked;
      })()`);
      if (!rechecked) throw new Error('wrapper-sync-off: could not re-check #sync-nav');
      await page.until(
        `(() => {
          try {
            const b = document.getElementById('frame-before')?.contentWindow?.location.hash || '';
            const a = document.getElementById('frame-after')?.contentWindow?.location.hash || '';
            return b.startsWith('#/people') && a === b;
          } catch { return false; }
        })()`,
        15_000,
      );
      console.log(`  verified Sync nav OFF -> ON snap (${offState.beforeHash})`);

      // Reset: verify clicking #btn-reset actually reloads both iframe documents (clears window sentinel).
      stage = 'wrapper-reset';
      await page.eval(`(() => {
        document.getElementById('frame-before').contentWindow.__resetSentinel = 1;
        document.getElementById('frame-after').contentWindow.__resetSentinel = 1;
        document.getElementById('btn-reset').click();
      })()`);
      await page.until(
        `(() => {
          for (const side of ['before', 'after']) {
            const f = document.getElementById('frame-' + side);
            try {
              if (!f?.contentWindow || f.contentWindow.__resetSentinel !== undefined) return false;
              if (!f.contentDocument?.querySelector('.app')) return false;
            } catch { return false; }
          }
          return true;
        })()`,
        20_000,
      );
      const openLinkCheck = await page.eval<{ beforeHasR: boolean; afterHasR: boolean }>(`(() => ({
        beforeHasR: new URL(document.getElementById('open-before').href).searchParams.has('r'),
        afterHasR: new URL(document.getElementById('open-after').href).searchParams.has('r'),
      }))()`);
      if (openLinkCheck.beforeHasR || openLinkCheck.afterHasR) {
        throw new Error(`wrapper-reset: Open Before/After links should not carry ?r= param (${JSON.stringify(openLinkCheck)})`);
      }
      await Bun.sleep(300); // wall-clock: allow any post-reload fetches to settle
      console.log('  verified Reset reloads both frames');

      // Sync actions + Settings /api/arrange regression check:
      // 1) Navigate to Settings via preset route button and verify real trusted click on "Pictures in chats"
      //    mirrors to the sibling pane, and selecting an option saves PATCH /api/arrange without crashing.
      // 2) Inject an After-only button and verify clicking it skips cleanly on Before without errors.
      stage = 'wrapper-sync-actions';
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('.route-btn')].find((b) => b.dataset.hash === '#/settings');
        if (btn) btn.click();
        else {
          document.getElementById('frame-before').contentWindow.postMessage({ type: 'dither-demo:set-hash', hash: '#/settings' }, '*');
          document.getElementById('frame-after').contentWindow.postMessage({ type: 'dither-demo:set-hash', hash: '#/settings' }, '*');
        }
      })()`);
      await page.until(
        `(() => {
          const b = document.getElementById('frame-before')?.contentDocument?.querySelector('[data-track="settings: pictures"]');
          const a = document.getElementById('frame-after')?.contentDocument?.querySelector('[data-track="settings: pictures"]');
          return !!b && !!a;
        })()`,
        15_000,
      );
      const beforePicPt = await page.eval<{ x: number; y: number } | null>(`(() => {
        const fr = document.getElementById('frame-before');
        const el = fr?.contentDocument?.querySelector('[data-track="settings: pictures"]');
        if (!fr || !el) return null;
        el.scrollIntoView({ block: 'center' });
        const frRect = fr.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const scale = frRect.width / (fr.offsetWidth || frRect.width);
        return {
          x: Math.round(frRect.left + (elRect.left + elRect.width / 2) * scale),
          y: Math.round(frRect.top + (elRect.top + elRect.height / 2) * scale),
        };
      })()`);
      if (!beforePicPt) throw new Error('wrapper-sync-actions: could not locate Pictures picker in before');
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: beforePicPt.x, y: beforePicPt.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: beforePicPt.x, y: beforePicPt.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: beforePicPt.x, y: beforePicPt.y, button: 'left', clickCount: 1 });
      await page.until(
        `(() => {
          const bPop = document.getElementById('frame-before')?.contentDocument?.querySelector('.kit-pop, [role="listbox"]');
          const aPop = document.getElementById('frame-after')?.contentDocument?.querySelector('.kit-pop, [role="listbox"]');
          return !!bPop && !!aPop;
        })()`,
        5_000,
      );
      // Select a different option on Before via trusted click -> verifies BOTH PATCH /api/arrange (no sort crash)
      // and synced option selection on After.
      const beforeOptPt = await page.eval<{ x: number; y: number } | null>(`(() => {
        const fr = document.getElementById('frame-before');
        const opts = [...(fr?.contentDocument?.querySelectorAll('.kit-pop [role="option"], [role="listbox"] [role="option"]') ?? [])];
        const opt = opts.find((o) => o.getAttribute('aria-selected') !== 'true') ?? opts[0];
        if (!fr || !opt) return null;
        const frRect = fr.getBoundingClientRect();
        const optRect = opt.getBoundingClientRect();
        const scale = frRect.width / (fr.offsetWidth || frRect.width);
        return {
          x: Math.round(frRect.left + (optRect.left + optRect.width / 2) * scale),
          y: Math.round(frRect.top + (optRect.top + optRect.height / 2) * scale),
        };
      })()`);
      if (!beforeOptPt) throw new Error('wrapper-sync-actions: could not locate picker option in before');
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: beforeOptPt.x, y: beforeOptPt.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: beforeOptPt.x, y: beforeOptPt.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: beforeOptPt.x, y: beforeOptPt.y, button: 'left', clickCount: 1 });
      await page.until(
        `(() => {
          const bPop = document.getElementById('frame-before')?.contentDocument?.querySelector('.kit-pop, [role="listbox"]');
          const aPop = document.getElementById('frame-after')?.contentDocument?.querySelector('.kit-pop, [role="listbox"]');
          return !bPop && !aPop;
        })()`,
        5_000,
      );
      const arrangeOk = await page.eval<boolean>(`(() => {
        const bText = document.getElementById('frame-before')?.contentDocument?.body?.textContent ?? '';
        const aText = document.getElementById('frame-after')?.contentDocument?.body?.textContent ?? '';
        return !bText.includes('Something went wrong') && !aText.includes('Something went wrong');
      })()`);
      if (!arrangeOk) throw new Error('wrapper-sync-actions: changing Pictures in Settings crashed an iframe');

      // Divergent control safe-skip: click a button that exists ONLY in After -> Before skips gracefully and wrapper notes it.
      const onlyAfterPt = await page.eval<{ x: number; y: number } | null>(`(() => {
        const fr = document.getElementById('frame-after');
        const doc = fr?.contentDocument;
        if (!fr || !doc) return null;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.textContent = 'After Only Action';
        btn.style.cssText = 'position:fixed;top:12px;left:12px;z-index:99999;padding:8px 12px;';
        doc.body.appendChild(btn);
        const frRect = fr.getBoundingClientRect();
        const r = btn.getBoundingClientRect();
        const scale = frRect.width / (fr.offsetWidth || frRect.width);
        return {
          x: Math.round(frRect.left + (r.left + r.width / 2) * scale),
          y: Math.round(frRect.top + (r.top + r.height / 2) * scale),
        };
      })()`);
      if (onlyAfterPt) {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: onlyAfterPt.x, y: onlyAfterPt.y });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: onlyAfterPt.x, y: onlyAfterPt.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: onlyAfterPt.x, y: onlyAfterPt.y, button: 'left', clickCount: 1 });
        await page.until(
          `(() => (document.getElementById('sync-note')?.textContent || '').includes('Not in Before: After Only Action'))()`,
          5_000,
        );
      }
      console.log('  verified Sync actions (picker open/select, PATCH /api/arrange, and divergent-control safe skip)');
    }
  } finally {
    await browser.close();
    srv.stop();
  }

  if (problems.length) {
    throw new Error(`static demo verification failed with ${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

/** Replace an existing static demo bundle's root `index.html` with the latest `wrapper.html` without touching `before/`, `after/` or `meta.json`. */
export function refreshWrapper(dir: string): string {
  const absDir = resolve(dir);
  const metaPath = join(absDir, 'meta.json');
  if (!existsSync(metaPath)) throw new Error(`${absDir} has no meta.json (not a pr-demo bundle)`);
  const target = join(absDir, 'index.html');
  cpSync(join(STATIC_DEMO_DIR, 'wrapper.html'), target);
  return target;
}

function publishDemo(dir: string, slug: string, opts: { about?: string; dryRun?: boolean }): void {
  const absDir = resolve(dir);
  if (!existsSync(join(absDir, 'index.html'))) throw new Error(`${absDir} has no index.html`);
  if (!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(slug)) throw new Error(`invalid --slug "${slug}" (letters, digits, ., _, -)`);

  const metaPath = join(absDir, 'meta.json');
  let meta: DemoMeta = {
    title: slug,
    baseRef: 'origin/main',
    headSha: '',
    scenario: null,
    builtAt: Date.now(),
    sides: (['before', 'after'] as DemoSide[]).filter((s) => existsSync(join(absDir, s, 'index.html'))),
    routes: DEFAULT_ROUTES,
  };
  if (existsSync(metaPath)) {
    meta = { ...meta, ...(JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<DemoMeta>) };
  }
  if (opts.about) {
    meta.about = opts.about;
    writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  }

  const bin = process.env.DEMO_PUB_CMD || 'demo-pub';
  const cmd = [bin, 'put', slug, absDir];
  let stdout = '';
  if (opts.dryRun) {
    console.log(`--dry-run: would run: ${cmd.join(' ')}`);
  } else {
    const r = Bun.spawnSync(cmd, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) {
      throw new Error(`${cmd.join(' ')} failed:\n${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
    }
    stdout = r.stdout.toString().trim();
    if (stdout) console.log(stdout);
  }

  const url = parseDemoPubUrl(stdout, slug);
  const md = prMarkdown(url, meta);
  writeFileSync(join(absDir, 'demo.md'), md);
  console.log(`\nFor the PR description (also in ${join(absDir, 'demo.md')}):\n\n${md}`);
}

/** Parse `build` subcommand CLI arguments. */
export function parseBuildArgs(args: string[]) {
  const rest = [...args];
  const taking = (name: string) => {
    const out: string[] = [];
    for (let i; (i = rest.indexOf(`--${name}`)) >= 0; ) out.push(rest.splice(i, 2)[1] ?? '');
    return out;
  };
  const flag = (name: string) => {
    const idx = rest.indexOf(`--${name}`);
    if (idx < 0) return false;
    rest.splice(idx, 1);
    return true;
  };

  const out = taking('out')[0];
  const base = taking('base')[0] ?? 'origin/main';
  const only = taking('only')[0] as DemoSide | undefined;
  const scenario = taking('scenario')[0] ?? null;
  const routesSpec = taking('routes')[0];
  const prArg = taking('pr')[0];
  const prNum = prArg ? Number(prArg) : undefined;
  const titleArg = taking('title')[0];
  const doPublish = flag('publish');
  const slug = taking('slug')[0];
  const about = taking('about')[0];
  const dryRun = flag('dry-run');
  const noVerify = flag('no-verify');
  const extraEnv = Object.fromEntries(
    taking('env').map((kv) => {
      const eq = kv.indexOf('=');
      return eq >= 0 ? [kv.slice(0, eq), kv.slice(eq + 1)] : [kv, '1'];
    }),
  );
  if (only && only !== 'before' && only !== 'after') throw new Error('--only wants before or after');
  if (doPublish && !slug) throw new Error('--publish requires --slug <slug>');
  if (prNum !== undefined && (!Number.isInteger(prNum) || prNum < 1)) throw new Error('--pr wants a positive integer');
  if (scenario) extraEnv.DITHER_DEMO_SCENARIO = scenario;

  return { out, base, only, scenario, routesSpec, prNum, titleArg, doPublish, slug, about, dryRun, noVerify, extraEnv };
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const taking = (name: string) => {
    const out: string[] = [];
    for (let i; (i = rest.indexOf(`--${name}`)) >= 0; ) out.push(rest.splice(i, 2)[1] ?? '');
    return out;
  };
  const flag = (name: string) => {
    const idx = rest.indexOf(`--${name}`);
    if (idx < 0) return false;
    rest.splice(idx, 1);
    return true;
  };

  if (verb === 'build') {
    await runBuild();
  } else if (verb === 'publish') {
    const slug = taking('slug')[0];
    const about = taking('about')[0];
    const dryRun = flag('dry-run');
    const dir = rest[0];
    if (!dir || !slug || rest.length > 1) {
      console.error('usage: bun scripts/pr-demo.ts publish <dir> --slug <slug> [--about <text>] [--dry-run]');
      process.exit(2);
    }
    publishDemo(dir, slug, { about, dryRun });
  } else if (verb === 'refresh-wrapper') {
    if (!rest.length) {
      console.error('usage: bun scripts/pr-demo.ts refresh-wrapper <dir> [dir2...]');
      process.exit(2);
    }
    for (const dir of rest) {
      const updated = refreshWrapper(dir);
      console.log(`refreshed ${updated}`);
    }
  } else {
    console.error(
      'usage: bun scripts/pr-demo.ts build [--out <dir>] [--base origin/main] [--only before|after] [--scenario <list>] [--routes <hash1,hash2>] [--pr <number>] [--title <text>] [--env KEY=VALUE]... [--no-verify] [--publish --slug <slug> [--about <text>] [--dry-run]]\n' +
        '       bun scripts/pr-demo.ts publish <dir> --slug <slug> [--about <text>] [--dry-run]\n' +
        '       bun scripts/pr-demo.ts refresh-wrapper <dir> [dir2...]',
    );
    process.exit(2);
  }

  async function runBuild() {
    const parsed = parseBuildArgs(rest);
    const out = resolve(parsed.out ?? mkdtempSync(join(tmpdir(), 'dither-pr-demo-')));
    const { base, only, scenario, routesSpec, prNum, titleArg, doPublish, slug, about, dryRun, noVerify, extraEnv } = parsed;

    mkdirSync(out, { recursive: true });
    const shimJs = await bundleShim();
    const headSha = sh(['git', 'rev-parse', 'HEAD']);
    const headSubject = sh(['git', 'log', '-1', '--format=%s']);
    let baseSha: string | undefined;

    const work = mkdtempSync(join(tmpdir(), 'dither-pr-demo-work-'));
    const stops: (() => Promise<unknown> | unknown)[] = [() => rmSync(work, { recursive: true, force: true })];
    const builtSides: DemoSide[] = [];

    try {
      const sideSpecs: { side: DemoSide; repoDir: string }[] = [];
      if (only !== 'after') {
        baseSha = sh(['git', 'merge-base', base, 'HEAD']);
        const beforeWorktree = join(work, 'before');
        console.log(`before: ${base} at ${baseSha.slice(0, 12)}, building in temp worktree`);
        sh(['git', 'worktree', 'add', '--detach', beforeWorktree, baseSha]);
        stops.push(() => sh(['git', 'worktree', 'remove', '--force', beforeWorktree]));
        sh(['bun', 'install', '--frozen-lockfile'], beforeWorktree);
        sideSpecs.push({ side: 'before', repoDir: beforeWorktree });
      }
      if (only !== 'before') {
        console.log(`after: current checkout at ${headSha.slice(0, 12)}`);
        sideSpecs.push({ side: 'after', repoDir: ROOT });
      }

      for (const spec of sideSpecs) {
        const sideOut = join(out, spec.side);
        console.log(`${spec.side}: building static web app into ${sideOut}`);
        buildStaticWeb(spec.repoDir, sideOut, shimJs);
        const hub = await startDemoHub(spec.repoDir, sideOut, join(work, `data-${spec.side}`), extraEnv);
        try {
          console.log(`${spec.side}: harvesting demo data from ${hub.url}`);
          const manifest = await harvestDemo(hub.url, sideOut, { scenario });
          console.log(
            `${spec.side}: harvested ${Object.keys(manifest.conversations).length} conversations, ${Object.keys(manifest.personChats).length} person chats, ${Object.keys(manifest.mediaMap).length} media links`,
          );
        } finally {
          await hub.stop();
        }
        builtSides.push(spec.side);
      }

      const routes = routesSpec ? parseRoutes(routesSpec) : DEFAULT_ROUTES;
      const meta: DemoMeta = {
        title: titleArg ?? headSubject ?? 'dither-chat PR Demo',
        ...(prNum ? { pr: prNum } : {}),
        baseRef: base,
        ...(baseSha ? { baseSha } : {}),
        headSha,
        scenario,
        builtAt: Date.now(),
        sides: builtSides,
        routes,
        ...(about ? { about } : {}),
      };
      writeFileSync(join(out, 'meta.json'), JSON.stringify(meta, null, 2));
      cpSync(join(STATIC_DEMO_DIR, 'wrapper.html'), join(out, 'index.html'));

      if (!noVerify) {
        console.log('verifying static demo in headless Chromium (no hub)...');
        await verifyStaticDemo(out, builtSides);
      }
    } finally {
      for (const stop of stops.reverse()) {
        await Promise.resolve()
          .then(stop)
          .catch((e) => console.error(`cleanup: ${(e as Error).message}`));
      }
    }

    console.log(`\nstatic demo ready in ${out}`);
    if (doPublish && slug) {
      publishDemo(out, slug, { about, dryRun });
    } else {
      console.log(`Publish with: bun scripts/pr-demo.ts publish ${out} --slug <slug>`);
    }
  }
}
