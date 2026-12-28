/**
 * The phone layout, exercised with real touch input in a 390x844 mobile emulation: the panel pager, swipe to
 * reply, long-press and its sheet, dragging sheets away, the back button and where back goes from each kind of
 * page (its own list, as in Discord), the keyboard, the image viewer, pull to refresh, and no sideways overflow on
 * any main screen. Run it against a demo hub, never a real one:
 *
 *   bun scripts/manual/verify-phone.ts http://127.0.0.1:8470 [docs/screenshots]
 *
 * With a directory, it also saves the phone screenshots numbered from 36.
 * Headless Chromium is not a phone: no real keyboard, no iOS Safari, and frame timing means little here.
 */
import { launch } from '../browser.ts';

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error('usage: bun scripts/manual/verify-phone.ts <hub url> [screenshot dir]');

const { page, close } = await launch();
let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const shot = async (name: string) => {
  if (shots) await page.shot(`${shots}/${name}.png`);
};

// ------------------------------------------------------------------ touch

type Pt = [number, number];
/** `at` is when the finger did it, in seconds since the epoch; now when left out. */
const touch = (type: string, pts: Pt[], at?: number) =>
  page.send('Input.dispatchTouchEvent', { type, timestamp: at, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 6, radiusY: 6, force: 1 })) });
async function tap([x, y]: Pt) {
  await touch('touchStart', [[x, y]]);
  await Bun.sleep(40);
  await touch('touchEnd', []);
  await Bun.sleep(350);
}
async function press([x, y]: Pt, ms = 650) {
  await touch('touchStart', [[x, y]]);
  await Bun.sleep(ms);
  await touch('touchEnd', []);
  await Bun.sleep(300);
}
/** A finger from a to b in `steps` moves `ms` apart, with `mid` run halfway while it is still down. */
async function swipe(a: Pt, b: Pt, opts: { steps?: number; ms?: number; mid?: () => Promise<void>; hold?: boolean } = {}) {
  const steps = opts.steps ?? 14;
  await touch('touchStart', [a]);
  for (let i = 1; i <= steps; i++) {
    await touch('touchMove', [[a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps]]);
    await Bun.sleep(opts.ms ?? 16);
    if (i === Math.ceil(steps / 2) && opts.mid) await opts.mid();
  }
  if (!opts.hold) await touch('touchEnd', []);
  await Bun.sleep(450);
}
/**
 * A finger from a to b in `steps` moves `ms` apart by its own clock, handled late and in a burst, as on a busy page:
 * the times are in the past and nothing waits between the moves. Returns once the card has settled and `then` holds.
 */
async function lateSwipe(a: Pt, b: Pt, steps: number, ms: number, then = 'true') {
  await page.eval(`(() => { window.__lifted = false; addEventListener('touchend', () => (window.__lifted = true), { once: true }); })()`);
  const start = Date.now() / 1000 - (steps * ms) / 1000 - 1;
  const when = (i: number) => start + (i * ms) / 1000;
  await touch('touchStart', [a], when(0));
  for (let i = 1; i <= steps; i++) await touch('touchMove', [[a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps]], when(i));
  await touch('touchEnd', [], when(steps));
  // The pager removes the transition once the card is at rest.
  await page.until(`window.__lifted && document.querySelector('.center').style.transition === 'none' && (${then})`);
}
/** The middle of the first element matching, once there is one, scrolled into view. */
async function at(sel: string, pick = 'el => true'): Promise<Pt> {
  await page.until(`[...document.querySelectorAll(${JSON.stringify(sel)})].some(${pick})`, 5000);
  const r = await page.eval(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(${pick});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)];
  })()`);
  if (!r) throw new Error(`nothing matches ${sel}`);
  await Bun.sleep(150);
  return r;
}
/** Scroll the conversation up from its newest end, a screen at a time, until the message with this text is drawn. */
async function drawn(text: string) {
  await page.until(`!!document.querySelector('.timeline-scroll .msg')`);
  await page.until(`(() => {
    if ([...document.querySelectorAll('.msg')].some((m) => m.textContent.includes(${JSON.stringify(text)}))) return true;
    const s = document.querySelector('.timeline-scroll');
    const end = s.scrollTop - s.clientHeight * 0.7;
    s.scrollTop = -end > s.scrollHeight - s.clientHeight ? 0 : end;
    return false;
  })()`);
}
const state = () => page.eval<{ hash: string; cls: string; transform: string; layer: unknown; under?: string }>(
  `({ hash: location.hash, cls: document.querySelector('.app').className.replace(/\\s+/g, ' ').trim(), transform: document.querySelector('.center').style.transform, layer: history.state?.layer, under: document.querySelector('.app').dataset.under })`,
);
const has = (sel: string) => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`);
/**
 * After a page load, wait until touches reach the page: headless Chromium can drop the first ones while the new
 * page has no frame yet. A touch at the top edge, cancelled, does nothing in the app.
 */
async function touchReady(): Promise<number> {
  await page.eval(`(() => { window.__touched = false; addEventListener('touchstart', () => (window.__touched = true), { capture: true, once: true }); })()`);
  let tries = 0;
  while (tries < 30 && !(await page.eval<boolean>('window.__touched'))) {
    tries++;
    await touch('touchStart', [[195, 4]]);
    await touch('touchCancel', []);
    await Bun.sleep(150);
  }
  return tries;
}
const back = async () => {
  await page.eval('history.back()');
  await Bun.sleep(500);
};

// ------------------------------------------------------------------ layout checks

/** What scrolls sideways on purpose: rows of chips, code, logs. Anything else that does is a bug. */
const SIDEWAYS = '.level-picker, .ident-chips, .composer-files, .sheet-quick, pre, code, .log-view, .detail-dump, .lv-screen';
/**
 * Anything in view that scrolls sideways when it should not, or runs past the right edge of the screen and
 * so is cut off. Fine inside something meant to scroll sideways, inside the card while it is moved aside, and
 * in text that ends in an ellipsis or fades out on purpose.
 */
async function overflow(): Promise<string[]> {
  return page.eval(`(() => {
    const W = innerWidth, out = [], sideways = ${JSON.stringify(SIDEWAYS)};
    if (document.scrollingElement.scrollWidth > W + 1) out.push('document ' + document.scrollingElement.scrollWidth);
    const moved = (el) => { for (let p = el; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).transform !== 'none') return true; return false; };
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || r.left >= W || r.right <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const name = (el.className && typeof el.className === 'string' ? el.className : el.tagName).trim();
      if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1 && !el.matches(sideways) && !moved(el)) out.push(name + ' scrolls sideways by ' + (el.scrollWidth - el.clientWidth));
      if (r.right <= W + 1 || cs.position === 'fixed') continue;
      let fine = false;
      for (let p = el; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (ps.transform !== 'none' || (p !== el && p.matches(sideways))) { fine = true; break; }
        if (ps.textOverflow === 'ellipsis' || ps.maskImage !== 'none' || ps.webkitMaskImage !== 'none') { fine = true; break; }
      }
      if (!fine) out.push(name + ' right=' + Math.round(r.right));
    }
    return [...new Set(out)].slice(0, 8);
  })()`);
}
/** overflow() at every screenful of a scrolling pane, top to bottom; the pane's scroll is put back after. */
async function overflowThrough(scroller: string): Promise<string[]> {
  const n = await page.eval<number>(`(() => { const el = document.querySelector(${JSON.stringify(scroller)}); return el ? Math.ceil((el.scrollHeight - el.clientHeight) / (el.clientHeight * 0.8)) : -1; })()`);
  if (n < 0) return [`no ${scroller}`];
  const found = new Set<string>();
  const reverse = await page.eval<boolean>(`getComputedStyle(document.querySelector(${JSON.stringify(scroller)})).flexDirection === 'column-reverse'`);
  for (let i = 0; i <= n; i++) {
    await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(scroller)}); el.scrollTop = ${reverse ? -1 : 1} * ${i} * el.clientHeight * 0.8; })()`);
    await Bun.sleep(60);
    for (const o of await overflow()) found.add(o);
  }
  await page.eval(`document.querySelector(${JSON.stringify(scroller)}).scrollTop = 0`);
  return [...found];
}
/** Buttons in view whose touch area is under `min` px either way, counting a ::after that widens it. */
async function smallTargets(scope: string, min = 40): Promise<string[]> {
  return page.eval(`(() => {
    const out = [];
    for (const el of document.querySelectorAll(${JSON.stringify(scope)} + ' :is(button, a, input, select, [role=link], .row, .chan)')) {
      const r = el.getBoundingClientRect();
      if (!r.width || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      if (el.closest('.msg-body, .crumbs, .reactions')) continue;
      const cs = getComputedStyle(el);
      // Clipped away: there for a screen reader only, not to be tapped (a row's ↩ button, ui/ReplyMark.tsx).
      if (cs.visibility === 'hidden' || el.disabled || cs.clipPath === 'inset(50%)') continue;
      const after = getComputedStyle(el, '::after');
      const grow = after.content !== 'none' && after.position === 'absolute' ? -2 * Math.min(parseFloat(after.top) || 0, 0) : 0;
      if (r.height + grow < ${min} || r.width + grow < Math.min(${min}, 32)) out.push((el.getAttribute('aria-label') || el.textContent.trim().slice(0, 24) || el.className) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    }
    return [...new Set(out)].slice(0, 12);
  })()`);
}

// ------------------------------------------------------------------ the run

try {
  await page.size(390, 844, true);
  // A notch and a home indicator, where this Chromium can pretend to have them.
  const insets = await page.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34, left: 0, right: 0 } }).then(() => true, () => false);
  await page.goto(`${base}/#/inbox`);
  await page.until(`!!document.querySelector('.app.phone') && !!document.querySelector('.sidebar .conv-row')`, 15000);
  await touchReady();
  await Bun.sleep(800);
  check('touch emulation makes a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches`));
  const viewport = await page.eval<string>(`document.querySelector('meta[name=viewport]').content`);
  check('viewport asks for the keyboard to resize the layout', viewport.includes('interactive-widget=resizes-content'), viewport);
  if (insets) check('safe areas: the list starts below the notch', (await page.eval<number>(`document.querySelector('.side-head').getBoundingClientRect().top`)) >= 47);
  else console.log('SKIP  safe-area emulation is not available in this Chromium');

  // Home: rail, list, tab bar.
  let s = await state();
  check('home shows the rail, the list and the tab bar', s.cls.includes('tabs') && (await has('.app > .rail')) && (await page.eval(`getComputedStyle(document.querySelector('.tabbar')).display !== 'none'`)), s.cls);
  check('no sideways overflow: home', !(await overflow()).length, await overflow());
  check('tap targets: tab bar and rail', !(await smallTargets('.tabbar, .rail')).length, await smallTargets('.tabbar, .rail'));
  check('tap targets: list rows', !(await smallTargets('.sidebar')).length, await smallTargets('.sidebar'));
  // A dot, or its number where Settings has unread counts on (App.tsx TabBar).
  check('the Home tab says there is something unread, For you never', await page.until(`[...document.querySelectorAll('.tab')].some((t) => t.textContent.includes('Home') && t.querySelector('.tab-dot, .tab-badge'))`, 4000).then(() => true, () => false) && !(await page.eval<boolean>(`[...document.querySelectorAll('.tab')].some((t) => t.textContent.includes('For you') && t.querySelector('.tab-dot, .tab-badge'))`)));
  await shot('36-phone-home');

  // Open a conversation with a tap.
  await tap(await at('.sidebar .conv-row', `el => el.querySelector('.row-title')?.textContent.trim() === 'dev'`));
  await page.until(`location.hash.includes('/c/')`);
  await Bun.sleep(700);
  s = await state();
  const conv = s.hash;
  check('a tap opens the conversation as a card over the list', s.cls.includes('rest-open') && s.transform === 'none' && !s.cls.includes('tabs'), s);
  check('no sideways overflow: conversation, all the way up', !(await overflowThrough('.timeline-scroll')).length, await overflowThrough('.timeline-scroll'));
  check('tap targets: conversation header and composer', !(await smallTargets('.conv-head, .composer')).length, await smallTargets('.conv-head, .composer'));
  await shot('37-phone-conversation');

  // Swipe right: the card follows the finger, then settles beside the list.
  let mid = '';
  await swipe([30, 420], [300, 430], {
    mid: async () => {
      mid = (await state()).transform;
      await shot('38-phone-swipe-back');
    },
  });
  const px = Number(mid.match(/translateX\(([\d.]+)px\)/)?.[1] ?? 0);
  check('swipe right: the card tracks the finger', px > 100 && px < 200, mid);
  s = await state();
  check('swipe right: back to the list, with the conversation peeking at the edge', !s.hash.includes('/c/') && s.cls.includes('rest-peek') && s.cls.includes('tabs'), s);
  check('no sideways overflow: list beside the peeking card', !(await overflow()).length, await overflow());
  await shot('39-phone-peek');

  // Swipe left from the peeking card: the page comes back. (On the inbox's rows a left swipe is the row's: ReplyMark.tsx.)
  await swipe([370, 500], [60, 500]);
  s = await state();
  check('swipe left from the peeking card brings the conversation back', s.hash === conv && s.cls.includes('rest-open'), s);

  // A short, slow swipe goes back to where it was.
  await lateSwipe([30, 420], [110, 420], 10, 40);
  s = await state();
  check('a short slow swipe settles back', s.hash === conv && s.cls.includes('rest-open') && s.transform === 'none', s);
  // A short fast flick commits.
  await lateSwipe([30, 420], [120, 420], 4, 8, `document.querySelector('.app').classList.contains('rest-peek')`);
  s = await state();
  check('a short fast flick commits on its velocity', !s.hash.includes('/c/') && s.cls.includes('rest-peek'), s);
  await tap([370, 400]);
  s = await state();
  check('tapping the peeking edge brings the conversation back', s.hash === conv && s.cls.includes('rest-open'), s);

  // Swipe left on the header: the details panel.
  await swipe([330, 75], [40, 80]);
  s = await state();
  check('swipe left reveals the details panel', s.cls.includes('rest-details') && s.under === 'details' && s.layer !== undefined, s);
  check('no sideways overflow: details panel', !(await overflowThrough('.det-scroll')).length, await overflowThrough('.det-scroll'));
  await shot('40-phone-details');
  await back();
  s = await state();
  check('back closes the details panel and stays in the conversation', s.hash === conv && s.cls.includes('rest-open') && s.layer === undefined, s);
  await swipe([330, 75], [40, 80]);
  await swipe([120, 400], [370, 400]);
  s = await state();
  check('swipe right on the details panel closes it', s.hash === conv && s.cls.includes('rest-open') && s.layer === undefined, s);

  // Searching this conversation is a page of it, with the way back.
  await tap(await at('.conv-head .hdr-btn[aria-label="Search in this conversation"]'));
  s = await state();
  check('search in this conversation opens as a page with a back button', s.hash.startsWith('#/search') && s.cls.includes('rest-open') && !s.cls.includes('tabs') && (await page.eval(`getComputedStyle(document.querySelector('.search-back')).display !== 'none'`)), s);
  await swipe([6, 420], [330, 420]);
  s = await state();
  check('…and swiping back returns to the conversation', s.hash === conv && s.cls.includes('rest-open'), s);

  // Swipe a message left to reply. Only the rows near the view are drawn: scroll up to it.
  await drawn('fixed in');
  const msg = await at('.msg', `el => el.textContent.includes('fixed in')`);
  await swipe([msg[0] + 80, msg[1]], [msg[0] - 60, msg[1] + 4], {
    steps: 12,
    mid: async () => {
      await shot('41-phone-swipe-reply');
    },
  });
  check('swipe a message left to reply', await page.eval(`!!document.querySelector('.composer-reply') && document.querySelector('.composer-reply').textContent.includes('Lev')`));
  check('the card did not move for a reply swipe', (await state()).cls.includes('rest-open'));
  await tap(await at('.composer-reply .icon-btn'));

  // Long-press: the action sheet carries what the hover bar and tooltips do.
  await press(await at('.msg', `el => el.textContent.includes('fixed in')`));
  check('long-press opens the message sheet', await has('.sheet-layer .cm-sheet'));
  const actions = await page.eval<string>(`[...document.querySelectorAll('.cm-sheet .sheet-quick button, .cm-sheet .cm-phone-tile')].map(b => b.getAttribute('aria-label') || b.textContent.trim()).join(' | ')`);
  check('the sheet has reply, copy, react and more', ['Reply', 'Copy Text', 'React ', 'More reactions'].every((w) => actions.includes(w)) && (await has('.cm-sheet [data-track="more actions"]')), actions);
  check('the sheet is a layer the back button closes', (await state()).layer !== undefined);
  await shot('42-phone-message-sheet');
  await tap(await at('.cm-sheet [data-track="more actions"]'));
  const more = await page.eval<string>(`[...document.querySelectorAll('.cm-sheet .sheet-action')].map(b => b.textContent.trim()).join(' | ')`);
  check('More has the profile, the message link and when it was sent', ['Profile', 'Copy Message Link'].every((w) => more.includes(w)) && (await page.eval(`/\\d{4}/.test(document.querySelector('.msg-sheet-head small')?.textContent ?? '')`)), more);
  await tap(await at('.cm-sheet .cm-sheet-back'));
  check('…and its own way back to the first actions', await has('.cm-sheet .sheet-quick'));
  const grip = await page.eval<Pt>(`(() => { const b = document.querySelector('.sheet .sheet-grip').getBoundingClientRect(); return [b.x + b.width / 2, b.y + 4]; })()`);
  await swipe(grip, [grip[0], grip[1] + 300], { steps: 10 });
  check('dragging the grabber down dismisses the sheet', !(await has('.sheet-layer')));
  s = await state();
  check('…and gives back its history entry', s.layer === undefined && s.hash === conv, s);

  // A finger that long-pressed and then slides does not drag the page under the sheet.
  const held = await at('.msg', `el => el.textContent.includes('fixed in')`);
  await touch('touchStart', [held]);
  await Bun.sleep(600);
  for (let i = 1; i <= 10; i++) {
    await touch('touchMove', [[held[0] + i * 20, held[1]]]);
    await Bun.sleep(16);
  }
  await touch('touchEnd', []);
  await Bun.sleep(400);
  s = await state();
  check('sliding after a long-press leaves the page where it is', (await has('.sheet-layer')) && s.hash === conv && s.transform === 'none', s);
  await back();

  // Copy from the sheet raises a toast; a toast flicks away sideways.
  await press(await at('.msg', `el => el.textContent.includes('fixed in')`));
  await tap(await at('.cm-sheet [data-track="copy text"]'));
  await page.until(`!!document.querySelector('.toast')`, 3000).catch(() => {});
  check('copying a message says so in a toast at the top', await page.eval(`(() => { const t = document.querySelector('.toast'); return !!t && t.getBoundingClientRect().top < 120; })()`));
  if (await has('.toast')) {
    const t = await at('.toast');
    await swipe(t, [t[0] + 260, t[1]], { steps: 8 });
    check('a toast flicked sideways goes away', !(await has('.toast')));
  }

  // A sheet dragged a little springs back.
  await press(await at('.msg', `el => el.textContent.includes('fixed in')`));
  const grip2 = await page.eval<Pt>(`(() => { const b = document.querySelector('.sheet .sheet-grip').getBoundingClientRect(); return [b.x + b.width / 2, b.y + 4]; })()`);
  await swipe(grip2, [grip2[0], grip2[1] + 40], { steps: 8, ms: 40 });
  check('a sheet dragged a little springs back', (await has('.sheet-layer')) && (await page.eval(`!document.querySelector('.sheet').style.transform`)));
  // Back closes the sheet before it leaves the conversation.
  await back();
  s = await state();
  check('back closes the sheet first', !(await has('.sheet-layer')) && s.hash === conv, s);
  await back();
  s = await state();
  check('then back leaves the conversation', !s.hash.includes('/c/') && s.cls.includes('rest-peek'), s);
  await page.eval('history.forward()');
  await Bun.sleep(500);
  check('forward opens it again', (await state()).hash === conv);

  // A menu is a sheet on a phone.
  // A phone's header keeps Call and Search; the rest, the notification rules among it, is under ⋯.
  check('the header keeps Call and Search, the rest under ⋯', !(await has('.conv-head .hdr-btn.level')) || (await page.eval<boolean>(`getComputedStyle(document.querySelector('.conv-head .hdr-btn.level')).display === 'none'`)));
  await tap(await at('.conv-head .hdr-btn[aria-label="More"]'));
  check('the ⋯ menu opens as a sheet, with the notification rules', await has('.sheet-layer .sheet-menu .level-menu'));
  await shot('47-phone-menu-sheet');
  // Above the sheet, which may reach past the middle of the screen.
  await tap([Math.round((await at('.sheet-layer'))[0]), 40]);
  await Bun.sleep(300);
  check('tapping outside the sheet closes it', !(await has('.sheet-layer')));

  // The image viewer: pinch, double-tap, swipe down.
  await page.goto(`${base}/#/inbox`);
  await Bun.sleep(500);
  await tap(await at('.sidebar .conv-row', `el => el.textContent.includes('Climbing')`));
  await page.until(`!!document.querySelector('.pics .pic')`);
  await Bun.sleep(500);
  await tap(await at('.pics .pic'));
  check('tapping an image opens the viewer', await has('.viewer .viewer-img'));
  await Bun.sleep(250);
  await shot('43-phone-image-viewer');
  await touch('touchStart', [[170, 420], [220, 430]]);
  for (let i = 1; i <= 10; i++) {
    await touch('touchMove', [[170 - i * 10, 420 - i * 8], [220 + i * 10, 430 + i * 8]]);
    await Bun.sleep(16);
  }
  await touch('touchEnd', []);
  await Bun.sleep(400);
  const zoom = await page.eval<string>(`document.querySelector('.viewer-img').style.transform`);
  check('pinch zooms the image, within its limit', Number(zoom.match(/scale\(([\d.]+)\)/)?.[1] ?? 1) > 1.5 && Number(zoom.match(/scale\(([\d.]+)\)/)?.[1] ?? 9) <= 5, zoom);
  for (let i = 0; i < 2; i++) {
    await touch('touchStart', [[195, 420]]);
    await Bun.sleep(30);
    await touch('touchEnd', []);
    await Bun.sleep(90);
  }
  await Bun.sleep(350);
  check('double-tap zooms back out', (await page.eval<string>(`document.querySelector('.viewer-img').style.transform`)).includes('scale(1)'));
  await swipe([195, 400], [200, 700], { steps: 8 });
  await Bun.sleep(300);
  check('swiping down dismisses the viewer', !(await has('.viewer')));
  check('…and the conversation is still open', (await state()).hash.includes('/c/'));

  // Long-press a reaction: the message's reactions, in its history (docs/history.md).
  await press(await at('.reaction:not(.add)'));
  check('long-press on a reaction opens the message\'s history', await page.until(`!!document.querySelector('.mh-page')`, 3000).then(() => true, () => false));
  await back();
  check('…and back closes it', !(await has('.mh-page')));

  // Edge swipe back from a profile opened from a message.
  const convWithImage = (await state()).hash;
  await tap(await at('.msg .avatar-btn'));
  await page.until(`location.hash.startsWith('#/p/') || location.hash.startsWith('#/i/')`);
  await Bun.sleep(900);
  check('no sideways overflow: profile, top to bottom', !(await overflowThrough('.pf-scroll')).length, await overflowThrough('.pf-scroll'));
  await shot('52-phone-profile');
  await swipe([6, 400], [330, 400]);
  await Bun.sleep(300);
  s = await state();
  check('edge swipe goes back from the profile to the conversation', s.hash === convWithImage && s.cls.includes('rest-open'), s);

  // Keyboard: the composer stays above it.
  const ta = await at('.composer textarea');
  await tap(ta);
  await page.eval(`document.querySelector('.composer textarea').focus()`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 520, deviceScaleFactor: 2, mobile: true });
  await Bun.sleep(400);
  let box = await page.eval<{ bottom: number; h: number; focused: boolean }>(`(() => { const b = document.querySelector('.composer-box').getBoundingClientRect(); return { bottom: b.bottom, h: innerHeight, focused: document.activeElement.tagName === 'TEXTAREA' && document.documentElement.classList.contains('kb-open') }; })()`);
  check('a resized layout (Android keyboard) keeps the composer right above it', box.focused && box.bottom <= box.h && box.bottom > box.h - 30, box);
  await shot('50-phone-keyboard');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await Bun.sleep(300);
  // iOS shrinks only the visual viewport and scrolls it. Pretend to be that.
  await page.eval(`(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => 480 });
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, get: () => 0 });
    visualViewport.dispatchEvent(new Event('resize'));
  })()`);
  await Bun.sleep(200);
  box = await page.eval(`(() => { const b = document.querySelector('.composer-box').getBoundingClientRect(); return { bottom: b.bottom, h: 480, focused: document.documentElement.classList.contains('kb-open') }; })()`);
  check('a shrunk visual viewport (iOS keyboard) keeps the composer right above it', box.bottom <= 480 && box.bottom > 450 && box.focused, box);
  await page.eval(`(() => { delete visualViewport.height; delete visualViewport.offsetTop; document.activeElement.blur(); visualViewport.dispatchEvent(new Event('resize')); })()`);
  await Bun.sleep(200);
  check('the app takes the full height back when the keyboard goes', (await page.eval<number>(`document.getElementById('app').getBoundingClientRect().height`)) === 844);
  // On a touch keyboard Enter is a new line; the button sends.
  await page.eval(`document.querySelector('.composer textarea').focus()`);
  await page.send('Input.insertText', { text: 'line one' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await Bun.sleep(100);
  check('Enter on a touch keyboard makes a new line instead of sending', (await page.eval<string>(`document.querySelector('.composer textarea').value`)).includes('\n'));
  await page.eval(`(() => { const t = document.querySelector('.composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); t.blur(); })()`);

  // Back from a page always shows that page's own list, as in Discord, never whatever was open before it: by a swipe,
  // by its back button, and by the phone's back button (history.back() here), which finds the list under the page.
  const boot = (await fetch(`${base}/api/bootstrap`).then((r) => r.json())) as any;
  const up = (id: string): string | undefined => boot.edges.find((x: any) => x.childKind === 'space' && x.childId === id)?.parentId;
  const rootOf = (id: string) => {
    while (up(id)) id = up(id)!;
    return id;
  };
  const server = (name: string): string => boot.spaces.find((x: any) => x.network === 'discord' && x.kind === 'community' && x.name === name).id;
  const channel = (srv: string, name: string): string => boot.conversations.find((c: any) => c.shape === 'channel' && c.name === name && c.spaceIds.some((x: string) => rootOf(x) === srv)).id;
  const libdither = server('libdither');
  const rust = server('Rust Programming Language');
  const devHash = `#/s/${libdither}/c/${channel(libdither, 'dev')}`;
  const helpHash = `#/s/${rust}/c/${channel(rust, 'help')}`;
  const dm: string = boot.conversations.find((c: any) => c.network === 'discord' && c.shape === 'direct' && c.peerPersonId).id;
  const sideTitle = () => page.eval<string>(`document.querySelector('.sidebar h1')?.textContent.trim() ?? ''`);
  /** A swipe right from the edge, and where the card was sent the moment the finger let go. */
  const PEEK_X = `translateX(${390 - 56}px)`;
  async function swipeBack(): Promise<string> {
    await touch('touchStart', [[10, 420]]);
    for (let i = 1; i <= 14; i++) {
      await touch('touchMove', [[10 + (290 * i) / 14, 420 + i / 3]]);
      await Bun.sleep(16);
    }
    await touch('touchEnd', []);
    const sent = await page.eval<string>(`document.querySelector('.center').style.transform`);
    await Bun.sleep(600);
    return sent;
  }
  const settle = async (hash: string) => {
    await page.until(`location.hash === ${JSON.stringify(hash)}`, 3000).catch(() => {});
    await Bun.sleep(400);
    return state();
  };

  // A message found by search: back goes to its server's channel list, not to the results.
  await page.goto(`${base}/#/search?q=fixed`);
  await page.until(`[...document.querySelectorAll('.search-group')].some(g => g.querySelector('.search-group-head').textContent.includes('libdither') && g.querySelector('.search-hit'))`, 6000);
  const results = (await state()).hash;
  await tap(await at('.search-group .search-hit', `el => el.closest('.search-group').querySelector('.search-group-head').textContent.includes('libdither')`));
  await page.until(`location.hash.startsWith('#/search/c/')`);
  await Bun.sleep(500);
  const hit = (await state()).hash;
  check('a search hit opens as a page, over its server\'s channel list', (await state()).cls.includes('rest-open') && (await sideTitle()) === 'libdither', await sideTitle());
  let sent = await swipeBack();
  s = await state();
  check('swipe right from a search hit shows its server\'s channels, not the results', s.hash === `#/s/${libdither}` && s.cls.includes('rest-peek') && (await sideTitle()) === 'libdither', s);
  check('…and the card was sent to peek, where it ended', sent === PEEK_X, sent);
  await swipe([300, 500], [40, 500]);
  s = await state();
  check('swipe left brings the same search hit back', s.hash === hit && s.cls.includes('rest-open'), s);
  await back();
  s = await state();
  check('the phone\'s back from it shows the server\'s channels too', s.hash === `#/s/${libdither}` && s.cls.includes('rest-peek'), s);
  await back();
  s = await state();
  check('…and back again reaches the results', s.hash === results && s.cls.includes('tab-root'), s);

  // Channel A, then channel B in another server opened by a link: back from B goes to B's server, by every way.
  await page.goto(`${base}/#/s/${libdither}`);
  await Bun.sleep(400);
  await tap(await at('.sidebar .chan', `el => el.querySelector('.chan-name')?.textContent.trim() === 'dev'`));
  s = await settle(devHash);
  check('a tap opens channel A', s.hash === devHash && s.cls.includes('rest-open'), s);
  await page.eval(`location.hash = ${JSON.stringify(helpHash)}`);
  s = await settle(helpHash);
  check('a link opens channel B in another server, over that server\'s list', s.hash === helpHash && (await sideTitle()) === 'Rust Programming Language', s);
  await back();
  s = await state();
  check('the phone\'s back from B shows B\'s server, not A', s.hash === `#/s/${rust}` && s.cls.includes('rest-peek') && (await sideTitle()) === 'Rust Programming Language', s);
  await page.eval('history.forward()');
  s = await settle(helpHash);
  sent = await swipeBack();
  s = await state();
  check('swipe right from B shows B\'s server, not A', s.hash === `#/s/${rust}` && s.cls.includes('rest-peek') && sent === PEEK_X, { ...s, sent });
  await swipe([300, 500], [40, 500]);
  s = await state();
  check('swipe left brings B back', s.hash === helpHash && s.cls.includes('rest-open'), s);
  await tap(await at('.conv-head .icon-btn.back'));
  s = await state();
  check('B\'s back button goes where the swipe does', s.hash === `#/s/${rust}` && s.cls.includes('rest-peek'), s);
  await back();
  s = await state();
  check('then the phone\'s back returns to A, the page before', s.hash === devHash && s.cls.includes('rest-open'), s);

  // A notification tapped while the app is open on a channel opens the DM there; back goes to the inbox, not the channel.
  await page.eval(`navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { t: 'open', hash: '/inbox/c/${dm}?n=verify-open' } }))`);
  s = await settle(`#/inbox/c/${dm}`);
  check('a notification opens its DM in the inbox', s.hash === `#/inbox/c/${dm}` && s.cls.includes('rest-open'), s);
  sent = await swipeBack();
  s = await state();
  check('swipe right from that DM shows the inbox, not the channel it was opened over', s.hash === '#/inbox' && s.cls.includes('rest-peek') && sent === PEEK_X, { ...s, sent });
  await back();
  s = await state();
  check('…and the phone\'s back from the inbox returns to the channel', s.hash === devHash && s.cls.includes('rest-open'), s);

  // The app started by a notification: the DM has the inbox under it, though nothing came before.
  await page.goto('about:blank');
  await page.goto(`${base}/#/inbox/c/${dm}?n=verify-cold`);
  await page.until(`!!document.querySelector('.app.phone')`, 15000);
  await touchReady();
  s = await settle(`#/inbox/c/${dm}`);
  check('a notification starts the app on its DM', s.hash === `#/inbox/c/${dm}` && s.cls.includes('rest-open'), s);
  await back();
  s = await state();
  check('the phone\'s back from it shows the inbox', s.hash === '#/inbox' && s.cls.includes('rest-peek'), s);
  await swipe([370, 500], [60, 500]);
  s = await state();
  check('swipe left brings the DM back', s.hash === `#/inbox/c/${dm}` && s.cls.includes('rest-open'), s);
  sent = await swipeBack();
  s = await state();
  check('swipe right from it shows the inbox', s.hash === '#/inbox' && s.cls.includes('rest-peek') && sent === PEEK_X, { ...s, sent });
  // An entry whose one before is not its list (history from before this, or from a wider window): the swipe puts the
  // list in the page's place rather than stepping back to that other page.
  await swipe([370, 500], [60, 500]);
  await settle(`#/inbox/c/${dm}`);
  await page.eval(`history.replaceState({ prev: ${JSON.stringify(devHash)} }, '')`);
  const entries = await page.eval<number>('history.length');
  sent = await swipeBack();
  s = await state();
  check('a page with another page before it still swipes back to its own list', s.hash === '#/inbox' && s.cls.includes('rest-peek') && sent === PEEK_X, { ...s, sent });
  check('…in its place, not on top', (await page.eval<number>('history.length')) === entries);

  // Requests is a row in the inbox, and goes back to it.
  if (await has('.sidebar [data-row="requests"]')) {
    await tap(await at('.sidebar [data-row="requests"]'));
    s = await settle('#/requests');
    check('the inbox\'s Requests row opens Requests as a page', s.hash === '#/requests' && s.cls.includes('rest-open'), s);
    sent = await swipeBack();
    s = await state();
    check('swipe right from Requests shows the inbox', s.hash === '#/inbox' && s.cls.includes('rest-peek') && sent === PEEK_X, { ...s, sent });
  } else check('the demo inbox has a Requests row', false);

  // Pull to refresh on a list.
  await page.goto(`${base}/#/people`);
  await Bun.sleep(600);
  const fetched = await page.eval<number>(`performance.getEntriesByType('resource').filter(e => e.name.includes('/api/bootstrap')).length`);
  // From inside the list: above it, below the notch, is its filter box.
  const top = await page.eval<number>(`document.querySelector('.side-scroll').getBoundingClientRect().top`);
  await swipe([220, top + 60], [220, top + 320], { steps: 14, ms: 20, hold: true });
  check('pulling the list down shows the refresh indicator', await page.eval(`document.querySelector('.ptr').classList.contains('armed')`));
  await shot('53-phone-pull-to-refresh');
  await touch('touchEnd', []);
  await page.until(`performance.getEntriesByType('resource').filter(e => e.name.includes('/api/bootstrap')).length > ${fetched}`, 4000).then(
    () => check('letting go refreshes from the hub', true),
    () => check('letting go refreshes from the hub', false),
  );

  // Arranging: hold a rail item for its menu, as a sheet.
  await page.goto(`${base}/#/inbox`);
  await Bun.sleep(500);
  await press(await at('.rail-scroll .rail-item[data-dnd-key^="space:"] .rail-btn'), 700);
  check('holding a rail entry opens its arrange sheet', await has('.sheet-layer .cm-sheet'));
  await shot('48-phone-place-menu');
  await back();
  check('back closes it', !(await has('.sheet-layer')));

  // Tabs: For you, search, you; and the account page from there.
  await tap(await at('.tab', `el => el.textContent.includes('For you')`));
  await page.until(`!!document.querySelector('.foryou .fy-item')`, 8000).catch(() => {});
  s = await state();
  check('the For you tab shows For you with the tab bar', s.hash === '#/foryou' && s.cls.includes('tab-root') && s.cls.includes('tabs') && (await has('.foryou .fy-item')), s);
  check('no sideways overflow: For you', !(await overflowThrough('.foryou-scroll')).length, await overflowThrough('.foryou-scroll'));
  await shot('44-phone-foryou');
  // Mark everything as read is in its header's menu.
  await tap(await at('.foryou-head [data-track="inbox menu"]'));
  check('mark all read is reachable on a phone', await page.until(`[...document.querySelectorAll('.sheet-layer button, .cm button')].some((b) => b.textContent.includes('Mark Everything As Read'))`, 3000).then(() => true, () => false));
  await back();
  await tap(await at('.tab', `el => el.textContent.includes('Search')`));
  check('the Search tab shows search', (await state()).hash.startsWith('#/search') && (await has('.search-main input')));
  await page.eval(`document.querySelector('.search-main input').focus()`);
  await page.send('Input.insertText', { text: 'route' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  check('a search finds messages', await page.until(`!!document.querySelector('.search-hit')`, 5000).then(() => true, () => false));
  check('…with its filters over the results', await has('.search-controls [data-ctl="filters"]'));
  await page.eval(`document.activeElement?.blur()`);
  await page.eval(`document.querySelector('.search-main input').focus()`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 520, deviceScaleFactor: 2, mobile: true });
  await Bun.sleep(300);
  check('typing on a tab, the tab bar gives way to the keyboard', await page.eval(`getComputedStyle(document.querySelector('.tabbar')).display === 'none'`));
  await page.eval(`document.activeElement?.blur()`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await Bun.sleep(300);
  check('no sideways overflow: search results', !(await overflow()).length, await overflow());
  await shot('51-phone-search');
  await tap(await at('.tab', `el => el.textContent.includes('You')`));
  check('the You tab lists the accounts first', await has('#set-accounts .acc-link'));
  check('no sideways overflow: settings, top to bottom', !(await overflowThrough('.settings-scroll')).length, await overflowThrough('.settings-scroll'));
  check('tap targets: settings', !(await smallTargets('.settings-scroll')).length, await smallTargets('.settings-scroll'));
  await shot('45-phone-you');
  await tap(await at('#set-accounts .acc-link'));
  await Bun.sleep(400);
  s = await state();
  check('an account opens from settings', s.hash.startsWith('#/accounts/') && s.cls.includes('rest-open'), s);
  check('no sideways overflow: account page', !(await overflowThrough('.account-scroll')).length, await overflowThrough('.account-scroll'));
  await shot('46-phone-account');
  await swipe([6, 400], [330, 400]);
  s = await state();
  check('swipe back from the account returns to settings', s.hash === '#/settings' && s.cls.includes('tab-root'), s);

  // A dialog is a sheet: Add account, dragged away by its header.
  // The settings route can be current while the card with the button is still sliding into place.
  await page.until(`document.querySelector('.app.tab-root #set-accounts .btn') && !document.querySelector('.center').getAnimations().length`);
  await tap(await at('#set-accounts .btn'));
  // The lazy form replaces a loading dialog with a new entrance animation.
  await page.until(`document.querySelector('.modal .add-form') && !document.querySelector('.modal').getAnimations().length`);
  check('Add account opens as a bottom sheet', await page.eval(`(() => { const m = document.querySelector('.modal'); return !!m && Math.abs(m.getBoundingClientRect().bottom - innerHeight) < 2; })()`));
  await shot('54-phone-dialog-sheet');
  const head = await at('.modal .sheet-grip');
  await swipe([head[0], head[1]], [head[0], head[1] + 400], { steps: 10 });
  await page.until(`!document.querySelector('.modal')`);
  check('dragging the dialog down closes it', !(await has('.modal')));

  // All communities, and its categories dialog.
  await page.goto(`${base}/#/directory`);
  await Bun.sleep(600);
  check('no sideways overflow: all communities', !(await overflowThrough('.dir-scroll')).length, await overflowThrough('.dir-scroll'));
  await shot('49-phone-directory');

  // Reduced motion: still follows the finger, but settles at once.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(`${base}/#/inbox`);
  await Bun.sleep(500);
  await tap(await at('.sidebar .conv-row'));
  await Bun.sleep(300);
  await swipe([30, 420], [300, 420]);
  check('with reduced motion the card settles without a transition', await page.eval(`(() => { const t = document.querySelector('.center').style.transition; return !t || t === 'none'; })()`));
  await page.send('Emulation.setEmulatedMedia', { features: [] });

  // Light theme, for one look.
  await page.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: 'light' }))`);
  await page.goto(`${base}/#/inbox`);
  await Bun.sleep(400);
  await page.eval(`location.reload()`);
  await page.until(`!!document.querySelector('.app.phone')`, 15000);
  await Bun.sleep(700);
  await tap(await at('.sidebar .conv-row', `el => el.textContent.includes('Climbing')`));
  await Bun.sleep(700);
  await shot('55-phone-light');
  await page.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: 'dark' }))`);

  check('no script errors', !page.errors.length, page.errors);
} catch (e) {
  failed++;
  console.log('FAIL  ', e);
  if (shots) await page.shot('/tmp/verify-phone-failure.png').catch(() => {});
} finally {
  await close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exitCode = failed ? 1 : 0;
