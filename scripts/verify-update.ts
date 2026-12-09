/**
 * Live PWA/web update lifecycle (packages/web/src/update.ts, pwa.ts, server.ts swapWeb) in headless Chromium against a
 * self-started demo hub on a throwaway data dir and free port:
 *
 *   - web-alone hot-swap (POST /api/web -> WebSocket { t: 'webBuild' } -> dither:webbuild): the page detects the new
 *     build on its own (no restart, no manual reg.update()) and shows the bar without reloading while busy;
 *   - stale-page lazy chunk survival: deleting a lazy chunk (Settings-*.js) from the newly served release while the
 *     open tab stays on the old build still lets the old tab open Settings cleanly from its SW precache;
 *   - out of sight but busy (text typed, an old message jumped to) it waits; once idle, it takes the new build;
 *   - in sight and idle, after QUIET_MS untouched, it takes a new build by itself;
 *   - the bar takes it at once while busy, preserving the typed draft;
 *   - a window out of sight lets a new build in only once no other window is in sight, and then each takes it;
 *   - a second window in sight and busy, updated by the first one's bar, keeps its build and shows the bar;
 *   - a real hub restart with a new build reconnects and offers the bar without reloading a busy page in sight.
 *
 *   bun scripts/verify-update.ts [--web <built dist>]
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch, type Page } from './browser.ts';

const args = process.argv.slice(2);
const root = resolve(import.meta.dir, '..');
const webArg = args.includes('--web') ? resolve(args[args.indexOf('--web') + 1]) : null;
const work = mkdtempSync(join(tmpdir(), 'dither-verify-update-'));
const data = join(work, 'data');
mkdirSync(data, { recursive: true, mode: 0o700 });

const srcDist = webArg ?? join(root, 'packages/web/dist');
if (!webArg) {
  const b = Bun.spawnSync(['bun', 'run', 'web:build'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (b.exitCode !== 0) throw new Error(`web:build failed:\n${b.stderr.toString()}`);
}

const port = await new Promise<number>((done) => {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  done(p);
});
const base = `http://127.0.0.1:${port}`;

let builds = 0;
const originalSw = readFileSync(join(srcDist, 'sw.js'), 'utf8');
/** Copy the built web app into a sibling release dir `<work>/releases/r<n>/packages/web/dist` with a fresh SW build id. */
function makeWebRelease(): { id: string; dir: string } {
  const id = `verify${++builds}${Date.now().toString(36)}`;
  const dir = join(work, 'releases', `r${builds}`, 'packages/web/dist');
  mkdirSync(dir, { recursive: true });
  cpSync(srcDist, dir, { recursive: true });
  writeFileSync(join(dir, 'sw.js'), originalSw.replace(/const BUILD = '[^']*'/, `const BUILD = '${id}'`));
  return { id, dir };
}

let hub: ReturnType<typeof Bun.spawn> | undefined;
async function startHub(webDir: string) {
  hub = Bun.spawn(
    ['bun', 'packages/hub/src/main.ts', '--demo', '--data', data, '--port', String(port), '--host', '127.0.0.1', '--web', webDir],
    {
      cwd: root,
      env: { ...process.env, DITHER_CALENDAR_URL: 'off', DITHER_DEMO_CHATTER: '0', DITHER_CATEGORY_MODEL: 'keyword' },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  );
  for (let i = 0; i < 400; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) return;
    await Bun.sleep(50);
  }
  throw new Error('the demo hub did not start');
}

async function stopHub() {
  if (!hub) return;
  hub.kill('SIGTERM');
  await hub.exited;
  hub = undefined;
}

const r1 = makeWebRelease();
await startHub(r1.dir);
const serviceToken = readFileSync(join(data, 'api.token'), 'utf8').trim();

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};

const api = async <T = any>(path: string): Promise<T> => {
  const r = await fetch(base + path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
};
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
/** Trigger a real web-alone hot-swap on the running hub (POST /api/web -> WebSocket { t: 'webBuild' }). */
async function hotSwapWeb(): Promise<{ id: string; dir: string }> {
  const next = makeWebRelease();
  await post('/api/web', { dir: next.dir }, { authorization: `Bearer ${serviceToken}` });
  return next;
}

const boot = await api('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
// A conversation with history to jump back into: an old message whose window does not reach the latest ones.
const sender = new Set(boot.accounts.filter((a: any) => a.status === 'online' && a.capabilities.includes('send')).map((a: any) => a.id));
const channel = boot.conversations.find((c: any) => c.shape === 'channel' && c.variant === 'text' && c.vantages.some((v: any) => sender.has(v.accountId)));
if (!channel) throw new Error('no channel to write in');
const conv: string = channel.id;
const oldest = await api(`/api/conversations/${conv}/messages?limit=60`);
// Seed well over two pages (>120) so jumping to `old` stays detached even if a post-settle loadNewer fetches one page.
const HISTORY_COUNT = 140;
for (let i = 0; i < HISTORY_COUNT; i++) await post(`/api/conversations/${conv}/send`, { body: `history ${i}` });
const lastHistory = `history ${HISTORY_COUNT - 1}`;
const old: string = (oldest.messages[0] ?? (await api(`/api/conversations/${conv}/messages?limit=60`)).messages[0]).id;

const { page: a, newPage, close } = await launch();
// Focus emulation keeps a page "visible" whatever happens; without it, switching tabs hides it, as on a real device.
await a.send('Emulation.setFocusEmulationEnabled', { enabled: false });
await a.size(1200, 800);

const ready = (p: Page) => p.until(`!!navigator.serviceWorker.controller && !!document.querySelector('.timeline-scroll .msg')`, 20000);
let pingSeq = 0;
/** Waits until the page's SW registration is active AND its /api/live WebSocket is actually receiving frames. */
const liveReady = async (...pages: Page[]) => {
  for (const p of pages) {
    await ready(p);
    await p.until(`performance.getEntriesByName('dither:fresh').length > 0`, 15000);
    await p.until(`navigator.serviceWorker.getRegistration().then(r => !!r?.active)`, 10000);
    // Ensure the initial HTTP GET /messages load has settled before sending a live WebSocket ping.
    await p.until(`document.querySelector('.timeline-scroll')?.textContent?.includes(${JSON.stringify(lastHistory)})`, 15000);
  }
  const token = `live-ping-${++pingSeq}`;
  await post(`/api/conversations/${conv}/send`, { body: token });
  for (const p of pages) {
    await p.until(`document.querySelector('.timeline-scroll')?.textContent?.includes(${JSON.stringify(token)})`, 15000);
  }
};
const swDiag = (p: Page) =>
  p
    .eval(
      `navigator.serviceWorker.getRegistration().then(async r => ({
        ctrl: navigator.serviceWorker.controller?.state ?? null,
        active: r?.active?.state ?? null,
        waiting: r?.waiting?.state ?? null,
        installing: r?.installing?.state ?? null,
        caches: await caches.keys(),
        vis: document.visibilityState,
        bar: !!document.querySelector('.update-bar'),
        val: document.querySelector('.composer textarea')?.value ?? null,
      }))`,
    )
    .catch((e) => String(e));
let tag = 0;
/** Marks the page; a reload forgets it. */
const mark = async (p: Page) => {
  const t = ++tag;
  await p.eval(`window.__verifyMark = ${t}`);
  return t;
};
const kept = (p: Page, t: number) => p.eval<boolean>(`window.__verifyMark === ${t}`).catch(() => false);
const bar = (p: Page) => p.eval<boolean>(`!!document.querySelector('.update-bar')`).catch(() => false);
const activeBuild = (p: Page) => p.eval<string>(`caches.keys().then(ks => ks.filter(k => k.startsWith('dither-shell-')).join(','))`);
const waiting = (p: Page) => p.eval<boolean>(`navigator.serviceWorker.getRegistration().then(r => !!r.waiting)`);
/** Out of sight: another tab in front, as when the app goes to the background. */
let blank: string | null = null;
const hide = async (p: Page) => {
  blank ??= (await p.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
  await p.send('Target.activateTarget', { targetId: blank });
  await p.until(`document.visibilityState === 'hidden'`, 3000);
};
const show = async (p: Page) => {
  await p.send('Page.bringToFront');
  await p.until(`document.visibilityState === 'visible'`, 3000);
};
const type = async (p: Page, text: string) => {
  await p.eval(`(() => { const ta = document.querySelector('.composer textarea'); ta.focus(); })()`);
  await p.send('Input.insertText', { text });
};
const clearText = (p: Page) =>
  p.eval(`(() => { const ta = document.querySelector('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, ''); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
/** Resets pwa.ts's QUIET_MS timer as a user interaction would. */
const touch = (p: Page) => p.eval(`window.dispatchEvent(new Event('pointerdown'))`);

try {
  await a.goto(`${base}/#/inbox/c/${conv}`);
  await liveReady(a);
  // Wait for r1's automatic non-blocking background fill of __LAZY__ into dither-assets-<r1> without visiting Settings.
  const r1Lazy: string[] = JSON.parse(originalSw.match(/const LAZY = '(.*)';/)![1].replace(/\\'/g, "'"));
  await a
    .until(
      `caches.open(${JSON.stringify(`dither-assets-${r1.id}`)}).then(async (c) => { const ks = new Set((await c.keys()).map((r) => new URL(r.url).pathname)); return ${JSON.stringify(r1Lazy)}.every((f) => ks.has(f)); })`,
      20000,
    )
    .then(
      () => check('non-blocking background lazy fill populates dither-assets for r1 without visiting lazy routes', true),
      async () => check('non-blocking background lazy fill populates dither-assets for r1 without visiting lazy routes', false, await swDiag(a)),
    );

  // ------------------------------------------------------------------ web-alone hot-swap via POST /api/web

  await type(a, 'half a thought');
  let t = await mark(a);
  const r2 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.update-bar')`, 15000).then(
    () => check('POST /api/web pushes webBuild and shows the bar without manual check', true),
    async () => check('POST /api/web pushes webBuild and shows the bar without manual check', false, await swDiag(a)),
  );
  // Busy page stays on r1 even past QUIET_MS (4 s) + idleCheck (2 s).
  await Bun.sleep(5000);
  check('a busy tab in sight does not reload by itself', (await kept(a, t)) && (await waiting(a)));

  // ------------------------------------------------------------------ stale-page lazy chunk survival across deploy

  // Simulate r2 replacing hashed lazy chunks: remove Settings-*.js from r2 on disk while tab `a` still runs r1.
  const r2Assets = join(r2.dir, 'assets');
  const removed = readdirSync(r2Assets).filter((f) => /^Settings-.*\.js$/.test(f));
  for (const f of removed) rmSync(join(r2Assets, f));
  check('removed Settings lazy chunk from newly served release', removed.length > 0, removed);
  await touch(a);
  await a.eval(`location.hash = '#/settings'`);
  await a.until(`/Settings/i.test(document.body.innerText) && !!document.querySelector('.settings, .settings-page, [data-page="settings"], h1, h2')`, 10000).then(
    () => check('stale tab still loads lazy Settings chunk from its own SW precache after hub swapped builds', true),
    () => check('stale tab still loads lazy Settings chunk from its own SW precache after hub swapped builds', false),
  );
  check('…without reloading the stale tab', await kept(a, t));
  await touch(a);
  await a.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${conv}`)}`);
  await ready(a);
  await a.until(`document.querySelector('.timeline-scroll')?.textContent?.includes(${JSON.stringify(lastHistory)})`, 15000);
  // Draft is restored on return; ensure composer is non-empty for the hidden+busy test below.
  if (!(await a.eval<boolean>(`document.querySelector('.composer textarea').value.trim() !== ''`))) await type(a, 'half a thought');

  // ------------------------------------------------------------------ out of sight: only once idle

  await a.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${conv}?m=${old}`)}`);
  await a.until(`!!document.querySelector('.jump-latest')`, 10000).then(
    () => check('jumping to an old message leaves the latest out of the window', true),
    () => check('jumping to an old message leaves the latest out of the window', false),
  );
  t = await mark(a);
  await hide(a);
  await Bun.sleep(2500);
  check('out of sight with text typed and an old message open, it waits', (await kept(a, t)) && (await waiting(a)));
  await clearText(a);
  await Bun.sleep(2500);
  check('…the text gone, the old message still open: it still waits past idleCheck', (await kept(a, t)) && (await waiting(a)));
  await a.eval(`document.querySelector('.jump-latest').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('…and back at the latest, out of sight and idle, it takes the new build', true),
    () => check('…and back at the latest, out of sight and idle, it takes the new build', false),
  );
  await show(a);
  await liveReady(a);
  check('…which is the one in control now', (await activeBuild(a)) === `dither-shell-${r2.id}`, await activeBuild(a));
  check('…and no bar after it', !(await bar(a)));

  // ------------------------------------------------------------------ in sight and idle: takes update after QUIET_MS

  t = await mark(a);
  const r3 = await hotSwapWeb();
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('an idle tab in sight takes a new build automatically after QUIET_MS', true),
    async () => check('an idle tab in sight takes a new build automatically after QUIET_MS', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…and runs the new build', (await activeBuild(a)) === `dither-shell-${r3.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ the bar: at once, preserving draft

  await type(a, 'still typing');
  t = await mark(a);
  const r4 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.update-bar')`, 15000);
  await a.eval(`document.querySelector('.update-bar').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('the bar takes the new build at once, even while busy', true),
    async () => check('the bar takes the new build at once, even while busy', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…and the page runs it', (await activeBuild(a)) === `dither-shell-${r4.id}`, await activeBuild(a));
  check('…with the half-written message still in its box', await a.eval<boolean>(`document.querySelector('.composer textarea').value.includes('still typing')`));

  // ------------------------------------------------------------------ another window

  // Keep `a` busy with typed text so `a` stays visible on r4 while we test `b` hiding.
  const b = await newPage(`${base}/#/inbox/c/${conv}`, { newWindow: true });
  await b.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await liveReady(a, b);
  await type(b, 'hold b');
  let ta = await mark(a);
  let tb = await mark(b);
  const r5 = await hotSwapWeb();
  await b.until(`!!document.querySelector('.update-bar')`, 15000);
  // Make `b` out of sight and idle while `a` stays in sight and busy: `b` sends skipWaiting { unlessSeen: true }, so r5 waits.
  await clearText(b);
  const blankB = (await b.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
  await b.send('Target.activateTarget', { targetId: blankB });
  await b.until(`document.visibilityState === 'hidden'`, 3000).catch(() => {});
  check('one window out of sight, the other in sight', (await b.eval(`document.visibilityState`)) === 'hidden' && (await a.eval(`document.visibilityState`)) === 'visible');
  await Bun.sleep(2500);
  check('a window out of sight does not let a new build in while another window is in sight', (await kept(a, ta)) && (await kept(b, tb)) && (await waiting(b)));
  // Now make `a` idle and hidden too: neither is in sight, so r5 activates and both reload.
  await clearText(a);
  await hide(a);
  const both = await Promise.all([a, b].map((p, i) => p.until(`window.__verifyMark !== ${[ta, tb][i]}`, 20000).then(() => true, () => false)));
  check('…once no window is in sight, it goes in, and each takes it', both.every(Boolean), both);
  await show(a);
  await show(b);
  await liveReady(a, b);
  check('…both on the new build', (await activeBuild(a)) === `dither-shell-${r5.id}` && (await activeBuild(b)) === `dither-shell-${r5.id}`, [await activeBuild(a), await activeBuild(b)]);

  // The bar in one window while the other is in sight and busy.
  await type(a, 'busy in a');
  await type(b, 'busy in b');
  ta = await mark(a);
  tb = await mark(b);
  const r6 = await hotSwapWeb();
  await b.until(`!!document.querySelector('.update-bar')`, 15000);
  await a.until(`!!document.querySelector('.update-bar')`, 15000);
  check('both windows are in sight', (await a.eval(`document.visibilityState`)) === 'visible' && (await b.eval(`document.visibilityState`)) === 'visible');
  await b.eval(`document.querySelector('.update-bar').click()`);
  await b.until(`window.__verifyMark !== ${tb}`, 15000).then(
    () => check('the window whose bar was tapped reloads', true),
    async () => check('the window whose bar was tapped reloads', false, await swDiag(b)),
  );
  await ready(b);
  await Bun.sleep(2500);
  check('the other busy window in sight keeps its build, without a reload', await kept(a, ta));
  check('…and shows the bar', await bar(a));
  await a.eval(`document.querySelector('.update-bar').click()`);
  await a.until(`window.__verifyMark !== ${ta}`, 15000).then(
    () => check('…which reloads it into the new build', true),
    async () => check('…which reloads it into the new build', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…the same one as the other window', (await activeBuild(a)) === `dither-shell-${r6.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ full hub restart with a new build

  // Keep `a` busy so it does not quiet-reload before we assert it stayed open and offered the bar.
  if (!(await a.eval<boolean>(`document.querySelector('.composer textarea').value.trim() !== ''`))) await type(a, 'busy in a');
  t = await mark(a);
  const r7 = makeWebRelease();
  await stopHub();
  await startHub(r7.dir);
  await a.until(`!!document.querySelector('.update-bar')`, 30000).then(
    () => check('a restarted hub with a new build reconnects and shows the bar', true),
    () => check('a restarted hub with a new build reconnects and shows the bar', false),
  );
  await Bun.sleep(2500);
  check('…without reloading the busy page in sight', await kept(a, t));

  const errors = a.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|WebSocket connection/.test(e));
  check('no script errors', !errors.length, errors);
} finally {
  await close();
  await stopHub();
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
