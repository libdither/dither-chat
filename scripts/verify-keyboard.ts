/**
 * The phone's keyboard, the panel in its place and the sheets over it (docs/phone.md "Keyboard"), against a demo hub in
 * headless Chromium. It has no keyboard of its own, so this plays one: as the Android app reports it (through a stand-in
 * for its bridge), and as a browser does it, by shrinking the page. The stand-in goes up when a tap leaves a field with
 * the focus and down when the field loses it, as Android's does.
 *
 *   bun run web:build && bun scripts/verify-keyboard.ts [--shots <dir>]
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, type Page } from './browser.ts';
import { startDemoHub } from './demo-harness.ts';
import { scrollableChannel } from './scenarios.ts';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });

const W = 390;
const H = 844;
const KB = 316;
const NAV = 34;

let failures = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};

/** The app's side of the bridge (apps/android MainActivity.edgeToEdge), with a keyboard that moves in one step. */
const APP = `(() => {
  const listeners = [];
  const say = (d) => listeners.forEach((fn) => fn({ data: JSON.stringify(d) }));
  const types = (e) => !!e && (e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && !/^(checkbox|radio|button)$/.test(e.type))) && !e.readOnly;
  const kb = window.__kb = { h: 0, log: [], slide: (h, path, ms = 1e6, ago = 0) => say({ t: 'ime', h, done: false, slide: { at: Date.now() - ago, ms, path } }), ime: (h, done = true) => { if (done && h !== kb.h) { kb.h = h; kb.log.push(h ? 'up' : 'down'); } say({ t: 'ime', h, done }); } };
  window.DitherAndroid = {
    postMessage: (m) => { if (JSON.parse(m).t === 'hello') say({ t: 'info', version: '99.0.0', distributors: [], opens: ['keyboard'] }); },
    addEventListener: (_t, fn) => listeners.push(fn),
  };
  addEventListener('focusin', (e) => { if (types(e.target)) kb.ime(${KB}); }, true);
  addEventListener('focusout', (e) => { if (types(e.target) && !types(e.relatedTarget)) kb.ime(0); }, true);
  // Android brings it back for a tap in a field that still has the focus.
  addEventListener('click', (e) => { if (types(e.target) && e.target === document.activeElement) kb.ime(${KB}); }, true);
})()`;

const BOX = '.composer textarea';
const frames = (p: Page) => p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const bottom = (p: Page, sel = '.composer-box') => p.eval<number>(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().bottom)`);
const focus = (p: Page) => p.eval<string>(`document.activeElement.matches('${BOX}') ? 'box' : document.activeElement.closest('.sheet') ? 'sheet' : document.activeElement.tagName`);
const selection = (p: Page) => p.eval<string>(`(() => { const t = document.querySelector('${BOX}'); return t.value.slice(t.selectionStart, t.selectionEnd); })()`);
const log = (p: Page) => p.eval<string>(`__kb.log.splice(0).join(' ')`);
const touch = (p: Page, type: string, at?: { x: number; y: number }) => p.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
/** Where to tap it, once it stays put. */
async function at(p: Page, sel: string) {
  await p.until(`!!document.querySelector(${JSON.stringify(sel)})`);
  return p.eval<{ x: number; y: number }>(`(async () => {
    const el = document.querySelector(${JSON.stringify(sel)});
    await Promise.all((el.closest('.sheet, .kp') ?? el).getAnimations().map((a) => a.finished));
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
}
async function tap(p: Page, sel: string) {
  const pt = await at(p, sel);
  await touch(p, 'touchStart', pt);
  await touch(p, 'touchEnd');
}
/** The last plain message in sight. A link or a mention has a menu of its own. */
function messagePoint(p: Page) {
  return p.eval<{ x: number; y: number }>(`(() => {
    const s = document.querySelector('.timeline-scroll').getBoundingClientRect();
    const r = [...document.querySelectorAll('.timeline-scroll .msg .msg-body')].filter((m) => !m.querySelector('a, button, [class*=mention]')).map((m) => m.getBoundingClientRect()).filter((r) => r.top > s.top && r.bottom < s.bottom).pop();
    return { x: r.x + 20, y: r.y + r.height / 2 };
  })()`);
}
async function hold(p: Page) {
  await touch(p, 'touchStart', await messagePoint(p));
  await p.until(`!!document.querySelector('.cm-sheet')`);
  await touch(p, 'touchEnd');
  await at(p, '.cm-sheet .sheet-quick button');
}
const back = (p: Page) => p.eval(`history.back()`);
const noSheet = (p: Page) => p.until(`!document.querySelector('.sheet-layer')`);
const ready = (p: Page) => p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 5 && !!document.querySelector('${BOX}')`, 20_000);
const shot = async (p: Page, name: string) => { if (shots) await p.shot(join(shots, `${name}.png`)); };
/** Tap in the box, with a draft in it and a word of that selected. */
async function draft(p: Page) {
  await tap(p, BOX);
  await p.until(`document.activeElement.matches('${BOX}')`);
  if (!(await p.eval(`document.activeElement.value`))) await p.send('Input.insertText', { text: 'half written' });
  await p.eval(`document.activeElement.setSelectionRange(5, 12)`);
}

/** The focused box's text, typed over all of what is there. */
async function setDraft(p: Page, text: string) {
  await p.eval(`document.querySelector('${BOX}').select()`);
  await p.send('Input.insertText', { text });
  await p.until(`document.querySelector('${BOX}').value === ${JSON.stringify(text)}`);
}

/**
 * The slide the app describes once, which the compositor then moves by itself (keyboardride.ts). Held at one height, it
 * has to look just as the page laid out for that height does.
 */
async function rides(p: Page, shut: number) {
  const look = () => p.eval<Record<string, number>>(`(() => {
    const y = (e, side) => Math.round(e.getBoundingClientRect()[side]);
    const rows = document.querySelectorAll('.timeline-scroll .msg');
    return { box: y(document.querySelector('.composer-box'), 'bottom'), typing: y(document.querySelector('.typing-bar'), 'top'), row: y(rows[rows.length - 1], 'bottom'), head: y(document.querySelector('.conv-head'), 'top'), history: y(document.querySelector('.timeline-wrap'), 'top') };
  })()`);
  const moving = () => p.eval<number>(`document.querySelector('.center').getAnimations({ subtree: true }).filter((a) => a.effect.getKeyframes().some((k) => k.translate)).length`);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  await p.eval(`__kb.ime(200)`);
  const laidOut = await look();
  for (const [from, name] of [[0, 'up from the bottom'], [KB, 'down from the top']] as const) {
    await p.eval(`__kb.ime(${from}); __kb.slide(${from}, [200, 200])`);
    const riding = await look();
    check((await moving()) > 0 && same(riding, laidOut), `riding ${name}, the chat is where a layout for that height puts it`, { riding, laidOut });
    const size = `document.querySelector('.timeline-scroll').clientHeight`;
    const tall = await p.eval<number>(size);
    await p.eval(`__kb.ime(90, false)`);
    check((await p.eval<number>(size)) === tall && same(await look(), riding), 'the reports on the way lay nothing out');
  }
  // Turned round halfway: the new slide takes over, and the end leaves nothing of either.
  await p.eval(`__kb.slide(200, [120, 120])`);
  check((await bottom(p)) === H - 120, 'a slide turned round goes on from the new one', await bottom(p));
  // A slide heard of late is where the keyboard is by then.
  await p.eval(`__kb.slide(0, [0, ${KB}], 285, 1000)`);
  check((await bottom(p)) === H - KB, 'a slide heard of after its end is at its end', await bottom(p));
  await p.eval(`__kb.ime(${KB})`);
  check((await moving()) === 0 && (await bottom(p)) === H - KB, 'settled, the page has the room itself', await bottom(p));
  // Scrolled up, Jump to latest rides along, and keeps to the middle.
  const pill = () => p.eval<number[] | null>(`(() => { const r = document.querySelector('.jump-latest')?.getBoundingClientRect(); return r ? [Math.round(r.left), Math.round(r.bottom)] : null; })()`);
  await p.eval(`__kb.ime(200); document.querySelector('.timeline-scroll').scrollTop = -1200`);
  await p.until(`!!document.querySelector('.jump-latest')`);
  await p.eval(`Promise.all(document.querySelector('.jump-latest').getAnimations().map((a) => a.finished))`);
  const pillLaidOut = await pill();
  await p.eval(`__kb.ime(${KB}); __kb.slide(${KB}, [200, 200])`);
  const pillRiding = await pill();
  check((await moving()) > 0 && pillLaidOut && same(pillRiding, pillLaidOut), 'riding, Jump to latest is where a layout for that height puts it', { pillRiding, pillLaidOut });
  await p.eval(`__kb.ime(${KB})`);
  // Scrolled to the oldest message there is no more history to stand in for the room: back to the reports.
  await p.eval(`(() => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = -s.scrollHeight; __kb.slide(${KB}, [${KB}, 0]); })()`);
  check((await moving()) === 0, 'at the oldest message the page follows the reports instead');
  await p.eval(`__kb.ime(0); document.querySelector('.timeline-scroll').scrollTop = 0`);
  await frames(p);
  check((await moving()) === 0 && (await bottom(p)) === shut, 'and down again the box is where it was', await bottom(p));
}

async function app(p: Page) {
  await p.until(`__kb && document.documentElement && !!document.querySelector('.app.phone')`);
  await frames(p);
  await p.eval(`__kb.ime(100, false)`);
  await p.until(`document.documentElement.classList.contains('kb-open')`);
  check(await p.eval(`!document.documentElement.style.getPropertyValue('--kb-room')`), 'the first moving frame leaves inherited keyboard space alone');
  await p.eval(`__kb.ime(0)`);
  const shut = await bottom(p);

  // The slide: the box never drops, and rides on the keyboard with nothing between.
  const ride: number[] = [];
  for (const h of [0, 20, 44, 90, 200, KB]) {
    await p.eval(`__kb.ime(${h}, false)`);
    ride.push(await bottom(p));
  }
  check(ride.every((b, i) => b <= (ride[i - 1] ?? shut)) && ride[0] === shut, 'the box only goes up as the keyboard does', { shut, ride });
  check(ride[4] === H - 200 && ride[5] === H - KB, 'the box sits right on the keyboard', ride);
  // Behind the box and the keyboard is the chat, to the bottom of the screen.
  const under = await p.eval<string[]>(`[${H - KB + 20}, ${H - 30}].map((y) => document.elementFromPoint(${W / 2}, y)?.closest('.sidebar, .tabbar, .center')?.className ?? 'none')`);
  check(under.every((c) => c === 'center' || c.startsWith('center ')), 'under the keyboard is the chat, not the list or its tabs', under);
  await shot(p, 'app-under-keyboard');
  // The app can report zero several frames before the animation ends. The last settled height
  // must not shrink the card again between zero and the final callback.
  await p.eval(`__kb.ime(${KB}); __kb.ime(80, false); __kb.ime(0, false)`);
  check((await bottom(p)) === shut && (await bottom(p, '.center')) === H, 'the first zero frame already restores the full card', await bottom(p));
  await p.eval(`__kb.ime(0)`);
  check((await bottom(p)) === shut, 'and the box is back over the home bar once it is gone');

  await rides(p, shut);

  // The panel in the keyboard's place, both ways.
  await draft(p);
  await log(p);
  await tap(p, '.composer-emoji');
  await p.until(`!!document.querySelector('.kp[data-open] .emoji-picker')`);
  check((await bottom(p)) === H - KB && (await bottom(p, '.kp')) === H, 'the emoji panel takes the keyboard\'s place without the box moving', [await bottom(p), await bottom(p, '.kp')]);
  await shot(p, 'app-panel');
  await tap(p, '.composer-emoji');
  await p.until(`!document.querySelector('.kp')`);
  check((await bottom(p)) === H - KB && (await focus(p)) === 'box' && (await selection(p)) === 'written', 'and its button brings the keyboard back to the same draft and selection', { at: await bottom(p), sel: await selection(p) });
  check((await log(p)) === 'down up', 'the keyboard went once and came once');

  // Emoji from the panel go in where the draft's caret or selection was, and writing goes on after them.
  for (const [name, from, to] of [['at the end', 12, 12], ['in the middle', 4, 4], ['over a selection', 5, 12]] as const) {
    await setDraft(p, 'half written');
    await p.eval(`document.querySelector('${BOX}').setSelectionRange(${from}, ${to})`);
    await tap(p, '.composer-emoji');
    await p.until(`!!document.querySelector('.kp[data-open] .ep-emoji')`);
    let put = '';
    for (const n of [1, 2]) {
      put += await p.eval<string>(`(() => { const e = document.querySelectorAll('.kp .ep-emoji')[${n}]; e.click(); return e.textContent.trim() || e.querySelector('img').alt; })()`);
      await frames(p);
    }
    const caret = await p.eval<number[]>(`(() => { const t = document.querySelector('${BOX}'); return [t.selectionStart, t.selectionEnd]; })()`);
    await tap(p, '.composer-emoji');
    await p.until(`!document.querySelector('.kp') && document.activeElement.matches('${BOX}')`);
    await p.send('Input.insertText', { text: 'X' });
    const text = await p.eval<string>(`document.querySelector('${BOX}').value`);
    const want = 'half written'.slice(0, from) + put + 'X' + 'half written'.slice(to);
    check(text === want && caret.every((c) => c === from + put.length), `two emoji from the panel ${name} of a draft, and typing goes on after them`, { text, want, caret });
  }
  await setDraft(p, 'half written');

  // Android's Back, then Emoji.
  await p.eval(`__kb.ime(0)`);
  await log(p);
  await p.eval(`(() => {
    window.__slide = [];
    const watch = () => { const k = document.querySelector('.kp'); if (k) __slide.push(Math.round(k.getBoundingClientRect().top)); if (__slide.length < 200 && !window.__slid) requestAnimationFrame(watch); };
    watch();
  })()`);
  await tap(p, '.composer-emoji');
  await p.until(`document.querySelector('.kp[data-open]')?.getBoundingClientRect().bottom === ${H}`);
  const slide = await p.eval<number[]>(`(window.__slid = true, __slide)`);
  check(slide.every((y, i) => y <= H && y <= (slide[i - 1] ?? H)), 'the panel only slides up', slide);
  check((await log(p)) === '' && (await focus(p)) !== 'box', 'Back, then Emoji: the keyboard stays down and the panel up', await focus(p));
  await tap(p, '.composer-emoji');
  await p.until(`!document.querySelector('.kp') && __kb.h > 0`);
  check((await log(p)) === 'up', 'its button still brings the keyboard');

  // Quick reactions over the keyboard.
  await p.eval(`document.querySelector('${BOX}').setSelectionRange(5, 12)`);
  // WebView's native hold can move focus off the draft before the sheet mounts.
  // Headless Chromium only sends mouse events on release, so play that order here.
  await p.eval(`window.addEventListener('pointerdown', e => {
    if (!e.defaultPrevented) document.activeElement.blur();
    e.target.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch' }));
  }, { once: true })`);
  await hold(p);
  const sheet = await bottom(p, '.cm-sheet');
  check((await log(p)) === '' && (await focus(p)) === 'box' && sheet === H - KB && (await bottom(p)) === H - KB, 'a long press puts the quick reactions over the keyboard, and nothing moves', { sheet, focus: await focus(p) });
  await shot(p, 'app-quick');
  await tap(p, '.cm-sheet .sheet-quick button');
  await noSheet(p);
  await frames(p);
  check((await log(p)) === '' && (await focus(p)) === 'box' && (await selection(p)) === 'written', 'a quick reaction leaves the keyboard, the draft and its selection', await selection(p));
  await hold(p);
  await back(p);
  await noSheet(p);
  check((await log(p)) === '' && (await focus(p)) === 'box', 'so does leaving it');

  // On to all the reactions, and their search.
  await hold(p);
  await tap(p, '.cm-sheet .sheet-quick .more');
  await p.until(`!!document.querySelector('.sheet.emoji-picker') && !document.querySelector('.cm-sheet')`);
  await frames(p);
  check((await log(p)) === 'down' && (await focus(p)) === 'sheet', 'More reactions puts the keyboard away, once', await focus(p));
  await tap(p, '.sheet.emoji-picker .ep-search input');
  await p.send('Input.insertText', { text: 'face' });
  await p.until(`document.querySelectorAll('.sheet.emoji-picker .ep-grid').length === 1 && document.querySelectorAll('.sheet.emoji-picker .ep-emoji').length > 20`);
  const last = await p.eval<{ below: number; hit: boolean }>(`(() => {
    const s = document.querySelector('.sheet.emoji-picker .ep-scroll');
    s.scrollTop = s.scrollHeight;
    const e = [...s.querySelectorAll('.ep-emoji')].pop();
    const r = e.getBoundingClientRect();
    return { below: Math.round(r.bottom) - ${H - KB}, hit: e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
  })()`);
  check(last.below <= 0 && last.hit, 'the last result scrolls into sight above the keyboard', last);
  await shot(p, 'app-search');
  await log(p);
  await p.eval(`__kb.ime(0)`);
  await back(p);
  await noSheet(p);
  await frames(p);
  check((await log(p)) === 'down' && (await focus(p)) !== 'box', 'Back puts the keyboard away and Back again the picker: the keyboard stays down', await focus(p));

  // With the keyboard down a sheet leaves it down.
  await hold(p);
  check((await focus(p)) === 'sheet' && (await bottom(p, '.cm-sheet')) === H, 'with the keyboard down the sheet has the focus', { focus: await focus(p), sheet: await bottom(p, '.cm-sheet'), log: await log(p) });
  await tap(p, '.cm-sheet .sheet-quick button');
  await noSheet(p);
  await frames(p);
  check((await log(p)) === '', 'and a pick leaves the keyboard down');
}

/** A browser: the page is resized for the keyboard, a moment after the focus changes. */
async function browser(p: Page) {
  const size = async (h: number) => {
    await p.size(W, h, true);
    await p.until(`innerHeight === ${h}`);
    await frames(p);
  };
  await draft(p);
  await size(H - KB);
  check((await bottom(p)) === H - KB, 'browser: the box sits right on the keyboard', await bottom(p));
  await tap(p, '.composer-emoji');
  await p.until(`!!document.querySelector('.kp[data-open]')`);
  await p.until(`!document.activeElement.matches('${BOX}')`);
  await p.until(`document.querySelector('.kp').getBoundingClientRect().bottom === ${H}`);
  const before = { box: await bottom(p), panel: await bottom(p, '.kp') };
  for (const remaining of [KB - 40, 100, 24]) {
    await size(H - remaining);
    check((await bottom(p)) === H - KB && (await bottom(p, '.kp')) === H, 'browser: the box stays put through an intermediate resize', remaining);
  }
  await size(H);
  const after = { box: await bottom(p), panel: await bottom(p, '.kp') };
  check(before.box === H - KB && after.box === H - KB, 'browser: the panel and the leaving keyboard take one room, not two', { before, after });
  check(before.panel === H && after.panel === H, 'browser: the panel comes out from under the keyboard, in place', { before, after });
  await tap(p, '.composer-emoji');
  await p.until(`document.activeElement.matches('${BOX}')`);
  check((await bottom(p)) === H - KB, 'browser: the keyboard button focuses the box, which waits where it is');
  await size(H - KB);
  await p.until(`!document.querySelector('.kp')`);
  check((await bottom(p)) === H - KB && (await selection(p)) === 'written', 'browser: and the keyboard takes the panel\'s place', await bottom(p));
  await hold(p);
  await back(p);
  await noSheet(p);
  check((await focus(p)) === 'box' && (await selection(p)) === 'written', 'browser: a hold keeps the draft focused and selected');
  await touch(p, 'touchStart', await messagePoint(p));
  await touch(p, 'touchEnd');
  check((await focus(p)) !== 'box', 'browser: a short tap on a message still dismisses the keyboard');
}

const hub = await startDemoHub({ prefix: 'dither-keyboard-hub-' });
const b = await launch();
try {
  const chat = await scrollableChannel(hub.url);
  const url = `${hub.url}/#/c/${encodeURIComponent(chat.id)}`;
  const p = b.page;
  await p.size(W, H, true);
  await p.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: NAV, left: 0, right: 0 } }).catch(() => {});
  await p.goto(url);
  await ready(p);
  await browser(p);
  await p.size(W, H, true);
  await p.eval(`localStorage.clear()`);
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: APP });
  await p.goto('about:blank');
  await p.goto(url);
  await ready(p);
  await app(p);
  if (p.errors.length) check(false, 'no page errors', p.errors);
} catch (e) {
  await shot(b.page, 'stuck');
  console.log('page:', await b.page.eval(`JSON.stringify({ focus: document.activeElement.outerHTML.slice(0, 120), sheet: document.querySelector('.sheet')?.innerText.slice(0, 200), errors: 0 })`).catch(() => ''), b.page.errors);
  throw e;
} finally {
  await b.close();
  await hub.stop();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
