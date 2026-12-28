/**
 * The emoji picker draws only the rows near view (docs/reactions.md "Only the rows near view"), and nothing about it
 * shows: against a demo hub of its own, on a computer and a phone.
 *
 *   bun scripts/verify-emoji.ts [--web <built dist>]
 *
 * Checks: it never holds more than a part of the emoji, from the click that opens it on; scrolling through draws every
 * one of them, and no frame shows an empty row, a screen or several at a time, or in a fast scroll; the rail jumps to
 * each category, drawn at once, and the categories never move; the focused emoji stays through a jump and a change of
 * width, and Tab goes on from it one by one; folding, searching and picking (by mouse, Enter, Shift) work.
 */
import { strict as assert } from 'node:assert';
import type * as P from '@dither-chat/protocol';
import { launch } from './browser.ts';
import { startDemoHub } from './demo-harness.ts';

/** The most buttons it may hold at once, of about 1,900. */
const MOST = 450;

const hub = await startDemoHub();
const { page, close } = await launch();

const key = async (k: string, code: number, modifiers = 0, text?: string) => {
  await page.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code: k, windowsVirtualKeyCode: code, modifiers, text });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: code, modifiers });
};
const tab = (back = false) => key('Tab', 9, back ? 8 : 0);
const enter = () => key('Enter', 13, 0, '\r');

/** In the page: `ve`, what the checks below read. */
const tools = `window.ve || (() => {
  const all = (s) => [...document.querySelectorAll('.emoji-picker ' + s)];
  const ve = window.ve = {
    most: 0,
    scroller: () => document.querySelector('.emoji-picker .ep-scroll'),
    count: () => all('.ep-emoji').length,
    /** Points in view that show the room of a row not drawn. */
    blanks() {
      const el = ve.scroller(), r = el.getBoundingClientRect(), out = [];
      for (let y = r.top + 3; y < r.bottom; y += 12) for (let x = r.left + 20; x < r.right - 24; x += 24) {
        const hit = document.elementFromPoint(x, y);
        if (hit?.parentElement?.classList.contains('ep-grid') && !hit.classList.contains('ep-emoji')) out.push([x, y]);
      }
      return out.length;
    },
    tops: () => all('.ep-section').map((s) => s.offsetTop),
    focused: () => Number(document.activeElement?.dataset?.i ?? -1),
    label: () => document.activeElement?.getAttribute('aria-label'),
    /** To \`top\`, and on when the page has answered the scroll: in the frame it is shown in. */
    async to(top) {
      const el = ve.scroller(), was = el.scrollTop;
      const heard = new Promise((res) => el.addEventListener('scroll', res, { once: true }));
      el.scrollTop = top;
      if (el.scrollTop !== was) await heard;
      return el.scrollTop;
    },
    /** From one end to the other by \`step\`: the emoji drawn on the way, and the empty points seen. */
    async walk(step) {
      const el = ve.scroller(), seen = new Set(), end = el.scrollHeight - el.clientHeight;
      let blank = 0;
      const down = step > 0;
      for (let at = down ? 0 : end; ; at += step) {
        at = Math.max(0, Math.min(end, at));
        await ve.to(at);
        blank += ve.blanks();
        for (const b of all('.ep-emoji')) seen.add(Number(b.dataset.i));
        if (at === (down ? end : 0)) break;
      }
      return { blank, seen: seen.size, last: Math.max(...seen), height: el.scrollHeight };
    },
    async jumps() {
      const bad = [];
      for (const b of all('.ep-rail-btn')) {
        b.click();
        await new Promise((res) => requestAnimationFrame(res));
        const el = ve.scroller(), s = all('.ep-section').find((x) => x.querySelector('h4').textContent === b.title);
        const at = Math.abs(s.offsetTop - el.scrollTop) <= 1 || el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        if (!at || ve.blanks() || !b.classList.contains('on')) bad.push({ title: b.title, at, blanks: ve.blanks(), marked: b.className });
      }
      return bad;
    },
  };
  new MutationObserver(() => (ve.most = Math.max(ve.most, ve.count()))).observe(document.body, { childList: true, subtree: true });
})()`;
const whole = `!!document.querySelector('.emoji-picker [data-sec="flags"]') && ve.count() > 0`;
const open = async (selector: string) => {
  await page.until(`!!document.querySelector(${JSON.stringify(selector)})`, 60000);
  await page.eval(tools);
  await page.eval(`(ve.most = 0, document.querySelector(${JSON.stringify(selector)}).click())`);
  await page.until(whole, 20000);
};
/** Every custom emoji group the chat allows is in: they come by a request of their own, and push the rest down. */
const settled = async (id: string) => {
  const { custom } = await hub.json<P.ReactionContext>(`/api/conversations/${id}/reaction-context`);
  const groups = custom.filter((g) => g.emoji.length).length;
  await page.until(`document.querySelectorAll('.emoji-picker [data-sec^="custom:"]').length === ${groups}`, 20000);
};
const closed = `!document.querySelector('.emoji-picker')`;
const draft = `document.querySelector('.composer textarea').value`;

/** What holds wherever the picker is drawn. Leaves it at the top. */
async function grid(where: string) {
  const tops = await page.eval<number[]>('ve.tops()');
  for (const step of [250, 1500, -1500, 6000]) {
    const w = await page.eval<{ blank: number; seen: number; last: number }>(`ve.walk(${step})`);
    assert.equal(w.blank, 0, `${where}: empty rows in view, ${step} px at a time`);
    if (step === 250) {
      assert(w.last > 1800, `${where}: ${w.last + 1} emoji`);
      assert.equal(w.seen, w.last + 1, `${where}: scrolling through draws every emoji`);
    }
  }
  assert.deepEqual(await page.eval('ve.jumps()'), [], `${where}: the rail's jumps`);
  assert.deepEqual(await page.eval('ve.tops()'), tops, `${where}: the categories stay where they are`);
  const most = await page.eval<number>('ve.most');
  assert(most < MOST, `${where}: ${most} buttons at once`);
  await page.eval('ve.to(0)');
  console.log(`${where}: ${most} buttons at most`);
}

try {
  const { conversations } = await hub.json<{ conversations: P.ConversationView[] }>('/api/bootstrap');
  const dev = conversations.find((c) => c.network === 'discord' && c.name === 'dev')!;
  const dm = conversations.find((c) => c.network === 'discord' && c.shape === 'direct')!;

  // ------------------------------------------------------------------ a computer
  await page.size(1280, 860);
  await page.goto(`${hub.url}/#/c/${dev.id}`);
  await open('.composer .composer-emoji');
  await settled(dev.id);
  assert(await page.eval(`!!document.querySelector('.emoji-picker .ep-emoji[aria-label=":dither:"]')`), "the server's own emoji");
  await grid('computer');

  // The focus stays on its emoji when it is scrolled far away, and Tab goes on from there.
  await page.eval(`document.querySelector('.emoji-picker [data-sec="nature"] h4 button').focus()`);
  await tab();
  const start = await page.eval<number>('ve.focused()');
  assert(start > 0, 'Tab goes from a heading to its first emoji');
  const label = await page.eval('ve.label()');
  await page.eval(`document.querySelector('.ep-rail-btn[title="Flags"]').click()`);
  assert.equal(await page.eval('ve.label()'), label, 'the focus stays through a jump');
  await tab(true);
  assert.equal(await page.eval(`document.activeElement.closest('h4')?.parentElement.dataset.sec`), 'nature', 'Shift+Tab goes back to the heading');
  await tab(true);
  assert.equal(await page.eval('ve.focused()'), start - 1, '…and on to the last emoji of the category before');
  await tab();
  // Held down, further than is drawn beyond the view, and over the next heading (-1).
  await page.eval(`(ve.went = [], ve.scroller().addEventListener('focusin', () => ve.went.push(ve.focused())))`);
  await Promise.all(Array.from({ length: 160 }, () => tab()));
  await page.until('ve.went.length >= 160');
  const went = await page.eval<number[]>('ve.went');
  assert.deepEqual(went.filter((i) => i >= 0), Array.from({ length: 159 }, (_, i) => start + i), 'Tab goes one by one');
  assert.equal(await page.eval('ve.blanks()'), 0);
  // Out of the end of the grid and back in: the very last emoji.
  await page.eval(`ve.to(0)`);
  await page.eval(`(() => { const b = document.createElement('button'); b.id = 've-after'; document.querySelector('.emoji-picker').append(b); b.focus(); })()`);
  await tab(true);
  assert.equal(await page.eval(`document.activeElement.closest('.ep-section')?.dataset.sec`), 'flags', 'Shift+Tab comes in by the last category');
  assert.equal(await page.eval(`document.activeElement === [...document.querySelectorAll('.emoji-picker .ep-emoji')].at(-1) && ve.blanks()`), 0);
  await page.eval(`document.getElementById('ve-after').remove()`);

  // Folding.
  await page.eval('ve.to(0)');
  const people = `document.querySelector('.emoji-picker [data-sec="people"]')`;
  const tall = await page.eval<number>(`${people}.offsetHeight`);
  await page.eval(`${people}.querySelector('h4 button').click()`);
  await page.until(`${people}.classList.contains('collapsed')`);
  assert(await page.eval(`${people}.offsetHeight < 60 && !ve.blanks() && !!document.querySelector('[data-sec="nature"] .ep-emoji')`), 'a folded category lets the next one up');
  await page.eval(`${people}.querySelector('h4 button').click()`);
  await page.until(`!${people}.classList.contains('collapsed')`);
  assert.equal(await page.eval(`${people}.offsetHeight`), tall);

  // Searching, and back.
  await page.eval(`document.querySelector('.ep-search input').focus()`);
  await page.send('Input.insertText', { text: 'flag' });
  await page.until(`!document.querySelector('.ep-section') && ve.count() > 20`);
  await page.eval(`document.querySelector('.ep-clear').click()`);
  await page.until(whole);
  assert.equal(await page.eval('ve.blanks()'), 0);
  await page.eval(`document.querySelector('.ep-search input').focus()`);
  await page.send('Input.insertText', { text: 'joy' });
  await page.until(`!document.querySelector('.ep-section') && !!document.querySelector('.emoji-picker .ep-emoji[aria-label=":joy:"]')`);
  const first = await page.eval<string>(`document.querySelector('.emoji-picker .ep-emoji').textContent`);
  await enter();
  await page.until(`${closed} && ${draft}.includes(${JSON.stringify(first)})`);

  // Picks from the far end: with Shift it stays open, by Enter on the focused one it closes.
  await open('.composer .composer-emoji');
  await page.eval(`document.querySelector('.ep-rail-btn[title="Flags"]').click()`);
  const flag = `document.querySelector('[data-sec="flags"] .ep-emoji')`;
  const picked = await page.eval<string>(`${flag}.textContent`);
  await page.eval(`${flag}.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
  await page.until(`${draft}.includes(${JSON.stringify(picked)})`);
  assert.equal(await page.eval(closed), false);
  await page.eval(`${flag}.focus()`);
  await enter();
  await page.until(`${closed} && ${draft}.split(${JSON.stringify(picked)}).length === 3`);

  // ------------------------------------------------------------------ a phone
  await page.size(390, 844, true);
  await page.goto(`${hub.url}/#/inbox/c/${dm.id}`);
  await open('.app.phone .composer-row .composer-emoji');
  await settled(dm.id);
  await grid('phone');

  // A fast scroll by the browser's own input, watched in every frame it takes. (By wheel: a headless Chromium's
  // synthetic touch scrolls nothing in here.)
  const box = await page.eval<{ x: number; y: number }>(`(() => { const r = ve.scroller().getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await page.eval(`(() => {
    ve.fast = { moved: false, blank: 0, on: true };
    const f = () => { if (!ve.fast.on) return; if (ve.scroller().scrollTop > 0) ve.fast.moved = true; ve.fast.blank += ve.blanks(); requestAnimationFrame(f); };
    requestAnimationFrame(f);
  })()`);
  await page.send('Input.synthesizeScrollGesture', { ...box, yDistance: -4000, speed: 6000, gestureSourceType: 'mouse' });
  await page.until('ve.fast.moved');
  const fast = await page.eval<{ blank: number; top: number }>(`(ve.fast.on = false, { ...ve.fast, top: ve.scroller().scrollTop })`);
  assert(fast.top > 2000, `it went ${fast.top} px`);
  assert.equal(fast.blank, 0, 'empty rows in a fast scroll');

  // Narrower and wider: other columns, the same emoji focused, no holes.
  await page.eval('ve.to(0)');
  await page.eval(`[...document.querySelectorAll('[data-sec="people"] .ep-emoji')][20].focus()`);
  const kept = await page.eval('ve.label()');
  const cols = `getComputedStyle(document.querySelector('.ep-section > .ep-grid')).gridTemplateColumns.split(' ').length`;
  const before = await page.eval<number>(cols);
  await page.size(320, 844, true);
  await page.until(`${cols} < ${before}`);
  assert.equal(await page.eval('ve.label()'), kept, 'the focus stays through a change of width');
  await grid('narrow phone');
  assert.equal(await page.eval('ve.label()'), kept);
  await page.size(390, 844, true);
  await page.until(`${cols} === ${before}`);
  assert.equal(await page.eval('ve.blanks()'), 0);

  assert.deepEqual(page.errors.filter((e) => !/WebSocket connection|Failed to load resource/.test(e)), []);
  console.log('The emoji grid draws what is near view, and all of it can be reached');
} finally {
  await close();
  await hub.stop();
}
