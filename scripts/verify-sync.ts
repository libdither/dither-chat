/**
 * Coming back without starting over (docs/sync.md), in a real browser against a demo hub:
 *
 *   - a short drop is not shown, and the app catches up with one POST /api/sync: no bootstrap, no timeline page;
 *   - what changed meanwhile (a message in the open conversation) shows up from that delta;
 *   - a long drop shows the small notice (the rail's amber orb, ui/Offline.tsx), and it goes once the hub is back;
 *   - a send without the hub waits, says so, and goes out by itself when the hub is back;
 *   - a cold start from the device's snapshot resumes with a delta too (by POST, or on the socket: docs/sync.md "On the
 *     socket");
 *   - conversations opened before it open again at once from the pages the device kept, without the hub, and are
 *     caught up with a delta when it is back;
 *   - with --restart, a restarted hub (a deploy) is caught up from its journal as well.
 *
 *   bun scripts/verify-sync.ts [--web <built dist>]  # starts and restarts its own demo
 *
 * Run it against a fresh demo hub, never a real one: it sends messages.
 */
import { startDemoHub } from './demo-harness.ts';
import { launch } from './browser.ts';

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:/.test(a));
const demo = url ? null : await startDemoHub();
const base = demo?.url ?? url!;
if (!base) throw new Error('usage: bun scripts/verify-sync.ts <hub url> [--restart "<command>"]');
const ri = args.indexOf('--restart');
const restart = ri >= 0 ? args[ri + 1] : null;

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};

const hub = async <T = any>(path: string, body?: unknown): Promise<T> => {
  const r = await fetch(base + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
};

// A direct conversation one of the demo accounts can send in.
const boot = await hub('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
const sender = new Set(boot.accounts.filter((a: any) => a.status === 'online' && a.capabilities.includes('send')).map((a: any) => a.id));
const conv = boot.conversations.find((c: any) => c.shape === 'direct' && c.vantages.some((v: any) => sender.has(v.accountId)));
if (!conv) throw new Error('no direct conversation to send in');
// Two more with messages, opened before the cold start: their pages are kept on the device. The first one we can send in.
const others = boot.conversations
  .filter((c: any) => c.id !== conv.id && c.lastMessage && c.shape === 'group')
  .sort((a: any, b: any) => Number(b.vantages.some((v: any) => sender.has(v.accountId))) - Number(a.vantages.some((v: any) => sender.has(v.accountId))))
  .slice(0, 2);
if (others.length < 2 || !others[0].vantages.some((v: any) => sender.has(v.accountId))) throw new Error('not enough conversations with messages');

const { page, close } = await launch();
await page.size(1200, 800);
// Network emulation leaves an existing socket alive. End this page's actual connection
// rather than guessing how long its heartbeat and a round trip through DevTools will take.
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).pathname === '/api/live') this.addEventListener('open', () => window.__live = this);
    }
  };
` });
const disconnect = async () => {
  await offline(true);
  await page.eval(`new Promise((resolve) => {
    const socket = window.__live;
    if (!socket || socket.readyState === WebSocket.CLOSED) return resolve();
    socket.addEventListener('close', resolve, {once:true});
    socket.close();
  })`);
};

// Every request, with its bytes on the wire.
const reqs = new Map<string, string>();
const done: { url: string; bytes: number; at: number }[] = [];
page.on('Network.requestWillBeSent', (p) => reqs.set(p.requestId, p.request.url.replace(base, '')));
page.on('Network.loadingFinished', (p) => reqs.has(p.requestId) && done.push({ url: reqs.get(p.requestId)!, bytes: p.encodedDataLength, at: Date.now() }));
const since = (t: number, re: RegExp) => done.filter((d) => d.at >= t && re.test(d.url));
// A background person preview may finish independently of the open conversation.
const reloaded = (sinceAt: number, id: string) => since(sinceAt, /\/api\/(bootstrap|inbox)\b/).length > 0 ||
  done.some((r) => r.at >= sinceAt && r.url.startsWith(`/api/conversations/${id}/messages?`));
const bytes = (xs: { bytes: number }[]) => xs.reduce((n, x) => n + x.bytes, 0);
const offline = (on: boolean) => page.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
/** Whether a catch-up since `t` came on the socket (docs/sync.md "On the socket"); state.ts says so on its mark. */
const onSocketSince = (t: number) => page.eval<boolean>(`performance.getEntriesByName('dither:fresh').some((m) => m.detail?.socket && performance.timeOrigin + m.startTime >= ${t})`);
const freshCount = () => page.eval<number>(`performance.getEntriesByName('dither:fresh').length`);
const notice = () => page.eval<boolean>(`!!document.querySelector('.rail .offline-orb')`);
const shown = (text: string) => page.eval<boolean>(`[...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(text)}))`);
/** Coming back to the app: what a phone does when it is switched back to. */
const wake = () => page.eval(`window.dispatchEvent(new Event('online')), document.dispatchEvent(new Event('visibilitychange'))`);

// ------------------------------------------------------------------ first start, from the hub

await page.goto(`${base}/#/inbox/c/${conv.id}`);
await page.until(`performance.getEntriesByName('dither:fresh').length > 0 && !!document.querySelector('.timeline-scroll .msg')`, 15000);
check('a first start loads from the hub', since(0, /\/api\/bootstrap/).length === 1);

// ------------------------------------------------------------------ a short drop

let fresh = await freshCount();
await page.eval(`(() => {
  window.__noticed = false;
  window.__noticeObserver = new MutationObserver(() => {
    if (document.querySelector('.rail .offline-orb')) window.__noticed = true;
  });
  window.__noticeObserver.observe(document.body, {subtree:true, childList:true, attributes:true});
})()`);
let t0 = Date.now();
await disconnect();
await offline(false);
await wake();
await page.until(`performance.getEntriesByName('dither:fresh').length > ${fresh}`, 10000);
check('a short drop shows nothing', await page.eval<boolean>(`(window.__noticeObserver.disconnect(), !window.__noticed)`));
check('…and catches up with one delta', since(t0, /\/api\/sync/).length === 1 && !reloaded(t0, conv.id), done.filter((d) => d.at >= t0).map((d) => `${d.url.split('?')[0]} ${d.bytes} B`));
console.log(`      the delta: ${bytes(since(t0, /\/api\/sync/))} B on the wire`);

// ------------------------------------------------------------------ changes while away

t0 = Date.now();
fresh = await freshCount();
await disconnect();
const away = `while you were away ${Date.now().toString(36)}`;
await hub(`/api/conversations/${conv.id}/send`, { body: away });
await Bun.sleep(800);
check('nothing arrives while offline', !(await shown(away)));
await offline(false);
const back = Date.now();
await wake();
await page.until(`[...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(away)}))`, 10000).then(
  () => check('a message sent meanwhile shows up from the delta', true, `${Date.now() - back} ms after the network came back`),
  () => check('a message sent meanwhile shows up from the delta', false),
);
check('…without a bootstrap or a timeline page', !reloaded(t0, conv.id), since(t0, /\/api\//).map((d) => d.url.split('?')[0]));
console.log(`      the delta: ${bytes(since(back, /\/api\/sync/))} B on the wire`);

// ------------------------------------------------------------------ a long drop

await disconnect();
await page.until(`!!document.querySelector('.rail .offline-orb')`, 8000);
check('a long drop shows the notice', await notice());
await offline(false);
await wake();
await page.until(`!document.querySelector('.rail .offline-orb')`, 10000).then(
  () => check('…which goes when the hub is back', true),
  () => check('…which goes when the hub is back', false),
);

// ------------------------------------------------------------------ sending without the hub

await disconnect();
const queued = `sent offline ${Date.now().toString(36)}`;
await page.eval(`document.querySelector('.composer textarea').focus()`);
await page.send('Input.insertText', { text: queued });
await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await page.until(`[...document.querySelectorAll('.msg.pending.queued')].some(e => e.textContent.includes(${JSON.stringify(queued)}))`, 6000).then(
  () => check('a send without the hub waits, and says so', true),
  () => check('a send without the hub waits, and says so', false, page.eval(`document.querySelector('.msg.pending')?.textContent`)),
);
await page.until(`!!document.querySelector('.rail .offline-orb')`, 6000).then(
  () => check('…with the notice up', true),
  () => check('…with the notice up', false),
);
await offline(false);
await wake();
await page.until(`!document.querySelector('.msg.pending') && [...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(queued)}))`, 12000).then(
  () => check('…and goes out by itself when the hub is back', true),
  () => check('…and goes out by itself when the hub is back', false),
);
const sends = await hub<any>(`/api/conversations/${conv.id}/messages?limit=60`).then((p) => p.messages.filter((m: any) => m.body === queued).length);
check('…once', sends === 1, sends);

// ------------------------------------------------------------------ a cold start from the snapshot

// Two more conversations opened first, and back: the device keeps all three pages.
for (const c of [...others, conv]) {
  const last = (await hub(`/api/conversations/${c.id}/messages?limit=1`)).messages.at(-1).id;
  await page.eval(`location.hash = '#/inbox/c/${c.id}'`);
  await page.until(`!!document.getElementById(${JSON.stringify(`m-${last}`)})`, 15000);
}
// The snapshot is written when the app goes out of sight.
await page.eval(`Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }), document.dispatchEvent(new Event('visibilitychange'))`);
await Bun.sleep(1500);
t0 = Date.now();
await page.send('Page.reload');
await Bun.sleep(300);
await page.until(`performance.getEntriesByName('dither:fresh').length > 0`, 15000);
const onSocket = await onSocketSince(t0);
check('a cold start from the snapshot resumes with a delta', (onSocket || since(t0, /\/api\/sync/).length >= 1) && !since(t0, /\/api\/bootstrap/).length, [onSocket ? 'on the socket' : 'by POST', ...since(t0, /\/api\//).map((d) => `${d.url.split('?')[0]} ${d.bytes} B`)]);
check('…and shows what was sent offline', await page.until(`[...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(queued)}))`, 8000).then(() => true, () => false));

// ------------------------------------------------------------------ kept pages, without the hub

const keptLast = (await hub(`/api/conversations/${others[0].id}/messages?limit=1`)).messages.at(-1).id;
const keptPages = await page.eval<number>(`new Promise((res) => {
  const r = indexedDB.open('dither-chat');
  r.onsuccess = () => {
    const t = r.result.transaction('pages');
    const k = t.objectStore('pages').getAllKeys();
    t.oncomplete = () => res(k.result.filter((x) => !String(x).startsWith('#')).length);
  };
})`);
check('the pages opened are kept on the device', keptPages >= 3, keptPages);
await offline(true);
t0 = Date.now();
await page.eval(`location.hash = '#/inbox/c/${others[0].id}'`);
const atOnce = await page.until(`!!document.getElementById(${JSON.stringify(`m-${keptLast}`)})`, 3000).then(() => Date.now() - t0, () => -1);
check('a kept page opens without the hub, at once', atOnce >= 0, `${atOnce} ms, ${await page.eval('document.querySelectorAll(".timeline-scroll .msg").length')} messages`);
// Written meanwhile, from elsewhere: the kept page does not have it.
const meanwhile = `while the page was kept ${Date.now().toString(36)}`;
await hub(`/api/conversations/${others[0].id}/send`, { body: meanwhile });
const tBack = Date.now();
await offline(false);
await wake();
const caught = await page.until(`[...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(meanwhile)}))`, 20000).then(() => Date.now() - tBack, () => -1);
// Its catch-up failed while offline; the socket may have outlived that, so it is tried again by itself.
for (let i = 0; i < 100 && !since(tBack, /\/api\/sync/).length; i++) await Bun.sleep(100);
await Bun.sleep(500);
check('…and is caught up with a delta when the hub is back', caught >= 0 && since(tBack, /\/api\/sync/).length >= 1 && !reloaded(tBack, others[0].id), [`${caught} ms`, ...since(tBack, /\/api\//).map((d) => `${d.url.split('?')[0]} ${d.bytes} B`)]);

// ------------------------------------------------------------------ a restarted hub

if (demo || restart) {
  fresh = await freshCount();
  t0 = Date.now();
  if (demo) await demo.restart();
  else check('the hub restarted', Bun.spawnSync(['sh', '-c', restart!], { stdout: 'inherit', stderr: 'inherit' }).exitCode === 0);
  const after = `after the restart ${Date.now().toString(36)}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(base + '/api/health').then((x) => x.ok, () => false)) break;
    await Bun.sleep(200);
  }
  await hub(`/api/conversations/${others[0].id}/send`, { body: after });
  await page.until(`performance.getEntriesByName('dither:fresh').length > ${fresh}`, 20000).catch(() => {});
  check('a restarted hub is caught up from its journal', ((await onSocketSince(t0)) || since(t0, /\/api\/sync/).length >= 1) && !since(t0, /\/api\/bootstrap/).length, since(t0, /\/api\//).map((d) => `${d.url.split('?')[0]} ${d.bytes} B`));
  check('…and what came after it shows', await page.until(`[...document.querySelectorAll('.timeline-scroll .msg-body')].some(e => e.textContent.includes(${JSON.stringify(after)}))`, 10000).then(() => true, () => false));
}

const errors = page.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|WebSocket connection/.test(e));
check('no script errors', !errors.length, errors);
await close();
await demo?.stop();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
