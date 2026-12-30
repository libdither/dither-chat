/**
 * The timeline's scroll, against a demo hub of its own (docs/chats.md, "Following the newest"):
 *   bun run web:build && bun scripts/verify-timeline-scroll.ts [<hub url>] [--shots <dir>]
 *
 * - A message that comes in while the view is a pixel or a few above the newest end is shown, not left below the view
 *   (the browser's scroll anchoring would hold the old view still).
 * - Further up, what is being read stays where it is, to the pixel, as a message comes in below or a row above grows.
 * - The pointer on a reply's quote line lights up the message it points to; a click brings that one to the middle and
 *   lights it up for a moment, a drawn one too.
 * - Tapping Jump to latest with a draft focused keeps the keyboard and selection in place through a long jump.
 * Sends only on the demo adapter, through its hub.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from './browser.ts';
import { startDemoHub } from './demo-harness.ts';
import { loadScenarios, scrollableChannel } from './scenarios.ts';

const args = process.argv.slice(2);
const si = args.indexOf('--shots');
const shots = si >= 0 ? args[si + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });
const hubArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--shots' && args[i - 1] !== '--web');

const own = hubArg ? null : await startDemoHub({ prefix: 'dither-scroll-hub-' });
const hub = hubArg ?? own!.url;
const chat = await scrollableChannel(hub);

let failures = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};

const send = (body: string, replyTo?: string) =>
  fetch(`${hub}/api/conversations/${chat.id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body, replyTo }) }).then((r) => r.ok);

const b = await launch();
const p = b.page;
try {
  await p.size(1000, 560);
  await p.send('Emulation.setTimezoneOverride', { timezoneId: 'Etc/UTC' });
  await p.goto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
  await p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 5`, 15000);
  const scrolls = await p.eval<boolean>(`(() => { const s = document.querySelector('.timeline-scroll'); return s.scrollHeight > s.clientHeight + 200 })()`);
  check(scrolls, 'the chat is long enough to scroll', chat.id);

  /** Scrolls to `top` (0 is the newest end), sends a message, waits for it, and says where it is drawn. */
  const arrive = async (top: number, body: string, replyTo?: string) => {
    await p.eval(`(async () => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = ${top}; s.dispatchEvent(new Event('scroll')); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
    const before = await p.eval<number>(`document.querySelector('.timeline-scroll').scrollTop`);
    // A message in the middle of the view: where it is drawn says whether what is being read moved.
    const seen = await p.eval<{ id: string; y: number }>(`(() => { const s = document.querySelector('.timeline-scroll').getBoundingClientRect(); const m = [...document.querySelectorAll('.timeline-scroll .msg[id]')].find((x) => { const r = x.getBoundingClientRect(); return r.top > s.top && r.bottom < s.bottom; }); return { id: m.id, y: m.getBoundingClientRect().top }; })()`);
    if (!(await send(body, replyTo))) throw new Error('the demo hub refused the send');
    // The message itself, not the hub's row for the send that shows while it goes out (sendrows.ts).
    await p.until(`[...document.querySelectorAll('.timeline-scroll .msg:not(.pending)')].some((m) => m.textContent.includes(${JSON.stringify(body)}))`, 8000);
    await p.eval(`Promise.all(document.querySelector('.timeline-inner').getAnimations().map(a => a.finished))`);
    // Allow the browser's scroll anchoring and the timeline's ResizeObserver to settle.
    return p.eval<{ before: number; after: number; below: number; moved: number }>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const s = document.querySelector('.timeline-scroll');
      const m = [...s.querySelectorAll('.msg:not(.pending)')].find((x) => x.textContent.includes(${JSON.stringify(body)}));
      r({ before: ${before}, after: s.scrollTop, below: Math.round(m.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom), moved: document.getElementById(${JSON.stringify(seen.id)}).getBoundingClientRect().top - ${seen.y} });
    })))`);
  };

  for (const off of [0, -1, -6, -20]) {
    const r = await arrive(off, `following ${off} ${Date.now()}`);
    check(r.below <= 1 && r.after === 0, `${-off}px above the newest end, a new message is shown`, r);
  }
  // Code that measures right after a message is added forces a layout before the ResizeObserver's turn: the browser's
  // anchoring then moves the view, and its scroll event comes first. The view follows all the same.
  await p.eval(`(window.__forcer = new MutationObserver(() => document.querySelector('.timeline-scroll').scrollHeight)).observe(document.querySelector('.timeline-inner'), { childList: true, subtree: true })`);
  for (const off of [-1, -20]) {
    const r = await arrive(off, `forced ${off} ${Date.now()}`);
    check(r.below <= 1 && r.after === 0, `with a layout forced as it comes in, ${-off}px above the newest end, a new message is shown`, r);
  }
  await p.eval(`window.__forcer.disconnect()`);
  // Growing content (a lazy chunk or picture) in the same turn as scrolling up from the newest end does not snap back
  // to 0: scroll anchoring never moves a scroller away from 0, nor further than the growth from just above 0.
  for (const start of [0, -10]) {
    const kept = await p.eval<{ after: number; inView: boolean }>(`new Promise((r) => {
      const s = document.querySelector('.timeline-scroll');
      s.scrollTop = ${start};
      s.dispatchEvent(new Event('scroll'));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const ms = [...s.querySelectorAll('.msg[id]')];
        const older = ms[Math.max(0, ms.length - 25)];
        const grow = Object.assign(document.createElement('div'), { className: 'scroll-check-growth' });
        grow.style.height = '12px';
        ms[ms.length - 2].querySelector('.msg-main').append(grow);
        older.scrollIntoView({ block: 'center' });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const sb = s.getBoundingClientRect();
          const mb = older.getBoundingClientRect();
          r({ after: Math.round(s.scrollTop), inView: mb.bottom > sb.top && mb.top < sb.bottom });
          grow.remove();
        }));
      }));
    })`);
    check(kept.inView && kept.after < -100, `scrolling up from ${-start}px while content grows stays up`, kept);
  }
  // Not by a part of a pixel either. Text makes fractional heights (a grouped row was 24.5 px) and the browser's
  // anchoring scrolls by whole pixels, so each row is rounded up to whole pixels (.timeline-inner's rows in styles.css).
  // Without that the half pixel went one way or the other with the rows above (a day line just after midnight UTC).
  // Twice, so that both ways come up in every run.
  for (const n of [1, 2]) {
    const far = await arrive(-400, `far ${n} ${Date.now()}`);
    check(far.moved === 0 && far.below > 300, 'far up, what is being read stays where it is', far);
  }
  // And a row above the view growing by a part of a pixel (a picture loading there). Rounding the whole timeline to whole
  // pixels, instead of each row, would move what is being read by the rest of that pixel.
  const above = await p.eval<{ before: number; after: number; moved: number }>(`new Promise((r) => {
    const s = document.querySelector('.timeline-scroll');
    const box = s.getBoundingClientRect();
    const ms = [...s.querySelectorAll('.msg[id]')];
    const seen = ms.find((x) => { const b = x.getBoundingClientRect(); return b.top > box.top && b.bottom < box.bottom; });
    const up = ms.filter((x) => x.getBoundingClientRect().bottom < box.top).pop();
    const y = seen.getBoundingClientRect().top;
    const before = s.scrollTop;
    const grow = Object.assign(document.createElement('div'), { className: 'scroll-check-growth' });
    grow.style.height = '10.5px';
    up.querySelector('.msg-main').append(grow);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      r({ before, after: s.scrollTop, moved: seen.getBoundingClientRect().top - y });
      grow.remove();
    }));
  })`);
  check(above.moved === 0, 'far up, a row above the view growing does not move what is being read', above);

  // A message sent from this page's own box, far up, takes the view to the newest end; one sent elsewhere (the hub's
  // send above, as from another device) does not, though the hub's row for it shows here too (sendrows.ts).
  const ownBody = `own far up ${Date.now()}`;
  await p.eval(`(async () => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = -400; s.dispatchEvent(new Event('scroll')); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`);
  await p.eval(`document.querySelector('.composer textarea').focus()`);
  await p.send('Input.insertText', { text: ownBody });
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await p.until(`[...document.querySelectorAll('.timeline-scroll .msg')].some((m) => m.textContent.includes(${JSON.stringify(ownBody)}))`, 8000);
  const ownTop = await p.eval<number>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(document.querySelector('.timeline-scroll').scrollTop))))`);
  check(ownTop === 0, 'far up, a message sent from this page goes to the newest end', { after: ownTop });
  await p.until(`[...document.querySelectorAll('.timeline-scroll .msg:not(.pending)')].some((m) => m.textContent.includes(${JSON.stringify(ownBody)}))`, 8000);

  // A reply to a message far up: its quote line points there.
  // Forty rows up: more than a screen and a half, with messages above it to be centred among.
  const quotedMsg = { id: await p.eval<string>(`(() => { const ms = [...document.querySelectorAll('.timeline-scroll .msg[id^="m-"]')]; return ms[ms.length - 40].id.slice(2); })()`) };
  const replyBody = `a reply far up ${Date.now()}`;
  await arrive(0, replyBody, quotedMsg.id);
  const q = `[...document.querySelectorAll('.timeline-scroll .msg:not(.pending)')].find((m) => m.textContent.includes(${JSON.stringify(replyBody)})).querySelector('.reply-quote')`;
  check(await p.eval(`!!${q}`), 'the reply has a quote line');
  const target = `document.getElementById(${JSON.stringify(`m-${quotedMsg.id}`)})`;
  const drawnTarget = await p.eval<boolean>(`!!${target}`);
  if (drawnTarget) {
    await p.eval(`${q}.dispatchEvent(new MouseEvent('mouseenter'))`);
    check(await p.eval(`${target}.classList.contains('quoted-hover')`), 'the pointer on the quote line lights up the message it points to');
    await p.eval(`${q}.dispatchEvent(new MouseEvent('mouseleave'))`);
    check(!(await p.eval(`${target}.classList.contains('quoted-hover')`)), 'and off it, no longer');
  }
  const t0 = Date.now();
  await p.eval(`${q}.click()`);
  await p.until(`${target}?.classList.contains('flash')`, 6000).catch(() => {});
  const lit = await p.eval<{ flash: boolean; mid: number } | null>(`(() => { const t = ${target}; if (!t) return null; const s = document.querySelector('.timeline-scroll').getBoundingClientRect(); const r = t.getBoundingClientRect(); return { flash: t.classList.contains('flash'), mid: Math.round(r.top + r.height / 2 - (s.top + s.height / 2)) }; })()`);
  check(lit?.flash && Math.abs(lit.mid) < 40, 'a click on the quote line brings the message to the middle and lights it up', { ...lit, ms: Date.now() - t0 });
  if (shots) await p.shot(join(shots, 'quote-jump.png'));

  // A lazy embed or picture growing above the jumped-to message right after the jump keeps it centered
  // instead of pushing it below the bottom of the viewport.
  const heldAfterMedia = await p.eval<{ mid: number; below: boolean }>(`new Promise((r) => {
    const t = ${target};
    let prev = t;
    for (let i = 0; i < 3 && prev?.previousElementSibling; i++) prev = prev.previousElementSibling;
    const grow = Object.assign(document.createElement('div'), { className: 'scroll-check-growth' });
    grow.style.height = '360px';
    prev.querySelector('.msg-main').append(grow);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const s = document.querySelector('.timeline-scroll').getBoundingClientRect();
      const rb = t.getBoundingClientRect();
      r({ mid: Math.round(rb.top + rb.height / 2 - (s.top + s.height / 2)), below: rb.top >= s.bottom - 1 });
      grow.remove();
    }));
  })`);
  check(!heldAfterMedia.below && Math.abs(heldAfterMedia.mid) < 40, 'media growing above a jumped-to message does not push it below the viewport', heldAfterMedia);

  // Clicked again with the message already in view: lit up again (it was not, before).
  await p.until(`!${target}.classList.contains('flash')`, 4000);
  // A reply to the message two rows up: both on screen.
  const nearId = await p.eval<string>(`(() => { const ms = [...document.querySelectorAll('.timeline-scroll .msg[id^="m-"]')]; return ms[ms.length - 2].id.slice(2); })()`);
  const nearText = `near ${Date.now()}`;
  await arrive(0, nearText, nearId);
  const nearQuote = `[...document.querySelectorAll('.timeline-scroll .msg:not(.pending)')].find((m) => m.textContent.includes(${JSON.stringify(nearText)})).querySelector('.reply-quote')`;
  const nearTarget = `document.getElementById(${JSON.stringify(`m-${nearId}`)})`;
  check(await p.eval(`!!${nearQuote}`), 'a reply to a message near the end has a quote line');
  if (shots) {
    // The reply and the message its quote line points to, both in sight, the pointer on the line.
    await p.eval(`${nearQuote}.dispatchEvent(new MouseEvent('mouseenter'))`);
    await p.shot(join(shots, 'quote-hover.png'));
    await p.eval(`${nearQuote}.dispatchEvent(new MouseEvent('mouseleave'))`);
  }
  await p.eval(`${nearQuote}.click()`);
  const again = await p.until(`${nearTarget}?.classList.contains('flash')`, 3000).then(() => true, () => false);
  check(again, 'a quoted message already drawn is lit up too');
  // Check following on the phone layout too.
  await p.size(390, 760, true);
  await p.goto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
  await p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 5`, 15000);
  for (const off of [-1, -20]) {
    const r = await arrive(off, `phone ${off} ${Date.now()}`);
    check(r.below <= 1 && r.after === 0, `on a phone, ${-off}px above the newest end, a new message is shown`, r);
  }
  // Observe the exact incoming row at insertion, even if the animation ends before the driver gets to poll it.
  const { identities, accounts } = (await loadScenarios(hub)).boot;
  const peer = identities.find(i => i.network === chat.network && !accounts.some(a => a.selfIdentityId === i.id))!;
  for (const [motion, top] of [['no-preference', 0], ['reduce', 0], ['no-preference', -400]] as const) {
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
    const body = `arrival ${motion} ${top} ${Date.now()}`;
    await p.eval(`(() => {
      const s = document.querySelector('.timeline-scroll');
      s.scrollTop = ${top};
      window.__arrival = null;
      const observer = new MutationObserver(() => {
        const row = [...s.querySelectorAll('.msg')].find(m => m.textContent.includes(${JSON.stringify(body)}));
        if (!row) return;
        observer.disconnect();
        const slide = s.querySelector('.timeline-inner').getAnimations();
        const fade = row.getAnimations();
        window.__arrival = [slide.length, fade.length];
      });
      observer.observe(s, { childList: true, subtree: true });
    })()`);
    const said = await fetch(`${hub}/api/accounts/${chat.vantages[0].accountId}/action`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: hub },
      body: JSON.stringify({ action: 'say', args: { conversation: chat.nativeId, author: peer.nativeId, body } }),
    });
    if (!said.ok) throw new Error(`demo arrival failed: ${said.status}`);
    await p.until('!!window.__arrival');
    const counts = await p.eval<number[]>('window.__arrival');
    const expected = motion === 'no-preference' && top === 0 ? 1 : 0;
    check(counts.every(n => n === expected), `phone slide and fade at ${top}px with ${motion}`, counts);
    await p.eval(`Promise.all(document.querySelector('.timeline-inner').getAnimations().map(a => a.finished))`);
  }
  await p.eval(`document.querySelector('.timeline-scroll').scrollTop = 0`);
  if (shots) await p.shot(join(shots, 'phone-newest.png'));

  // A real touch generates the browser's focus change that button.click() misses. Shrink the
  // viewport as a phone keyboard does, then jump from several screens up with a selection.
  await p.eval(`document.querySelector('.composer textarea').focus()`);
  await p.send('Input.insertText', { text: 'draft' });
  await p.size(390, 480, true);
  await p.until(`document.documentElement.classList.contains('kb-open') && document.activeElement.value === 'draft'`);
  await p.eval(`(() => {
    const box = document.activeElement;
    box.setSelectionRange(1, 3);
    box.addEventListener('blur', () => window.__lostFocus = true, { once: true });
    const s = document.querySelector('.timeline-scroll');
    s.scrollTop = -3 * s.clientHeight;
  })()`);
  await p.until(`!!document.querySelector('.jump-latest')`);
  const point = await p.eval<{ x: number; y: number }>(`(() => {
    const jump = document.querySelector('.jump-latest');
    const s = document.querySelector('.timeline-scroll');
    const r = jump.getBoundingClientRect();
    let start;
    jump.addEventListener('click', () => { start = s.scrollTop; }, { capture: true, once: true });
    jump.addEventListener('click', () => {
      window.__jumpFromHere = s.scrollTop === start;
      // A scrollend from the preceding scroll must not bring the button back during the glide.
      s.dispatchEvent(new Event('scrollend'));
      s.addEventListener('scroll', () => { window.__jumpHidden = !document.querySelector('.jump-latest'); }, { once: true });
    }, { once: true });
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await p.until(`window.__jumpHidden !== undefined && document.querySelector('.timeline-scroll').scrollTop === 0 && !document.querySelector('.jump-latest')`);
  check(await p.eval(`window.__jumpFromHere && window.__jumpHidden`), 'Jump to latest starts in place and stays hidden through an early scrollend');
  check(await p.eval(`!window.__lostFocus && document.activeElement === document.querySelector('.composer textarea')
    && document.activeElement.selectionStart === 1 && document.activeElement.selectionEnd === 3`), 'the tap keeps the draft focused with its selection intact');
  if (p.errors.length) check(false, 'no page errors', p.errors);
} finally {
  await b.close();
  await own?.stop();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
