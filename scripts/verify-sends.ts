/**
 * Sends kept on the device until the hub has them, then shown from the hub's send queue (packages/web/src/outbox.ts,
 * sendrows.ts, docs/sync.md "The send queue"), in a real browser against a demo hub:
 *
 *   - a send shows one pending row, and then exactly one message: the hub's row names it (messageId), and the row goes
 *     when that message is here, not when some message with the same text is;
 *   - two identical sends in a row are two messages, each row replaced by its own;
 *   - on a slow link (the answer to a send held back here, the socket not), the hub's row comes on the socket and the
 *     message after it: never two on screen; two identical quick sends likewise (the second goes to the hub after the
 *     first's answer, so the hub keeps their order); and a send whose answer is a 504 but
 *     which the hub has shows no failed copy, and none comes back after a reload;
 *   - with the hub stopped, a send waits; it survives a reload (the app comes from its cache), and goes out once
 *     when the hub is back; a reload after that does not bring it back.
 *
 *   bun scripts/verify-sends.ts [--web <built dist>]  # starts and restarts its own demo
 *
 * Run it against a fresh demo hub, never a real one: it sends messages, and stops and starts the hub.
 */
import { startDemoHub } from './demo-harness.ts';
import { launch } from './browser.ts';

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:/.test(a));
const demo = url ? null : await startDemoHub();
const base = demo?.url ?? url!;
const arg = (k: string) => (args.indexOf(k) >= 0 ? args[args.indexOf(k) + 1] : null);
const stop = arg('--stop');
const start = arg('--start');
if (!demo && (!stop || !start)) throw new Error('usage: bun scripts/verify-sends.ts <hub url> --stop "<command>" --start "<command>"');

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const hub = async <T = any>(path: string): Promise<T> => {
  const r = await fetch(base + path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
};
const sh = (cmd: string) => Bun.spawnSync(['sh', '-c', cmd], { stdout: 'inherit', stderr: 'inherit' }).exitCode === 0;

const boot = await hub('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
// A group one of the demo accounts can send in. Not a direct chat: the demo answers each message there a few seconds
// later, and an answer that came in after what the page showed holds the next send (docs/sync.md "The send queue"),
// which verify-link.ts covers.
const sender = new Set(boot.accounts.filter((a: any) => a.status === 'online' && a.capabilities.includes('send')).map((a: any) => a.id));
const conv = boot.conversations.find((c: any) => c.shape === 'group' && c.vantages.some((v: any) => sender.has(v.accountId)));
if (!conv) throw new Error('no group to send in');
const stored = async (body: string) => (await hub(`/api/conversations/${conv.id}/messages?limit=60`)).messages.filter((m: any) => m.body === body).length;

const { page, close } = await launch();
await page.size(1200, 800);

// A slow link, made here: the answer to a send is held back (or turned into a 504) while the socket is not.
let hold: { ms: number; status?: number } | null = null;
page.on('Fetch.requestPaused', async (p) => {
  const h = hold;
  try {
    if (h) await Bun.sleep(h.ms);
    if (h?.status) {
      const body = JSON.stringify({ error: 'The network did not answer in time. It may have been sent: look before sending it again.', unknown: true });
      await page.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: h.status, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from(body).toString('base64') });
    } else await page.send('Fetch.continueRequest', { requestId: p.requestId });
  } catch {}
});

// The answers to sends, as the app got them.
const sendReqs = new Set<string>();
const answers: any[] = [];
page.on('Network.requestWillBeSent', (p) => /\/api\/conversations\/[^/]+\/send$/.test(p.request.url) && sendReqs.add(p.requestId));
page.on('Network.loadingFinished', (p) => {
  if (!sendReqs.has(p.requestId)) return;
  page.send('Network.getResponseBody', { requestId: p.requestId }).then(
    (r: any) => answers.push(JSON.parse(r.body)),
    () => {},
  );
});

const counts = (text: string) =>
  page.eval<{ real: number; pending: number; queued: number; failed: number }>(`(() => {
    const t = ${JSON.stringify(text)};
    const real = [...document.querySelectorAll('.timeline-scroll .msg:not(.pending) .msg-body')].filter(e => e.textContent.trim() === t).length;
    const ps = [...document.querySelectorAll('.timeline-scroll .msg.pending')].filter(e => e.querySelector('.msg-body')?.textContent.trim() === t);
    return { real, pending: ps.length, queued: ps.filter(e => e.classList.contains('queued')).length, failed: ps.filter(e => e.classList.contains('failed')).length };
  })()`);
/** What the screen shows of `text` every 100 ms for `ms`, and from when. */
const watch = async (text: string, ms: number) => {
  const out: { at: number; real: number; pending: number; failed: number }[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const c = await counts(text);
    out.push({ at: Date.now() - t0, real: c.real, pending: c.pending, failed: c.failed });
    await Bun.sleep(100);
  }
  return out;
};
const shown = (xs: { real: number; pending: number }[]) => xs.map((c) => c.real + c.pending).join('');
const typeAndSend = async (text: string) => {
  await page.eval(`document.querySelector('.composer textarea').focus()`);
  await page.send('Input.insertText', { text });
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
};

try {
  await page.goto(`${base}/#/inbox/c/${conv.id}`);
  await page.until(`!!navigator.serviceWorker?.controller && performance.getEntriesByName('dither:fresh').length > 0 && !!document.querySelector('.timeline-scroll .msg')`, 20000);

  // ------------------------------------------------------------------ one send, one message

  const one = `just once ${Date.now().toString(36)}`;
  await typeAndSend(one);
  const seen: { real: number; pending: number }[] = [];
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    seen.push(await counts(one));
    await Bun.sleep(100);
  }
  const last = seen[seen.length - 1];
  check('a send shows its copy at once', seen.slice(0, 3).some((c) => c.pending + c.real === 1), seen.slice(0, 3));
  check('…then exactly one message, and no copy', last.real === 1 && last.pending === 0, last);
  check('…never two of it at once', seen.every((c) => c.real + c.pending <= 1), shown(seen));
  const answer = answers.find((a) => a?.ok);
  check('the hub answers at once that it has it (one tick)', answer?.queued === true && !!answer.row, answer);
  const msgId = await page.eval<string | null>(`[...document.querySelectorAll('.timeline-scroll .msg:not(.pending)')].find(e => e.querySelector('.msg-body')?.textContent.trim() === ${JSON.stringify(one)})?.id?.replace(/^m-/, '') ?? null`);
  const row = ((await hub('/api/bootstrap')).sends?.rows ?? []).find((r: any) => r.clientId === answer?.row?.clientId);
  check("the hub's row names the message it became (two ticks)", row?.state === 'sent' && row.messageId === msgId, { row: row && { state: row.state, messageId: row.messageId }, shown: msgId });
  check('…stored once', (await stored(one)) === 1);

  // ------------------------------------------------------------------ the same text twice

  const twice = `twice ${Date.now().toString(36)}`;
  await typeAndSend(twice);
  await typeAndSend(twice);
  // By text, the first message took both copies, and for a moment the second send looked lost.
  const both: number[] = [];
  for (let i = 0; i < 30; i++) {
    const c = await counts(twice);
    both.push(c.real + c.pending);
    await Bun.sleep(100);
  }
  const from = both.indexOf(2);
  check('two identical sends: two on screen all along, never one', from >= 0 && both.slice(from).every((n) => n === 2), both.join(''));
  await page.until(`(() => { const t = ${JSON.stringify(twice)}; return [...document.querySelectorAll('.timeline-scroll .msg:not(.pending) .msg-body')].filter(e => e.textContent.trim() === t).length === 2 && ![...document.querySelectorAll('.timeline-scroll .msg.pending')].length; })()`, 10000).then(
    () => check('two identical sends are two messages, each copy replaced by its own', true),
    async () => check('two identical sends are two messages, each copy replaced by its own', false, await counts(twice)),
  );
  check('…stored twice', (await stored(twice)) === 2);

  // ------------------------------------------------------------------ a slow link: the message before the answer

  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/conversations/*/send', requestStage: 'Response' }] });
  const HELD = 3000;
  {
    hold = { ms: HELD };
    const slow = `slow link ${Date.now().toString(36)}`;
    await typeAndSend(slow);
    const w = await watch(slow, HELD + 2500);
    const early = w.find((c) => c.real === 1 && c.pending === 0);
    check('slow answer: never two on screen', w.every((c) => c.real + c.pending <= 1), shown(w));
    check("…the hub's row, then the message, replace the copy before the answer comes", !!early && early.at < HELD - 500, early?.at ?? shown(w));
    check('…and stays one after it', w.at(-1)!.real === 1 && w.at(-1)!.pending === 0, w.at(-1));
    check('…stored once', (await stored(slow)) === 1);
  }

  // Two identical quick sends: one message each, never three on screen.
  hold = { ms: HELD };
  const okok = `ok ${Date.now().toString(36)}`;
  await typeAndSend(okok);
  await typeAndSend(okok);
  const w2 = await watch(okok, HELD + 3000);
  const from2 = w2.findIndex((c) => c.real + c.pending === 2);
  check('two identical quick sends on a slow link: two on screen all along, never three', from2 >= 0 && w2.slice(from2).every((c) => c.real + c.pending === 2), shown(w2));
  // A chat's sends go to the hub one after another, so that it keeps their order: the second waits for the first's answer.
  check('…the first message before its answer comes', w2.some((c) => c.at < HELD - 500 && c.real >= 1), shown(w2));
  check('…two messages, no copies, stored twice', w2.at(-1)!.real === 2 && w2.at(-1)!.pending === 0 && (await stored(okok)) === 2, w2.at(-1));

  // The answer is a 504 ("it may have been sent") but the message came: no failed copy beside it.
  hold = { ms: 1500, status: 504 };
  const unsure = `came despite a 504 ${Date.now().toString(36)}`;
  await typeAndSend(unsure);
  const w3 = await watch(unsure, 4000);
  check('a 504 whose message came: never a failed copy, never two', w3.every((c) => c.failed === 0 && c.real + c.pending <= 1), w3.map((c) => `${c.real}${c.pending}${c.failed}`).join(' '));
  check('…one message at the end, stored once', w3.at(-1)!.real === 1 && w3.at(-1)!.pending === 0 && (await stored(unsure)) === 1, w3.at(-1));
  hold = null;
  await page.send('Fetch.disable');

  // ------------------------------------------------------------------ the hub stopped: kept across a reload

  // The snapshot (what a start without the hub shows) is written when the app goes out of sight.
  await page.eval(`Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }), document.dispatchEvent(new Event('visibilitychange'))`);
  await Bun.sleep(1500);
  await page.eval(`Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }), document.dispatchEvent(new Event('visibilitychange'))`);
  if (demo) await demo.kill();
  else check('the hub stopped', sh(stop!));
  await page.eval(`window.dispatchEvent(new Event('online'))`);
  await Bun.sleep(1500);
  const kept = `kept across a reload ${Date.now().toString(36)}`;
  await typeAndSend(kept);
  await page.until(`[...document.querySelectorAll('.msg.pending.queued')].some(e => e.textContent.includes(${JSON.stringify(kept)}))`, 8000).then(
    () => check('without the hub, a send waits, and says so', true),
    async () => check('without the hub, a send waits, and says so', false, await counts(kept)),
  );
  await Bun.sleep(500);
  await page.send('Page.reload');
  await Bun.sleep(500);
  await page.until(`[...document.querySelectorAll('.msg.pending.queued')].some(e => e.textContent.includes(${JSON.stringify(kept)}))`, 15000).then(
    () => check('…after a reload with the hub still down, it is still there, still waiting', true),
    async () => check('…after a reload with the hub still down, it is still there, still waiting', false, await counts(kept).catch((e) => String(e))),
  );
  if (demo) await demo.restart();
  else check('the hub started again', sh(start!));
  await page.eval(`window.dispatchEvent(new Event('online'))`);
  await page.until(`(() => { const t = ${JSON.stringify(kept)}; return [...document.querySelectorAll('.timeline-scroll .msg:not(.pending) .msg-body')].some(e => e.textContent.trim() === t) && ![...document.querySelectorAll('.timeline-scroll .msg.pending')].length; })()`, 30000).then(
    () => check('…and goes out by itself once the hub is back', true),
    async () => check('…and goes out by itself once the hub is back', false, await counts(kept)),
  );
  await Bun.sleep(1000);
  check('…once', (await stored(kept)) === 1, await stored(kept));
  await page.send('Page.reload');
  await Bun.sleep(500);
  await page.until(`performance.getEntriesByName('dither:fresh').length > 0 && !!document.querySelector('.timeline-scroll .msg')`, 20000);
  await Bun.sleep(1500);
  const after = await counts(kept);
  check('a reload after that does not bring it back', after.pending === 0 && after.real === 1, after);
  const after504 = await counts(unsure);
  check('…nor the send whose answer was a 504', after504.pending === 0 && after504.real === 1, after504);
  check('…and nothing went out twice', (await stored(kept)) === 1 && (await stored(one)) === 1 && (await stored(twice)) === 2);

  const errors = page.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|WebSocket connection|Failed to load resource/.test(e));
  check('no script errors', !errors.length, errors);
} finally {
  await close();
  await demo?.stop();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
