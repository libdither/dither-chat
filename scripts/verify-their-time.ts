/**
 * Their time (docs/profile.md "Their time"), end to end against a demo hub of its own with friends abroad
 * (DITHER_DEMO_SCENARIO=zulip,clocks) in headless Chromium set to Chicago's time: a guessed clock shows with "~" beside
 * your time, a profile's zone without it (asked for in the background on Zulip), someone in your own zone shows none;
 * each time has its full date and time as a tooltip; a click shows their usual day, in their time or yours, with
 * Week, and it stays when the pointer leaves; Escape, back or a second click on the time closes it; a zone set by hand
 * replaces the guess. In a direct chat whose last message is yours, the typing line says when they are likely to
 * answer (docs/profile.md "When they answer"), and a click on it shows the chance over the next day on their card.
 *
 *   bun run web:build && bun scripts/verify-their-time.ts [shots dir]
 * Starts its own hub on a free port with a throwaway data dir. DITHER_WEB_DIST serves another web build.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch } from './browser.ts';

const REPO = resolve(import.meta.dir, '..');
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const data = mkdtempSync(join(tmpdir(), 'dither-their-time-hub-'));
const port = await new Promise<number>((done) => {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  done(p);
});
const url = `http://127.0.0.1:${port}`;
const web = process.env.DITHER_WEB_DIST ? ['--web', process.env.DITHER_WEB_DIST] : [];

let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
};

const hub = Bun.spawn(['bun', 'packages/hub/src/main.ts', '--demo', '--data', data, '--port', String(port), '--host', '127.0.0.1', ...web], {
  cwd: REPO,
  env: { ...process.env, DITHER_CALENDAR_URL: 'off', DITHER_DEMO_CHATTER: '0', DITHER_DEMO_SCENARIO: 'zulip,clocks' },
  stdout: 'ignore',
  stderr: 'inherit',
});
const { page: p, close } = await launch();

/** The their-time labels on the open chat's messages, by author name. */
const labels = () =>
  p.eval<{ who: string; time: string; theirs: string | null }[]>(`[...document.querySelectorAll('.msg-head')].map((h) => ({
    who: h.querySelector('.msg-author')?.textContent ?? '',
    time: h.querySelector('.msg-time')?.textContent ?? '',
    theirs: h.querySelector('.msg-their-time')?.textContent ?? null,
  }))`);
/**
 * Point at an element (by selector) the way a mouse does, so the page sees pointerenter. The chat may put its view
 * back at the newest message when its height changes in the same frame as the scroll that brought the element into
 * view (Timeline.tsx: following the newest), so the element is only pointed at once it is still under the spot a
 * frame later; otherwise it is scrolled to again.
 */
async function point(sel: string) {
  for (let tries = 0; tries < 5; tries++) {
    const r = await p.eval<{ x: number; y: number; under: boolean } | null>(`(async () => {
      const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) return null;
      e.scrollIntoView({ block: 'center' });
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const b = e.getBoundingClientRect();
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      return { x, y, under: e.contains(document.elementFromPoint(x, y)) };
    })()`);
    if (!r) throw new Error(`nothing at ${sel}`);
    if (!r.under) continue;
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
    return { x: r.x, y: r.y };
  }
  throw new Error(`${sel} did not stay in view to be pointed at`);
}
async function click(x: number, y: number) {
  await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
const key = async (k: 'Escape') => {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: 27 });
};
const card = () => p.eval<string | null>(`document.querySelector('.their-day.shown')?.innerText ?? null`);
const shot = async (name: string) => shots && (await p.shot(join(shots, `${name}.png`)));

try {
  const end = Date.now() + 60_000;
  while (!(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) {
    if (Date.now() > end) throw new Error('the hub did not start');
    await Bun.sleep(200);
  }
  let boot: any;
  const find = async (name: string) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      boot = await (await fetch(`${url}/api/bootstrap`)).json();
      const c = boot.conversations.find((x: any) => x.name === name);
      if (c) return c.id as string;
      if (Date.now() > deadline) throw new Error(`no conversation named ${name}`);
      await Bun.sleep(300);
    }
  };
  const group = await find('Across time zones');
  if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
  await p.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Chicago' });
  await p.size(1280, 860);

  // A group of friends abroad: Mika (Tokyo) and Lena (Berlin) guessed, Sam in your own zone shown nothing.
  await p.goto(`${url}/#/inbox/c/${group}`);
  await p.until(`document.querySelectorAll('.msg-their-time').length > 3`, 30_000);
  const seen = await labels();
  const of = (who: string) => seen.filter((l) => l.who.startsWith(who));
  check(of('Mika').length && of('Mika').every((l) => l.theirs?.startsWith('~') || l.theirs?.includes('~')), "Mika's messages show a guessed time beside yours", of('Mika').slice(-2));
  check(of('Lena').length && of('Lena').every((l) => l.theirs?.includes('~')), "Lena's show a guessed time too", of('Lena').slice(-2));
  check(of('Sam').length && of('Sam').every((l) => l.theirs === null), 'Sam, in your zone, shows none', of('Sam').slice(-2));
  await shot('chat');

  // Mika's times have their full date and time as tooltips; a click shows her day in her time; Your time and Week;
  // Escape closes it.
  const mika = `.msg-head:has(.msg-author[data-identity]) .msg-their-time`;
  const lastMika = await p.eval<string>(`(() => { const hs = [...document.querySelectorAll('.msg-head')].filter((h) => h.querySelector('.msg-author')?.textContent?.startsWith('Mika') && h.querySelector('.msg-their-time')); const h = hs.at(-1); h.setAttribute('data-probe', 'mika'); return 'ok'; })()`);
  void lastMika;
  void mika;
  const tips = await p.eval<{ yours: string; theirs: string }>(`(() => { const h = document.querySelector('[data-probe="mika"]'); return { yours: h.querySelector('.msg-time').title, theirs: h.querySelector('.msg-their-time').title }; })()`);
  check(/\d{4}/.test(tips.yours) && /\d{4}/.test(tips.theirs) && /for Mika/.test(tips.theirs), 'each time has its full date and time as a tooltip', tips);
  await click(...(Object.values(await point(`[data-probe="mika"] .msg-their-time`)) as [number, number]));
  await p.until(`!!document.querySelector('.their-day.shown .td-bar')`, 15_000);
  const text = (await card()) ?? '';
  check(/for Mika/.test(text) && /Guessed from when they are around/.test(text) && /reactions/.test(text), 'the card shows her time and says it is a guess', text.split('\n').slice(0, 3));
  check(/Usually quiet/.test(text), 'and when she is usually quiet', text.match(/Usually quiet[^\n]*/)?.[0]);
  await shot('card');
  await p.eval(`document.querySelector('.their-day .td-frames button:last-child').click()`);
  await p.until(`/for you/.test(document.querySelector('.their-day')?.innerText ?? '')`, 5_000);
  check(true, 'Your time shows the same day in your time');
  await p.eval(`[...document.querySelectorAll('.their-day .link-btn')].find((b) => b.textContent === 'Week').click()`);
  await p.until(`!!document.querySelector('.their-day .td-week')`, 5_000);
  check(true, 'Week shows the week by weekday');
  await shot('card-week');
  await key('Escape');
  await p.until(`!document.querySelector('.their-day')`, 5_000);
  check(true, 'Escape closes it');

  // It stays when the pointer leaves; back closes it, and so does a second click on the time.
  await click(...(Object.values(await point(`[data-probe="mika"] .msg-their-time`)) as [number, number]));
  await p.until(`!!document.querySelector('.their-day.shown .td-bar')`, 15_000);
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
  await Bun.sleep(400);
  check(!!(await card()), 'a card opened by a click stays when the pointer leaves');
  await p.eval('history.back()');
  await p.until(`!document.querySelector('.their-day')`, 5_000);
  check((await p.eval<string>('location.hash')).includes(group), 'back closes it and stays in the chat', await p.eval('location.hash'));
  const again = await point(`[data-probe="mika"] .msg-time`);
  await click(again.x, again.y);
  await p.until(`/for you/.test(document.querySelector('.their-day.shown')?.innerText ?? '')`, 15_000);
  await click(again.x, again.y);
  await p.until(`!document.querySelector('.their-day')`, 5_000);
  check(true, 'a click on your time opens it in your time, and a second click closes it');

  // A zone set by hand replaces the guess.
  await click(...(Object.values(await point(`[data-probe="mika"] .msg-their-time`)) as [number, number]));
  await p.until(`!!document.querySelector('.their-day.shown .td-bar')`, 15_000);
  await p.eval(`document.querySelector('.their-day .td-zone-btn').click()`);
  await p.until(`!!document.querySelector('.their-day .zm-map .zm-city')`, 10_000);
  await shot('zone-map');
  // Found by a search, picked, then kept with Set.
  await p.eval(`(() => { const s = document.querySelector('.their-day .zm-search'); s.value = 'seoul'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.until(`document.querySelector('.their-day .zm-matches button')?.textContent.includes('Asia/Seoul')`, 5_000);
  await p.eval(`document.querySelector('.their-day .zm-matches button').click()`);
  await p.until(`document.querySelector('.their-day .zm-set')?.textContent === 'Set to Seoul'`, 5_000);
  await shot('zone-picked');
  await p.eval(`document.querySelector('.their-day .zm-set').click()`);
  await p.until(`/set by you/.test(document.querySelector('.their-day')?.innerText ?? '')`, 10_000);
  await p.until(`!document.querySelector('[data-probe="mika"] .msg-their-time')?.textContent?.includes('~')`, 10_000);
  check(true, "a zone set by hand shows as hers, without the '~'");
  // The card stays beside her time once the map closes, not in the window's corner.
  await p.until(`!document.querySelector('.their-day .zm-map')`, 5_000);
  await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const at = await p.eval<{ card: { x: number; y: number }; time: { x: number; top: number; bottom: number } }>(`(() => {
    const c = document.querySelector('.their-day').getBoundingClientRect();
    const t = document.querySelector('[data-probe="mika"] .msg-their-time').getBoundingClientRect();
    return { card: { x: c.left, y: c.top }, time: { x: t.left, top: t.top, bottom: t.bottom } };
  })()`);
  // Below the time, or above it where there is no room below; the x of the time, kept on screen.
  check(Math.abs(at.card.x - Math.max(8, at.time.x - 12)) < 2 && (Math.abs(at.card.y - (at.time.bottom + 6)) < 2 || at.card.y + 6 <= at.time.top), 'after Set the card stays beside her time', at);
  // Escape closes the card by going back (phone.ts layers), which the browser does a moment later: wait until it has
  // landed, or it lands after the next address and takes the page back to this chat.
  await key('Escape');
  await p.until(`!document.querySelector('.their-day') && history.state?.layer === undefined && location.hash.includes(${JSON.stringify(group)})`, 5_000);

  // Zulip states zones: asked for in the background, then shown exactly.
  const topic = await find('Color tokens');
  await p.goto(`${url}/#/inbox/c/${topic}`);
  await p.until(`[...document.querySelectorAll('.msg-head')].some((h) => h.querySelector('.msg-author')?.textContent?.startsWith('Ada') && h.querySelector('.msg-their-time') && !h.querySelector('.msg-their-time').textContent.includes('~'))`, 30_000);
  check(true, "Ada's zone comes from her Zulip profile, asked for in the background, and shows without '~'");
  await shot('zulip');

  // Your message waiting on Mika in your direct chat: when she is likely to answer, and the chance over the next day.
  const mikaPerson = boot.persons.find((x: any) => x.name === 'Mika Sato')?.id;
  const dm = boot.conversations.find((x: any) => x.shape === 'direct' && x.peerPersonId === mikaPerson)?.id;
  check(!!dm, 'Mika has a direct chat with you', { mikaPerson: !!mikaPerson });
  await p.goto(`${url}/#/inbox/c/${dm}`);
  await p.until(`/^Answer|chance of an answer/.test(document.querySelector('.answer-note')?.textContent ?? '')`, 30_000);
  const note = await p.eval<string>(`document.querySelector('.answer-note').textContent`);
  check(/^Answer likely (by|any minute)|^\d+% chance of an answer/.test(note), 'the typing line says when she is likely to answer', note);
  await shot('answer-note');
  await click(...(Object.values(await point('.answer-note')) as [number, number]));
  await p.until(`!!document.querySelector('.their-day.shown .td-chance')`, 15_000);
  const ac = (await card()) ?? '';
  check(/Your message from/.test(ac) && /of your messages to them/.test(ac), 'a click on it shows the chance over the next day on her card', ac.split('\n').slice(0, 3));
  await shot('answer-card');
  await key('Escape');
  await p.until(`!document.querySelector('.their-day')`, 5_000);

  // A phone: the time is a button to tap.
  await p.size(390, 800, true);
  await p.goto(`${url}/#/inbox/c/${group}`);
  await p.until(`document.querySelectorAll('.msg-their-time').length > 3`, 30_000);
  await p.eval(`document.querySelectorAll('.msg-their-time')[document.querySelectorAll('.msg-their-time').length - 1].click()`);
  await p.until(`!!document.querySelector('.their-day.shown .td-bar')`, 15_000);
  await shot('phone');
  await p.eval('history.back()');
  await p.until(`!document.querySelector('.their-day')`, 5_000);
  check(true, 'on a phone a tap opens it and back closes it');
  check(p.errors.length === 0, 'no page errors', p.errors.slice(0, 3));
} catch (e) {
  failed++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  await close();
  hub.kill();
  await hub.exited;
  rmSync(data, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
