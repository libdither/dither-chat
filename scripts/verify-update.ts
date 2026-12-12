/**
 * Live PWA/web update lifecycle (packages/web/src/update.ts, pwa.ts, Offline.tsx, InboxStatus.tsx, server.ts swapWeb)
 * in headless Chromium against a self-started demo hub on a throwaway data dir and free port:
 *
 *   - background lazy fill populates dither-assets for r1 without visiting lazy routes;
 *   - first switch on a fresh device (no timing history yet) waits even when quiet & idle or hidden, showing the quiet
 *     indicators (rail logo dot + inbox status line, never a floating .update-bar);
 *   - stale-page lazy chunk survival: deleting Settings-*.js from the newly served release while the open tab stays on
 *     the old build still lets the old tab open Settings cleanly from its SW precache;
 *   - manual switch from the anchored popover shows immediate progress feedback across a slow SW activation, reloads,
 *     and records the real foreground switch time in localStorage;
 *   - fast device (< 2 s history): real incoming ringing call, real live call, active media playback, typed draft, and
 *     detached history each prevent auto-switching; once clear, the page switches automatically without clicking;
 *   - slow device (>= 2 s history): shows predicted duration ("~3.2 s"), waits even when quiet & idle AND when hidden,
 *     and switches on demand from the rail logo popover while preserving typed drafts;
 *   - stalled SW activation surfaces "Taking longer than usual" + "Reload anyway" and recovers cleanly;
 *   - phone viewport shows the update indicator in HeadOrb, opens the popover within the viewport, and yields priority
 *     to the amber offline orb when the network drops;
 *   - multi-window safety (unlessSeen + stale busy window) and full hub restart with a new build.
 *
 *   bun scripts/verify-update.ts [--web <built dist>]
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, type Page } from './browser.ts';
import { resolveWebDist, startDemoHub } from './demo-harness.ts';

const work = mkdtempSync(join(tmpdir(), 'dither-verify-update-'));
const data = join(work, 'data');
mkdirSync(data, { recursive: true, mode: 0o700 });

const srcDist = await resolveWebDist({ build: 'always' });

let builds = 0;
const originalSw = readFileSync(join(srcDist, 'sw.js'), 'utf8');
/** Copy the built web app into a sibling release dir `<work>/releases/r<n>/packages/web/dist` with a fresh SW build id. */
function makeWebRelease(opts: { activateDelayMs?: number; blockSkipWaiting?: boolean } = {}): { id: string; dir: string } {
  const id = `verify${++builds}${Date.now().toString(36)}`;
  const dir = join(work, 'releases', `r${builds}`, 'packages/web/dist');
  mkdirSync(dir, { recursive: true });
  cpSync(srcDist, dir, { recursive: true });
  let sw = originalSw.replace(/const BUILD = '[^']*'/, `const BUILD = '${id}'`);
  if (opts.activateDelayMs) {
    sw = sw.replace(
      'carryLazy()\n      .then(() => caches.keys())',
      `new Promise((r) => setTimeout(r, ${opts.activateDelayMs})).then(() => carryLazy())\n      .then(() => caches.keys())`,
    );
  }
  if (opts.blockSkipWaiting) {
    sw = sw.replace("if (e.data === 'skipWaiting') void self.skipWaiting();", "if (e.data === 'skipWaiting') return;");
  }
  writeFileSync(join(dir, 'sw.js'), sw);
  return { id, dir };
}

const r1 = makeWebRelease();
const hub = await startDemoHub({
  workDir: work,
  dataDir: data,
  web: r1.dir,
  env: { DITHER_CATEGORY_MODEL: 'keyword' },
  logFile: join(work, 'hub.log'),
});
const base = hub.url;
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
async function hotSwapWeb(opts?: { activateDelayMs?: number; blockSkipWaiting?: boolean }): Promise<{ id: string; dir: string }> {
  const next = makeWebRelease(opts);
  await post('/api/web', { dir: next.dir }, { authorization: `Bearer ${serviceToken}` });
  return next;
}

const boot = await api('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
const sender = new Set(boot.accounts.filter((a: any) => a.status === 'online' && a.capabilities.includes('send')).map((a: any) => a.id));
const channel = boot.conversations.find((c: any) => c.shape === 'channel' && c.variant === 'text' && c.vantages.some((v: any) => sender.has(v.accountId)));
if (!channel) throw new Error('no channel to write in');
const conv: string = channel.id;
const oldest = await api(`/api/conversations/${conv}/messages?limit=60`);
const HISTORY_COUNT = 140;
for (let i = 0; i < HISTORY_COUNT; i++) await post(`/api/conversations/${conv}/send`, { body: `history ${i}` });
const lastHistory = `history ${HISTORY_COUNT - 1}`;
const old: string = (oldest.messages[0] ?? (await api(`/api/conversations/${conv}/messages?limit=60`)).messages[0]).id;

// Pick a Discord DM on the main demo account for the real ringing / active call guard checks.
const MAIN = 'acc_demo-discord-main';
const dm = boot.conversations.find((c: any) => c.shape === 'direct' && c.network === 'discord' && c.vantages.some((v: any) => v.accountId === MAIN));
const selfId = boot.accounts.find((a: any) => a.id === MAIN)?.selfIdentityId as string | undefined;
const peer = dm && selfId ? boot.identities.find((i: any) => i.id === dm.participantIds.find((id: string) => id !== selfId)) : null;
if (!dm || !peer) throw new Error('no Discord DM in demo world for call test');

const MEDIA_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const { page: a, newPage, close } = await launch({ args: MEDIA_ARGS });
const room = await launch({ args: MEDIA_ARGS });
// Focus emulation keeps a page "visible" whatever happens; without it, switching tabs hides it, as on a real device.
await a.send('Emulation.setFocusEmulationEnabled', { enabled: false });
await a.size(1200, 800);

const HISTORY_KEY = 'dither-chat:update-switch-ms';
// Exercise the same update decision as the periodic check, with a quiet page, and
// observe any attempt to activate the worker before the asynchronous reload.
const checkIdle = (p: Page) => p.eval(`(() => {
  const now = performance.now.bind(performance);
  const send = ServiceWorker.prototype.postMessage;
  let requested = false;
  try {
    performance.now = () => now() + 5000;
    ServiceWorker.prototype.postMessage = function(message, ...rest) {
      if (message === 'skipWaiting' || message?.t === 'skipWaiting') requested = true;
      return send.call(this, message, ...rest);
    };
    window.dispatchEvent(new StorageEvent('storage', {key: ${JSON.stringify(HISTORY_KEY)}}));
  } finally {
    delete performance.now;
    ServiceWorker.prototype.postMessage = send;
  }
  if (requested) throw new Error('busy page asked to activate a waiting worker');
})()`);
const ready = (p: Page) => p.until(`!!navigator.serviceWorker.controller && !!document.querySelector('.timeline-scroll .msg')`, 20000);
let pingSeq = 0;
const liveReady = async (...pages: Page[]) => {
  for (const p of pages) {
    await ready(p);
    await p.until(`performance.getEntriesByName('dither:fresh').length > 0`, 15000);
    await p.until(`navigator.serviceWorker.getRegistration().then(r => !!r?.active)`, 10000);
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
        trigger: !!document.querySelector('[data-update-trigger]'),
        rail: document.querySelector('[data-update-rail]')?.getAttribute('data-update-rail') ?? null,
        pop: document.querySelector('[data-update-pop]')?.getAttribute('data-update-phase') ?? null,
        history: localStorage.getItem(${JSON.stringify(HISTORY_KEY)}),
        val: document.querySelector('.composer textarea')?.value ?? null,
      }))`,
    )
    .catch((e) => String(e));
let tag = 0;
const mark = async (p: Page) => {
  const t = ++tag;
  await p.eval(`window.__verifyMark = ${t}`);
  return t;
};
const kept = (p: Page, t: number) => p.eval<boolean>(`window.__verifyMark === ${t}`).catch(() => false);
const hasUpdateTrigger = (p: Page) => p.eval<boolean>(`!!document.querySelector('[data-update-trigger]')`).catch(() => false);
const activeBuild = (p: Page) => p.eval<string>(`caches.keys().then(ks => ks.filter(k => k.startsWith('dither-shell-')).join(','))`);
const waiting = (p: Page) => p.eval<boolean>(`navigator.serviceWorker.getRegistration().then(r => !!r.waiting)`);
const readHistory = (p: Page) => p.eval<number[]>(`JSON.parse(localStorage.getItem(${JSON.stringify(HISTORY_KEY)}) || '[]')`);
const seedHistory = (p: Page, xs: number[]) =>
  p.eval(`(() => { localStorage.setItem(${JSON.stringify(HISTORY_KEY)}, ${JSON.stringify(JSON.stringify(xs))}); window.dispatchEvent(new StorageEvent('storage', { key: ${JSON.stringify(HISTORY_KEY)} })); })()`);
const openUpdatePopover = async (p: Page, sel = '.inbox-head [data-update-trigger]') => {
  await p.until(`!!document.querySelector(${JSON.stringify(sel)})`, 15000);
  await p.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
  await p.until(`!!document.querySelector('[data-update-pop]')`, 5000);
};
const closePopoverEsc = async (p: Page) => {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.until(`!document.querySelector('[data-update-pop]')`, 5000);
};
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
const touch = (p: Page) => p.eval(`window.dispatchEvent(new Event('pointerdown'))`);

// Minimal valid 15-second silent PCM WAV (8 kHz mono 8-bit) so real HTMLAudioElement.play() stays playing across the wait check.
const SILENT_WAV_DATA_URL = (() => {
  const sampleRate = 8000;
  const numSamples = sampleRate * 15;
  const buf = new Uint8Array(44 + numSamples);
  const dv = new DataView(buf.buffer);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
  };
  str(0, 'RIFF');
  dv.setUint32(4, 36 + numSamples, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate, true);
  dv.setUint16(32, 1, true);
  dv.setUint16(34, 8, true);
  str(36, 'data');
  dv.setUint32(40, numSamples, true);
  buf.fill(128, 44);
  return `data:audio/wav;base64,${Buffer.from(buf).toString('base64')}`;
})();

try {
  await room.page.goto(`${base}/demo/callroom.html`);
  await room.page.until(`/Open/.test(document.getElementById('status')?.textContent || '')`, 15000);

  await a.goto(`${base}/?calls=1#/inbox/c/${conv}`);
  await liveReady(a);
  // Enable bridge call mode for the real demo call guard checks later.
  await a.eval(
    `localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), callMode: 'bridge' }))`,
  );

  // ------------------------------------------------------------------ 1. background lazy fill on r1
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

  // ------------------------------------------------------------------ 2. first switch (no history) waits + quiet UI
  let t = await mark(a);
  const r2 = await hotSwapWeb({ activateDelayMs: 900 });
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000).then(
    () => check('POST /api/web pushes webBuild and shows quiet update indicator in inbox status', true),
    async () => check('POST /api/web pushes webBuild and shows quiet update indicator in inbox status', false, await swDiag(a)),
  );
  check(
    'no floating .update-bar; rail logo carries quiet update badge',
    await a.eval<boolean>(`!document.querySelector('.update-bar') && document.querySelector('[data-update-rail]')?.getAttribute('data-update-rail') === 'ready' && !!document.querySelector('.rail-logo .rail-mail-dot')`),
  );
  // Completely idle in sight past QUIET_MS (4 s) + idleCheck (2 s): first switch still waits because no history exists yet.
  await Bun.sleep(5000);
  check('first switch (no history) waits even when idle and untouched in sight', (await kept(a, t)) && (await waiting(a)));
  await hide(a);
  await Bun.sleep(2500);
  check('first switch (no history) also waits when hidden and idle', (await kept(a, t)) && (await waiting(a)));
  await show(a);

  // ------------------------------------------------------------------ 3. stale-page lazy chunk survival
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
  await liveReady(a);

  // ------------------------------------------------------------------ 4. manual switch popover + live progress + timing capture
  await openUpdatePopover(a);
  check(
    'first-switch popover explains it will time the switch and offers Switch now',
    await a.eval<boolean>(`(() => { const p = document.querySelector('[data-update-pop]'); return !!p && /First switch/i.test(p.textContent || '') && !!p.querySelector('[data-update-switch]'); })()`),
  );
  // Observe the activating -> reloading DOM transition synchronously in-page and persist it in sessionStorage
  // so a fast 0ms location.reload() right after phase='reloading' can never slip between 100ms CDP polls.
  await a.eval(`(() => {
    sessionStorage.removeItem('__verifyUpdateReloadingPop');
    const record = () => {
      const pop = document.querySelector('[data-update-pop]');
      if (pop?.getAttribute('data-update-phase') === 'reloading') {
        sessionStorage.setItem('__verifyUpdateReloadingPop', '1');
      }
    };
    const mo = new MutationObserver(record);
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-update-phase'] });
    record();
  })()`);
  await a.eval(`document.querySelector('[data-update-switch]').click()`);
  // Because r2 has a 900 ms activate delay, pre-reload progress UI is deterministically observable before reload commits.
  const sawProgress = await a
    .until(
      `(() => {
        const pop = document.querySelector('[data-update-pop]');
        const phase = pop?.getAttribute('data-update-phase');
        const bar = pop?.querySelector('[role="progressbar"]');
        const rail = document.querySelector('[data-update-rail]');
        const statusBar = document.querySelector('.inbox-status-bar-fill');
        const btn = pop?.querySelector('button[disabled]');
        return (phase === 'activating' || phase === 'reloading') && !!bar && rail?.getAttribute('data-update-rail') === 'switching' && !!statusBar && /Switching/i.test(btn?.textContent || '');
      })()`,
      5000,
    )
    .then(() => true, () => false);
  check('clicking Switch now immediately shows progress bar, switching orb, inbox progress line, and disabled button', sawProgress);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('…then reloads into the new build', true),
    async () => check('…then reloads into the new build', false, await swDiag(a)),
  );
  const stayedOpenInReloading = await a.eval<boolean>(`sessionStorage.getItem('__verifyUpdateReloadingPop') === '1'`);
  check('update popover stays open across the activating -> reloading SW handoff', stayedOpenInReloading);
  await liveReady(a);
  check('…now running r2', (await activeBuild(a)) === `dither-shell-${r2.id}`, await activeBuild(a));
  const recorded = await readHistory(a);
  check('foreground switch duration was measured and stored in localStorage', recorded.length === 1 && recorded[0] >= 800 && recorded[0] < 30_000, recorded);
  check('no update trigger remains after reload completes', !(await hasUpdateTrigger(a)));

  // ------------------------------------------------------------------ 5. fast device (< 2 s): real ringing & active call block auto-switch
  await seedHistory(a, [650, 750, 700]);
  t = await mark(a);
  await post(`/api/accounts/${MAIN}/action`, { action: 'ring', args: { conversation: dm.nativeId, caller: peer.nativeId } });
  await a.until(`!!document.querySelector('[data-track="answer call"]')`, 10000).then(
    () => check('real incoming demo call rings in the app', true),
    () => check('real incoming demo call rings in the app', false),
  );
  const r3 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await checkIdle(a);
  check('fast device (< 2 s) waits instead of interrupting an incoming ringing call', (await kept(a, t)) && (await waiting(a)));
  await openUpdatePopover(a);
  check(
    'popover warns about the ringing call and labels button Switch anyway',
    await a.eval<boolean>(`(() => { const p = document.querySelector('[data-update-pop]'); return /call is ringing/i.test(p?.textContent || '') && /Switch anyway/i.test(p?.querySelector('[data-update-switch]')?.textContent || ''); })()`),
  );
  await closePopoverEsc(a);

  // Answer into a real active call: still must not auto-switch.
  await a.eval(`document.querySelector('[data-track="answer call"]').click()`);
  await a.until(`!!document.querySelector('[data-call-connected]')`, 20000).then(
    () => check('answering joins the live demo call', true),
    () => check('answering joins the live demo call', false),
  );
  await checkIdle(a);
  check('fast device (< 2 s) waits instead of interrupting an ongoing live call', (await kept(a, t)) && (await waiting(a)));
  await openUpdatePopover(a);
  check(
    'popover warns about the active call and labels button Switch anyway',
    await a.eval<boolean>(`(() => { const p = document.querySelector('[data-update-pop]'); return /in a call/i.test(p?.textContent || '') && /Switch anyway/i.test(p?.querySelector('[data-update-switch]')?.textContent || ''); })()`),
  );
  await closePopoverEsc(a);

  // Leave the call -> once quiet & idle on this fast (< 2 s) device, it switches automatically without clicking!
  await a.eval(`document.querySelector('.call-btn.leave, [data-track="leave call"]').click()`);
  await a.until(`!document.querySelector('[data-call-phase]')`, 10000);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('once the call ends and the page is idle, fast device (< 2 s) switches automatically', true),
    async () => check('once the call ends and the page is idle, fast device (< 2 s) switches automatically', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…now running r3', (await activeBuild(a)) === `dither-shell-${r3.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ 6. fast device (< 2 s): playing media blocks auto-switch
  await seedHistory(a, [650, 750, 700]);
  t = await mark(a);
  const playingStarted = await a.eval<boolean>(`(async () => {
    const el = document.createElement('audio');
    el.id = 'verify-audio';
    el.src = ${JSON.stringify(SILENT_WAV_DATA_URL)};
    document.body.append(el);
    await el.play();
    return !el.paused;
  })()`);
  check('real audio element starts playing in page', playingStarted);
  const r4 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await checkIdle(a);
  check('fast device (< 2 s) waits instead of interrupting playing audio', (await kept(a, t)) && (await waiting(a)));
  await openUpdatePopover(a);
  check(
    'popover explains it is waiting on media playing',
    await a.eval<boolean>(`/media playing/i.test(document.querySelector('[data-update-pop]')?.textContent || '')`),
  );
  await closePopoverEsc(a);
  await a.eval(`(() => { const el = document.getElementById('verify-audio'); el?.pause(); el?.remove(); })()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('…and auto-switches once playback stops', true),
    async () => check('…and auto-switches once playback stops', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…now running r4', (await activeBuild(a)) === `dither-shell-${r4.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ 7. fast device (< 2 s): hidden + typed draft + detached history
  await seedHistory(a, [650, 750, 700]);
  await type(a, 'half a thought');
  await a.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${conv}?m=${old}`)}`);
  await a.until(`!!document.querySelector('.jump-latest')`, 10000);
  const histBeforeHidden = await readHistory(a);
  t = await mark(a);
  const r5 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await hide(a);
  await checkIdle(a);
  check('out of sight with text typed and an old message open, it waits', (await kept(a, t)) && (await waiting(a)));
  await clearText(a);
  await checkIdle(a);
  check('…text gone, old message still open: still waits past idleCheck', (await kept(a, t)) && (await waiting(a)));
  await a.eval(`document.querySelector('.jump-latest').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('…and back at latest, out of sight and idle on fast device, it takes the new build', true),
    async () => check('…and back at latest, out of sight and idle on fast device, it takes the new build', false, await swDiag(a)),
  );
  await show(a);
  await liveReady(a);
  check('…now running r5', (await activeBuild(a)) === `dither-shell-${r5.id}`, await activeBuild(a));
  check('background/hidden switch did not pollute foreground switch timing history', JSON.stringify(await readHistory(a)) === JSON.stringify(histBeforeHidden), await readHistory(a));

  // ------------------------------------------------------------------ 8. slow device (>= 2 s): always waits (visible & hidden), shows ETA, switches on demand preserving draft
  await seedHistory(a, [3100, 3400, 3200]);
  t = await mark(a);
  const r6 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  check(
    'slow device (>= 2 s) shows predicted duration (~3.2 s) in inbox status',
    await a.eval<boolean>(`/~3\\.2 s/.test(document.querySelector('.inbox-head [data-update-trigger]')?.textContent || '')`),
    await a.eval<string>(`document.querySelector('.inbox-head [data-update-trigger]')?.textContent || ''`),
  );
  await Bun.sleep(5000);
  check('slow device (>= 2 s) does NOT auto-switch even when quiet and idle in sight', (await kept(a, t)) && (await waiting(a)));
  await hide(a);
  await Bun.sleep(2500);
  check('slow device (>= 2 s) also waits when hidden and idle', (await kept(a, t)) && (await waiting(a)));
  await show(a);
  // Open popover from the rail logo itself (same slot as the offline orb!).
  await openUpdatePopover(a, '.rail [data-update-rail]');
  check(
    'rail logo popover shows predicted duration and >= 2 s wait explanation',
    await a.eval<boolean>(`(() => { const p = document.querySelector('[data-update-pop]'); return /~3\\.2 s/.test(p?.textContent || '') && /2 s or more/i.test(p?.textContent || ''); })()`),
  );
  await closePopoverEsc(a);
  await type(a, 'still typing');
  await openUpdatePopover(a, '.rail [data-update-rail]');
  await a.eval(`document.querySelector('[data-update-switch]').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('manual switch from rail logo popover reloads immediately while busy', true),
    async () => check('manual switch from rail logo popover reloads immediately while busy', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…now running r6', (await activeBuild(a)) === `dither-shell-${r6.id}`, await activeBuild(a));
  check('…with the half-written message still in its box', await a.eval<boolean>(`document.querySelector('.composer textarea').value.includes('still typing')`));
  await clearText(a);

  // ------------------------------------------------------------------ 9. stalled activation fallback ("Reload anyway")
  await seedHistory(a, [700, 750, 720]);
  await type(a, 'hold for stall test');
  t = await mark(a);
  await hotSwapWeb({ blockSkipWaiting: true });
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await openUpdatePopover(a);
  await a.eval(`document.querySelector('[data-update-switch]').click()`);
  await a.until(`document.querySelector('[data-update-pop]')?.getAttribute('data-update-phase') === 'activating'`, 5000);
  const stalled = await a.until(`!!document.querySelector('[data-update-reload-anyway]')`, 12_000).then(() => true, () => false);
  check('stalled SW activation surfaces Taking longer than usual and Reload anyway fallback', stalled);
  await a.eval(`document.querySelector('[data-update-reload-anyway]').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000).then(
    () => check('…clicking Reload anyway recovers and reloads cleanly', true),
    async () => check('…clicking Reload anyway recovers and reloads cleanly', false, await swDiag(a)),
  );
  await liveReady(a);
  await clearText(a);

  // ------------------------------------------------------------------ 10. phone viewport (HeadOrb) + offline precedence
  await a.size(390, 844, true);
  await a.until(`document.querySelector('.app')?.classList.contains('phone')`, 5000);
  await seedHistory(a, [3100, 3400, 3200]);
  const r8 = await hotSwapWeb();
  await a.until(`!!document.querySelector('.head-orb.update[data-update-trigger]')`, 15000).then(
    () => check('phone chat header shows quiet update indicator in the HeadOrb slot', true),
    async () => check('phone chat header shows quiet update indicator in the HeadOrb slot', false, await swDiag(a)),
  );
  await openUpdatePopover(a, '.head-orb.update[data-update-trigger]');
  check(
    'phone HeadOrb opens update popover cleanly inside the 390 px viewport',
    await a.eval<boolean>(`(() => { const r = document.querySelector('[data-update-pop]')?.getBoundingClientRect(); return !!r && r.left >= 0 && r.right <= 390 && /~3\\.2 s/.test(document.querySelector('[data-update-pop]')?.textContent || ''); })()`),
  );
  await closePopoverEsc(a);
  // Cut the hub abruptly (SIGKILL = no graceful stopping frame -> offline after NOTICE_AFTER): amber offline orb must
  // take priority over update indicator, then update indicator returns once the hub is back.
  await hub.kill('SIGKILL');
  const offlineWon = await a.until(`!!document.querySelector('.head-orb .offline-orb') && !document.querySelector('.head-orb.update')`, 15000).then(() => true, () => false);
  check('offline amber orb takes precedence over update indicator when connection drops', offlineWon);
  await hub.restart({ web: r8.dir });
  const updateBack = await a.until(`!!document.querySelector('.head-orb.update[data-update-trigger]')`, 15000).then(() => true, () => false);
  check('update indicator returns cleanly once back online', updateBack);
  // Switch onto r8 before multi-window tests and return to desktop viewport.
  t = await mark(a);
  await openUpdatePopover(a, '.head-orb.update[data-update-trigger]');
  await a.eval(`document.querySelector('[data-update-switch]').click()`);
  await a.until(`window.__verifyMark !== ${t}`, 15000);
  await a.size(1200, 800, false);
  await liveReady(a);
  check('phone switch landed on r8', (await activeBuild(a)) === `dither-shell-${r8.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ 11. multi-window safety (fast device < 2 s)
  await seedHistory(a, [650, 750, 700]);
  await type(a, 'hold a');
  const b = await newPage(`${base}/#/inbox/c/${conv}`, { newWindow: true });
  await b.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await b.size(1200, 800);
  await liveReady(a, b);
  await type(b, 'hold b');
  let ta = await mark(a);
  let tb = await mark(b);
  const r9 = await hotSwapWeb();
  await b.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await clearText(b);
  const blankB = (await b.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
  await b.send('Target.activateTarget', { targetId: blankB });
  await b.until(`document.visibilityState === 'hidden'`, 3000).catch(() => {});
  check('one window out of sight, the other in sight', (await b.eval(`document.visibilityState`)) === 'hidden' && (await a.eval(`document.visibilityState`)) === 'visible');
  await Bun.sleep(2500);
  check('a window out of sight does not let a new build in while another window is in sight', (await kept(a, ta)) && (await kept(b, tb)) && (await waiting(b)));
  await clearText(a);
  await hide(a);
  const both = await Promise.all([a, b].map((p, i) => p.until(`window.__verifyMark !== ${[ta, tb][i]}`, 20000).then(() => true, () => false)));
  check('…once no window is in sight on a fast device, it goes in and each takes it', both.every(Boolean), both);
  await show(a);
  await show(b);
  await liveReady(a, b);
  check('…both on r9', (await activeBuild(a)) === `dither-shell-${r9.id}` && (await activeBuild(b)) === `dither-shell-${r9.id}`, [await activeBuild(a), await activeBuild(b)]);

  // Manual switch in window `b` while window `a` is visible and busy.
  await type(a, 'busy in a');
  await type(b, 'busy in b');
  ta = await mark(a);
  tb = await mark(b);
  const r10 = await hotSwapWeb();
  await b.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 15000);
  await openUpdatePopover(b);
  await b.eval(`document.querySelector('[data-update-switch]').click()`);
  await b.until(`window.__verifyMark !== ${tb}`, 15000).then(
    () => check('the window whose popover Switch now was clicked reloads', true),
    async () => check('the window whose popover Switch now was clicked reloads', false, await swDiag(b)),
  );
  await ready(b);
  await Bun.sleep(2500);
  check('the other busy window in sight keeps its build without reloading', await kept(a, ta));
  check('…and keeps showing the quiet update indicator', await hasUpdateTrigger(a));
  await openUpdatePopover(a);
  await a.eval(`document.querySelector('[data-update-switch]').click()`);
  await a.until(`window.__verifyMark !== ${ta}`, 15000).then(
    () => check('…which reloads it into the new build', true),
    async () => check('…which reloads it into the new build', false, await swDiag(a)),
  );
  await liveReady(a);
  check('…both on r10', (await activeBuild(a)) === `dither-shell-${r10.id}`, await activeBuild(a));

  // ------------------------------------------------------------------ 12. full hub restart with a new build
  if (!(await a.eval<boolean>(`document.querySelector('.composer textarea').value.trim() !== ''`))) await type(a, 'busy in a');
  t = await mark(a);
  const r11 = makeWebRelease();
  await hub.kill('SIGTERM');
  await hub.restart({ web: r11.dir });
  await a.until(`!!document.querySelector('.inbox-head [data-update-trigger]')`, 30000).then(
    () => check('a restarted hub with a new build reconnects and shows the quiet update indicator', true),
    async () => check('a restarted hub with a new build reconnects and shows the quiet update indicator', false, await swDiag(a)),
  );
  await Bun.sleep(2500);
  check('…without reloading the busy page in sight', await kept(a, t));

  const errors = a.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|WebSocket connection|Cannot reach the hub/.test(e));
  check('no script errors', !errors.length, errors);
} finally {
  await room.close();
  await close();
  await hub.stop();
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
