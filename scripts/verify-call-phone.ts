/**
 * Calling interface on a phone (docs/calls.md "The main call page", "The video window", "Voice channels"), end to end
 * in headless Chromium with two fake cameras and the demo call room as the far end:
 *
 * - Incoming ring on a phone shows full screen (pulsing caller + big bottom Decline/Answer);
 * - Answering opens the Main Call Page immediately while mic permission is pending, with audio starting early,
 *   large circular bottom controls and a big bottom End call button that stays put when connecting finishes;
 * - Deafen stays at the top of one-on-one calls, including expanded video, and in the bottom row for groups and voice;
 * - Turning the camera on fills the Main Call Page's stage with live mirrored self-view, supports camera flip without
 *   unmounting, and falls back to page full screen (Android WebView) where back returns to the Main Call Page;
 * - Pressing Back (or history.back()) minimizes the Main Call Page into the background slim top Call Bar (with no Leave
 *   button on the slim bar) without hanging up;
 * - Opening the caller's DM while in the call opens their text chat (not the call page) with the slim Call Bar at top
 *   and docked video under the header (including multi-route PersonChat, layout menu, inset drag, #/people/<id> and
 *   sibling routes);
 * - Tapping the Call Bar returns to the Main Call Page; opening the in-page People drawer closes on Back before
 *   minimizing the call page; the Chat button minimizes onto the call's chat; End call ends cleanly;
 * - Opening a Discord voice channel shows the lobby preview (members + Join voice) above its text chat, and joining
 *   opens the voice channel's Main Call Page with zero page errors.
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

const group = boot.conversations.find((c: any) => c.shape === 'group' && c.network === 'discord' && c.vantages.some((v: any) => v.accountId === MAIN));
if (!group) throw new Error('no Discord group in demo world');
const voice = boot.conversations.find((c: any) => c.variant === 'voice' && c.vantages.some((v: any) => v.accountId === MAIN));
if (!voice) throw new Error('no Discord voice channel in demo world');

const selfId = boot.accounts.find((a: any) => a.id === MAIN)?.selfIdentityId as string;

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
type DemoChat = { nativeId: string; participantIds: string[] };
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
  await q.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), callMode: 'bridge', sendAs: { ${JSON.stringify(dm.id)}: ${JSON.stringify(MAIN)}, ${JSON.stringify(voice.id)}: ${JSON.stringify(MAIN)} } }))`);
  await q.goto(`${hub}/?calls=1#/inbox`);
  check(await wait(q, `!!document.querySelector('.sidebar .row')`, 30_000), 'phone boots on inbox');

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

  // 1. Full-screen incoming ring on phone.
  const ring = (chat: DemoChat) => {
    const peerId = chat.participantIds.find((id) => id !== selfId);
    const peer = boot.identities.find((i: any) => i.id === peerId);
    if (!peer) throw new Error('no caller in demo chat');
    return fetch(`${hub}/api/accounts/${MAIN}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ring', args: { conversation: chat.nativeId, caller: peer.nativeId } }) });
  };
  await ring(dm);
  check(await wait(q, `!!document.querySelector('.ring-card.ring-full [data-track="answer call"]')`, 10_000), 'incoming ring opens full screen on phone with Answer');
  const ringRect = await rectOf(q, '.ring-card.ring-full');
  const ansRect = await rectOf(q, '.ring-card.ring-full [data-track="answer call"]');
  check(!!ringRect && ringRect.w >= 388 && ringRect.h >= 840 && !!ansRect && ansRect.w >= 68 && ansRect.y > 600, 'full-screen ring covers viewport with big bottom Answer button', { ringRect, ansRect });
  await shoot(q, '01-phone-ring-full');

  // Keep the hub from seeing Answer until we have checked what the phone shows in the meantime.
  await q.eval(`(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      if (new URL(this.url).pathname === '/api/call' && typeof data === 'string' && JSON.parse(data).op === 'join') {
        WebSocket.prototype.send = send;
        window.sendAnswer = () => send.call(this, data);
      } else send.call(this, data);
    };
  })()`);
  await q.eval(`document.querySelector('[data-track="answer call"]').click()`);
  await q.until(`!!window.sendAnswer && !!document.querySelector('.call-page-hero-state')`);
  check(await wait(q, `!document.querySelector('.ring-card') && document.querySelector('.call-page-hero-state')?.textContent.startsWith('Waiting for Dither')`), 'the answer replaces the ring card before the hub responds');
  await q.eval('window.sendAnswer()');
  check(
    await wait(q, `!!document.querySelector('.call-page[data-call-kind="dm"]') && window.__activeCall.value?.timing.firstAudio !== undefined && window.__activeCall.value.phase === 'connecting' && !!document.querySelector('[data-call-connected]')`, 20_000),
    'answering opens Main Call Page immediately while audio starts ahead of mic permission',
  );
  check(await wait(q, `(() => {
    const label = document.querySelector('.call-page-hero-state') ?? document.querySelector('.call-page-sub-text');
    return label?.textContent.startsWith('Waiting for the microphone') && label.scrollWidth <= label.clientWidth;
  })()`), 'the call says which permission is pending even when incoming audio is playing');
  await shoot(q, '01-phone-mic-pending');
  const endSel = '.call-page .call-page-end';
  const startEnd = await rectOf(q, endSel);
  const micRect = await rectOf(q, '.call-page .call-page-controls .call-btn.mic');
  check(
    !!startEnd && startEnd.h >= 56 && startEnd.w >= 170 && startEnd.y > 700 && !!micRect && micRect.w >= 56 && micRect.h >= 56 && micRect.y < startEnd.y,
    'Main Call Page has big circular controls above a big bottom End call button',
    { micRect, startEnd },
  );
  check(await q.eval(`!document.querySelector('.call-bar')`), 'slim call bar stays hidden while Main Call Page is full screen');
  await q.eval('window.allowMic()');
  check(
    await wait(q, `window.__activeCall.value?.timing.mic !== undefined && window.__activeCall.value.phase === 'live'`, 20_000),
    'phone joins the multi-route DM call with its microphone',
  );
  check(JSON.stringify(await rectOf(q, endSel)) === JSON.stringify(startEnd), 'End call stays in place when the call connects');
  check(await wait(q, `window.__activeCall.value?.timing.audio !== undefined && !window.__activeCall.value.progress && !!document.querySelector('.call-page-sub.live')`), 'the call clock appears after the device and the account have connected');
  await shoot(q, '02-phone-dm-callpage-audio');
  const headerDeafen = '.call-page-head .call-btn.deafen';
  const tapDeafen = async (selector: string, off: boolean) => {
    const button = (await rectOf(q, selector))!;
    // The press animation scales the painted button, so measure its layout size.
    const large = await q.eval(`(() => { const el = document.querySelector('${selector}'); return el.offsetWidth >= 44 && el.offsetHeight >= 44; })()`);
    check(large && button.y < 64, 'Deafen has a full touch target at the top of the call', button);
    await q.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: button.x + button.w / 2, y: button.y + button.h / 2 }] });
    await q.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    check(
      await wait(q, `window.__activeCall.value?.self?.deafened === ${off} && window.__activeCall.value.self.muted === ${off} && document.querySelector('${selector}').getAttribute('aria-pressed') === '${off}'`),
      off ? 'Deafen turns off the microphone and sound' : 'Listen restores sound and the previously open microphone',
    );
  };
  check(await q.eval(`!document.querySelector('.call-page-controls .deafen')`), 'one-on-one call has no duplicate Deafen in the bottom row');
  await tapDeafen(headerDeafen, true);
  await tapDeafen(headerDeafen, false);

  // 3. Camera turns on inside Main Call Page's full-stage slot, with camera flip & page full-screen fallback.
  await q.eval(`document.querySelector('.call-page [data-track="call page: camera"]').click()`);
  check(
    await wait(q, `!!document.querySelector('.call-page-slot .call-videos') && !!document.querySelector('.call-video.self video')?.videoWidth`, 20_000),
    'camera video fills Main Call Page stage with live mirrored self-view',
  );
  await settled(q);
  check(await q.eval(`document.querySelector('.call-video.self').classList.contains('mirror')`), 'front/default camera self-view is mirrored');
  check(await wait(room.page, `window.__room.summary().some((x) => x.camera && x.camera.n > 5)`, 15_000), 'far end receives video frames from phone');
  await shoot(q, '03-phone-dm-callpage-video');

  // Flip camera direction without unmounting CallWindow.
  check(await wait(q, `!!document.querySelector('[data-track="call camera flip"]')`, 5000), 'Switch camera button shows with two cameras');
  const cam1 = await q.eval<string>(`(window.__winEl = document.querySelector('.call-videos'), document.querySelector('.call-video.self video').srcObject.getVideoTracks()[0].getSettings().deviceId)`);
  await q.eval(`document.querySelector('[data-track="call camera flip"]').click()`);
  check(
    await wait(q, `(() => { const v = document.querySelector('.call-video.self video'); const id = v?.srcObject?.getVideoTracks?.()[0]?.getSettings?.().deviceId; return !!id && id !== ${JSON.stringify(cam1)} && v.videoWidth > 0; })()`, 10_000),
    'Switch camera swaps to the second camera with live frames',
  );
  check(await q.eval(`window.__winEl === document.querySelector('.call-videos')`), 'switching camera keeps the video window mounted');

  // Page full-screen fallback (simulating Android WebView where native requestFullscreen is unavailable).
  await q.eval(`document.querySelector('.call-videos').requestFullscreen = undefined`);
  await q.eval(`document.querySelector('[data-track="call video full screen"]').click()`);
  check(await wait(q, `document.querySelector('.call-videos')?.classList.contains('page-full')`, 3000), 'full screen falls back to page full screen');
  await settled(q);
  const fullR = (await rectOf(q, '.call-videos'))!;
  check(fullR.w >= 388 && fullR.h >= 840, 'page full screen covers the viewport', fullR);
  await shoot(q, '04-phone-page-fullscreen');
  check(await q.eval(`!document.querySelector('.call-win-controls .deafen')`), 'expanded one-on-one video keeps Deafen out of the bottom row');
  await tapDeafen('.call-videos.full > .call-btn.deafen', true);
  await q.eval(`history.back()`);
  check(await wait(q, `!document.querySelector('.call-videos')?.classList.contains('page-full') && !!document.querySelector('.call-page')`, 3000), 'back leaves page full screen back to Main Call Page');
  await settled(q);
  await tapDeafen(headerDeafen, false);

  // In-page People drawer closes on Back before minimizing Main Call Page.
  await q.eval(`document.querySelector('[data-track="call page: people"]').click()`);
  check(await wait(q, `!!document.querySelector('.call-page-drawer .call-people')`, 5000), 'People drawer opens inside Main Call Page');
  await q.eval(`history.back()`);
  check(await wait(q, `!document.querySelector('.call-page-drawer') && !!document.querySelector('.call-page')`, 3000), 'first Back closes drawer without leaving Main Call Page');

  // 4. Pressing Back minimizes Main Call Page to background (slim Call Bar, no Leave on bar) without hanging up.
  await q.eval(`history.back()`);
  check(
    await wait(q, `!document.querySelector('.call-page') && !!document.querySelector('.call-bar') && window.__activeCall.value?.phase === 'live'`, 5000),
    'Back minimizes Main Call Page to background with slim Call Bar',
  );
  check(await q.eval(`!document.querySelector('.call-bar .call-btn.leave') && !!document.querySelector('.call-bar .call-btn.mic')`), 'slim Call Bar has Mute and omits Leave');
  check(await q.eval(`!document.querySelector('.call-videos')`), 'video hides on inbox list when minimized');
  await shoot(q, '05-phone-inbox-bg-bar');

  // 5. Opening the caller's DM while in the call opens their text chat (with slim Call Bar + docked video).
  await q.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${dm.id}`)}`);
  check(
    await wait(q, `!!document.querySelector('.pane .conv-head') && !!document.querySelector('.pair-lead-line') && !document.querySelector('.call-page') && !!document.querySelector('.call-bar')`, 10_000),
    'opening DM during call shows text chat (PersonChat) with slim Call Bar, not Main Call Page',
  );
  check(
    await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-video.self video')?.videoWidth`, 10_000),
    'PersonChat mounts CallSlot with live docked video while call is minimized',
  );
  await settled(q);
  const head = (await rectOf(q, '.conv-head'))!;
  const win = (await rectOf(q, '.call-videos'))!;
  const selfRect = (await rectOf(q, '.call-video.self'))!;
  check(win.y >= head.y + head.h - 1 && win.w >= 380 && selfRect.w > 0 && selfRect.h > 0, 'docked video sits under the header with visible self-view inset', { head, win, selfRect });
  await shoot(q, '06-phone-dm-textchat-docked');

  // Reconfigure chat video via layout menu: Grid + Tile + Fill, then back to Dock + Corner.
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  check(await wait(q, `!!document.querySelector('.call-win-menu')`, 3000), 'layout menu opens on phone');
  await q.eval(`document.querySelector('.call-win-menu [data-choice="grid"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="tile"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="fill"]').click()`);
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await settled(q);
  const fillR = (await rectOf(q, '.call-videos'))!;
  check(
    (await q.eval(`document.querySelector('.call-videos').dataset.place === 'fill' && document.querySelector('.call-videos').dataset.arrange === 'grid' && !document.querySelector('.pane textarea')`)) && fillR.h > 550,
    'layout choices reconfigure PersonChat to Fill + Grid + Tile',
    fillR,
  );
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="dock"]').click()`);
  await q.eval(`document.querySelector('.call-win-menu [data-choice="corner"]').click()`);
  await q.eval(`document.querySelector('.call-win-layout').click()`);
  await settled(q);
  check(await wait(q, `document.querySelector('.call-videos')?.dataset.place === 'dock' && document.querySelector('.call-video.self')?.classList.contains('inset')`, 5000), 'reconfigures back to Dock + Corner');

  // Dragging the corner inset horizontally moves it left without triggering Pager swipe-back.
  await wait(q, `(() => { const w = document.querySelector('.call-videos')?.getBoundingClientRect(); const i = document.querySelector('.call-video.self.inset')?.getBoundingClientRect(); return !!w && !!i && i.bottom <= w.bottom + 2; })()`, 5000);
  await settled(q);
  const inset0 = (await rectOf(q, '.call-video.self.inset'))!;
  const winBox = (await rectOf(q, '.call-videos'))!;
  await touchDrag(q, inset0.x + inset0.w / 2, inset0.y + inset0.h / 2, winBox.x + 40, inset0.y + inset0.h / 2);
  await settled(q);
  const inset1 = (await rectOf(q, '.call-video.self.inset'))!;
  const afterDragHash = await q.eval<string>(`location.hash`);
  check(afterDragHash.includes(dm.id) && inset1.x >= winBox.x && inset1.x < winBox.x + 40, 'dragging self-view inset snaps left without triggering swipe-back', { inset0, inset1, afterDragHash });

  // Multi-route navigation (#/people/<id> and sibling route) keeps docked video & Call Bar.
  await q.eval(`location.hash = ${JSON.stringify(`#/people/${dm.peerPersonId}`)}`);
  check(await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-bar')`, 5000), '#/people/<id> keeps docked video and Call Bar');
  await q.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${siblingRoute.id}`)}`);
  check(await wait(q, `!!document.querySelector('.call-slot .call-videos') && !!document.querySelector('.call-bar')`, 5000), 'sibling route keeps docked video and Call Bar');

  // 6. Tapping the Call Bar reopens Main Call Page; Chat button minimizes to chat; bottom End call hangs up.
  await q.eval(`location.hash = '#/inbox'`);
  await wait(q, `!document.querySelector('.call-videos') && !!document.querySelector('.call-bar')`, 5000);
  await q.eval(`document.querySelector('.call-bar-open').click()`);
  check(await wait(q, `!!document.querySelector('.call-page') && !!document.querySelector('.call-page-slot .call-videos')`, 5000), 'tapping slim Call Bar reopens Main Call Page with video');
  await q.eval(`document.querySelector('[data-track="call page: chat"]').click()`);
  check(await wait(q, `!document.querySelector('.call-page') && !!document.querySelector('.call-bar') && !!document.querySelector('.pane .conv-head')`, 5000), 'Chat button minimizes Main Call Page onto the call chat');
  await q.eval(`document.querySelector('.call-bar-open').click()`);
  check(await wait(q, `!!document.querySelector('${endSel}')`, 5000), 'tapping bar from chat returns to Main Call Page');
  await q.eval(`document.querySelector('${endSel}').click()`);
  check(await wait(q, `window.__activeCall.value?.phase === 'ended' && !document.querySelector('.call-page,.call-videos,.call-bar,.call-dock')`, 5000), 'bottom End call ends the call and clears all call surfaces');

  const answerAgain = async (chat: DemoChat) => {
    await room.page.until('window.__room.calls.size === 0');
    await ring(chat);
    await q.until(`!!document.querySelector('.ring-card [data-track="answer call"]')`);
    await q.eval(`document.querySelector('[data-track="answer call"]').click()`);
    await q.until(`window.__activeCall.value?.phase === 'live' && window.__activeCall.value.participants.length === 2`);
  };

  // This time the caller leaves. Keep the demo voice connection up until the hub tells it to leave.
  await answerAgain(dm);
  await room.page.eval(`(() => {
    const [c] = window.__room.calls.values();
    const state = stateOf(c);
    state.participants = state.participants.filter(p => p.id === c.self);
    sendEvent(c.id, { state });
  })()`);
  await q.until(`window.__activeCall.value?.phase === 'ended' && !document.querySelector('.call-page,.call-bar')`);
  await room.page.until('window.__room.calls.size === 0');
  check(await q.eval(`![...document.querySelectorAll('.toast-text b')].some(b => b.textContent === 'Call ended')`), 'the last peer leaving a Discord DM ends both sides without a hang-up toast');

  // 7. Discord server voice channel lobby preview -> Join voice -> Voice Main Call Page.
  await q.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${voice.id}`)}`);
  check(await wait(q, `!!document.querySelector('.voice-lobby [data-track="voice lobby join"]')`, 10_000), 'voice channel opens with lobby preview and Join voice button');
  await shoot(q, '07-phone-voice-lobby');
  await q.eval(`document.querySelector('[data-track="voice lobby join"]').click()`);
  check(
    await wait(q, `!!document.querySelector('.call-page[data-call-kind="voice"]') && !!document.querySelector('[data-call-connected]')`, 20_000),
    'joining from lobby opens voice channel Main Call Page',
  );
  const inBottomRow = `!!document.querySelector('.call-page-controls .deafen') && !document.querySelector('.call-page-head .deafen')`;
  check(await q.eval(inBottomRow), 'voice channels keep Deafen in the bottom row');
  await shoot(q, '08-phone-voice-callpage');
  await q.eval(`document.querySelector('[data-track="call page: back"]').click()`);
  check(await wait(q, `!document.querySelector('.call-page') && !!document.querySelector('.call-bar') && !!document.querySelector('.voice-lobby-live')`, 5000), 'Back from voice Main Call Page returns to voice channel chat with Call Bar');
  await q.eval(`document.querySelector('.call-bar-open').click()`);
  await wait(q, `!!document.querySelector('${endSel}')`, 5000);
  await q.eval(`document.querySelector('${endSel}').click()`);
  check(await wait(q, `window.__activeCall.value?.phase === 'ended' && !document.querySelector('.call-page,.call-bar')`, 5000), 'leaving voice call cleans up');

  // 8. The group has only two people on the call, just like the one-on-one call above.
  await answerAgain(group);
  check(await q.eval(`!!document.querySelector('.call-page[data-call-kind="group"]') && ${inBottomRow}`), 'a group with two callers keeps Deafen in the bottom row');
  await q.eval(`document.querySelector('${endSel}').click()`);
  await q.until(`window.__activeCall.value?.phase === 'ended'`);

  check(q.errors.length === 0, 'no page errors on phone', q.errors.slice(0, 3));
} finally {
  await ph.close().catch(() => {});
  await room.close().catch(() => {});
  await own?.stop().catch(() => {});
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
