/**
 * In-call camera and video window on a phone (docs/calls.md "The video window"), end to end in headless Chromium with
 * two fake cameras and the demo call room as the far end:
 *
 * - Multi-route DM (PersonChat): joining, turning the camera on, self-view and remote video playing inside the docked
 *   slot under the header with the call bar still present (not returning null because PersonChat had no slot);
 * - Reconfiguring views via the layout menu: Grid + Tile, Fill (hiding the composer), and back to Dock + Corner;
 * - Switching camera direction: the flip button swaps to the second camera without unmounting the video window, and the
 *   far end keeps receiving video frames;
 * - Page full-screen fallback (Android WebView, where native requestFullscreen does not show): fills the viewport and
 *   history.back() leaves full screen without leaving the chat;
 * - Dragging the self-view inset horizontally moves it to the other corner without triggering the phone pager's swipe back;
 * - Opening the same person via #/people/<id> or another route of the same person keeps the video window and call bar;
 *   leaving to #/inbox hides only video; leaving ends the call with zero page errors.
 *
 *   bun run web:build && bun scripts/verify-call-phone.ts [--web packages/web/dist] [--shots <dir>]
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, type Page } from './browser.ts';
import { startDemoHub } from './demo-harness.ts';

const rawArgs = process.argv.slice(2);
const opt = (name: string) => {
  const i = rawArgs.indexOf(`--${name}`);
  return i >= 0 ? rawArgs[i + 1] : undefined;
};
const plain = rawArgs.filter((a, i) => !a.startsWith('--') && !rawArgs[i - 1]?.startsWith('--'));
const shots = opt('shots');
if (shots) mkdirSync(shots, { recursive: true });
const webOpt = opt('web');
const own = plain[0] ? null : await startDemoHub({ prefix: 'dither-call-phone-', ...(webOpt ? { web: webOpt } : {}) });
const hub = (plain[0] ?? own!.url).replace(/\/$/, '');

const MAIN = 'acc_demo-discord-main';
const boot = (await fetch(`${hub}/api/bootstrap`).then((r) => r.json())) as any;
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');

// Pick a multi-route person with a Discord DM so ConversationPane renders PersonChat (not PlainPane).
const directsByPerson = new Map<string, any[]>();
for (const c of boot.conversations) {
  if (c.shape === 'direct' && c.peerPersonId) {
    const list = directsByPerson.get(c.peerPersonId) ?? [];
    list.push(c);
    directsByPerson.set(c.peerPersonId, list);
  }
}
let dm: any = null;
let siblingRoute: any = null;
for (const [, list] of directsByPerson) {
  if (list.length < 2) continue;
  const d = list.find((c) => c.network === 'discord' && c.vantages.some((v: any) => v.accountId === MAIN));
  const other = list.find((c) => c.id !== d?.id);
  if (d && other) {
    dm = d;
    siblingRoute = other;
    break;
  }
}
if (!dm || !siblingRoute) throw new Error('no multi-route Discord DM in demo world');

const selfId = boot.accounts.find((a: any) => a.id === MAIN)?.selfIdentityId as string;
const peer = boot.identities.find((i: any) => i.id === dm.participantIds.find((id: string) => id !== selfId));
if (!peer) throw new Error('no peer identity for multi-route Discord DM');

let failures = 0;
const check = (ok: unknown, what: string, detail: unknown = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};
const wait = (p: Page, expr: string, ms = 15_000) => p.until(expr, ms).then(() => true, () => false);
const shoot = async (p: Page, name: string) => {
  if (!shots) return;
  await p.eval(`document.getElementById('no-stats') || document.head.insertAdjacentHTML('beforeend', '<style id="no-stats">.call-stats { display: none !important }</style>')`);
  await p.shot(join(shots, `${name}.png`));
};
const settled = async (p: Page) => {
  const snap = `JSON.stringify([...document.querySelectorAll('.call-videos, .call-video')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; }))`;
  let prev = '';
  for (let i = 0; i < 40; i++) {
    const now = await p.eval<string>(snap);
    const active = await p.eval<number>(`document.getAnimations().filter((x) => x.effect?.target?.closest?.('.call-videos, .call-slot')).length`);
    if (now === prev && active === 0) return;
    prev = now;
    await p.until(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
  }
};

const MEDIA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=2', '--autoplay-policy=no-user-gesture-required'];
const room = await launch({ args: MEDIA });
const ph = await launch({ args: MEDIA });

type R = { x: number; y: number; w: number; h: number };
const rectOf = (p: Page, sel: string) =>
  p.eval<R | null>(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);

async function touchDrag(p: Page, x1: number, y1: number, x2: number, y2: number) {
  await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1, id: 1, radiusX: 6, radiusY: 6, force: 1 }] });
  for (let i = 1; i <= 8; i++) {
    const x = x1 + ((x2 - x1) * i) / 8;
    const y = y1 + ((y2 - y1) * i) / 8;
    await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1, radiusX: 6, radiusY: 6, force: 1 }] });
  }
  await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

try {
  await room.page.goto(`${hub}/demo/callroom.html`);
  check(await wait(room.page, `/Open/.test(document.getElementById('status').textContent)`), 'the demo call room connects to the hub');

  const q = ph.page;
  await q.size(390, 844, true);
  await q.goto(hub);
  await q.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), callMode: 'bridge', sendAs: { ${JSON.stringify(dm.id)}: ${JSON.stringify(MAIN)} } }))`);
  await q.goto(`${hub}/?calls=1#/inbox/c/${dm.id}`);
  check(await wait(q, `!!document.querySelector('.pane .conv-head') && !!document.querySelector('.pair-lead-line')`, 30_000), 'multi-route DM opens on phone as PersonChat');

  // Hold the microphone prompt open until the phone receives the call's audio.
  await q.eval(`(() => {
    const devices = navigator.mediaDevices;
    const permission = new Promise((resolve) => { window.allowMic = resolve; });
    const capture = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints) => {
      if (constraints.audio) await permission;
      return capture(constraints);
    };
  })()`);
  await fetch(`${hub}/api/accounts/${MAIN}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ring', args: { conversation: dm.nativeId, caller: peer.nativeId } }) });
  check(await wait(q, `!!document.querySelector('[data-track="answer call"]')`, 10_000), 'incoming ring card shows with Answer');
  await q.eval(`document.querySelector('[data-track="answer call"]').click()`);
  check(
    await wait(q, `window.__activeCall.value?.timing.firstAudio !== undefined && window.__activeCall.value.phase === 'connecting' && !!document.querySelector('[data-call-connected]')`, 20_000),
    'incoming audio starts while microphone permission is pending',
  );
  const end = '.call-bar .call-btn.leave';
  const startRect = await rectOf(q, end);
  check(!!startRect && startRect.w >= 44 && startRect.h >= 44, 'one-tap End has a full touch target while connecting');
  await q.eval('window.allowMic()');
  check(
    await wait(q, `window.__activeCall.value?.timing.mic !== undefined && window.__activeCall.value.phase === 'live'`, 20_000),
    'phone joins the multi-route DM call with its microphone',
  );
  check(JSON.stringify(await rectOf(q, end)) === JSON.stringify(startRect), 'End stays in place when the call connects');
  await q.eval(`document.querySelector('.call-bar .camera').click()`);
  check(
    await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-video.self video')?.videoWidth`, 20_000),
    'PersonChat mounts CallSlot and shows self-view video on phone',
    await q.eval(`({ slot: !!document.querySelector('.call-slot'), win: !!document.querySelector('.call-videos'), selfW: document.querySelector('.call-video.self video')?.videoWidth ?? 0, bar: !!document.querySelector('.call-bar') })`),
  );
  await settled(q);
  const head = (await rectOf(q, '.conv-head'))!;
  const win = (await rectOf(q, '.call-videos'))!;
  const selfRect = (await rectOf(q, '.call-video.self'))!;
  check(win.y >= head.y + head.h - 1 && win.w >= 380 && selfRect.w > 0 && selfRect.h > 0, 'docked video sits under the header with visible self-view inset', { head, win, selfRect });
  check(await q.eval(`!document.querySelector('.call-dock,.call-win-controls') && !!document.querySelector('.call-bar .call-btn.leave')`), 'video keeps the same call bar on phone');
  check(await q.eval(`document.querySelector('.call-video.self').classList.contains('mirror')`), 'front/default camera self-view is mirrored');
  check(await wait(room.page, `window.__room.summary().some((x) => x.camera && x.camera.n > 5)`, 15_000), 'far end receives video frames from phone');
  await shoot(q, 'phone-personchat-docked');

  // Reconfigure views via layout menu: Grid + Tile, Fill, then back to Dock + Corner.
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  check(await wait(q, `!!document.querySelector('.call-win-menu')`, 3000), 'layout menu opens on phone');
  const menuR = await rectOf(q, '.call-win-menu');
  check(!!menuR && menuR.w > 150 && menuR.y >= 0 && menuR.y + menuR.h <= 844, 'layout menu fits on screen', menuR);
  await shoot(q, 'phone-personchat-menu');

  await q.eval(`document.querySelector('.call-win-menu [data-choice="grid"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="tile"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="fill"]').click()`);
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await settled(q);
  const fillR = (await rectOf(q, '.call-videos'))!;
  check(
    (await q.eval(`document.querySelector('.call-videos').dataset.place === 'fill' && document.querySelector('.call-videos').dataset.arrange === 'grid' && !document.querySelector('.call-video.self').classList.contains('inset') && !document.querySelector('.pane textarea')`)) && fillR.h > 600,
    'layout choices reconfigure PersonChat to Fill + Grid + Tile',
    fillR,
  );
  await shoot(q, 'phone-personchat-fill-grid');

  // Back to Dock + Corner.
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="dock"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="corner"]').click()`);
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await settled(q);
  check(await wait(q, `document.querySelector('.call-videos')?.dataset.place === 'dock' && document.querySelector('.call-video.self')?.classList.contains('inset')`, 5000), 'reconfigures back to Dock + Corner');

  // Flip camera direction without unmounting CallWindow.
  check(await wait(q, `!!document.querySelector('[data-track="call camera flip"]')`, 5000), 'Switch camera button shows with two cameras');
  const cam1 = await q.eval<string>(`(window.__winEl = document.querySelector('.call-videos'), document.querySelector('.call-video.self video').srcObject.getVideoTracks()[0].getSettings().deviceId)`);
  await q.eval(`document.querySelector('[data-track="call camera flip"]').click()`);
  check(
    await wait(q, `(() => { const v = document.querySelector('.call-video.self video'); const id = v?.srcObject?.getVideoTracks?.()[0]?.getSettings?.().deviceId; return !!id && id !== ${JSON.stringify(cam1)} && v.videoWidth > 0; })()`, 10_000),
    'Switch camera swaps to the second camera with live frames',
    await q.eval(`({ before: ${JSON.stringify(cam1)}, after: document.querySelector('.call-video.self video')?.srcObject?.getVideoTracks?.()[0]?.getSettings?.().deviceId ?? null })`),
  );
  check(await q.eval(`window.__winEl === document.querySelector('.call-videos')`), 'switching camera keeps the video window mounted');

  // Page full-screen fallback (simulating Android WebView where native requestFullscreen is unavailable).
  await q.eval(`document.querySelector('.call-videos').requestFullscreen = undefined`);
  await q.eval(`document.querySelector('[data-track="call video full screen"]').click()`);
  check(await wait(q, `document.querySelector('.call-videos')?.classList.contains('page-full')`, 3000), 'full screen falls back to page full screen when native fullscreen is unavailable');
  await settled(q);
  const fullR = (await rectOf(q, '.call-videos'))!;
  check(fullR.w >= 388 && fullR.h >= 840, 'page full screen covers the viewport', fullR);
  await shoot(q, 'phone-page-fullscreen');
  await q.eval(`history.back()`);
  check(await wait(q, `!document.querySelector('.call-videos')?.classList.contains('page-full') && location.hash.includes(${JSON.stringify(dm.id)})`, 3000), 'back leaves page full screen without leaving the chat');
  await settled(q);

  // Dragging the corner inset horizontally moves it to the left corner without Pager swiping back.
  await wait(q, `(() => { const w = document.querySelector('.call-videos')?.getBoundingClientRect(); const i = document.querySelector('.call-video.self.inset')?.getBoundingClientRect(); return !!w && !!i && i.bottom <= w.bottom + 2; })()`, 5000);
  await settled(q);
  const inset0 = (await rectOf(q, '.call-video.self.inset'))!;
  const winBox = (await rectOf(q, '.call-videos'))!;
  await touchDrag(q, inset0.x + inset0.w / 2, inset0.y + inset0.h / 2, winBox.x + 40, inset0.y + inset0.h / 2);
  await settled(q);
  const inset1 = (await rectOf(q, '.call-video.self.inset'))!;
  const afterDragHash = await q.eval<string>(`location.hash`);
  check(afterDragHash.includes(dm.id) && inset1.x >= winBox.x && inset1.x < winBox.x + 40, 'dragging the self-view inset snaps left without triggering swipe-back', { inset0, inset1, afterDragHash });

  // Navigating to #/people/<personId> keeps the video window and call bar.
  await q.eval(`location.hash = ${JSON.stringify(`#/people/${dm.peerPersonId}`)}`);
  check(
    await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-bar') && !!document.querySelector('.call-video.self video')?.videoWidth`, 5000),
    '#/people/<id> keeps the docked video and call bar',
    await q.eval(`({ hash: location.hash, slot: !!document.querySelector('.call-slot'), win: !!document.querySelector('.call-videos'), bar: !!document.querySelector('.call-bar') })`),
  );

  // Navigating to another route of the same person keeps the video window too.
  await q.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${siblingRoute.id}`)}`);
  check(
    await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-bar')`, 5000),
    'another route of the same person keeps the video window',
  );

  // The bar stays up on the inbox.
  await q.eval(`location.hash = '#/inbox'`);
  check(await wait(q, `!document.querySelector('.call-videos') && !!document.querySelector('.call-bar')`, 5000), 'on the inbox list, the call bar takes over');

  check(JSON.stringify(await rectOf(q, end)) === JSON.stringify(startRect), 'End stays in place on the inbox');
  await q.eval(`document.querySelector('.call-bar-open').click()`);
  check(await wait(q, `document.querySelector('.call-sheet .deafen') && document.querySelector('.call-sheet-go')`), 'sheet shows extra controls and a way back');
  await q.eval(`history.back()`);
  check(await wait(q, `!document.querySelector('.call-sheet') && location.hash === '#/inbox' && window.__activeCall.value.phase === 'live'`), 'back folds the sheet without leaving');

  // Return and hang up cleanly.
  await q.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${dm.id}`)}`);
  check(await wait(q, `!!document.querySelector('.call-slot .call-videos')`, 5000), 'returning to the chat restores the video window');
  check(JSON.stringify(await rectOf(q, end)) === JSON.stringify(startRect), 'End stays in place with video');
  await q.eval(`document.querySelector('.call-bar-open').click()`);
  check(await wait(q, `document.querySelector('.call-sheet') && !document.querySelector('.call-sheet-go')`), 'sheet omits Go to chat while here');
  await q.eval(`document.querySelector('${end}').click()`);
  check(await wait(q, `window.__activeCall.value?.phase === 'ended' && !document.querySelector('.call-videos,.call-bar,.call-sheet,.call-dock')`), 'End removes the UI while the ended state is still present');
  check(q.errors.length === 0, 'no page errors on phone', q.errors.slice(0, 3));
} finally {
  await ph.close().catch(() => {});
  await room.close().catch(() => {});
  await own?.stop().catch(() => {});
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
