/**
 * Back, everywhere (docs/desktop.md "Escape and back"), against a demo hub in headless Chromium: every kind of page
 * goes back where it came from by Escape and by the browser's back; every kind of layer (a sheet, menu, dialog,
 * picker or viewer) closes by Escape and by back without moving the page under it, and leaves no history entry
 * behind, so the next back goes on to the page before; the lists Escape has nowhere to go from stay put; and Escape in
 * a half-written message leaves the page alone. Then on a phone: back from each kind of page leaves it.
 *
 * The tables below name what each case covers: `view:` a route view (routes.ts), `file:` a component that opens a
 * layer (phone.ts pushLayer / useLayer). scripts/check-escape.ts fails when a view or such a file is in neither these
 * tables nor UNCOVERED, so a new page or a new overlay comes with its way back checked.
 *
 *   bun run web:build && bun scripts/verify-back.ts                    # starts a demo hub of its own (as CI does)
 *   bun scripts/verify-back.ts http://127.0.0.1:8881 [/tmp/shots]       # or uses one: a demo hub with its own data dir
 * Only reads, except a draft typed and cleared.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, type Page } from './browser.ts';
import { startDemoHub } from './demo-harness.ts';

const rawArgs = process.argv.slice(2);
const plain = rawArgs.filter((a, i) => !a.startsWith('--') && rawArgs[i - 1] !== '--web');
const shots = plain[1];
if (shots) mkdirSync(shots, { recursive: true });
/** A demo hub of its own, on a free port with a throwaway data dir, when none is given. */
const own = plain[0] ? null : await startDemoHub({ prefix: 'dither-back-hub-' });
const hub = plain[0] ?? own!.url;
const boot = (await fetch(`${hub}/api/bootstrap`).then((r) => r.json())) as any;
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');

const e = encodeURIComponent;
const dm = boot.conversations.find((c: any) => c.shape === 'direct' && c.network === 'discord');
const channel = boot.conversations.find((c: any) => c.shape === 'channel' && c.spaceIds?.length);
const space = channel?.spaceIds[0];
/** A group with an edited message, whose history opens from its "(edited)". */
const climb = boot.conversations.find((c: any) => c.name === 'Climbing crew 🧗');
const person = boot.persons.find((p: any) => p.id !== boot.selfPersonId && p.identityIds?.length);
const account = boot.accounts[0];
const folder = boot.folders.find((f: any) => f.items.some((i: any) => i.kind === 'conversation'));
const folderConv = folder?.items.find((i: any) => i.kind === 'conversation').id;
/** A Matrix room with a thread: it opens on its stream (docs/threads.md "The channel stream"). */
const room = boot.conversations.find((c: any) => c.network === 'matrix' && c.shape === 'channel' && boot.conversations.some((t: any) => t.shape === 'thread' && t.parentId === c.id));
const roomThread = room && boot.conversations.find((t: any) => t.shape === 'thread' && t.parentId === room.id);
if (!dm || !channel || !person || !folderConv || !roomThread) throw new Error('the demo world is missing a DM, a channel, a person, a folder with a chat or a Matrix room with a thread');
/** Mail as chats (docs/mail.md): a person's email route, and a thread with more people, a chat of its own. */
let mailChat: any = boot.mail?.chats?.[0];
let mailGroup: any;
for (let i = 0; i < 60 && !(mailChat && mailGroup); i++) {
  // The demo's mail account may still be fetching its first page: the bootstrap's mail chats and the thread list
  // both fill once it has.
  if (i) await Bun.sleep(500);
  if (!mailChat) mailChat = ((await fetch(`${hub}/api/bootstrap`).then((r) => r.json())) as any).mail?.chats?.[0];
  const page = (await fetch(`${hub}/api/mail/threads?list=${e('v:all:*')}&limit=100`).then((r) => r.json())) as any;
  mailGroup = page.threads?.find((t: any) => t.participants > 2);
}
if (!mailChat || !mailGroup) throw new Error('the demo world is missing mail from a person or a mail thread with more people');

let failures = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};

const b = await launch();
const p: Page = b.page;
const CODES: Record<string, number> = { Escape: 27, k: 75, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Tab: 9 };
async function key(k: string, modifiers = 0) {
  const code = k.length === 1 ? `Key${k.toUpperCase()}` : k;
  const ev = { key: k, code, modifiers, windowsVirtualKeyCode: CODES[k] ?? 0 };
  await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ev });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
}
const hash = () => p.eval<string>('decodeURIComponent(location.hash)');
const norm = (h: string) => decodeURIComponent(h);
const layerOpen = () => p.eval<boolean>('history.state?.layer !== undefined');
/** What is drawn over the page: dialogs, menus, sheets, pickers, the viewer, and the popovers that are no layer. */
const OVER = '[role="dialog"], [role="menu"], [aria-modal="true"], .sheet-layer, .modal-backdrop, .viewer, .emoji-picker, .switcher, .theme-pop, .search-chip-pop, .cm';
const SHOWN = `[...document.querySelectorAll(${JSON.stringify(OVER)})].filter((el) => el.getClientRects().length).length`;
const overlays = () => p.eval<number>(SHOWN);
/** Waits for `expr` to hold in the page; says whether it did. */
const wait = (expr: string, ms = 5000) => p.until(expr, ms).then(() => true, () => false);
const hashIs = (h: string) => wait(`decodeURIComponent(location.hash) === ${JSON.stringify(norm(h))}`);
/** For what must not happen: Escape acts a task after the key, and its navigation within a frame or two of that. */
const quiet = () => Bun.sleep(300);
/** Goes to `h` as a typed address does: a new entry, which the app adopts with the one before it (state.ts). */
async function nav(h: string) {
  await p.eval(`location.hash = ${JSON.stringify(h)}`);
  await hashIs(h);
}
const blur = () => p.eval('document.activeElement?.blur?.()');
/** Waits for the page to have put the cursor in `sel`, as it does once drawn. */
const cursorIn = (sel: string) => p.until(`document.activeElement?.matches(${JSON.stringify(sel)}) === true`);
/** The middle of the first of `sel` on screen, or with `last` the last: the newest message, which nothing loads under. */
async function at(sel: string, last = false) {
  const r = await p.eval<{ x: number; y: number } | null>(
    `(() => { const all = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((x) => x.getClientRects().length); const el = all[${last ? 'all.length - 1' : '0'}]; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 12) }; })()`,
  );
  if (!r) throw new Error(`nothing there: ${sel}`);
  return r;
}
async function hover(sel: string) {
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await at(sel, true)) });
}
async function click(sel: string, button: 'left' | 'right' = 'left', last = false) {
  const { x, y } = await at(sel, last);
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'left' ? 1 : 2, clickCount: 1 });
  await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
}

/** A page and the list (or page) it is opened from; back from it lands on `from`. */
interface PageCase {
  name: string;
  view: string;
  from: string;
  to: string;
  /** Where the cursor is when Escape is pressed: nowhere (the default), or the page's own box. */
  focus?: string;
  /**
   * Where the page puts the cursor once it is drawn (a chat its message box, search its box): an effect after the next
   * paint, so it can land after the address has changed and the cursor has been moved, and an Escape in a message box
   * stays. The cursor is moved once it is there.
   */
  cursor?: string;
}
const COMPOSER = '.composer textarea';
const SEARCH_BOX = '.search-pane .search-main input';
const PAGES: PageCase[] = [
  { name: 'a conversation from the inbox', view: 'inbox', from: '#/inbox', to: `#/inbox/c/${dm.id}`, cursor: COMPOSER },
  { name: 'a channel from its server', view: 'space', from: `#/s/${space}`, to: `#/s/${space}/c/${channel.id}`, cursor: COMPOSER },
  { name: 'a chat from its folder', view: 'folder', from: `#/f/${folder.id}`, to: `#/f/${folder.id}/c/${folderConv}`, cursor: COMPOSER },
  { name: 'a person from People', view: 'people', from: '#/people', to: `#/people/${person.id}`, cursor: COMPOSER },
  { name: "a person's profile from their conversation", view: 'profile', from: `#/inbox/c/${dm.id}`, to: `#/p/${person.id}` },
  { name: "a channel's About from the channel", view: 'profile', from: `#/s/${space}/c/${channel.id}`, to: `#/about/c/${channel.id}` },
  { name: 'the people graph', view: 'people', from: '#/people', to: '#/people/graph' },
  { name: 'Same person?', view: 'people', from: '#/people', to: '#/people/same' },
  { name: 'an account from Accounts', view: 'accounts', from: '#/accounts', to: `#/accounts/${account.id}` },
  { name: 'the directory', view: 'directory', from: '#/inbox', to: '#/directory' },
  { name: 'requests', view: 'requests', from: '#/inbox', to: '#/requests' },
  { name: 'notices', view: 'notices', from: '#/inbox', to: '#/notices' },
  { name: 'notification calibration', view: 'calibration', from: '#/inbox', to: '#/calibration' },
  { name: 'how it sorts', view: 'model', from: '#/foryou', to: '#/model' },
  { name: 'your attention', view: 'attention', from: '#/settings', to: '#/attention' },
  { name: 'search', view: 'search', from: '#/inbox', to: '#/search?q=pizza', cursor: SEARCH_BOX },
  { name: 'searching one conversation', view: 'search', from: `#/inbox/c/${dm.id}`, to: `#/search?q=${e(`hi in:${dm.id}`)}`, cursor: SEARCH_BOX },
  { name: 'Settings', view: 'settings', from: '#/inbox', to: '#/settings' },
  { name: "a thread from its room's stream", view: 'inbox', from: `#/inbox/c/${room.id}`, to: `#/inbox/c/${roomThread.id}`, cursor: COMPOSER },
  // Mail as chats: a person's email chat, and a group thread from a mail list.
  { name: "a person's email chat from the inbox", view: 'inbox', from: '#/inbox', to: `#/inbox/c/${e(mailChat.id)}`, cursor: COMPOSER },
  { name: 'a mail thread from a mail list', view: 'inbox', from: `#/inbox?mail=${e('v:all:*')}`, to: `#/inbox/c/${mailGroup.id}?mail=${e('v:all:*')}`, cursor: COMPOSER },
  // A mail list under the Inbox's header: Escape and back go to the Inbox chip (docs/inbox.md "Mail lists").
  { name: 'a mail list from the inbox', view: 'inbox', from: '#/inbox', to: `#/inbox?mail=${e('v:updates:*')}` },
];

/** Lists and tab roots: Escape has nowhere to go from these, and leaves them be. */
const ROOTS: { view: string; at: string }[] = [
  { view: 'inbox', at: '#/inbox' },
  { view: 'foryou', at: '#/foryou' },
  { view: 'people', at: '#/people' },
  { view: 'spaces', at: '#/spaces' },
  { view: 'space', at: `#/s/${space}` },
  { view: 'folder', at: `#/f/${folder.id}` },
  { view: 'accounts', at: '#/accounts' },
  { view: 'calendar', at: '#/calendar' },
  { view: 'feed', at: '#/feed' },
];

/** A layer, opened on page `at`: it closes by Escape and by back, the page staying. */
interface LayerCase {
  name: string;
  file: string;
  at: string;
  open: () => Promise<unknown>;
  /** A popover that is no layer: Escape closes it, and back is the page's. */
  noLayer?: boolean;
}
const onMessage = (button: string) => async () => {
  await hover('.msg .msg-body');
  await p.until(`!!document.querySelector('.msg-actions')`);
  await click(`.msg-actions ${button}`);
};
const graphWithoutLabels: LayerCase = {
  name: 'the people graph without labels',
  file: 'graph/GraphView.tsx',
  at: '#/people/graph',
  open: async () => {
    // The phone slides the graph into place, and revalidating a cached graph can replace its toolbar.
    await p.until(`!!document.querySelector('.pgt-filters-btn') && !document.querySelector('.pgt-spin') &&
      !document.querySelector('.center').getAnimations().length`);
    await click('.pgt-filters-btn');
    await p.until(`!!document.querySelector('.pgt-hide-labels')`);
    // Count what the actual graph paints once hidden, including initials, portraits and edge markers.
    await p.eval(`(() => {
      const ctx = document.querySelector('.pgt-cv').getContext('2d');
      const draws = window.graphDraws = { arc: 0, fillText: 0, strokeText: 0, drawImage: 0 };
      for (const method of Object.keys(draws)) {
        const draw = ctx[method].bind(ctx);
        ctx[method] = (...args) => {
          if (ctx.canvas.closest('.pgt-unlabelled')) draws[method]++;
          return draw(...args);
        };
      }
    })()`);
    await click('.pgt-hide-labels');
    await p.until(`window.graphDraws.arc > 0`);
    check(await p.eval(`(() => {
      const { fillText, strokeText, drawImage } = window.graphDraws;
      const stage = document.querySelector('.pgt-unlabelled');
      const r = stage.getBoundingClientRect();
      return !fillText && !strokeText && !drawImage && r.x === 0 && r.y === 0 && r.width === innerWidth && r.height === innerHeight &&
        stage.contains(document.elementFromPoint(1, 1)) && !!stage.querySelector('.pgt-show-labels');
    })()`), 'the graph covers the app and draws nodes without text or pictures');
  },
};
const LAYERS: LayerCase[] = [
  graphWithoutLabels,
  { name: 'Ctrl+K', file: 'ui/Palette.tsx', at: `#/inbox/c/${dm.id}`, open: () => key('k', 2) },
  { name: "a message's menu", file: 'ui/ContextMenu.tsx', at: `#/inbox/c/${dm.id}`, open: () => click('.msg .msg-body', 'right', true) },
  { name: 'the reaction picker', file: 'ui/Reactions.tsx', at: `#/inbox/c/${dm.id}`, open: onMessage('[data-track="react"], .msg-actions [title="Add reaction"], .msg-actions [aria-label="Add reaction"]') },
  { name: 'Forward to (a dialog)', file: 'ui/bits.tsx', at: `#/inbox/c/${dm.id}`, open: onMessage('[data-track="forward"]') },
  { name: "a chat's notification menu", file: 'ui/bits.tsx', at: `#/inbox/c/${dm.id}`, open: () => click('.conv-head .hdr-btn.level'), noLayer: true },
  { name: "a message's history", file: 'ui/MessageHistory.tsx', at: `#/inbox/c/${climb.id}`, open: async () => {
      await p.until(`!!document.querySelector('button.msg-edited.link')`, 10000);
      await click('button.msg-edited.link');
    } },
  { name: 'the picture viewer', file: 'ui/Viewer.tsx', at: `#/inbox/c/${climb.id}`, open: async () => {
      await p.until(`!!document.querySelector('.msg a.pic')`, 10000);
      await click('.msg a.pic', 'left', true);
    } },
  { name: "search's filter chips", file: 'ui/Search.tsx', at: '#/search?q=pizza', open: () => click('.search-chip-main'), noLayer: true },
  { name: 'the theme picker', file: 'ui/Themes.tsx', at: '#/people', open: () => click('button[aria-label="Theme"]'), noLayer: true },
];

/** Phone-only layers (sheets) and the picture viewer at phone width: close by Escape and by back without leaving an entry. */
const PHONE_LAYERS: LayerCase[] = [
  graphWithoutLabels,
  { name: "Settings' sections sheet", file: 'ui/Sheet.tsx', at: '#/settings', open: async () => {
      await p.until(`!!document.querySelector('button.set-jump')`, 10000);
      await click('button.set-jump');
    } },
  { name: 'the picture viewer on a phone', file: 'ui/Viewer.tsx', at: `#/inbox/c/${climb.id}`, open: async () => {
      await p.until(`!!document.querySelector('.msg a.pic')`, 10000);
      await click('.msg a.pic', 'left', true);
    } },
];

/**
 * Layers this run does not open, and why. Each closes on back and Escape through pushLayer as the rest do; they need a
 * file, an account kind, a network or a phone this run has none of.
 */
const UNCOVERED: Record<string, string> = {
  'ui/App.tsx': "a phone's details panel: the phone part's back covers its card",
  'ui/AccountPane.tsx': "the live view full screen needs a sandboxed browser account's live view",
  'ui/Accounts.tsx': 'Add account: a dialog as Forward to is',
  'ui/CallBar.tsx': "desktop's call dock expanded over the bar needs a call going on, which the demo world has none of",
  'ui/CallPage.tsx': "the main call page and its in-call drawer need an active call: verify-call-phone.ts minimizes them with back",
  'ui/CallWindow.tsx': "page full screen where the browser has no full screen: verify-call-phone.ts takes it down with back",
  'ui/Attach.tsx': 'needs a file picked',
  'ui/Peek.tsx': 'the box over the chat needs a file picked',
  'ui/ComposerMediaParts.tsx': 'the sticker and GIF pickers: a network that sends them',
  'ui/mail/ComposerCard.tsx': 'mail compose needs a mail account',
  'ui/NativeCamera.tsx': 'the native CameraX overlay needs the Android app bridge: scripts/manual/verify-android-camera.ts',
  'ui/Offline.tsx': 'shown only while the hub is out of reach',
  'ui/panel/Files.tsx': "the phone's Files folder/search subviews live inside the attachment panel (ui/panel/Panel.tsx)",
  'ui/panel/Panel.tsx': "the phone's keyboard panel needs the Android app's keyboard",
  'ui/TheirDay.tsx': "someone's usual day needs an author whose clock is not yours (DITHER_DEMO_SCENARIO=clocks): verify-their-time.ts closes it by Escape and back",
  'ui/Stories.tsx': 'stories: a network that has them',
  'ui/Surface.tsx': "an app's window needs an account whose client is in an app, and a screen to show: verify-surfaces.ts closes it by Escape and back",
  'ui/VideoPlayer.tsx': "a video filling the page where the browser has no full screen: verify-video.ts takes it down with back",
};
void UNCOVERED;

/** The app at `h`, its data in: opened from a link the first time, then an address typed in (browser.ts goto). */
async function start(h: string) {
  await p.goto(`${hub}/${h}`);
  await p.until(`!!document.querySelector('.pane') && !document.querySelector('.boot, .splash')`, 15000);
}

try {
  // ------------------------------------------------------------------ a computer
  await p.size(1280, 800);

  for (const c of PAGES) {
    for (const how of ['Escape', 'back'] as const) {
      await start(c.from);
      await nav(c.to);
      if (c.cursor) await cursorIn(c.cursor);
      const was = await hash();
      if (c.focus) await p.eval(`document.querySelector(${JSON.stringify(c.focus)})?.focus()`);
      else await blur();
      if (how === 'Escape') await key('Escape');
      else await p.eval('history.back()');
      check(await hashIs(c.from), `${how} from ${c.name} goes back`, { was, now: await hash() });
    }
  }

  // A thread opened by its header in a stream: Escape and back come back to the stream, at the same place.
  for (const how of ['Escape', 'back'] as const) {
    await start('#/inbox');
    await nav(`#/inbox/c/${room.id}`);
    await cursorIn(COMPOSER);
    await p.until(`!!document.querySelector('.stream-head-open')`, 10000);
    // Up from the newest end: the thread's newest header in the middle of the view.
    await p.eval(`(() => { const hs = document.querySelectorAll('.stream-head-open'); hs[hs.length - 1].scrollIntoView({ block: 'center' }); })()`);
    await quiet();
    const seen = await p.eval<{ id: string; y: number } | null>(
      `(() => { const top = document.querySelector('.timeline-scroll').getBoundingClientRect().top; const m = [...document.querySelectorAll('.msg[id^="m-"]')].find((x) => x.getBoundingClientRect().bottom > top); return m ? { id: m.id, y: Math.round(m.getBoundingClientRect().top) } : null; })()`,
    );
    const head = await p.eval<{ x: number; y: number } | null>(
      `(() => { const box = document.querySelector('.timeline-scroll').getBoundingClientRect(); const h = [...document.querySelectorAll('.stream-head-open')].find((x) => { const r = x.getBoundingClientRect(); return r.top >= box.top && r.bottom <= box.bottom; }); if (!h) return null; const r = h.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`,
    );
    if (!head || !seen) {
      check(false, 'a thread header is on screen in the stream', { head, seen });
      continue;
    }
    for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: head.x, y: head.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    check(await hashIs(`#/inbox/c/${roomThread.id}`), 'a thread header opens the thread alone', await hash());
    await cursorIn(COMPOSER);
    await blur();
    if (how === 'Escape') await key('Escape');
    else await p.eval('history.back()');
    check(await hashIs(`#/inbox/c/${room.id}`), `${how} from a thread opened by its header goes back to the stream`, await hash());
    await p.until(`!!document.getElementById(${JSON.stringify(seen.id)})`, 5000).catch(() => {});
    await quiet();
    const y = await p.eval<number | null>(`(() => { const m = document.getElementById(${JSON.stringify(seen.id)}); return m ? Math.round(m.getBoundingClientRect().top) : null; })()`);
    check(y !== null && Math.abs(y - seen.y) <= 2, `and the stream is where it was (${how})`, { was: seen.y, now: y });
  }

  for (const r of ROOTS) {
    await start(r.at);
    const was = await hash();
    await blur();
    await key('Escape');
    await quiet();
    check((await hash()) === was, `Escape on ${r.view}'s list stays`, await hash());
  }

  // A half-written message: Escape leaves the page alone (and the draft).
  await start('#/inbox');
  await nav(`#/inbox/c/${dm.id}`);
  const composer = '.composer textarea, .composer [contenteditable]';
  await p.eval(`document.querySelector(${JSON.stringify(composer)})?.focus()`);
  await p.send('Input.insertText', { text: 'half a thought' });
  await key('Escape');
  await quiet();
  check(norm(await hash()) === norm(`#/inbox/c/${dm.id}`), 'Escape in a half-written message stays on the page', await hash());
  await p.eval(`(() => { const el = document.querySelector(${JSON.stringify(composer)}); el.focus(); document.execCommand('selectAll'); document.execCommand('delete'); })()`);

  // Search with text in its box: first Escape clears the box, second leaves the page.
  await start('#/inbox');
  await nav('#/search?q=pizza');
  await cursorIn(SEARCH_BOX);
  await p.eval(`document.querySelector(${JSON.stringify(SEARCH_BOX)})?.focus()`);
  await key('Escape');
  await quiet();
  check((await p.eval<string>(`document.querySelector(${JSON.stringify(SEARCH_BOX)})?.value ?? ''`)) === '' && norm(await hash()).startsWith('#/search'), 'Escape in a non-empty search box clears it first', await hash());
  await key('Escape');
  check(await hashIs('#/inbox'), 'second Escape from the cleared search box goes back', await hash());

  const checkLayers = async (cases: LayerCase[], isPhone: boolean) => {
    for (const c of cases) {
      for (const how of ['Escape', 'back'] as const) {
        if (c.noLayer && how === 'back') continue;
        await start('#/inbox');
        await nav(c.at);
        // On a computer, a chat puts the cursor in its box once drawn (PageCase.cursor): wait for it before moving focus.
        if (!isPhone && c.at.includes('/c/')) await cursorIn(COMPOSER);
        const before = await hash();
        await blur();
        try {
          await c.open();
        } catch (err) {
          check(false, `${c.name} opens`, String(err));
          continue;
        }
        const opened = await wait(`${SHOWN} > 0${c.noLayer ? '' : ' && history.state?.layer !== undefined'}`);
        check(opened, `${c.name} opens${c.noLayer ? '' : ' as a layer'}`, { shown: await overlays() });
        if (shots) await p.shot(join(shots, `${c.file.replace(/\W/g, '-')}${isPhone ? '-phone' : ''}.png`));
        if (how === 'Escape') await key('Escape');
        else await p.eval('history.back()');
        check(await wait(`${SHOWN} === 0 && history.state?.layer === undefined`), `${how} closes ${c.name}`, { left: await overlays(), layer: await layerOpen() });
        await quiet();
        check((await hash()) === before, `and the page under ${c.name} stays`, await hash());
        // Its entry went with it: the next back leaves the page.
        await p.eval('history.back()');
        check(await wait(`decodeURIComponent(location.hash) !== ${JSON.stringify(before)}`), `then back leaves the page: no entry of ${c.name}'s left over`, await hash());
      }
    }
  };
  await checkLayers(LAYERS, false);

  // Desktop Menu keyboard navigation, trigger ARIA & focus restore; and roving-tabindex keyboard-reachable .msg-actions.
  await start('#/inbox');
  await nav(`#/inbox/c/${dm.id}`);
  await cursorIn(COMPOSER);
  await click('.conv-head .hdr-btn.level');
  await wait(`!!document.querySelector('.menu[role="menu"]')`);
  const menuMeta = await p.eval<{ haspopup: string | null; expanded: string | null; count: number; itemsRole: boolean }>(`(() => {
    const t = document.querySelector('.conv-head .hdr-btn.level');
    const items = [...document.querySelectorAll('.menu[role="menu"] button:not(:disabled)')];
    return { haspopup: t?.getAttribute('aria-haspopup') ?? null, expanded: t?.getAttribute('aria-expanded') ?? null, count: items.length, itemsRole: items.length > 0 && items.every((b) => b.getAttribute('role') === 'menuitem') };
  })()`);
  check(menuMeta.haspopup === 'menu' && menuMeta.expanded === 'true' && menuMeta.count >= 2 && menuMeta.itemsRole, 'desktop Menu exposes role="menu"/menuitem and trigger ARIA', menuMeta);
  const idx = () => p.eval<number>(`[...document.querySelectorAll('.menu[role="menu"] button:not(:disabled)')].indexOf(document.activeElement)`);
  await key('ArrowDown');
  const i0 = await idx();
  await key('End');
  const iEnd = await idx();
  await key('Home');
  const iHome = await idx();
  await key('ArrowUp');
  const iWrap = await idx();
  check(i0 === 0 && iEnd === menuMeta.count - 1 && iHome === 0 && iWrap === menuMeta.count - 1, 'desktop Menu supports ArrowDown/ArrowUp/Home/End', { i0, iEnd, iHome, iWrap, count: menuMeta.count });
  await key('Escape');
  check(await wait(`!document.querySelector('.menu[role="menu"]') && document.activeElement?.matches('.conv-head .hdr-btn.level') === true`), 'Escape closes desktop Menu and restores focus to trigger');
  await quiet();
  check(norm(await hash()) === norm(`#/inbox/c/${dm.id}`), 'Escape on desktop Menu stays in the chat', await hash());

  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  // Keyboard roving focus on messages + single-tab-stop .msg-actions toolbar (no Tab-order bloat).
  const tabCount = await p.eval<{ msgs: number; zeroMsgs: number; visibleBars: number }>(`(() => {
    const msgs = [...document.querySelectorAll('.msg[id^="m-"][tabindex]')];
    const zeroMsgs = msgs.filter((m) => m.getAttribute('tabindex') === '0').length;
    const visibleBars = [...document.querySelectorAll('.msg-actions')].filter((b) => getComputedStyle(b).display !== 'none').length;
    return { msgs: msgs.length, zeroMsgs, visibleBars };
  })()`);
  check(tabCount.msgs >= 2 && tabCount.zeroMsgs === 1 && tabCount.visibleBars === 0, 'unfocused timeline keeps 1 roving message tab stop and hides .msg-actions', tabCount);
  await p.eval(`document.querySelector('.msg[id^="m-"][tabindex="0"]')?.focus()`);
  await key('ArrowUp');
  const msgFocus = await p.eval<{ barDisplay: string; toolbarRole: string | null; zeroBtns: number; replyLabel: string | null }>(`(() => {
    const msg = document.activeElement?.closest('.msg[id^="m-"]');
    const bar = msg?.querySelector(':scope > .msg-actions');
    const btns = [...(bar?.querySelectorAll('button:not(:disabled)') ?? [])];
    return {
      barDisplay: bar ? getComputedStyle(bar).display : '',
      toolbarRole: bar?.getAttribute('role') ?? null,
      zeroBtns: btns.filter((b) => b.getAttribute('tabindex') === '0').length,
      replyLabel: bar?.querySelector('[data-track="reply"]')?.getAttribute('aria-label') ?? null,
    };
  })()`);
  check(msgFocus.barDisplay === 'flex' && msgFocus.toolbarRole === 'toolbar' && msgFocus.zeroBtns === 1 && msgFocus.replyLabel === 'Reply', 'keyboard-focused message reveals roving .msg-actions toolbar with accessible labels', msgFocus);
  // Real Tab from inside the message reaches the single-tab-stop .msg-actions toolbar without dropping focus to body,
  // and ArrowRight roves to the next action button.
  await p.eval(`(() => {
    const m = document.activeElement?.closest('.msg[id^="m-"]');
    const beforeBar = [...(m?.querySelectorAll('button, a, [tabindex="0"]') ?? [])].filter((el) => !el.closest('.msg-actions'));
    beforeBar.at(-1)?.focus();
  })()`);
  await key('Tab');
  await key('ArrowRight');
  const barStep = await p.eval<{ inBar: boolean; idx: number; opacity: string }>(`(() => {
    const a = document.activeElement;
    const bar = a?.closest('.msg-actions');
    const btns = [...(bar?.querySelectorAll('button:not(:disabled)') ?? [])];
    return { inBar: !!bar, idx: btns.indexOf(a), opacity: bar ? getComputedStyle(bar).opacity : '' };
  })()`);
  check(barStep.inBar && barStep.idx === 1 && barStep.opacity === '1', 'Tab enters .msg-actions toolbar and ArrowRight roves across buttons', barStep);

  // ------------------------------------------------------------------ a phone
  // A page goes over its list on a phone (pages.ts), and an address typed in puts the list under it: back lands there.
  await p.size(390, 844, true);
  for (const c of PAGES.filter((c) => !c.focus)) {
    await start(c.from);
    await nav(c.to);
    await p.eval('history.back()');
    const left = await wait(`decodeURIComponent(location.hash) !== ${JSON.stringify(norm(c.to))}`);
    check(left && (await hash()).startsWith('#/'), `on a phone, back from ${c.name} leaves it`, await hash());
  }
  await checkLayers(PHONE_LAYERS, true);
} catch (err) {
  check(false, 'ran to the end', String(err));
} finally {
  await b.close();
  await own?.stop();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
