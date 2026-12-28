/** Same chat, different input and window sizes. Check the built styles and the actual controls together. */
import { strict as assert } from 'node:assert';
import type * as P from '@dither-chat/protocol';
import { launch } from './browser.ts';
import { startDemoHub, until } from './demo-harness.ts';

const hub = await startDemoHub();
const { page, close } = await launch();

async function click(selector: string) {
  const button = `document.querySelector(${JSON.stringify(selector)})`;
  const point = `(() => {
    const el = ${button}, r = el?.getBoundingClientRect();
    if (!r?.width) return null;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) && { x, y };
  })()`;
  const pos = await until(() => page.eval<{ x: number; y: number } | null | false>(point), `clickable ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, ...pos, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
}

try {
  const { conversations } = await hub.json<{ conversations: P.ConversationView[] }>('/api/bootstrap');
  const dm = conversations.find((c) => c.shape === 'direct' && c.network === 'discord')!;
  await page.size(1440, 900);
  await page.goto(`${hub.url}/#/inbox/c/${dm.id}`);
  await page.until("document.activeElement?.matches('.composer textarea')", 20000);
  await page.send('Input.insertText', { text: 'unfinished draft' });
  const draft = "document.querySelector('.composer textarea')?.value === 'unfinished draft'";
  await page.until(draft);
  await page.eval('window.originalBox = document.activeElement');

  for (const width of [820, 720, 640]) {
    await page.size(width, 900);
    await page.until(`document.querySelector('.center')?.offsetWidth >= ${width === 640 ? 348 : 380} &&
      document.querySelector('.center').getBoundingClientRect().right === innerWidth`);
    assert(await page.eval(`document.querySelector('.titlebar')?.offsetHeight > 0 &&
      document.querySelector('.sidebar')?.offsetWidth >= 220 && document.querySelector('.pane-edge-sidebar') &&
      document.querySelector('.composer .send-split') && !document.querySelector('.tabbar') &&
      window.originalBox === document.activeElement && ${draft}`), `desktop at ${width}px`);
  }
  await click('.composer-emoji');
  await page.until("!!document.querySelector('.ep-layer > .emoji-picker')");
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', windowsVirtualKeyCode: 27 });
  await page.until("!document.querySelector('.emoji-picker') && !history.state?.layer");

  await page.size(390, 844);
  await click('.tb-list');
  await page.until("document.querySelector('.sidebar')?.offsetWidth > 0 && document.querySelector('.center')?.inert");
  await click('.tb-list');
  await page.until(draft);
  assert(await page.eval("!!document.querySelector('.composer .send-split') && !document.querySelector('.tabbar')"));

  // Change only the pointer, rotate the phone, then give a touch tablet room for both panes.
  for (const [width, height] of [[390, 844], [844, 390]]) {
    await page.size(width, height, true);
    await page.until(`document.querySelector('.composer-row')?.offsetWidth > 0 && document.querySelector('.center')?.offsetWidth === ${width}`);
    if (width === 390) {
      // The card should reveal the entire list surface, without making space for the tabs on release.
      const geometry = `['.rail', '.sidebar', '.rail-sort', '.tabbar'].map(selector => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return [x, y, width, height];
      })`;
      await page.until("!!document.querySelector('.rest-open .tabbar[inert]')");
      const covered = await page.eval(geometry);
      const touch = (type: string, x?: number) => page.send('Input.dispatchTouchEvent', {
        type, touchPoints: x === undefined ? [] : [{ x, y: 400 }],
      });
      await touch('touchStart', 40);
      await touch('touchMove', 100);
      await touch('touchMove', 330);
      await page.until("document.querySelector('.center').getBoundingClientRect().left > 200");
      assert.deepEqual(await page.eval(geometry), covered);
      await touch('touchEnd');
      await page.until("!!document.querySelector('.rest-peek .tabbar:not([inert])') && !document.querySelector('.center').getAnimations().length");
      assert.deepEqual(await page.eval(geometry), covered);
      assert(await page.eval(`[...document.querySelectorAll('.tab')].every(t => {
        const r = t.getBoundingClientRect();
        return r.height && t.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })`));
      await touch('touchStart', 360);
      await touch('touchEnd');
      await page.until("!!document.querySelector('.rest-open') && !document.querySelector('.center').getAnimations().length");
    }
    assert(await page.eval(`!!document.querySelector('.tabbar') && !document.querySelector('.titlebar,.pane-edge') &&
      document.documentElement.scrollWidth === innerWidth && ${draft}`));
  }
  await page.size(1024, 820, true);
  await page.until("document.querySelector('.titlebar')?.offsetHeight > 0 && !!document.querySelector('.pane-edge-sidebar')");
  assert(await page.eval("document.querySelector('.composer textarea')?.enterKeyHint === 'enter'"));
  // The Settings list links to sections within the same route. Choosing one must reveal the page.
  await page.size(390, 844);
  await page.goto(`${hub.url}/#/settings`);
  await page.until("!!document.querySelector('.settings-scroll')");
  await click('.tb-list');
  await click('.settings-side [data-section="set-adversarial"]');
  await page.until(`!document.querySelector('.center').inert &&
    document.querySelector('.settings-nav-item.active')?.dataset.section === 'set-adversarial' &&
    document.getElementById('set-adversarial').getBoundingClientRect().top < innerHeight`);

  // Hold the search open so both the spinner and Clear have to fit at the minimum sidebar width.
  await page.size(640, 900);
  await page.goto(`${hub.url}/#/search?q=`);
  await click('.search-sidebar .search-main input');
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/search?q=pizza*' }] });
  await page.send('Input.insertText', { text: 'pizza' });
  await page.until("!!document.querySelector('.search-sidebar .search-spin')");
  assert(await page.eval(`(() => {
    const box = document.querySelector('.search-main');
    return box.scrollWidth <= box.clientWidth;
  })()`), 'the busy search box fits its controls');
  await click('.search-main .search-clear');
  await page.until("document.querySelector('.search-main input')?.value === '' && !document.querySelector('.search-spin')");
  await page.send('Fetch.disable');
  console.log('Desktop, single-pane desktop, phone rotation and wide touch layout passed');
} finally {
  await close();
  await hub.stop();
}
