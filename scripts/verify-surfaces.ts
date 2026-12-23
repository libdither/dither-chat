/**
 * The account's own client as something you look at (docs/surfaces.md), end to end against a demo hub of its own in
 * headless Chromium. The demo accounts' clients are stand-in screens (packages/hub/src/demosurface.ts) that keep what
 * they were told to show and every press they were sent, so this checks both ends:
 *
 * - "Show in Discord" on a message and on a channel opens that account's live view on it, and the client shows it;
 *   where showing does more (the demo Signal), it asks first and shows nothing on a no; a network without a client
 *   of its own has no such entry.
 * - A channel says which apps run in it; Join opens only the app's part of the client's screen, and a click on the
 *   page lands on the same square of the app's board, at any window size and after the client draws the app
 *   elsewhere; Whole Screen, Open, Leave; an app that ends closes its window; one in a voice channel you are not in
 *   is refused with why.
 * - On a phone: no apps strip and no app window (the client's whole screen instead), and Show in Discord stays.
 *
 *   bun scripts/verify-surfaces.ts [--shots /tmp/shots]
 * Starts its own hub on a free port with a throwaway data dir. DITHER_WEB_DIST serves another web build.
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DEMO_ALLOW, DEMO_SCREEN, type DemoSurfaceLog } from '../packages/hub/src/demosurface.ts';
import { launch } from './browser.ts';
import { startDemoHub, until as waitUntil } from './demo-harness.ts';
import { loadScenarios } from './scenarios.ts';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;
if (shots) mkdirSync(shots, { recursive: true });

let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
};
/** Waits for the exact thing asked for; throws when it never comes. */
const until = <T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 30_000) =>
  waitUntil(f, { what, timeoutMs: ms });

const hub = await startDemoHub({ prefix: 'dither-surfaces-hub-' });
const { url } = hub;
/** What a demo account's stand-in screen shows and was sent (demosurface.ts DemoSurfaceLog). */
type Log = DemoSurfaceLog;
const action = async <T>(accountId: string, name: string, a?: unknown): Promise<T> => {
  const r = (await (await fetch(`${url}/api/accounts/${accountId}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: name, args: a }) })).json()) as { ok?: boolean; result?: T; error?: string };
  if (!r.ok) throw new Error(`${name}: ${r.error ?? JSON.stringify(r)}`);
  return r.result as T;
};
const log = (accountId: string) => action<Log>(accountId, 'surfaceLog');

const { page: p, close } = await launch();
try {
  const demo = await loadScenarios(hub, 'online');
  const { boot } = demo;
  const { general, hangout, matrixRoom, signalChat, space, discord, signal } = demo.surfaces();
  const generalPath = `/s/${space.id}/c/${general.id}`;

  // ---------------------------------------------------------------- what the hub says
  const acts = await until('the apps running in the demo world', async () => {
    const v = (await (await fetch(`${url}/api/surfaces`)).json()) as P.ActivitiesView;
    return v.channels.length >= 2 ? v : null;
  });
  const checkers = acts.channels.find((c) => c.conversationId === general.id)?.activities[0];
  const sketch = acts.channels.find((c) => c.conversationId === hangout.id)?.activities[0];
  check(checkers?.name === 'Checkers Club' && sketch?.name === 'Sketch Along' && acts.surfaces.length === 0, 'the hub says which apps run where, and that no client of yours is in one', acts);
  check(checkers?.participants.length === 0, 'who is in an app is not kept while the adversarial voice setting is off');
  check(
    boot.accounts.filter((a) => a.capabilities.includes('reveal')).every((a) => a.liveView) && discord.every((id) => boot.accounts.find((a) => a.id === id)!.capabilities.includes('activities')),
    'the demo Discord and Signal accounts have a client with a screen',
  );
  if (!checkers || !sketch) throw new Error('no demo apps');

  // ---------------------------------------------------------------- page helpers
  const holds = (expr: string, ms = 20_000) =>
    p.until(expr, ms).then(
      () => true,
      () => false,
    );
  async function mouse(type: string, x: number, y: number, button: 'left' | 'right' | 'none' = 'none') {
    const buttons = type === 'mousePressed' ? { none: 0, left: 1, right: 2 }[button] : 0;
    await p.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  async function click(x: number, y: number, button: 'left' | 'right' = 'left') {
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, button);
    await mouse('mouseReleased', x, y, button);
  }
  type Box = { x: number; y: number; width: number; height: number };
  const box = (sel: string) => p.eval<Box | null>(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  // More grows the palette before its ResizeObserver moves it back into the viewport. A point
  // inside a cropped screen must hit the canvas, even when the rest of the board is clear.
  const targetPoint = (find: string, xFraction: number, yFraction: number) =>
    p.eval<{ x: number; y: number } | string>(`(async () => {
      const e = ${find};
      if (!e) return 'missing target';
      if (e.closest('.cm, .cm-sheet')) e.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const point = () => {
        const r = (e.closest('.sv-clip') ?? e).getBoundingClientRect();
        return { x: r.x + r.width * ${xFraction}, y: r.y + r.height * ${yFraction} };
      };
      const at = point();
      for (let i = 0; i < 3; i++) {
        await new Promise(requestAnimationFrame);
        const { x, y } = point();
        if (x !== at.x || y !== at.y) return 'moving target';
        const hit = document.elementFromPoint(x, y);
        if (!hit) return 'outside the viewport';
        if (!e.contains(hit)) return 'covered by ' + hit.tagName + '.' + [...hit.classList].join('.');
      }
      return at;
    })()`);
  async function clickTarget(find: string, what: string, button: 'left' | 'right', xFraction = 0.5, yFraction = 0.5) {
    let reason = '';
    const at = await waitUntil(async () => {
      const point = await targetPoint(find, xFraction, yFraction);
      if (typeof point !== 'string') return point;
      reason = point;
      return null;
    }, { what: `a steady, clickable ${what}`, describe: () => reason });
    await click(at.x, at.y, button);
  }
  const clickOn = (sel: string, button: 'left' | 'right' = 'left') => clickTarget(`document.querySelector(${JSON.stringify(sel)})`, sel, button);
  const menuItems = `[...document.querySelectorAll('.cm .cm-item, .cm-sheet .sheet-action')]`;
  const items = () => p.eval<string[]>(`${menuItems}.map((e) => e.textContent.trim())`);
  const menuItem = (label: string) => clickTarget(`${menuItems}.find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)}))`, label, 'left');
  async function open(path: string, convId: string) {
    await holds(`!document.querySelector('.cm, .cm-sheet') && !history.state?.layer`);
    const t0 = Date.now() - 1;
    await p.goto(`${url}/#${path}`);
    await p.until(`(() => { const m = performance.getEntriesByName('dither:timeline').at(-1); return !!m && m.detail?.key === 'c:${convId}' && performance.timeOrigin + m.startTime >= ${t0}; })()`, 30_000);
  }
  const liveViewOpen = `!!document.querySelector('.lv-full:not(.sv-full) .lv-state.connected')`;
  const closeLiveView = async () => {
    await clickOn('.lv-full [aria-label="Close live view"]');
    await p.until(`!document.querySelector('.lv-full')`, 15_000);
  };
  const toastText = () => p.eval<string>(`[...document.querySelectorAll('.toasts .toast')].map((t) => t.textContent).join(' | ')`);
  /** A picture for a person to look at: without the notices the demo world happens to raise meanwhile. */
  const shot = async (name: string) => {
    if (!shots) return;
    await p.eval(`(async () => { document.querySelector('.toasts')?.style.setProperty('display', 'none'); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
    await p.shot(join(shots, `${name}.png`));
    await p.eval(`document.querySelector('.toasts')?.style.removeProperty('display')`);
  };

  // Open the page after both scheduled demo notices have been rated. Otherwise a banner can
  // arrive between the final hit test and mouse-down and take the press (notices/fake.ts).
  await until('the live demo notices to settle', async () => {
    const { items } = await hub.json<P.NoticesPage>('/api/notices');
    return ['stopped', 'assign'].every((reason) => items.some((n) => n.reason === reason && n.triage));
  });

  // ---------------------------------------------------------------- show in the client: a message
  await p.size(1280, 800);
  await open(generalPath, general.id);
  // A right-click in the middle of a link opens the link menu. Use the same plain message on both screens.
  const history = await hub.json<{ messages: P.MessageView[] }>(`/api/conversations/${general.id}/messages?limit=100`);
  const picked = history.messages.slice().reverse().find((m) => m.kind === 'text' && !m.deleted && /^[a-z ,.!?]+$/i.test(m.body));
  if (!picked) throw new Error('missing the plain demo message in general');
  const msgSel = `#m-${picked.id} .msg-body`;
  async function showMessage() {
    await p.until(`!!document.querySelector('${msgSel}')`, 20_000);
    await p.eval(`document.querySelector('${msgSel}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
  }
  await showMessage();
  await clickOn(msgSel, 'right');
  await p.until(`!!document.querySelector('.cm-palette .cm-item')`, 15_000);
  await clickOn('.cm-palette [data-track="more actions"]');
  await p.until(`!!document.querySelector('.cm-palette [data-track="show in client"]')`);
  check((await items()).includes('Show in Discord'), 'a Discord message has Show in Discord', await items());
  await shot('message-menu');
  await menuItem('Show in Discord');
  check(await holds(liveViewOpen), "it opens the account's live view, connected");
  const revealed = await until('the client to show the message', async () => {
    for (const id of discord) {
      const l = await log(id);
      if (l.shown?.message === picked.nativeId && l.viewers > 0) return { id, l };
    }
    return null;
  });
  check(revealed.l.shown?.conversation === general.nativeId && revealed.l.reveals === 1, 'the client shows that message in its channel, by their native ids', revealed.l.shown);
  check((await Promise.all(discord.filter((id) => id !== revealed.id).map(log))).every((l) => l.reveals === 0), 'only one account was told');
  await p.until(`(() => { const c = document.querySelector('.lv-screen canvas'); return !!c && c.width === 1280 && c.height === 800; })()`, 15_000);
  // The picked message's mark, drawn by the stand-in: the page shows the client's own picture.
  const pixel = (sel: string, x: number, y: number) => p.eval<number[]>(`[...document.querySelector(${JSON.stringify(sel)}).getContext('2d').getImageData(${x}, ${y}, 1, 1).data].slice(0, 3)`);
  check(await holds(`(() => { const d = document.querySelector('.lv-screen canvas').getContext('2d').getImageData(313, 400, 1, 1).data; return d[0] === 250 && d[1] === 190 && d[2] === 60; })()`), 'the live view draws what the client shows', await pixel('.lv-screen canvas', 313, 400));
  await shot('revealed-message');
  await closeLiveView();

  // ---------------------------------------------------------------- show in the client: a channel
  await clickOn('.conv-head .conv-head-text', 'right');
  await p.until(`!!document.querySelector('.cm .cm-item')`, 15_000);
  check((await items()).includes('Show in Discord'), 'a Discord channel has Show in Discord');
  await menuItem('Show in Discord');
  check(await holds(liveViewOpen), 'it opens the live view again');
  const again = await until('the client to show the channel', async () => {
    const l = await log(revealed.id);
    return l.reveals === 2 ? l : null;
  });
  check(again.shown?.conversation === general.nativeId && again.shown.message === undefined, 'the client shows the channel, no message picked', again.shown);
  await closeLiveView();
  check((await log(revealed.id)).viewers === 0 || (await until('the viewer to go', async () => (await log(revealed.id)).viewers === 0)), 'closing the live view disconnects from the screen');

  // ---------------------------------------------------------------- an app: join, and clicks through the crop
  await p.until(`!!document.querySelector('.apps-strip .apps-row')`, 15_000);
  const strip = await p.eval<string>(`document.querySelector('.apps-strip').textContent`);
  check(strip.includes('Checkers Club') && strip.includes('Running here') && strip.includes('Join'), 'the channel says which app runs in it, with Join', strip);
  await shot('strip');

  // That it draws the strip and no list again is syncmodel.ts NOT_DB's, in test/versions.test.ts: what a page draws
  // in a stretch of time is also its clocks and the demo's own messages, so it is not counted here.
  for (const id of discord) await action(id, 'activityStart', { conversation: general.nativeId, app: 'mini-golf', name: 'Mini Golf' });
  check(await holds(`document.querySelectorAll('.apps-strip .apps-row').length === 2`), 'an app someone starts is listed as it starts');
  for (const id of discord) await action(id, 'activityEnd', { conversation: general.nativeId, app: 'mini-golf' });
  check(await holds(`document.querySelectorAll('.apps-strip .apps-row').length === 1`), 'and gone as it ends');

  await clickOn('.apps-strip [data-track="join app"]');
  check(await holds(`!!document.querySelector('.sv-full .sv-clip[data-scale] canvas') && !!document.querySelector('.sv-full .lv-state.connected')`), 'Join opens the app by itself, connected');
  const joined = await until('a client to be in the app', async () => {
    for (const id of discord) {
      const l = await log(id);
      if (l.app && l.viewers > 0) return { id, l };
    }
    return null;
  });
  const RECT = joined.l.app!.rect;
  check(joined.l.app!.app === checkers.app && joined.l.app!.conversation === general.nativeId, "the client joined that app in that channel, by their native ids", joined.l.app);
  const surfaces = ((await (await fetch(`${url}/api/surfaces`)).json()) as P.ActivitiesView).surfaces;
  check(surfaces.length === 1 && surfaces[0].accountId === joined.id && JSON.stringify(surfaces[0].rect) === JSON.stringify(RECT), 'the hub has where the client drew it', surfaces);
  check(surfaces[0].covered === true && joined.l.covered, "and that the client's own dialog is over it: it asks before it opens this app the first time", surfaces[0]);

  /**
   * The crop on the page: the visible box, and how the whole screen under it is placed. Once it is fitted to the stage
   * as it is now (`data-fit`: a resize is measured a frame later) and the picture is drawn at its scale.
   */
  const crop = async () => {
    await p.until(`(() => { const c = document.querySelector('.sv-clip'), s = document.querySelector('.sv-screen canvas'), st = document.querySelector('.sv-stage'); if (!c || !s || !st) return false; const a = c.getBoundingClientRect(), b = s.getBoundingClientRect(); return a.width > 0 && c.dataset.fit === st.clientWidth + 'x' + st.clientHeight && Math.abs(b.width / 1280 - Number(c.dataset.scale)) < 0.002; })()`, 15_000);
    return p.eval<{ clip: Box; canvas: Box; scale: number; stage: Box }>(
      `(() => { const r = (e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; }; const c = document.querySelector('.sv-clip'); return { clip: r(c), canvas: r(document.querySelector('.sv-screen canvas')), scale: Number(c.dataset.scale), stage: r(document.querySelector('.sv-stage')) }; })()`,
    );
  };
  const near = (a: number, b: number, by = 1.5) => Math.abs(a - b) <= by;
  /** The crop shows exactly `rect` of the screen: its size at one scale, and the screen's corner where it must be. */
  const cropIs = async (rect: P.ScreenRect, what: string) => {
    const c = await crop();
    const fits = near(c.clip.width, rect.width * c.scale) && near(c.clip.height, rect.height * c.scale) && near(c.canvas.x, c.clip.x - rect.x * c.scale) && near(c.canvas.y, c.clip.y - rect.y * c.scale);
    const inside = c.clip.x >= c.stage.x - 1 && c.clip.y >= c.stage.y - 1 && c.clip.x + c.clip.width <= c.stage.x + c.stage.width + 1 && c.clip.y + c.clip.height <= c.stage.y + c.stage.height + 1;
    const filled = near(c.clip.width, c.stage.width, 2) || near(c.clip.height, c.stage.height, 2);
    check(fits && inside && filled, what, c);
    return c;
  };
  // Aim within the visible crop, but require the canvas itself to receive the click. A notification
  // can cover a corner while the rest of the board is ready. Never repeat a click that turns a square.
  const canvas = `document.querySelector('.sv-clip .sv-screen canvas')`;
  const clickScreen = async (what: string, x: number, y: number) => {
    await crop();
    await clickTarget(canvas, what, 'left', x, y);
  };
  /** Click the middle of a square of the board on the page; the client must get a press in that square, at that point. */
  const press = async (col: number, row: number, rect: P.ScreenRect, what: string) => {
    const before = (await log(joined.id)).presses.length;
    await clickScreen(`square ${col},${row}`, (col + 0.5) / 8, (row + 0.5) / 5);
    const l = await waitUntil(async () => {
      const now = await log(joined.id);
      return now.presses[before] ? now : null;
    }, { what: `the press on ${col},${row}`, describe: async () => ({ before, count: (await log(joined.id)).presses.length }) });
    const got = l.presses[before];
    const want = { x: rect.x + ((col + 0.5) / 8) * rect.width, y: rect.y + ((row + 0.5) / 5) * rect.height };
    check(got.cell === `${col},${row}` && near(got.x, want.x, 2) && near(got.y, want.y, 2) && l.presses.length === before + 1, what, { got, want, before, count: l.presses.length });
    return l;
  };

  // ---------------------------------------------------------------- the client asks first: its whole screen until answered
  const WHOLE = { x: 0, y: 0, ...DEMO_SCREEN };
  await p.until(`!!document.querySelector('.sv-full .sv-note')`, 15_000);
  const note = await p.eval<string>(`document.querySelector('.sv-full .sv-note').textContent`);
  check(note.includes('Discord is asking something before it shows Checkers Club'), 'the window says the client is asking something first', note);
  await cropIs(WHOLE, "and shows all of the client's window meanwhile, so its dialog can be answered");
  await shot('app-covered');
  // A press on the board does nothing while the dialog is up; the dialog's own button, pressed through the page, does.
  await clickScreen('covered board', (RECT.x + 60) / WHOLE.width, (RECT.y + 60) / WHOLE.height);
  const blocked = await until('the press on the covered board', async () => {
    const now = await log(joined.id);
    return now.presses.length === 1 ? now : null;
  });
  check(blocked.covered && blocked.app?.marked.length === 0 && blocked.presses[0].cell === undefined, 'a press on the app under the dialog turns no square', blocked.presses);
  await clickScreen('Allow button', (DEMO_ALLOW.x + DEMO_ALLOW.width / 2) / WHOLE.width, (DEMO_ALLOW.y + DEMO_ALLOW.height / 2) / WHOLE.height);
  const allowed = await until('the dialog to be answered', async () => {
    const now = await log(joined.id);
    return now.covered ? null : now;
  });
  check(allowed.presses.length === 2 && near(allowed.presses[1].x, DEMO_ALLOW.x + DEMO_ALLOW.width / 2, 2) && near(allowed.presses[1].y, DEMO_ALLOW.y + DEMO_ALLOW.height / 2, 2), 'its Allow button, pressed on the page, is pressed in the client', allowed.presses);
  check(await holds(`!document.querySelector('.sv-full .sv-note') && !!document.querySelector('.sv-full .lv-state.connected')`), 'answered: the note goes');
  check(allowed.viewers === 1, 'and the picture was not reconnected for it', allowed.viewers);

  await cropIs(RECT, "the window shows only the app's part of the screen, as large as fits, never stretched");
  let l = await press(3, 2, RECT, 'a click in the middle of the board lands on that square');
  l = await press(0, 0, RECT, 'a click on the first square lands on it');
  // A banner over just the last square must block that point until it clears.
  await p.eval(`(() => {
    const cover = document.createElement('div');
    cover.className = 'test-cover';
    cover.style.cssText = 'position:absolute;right:0;bottom:0;width:12.5%;height:20%';
    document.querySelector('.sv-clip').append(cover);
  })()`);
  const corner = await targetPoint(canvas, 7.5 / 8, 4.5 / 5);
  check(corner === 'covered by DIV.test-cover', 'the last square is obstructed', corner);
  await p.eval(`document.querySelector('.sv-clip .test-cover').remove()`);
  l = await press(7, 4, RECT, 'a click on the last square lands on it');
  check(JSON.stringify(l.app?.marked) === JSON.stringify(['3,2', '0,0', '7,4']), 'the app has the three squares turned over', l.app?.marked);
  // The turned square comes back in the picture: the piece's colour at that square's middle, in the screen's own pixels.
  check(
    await holds(`(() => { const d = document.querySelector('.sv-screen canvas').getContext('2d').getImageData(${RECT.x + 3.5 * 120}, ${RECT.y + 2.5 * 120}, 1, 1).data; return d[0] === 200 && d[1] === 60 && d[2] === 60; })()`),
    'the page draws the square turned over',
  );
  await shot('app-window');

  await p.size(1000, 560);
  await cropIs(RECT, 'in a smaller window the crop is rescaled to fit');
  await press(5, 1, RECT, 'and a click still lands on its square');
  await p.size(1280, 800);

  // The client draws the app elsewhere (its panel resized): the hub says so, and the page cuts the new part.
  const MOVED = { x: 400, y: 150, width: 800, height: 600 };
  await action(joined.id, 'activityMove', { rect: MOVED });
  await p.until(`(() => { const c = document.querySelector('.sv-clip')?.getBoundingClientRect(); return !!c && Math.abs(c.width / c.height - ${MOVED.width / MOVED.height}) < 0.01; })()`, 15_000);
  await cropIs(MOVED, 'the app drawn elsewhere on the screen: the window follows it');
  await press(0, 0, MOVED, 'a click lands on the first square where it now is');
  await press(7, 4, MOVED, 'and on the last');
  await shot('app-window-moved');

  // ---------------------------------------------------------------- whole screen, open, leave
  await clickOn('.sv-full [data-track="whole screen"]');
  check(await holds(liveViewOpen), "Whole Screen shows all of the client's window");
  await closeLiveView();
  await p.until(`!!document.querySelector('.apps-strip [data-track="open app"]')`, 15_000);
  const inApp = await p.eval<string>(`[...document.querySelectorAll('.apps-strip button')].map((b) => b.textContent.trim()).join(',')`);
  check(inApp === 'Open,Leave', 'in the app, the channel offers Open and Leave', inApp);
  await shot('strip-joined');
  await clickOn('.apps-strip [data-track="open app"]');
  check(await holds(`!!document.querySelector('.sv-full .sv-clip[data-scale] canvas')`), 'Open shows the app again');
  // Escape and back. While the app has the keyboard an Escape is the app's, as every key is; from the window's own
  // bar it closes the window, as back does (docs/desktop.md "Escape and back").
  const escape = async () => {
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  };
  const appOpen = `!!document.querySelector('.sv-full .sv-clip[data-scale] canvas') && !!document.querySelector('.sv-full .lv-state.connected')`;
  const reopen = async () => {
    await clickOn('.apps-strip [data-track="open app"]');
    await p.until(appOpen, 20_000);
  };
  await p.until(appOpen, 20_000);
  await clickScreen('centre of the app', 0.5, 0.5);
  const keysBefore = (await log(joined.id)).keys.length;
  await escape();
  const keyed = await until('the Escape to reach the app', async () => {
    const now = await log(joined.id);
    return now.keys.length > keysBefore ? now : null;
  });
  check(keyed.keys[keysBefore] === 0xff1b && (await p.eval<boolean>(`!!document.querySelector('.sv-full')`)), 'an Escape typed into the app goes to the app, and the window stays', keyed.keys);
  await p.eval(`document.querySelector('.sv-full [data-track="close"]').focus()`);
  await escape();
  check(await holds(`!document.querySelector('.lv-full')`), "an Escape from the window's bar closes the window");
  check((await log(joined.id)).app !== null, 'and leaves you in the app');
  await reopen();
  await p.eval(`history.back()`);
  check(await holds(`!document.querySelector('.lv-full')`), 'back closes it too');
  await reopen();
  await clickOn('.sv-full [data-track="close"]');
  await p.until(`!document.querySelector('.lv-full')`, 15_000);
  check((await log(joined.id)).app !== null, 'closing the window leaves you in the app');
  await clickOn('.apps-strip [data-track="leave app"]');
  check(await holds(`!!document.querySelector('.apps-strip [data-track="join app"]') && !document.querySelector('.apps-strip [data-track="open app"]')`), 'Leave: the channel offers Join again');
  check((await until('the client to leave', async () => ((await log(joined.id)).app === null ? true : null))) === true, 'the client left the app');

  // ---------------------------------------------------------------- the app ends while its window is open
  await clickOn('.apps-strip [data-track="join app"]');
  await p.until(`!!document.querySelector('.sv-full .sv-clip[data-scale] canvas')`, 20_000);
  const inNow = await until('a client to be in the app again', async () => {
    for (const id of discord) if ((await log(id)).app) return id;
    return null;
  });
  check(inNow === joined.id && (await holds(`!document.querySelector('.sv-full .sv-note')`)) && !(await log(inNow)).covered, 'joined a second time, the client does not ask again');
  for (const id of discord) await action(id, 'activityEnd', { conversation: general.nativeId, app: checkers.app });
  check(await holds(`!document.querySelector('.lv-full')`), 'an app that ends closes its window');
  check(!(await toastText()).includes('The app closed'), 'the window closes without a second notice', await toastText());
  check(await holds(`!document.querySelector('.apps-strip')`), 'the channel no longer lists it');
  check((await log(inNow)).app === null, 'the client is in none');
  for (const id of discord) await action(id, 'activityStart', { conversation: general.nativeId, app: checkers.app, name: 'Checkers Club' });
  check(await holds(`!!document.querySelector('.apps-strip [data-track="join app"]')`), 'one started again is listed again');

  // ---------------------------------------------------------------- a voice channel's app
  await open(`/s/${space.id}/c/${hangout.id}`, hangout.id);
  await p.until(`!!document.querySelector('.apps-strip .apps-row')`, 15_000);
  check((await p.eval<string>(`document.querySelector('.apps-strip').textContent`)).includes('Sketch Along'), "a voice channel's app is listed");
  await p.eval(`document.querySelectorAll('.toasts .toast-x').forEach((x) => x.click())`);
  await clickOn('.apps-strip [data-track="join app"]');
  check(await holds(`[...document.querySelectorAll('.toasts .toast')].some((t) => t.textContent.includes('Not joined') && t.textContent.includes('Join the call there first'))`), 'joining it without being in the call is refused, with why', await toastText());
  check(!(await p.eval<boolean>(`!!document.querySelector('.lv-full')`)) && (await Promise.all(discord.map(log))).every((x) => x.app === null), 'no window opens and no client joins');

  // ---------------------------------------------------------------- a network without a client of its own
  await open(`/c/${matrixRoom.id}`, matrixRoom.id);
  await clickOn('.conv-head .conv-head-text', 'right');
  await p.until(`!!document.querySelector('.cm .cm-item')`, 15_000);
  const matrixItems = await items();
  check(matrixItems.includes('Copy dither-chat ID') && !matrixItems.some((i) => i.startsWith('Show in')), 'a Matrix room has no Show in entry', matrixItems.filter((i) => i.startsWith('Show')));
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await p.until(`!document.querySelector('.cm')`, 15_000);

  // ---------------------------------------------------------------- showing does more: asked first
  await open(`/c/${signalChat.id}`, signalChat.id);
  await clickOn('.conv-head .conv-head-text', 'right');
  await p.until(`!!document.querySelector('.cm .cm-item')`, 15_000);
  check((await items()).includes('Show in Signal'), 'a Signal chat has Show in Signal');
  await menuItem('Show in Signal');
  await p.until(`!!document.querySelector('.confirm-dialog')`, 15_000);
  const asked = await p.eval<string>(`document.querySelector('.confirm-dialog').innerText`);
  check(asked.includes('Signal tells them you have read their messages') && asked.includes('Show it anyway?'), 'it asks first, saying what showing does', asked);
  await clickOn('.confirm-dialog .confirm-actions .btn.ghost');
  await p.until(`!document.querySelector('.confirm-dialog')`, 15_000);
  await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  check(!(await p.eval<boolean>(`!!document.querySelector('.lv-full')`)) && (await log(signal)).shown === null && (await log(signal)).reveals === 0, 'a no shows nothing, in the page and in the client');
  await clickOn('.conv-head .conv-head-text', 'right');
  await p.until(`!!document.querySelector('.cm .cm-item')`, 15_000);
  await menuItem('Show in Signal');
  await p.until(`!!document.querySelector('.confirm-dialog')`, 15_000);
  await clickOn('.confirm-dialog .confirm-actions .btn.primary');
  await p.until(`!document.querySelector('.confirm-dialog')`, 15_000);
  check(await holds(liveViewOpen), 'a yes opens the live view');
  const sig = await until('the Signal client to show the chat', async () => {
    const x = await log(signal);
    return x.shown ? x : null;
  });
  check(sig.shown?.conversation === signalChat.nativeId && sig.reveals === 1, 'and the client shows the chat', sig.shown);
  await closeLiveView();

  // ---------------------------------------------------------------- phone
  await open(generalPath, general.id);
  await p.until(`!!document.querySelector('.apps-strip [data-track="join app"]')`, 15_000);
  await clickOn('.apps-strip [data-track="join app"]');
  await p.until(`!!document.querySelector('.sv-full .sv-clip[data-scale] canvas')`, 20_000);
  await p.size(390, 844, true);
  check(await holds(liveViewOpen), "a phone gets the client's whole screen, not the app by itself");
  await closeLiveView();
  check(await holds(`!!document.querySelector('.conv-head') && !document.querySelector('.apps-strip')`), 'on a phone the channel has no apps strip');
  await shot('phone-channel');
  await showMessage();
  const rect = (await box(msgSel))!;
  const at = { x: rect.x + Math.min(rect.width, 40) / 2, y: rect.y + rect.height / 2 };
  await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
  await p.until(`!!document.querySelector('.cm-sheet')`, 15_000);
  await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await clickOn('.cm-sheet [data-track="more actions"]');
  await p.until(`!!document.querySelector('.cm-sheet [data-track="show in client"]')`);
  check((await items()).includes('Show in Discord'), "the phone's sheet for a message has Show in Discord too", (await items()).filter((i) => i.startsWith('Show')));
  await shot('phone-sheet');

  // The refused join is the one request that is meant to fail.
  const errors = p.errors.filter((e) => !(e.includes('409') && e.includes(`/activities/${sketch.app}/join`)));
  check(errors.length === 0, 'no page errors', errors.slice(0, 3));
} finally {
  await close();
  await hub.stop();
}
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
