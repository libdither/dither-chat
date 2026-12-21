/**
 * Long-press and right-click in a real timeline. Use touch input for scrolling: scrollIntoView would
 * reach even rows clipped by overflow:hidden. Run with bun scripts/verify-context-menus.ts [--web <dist>].
 */
import { strict as assert } from 'node:assert';
import type * as P from '@dither-chat/protocol';
import { launch } from './browser.ts';
import { startDemoHub, until } from './demo-harness.ts';

const hub = await startDemoHub();
const { page, close } = await launch();
const touch = (type: string, x?: number, y?: number) =>
  page.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y, id: 1 }] });
const key = async (key: string, windowsVirtualKeyCode: number) => {
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode });
};
const dismiss = async () => {
  await key('Escape', 27);
  await page.until(`!document.querySelector('.cm,.cm-sheet') && !history.state?.layer`);
};
const point = async (selector: string) => {
  const el = `document.querySelector(${JSON.stringify(selector)})`;
  // A route change can slide the timeline under the pointer. Wait for the target and its layout.
  await page.until(`!!${el}?.getClientRects().length && !document.getAnimations().some(a =>
    a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)`);
  await page.eval(`document.fonts.ready.then(() => {
    ${el}.scrollIntoView({ block: 'center', behavior: 'instant' });
    return new Promise(resolve => requestAnimationFrame(() => resolve(true)));
  })`);
  // A wrapped link's bounding box can have empty space at its centre. Aim inside the first line.
  const at = `(() => {
    const e = ${el}, r = e?.getClientRects()[0];
    if (!r) return null;
    const x = r.x + Math.min(20, r.width / 2), y = r.y + Math.min(9, r.height / 2);
    return e.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`;
  return until(() => page.eval<{ x: number; y: number } | false | null>(at), `hit target ${selector}`);
};

try {
  const boot = await hub.json<P.Bootstrap>('/api/bootstrap');
  assert(boot.accounts.every((a) => a.demo));
  const chat = boot.conversations.find((c) => c.network === 'discord' && c.name === 'general' && c.vantages.length === 2)!;
  const url = 'https://example.org/garden/planting-guide?season=spring&region=north';
  const author = boot.identities.find((i) => i.network === chat.network && !boot.accounts.some((a) => a.selfIdentityId === i.id))!;
  const account = chat.vantages[0].accountId;
  const result = await hub.json(`/api/accounts/${account}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'say', args: { conversation: chat.nativeId, author: author.nativeId, body: `Garden club: [calendar](${url}) and https://discord.gg/pixelart` } }),
  });
  assert(result.ok);
  const guide = await hub.json(`/api/accounts/${account}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'say', args: { conversation: chat.nativeId, author: author.nativeId, body: 'Garden club\nBring **gloves** and [example.net](https://example.org/guide) ||spoiler||' } }),
  });
  assert(guide.ok);
  const link = `.msg-body a[href="${url}"]`;
  const updates = encodeURIComponent('v:updates:*');
  const letter = await until(async () => {
    const { threads } = await hub.json<{ threads: P.MailThreadView[] }>(`/api/mail/threads?list=${updates}&limit=100`);
    return threads.find((t) => t.subject.startsWith('Autumn at the library:'));
  }, 'demo letter with a mismatched link');

  for (const phone of [true, false]) {
    await page.goto('about:blank');
    await page.size(phone ? 390 : 1440, phone ? 844 : 900, phone);
    await page.goto(`${hub.url}/#/s/${chat.spaceIds[0]}/c/${chat.id}`);
    await page.until(`performance.getEntriesByName('dither:fresh').length && !!document.querySelector('${link}')`, 20000);
    await page.eval(`Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => { window.copied = text } })`);
    const menu = phone ? '.cm-sheet' : '.cm:not(.cm-unplaced)';
    const open = async (selector: string) => {
      const { x, y } = await point(selector);
      if (phone) await touch('touchStart', x, y);
      else {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'right', buttons: type === 'mousePressed' ? 2 : 0, clickCount: 1 });
      }
      await page.until(`!!document.querySelector('${menu}')`);
      // Lift after the sheet has covered the original target. Its buttons must ignore this release.
      await page.until(`document.querySelector('${menu}')?.getAnimations().length === 0`);
      if (phone) await touch('touchEnd');
      assert(await page.eval(`[...document.querySelectorAll('.cm, .cm-sheet, .cm-sheet-scroll, .cm-target')].every(el => el.scrollWidth <= el.clientWidth)`), selector);
    };

    const labels = () => page.eval<string[]>(`[...document.querySelectorAll('${menu} .cm-text')].map(el => el.textContent)`);
    const tap = async (selector: string) => {
      const { x, y } = await point(selector);
      if (phone) {
        await touch('touchStart', x, y);
        await touch('touchEnd');
      } else {
        for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
    };
    const body = '.msg-body:has(a[href="https://example.org/guide"])';
    await open(body);
    assert.equal(await page.eval(`document.querySelector('.cm-domain')?.getAttribute('aria-expanded')`), 'false');
    assert.equal(await page.eval(`document.querySelector('.cm-link-warning')?.textContent`), 'The text says example.net. This link goes to example.org.');
    assert.equal(await page.eval(`document.querySelectorAll('.cm-tile,.cm-phone-tile').length`), 8);
    await tap('.cm-domain');
    await page.until(`document.querySelector('.cm-target')?.textContent === 'https://example.org/guide'`);
    await tap('.cm-domain');
    await page.until(`!document.querySelector('.cm-target') && !!document.querySelector('.cm-link-warning')`);
    if (phone) {
      await tap('.cm-sheet [data-track="select text"]');
      const field = '.cm-selection textarea';
      await page.until(`!!document.querySelector('${field}')?.readOnly`);
      assert.equal(await page.eval(`document.querySelector('${field}').value`), 'Garden club\nBring gloves and example.net [spoiler]');
      await tap(field);
      await page.until(`!!document.querySelector('.cm-selection [data-track="copy selection"]:enabled')`);
      assert.equal(await page.eval(`window.getSelection().toString()`), 'Garden');
      const at = await point(field);
      await touch('touchStart', at.x, at.y + 32);
      await touch('touchEnd');
      await page.until(`window.getSelection().toString() === 'Garden club\\nBring'`);
      // Adjust the native selection across a line break. The app button must copy just that range.
      await page.eval(`document.querySelector('${field}').setSelectionRange(7, 17)`);
      await page.until(`window.getSelection().toString() === 'club\\nBring'`);
      await tap('.cm-selection [data-track="copy selection"]');
      await page.until(`window.copied === 'club\\nBring' && !document.querySelector('.cm-sheet') && !history.state?.layer`);
    } else {
      await key('c', 67);
      await page.until(`window.copied === 'Garden club Bring gloves and example.net [spoiler]' && !document.querySelector('.cm') && !history.state?.layer`);
    }

    for (const selector of [link, '.msg-body a[href="https://discord.gg/pixelart"]', 'a.embed-title[href="https://example.com/dither/routing"]']) {
      await open(selector);
      assert(await page.eval(`document.querySelector('.cm-target')?.textContent === document.querySelector('${selector}').href`), selector);
      const invite = selector.includes('discord.gg');
      const actions = await page.eval<string[]>(`[...document.querySelectorAll('.cm-link-actions .cm-text')].map(el => el.textContent)`);
      assert.deepEqual(actions, [...(invite ? ['Preview Invite', 'Open in Browser'] : ['Open Link']), 'Copy Link']);
      assert((await labels()).includes('Reply'));
      if (selector === link) {
        if (phone) await tap('.cm-link-actions button:last-child');
        else await key('c', 67);
        await page.until(`window.copied === '${url}' && !document.querySelector('.cm,.cm-sheet') && !history.state?.layer`);
      } else await dismiss();
    }

    if (!phone) await page.size(1280, 500);
    await open(link);
    if (phone) {
      await tap('.cm-sheet [data-track="more actions"]');
      await page.until(`!!document.querySelector('.cm-sheet-back')`);
      assert((await labels()).includes('Show in Discord'));
      assert((await labels()).includes('Copy Message Link'));
      await touch('touchStart', 172, 720);
      for (let y = 680; y > 100; y -= 40) await touch('touchMove', 172, y);
      await touch('touchEnd');
      await page.until(`document.querySelector('.sheet-action:last-child').getBoundingClientRect().bottom <= innerHeight`);
      const back = await page.eval<number>(`document.querySelector('.cm-sheet-back').getBoundingClientRect().top`);
      assert(back >= 0 && back < 100);
      await touch('touchStart', 40, back + 20);
      await touch('touchEnd');
      await page.until(`!!document.querySelector('.cm-target') && !document.querySelector('.cm-sheet-back')`);
      await dismiss();
    } else {
      await key('m', 77);
      await page.until(`!!document.querySelector('.cm-palette [data-track="show in client"]')`);
      assert((await labels()).includes('Show in Discord'));
      assert((await labels()).includes('Copy Message Link'));
      await key('End', 35);
      await page.until(`document.querySelector('.cm-grid .cm-item:last-child.active')?.getBoundingClientRect().bottom <= document.querySelector('.cm-foot').getBoundingClientRect().top`);
      await key('Home', 36);
      await page.until(`document.querySelector('.cm-domain.active')?.getBoundingClientRect().top >= document.querySelector('.cm').getBoundingClientRect().top`);
      await key('Escape', 27);
      await page.until(`!document.querySelector('.cm-palette [data-track="show in client"]')`);
      await key('m', 77);
      await key('c', 67);
      await page.until(`window.copied === 'Garden club: calendar and https://discord.gg/pixelart' && !document.querySelector('.cm') && !history.state?.layer`);
      await page.size(1440, 900);
    }
    for (const [name, selector, file, action] of [
      ['Family', 'a[data-att]', 'garden.jpg', 'Open Image'],
      ['Housemates', '.att-file[data-att]', 'rent-split.xlsx', 'Save File'],
      ['Allotment', '.voice-msg[data-att]', 'voice-message.webm', 'Open Audio'],
      ['Allotment', '.att-gif[data-att],.vp[data-att]', 'digging.webm', 'Open Video'],
      ['Allotment', 'img.embed-image', null, 'Open Image'],
    ] as const) {
      const room = boot.conversations.find((c) => c.name === name)!;
      await page.eval(`location.hash = '#/inbox/c/${room.id}'`);
      await open(selector);
      assert.equal(await page.eval(`document.querySelector('.cm-target')?.textContent ?? null`), file);
      const actions = await labels();
      assert.equal(actions[0], action);
      assert.equal(actions.at(-1), 'Message actions');
      assert(!actions.includes('Add Reaction'));
      await dismiss();
    }
    await page.eval(`location.hash = '#/inbox/c/${encodeURIComponent(letter.id)}?mail=${updates}'`);
    await open('.mail-words a[href="https://library-events.example/rsvp"]');
    assert.equal(await page.eval(`document.querySelector('.mail-link-ask')?.textContent`), 'The link shows library.example but goes to library-events.example');
    assert.deepEqual(await labels(), ['Open library-events.example', 'Copy the link', 'Message actions']);
    await dismiss();
    console.log(`ok  ${phone ? 'phone' : 'laptop'} link targets, copy, message actions, scrolling, attachments and mail warning`);
  }
  assert.deepEqual(page.errors, []);
} finally {
  await close();
  await hub.stop();
}
