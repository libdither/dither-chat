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

  // ------------------------------------------------------------------ Jump-to-message matrix across aspect ratios
  // Local gated image server (port 0) so we can test real browser `<img loading="lazy">` decoding above a jumped target.
  let imgRequested: (() => void) | null = null;
  let imgGate: Promise<void> | null = null;
  const delayedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="360"><rect width="600" height="360" fill="#334155"/></svg>`;
  const imgServer = Bun.serve({
    port: 0,
    async fetch() {
      imgRequested?.();
      if (imgGate) await imgGate;
      return new Response(delayedSvg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } });
    },
  });

  try {
    // Track in-flight timeline/context fetches on every new document so checks wait on exact completion, not sleeps.
    await p.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__tlFetches = 0;
        window.__tlFetchCount = 0;
        const orig = window.fetch;
        window.fetch = function(input) {
          const u = typeof input === 'string' ? input : input?.url ?? '';
          if (u.includes('/messages') || u.includes('/context')) {
            window.__tlFetches++;
            window.__tlFetchCount++;
            return orig.apply(this, arguments).finally(() => { window.__tlFetches--; });
          }
          return orig.apply(this, arguments);
        };
      })()`,
    });

    // Seed enough short grouped messages + one very tall message to exercise detached contexts, loadNewer, and virtualizer (>400).
    const selfIdent = identities.find((i) => i.network === chat.network && accounts.some((a) => a.selfIdentityId === i.id)) ?? peer;
    const sayAs = async (body: string, who = peer) => {
      const r = await fetch(`${hub}/api/accounts/${chat.vantages[0].accountId}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: hub },
        body: JSON.stringify({ action: 'say', args: { conversation: chat.nativeId, author: who.nativeId, body } }),
      });
      if (!r.ok) throw new Error(`demo say failed: ${r.status}`);
    };
    const tallMarker = `TALL_JUMP_MARKER_${Date.now()}`;
    const searchMarker = `SEARCH_JUMP_MARKER_${Date.now()}`;
    for (let i = 0; i < 420; i++) {
      const body =
        i === 120
          ? `${tallMarker}\n` + Array.from({ length: 18 }, (_, l) => `Line ${l + 1} of a tall message that overflows short and landscape viewports.`).join('\n')
          : i === 180 || i === 360
            ? `${searchMarker} hit ${i}`
            : `matrix msg #${i}`;
      await sayAs(body, i % 35 === 0 ? selfIdent : peer);
    }

    const seeded: { id: string; body: string; ts: number }[] = [];
    let beforeCursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await fetch(`${hub}/api/conversations/${chat.id}/messages?limit=60${beforeCursor ? `&before=${beforeCursor}` : ''}`).then((r) => r.json());
      if (!res.messages?.length) break;
      seeded.unshift(...res.messages);
      if (!res.hasMore) break;
      beforeCursor = `${res.messages[0].ts}:${res.messages[0].id}`;
    }
    const detachedShort = seeded[80];
    const detachedEdgeBottom = seeded[110]; // 30th newer message from detachedShort (bottom edge of around=30 context)
    const detachedTall = seeded.find((m) => m.body.includes(tallMarker))!;
    const inMemOld = seeded[seeded.length - 45];
    const inMemMid = seeded[seeded.length - 25];
    const inMemNear = seeded[seeded.length - 8];
    const virtualOld = seeded[seeded.length - 320];
    const virtualMid = seeded[seeded.length - 160];

    const qDetachedText = `quote detached ${Date.now()}`;
    const qOldText = `quote old ${Date.now()}`;
    const qMidText = `quote mid ${Date.now()}`;
    await send(qDetachedText, detachedShort.id);
    await send(qOldText, inMemOld.id);
    await send(qMidText, inMemMid.id);

    const freshGoto = async (url: string) => {
      await p.goto('about:blank');
      await p.goto(url);
    };

    const waitSettled = async (msgId: string) => {
      await p.until(`!!document.getElementById(${JSON.stringify('m-' + msgId)}) && window.__tlFetches === 0`, 15000);
      await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      // A post-settle scroll check can kick off loadNewer/loadTimeline; wait if one started.
      await p.until(`window.__tlFetches === 0`, 15000);
      await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    };

    const measureTarget = (msgId: string) =>
      p.eval<{ missing: boolean; st: number; ch: number; topRel: number; botRel: number; elH: number; mid: number; below: boolean; above: boolean; pill: boolean; spacers: number }>(`(() => {
        const s = document.querySelector('.timeline-scroll');
        const el = document.getElementById(${JSON.stringify('m-' + msgId)});
        const sb = s.getBoundingClientRect();
        const spacers = s.querySelectorAll('.timeline-inner > div[aria-hidden="true"]').length;
        if (!el) return { missing: true, st: Math.round(s.scrollTop), ch: Math.round(sb.height), topRel: 0, botRel: 0, elH: 0, mid: 0, below: false, above: false, pill: !!document.querySelector('.jump-latest'), spacers };
        const rb = el.getBoundingClientRect();
        return {
          missing: false,
          st: Math.round(s.scrollTop),
          ch: Math.round(sb.height),
          topRel: Math.round(rb.top - sb.top),
          botRel: Math.round(rb.bottom - sb.top),
          elH: Math.round(rb.height),
          mid: Math.round((rb.top + rb.height / 2) - (sb.top + sb.height / 2)),
          below: rb.top >= sb.bottom - 1,
          above: rb.bottom <= sb.top + 1,
          pill: !!document.querySelector('.jump-latest'),
          spacers,
        };
      })()`);

    // 1. Aspect-ratio matrix: cold detached jump, tall-message framing, and real delayed `<img loading="lazy">` growth above target.
    const matrixViewports: [string, number, number, boolean, boolean][] = [
      ['1920x1080', 1920, 1080, false, true],
      ['2560x1440', 2560, 1440, false, false],
      ['1080x1920-tall', 1080, 1920, false, false],
      ['1280x420-short', 1280, 420, false, true],
      ['390x844-phone', 390, 844, true, true],
      ['844x390-land', 844, 390, true, false],
    ];
    for (const [label, w, h, mobile, testLazyImg] of matrixViewports) {
      await p.size(w, h, mobile);
      await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(detachedShort.id)}`);
      await waitSettled(detachedShort.id);
      const mShort = await measureTarget(detachedShort.id);
      check(!mShort.missing && !mShort.below && !mShort.above && Math.abs(mShort.mid) < 40, `[${label}] cold detached jump centers target`, mShort);

      if (testLazyImg) {
        const reqSeen = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        imgRequested = () => reqSeen.resolve();
        imgGate = release.promise;
        const imgUrl = `http://127.0.0.1:${imgServer.port}/slow-${label}.svg`;
        await p.eval(`(() => {
          const el = document.getElementById(${JSON.stringify('m-' + detachedShort.id)});
          let prev = el.previousElementSibling;
          for (let skipped = 0; prev && (!prev.classList.contains('msg') || skipped < 2); prev = prev.previousElementSibling) {
            if (prev.classList.contains('msg')) skipped++;
          }
          const img = Object.assign(document.createElement('img'), { className: 'embed-image lazy-jump-probe', loading: 'lazy', src: ${JSON.stringify(imgUrl)} });
          (prev?.querySelector('.msg-main') ?? el.previousElementSibling?.querySelector('.msg-main') ?? el.querySelector('.msg-main')).append(img);
        })()`);
        await reqSeen.promise;
        release.resolve();
        await p.until(`(() => { const img = document.querySelector('img.lazy-jump-probe'); return !!img && img.complete && img.naturalHeight > 0; })()`, 10000);
        await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const mImg = await measureTarget(detachedShort.id);
        check(!mImg.missing && !mImg.below && !mImg.above && Math.abs(mImg.mid) < 40, `[${label}] real delayed lazy embed image above target keeps it centered`, mImg);
      }

      await p.eval(`location.hash = ${JSON.stringify(`#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(detachedTall.id)}`)}`);
      await waitSettled(detachedTall.id);
      const mTall = await measureTarget(detachedTall.id);
      const tallOk = mTall.elH > mTall.ch - 24 ? mTall.topRel >= 0 && mTall.topRel <= 32 : Math.abs(mTall.mid) < 40;
      check(!mTall.missing && !mTall.below && !mTall.above && tallOk, `[${label}] tall message top-aligns when taller than viewport and centers otherwise`, mTall);
    }

    // 2. Detached quote jump + bottom-edge detached jump (`loadNewer` at scrollTop ~ 0) on tall desktop (2560x1440).
    await p.size(2560, 1440, false);
    await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
    await p.until(`[...document.querySelectorAll('.timeline-scroll .msg')].some((m) => m.textContent.includes(${JSON.stringify(qDetachedText)}) && m.querySelector('.reply-quote'))`, 10000);
    await p.eval(`([...document.querySelectorAll('.timeline-scroll .msg')].find((m) => m.textContent.includes(${JSON.stringify(qDetachedText)})).querySelector('.reply-quote')).click()`);
    await p.until(`document.getElementById(${JSON.stringify('m-' + detachedShort.id)})?.classList.contains('flash')`, 10000);
    await waitSettled(detachedShort.id);
    const mDetQuote = await measureTarget(detachedShort.id);
    check(!mDetQuote.missing && !mDetQuote.below && !mDetQuote.above && Math.abs(mDetQuote.mid) < 40, '[2560x1440] detached quote jump stays mounted and centered after loadNewer', mDetQuote);

    // Jump to the bottom edge of the detached window (forces loadNewer from near scrollTop = 0).
    await p.eval(`location.hash = ${JSON.stringify(`#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(detachedEdgeBottom.id)}`)}`);
    await waitSettled(detachedEdgeBottom.id);
    const mDetEdge = await measureTarget(detachedEdgeBottom.id);
    check(!mDetEdge.missing && !mDetEdge.below && !mDetEdge.above && Math.abs(mDetEdge.mid) < 40, '[2560x1440] jump to bottom edge of detached window stays mounted and centered through loadNewer', mDetEdge);

    // 3. Rapid consecutive quote clicks, real wheel interruption, in-memory pill preservation, Details toggle & resize.
    await p.size(1920, 1080, false);
    await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
    await p.until(`[...document.querySelectorAll('.timeline-scroll .msg')].some((m) => m.textContent.includes(${JSON.stringify(qMidText)}) && m.querySelector('.reply-quote'))`, 10000);
    await p.eval(`(() => {
      const q1 = [...document.querySelectorAll('.timeline-scroll .msg')].find((m) => m.textContent.includes(${JSON.stringify(qOldText)})).querySelector('.reply-quote');
      const q2 = [...document.querySelectorAll('.timeline-scroll .msg')].find((m) => m.textContent.includes(${JSON.stringify(qMidText)})).querySelector('.reply-quote');
      q1.click();
      requestAnimationFrame(() => q2.click());
    })()`);
    await p.until(`document.getElementById(${JSON.stringify('m-' + inMemMid.id)})?.classList.contains('flash')`, 10000);
    await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const mRapid = await measureTarget(inMemMid.id);
    check(!mRapid.missing && Math.abs(mRapid.mid) < 40, 'rapid consecutive quote clicks land cleanly on the second target', mRapid);

    // In-memory route jump keeps Jump to latest pill visible, survives Details toggle & viewport resize, and cancels on real mouseWheel.
    await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
    await p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 20 && window.__tlFetches === 0`, 10000);
    await p.eval(`location.hash = ${JSON.stringify(`#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(inMemOld.id)}`)}`);
    await waitSettled(inMemOld.id);
    const mInMem = await measureTarget(inMemOld.id);
    check(!mInMem.missing && Math.abs(mInMem.mid) < 40 && mInMem.pill, 'in-memory route jump centers target and keeps Jump to latest pill visible', mInMem);

    // Toggle Details panel and shrink viewport height while jumpHold is active -> target stays centered.
    await p.eval(`document.querySelector('button[data-track="details"]')?.click()`);
    await p.size(1920, 620, false);
    await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const mResized = await measureTarget(inMemOld.id);
    check(!mResized.missing && !mResized.below && !mResized.above && Math.abs(mResized.mid) < 40, 'Details toggle and viewport resize right after jump keep target centered', mResized);
    await p.eval(`document.querySelector('button[data-track="details"]')?.click()`);
    await p.size(1920, 1080, false);

    // Real CDP mouseWheel cancels jumpHold immediately so subsequent growth above does not snap back.
    await p.eval(`location.hash = ${JSON.stringify(`#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(detachedShort.id)}`)}`);
    await waitSettled(detachedShort.id);
    const scrollerPt = await p.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('.timeline-scroll').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await p.eval(`window.__wheeled = false; document.querySelector('.timeline-scroll').addEventListener('scroll', () => { window.__wheeled = true; }, { once: true });`);
    await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: scrollerPt.x, y: scrollerPt.y, deltaX: 0, deltaY: -450 });
    await p.until(`window.__wheeled === true`, 5000);
    const afterWheelGrow = await p.eval<{ mid: number }>(`new Promise((r) => {
      const el = document.getElementById(${JSON.stringify('m-' + detachedShort.id)});
      let prev = el.previousElementSibling;
      for (let skipped = 0; prev && (!prev.classList.contains('msg') || skipped < 2); prev = prev.previousElementSibling) {
        if (prev.classList.contains('msg')) skipped++;
      }
      const d = Object.assign(document.createElement('div'), { className: 'scroll-check-growth' });
      d.style.height = '240px';
      (prev?.querySelector('.msg-main') ?? el.querySelector('.msg-main')).append(d);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const sb = document.querySelector('.timeline-scroll').getBoundingClientRect();
        const rb = el.getBoundingClientRect();
        r({ mid: Math.round((rb.top + rb.height / 2) - (sb.top + sb.height / 2)) });
        d.remove();
      }));
    })`);
    check(afterWheelGrow.mid > 150, 'real mouseWheel cancels jumpHold and does not snap back on later growth', afterWheelGrow);

    // 4. Cross-chat jump from scrolled-up Inline Elsewhere DM + Desktop Split-Search sidebar jumps.
    const { boot: freshBoot } = await loadScenarios(hub);
    let ewConvId: string | null = null;
    for (const c of freshBoot.conversations.filter((x) => x.shape === 'direct' && x.peerPersonId)) {
      const res = await fetch(`${hub}/api/chats/person:${c.peerPersonId}/messages?limit=60`).then((r) => r.json()).catch(() => null);
      const msgs = (res?.messages ?? []) as { ts: number }[];
      const firstTs = msgs[0]?.ts ?? 0;
      const inRangeEw = ((res?.elsewhere ?? []) as { placeKind: string; ts: number }[]).filter(
        (e) => e.placeKind === 'conversation' && (!res?.hasMore || e.ts >= firstTs),
      );
      if (inRangeEw.length && msgs.length >= 20) {
        ewConvId = c.id;
        break;
      }
      if (!ewConvId && inRangeEw.length && msgs.length > 0) ewConvId = c.id;
    }
    check(!!ewConvId, 'demo hub has a direct chat with inline elsewhere activity', ewConvId);
    if (ewConvId) {
      await freshGoto(`${hub}/#/c/${encodeURIComponent(ewConvId)}`);
      await p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 0 && window.__tlFetches === 0`, 15000);
      await p.until(`document.querySelectorAll('.ew-go-btn, [data-track="elsewhere rollup"]').length > 0`, 10000);
      await p.eval(`(() => {
        if (!document.querySelector('.ew-go-btn')) {
          document.querySelector('[data-track="elsewhere rollup"]')?.click();
        }
      })()`);
      await p.until(`document.querySelectorAll('.ew-go-btn, [data-track="elsewhere bucket"]').length > 0`, 5000);
      await p.eval(`(() => {
        if (!document.querySelector('.ew-go-btn')) {
          const buckets = document.querySelectorAll('[data-track="elsewhere bucket"]');
          buckets[buckets.length - 1]?.click();
        }
      })()`);
      await p.until(`document.querySelectorAll('.ew-go-btn').length > 0`, 5000);
      await p.eval(`(() => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = -Math.min(400, Math.max(0, s.scrollHeight - s.clientHeight)); s.dispatchEvent(new Event('scroll')); })()`);
      await p.eval(`document.querySelector('.ew-go-btn').click()`);
      await p.until(`location.hash.includes('?m=')`, 8000);
      const ewMsgId = await p.eval<string>(`decodeURIComponent(location.hash.slice(location.hash.indexOf('?m=') + 3).split('&')[0])`);
      await waitSettled(ewMsgId);
      const mEw = await measureTarget(ewMsgId);
      check(!mEw.missing && !mEw.below && !mEw.above, 'Inline Elsewhere jump from scrolled-up DM lands with target visible', mEw);
    }

    await p.size(1440, 900, false);
    await freshGoto(`${hub}/#/search?q=${encodeURIComponent(searchMarker)}`);
    await p.until(`document.querySelectorAll('.search-hit').length >= 2`, 10000);
    const hitIds = await p.eval<string[]>(`[...document.querySelectorAll('.search-hit')].slice(0, 2).map((b) => b.dataset.hit)`);
    for (let idx = 0; idx < hitIds.length; idx++) {
      const hid = hitIds[idx];
      await p.eval(`document.querySelector('.search-hit[data-hit=' + ${JSON.stringify(JSON.stringify(hid))} + ']').click()`);
      await waitSettled(hid);
      const mHit = await measureTarget(hid);
      check(!mHit.missing && !mHit.below && !mHit.above && Math.abs(mHit.mid) < 40, `split-search click #${idx + 1} centers target message`, mHit);
    }

    // 5. Real absorbed photo `.pic-anchor` jump on a short/wide viewport (1280x420) centers its actual tile instead of pushing it below.
    // Send 3 consecutive photo-only messages (1x1 PNG) followed by filler messages so the middle photo is absorbed into a .pics run.
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const sendPhoto = async (name: string) => {
      const up = await fetch(`${hub}/api/uploads`, {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-file-name': name, origin: hub },
        body: tinyPng,
      }).then((r) => r.json());
      const res = await fetch(`${hub}/api/conversations/${chat.id}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: hub },
        body: JSON.stringify({ body: '', attachments: [up.id] }),
      });
      if (!res.ok) throw new Error(`photo send failed: ${res.status}`);
    };
    await sendPhoto('run-a.png');
    await sendPhoto('run-b.png');
    await sendPhoto('run-c.png');
    for (let k = 0; k < 15; k++) await sayAs(`after photo run #${k}`);
    const latestWithPics = await fetch(`${hub}/api/conversations/${chat.id}/messages?limit=30`).then((r) => r.json());
    const photoMsgs = (latestWithPics.messages as { id: string; attachments: { kind: string }[] }[]).filter((m) => m.attachments?.some((a) => a.kind === 'image'));
    const absorbedPhoto = photoMsgs.length >= 2 ? photoMsgs[photoMsgs.length - 2] : null;
    if (absorbedPhoto) {
      await p.size(1280, 420, false);
      await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(absorbedPhoto.id)}`);
      await waitSettled(absorbedPhoto.id);
      const mPic = await p.eval<{ hasAnchor: boolean; hasTile: boolean; below: boolean; above: boolean; mid: number }>(`(() => {
        const s = document.querySelector('.timeline-scroll');
        const sb = s.getBoundingClientRect();
        const anchor = document.getElementById(${JSON.stringify('m-' + absorbedPhoto.id)});
        const tile = anchor?.parentElement?.querySelector('[data-msg=' + ${JSON.stringify(JSON.stringify(absorbedPhoto.id))} + ']');
        const el = tile ?? anchor;
        const rb = el.getBoundingClientRect();
        return {
          hasAnchor: !!anchor?.classList.contains('pic-anchor'),
          hasTile: !!tile,
          below: rb.top >= sb.bottom - 1,
          above: rb.bottom <= sb.top + 1,
          mid: Math.round((rb.top + rb.height / 2) - (sb.top + sb.height / 2)),
        };
      })()`);
      check(mPic.hasAnchor && mPic.hasTile && !mPic.below && !mPic.above && Math.abs(mPic.mid) < 40, '[1280x420] jump to absorbed photo (.pic-anchor) centers its tile', mPic);
    }

    // 6. Virtualized timeline (>400 items): scroll up until TimelineWindow activates spacers, then jump down, up, mid, and via quote.
    await p.size(1920, 1080, false);
    await freshGoto(`${hub}/#/c/${encodeURIComponent(chat.id)}`);
    await p.until(`document.querySelectorAll('.timeline-scroll .msg').length > 20`, 10000);
    for (let step = 0; step < 30; step++) {
      const spacers = await p.eval<number>(`(() => {
        const s = document.querySelector('.timeline-scroll');
        s.scrollTop = -(s.scrollHeight - s.clientHeight);
        s.dispatchEvent(new Event('scroll'));
        return s.querySelectorAll('.timeline-inner > div[aria-hidden="true"]').length;
      })()`);
      if (spacers >= 2) break;
      await p.until(`window.__tlFetches === 0`, 10000);
      await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    }
    const vSpacers = await p.eval<number>(`document.querySelectorAll('.timeline-inner > div[aria-hidden="true"]').length`);
    check(vSpacers >= 2, 'TimelineWindow virtualization activated (>400 items)', { spacers: vSpacers });

    for (const [name, tid] of [
      ['virtualized route jump down to near', inMemNear.id],
      ['virtualized route jump up to old', virtualOld.id],
      ['virtualized route jump down to mid', virtualMid.id],
    ] as const) {
      await p.eval(`location.hash = ${JSON.stringify(`#/c/${encodeURIComponent(chat.id)}?m=${encodeURIComponent(tid)}`)}`);
      await waitSettled(tid);
      const mv = await measureTarget(tid);
      check(!mv.missing && !mv.below && !mv.above && Math.abs(mv.mid) < 40 && mv.spacers >= 2, name, mv);
    }

    // Quote click inside virtualized timeline from bottom back up to detachedShort (virtualized out).
    await p.eval(`(() => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = 0; s.dispatchEvent(new Event('scroll')); })()`);
    await p.until(`[...document.querySelectorAll('.timeline-scroll .msg')].some((m) => m.textContent.includes(${JSON.stringify(qDetachedText)}) && m.querySelector('.reply-quote'))`, 10000);
    await p.eval(`([...document.querySelectorAll('.timeline-scroll .msg')].find((m) => m.textContent.includes(${JSON.stringify(qDetachedText)})).querySelector('.reply-quote')).click()`);
    await p.until(`document.getElementById(${JSON.stringify('m-' + detachedShort.id)})?.classList.contains('flash')`, 10000);
    await waitSettled(detachedShort.id);
    const mvq = await measureTarget(detachedShort.id);
    check(!mvq.missing && !mvq.below && !mvq.above && Math.abs(mvq.mid) < 40, 'virtualized quote click brings off-window target to center', mvq);
  } finally {
    imgServer.stop(true);
  }

  if (p.errors.length) check(false, 'no page errors', p.errors);
} finally {
  await b.close();
  await own?.stop();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
