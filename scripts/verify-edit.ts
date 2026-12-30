/**
 * Editing a message you sent (docs/chats.md, "Where a message goes"), end to end against a demo hub of its own in headless
 * Chromium: Edit fills the box, Enter changes the message on the network and sends nothing new, and the draft you had
 * comes back. From the message's own chat, in place on a person's page, from Search (which opens the chat),
 * and from a person's chat on another of their routes (the box goes to the message's route). Esc ends an edit and
 * changes nothing. Clicking another person's underlined changes shows the edit before the history read completes.
 *
 *   bun scripts/verify-edit.ts
 * Starts its own hub on a free port with a throwaway data dir. DITHER_WEB_DIST serves another web build.
 */
import { launch } from './browser.ts';
import { startDemoHub, until as waitUntil } from './demo-harness.ts';
import { loadScenarios } from './scenarios.ts';

let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
};
const until = <T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 30_000) =>
  waitUntil(f, { what, timeoutMs: ms });

// A delayed reply to an earlier send can move the row between measuring it and hovering Edit.
const hub = await startDemoHub({ prefix: 'dither-edit-hub-', env: { DITHER_DEMO_REPLIES: '0' } });
const { url } = hub;
const { page: p, close } = await launch();

type Msg = { id: string; authorId: string; body: string; editedTs?: number | null };
let self = new Set<string>();
/** Your messages in a conversation that carry this tag, as the hub has them. */
const tagged = async (conv: string, tag: string) => {
  const r = (await (await fetch(`${url}/api/conversations/${conv}/messages?limit=50`)).json()) as { messages: Msg[] };
  return r.messages.filter((m) => self.has(m.authorId) && m.body.includes(tag));
};
/** The app's sends and edits, in the order it made them (an init script wraps fetch before the app loads). */
const posts = () => p.eval<string[]>(`window.__posts.slice()`);
const box = () => p.eval<string>(`document.querySelector('.composer textarea')?.value ?? ''`);
const typeIn = async (text: string, replace = false) => {
  await p.eval(`(() => { const t = document.querySelector('.composer textarea'); t.focus(); ${replace ? 't.select();' : 't.setSelectionRange(t.value.length, t.value.length);'} })()`);
  await p.send('Input.insertText', { text });
};
const key = async (k: 'Enter' | 'Escape') => {
  const code = k === 'Enter' ? 13 : 27;
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: code, ...(k === 'Enter' ? { text: '\r' } : {}) });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: code });
};
/**
 * Send this through the box (in place of what it holds), and wait for the hub and the timeline to have it (the
 * timeline row with the hub's id).
 */
async function sendNow(conv: string, text: string, tag: string) {
  const before = (await tagged(conv, tag)).length;
  if ((await box()) !== text) await typeIn(text, true);
  await key('Enter');
  const [m] = await until(`"${text}" on the hub`, async () => {
    const l = (await tagged(conv, tag)).filter((x) => x.body === text);
    return l.length && (await tagged(conv, tag)).length > before ? l : null;
  });
  await p.until(`!!document.querySelector('#m-${m.id}')`, 15_000);
  return m;
}
/** Hover the message to mount its lazy `.msg-actions` toolbar, then click Edit. */
async function clickEdit(id: string) {
  const sel = `#m-${id}`;
  await p.until(`!!document.querySelector(${JSON.stringify(sel)})`, 20_000);
  const pt = await p.eval<{ x: number; y: number } | null>(
    `(() => { const el = document.querySelector(${JSON.stringify(sel)}); el?.scrollIntoView({ block: 'center' }); const r = el?.getBoundingClientRect(); return r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`,
  );
  if (pt) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await p.until(`!!document.querySelector('${sel} [data-track="edit"]')`, 10_000);
  await p.eval(`window.beforeEdit = { list: document.querySelector('.timeline-scroll'), box: document.querySelector('.composer textarea'), hash: location.hash }; document.querySelector('${sel} [data-track="edit"]').click()`);
}
/** Wait for the box to show this. */
const boxIs = async (want: string, what: string) => {
  await until(what, async () => (await box()) === want);
  return box();
};

/**
 * One edit: open `open`, keep a draft in the box (except where the box's chat is not the message's), send a message
 * on `conv` from `sendFrom`, Edit it, and send the edit. Then a marker through the same box: any stray send from the
 * edit's Enter was made before it.
 */
async function edit(name: string, o: { sendFrom: string; open: string; conv: string; draft: boolean }) {
  const tag = `[${name}]`;
  await p.goto(`${url}/${o.sendFrom}`);
  await p.until(`!!document.querySelector('.composer textarea')`, 20_000);
  const m = await sendNow(o.conv, `${tag} see you tomorow`, tag);
  if (o.open !== o.sendFrom) {
    await p.goto(`${url}/${o.open}`);
    await p.until(`!!document.querySelector('#m-${m.id}')`, 20_000);
  }
  const draft = o.draft ? `${tag} half written` : '';
  if (draft) await typeIn(draft);
  await boxIs(draft, `the draft in the box (${name})`);
  const start = (await posts()).length;
  await clickEdit(m.id);
  const shown = await boxIs(m.body, `the message's words in the box (${name})`);
  check(shown === m.body, `${name}: Edit puts the message's words in the box`, shown);
  if (o.open.startsWith('#/people/')) {
    check(await p.eval(`location.hash === beforeEdit.hash && beforeEdit.list === document.querySelector('.timeline-scroll') &&
      beforeEdit.box === document.querySelector('.composer textarea') && document.activeElement === beforeEdit.box`),
      `${name}: same route, timeline and focused box`);
  } else check((await p.eval<string>('location.hash')).includes(o.conv), `${name}: the message's chat is open`, await p.eval('location.hash'));
  const fixed = `${tag} see you tomorrow`;
  await typeIn(fixed, true);
  await p.eval('window.holdEdit = true');
  await key('Enter');
  await p.until(`!!window.releaseEdit && !!document.querySelector('#m-${m.id} .msg-inflight')`);
  check(await p.eval(`document.querySelector('#m-${m.id} .msg-body').textContent === ${JSON.stringify(fixed)}`), `${name}: submitted words shown while saving`);
  await p.eval('window.releaseEdit()');
  await until(`the edit, or a new message, on the hub (${name})`, async () => {
    const l = await tagged(o.conv, tag);
    return l.length > 1 || l.some((x) => x.id === m.id && x.body === fixed);
  });
  const after = await tagged(o.conv, tag);
  check(after.length === 1 && after[0].body === fixed && after[0].authorId === m.authorId, `${name}: Enter changed the message and sent no new one`, after.map((x) => x.body));
  if (after.length !== 1) return;
  check((await boxIs(draft, `the draft back in the box (${name})`)) === draft, `${name}: the draft comes back after the edit`);
  const marker = `${tag} marker`;
  await sendNow(o.conv, marker, tag);
  const made = (await posts()).slice(start);
  check(made.length === 2 && made[0] === `edit ${m.id}` && made[1] === `send ${o.conv}`, `${name}: Enter sent the edit and nothing else`, made);
  const all = await tagged(o.conv, tag);
  check(all.length === 2 && all.some((x) => x.id === m.id && x.body === fixed && x.editedTs), `${name}: one message, edited, and the marker`, all.map((x) => x.body));
}

try {
  const demo = await loadScenarios(hub);
  self = new Set(demo.boot.accounts.flatMap((a) => a.selfIdentityId ?? []));
  const { single, shared, other } = demo.editRoutes();
  const group = demo.boot.conversations.find((c) => c.name === 'Climbing crew 🧗')!;
  const { messages } = await hub.json<{ messages: Msg[] }>(`/api/conversations/${group.id}/messages?limit=60`);
  const changed = messages.find((m) => !self.has(m.authorId) && m.body === 'meet at 6:30, traffic')!;
  await p.size(1280, 900);
  await p.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__posts = []; const f = window.fetch; window.fetch = function (u, init) {
      if (String(u) === '/api/messages/${changed.id}/history') return new Promise(resolve => {
        window.releaseHistory = () => resolve(f.call(this, u, init));
      });
      const m = String(u).match(/\\/api\\/(?:conversations\\/([\\w-]+)\\/send|messages\\/([\\w-]+)\\/edit)$/);
      if (m && (init?.method ?? 'POST') === 'POST') window.__posts.push(m[1] ? 'send ' + m[1] : 'edit ' + m[2]);
      if (m?.[2] && window.holdEdit) return new Promise(resolve => {
        window.releaseEdit = () => {
          window.releaseEdit = null;
          window.holdEdit = false;
          resolve(f.call(this, u, init));
        };
      });
      return f.apply(this, arguments);
    };`,
  });

  // Hold just this message's read on the first visit. The underlined words already carry the previous text.
  await p.goto(`${url}/#/inbox/c/${group.id}`);
  const underline = `document.querySelector('#m-${changed.id} .msg-changed')`;
  await p.until(`!!${underline}`);
  await p.eval(`${underline}.scrollIntoView({ block: 'center', behavior: 'instant' }); ${underline}.click()`);
  await p.until('!!window.releaseHistory');
  check(await p.eval(`document.querySelector('.mh-text del')?.textContent === '6' &&
    document.querySelector('.mh-text ins')?.textContent.includes('6:30')`), 'underlined edits show the change before the hub answers');
  await p.eval('releaseHistory()');
  await p.until(`document.querySelector('.mh-list')?.textContent.includes('sent it')`);
  check(await p.eval(`document.querySelectorAll('.mh-text').length === 1 && !document.querySelector('.mh-list [role=status]')`),
    'the full history replaces the preview without duplicating the edit');
  await key('Escape');
  await p.until(`!document.querySelector('.mh-list')`);

  await edit('own chat', { sendFrom: `#/inbox/c/${single.id}`, open: `#/inbox/c/${single.id}`, conv: single.id, draft: true });
  await edit('person page', { sendFrom: `#/people/${single.peerPersonId}`, open: `#/people/${single.peerPersonId}`, conv: single.id, draft: true });
  // Open the Discord route while editing a Signal message to the same person.
  await edit('other route', { sendFrom: `#/inbox/c/${shared.id}`, open: `#/inbox/c/${other.id}`, conv: shared.id, draft: false });

  // A multi-route person's box follows the message while editing. It need not send new drafts on that route.
  {
    const tag = 'librarycheck';
    await p.goto(`${url}/#/inbox/c/${shared.id}`);
    await p.until(`!!document.querySelector('.composer textarea')`);
    const m = await sendNow(shared.id, tag, tag);
    await p.goto(`${url}/#/people/${shared.peerPersonId}`);
    await p.until(`!!document.querySelector('#m-${m.id}')`);
    await typeIn('keep this draft', true);
    await clickEdit(m.id);
    await boxIs(tag, 'multi-route edit');
    check(await p.eval(`location.hash === beforeEdit.hash && beforeEdit.list.isConnected && beforeEdit.box === document.activeElement`), 'multi-route People keeps its list and box');
    await typeIn(' corrected');
    await key('Enter');
    await boxIs('keep this draft', 'multi-route draft restored');
    await until('edit received on original route', async () => (await tagged(shared.id, tag)).some((x) => x.id === m.id && x.authorId === m.authorId && x.body === tag + ' corrected'));

    await p.goto(`${url}/#/search?q=${tag}`);
    await p.until(`!!document.querySelector('.search-hit') && !document.querySelector('.composer textarea')`);
    await p.eval(`document.querySelector('.search-hit').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await p.until(`!!document.querySelector('.cm-root [data-track="edit"]')`);
    await p.eval(`document.querySelector('.cm-root [data-track="edit"]').click()`);
    await boxIs(tag + ' corrected', 'edit from search');
    check(await p.eval(`location.hash === '#/inbox/c/${shared.id}'`), 'Search opens the correct chat');
    await key('Escape');
  }

  // Esc ends an edit: the draft is back, and nothing went to the hub.
  {
    const tag = '[esc]';
    await p.goto(`${url}/#/people/${single.peerPersonId}`);
    await p.until(`!!document.querySelector('.composer textarea')`, 20_000);
    const m = await sendNow(single.id, `${tag} sent as is`, tag);
    await p.goto(`${url}/#/people/${single.peerPersonId}`);
    await p.until(`!!document.querySelector('#m-${m.id}')`, 20_000);
    await typeIn(`${tag} kept`);
    const start = (await posts()).length;
    await clickEdit(m.id);
    await boxIs(m.body, 'the message in the box (esc)');
    await typeIn(' changed');
    await key('Escape');
    check((await boxIs(`${tag} kept`, 'the draft back (esc)')) === `${tag} kept`, 'esc: the draft comes back');
    await p.until(`[...document.querySelectorAll('.toast-action')].some(b => b.textContent === 'Undo' && b.closest('.toast')?.querySelector('.toast-text b')?.textContent === 'Edit cancelled')`);
    await p.eval(`[...document.querySelectorAll('.toast-action')].find(b => b.textContent === 'Undo' && b.closest('.toast')?.querySelector('.toast-text b')?.textContent === 'Edit cancelled').click()`);
    await boxIs(m.body + ' changed', 'Undo restores the edited words');
    check(await p.eval(`location.hash === beforeEdit.hash && beforeEdit.box === document.activeElement`), 'Undo stays in People');
    await key('Escape');
    await boxIs(`${tag} kept`, 'the draft back after Undo');
    await sendNow(single.id, `${tag} kept`, tag);
    const made = (await posts()).slice(start);
    check(made.length === 1 && made[0] === `send ${single.id}`, 'esc: nothing sent but the draft, sent after', made);
    check((await tagged(single.id, tag)).find((x) => x.id === m.id)?.body === m.body, 'esc: the message is unchanged');
  }
  check(p.errors.length === 0, 'no page errors', p.errors.slice(0, 3));
} catch (e) {
  failed++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  await close();
  await hub.stop();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
