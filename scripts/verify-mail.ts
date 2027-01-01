/**
 * Mail (docs/mail.md, "Mail as chats") in headless Chromium against a demo hub, whose fake mail account (hub demo.ts
 * seedDemoMail) has a reply thread with quoted text, a Cc'd thread, list mail, and an HTML-only message with a tracker
 * and scripts. There is no Mail page: a person's mail is in their chat, a thread with more people is a chat of its own,
 * and mail's other lists open in the Inbox's place under its Mail filter. On a phone (390x844, touch) and a desktop, in
 * the dark and the light theme:
 *
 *   - no errors on the page, and nothing runs sideways off the screen;
 *   - the Inbox with its Mail filter: people's chats and threads with more people, no newsletters, and the mail lists'
 *     chips (Inbox, Updates, Everything, More) in one row, on a phone too;
 *   - on a phone: the Inbox, a person's chat over it, and back (the button and the browser's back);
 *   - a person's chat: their thread's mails as its messages (yours too), the subject as a tag where the thread starts
 *     and as the pill over the box; the quote behind …, unless the mail answers the one right above; read here after
 *     a second; a thread's own chat named by its subject, cut with an ellipsis on a phone, beside Archive and ⋯ (Star
 *     and Trash are in ⋯ there);
 *   - an HTML-only message shows its words with their formatting (its bold, a link's own words), and none of its
 *     script; a mail written with formatting (bold, lists, a link with its words, a quote, code) is drawn with it, no
 *     frame, its name folded behind …; a letter with a picture in it shows its words with the picture among them, and
 *     … "Show as sent" frames it in place, with "Just the words" to fold it back;
 *   - the Accounts screen's mail account;
 *   - from a person (slice 8): with Mail on, the Inbox has no newsletters or notifications, the Updates chip lists them;
 *     Everything has the newsletters too; an old People link still lists; on a desktop, "Not a person" and "This is a
 *     person" from a row's menu.
 *   - filing (slice 4): read in view reaches the server; on a phone a swipe right archives and Undo brings it back,
 *     a swipe left marks unread and read, a long press picks threads and their bar stars them; on a desktop the
 *     thread's header (Archive, ⋯ with Star and the trash), the `e` key, a row's right-click menu, Ctrl-click picking,
 *     and the read setting.
 *   - search (slice 7): a mail list's search box, the hub's hits (marked) and what only the server has, a hit opening
 *     its chat over the results and back to them; the search page's Mail group and its way into the list.
 *   - writing (slice 5), last, since it sends: on a phone, Sam's chat's box with its subject pill: the words go as a
 *     reply on that thread, held with Undo (Undo puts them back in the box), then sent. A mail's menu has "Reply in the
 *     full editor", which fills in To, the subject and the quote; a Cc typed in, a file attached; Send, "Sending…
 *     Undo", Undo brings the draft back, Send again, and the reply joins the chat with its file and its Markdown bold
 *     drawn as bold, and as sent under … in the app's theme (its plain, formatted HTML part is not put on a white sheet); a chip opens
 *     back into text with Backspace and Ctrl+Z makes it a chip again. On a desktop, New email (the Inbox's +) docks a
 *     new message whose To completes from your mail and from the account's server; a clicked chip opens to edit and
 *     goes back in its place; the editor's bar (B, lists, heading, table), its Markdown and HTML views, a table and
 *     centred text kept through edits there; Plain; Ctrl+Z; a picture pasted into the text; closing keeps a draft
 *     that opens again; a big newsletter drawn from its words, cut at about a screen, the picture bar's choice for
 *     that one mail over them, and "Show as sent" from its menu; a forward of it keeps its layout, Link
 *     says how many of its pictures can tell, and it sends its pictures inside the mail when asked from the Drafts
 *     line; discarding offers Undo, then the draft is gone.
 *   - the full editor in a chat, on a desktop (before writing, since it sends nothing): a thread's box opens it in its
 *     own place with what it held, no quote; out into the docked window and back; Esc keeps the draft behind a
 *     "Draft" pill; leaving the chat closes it; `r` opens it there again, typed as the chat is drawn too; the trash
 *     discards it, and its pill does not come back when its Undo ends.
 *
 * With --html (slice 3, htmlChecks below), the HTML frame (a mail's menu has "Show as sent", which frames it in place;
 * Show all takes its height cap off) in Chromium: no script
 * runs in it, even put there by hand; no request leaves for anywhere but the hub; a link click goes through the app's
 * opener and never moves the frame, and one whose text names another site asks first; the remote-image banner and the
 * proxy; quotes folded; cid: pictures; files open in the viewers; swiping back over a body works on a phone; a white
 * sheet in both themes.
 *
 * With --big (a hub started with DITHER_DEMO_MAIL_BIG=1: years of Archive, and a folder the hub does not follow),
 * first: the progress line while the backfill runs, and gone after it; a mailbox's list goes on as it is scrolled; the
 * folder lists its first page when opened and the server's older pages as it is scrolled past what the hub holds,
 * back past the year the hub keeps; nothing off the side.
 *
 * With --proton (a hub started with DITHER_DEMO_MAIL_PROTON=1: a second account whose summaries carry no headers, as
 * Proton's), only that account's run: its newsletter, which says it is one only in its body, reaches Updates once
 * its body was fetched ahead and is never in Inbox; the receipt Proton sorted into Transactions is in Updates; the
 * stranger's note stays in Inbox; on a phone and a desktop, both themes, nothing off the side. With two accounts, the
 * wheels over a mail list pick the account: the account menu has each with the colour of its rows' dot, and says what
 * the dot is.
 *
 * With --gmail (a hub started with DITHER_DEMO_MAIL_GMAIL=1: a Gmail account as dither-accounts' imap extractor gives
 * one), only that account's run, on a phone and a desktop in both themes: it is in the account menu; its labels are in
 * More's menu and `[Gmail]`, which only holds mailboxes, is not; a label lists its threads; one row a thread in Inbox,
 * All Mail and a label; Archive, then Undo before it reaches Gmail, then Archive for good (out of Inbox, still in All
 * Mail and its label), then the thread header's Move to Inbox (a copy from All Mail: back in Inbox once, still in All
 * Mail and its label, one message); Move to the trash (out of every mailbox but Trash); nothing off the side.
 *
 *   bun run web:build && bun scripts/verify-mail.ts [--html] [--big] [--proton] [--gmail] [--only=<parts>]
 *       starts a demo hub of its own for the run (as CI's `mail` job does, with --html), seeded for the flags given
 *   bun scripts/verify-mail.ts http://127.0.0.1:8700 [screenshot dir] [--html] [--big] [--proton] [--gmail] [--only=<parts>]
 *       or uses one: it must be a fresh demo hub (--demo) with its own data dir, since reading marks threads read
 * --only=in-thread,composer runs just those parts of the plain run (phone, desktop, classification, filing, html,
 * search, in-thread, recipients, composer), in the run's own order: for working on one part. A change is checked with the whole run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './browser.ts';
import { startDemoHub, until } from './demo-harness.ts';

const args = process.argv.slice(2);
const withHtml = args.includes('--html');
const bigRun = args.includes('--big');
const protonRun = args.includes('--proton');
const gmailRun = args.includes('--gmail');
const PARTS = ['phone', 'desktop', 'classification', 'filing', 'html', 'search', 'in-thread', 'recipients', 'composer'] as const;
const only = args.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const plain = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--web');
for (const o of only ?? []) if (!(PARTS as readonly string[]).includes(o)) throw new Error(`--only: no part "${o}" (${PARTS.join(', ')})`);
// Start Chromium before the hub so a cold browser launch cannot miss the large mailbox's backfill.
await using cleanup = new AsyncDisposableStack();
const { page, close } = await launch();
cleanup.defer(close);

/** A demo hub of its own when no address is given: a free port, a throwaway data dir, the mail the flags ask for. */
const seeded = { ...(bigRun && { DITHER_DEMO_MAIL_BIG: '1' }), ...(protonRun && { DITHER_DEMO_MAIL_PROTON: '1' }), ...(gmailRun && { DITHER_DEMO_MAIL_GMAIL: '1' }) };
const own = /^https?:/.test(plain[0] ?? '') ? null : await startDemoHub({ prefix: 'dither-mail-hub-', env: seeded });
if (own) cleanup.defer(() => own.stop());
const base = own?.url ?? plain[0]!;
const shots = own ? plain[0] : plain[1];
/** Whether the plain run does this part: all of them, unless --only names some. */
const runs = (part: (typeof PARTS)[number]) => !only || only.includes(part);
if (shots) mkdirSync(shots, { recursive: true });

const boot = (await fetch(`${base}/api/bootstrap`).then((r) => r.json())) as any;
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
if (boot.mail?.access?.state !== 'granted') throw new Error('this demo hub has no mail');
// A hub just started may still be on its first page (a slow server: --big).
const page1 = async (list: string) => ((await fetch(`${base}/api/mail/threads?list=${encodeURIComponent(list)}&limit=100`).then((r) => r.json())) as any).threads as any[];
// Inbox leaves mail not from a person to its Updates row (slice 8).
let inboxThreads: any[] = [];
for (let i = 0; i < 60 && !inboxThreads.some((t) => t.subject.includes('Lease renewal')); i++) {
  if (i) await Bun.sleep(500);
  inboxThreads = await page1('v:inbox:*');
}
const updateThreads = await page1('v:updates:*');
const threads = [...inboxThreads, ...updateThreads];
const byTitle = (s: string) => threads.find((t) => t.subject.includes(s))!;
const dinner = byTitle('Dinner on Friday');
const shipped = byTitle('Your order has shipped');
const lease = byTitle('Lease renewal');
const github = byTitle('libdither/dither-chat');
const garden = byTitle('The garden plan');
if (!dinner || !shipped || !lease || !github || !garden) throw new Error('the demo mail is not as seeded');
/** Mail as chats: a person's chat holds their mail, by an email route (docs/mail.md "Mail as chats"). */
let mailChats: any[] = [];
const routeOf = (address: string) => mailChats.find((c) => c.address.startsWith(address));
// The chats are made as the hub folds its first pages of mail: a hub just started (a big one for longer) has the
// threads listed before it has them.
for (let i = 0; i < 120 && !(routeOf('sam@') && routeOf('alice')); i++) {
  if (i) await Bun.sleep(500);
  mailChats = ((await fetch(`${base}/api/bootstrap`).then((r) => r.json())) as any).mail?.chats ?? [];
}
const samRoute = routeOf('sam@');
const aliceRoute = routeOf('alice');
if (!samRoute || !aliceRoute) throw new Error('the demo mail has no chats for Sam and Alice');
/** A thread's mails, oldest first, as the hub has them. */
const mailsOf = async (id: string) => ((await fetch(`${base}/api/mail/threads/${id}`).then((r) => r.json())) as any).messages as any[];
/** Sam's last mail in the dinner thread, as seeded. */
const booked = (await mailsOf(dinner.id)).at(-1);
/** A mail list in the Inbox's place, and a chat opened from it. */
const inList = (key: string, conv?: string) => `#/inbox${conv ? `/c/${encodeURIComponent(conv)}` : ''}?mail=${encodeURIComponent(key)}`;
/** A message in a chat (its id), and the chat's pane. */
const msg = (id: string) => `[id="m-${id}"]`;
const PANE = '.center .pane';

let failed = 0;
const check = (name: string, ok: unknown, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const shot = async (name: string) => shots && page.shot(`${shots}/${name}.png`);

// ------------------------------------------------------------------ input

type Pt = [number, number];
const touch = (type: string, pts: Pt[]) => page.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 6, radiusY: 6, force: 1 })) });
/** Two frames: what the input before set off has been handled and drawn. */
const drawn = () => page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
async function tap([x, y]: Pt) {
  await touch('touchStart', [[x, y]]);
  // A finger rests a moment: a press with no length at all is not a tap to every handler.
  await Bun.sleep(40);
  await touch('touchEnd', []);
  await drawn();
}
async function click([x, y]: Pt, modifiers = 0) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
    await page.send('Input.dispatchMouseEvent', { type, x, y, modifiers, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
  await drawn();
}
// A check waits for what it checks to show, never a fixed time: on a busy machine a tap can take seconds to be drawn
// (docs/testing.md, "No sleeps"). The bound only ends a run whose page never gets there.
/** Waits until `expr` holds in the page; says whether it did. */
const holds = (expr: string, ms = 15000) => page.until(expr, ms).then(
  () => true,
  () => false,
);
/** Waits until an iframe's document has finished loading (`readyState === 'complete'`) and `body` holds for it (`d`). */
const frameReady = (sel: string, body: string, ms = 15000) =>
  holds(`(() => { const d = document.querySelector(${JSON.stringify(sel)})?.contentDocument; return !!d && d.readyState === 'complete' && (${body}); })()`, ms);
/**
 * Before going somewhere: a menu, sheet or dialog is a layer with a history entry of its own, and closing it steps back
 * off that entry a moment later (phone.ts pushLayer). Going somewhere before that step lands crosses it: the address
 * says the new place and the app stays where it was. With a layer open on purpose there is nothing to wait for.
 */
const layersSettled = () => holds(`!!document.querySelector('.cm, .cm-sheet, .mc-layer, .modal, [role=dialog]') || !history.state?.layer`);
/** A right-click, or a long press on a phone: the element's own menu, once it is open. */
async function openMenuOn(sel: string) {
  await holds(`!!document.querySelector(${JSON.stringify(sel)})`);
  await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); const b = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 4, clientY: b.y + b.height / 2 })); })()`);
  await holds(`!!document.querySelector('.cm .cm-item, .cm-sheet button')`);
}
/** A long press, as a phone opens a message's menu: held until `opens` shows (the app opens it while the finger is
 * down), then lifted. */
async function hold(p: Pt, opens = '.cm .cm-item, .cm-sheet button') {
  await touch('touchStart', [p]);
  await holds(`!!document.querySelector(${JSON.stringify(opens)})`);
  await touch('touchEnd', []);
}
async function at(sel: string, pick = 'el => true'): Promise<Pt> {
  const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find(${pick})`;
  // A phone sheet can sit below the screen for several frames before it starts moving.
  // Wait for its entrance to finish before measuring the button.
  await page.until(`(() => { const el = ${find}; return !!el && !el.closest('.sheet')?.getAnimations().some(a => a.animationName === 'sheet-in'); })()`, 15000);
  const r = await page.eval<Pt | null>(`(() => {
    const el = ${find};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)];
  })()`);
  if (!r) throw new Error(`nothing matches ${sel}`);
  // Still where it was measured: a list can re-sort under it as the demo world's people write in (the inbox ranks).
  // Measured again until two looks 150 ms apart agree, so the check below and the press hit what was asked for.
  const place = `(() => { const el = ${find}; if (!el) return null; const b = el.getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()`;
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(150);
    const now = await page.eval<Pt | null>(place);
    if (!now) throw new Error(`${sel} went away`);
    if (now[0] === r[0] && now[1] === r[1]) break;
    await page.eval(`${find}?.scrollIntoView({ block: 'center' })`);
    [r[0], r[1]] = (await page.eval<Pt | null>(place)) ?? r;
  }
  // The demo world's people write in on their own, and a toast for it can sit over the target: a tap would close the
  // toast instead. Dismiss the ones in the way first.
  const covered = `(() => { const top = document.elementFromPoint(${r[0]}, ${r[1]}); return !!top?.closest('.toasts') && !${find}?.contains(top); })()`;
  if (await page.eval<boolean>(covered)) {
    await page.eval(`document.querySelectorAll('.toasts .toast-x').forEach((x) => x.click())`);
    await page.until(`!${covered}`, 5000);
  }
  // Anything else there (it moved, or something sits over it): say so here, not as a press that did nothing.
  const top = await page.eval<string | null>(`(() => { const top = document.elementFromPoint(${r[0]}, ${r[1]}); return ${find}?.contains(top) ? null : (top ? top.tagName + '.' + (top.className?.baseVal ?? top.className) : 'nothing'); })()`);
  if (top) throw new Error(`${sel} is not at ${r} (${top} is)`);
  return r;
}
const has = (sel: string) => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`);
const hash = () => page.eval<string>('location.hash');
/** On screen and not moved off it (the phone's card slides). */
const inViewJs = (sel: string) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.left < innerWidth - 20; })()`;
const inView = (sel: string) => page.eval<boolean>(inViewJs(sel));
/** Waits until a reading (the hub's answer, or what the page shows) is what `ok` wants; returns the last one. */
async function settles<T>(get: () => Promise<T>, ok: (v: T) => boolean, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v) || Date.now() > end) return v;
    await Bun.sleep(100);
  }
}

// ------------------------------------------------------------------ layout (as scripts/manual/verify-phone.ts)

// Rows meant to scroll sideways: on a phone the editor's bar is one (its view switch stays at its end).
const SIDEWAYS = '.level-picker, .ident-chips, .composer-files, .sheet-quick, pre, code, .log-view, .detail-dump, .lv-screen, .mail-chips, .me-bar';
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
async function overflowThrough(scroller: string): Promise<string[]> {
  const n = await page.eval<number>(`(() => { const el = document.querySelector(${JSON.stringify(scroller)}); return el ? Math.ceil((el.scrollHeight - el.clientHeight) / (el.clientHeight * 0.8)) : -1; })()`);
  if (n < 0) return [`no ${scroller}`];
  const found = new Set<string>();
  for (let i = 0; i <= n; i++) {
    await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(scroller)}); el.scrollTop = ${i} * el.clientHeight * 0.8; })()`);
    await drawn();
    for (const o of await overflow()) found.add(o);
  }
  await page.eval(`document.querySelector(${JSON.stringify(scroller)}).scrollTop = 0`);
  return [...found];
}

/** The theme, then a fresh load of `hash` with it. The Inbox shows mail only (its Mail filter), as mail's lists are its. */
async function theme(name: string, hash: string) {
  await layersSettled();
  await page.goto(`${base}/#/inbox`);
  await page.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: ${JSON.stringify(name)}, inboxFilter: 'mail' }))`);
  // The page before the reload is marked, so the wait below is for the new one's app, not the old one's.
  await page.eval(`window.__beforeReload = true`);
  // Start as a direct link. A hashchange here can let the old app write the chat's Back entry before the reload,
  // leaving the previous document under the chat. Let the new app put its own inbox under it.
  await page.eval(`history.replaceState(null, '', ${JSON.stringify(hash)}); location.reload()`).catch(() => {});
  await page.until(`!window.__beforeReload && !!document.querySelector('.app')`, 15000);
  // The theme took: a light one draws on a light background.
  const light = await page.eval<boolean>(`(() => { const m = getComputedStyle(document.querySelector('.sidebar')).backgroundColor.match(/\\d+(\\.\\d+)?/g).map(Number); return (m[0] * 0.3 + m[1] * 0.59 + m[2] * 0.11) > 140; })()`);
  check(`${name} is on`, light === name.includes('light'));
}

/** The mail lists' chips under the Inbox's search: how many rows they take, and their names. */
const chipRows = () =>
  page.eval<{ rows: number; chips: string }>(`(() => {
    const cs = [...document.querySelectorAll('.sidebar .mail-list-chips .chip-btn')];
    return { rows: new Set(cs.map((c) => Math.round(c.getBoundingClientRect().top))).size, chips: cs.map((c) => c.textContent.trim()).join(',') };
  })()`);
/** A thread's chat header's name: its lines, and whether all of it shows. */
const subjectBox = () =>
  page.eval<{ text: string; lines: number; whole: boolean; ellipsis: boolean }>(`(() => {
    const el = document.querySelector('.mail-thread-head .mail-subject');
    const cs = getComputedStyle(el);
    return { text: el.textContent, lines: Math.round(el.clientHeight / parseFloat(cs.lineHeight)), whole: el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1, ellipsis: cs.textOverflow === 'ellipsis' };
  })()`);
/** The aria-labels of a thread chat's header buttons. */
const headButtons = () => page.eval<string[]>(`[...document.querySelectorAll('.mail-thread-head .conv-head-actions .hdr-btn')].map((b) => b.getAttribute('aria-label'))`);
/** The Inbox's rows (with the Mail filter: people's chats and threads with more people), by key. */
const inboxRows = () => page.eval<string[]>(`[...document.querySelectorAll('.sidebar .row[data-row]')].map((r) => r.dataset.row)`);

// ------------------------------------------------------------------ the runs

async function phone(themeName: string, first: boolean) {
  const tag = `phone ${themeName}`;
  await page.size(390, 844, true);
  await theme(themeName, '#/inbox');
  await page.until(`!!document.querySelector('.app.phone')`, 15000);
  // The rail's Mail entry is gone: mail is in the Inbox, under its Mail filter (docs/mail.md "Mail as chats").
  await page.until(`!!document.querySelector('.sidebar .mail-list-chips') && document.querySelectorAll('.sidebar .row[data-row]').length >= 3`, 15000);
  // The Mail filter's Inbox: Sam's chat (his mail is in it) and the lease thread (more people, a chat of its own), and
  // none of the newsletters, which Updates holds. Ranking them is the Inbox's, not mail's. The list
  // fills in as the hub's pages land, so this waits for both rows.
  const bulk = new Set(updateThreads.map((t) => t.id));
  const rows = await settles(inboxRows, (r) => r.includes(`person:${samRoute.personId}`) && r.includes(lease.id));
  check(`${tag}: the Inbox with Mail on: Sam's chat and the lease thread, no newsletters`, rows.includes(`person:${samRoute.personId}`) && rows.includes(lease.id) && !rows.some((id) => bulk.has(id)), rows);
  check(`${tag}: no sideways overflow: the Inbox`, !(await overflow()).length, await overflow());
  const bar = await chipRows();
  check(`${tag}: the mail lists are one row of chips: Inbox, Updates, Everything, More`, bar.rows === 1 && bar.chips === 'Inbox,Updates,Everything,More', bar);
  await shot(`mail-${tag.replace(' ', '-')}-inbox`);

  // The Inbox, then Sam's chat over it, then back.
  const mails = await mailsOf(dinner.id);
  await tap(await at(`.sidebar .row[data-row="person:${samRoute.personId}"]`));
  await page.until(`!!document.querySelector(${JSON.stringify(msg(mails.at(-1).id))})`, 15000);
  // The card slides in over the Inbox: in view once it has.
  check(`${tag}: Sam's chat opens as a card over the Inbox`, await holds(`location.hash.includes('/c/') && ${inViewJs(PANE)}`), await hash());
  const shown = await page.eval<string[]>(`${JSON.stringify(mails.map((m) => m.id))}.filter((id) => document.getElementById('m-' + id))`);
  // The reader folded read mails to a line; a chat shows every one as a message (dropped: the folded snippets).
  const yours = `(document.getElementById('m-${mails.find((m) => m.addressed === 'self')?.id}')?.textContent ?? '')`;
  check(`${tag}: the thread's mails are messages in Sam's chat, yours too`, shown.length === mails.length && (await holds(`${yours}.includes('Yes, 7:30 works')`)), { shown: shown.length, mails: mails.length, yours: await page.eval<string>(yours) });
  const tags = await page.eval<string[]>(`[...document.querySelectorAll('${PANE} .mail-tag')].map((t) => t.textContent.trim())`);
  check(`${tag}: the subject is a tag where the thread starts, without its Re:`, tags.join() === 'Dinner on Friday?', tags);
  const pill = await page.eval<string>(`document.querySelector('.typing-lead .mail-pill')?.textContent ?? ''`);
  check(`${tag}: the pill over the box says the thread an answer goes into`, pill.includes('Dinner on') && pill.includes('Friday?'), pill);
  // The latest answers the mail right above it, so its quote is no reason for …: what … holds is not the quote.
  const last = msg(mails.at(-1).id);
  if (await has(`${last} .mail-quote-dots`)) {
    await tap(await at(`${last} .mail-quote-dots`));
  }
  check(`${tag}: a mail answering the one right above keeps its quote out of …`, !(await has(`${last} .chat-mail-quote`)) && !(await page.eval<boolean>(`(document.querySelector('${last}')?.textContent ?? '').includes('Should I book a table')`)));
  if (first) {
    // The tag's card: the thread in a line, its Archive and Star.
    await tap(await at(`${PANE} .mail-tag`));
    await page.until(`!!document.querySelector('.cm-sheet, .cm')`, 5000);
    const card = await page.eval<string>(`(document.querySelector('.cm-sheet') ?? document.querySelector('.cm')).textContent`);
    check(`${tag}: the subject tag opens the thread's card, with Archive and Star`, card.includes('3 mails · with Sam Rivera') && card.includes('Archive') && card.includes('Star'), card);
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await holds(`!document.querySelector('.cm-sheet, .cm')`);
    // Read here after a second in view: the hub has it read.
    const t = await settles(async () => (await page1('v:inbox:*')).find((x: any) => x.id === dinner.id), (x) => x?.unread === 0);
    check(`${tag}: read here after a second in view`, t?.unread === 0, t?.unread);
  }
  check(`${tag}: no sideways overflow: a person's chat`, !(await overflowThrough(`${PANE} .timeline-scroll`)).length, await overflowThrough(`${PANE} .timeline-scroll`));
  await shot(`mail-${tag.replace(' ', '-')}-chat`);
  await tap(await at(`${PANE} .conv-head .icon-btn.back`));
  check(`${tag}: back goes to the Inbox`, await holds(`!location.hash.includes('/c/') && ${inViewJs('.sidebar .side-scroll')}`), await hash());

  if (first) {
    // A quote that answers no mail in the chat: behind …, which shows it (Alice's garden plan answers a mail of yours
    // that is not in her chat).
    const [plan] = (await mailsOf(garden.id)).filter((m) => m.addressed !== 'self');
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(aliceRoute.id)}?m=${plan.id}`)}`);
    // A letter with a picture in it is drawn from its words, the picture among them, with no frame.
    await page.until(`(() => { const i = document.querySelector(${JSON.stringify(`${msg(plan.id)} .mail-words img.mail-pic`)}); return !!i && i.complete && i.naturalWidth > 0; })()`, 15000);
    check(`${tag}: a mail with a picture in it shows its words and the picture, not a frame`, !(await has(`${msg(plan.id)} .chat-mail-framed`)) && (await page.eval<string>(`document.querySelector(${JSON.stringify(`${msg(plan.id)} .mail-words`)})?.textContent ?? ''`)).includes('sketch of the beds'));
    check(`${tag}: the quote is folded behind …`, !(await has(`${msg(plan.id)} .chat-mail-quote`)));
    await tap(await at(`${msg(plan.id)} .mail-quote-dots`));
    await holds(`(document.querySelector(${JSON.stringify(`${msg(plan.id)} .chat-mail-quote`)})?.textContent ?? '').includes('Could you send the plan')`);
    check(`${tag}: … shows the quote`, await page.eval(`(document.querySelector(${JSON.stringify(`${msg(plan.id)} .chat-mail-quote`)})?.textContent ?? '').includes('Could you send the plan')`));
    // Show as sent frames it in place, with "Just the words" to fold it back, and it stays so for the session.
    await tap(await at(`${msg(plan.id)} .mail-open-chip`, `el => el.textContent.includes('Show as sent')`));
    check(`${tag}: … Show as sent frames it in place`, await holds(`!!document.querySelector(${JSON.stringify(`${msg(plan.id)} .chat-mail-framed .mail-html.ready`)})`));
    await tap(await at(`${msg(plan.id)} .mail-open-chip`, `el => el.textContent.includes('Just the words')`));
    check(`${tag}: Just the words folds it back to its words`, await holds(`!document.querySelector(${JSON.stringify(`${msg(plan.id)} .chat-mail-framed`)}) && !!document.querySelector(${JSON.stringify(`${msg(plan.id)} .mail-words img.mail-pic`)})`));

    // A mail written with formatting (her trip notes) is drawn with it, as elements, in her chat.
    const [trip] = await mailsOf(byTitle('Trip notes for Saturday').id);
    const tc = msg(trip.id);
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(aliceRoute.id)}?m=${trip.id}`)}`);
    await page.until(`!!document.querySelector(${JSON.stringify(`${tc} .mail-blocks`)})`, 15000);
    const drawn2 = await page.eval<{ b: string[]; ul: number; ol: number; start: string; link: string; href: string; q: string; code: string[]; pre: string; frames: number; stars: boolean }>(
      `(() => { const c = document.querySelector(${JSON.stringify(tc)}); const a = c.querySelector('.mail-blocks a[href^="https://trails"]'); return { b: [...c.querySelectorAll('.mail-blocks b')].map((x) => x.textContent), ul: c.querySelectorAll('ul.mail-wlist > li').length, ol: c.querySelectorAll('ol.mail-wlist > li').length, start: c.querySelector('ol.mail-wlist')?.getAttribute('start') ?? '', link: a?.textContent ?? '', href: a?.getAttribute('href') ?? '', q: c.querySelector('.mail-bq')?.textContent ?? '', code: [...c.querySelectorAll('.mail-blocks code')].map((x) => x.textContent), pre: c.querySelector('.mail-pre')?.textContent ?? '', frames: c.querySelectorAll('iframe').length, stars: c.textContent.includes('*Saturday*') }; })()`,
    );
    check(
      `${tag}: a formatted mail draws its bold, lists, a link with its words, a quote and code, with no frame`,
      drawn2.b.join() === 'Saturday,big' && drawn2.ul === 2 && drawn2.ol === 3 && !drawn2.start && drawn2.link === "on the park's page" && drawn2.href === 'https://trails.example/maple-ridge' && drawn2.q.includes('Pack light') && drawn2.code.includes('pack --check') && drawn2.pre.includes('pack --print list.txt') && !drawn2.frames && !drawn2.stars,
      drawn2,
    );
    // Its name at the end is folded behind …, as a text letter's is.
    check(`${tag}: a formatted mail's last line, the sender's name, is folded behind …`, (await has(`${tc} .mail-quote-dots`)) && !/Alice\s*$/.test(await page.eval<string>(`document.querySelector(${JSON.stringify(`${tc} .mail-words`)}).textContent`)));
    check(`${tag}: no sideways overflow: a formatted mail`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(' ', '-')}-formatted`);
    await page.eval('history.back()');
    await holds(`!location.hash.includes('/c/')`);
  }

  // The HTML-only message, from Everything: its text part in the chat; none of its script.
  await tap(await at('.sidebar .mail-list-chips .chip-btn', `el => el.textContent === 'Everything'`));
  await page.until(`location.hash.includes('v%3Aall')`, 5000);
  await tap(await at(`.sidebar .mail-row[data-thread="${shipped.id}"]`));
  const [order] = await mailsOf(shipped.id);
  const words = `(document.querySelector(${JSON.stringify(`${msg(order.id)} .mail-words`)})?.textContent ?? '')`;
  await page.until(`${words}.length > 10`, 15000);
  const text = await page.eval<string>(words);
  check(`${tag}: an HTML-only message shows`, text.includes('your order #4471 has shipped') && text.includes('Track your parcel'), text.slice(0, 120));
  check(
    `${tag}: with its formatting (the bold, the link's words), not the flattener's "[href]"`,
    (await page.eval<string>(`document.querySelector(${JSON.stringify(`${msg(order.id)} .mail-blocks b`)})?.textContent ?? ''`)) === 'your order #4471 has shipped' && !text.includes('[https:') && (await has(`${msg(order.id)} a[href="https://maple-hardware.example/track/4471"]`)),
    text.slice(0, 160),
  );
  check(`${tag}: none of its script shows or runs`, !/alert|evil|hacked/.test(text) && !(await page.eval(`document.title.includes('hacked')`)));
  await page.eval('history.back()');
  check(`${tag}: the browser's back goes to the list too`, await holds(`!location.hash.includes('/c/') && location.hash.includes('v%3Aall')`), await hash());
  if (first) {
    // A long subject names the thread's chat: one line, cut with an ellipsis, beside Archive and ⋯.
    await layersSettled();
    await page.eval(`location.hash = '#/inbox/c/${github.id}'`);
    // Named without its Re: (bareSubject), as every subject is drawn.
    await page.until(`document.querySelector('.mail-thread-head .mail-subject')?.textContent === ${JSON.stringify(github.subject.replace(/^Re: /, ''))}`, 10000);
    // Laid out once the head has its buttons: until then the subject has the whole width.
    const long = await settles(subjectBox, (b) => b.lines === 1 && !b.whole && b.ellipsis);
    check(`${tag}: a long subject is cut with an ellipsis, not run off the side`, long.lines === 1 && !long.whole && long.ellipsis, long);
    check(`${tag}: beside it only Archive and ⋯`, (await headButtons()).join() === 'Archive,More', await headButtons());
    await tap(await at('.mail-thread-head .hdr-btn[aria-label="More"]'));
    await page.until(`!!document.querySelector('.cm-sheet')`, 5000);
    const items = await page.eval<string>(`document.querySelector('.cm-sheet').textContent`);
    check(`${tag}: ⋯ has Star and Move to the trash`, items.includes('Star') && items.includes('Move to the trash'), items);
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await holds(`!document.querySelector('.cm-sheet')`);
    check(`${tag}: no sideways overflow: a thread's chat`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(' ', '-')}-thread-long-subject`);
    await layersSettled();
    await page.eval(`location.hash = '#/inbox'`);
    await page.until(`!location.hash.includes('/c/')`, 5000);
  }

  // Sent from More's menu, then the mail account in Accounts' one list (docs/accounts.md).
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList('v:updates:*'))}`);
  await page.until(`!!document.querySelector('.sidebar .mail-more-chip')`, 5000);
  await tap(await at('.sidebar .mail-more-chip'));
  await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
  await tap(await menuItem('Sent'));
  await page.until(`location.hash.includes('v%3Asent')`, 5000);
  await holds(`document.querySelectorAll('.sidebar .mail-row').length >= 3`);
  check(`${tag}: Sent lists what you sent`, (await page.eval<number>(`document.querySelectorAll('.sidebar .mail-row').length`)) >= 3);
  check(`${tag}: More is lit with its name`, (await page.eval<string>(`document.querySelector('.sidebar .mail-more-chip.on')?.textContent ?? ''`)).includes('Sent'));
  await layersSettled();
  await page.goto(`${base}/#/accounts`);
  await page.until(`!!document.querySelector('.acc-row [data-feature="mail"]')`, 10000);
  check(`${tag}: Accounts lists the mail account with the others, with a mail icon`, (await page.eval<string>(`document.querySelector('.acc-row:has([data-feature="mail"])').textContent`)).includes('zyan@dither.example'));
  check(`${tag}: no sideways overflow: accounts`, !(await overflow()).length, await overflow());
}

async function desktop(themeName: string) {
  const tag = `desktop ${themeName}`;
  await page.size(1400, 900);
  await theme(themeName, inList('v:all:*'));
  await page.until(`document.querySelectorAll('.sidebar .mail-row').length >= 5`, 15000);
  // The Mail page's welcome pane is gone: with no chat open the centre is the app's own (For you, say).
  check(`${tag}: no thread open yet: no chat in the centre`, !(await has(`${PANE} .conv-head`)));
  const bar = await chipRows();
  check(`${tag}: the mail lists are one row of chips: Inbox, Updates, Everything, More`, bar.rows === 1 && bar.chips === 'Inbox,Updates,Everything,More', bar);
  const mails = await mailsOf(lease.id);
  await click(await at(`.sidebar .mail-row[data-thread="${lease.id}"]`));
  await page.until(`!!document.querySelector(${JSON.stringify(`.mail-thread-pane ${msg(mails.at(-1).id)}`)})`, 15000);
  check(`${tag}: the list and the thread's chat side by side`, (await inView('.sidebar .mail-row')) && (await inView('.center .mail-thread-pane')));
  // The reader opened a folded message with its Cc; a thread's chat has every mail open, and names its people, the
  // Cc'd too, under its name.
  check(`${tag}: every mail of the thread is a message`, await page.eval<boolean>(`${JSON.stringify(mails.map((m) => m.id))}.every((id) => document.getElementById('m-' + id))`));
  const people = await page.eval<string>(`document.querySelector('.mail-thread-head .mail-people')?.textContent ?? ''`);
  check(`${tag}: under its name, the people on it, the Cc'd too`, people.includes('Alice Chen') && people.includes('Jo Park'), people);
  check(`${tag}: the thread's filing in its header: Archive, and ⋯`, (await headButtons()).join() === 'Archive,More', await headButtons());
  check(`${tag}: the open row is marked`, await has(`.sidebar .mail-row.active[data-thread="${lease.id}"]`));
  check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(' ', '-')}`);
  // The switcher finds the mailboxes.
  await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))`);
  await holds(`!!document.querySelector('.switcher-input')`);
  await page.eval(`(() => { const i = document.querySelector('.switcher-input'); i.value = 'Archive'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  check(`${tag}: Ctrl+K finds a mailbox`, await holds(`(document.querySelector('.switcher-list')?.textContent ?? '').includes('Mailbox')`));
  await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))`);
}

// ------------------------------------------------------------------ writing (slice 5)

/** Text typed into a field, as a person would (the input event the page listens for). */
const type = (sel: string, text: string) =>
  page.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const key = (sel: string, k: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) =>
  page.eval(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ...${JSON.stringify(mods)}, bubbles: true, cancelable: true }))`);
/** The editor's text, as it reads. */
const bodyText = () => page.eval<string>(`(document.querySelector('.me-rich-doc')?.innerText ?? '').trim()`);
/** A key pressed for real (DevTools input) on what has focus; mods: 2 Ctrl, 8 Shift. */
async function press(key: string, code: string, vk: number, modifiers = 0) {
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
}
/**
 * Text typed into the editor as a person would: in place of everything there (`all`), at the start, above a reply's
 * quote (`start`), or wherever the editor left its caret (`caret`).
 */
async function typeBody(text: string, where: 'all' | 'start' | 'caret' = 'all') {
  await page.eval(`(() => { const d = document.querySelector('.me-rich-doc'); d.focus(); ${where === 'start' ? "getSelection().collapse(d.querySelector('p') ?? d, 0);" : ''} })()`);
  if (where === 'all') {
    // Ctrl+A updates ProseMirror's own selection synchronously before Delete (execCommand('selectAll') waits on selectionchange).
    await press('a', 'KeyA', 65, 2);
    await press('Delete', 'Delete', 46);
  }
  if (text) await page.send('Input.insertText', { text });
}
/** The text "Here they are." with `word` selected (ProseMirror follows the page's selection). */
const selectWord = (word: string) =>
  page.eval(`(() => { const d = document.querySelector('.me-rich-doc'); d.focus(); const w = document.createTreeWalker(d, NodeFilter.SHOW_TEXT); for (let n; (n = w.nextNode()); ) { const i = n.data.indexOf(${JSON.stringify(word)}); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + ${word.length}); getSelection().removeAllRanges(); getSelection().addRange(r); return true; } } return false; })()`);
const chippedJs = (email: string) => `[...document.querySelectorAll('.mc-chip')].some((c) => c.textContent.includes(${JSON.stringify(email)}))`;
const chipped = (email: string) => page.eval<boolean>(chippedJs(email));
const outbox = async () => ((await fetch(`${base}/api/mail/outbox`).then((r) => r.json())) as any).items as any[];
const threadNow = async (id: string) => (await fetch(`${base}/api/mail/threads/${id}`).then((r) => r.json())) as any;
/** A file for the file picker, through the browser's own protocol. */
async function pickFile(sel: string, path: string) {
  const r = await page.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(sel)})` });
  await page.send('DOM.setFileInputFiles', { files: [path], objectId: r.result.objectId });
}

/** The chat's box, and its send button once there is something to send. */
const BOX = '.composer textarea';
const SEND = '.composer .send-btn[data-track="send"]';
/** Words typed into the chat's box as a person would. */
async function typeInBox(text: string) {
  await page.eval(`document.querySelector(${JSON.stringify(BOX)}).focus()`);
  await page.send('Input.insertText', { text });
  await page.until(`document.querySelector(${JSON.stringify(BOX)}).value === ${JSON.stringify(text)}`, 5000);
}

/**
 * Sam's chat on a phone. The light run answers from the chat's box (the reader's Reply bar is gone: the box under the
 * subject pill is the reply) and opens the full editor from a mail's menu; the dark run sends from the full editor.
 */
async function composer(themeName: string, full: boolean) {
  const tag = `composer phone ${themeName}`;
  await page.size(390, 844, true);
  await theme(themeName, `#/inbox/c/${encodeURIComponent(samRoute.id)}`);
  const mails = await mailsOf(dinner.id);
  // Sam's "Booked for 7:30", as seeded: the mail the full editor answers (Sam answers the box's mail by himself).
  const theirs = mails.find((m) => m.id === booked.id)!;
  await page.until(`!!document.querySelector(${JSON.stringify(msg(theirs.id))})`, 15000);
  if (!full) {
    // The box answers on the thread the pill names; held for Undo under the chat's messages, as a mail sent from Mail.
    const lead = await page.eval<{ pill: string; placeholder: string }>(`({ pill: document.querySelector('.typing-lead .mail-pill')?.textContent ?? '', placeholder: document.querySelector(${JSON.stringify(BOX)}).placeholder })`);
    check(`${tag}: the box's pill names the thread it answers`, lead.pill.includes('Friday?'), lead);
    const words = 'Running ten minutes late.';
    await typeInBox(words);
    await tap(await at(SEND));
    await page.until(`!!document.querySelector('.mail-sends .mail-send.held')`, 10000);
    const held = await page.eval<string>(`document.querySelector('.mail-sends .mail-send.held').textContent`);
    check(`${tag}: the box's mail is held, with Undo and Send now`, held.includes(words) && held.includes('Friday?') && /Sending in \d+ s/.test(held) && held.includes('Undo') && held.includes('Send now'), held);
    check(`${tag}: and the box is empty`, (await page.eval<string>(`document.querySelector(${JSON.stringify(BOX)}).value`)) === '');
    check(`${tag}: no sideways overflow: held`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(/ /g, '-')}-held-in-chat`);
    // Back slides the chat to the edge of the screen but keeps its timeline mounted.
    check(`${tag}: the inline countdown needs no second Undo`, !(await has('.mc-out.held')));
    await tap(await at(`${PANE} .conv-head .icon-btn.back`));
    await page.until(`!location.hash.includes('/c/') && !!document.querySelector('.mc-out.held .mc-undo')`);
    const strip = await page.eval<string>(`document.querySelector('.mc-out.held').textContent`);
    check(`${tag}: the same send has a countdown and both controls in the inbox`, strip.includes('Friday?') && /in \d+ s/.test(strip) && strip.includes('Send now'), strip);
    await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(samRoute.id)}`)}`);
    await page.until(`${inViewJs('.mail-send.held .mail-send-state')} && !document.querySelector('.mc-out.held')`);
    check(`${tag}: returning puts Undo back under the message`, await has('.mail-send.held [data-track="mail undo"]'));
    const covered = await page.eval<string[]>(`[...document.querySelectorAll('.mail-send.held .link-btn')].filter((b) => { const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !b.contains(top); }).map((b) => b.textContent.trim() + ' under ' + (document.elementFromPoint(b.getBoundingClientRect().x + 4, b.getBoundingClientRect().y + 4)?.closest('[class]')?.className ?? 'nothing'))`);
    check(`${tag}: the chat's held line can be tapped: nothing over its Undo and Send now`, !covered.length, covered);
    // Pressed as a tap would if nothing were over them, so what they do is checked all the same.
    const press = (label: string) => page.eval(`[...document.querySelectorAll('.mail-send.held .link-btn')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
    await press('Undo');
    await holds(`!document.querySelector('.mail-send.held') && document.querySelector(${JSON.stringify(BOX)}).value === ${JSON.stringify(words)}`);
    check(`${tag}: Undo puts the words back in the box`, !(await has('.mail-send.held')) && (await page.eval<string>(`document.querySelector(${JSON.stringify(BOX)}).value`)) === words);
    check(`${tag}: nothing went`, !(await outbox()).some((o: any) => o.state === 'sent' && o.threadId === dinner.id));
    await tap(await at(SEND));
    await page.until(`!!document.querySelector('.mail-send.held')`, 10000);
    await press('Send now');
    let mine: any = null;
    for (let i = 0; i < 60 && !mine; i++) {
      await Bun.sleep(250);
      mine = (await mailsOf(dinner.id)).find((m) => m.addressed === 'self' && !mails.some((x) => x.id === m.id));
    }
    check(`${tag}: Send now sends it into the thread, as a reply`, !!mine && mine.subject === 'Re: Dinner on Friday?', mine?.subject);
    if (mine) await holds(`!!document.querySelector(${JSON.stringify(msg(mine.id))}) && !document.querySelector('.mail-send')`);
    check(`${tag}: and the chat shows it as its message, the sending line gone`, !!mine && (await has(msg(mine.id))) && !(await has('.mail-send')));
  }
  // What went to the thread before (the box's mail, in the light run).
  const sentTo = async () => (await outbox()).filter((o: any) => o.state === 'sent' && o.threadId === dinner.id).length;
  const sentBefore = await sentTo();
  // The full editor, from the mail's menu (a long press on a phone): what the reader's Reply opened.
  // On its first words: its middle is a link, whose own menu a press there opens.
  const bookedBody = `${msg(theirs.id)} .msg-body`;
  await at(bookedBody, `el => el.textContent.includes('Booked for 7:30')`);
  await hold(await page.eval<Pt>(`(() => { const b = document.querySelector(${JSON.stringify(bookedBody)}).getBoundingClientRect(); return [Math.round(b.x + 16), Math.round(b.y + 10)]; })()`));
  await tap(await menuItem('Reply in the full editor'));
  await page.until(`!!document.querySelector('.mc-layer.phone .me-rich-doc')`, 15000);
  check(`${tag}: Reply in the full editor opens it full screen`, await inView('.mc-layer.phone .mc'));
  // The quote is the document's own text (a plain original): the attribution, then a mail quote, nested as it was.
  const filled = await page.eval<{ to: string; subject: string; quote: boolean; nested: number; island: boolean }>(
    `({ to: [...document.querySelectorAll('.mc-chip')].map((c) => c.textContent).join(','), subject: document.querySelector('.mc-subject').value, quote: /Sam Rivera <sam@rivera\\.example> wrote:$/.test([...document.querySelectorAll('.me-rich-doc > p')].find((p) => p.textContent.trim())?.textContent ?? '') && (document.querySelector('.me-rich-doc > blockquote')?.textContent ?? '').includes('Booked for 7:30'), nested: document.querySelectorAll('.me-rich-doc blockquote blockquote').length, island: !!document.querySelector('.me-island') })`,
  );
  check(`${tag}: To, the subject and the quote are filled in, the quote as text to trim or answer in`, filled.to.includes('Sam Rivera') && filled.subject === 'Re: Dinner on Friday?' && filled.quote && filled.nested === 2 && !filled.island, filled);
  // Markdown says it as Markdown does: `>` lines, a bar for each level, and `<` drawn as itself.
  await tap(await at('.me-mode', `el => el.textContent === 'Markdown'`));
  await holds(`!!document.querySelector('.me-markdown.shown .md-quote-in2')`);
  const mdQuote = await page.eval<{ text: string; levels: number }>(`({ text: (document.querySelector('.me-markdown .cm-content')?.innerText ?? '').replace(/\u2060/g, '').slice(0, 200), levels: document.querySelectorAll('.me-markdown .md-quote-in2').length })`);
  check(`${tag}: Markdown quotes it with a bar for each level, the address in <>`, mdQuote.levels > 0 && mdQuote.text.includes('<sam@rivera.example>') && !mdQuote.text.includes('&lt;'), mdQuote);
  await tap(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown .me-rich-doc blockquote')`);
  check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}`);
  if (!full) {
    await tap(await at('.mc-head .icon-btn'));
    check(`${tag}: ✕ closes it`, await holds(`!document.querySelector('.mc-layer')`));
    return;
  }
  // A Bcc line opened by mistake goes away again while it is empty; Bcc beside To brings it back.
  await tap(await at('.mc-more .link-btn', `el => el.textContent === 'Bcc'`));
  check(`${tag}: an empty Bcc line has a ✕`, (await has('#mc-bcc')) && (await has('.mc-row-x[aria-label="Remove the Bcc line"]')));
  await tap(await at('.mc-row-x[aria-label="Remove the Bcc line"]'));
  check(`${tag}: ✕ takes the Bcc line away, and Bcc is offered again`, !(await has('#mc-bcc')) && (await page.eval<boolean>(`[...document.querySelectorAll('.mc-more .link-btn')].some((b) => b.textContent === 'Bcc')`)));
  // A Cc typed in, the text, a file.
  await tap(await at('.mc-more .link-btn', `el => el.textContent === 'Cc'`));
  await type('#mc-cc', 'jo@park.example');
  await key('#mc-cc', 'Enter');
  check(`${tag}: a typed Cc becomes a chip`, await holds(chippedJs('jo@park.example')));
  // Backspace at the start of the box opens the chip back into text, its last letter gone; Ctrl+Z puts it back.
  await key('#mc-cc', 'Backspace');
  check(`${tag}: Backspace opens the chip back into text, a letter gone`, await holds(`document.querySelector('#mc-cc').value === 'jo@park.exampl' && !${chippedJs('jo@park')}`));
  // It puts the caret back in the box in the next frame (ComposerCard): that frame has run before the body is typed in,
  // or it takes the caret from the body.
  await drawn();
  await key('#mc-cc', 'z', { ctrlKey: true });
  check(`${tag}: Ctrl+Z makes it a chip again`, await holds(`document.querySelector('#mc-cc').value === '' && ${chippedJs('jo@park.example')}`));
  // The reply goes with its bold (Ctrl+B, as in any mail app), written where the caret starts: above the quote, on a
  // line of its own (not at the end of "… wrote:").
  await typeBody('See you at ', 'caret');
  const lines = await page.eval<string[]>(`[...document.querySelectorAll('.me-rich-doc > p')].map((p) => p.textContent)`);
  check(`${tag}: the caret starts on the line above the quote`, lines[0] === 'See you at ' && lines.some((l) => /wrote:$/.test(l)), lines.slice(0, 3));
  await press('b', 'KeyB', 66, 2);
  await page.send('Input.insertText', { text: '7:30' });
  await press('b', 'KeyB', 66, 2);
  await page.send('Input.insertText', { text: '!' });
  check(`${tag}: Ctrl+B writes bold`, (await page.eval<string>(`document.querySelector('.me-rich-doc strong')?.textContent ?? ''`)) === '7:30');
  const file = join(tmpdir(), `verify-mail-ticket-${process.pid}.txt`);
  writeFileSync(file, 'Table for two, 7:30, under Rivera.');
  await pickFile('.mc-foot input[type=file]', file);
  await page.until(`!!document.querySelector('.mc-files .composer-file[data-status="done"]')`, 15000);
  check(`${tag}: an attached file uploads`, await has('.mc-files .composer-file[data-status="done"]'));
  // Send: held, with Undo; Undo brings the draft back as it was.
  await tap(await at('.mc-send'));
  await page.until(`!document.querySelector('.mc-layer') && !!document.querySelector('.mc-strip .mc-out.held')`, 10000);
  check(`${tag}: Send closes it and says "Sending… Undo"`, (await page.eval<string>(`document.querySelector('.mc-strip').textContent`)).includes('Undo'));
  check(`${tag}: no sideways overflow: the strip`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}-held`);
  await tap(await at('.mc-strip .mc-undo'));
  await page.until(`(document.querySelector('.me-rich-doc')?.innerText ?? '').startsWith('See you at 7:30!')`, 10000);
  check(`${tag}: Undo brings the draft back, file and all`, (await has('.mc-files .composer-file')) && (await chipped('jo@park.example')));
  check(`${tag}: nothing went`, (await sentTo()) === sentBefore);
  // Send again, and let it go.
  await tap(await at('.mc-send'));
  await page.until(`!!document.querySelector('.mc-strip .mc-out')`, 10000);
  const end = Date.now() + 30_000;
  while (Date.now() < end && (await sentTo()) === sentBefore) await Bun.sleep(250);
  await holds(`!!document.querySelector('.mc-strip .mc-out.sent')`);
  check(`${tag}: then "Sent"`, await has('.mc-strip .mc-out.sent'));
  // Yours, with its Cc (Sam answers it by himself a few seconds later, so it is found by being yours and new).
  let mine: any = null;
  for (let end2 = Date.now() + 10_000; Date.now() < end2 && !mine; ) {
    mine = (await mailsOf(dinner.id)).find((m) => m.addressed === 'self' && !mails.some((x) => x.id === m.id) && m.cc.some((a: any) => a.email === 'jo@park.example'));
    if (!mine) await Bun.sleep(250);
  }
  check(`${tag}: the reply joins the thread, with its Cc and its file`, !!mine && mine.hasAttachments, { cc: mine?.cc, files: mine?.hasAttachments });
  if (!mine) return;
  // With Jo on it the thread is no longer Sam's alone: it leaves his chat for one of its own (docs/mail.md "Where a
  // thread goes"), where the reply shows.
  await holds(`!document.querySelector(${JSON.stringify(msg(booked.id))})`);
  check(`${tag}: with Jo on it, the thread leaves Sam's chat`, !(await has(msg(booked.id))));
  // Its HTML part is plain (no colours or fonts) but formatted (bold): it reads as its HTML in the app's theme, not on a white sheet.
  const body = (await fetch(`${base}/api/mail/messages/${mine.id}/body`).then((r) => r.json())) as any;
  check(`${tag}: the hub calls its HTML plain and formatted`, !!body.html && body.html.plain === true && body.html.formatted === true, body.html);
  // An empty line goes as one mail apps draw (`<p><br></p>`), never as an empty <p>; the text part's quote has no Markdown escapes.
  const wentHtml = body.html ? await fetch(`${base}${body.html.url}`).then((r) => r.text()) : '';
  check(`${tag}: no empty <p> went, and the text part's quote reads as it was written`, !!body.text && !/<p[^>]*><\/p>/.test(wentHtml) && !/\\[_*[\]]/.test(body.text) && !/\]\(https?:/.test(body.text), { text: String(body.text).slice(0, 400) });
  for (const t of [themeName, themeName === 'dither-dark' ? 'dither-light' : 'dither-dark']) {
    await theme(t, `#/inbox/c/${dinner.id}?m=${mine.id}`);
    const card = msg(mine.id);
    await page.until(`!!document.querySelector(${JSON.stringify(card)})`, 10000);
    check(`composer phone ${t}: the thread's own chat shows your reply`, await has(`.mail-thread-pane ${card}`));
    // The reader folded it to a line; the chat draws its words with their formatting (from its HTML: the text part has
    // the stars, and is never read as Markdown), and its HTML behind … as "Show as sent".
    // The words without the … at the end of their last line, which opens the rest of the mail.
    const said = await page.eval<string>(`(() => { const w = document.querySelector('${card} .mail-words')?.cloneNode(true); w?.querySelectorAll('.mail-quote-dots').forEach((d) => d.remove()); return w?.textContent ?? ''; })()`);
    const bold = await page.eval<string>(`document.querySelector('${card} .mail-blocks b')?.textContent ?? ''`);
    check(`composer phone ${t}: your reply's words in the chat, its bold drawn as bold`, said.startsWith('See you at 7:30!') && bold === '7:30' && String(body.text).startsWith('See you at **7:30**!'), { said: said.slice(0, 120), bold });
    await tap(await at(`${card} .mail-quote-dots`));
    await tap(await at(`${card} .mail-open-chip`, `el => el.textContent.includes('Show as sent')`));
    await holds(`!!document.querySelector('${card} .chat-mail-sent .mail-html.ready')`);
    const shown = await page.eval<{ bold: string; bg: string; fold: boolean; text: string; app: string }>(
      `(() => { const c = document.querySelector('${card}'); const d = c?.querySelector('.mail-sheet.themed iframe')?.contentDocument; const rgb = (v) => { const e = document.createElement('i'); e.style.color = v; document.body.append(e); const x = getComputedStyle(e).color; e.remove(); return x; }; return { bold: d?.querySelector('strong')?.textContent ?? '', bg: d ? getComputedStyle(d.body).backgroundColor : '', fold: !!d?.querySelector('.dc-fold'), text: d ? getComputedStyle(d.querySelector('.dc-mail')).color : '', app: rgb(getComputedStyle(document.documentElement).getPropertyValue('--text')) }; })()`,
    );
    check(`composer phone ${t}: as sent, a formatted reply shows its bold in the app's theme (its colours, no white sheet), its quote folded`, shown.bold === '7:30' && shown.bg === 'rgba(0, 0, 0, 0)' && shown.text === shown.app && shown.fold, shown);
    await page.eval(`document.querySelector('${card}').scrollIntoView({ block: 'center' })`);
    await shot(`mail-composer-phone-${t}-formatted-reply`);
  }
}

/** Undo and a fresh load must restore the audience along with the words. Inspect both real requests on the demo hub. */
async function privateReply() {
  const route = `#/inbox/c/${encodeURIComponent(lease.id)}`;
  const pill = '[data-track="mail recipients"]';
  const words = 'Here is my private reply.';
  const ready = `!!document.querySelector('${msg((await mailsOf(lease.id))[2].id)}') && !!document.querySelector('${BOX}')`;
  const restored = `document.querySelector('${BOX}')?.value === ${JSON.stringify(words)} && document.querySelector('${pill}')?.textContent === 'Only Alice'`;
  const sends: string[][] = [];
  page.on('Network.requestWillBeSent', ({ request }) => {
    if (request.url !== base + '/api/mail/send' || !request.postData) return;
    const body = JSON.parse(request.postData);
    if (body.text === words) sends.push([...body.to, ...body.cc, ...body.bcc].map((a) => a.email));
  });
  await page.size(1400, 900);
  await theme('dither-dark', route);
  await page.until(ready);
  await typeInBox(words);
  await click(await at(pill));
  await click(await at('[data-track="only one"]', "el => el.textContent.includes('Only Alice')"));
  await page.until(restored);
  for (const step of ['original', 'after Undo and reload']) {
    await click(await at(SEND));
    await click(await at('.mail-send.held [data-track="mail undo"]'));
    await page.until(`!document.querySelector('.mail-send.held') && ${restored}`);
    if (step === 'original') {
      await theme('dither-dark', route);
      await page.until(`${ready} && ${restored}`);
    }
  }
  check('private reply: both sends addressed only to Alice', sends.length === 2 && sends.every((to) => to.length === 1 && to[0] === aliceRoute.address), sends);
  await click(await at('.composer-clear'));
  await page.until(`!document.querySelector('${BOX}').value`);
}

/**
 * The full editor in a chat, on a desktop (docs/mail.md "The full editor in a chat"): the lease thread's box opens it
 * in its own place with what it held; out into the docked window and back; Esc keeps the draft behind a "Draft" pill;
 * leaving the chat closes it; `r` opens it there again (typed as the chat is drawn, and after); the trash discards it,
 * the pill staying away. Nothing is sent.
 */
async function inThread(themeName: string) {
  const tag = `in a thread ${themeName}`;
  const ED = '.center .pane .mc-layer.inthread';
  const doc = (layer: string) => `(document.querySelector(${JSON.stringify(`${layer} .me-rich-doc`)})?.innerText ?? '').trim()`;
  const draftOf = async () => ((await fetch(`${base}/api/mail/drafts?key=${encodeURIComponent(`t:${lease.id}`)}`).then((r) => r.json())) as any).drafts[0]?.draft as { text: string; quote: boolean } | undefined;
  await page.size(1400, 900);
  // The paired desktop helper also handles clicks at document level. Use a fake for this editor session.
  const { identifier } = await page.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (window === top && location.origin === ${JSON.stringify(new URL(base).origin)}) localStorage.setItem('dither.desk', JSON.stringify({ port: 0, token: 'demo', links: true, files: false }))`,
  });
  await theme(themeName, `#/inbox/c/${encodeURIComponent(lease.id)}`);
  await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await page.eval(`(() => {
    localStorage.removeItem('dither.desk');
    window.__draftOpens = [];
    const send = window.fetch;
    window.fetch = (input, init) => {
      if (input !== 'http://127.0.0.1:0/open') return send(input, init);
      window.__draftOpens.push(JSON.parse(init.body).url);
      return Promise.resolve(Response.json({}));
    };
    window.open = () => (window.__draftOpens.push('unexpected browser window'), null);
  })()`);
  await page.until(`!!document.querySelector(${JSON.stringify(BOX)}) && document.querySelectorAll('${PANE} .msg').length >= 3`, 15000);
  check(`${tag}: the box has the way to the full editor`, await has('.composer .composer-full'));
  const words = '[Lease details](https://lease.example/details). I can sign on **Monday**.';
  await typeInBox(words);
  await click(await at('.composer .composer-full'));
  await page.until(`${doc(ED)}.includes('I can sign on Monday.') && !!document.querySelector('${ED} .mc-quote-add')`, 20000);
  const opened = await page.eval<{ box: boolean; to: string; subject: string; bold: string; quote: boolean; add: string; pills: boolean; title: string }>(
    `({ box: !!document.querySelector(${JSON.stringify(BOX)}), to: [...document.querySelectorAll('${ED} .mc-chip')].map((c) => c.textContent).join(','), subject: document.querySelector('${ED} .mc-subject')?.value ?? '', bold: document.querySelector('${ED} .me-rich-doc strong')?.textContent ?? '', quote: !!document.querySelector('${ED} .me-rich-doc blockquote, ${ED} .me-island'), add: document.querySelector('${ED} .mc-quote-add')?.textContent ?? '', pills: !!document.querySelector('${PANE} .mail-pill'), title: document.querySelector('${ED} .mc-title')?.textContent ?? '' })`,
  );
  check(`${tag}: the full editor takes the box's place, with what the box held, its Markdown read`, !opened.box && opened.bold === 'Monday' && !opened.pills, opened);
  check(`${tag}: it answers everyone on the thread, on its subject`, opened.title === 'Reply all' && opened.to.includes('Jo Park') && opened.to.includes('Alice Chen') && opened.subject === 'Re: Lease renewal', opened);
  check(`${tag}: no quote, and a way to add it`, !opened.quote && opened.add.includes('Quote'), opened);
  const fit = await page.eval<{ top: number; thread: number; h: number; pane: number; lastMsg: number }>(
    `(() => { const e = document.querySelector('${ED}').getBoundingClientRect(); const t = document.querySelector('${PANE} .timeline-scroll').getBoundingClientRect(); const m = [...document.querySelectorAll('${PANE} .msg')].pop().getBoundingClientRect(); return { top: Math.round(e.top), thread: Math.round(t.bottom), h: Math.round(e.height), pane: document.querySelector('${PANE}').clientHeight, lastMsg: Math.round(m.bottom) }; })()`,
  );
  check(`${tag}: under the thread, whose last mail is in sight right above it, and no taller than two thirds of the pane`, fit.top >= fit.thread - 1 && fit.lastMsg <= fit.top + 1 && fit.lastMsg > fit.thread - 200 && fit.h <= fit.pane * 0.66 + 1, fit);
  check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}`);
  const kept = await settles(draftOf, (d) => !!d?.text.includes('I can sign on'));
  check(`${tag}: kept as a draft at once, with no quote`, !!kept?.text.includes('I can sign on') && kept.quote === false, kept);

  const link = `${ED} .me-rich-doc a[href="https://lease.example/details"]`;
  const takeOpens = () => page.eval<string[]>('window.__draftOpens.splice(0)');
  await click(await at(link));
  const caret = await page.eval<boolean>(`getSelection().isCollapsed && document.querySelector('${link}').contains(getSelection().anchorNode)`);
  const plain = await takeOpens();
  check(`${tag}: a click places the caret in the draft link without opening it`, caret && !plain.length && !(await has('.cm-root')), { caret, plain });
  await page.send('Input.insertText', { text: ' revised ' });
  await page.until(`document.querySelector('${link}')?.textContent.includes('revised')`);
  await click(await at(link), 8);
  const shifted = await takeOpens();
  check(`${tag}: Shift-click opens the draft link through the helper exactly once`, shifted.length === 1 && shifted[0] === 'https://lease.example/details', shifted);

  // Typed on, then out into a window of its own and back: the same message.
  await click(await at(`${ED} .me-rich-doc`));
  await page.send('Input.insertText', { text: ' More to say.' });
  await page.until(`${doc(ED)}.includes('More to say.')`, 5000);
  await click(await at(`${ED} .mc-pop`));
  await page.until(`${doc('.mc-layer.dock')}.includes('More to say.')`, 20000);
  check(`${tag}: popped out, it is the docked window with the same words, and the box is back, empty`, !(await has(ED)) && (await page.eval<string>(`document.querySelector(${JSON.stringify(BOX)})?.value ?? 'none'`)) === '' && (await page.eval<string>(`document.querySelector('.mc-layer.dock .me-rich-doc strong')?.textContent ?? ''`)) === 'Monday');
  await shot(`mail-${tag.replace(/ /g, '-')}-popped`);
  await click(await at('.mc-layer.dock .mc-pop'));
  await page.until(`${doc(ED)}.includes('More to say.')`, 20000);
  check(`${tag}: and back into the chat`, !(await has('.mc-layer.dock')) && !(await has(BOX)));

  // Esc: back to the box, the draft kept behind a pill, which opens it again in place.
  await click(await at(`${ED} .me-rich-doc`));
  await press('Escape', 'Escape', 27);
  await page.until(`!!document.querySelector(${JSON.stringify(BOX)}) && !!document.querySelector('${PANE} .mail-draft-pill')`, 15000);
  check(`${tag}: Esc goes back to the box, and the line over it says Draft`, !(await has('.mc-layer')) && (await page.eval<string>(`document.querySelector('${PANE} .mail-draft-pill').textContent`)) === 'Draft');
  const typed = await settles(draftOf, (d) => !!d?.text.includes('More to say.'));
  check(`${tag}: the draft holds what was typed in the editor`, !!typed?.text.includes('More to say.'), typed?.text);
  await shot(`mail-${tag.replace(/ /g, '-')}-draft`);
  await click(await at(`${PANE} .mail-draft-pill`));
  await page.until(`${doc(ED)}.includes('More to say.')`, 20000);
  check(`${tag}: the pill opens the draft in the box's place`, !(await has(BOX)) && !(await has('.mc-layer.dock')));

  // Leaving the chat closes it; the draft is there on coming back, and r opens it in place: typed ahead of the chat's
  // being drawn (the page presses it as the chat's Draft pill lands, before anything a frame later has run), and after.
  await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(samRoute.id)}`)}`);
  await page.until(`!!document.querySelector(${JSON.stringify(msg(booked.id))}) && !document.querySelector('.mc-layer')`, 15000);
  check(`${tag}: leaving the chat closes it, and another chat's box has no Draft`, !(await has('.mc-layer')) && (await has(BOX)) && !(await has(`${PANE} .mail-draft-pill`)));
  await page.eval(
    `(() => { const o = new MutationObserver(() => { if (!document.querySelector('${PANE} .mail-draft-pill')) return; o.disconnect(); document.activeElement?.blur(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true })); }); o.observe(document.body, { childList: true, subtree: true }); })()`,
  );
  await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(lease.id)}`)}`);
  await page.until(`!!document.querySelector('.mc-layer .me-rich-doc')`, 20000);
  check(`${tag}: r typed as the chat is drawn opens the editor in the box's place, not in a window`, (await has(ED)) && !(await has('.mc-layer.dock')));
  await page.until(`${doc(ED)}.includes('More to say.')`, 20000);
  await click(await at(`${ED} .me-rich-doc`));
  await press('Escape', 'Escape', 27);
  await page.until(`!!document.querySelector(${JSON.stringify(BOX)}) && !!document.querySelector('${PANE} .mail-draft-pill')`, 15000);
  await page.eval(`document.activeElement?.blur()`);
  await press('r', 'KeyR', 82);
  await page.until(`${doc(ED)}.includes('More to say.')`, 20000);
  check(`${tag}: r on the thread opens its draft in the box's place`, !(await has('.mc-layer.dock')));

  // The trash discards it: the box is back, with Undo in the strip. Once that has passed the draft is gone, and its
  // pill did not come back on the way (the page counts each time it is there).
  await page.eval(
    `(() => { window.__pillBack = 0; window.__pillWatch = new MutationObserver(() => { if (document.querySelector('${PANE} .mail-draft-pill')) window.__pillBack++; }); window.__pillWatch.observe(document.body, { childList: true, subtree: true }); })()`,
  );
  // The cached draft appears before the original arrives. That adds the quote row, moves the header
  // and enables Discard once the hub copy has been checked.
  await click(await at(`${ED} .mc-discard:enabled`));
  await page.until(`!!document.querySelector(${JSON.stringify(BOX)}) && !document.querySelector('.mc-layer') && !!document.querySelector('.mc-out.discarded .mc-undo')`, 15000);
  check(`${tag}: discarded, the box is back with no Draft over it, and the strip offers Undo`, !(await has(`${PANE} .mail-draft-pill`)));
  const left = await settles(draftOf, (d) => !d);
  await holds(`!document.querySelector('.mc-out.discarded')`, 30000);
  const back = await page.eval<number>(`(window.__pillWatch.disconnect(), window.__pillBack)`);
  check(`${tag}: its Undo over, the draft is gone, and its pill never came back`, !(await has(`${PANE} .mail-draft-pill`)) && !left && back === 0, { left: !!left, back });
}

async function composerDesktop(themeName: string, full: boolean) {
  const tag = `composer desktop ${themeName}`;
  await page.size(1400, 900);
  await theme(themeName, inList('v:all:*'));
  await page.until(`document.querySelectorAll('.sidebar .mail-row').length >= 5`, 15000);
  // Mail's ✎ is gone with its page: the Inbox's + (New message) has New email.
  await click(await at('.sidebar .side-new'));
  await page.until(`[...document.querySelectorAll('.switcher-row')].some((r) => r.textContent.includes('New email'))`, 5000);
  await click(await at('.switcher-row', `el => el.textContent.includes('New email')`));
  await page.until(`!!document.querySelector('.mc-layer.dock #mc-to')`, 15000);
  const box = await page.eval<{ right: number; bottom: number; w: number }>(`(() => { const r = document.querySelector('.mc-layer.dock .mc').getBoundingClientRect(); return { right: innerWidth - r.right, bottom: innerHeight - r.bottom, w: r.width }; })()`);
  check(`${tag}: New email docks a new message at the bottom right`, box.right >= 0 && box.right < 40 && box.bottom >= 0 && box.bottom < 40 && box.w < 700, box);
  check(`${tag}: the list stays usable beside it`, await inView('.sidebar .mail-row'));
  check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}`);
  if (!full) {
    await click(await at('.mc-discard'));
    check(`${tag}: discard closes it`, await holds(`!document.querySelector('.mc-layer')`));
    return;
  }
  // To completes from the people in your mail.
  await type('#mc-to', 'sam');
  await holds(`document.querySelectorAll('.mc-hits li').length > 0`);
  check(`${tag}: To completes from your mail`, (await page.eval<string>(`document.querySelector('.mc-hits')?.textContent ?? ''`)).includes('sam@rivera.example'));
  await page.eval(`document.querySelector('.mc-hits li').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  check(`${tag}: picking one makes a chip`, await holds(chippedJs('Sam')));
  // And from the account's own server (mail.contacts; the demo's address book): someone no mail here names.
  await type('#mc-to', 'dana');
  await holds(`[...document.querySelectorAll('.mc-hits li')].some((l) => l.textContent.includes('dana@okafor.example'))`);
  check(`${tag}: To completes from the account's server too`, (await page.eval<string>(`document.querySelector('.mc-hits')?.textContent ?? ''`)).includes('Dana Okafor'));
  await key('#mc-to', 'Enter');
  check(`${tag}: Enter takes the suggestion`, await holds(chippedJs('Dana Okafor')));
  // A click on a chip opens it to edit, whole; Enter puts it back where it was.
  await click(await at('.mc-chip-name', `el => el.textContent.includes('Sam')`));
  check(`${tag}: a click opens a chip to edit, whole`, await holds(`document.querySelector('#mc-to').value === 'sam@rivera.example'`));
  await key('#mc-to', 'Enter');
  check(`${tag}: Enter puts it back where it was, with its name`, await holds(`[...document.querySelectorAll('.mc-chip-name')].map((c) => c.textContent).join(',') === 'Sam Rivera,Dana Okafor'`));
  // Resized by its bottom right corner with the mouse: the top left stays put.
  const rect = () => page.eval<{ x: number; y: number; w: number; h: number }>(`(() => { const r = document.querySelector('.mc-layer.dock').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const was = await rect();
  const [gx, gy] = await at('.mc-grip.se');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: gx, y: gy, button: 'none', buttons: 0 });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: gx, y: gy, button: 'left', buttons: 1, clickCount: 1 });
  for (const k of [1, 2, 3]) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: gx - 20 * k, y: gy - 30 * k, button: 'left', buttons: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: gx - 60, y: gy - 90, button: 'left', buttons: 0, clickCount: 1 });
  await holds(`document.querySelector('.mc-layer.dock').getBoundingClientRect().width === ${was.w - 60}`);
  const now = await rect();
  check(`${tag}: the bottom right corner resizes it, the top left staying`, now.x === was.x && now.y === was.y && now.w === was.w - 60 && now.h === was.h - 90, { was, now });
  // Maximized: the window but a gap; again: back to that size.
  await click(await at('.mc-max'));
  const big = await rect();
  check(`${tag}: maximize fills the window`, big.x === 16 && big.y === 16 && big.w === 1400 - 32 && big.h === 900 - 32, big);
  await shot(`mail-${tag.replace(/ /g, '-')}-maximized`);
  await click(await at('.mc-max'));
  const back = await rect();
  check(`${tag}: and back to the size it was`, back.w === now.w && back.h === now.h && back.x === now.x, back);
  // A screenshot pasted into the text goes in place; pasted elsewhere (the subject) it is attached, with a name.
  const paste = (sel: string) =>
    page.eval(`(async () => {
    const c = document.createElement('canvas'); c.width = 40; c.height = 30;
    const g = c.getContext('2d'); g.fillStyle = '#c63'; g.fillRect(0, 0, 40, 30);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    const t = document.querySelector(${JSON.stringify(sel)}); t.focus();
    t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  })()`);
  await page.until(`!!document.querySelector('.me-rich-doc')`, 15000);
  await paste('.me-rich-doc');
  await holds(`!!document.querySelector('.me-rich-doc img[src^="data:image/png"]')`);
  check(`${tag}: a picture pasted into the text sits in the text, not attached`, (await has('.me-rich-doc img[src^="data:image/png"]')) && !(await has('.mc-files .composer-file')));
  await paste('#mc-subject');
  await holds(`!!document.querySelector('.mc-files .composer-file[data-status="done"] img')`);
  const pasted = await page.eval<{ name: string; img: boolean }>(`(() => { const f = document.querySelector('.mc-files .composer-file'); return { name: f?.querySelector('.composer-file-name')?.textContent ?? '', img: !!f?.querySelector('img')?.naturalWidth }; })()`);
  check(`${tag}: pasted outside the text, it is attached with its thumbnail and a name`, /^Pasted picture \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.png$/.test(pasted.name) && pasted.img, pasted);
  check(`${tag}: the size counts the picture in the text`, /^≈ \d/.test(await page.eval<string>(`document.querySelector('.mc-size-btn')?.textContent ?? ''`)));
  // A file dropped on it is attached too.
  await page.eval(`(() => {
    const dt = new DataTransfer(); dt.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    const m = document.querySelector('.mc-scroll');
    for (const type of ['dragenter', 'dragover', 'drop']) m.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  })()`);
  await holds(`[...document.querySelectorAll('.mc-files .composer-file-name')].some((n) => n.textContent === 'notes.txt')`);
  check(`${tag}: a dropped file is attached`, await page.eval<boolean>(`[...document.querySelectorAll('.mc-files .composer-file-name')].some((n) => n.textContent === 'notes.txt')`));
  await shot(`mail-${tag.replace(/ /g, '-')}-pasted`);
  // Taken off again, so the draft below is as it was.
  for (let i = 0; i < 2; i++) await click(await at('.mc-files .composer-file .icon-btn[aria-label^="Remove"]'));
  await type('#mc-subject', 'Photos from Friday');
  await typeBody('Here they are.');
  // The bar shows by default; B makes the selection bold; the Markdown and HTML views show it; Ctrl+Z takes it back.
  check(`${tag}: the formatting bar shows`, await has('.me-bar .mc-fmt-bold'));
  await selectWord('they');
  await click(await at('.mc-fmt-bold'));
  check(`${tag}: B makes the selection bold`, await holds(`document.querySelector('.me-rich-doc strong')?.textContent === 'they'`));
  await click(await at('.me-mode', `el => el.textContent === 'Markdown'`));
  await holds(`!!document.querySelector('.me-markdown.shown .cm-content')`);
  const md = await page.eval<string>(`[...document.querySelectorAll('.me-markdown .cm-line')].map((l) => l.textContent).join('\\n')`);
  // Live: the bold shows bold, its ** marks shown only on the caret's line.
  check(`${tag}: the Markdown view says it as Markdown, drawn as it will look`, md.replace(/\*\*/g, '') === 'Here they are.' && (await page.eval(`document.querySelector('.me-markdown .md-strong')?.textContent.replace(/\\*/g, '') ?? ''`)) === 'they', md);
  await shot(`mail-${tag.replace(/ /g, '-')}-markdown`);
  await click(await at('.me-mode', `el => el.textContent === 'HTML'`));
  await frameReady('.me-html-preview iframe', `d.querySelector('strong')?.textContent === 'they'`);
  check(`${tag}: the HTML view shows the HTML and the mail as it arrives`, (await page.eval(`document.querySelector('.me-html .cm-content')?.textContent ?? ''`)).includes('<strong>they</strong>') && (await page.eval(`document.querySelector('.me-html-preview iframe')?.contentDocument?.querySelector('strong')?.textContent ?? ''`)) === 'they');
  check(`${tag}: no sideways overflow: the HTML view`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}-html`);
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown')`);
  check(`${tag}: back in Rich, nothing lost`, (await bodyText()) === 'Here they are.' && (await page.eval(`document.querySelector('.me-rich-doc strong')?.textContent ?? ''`)) === 'they', await bodyText());
  await page.eval(`document.querySelector('.me-rich-doc').focus()`);
  await press('z', 'KeyZ', 90, 2);
  check(`${tag}: Ctrl+Z takes the bold back`, await holds(`!document.querySelector('.me-rich-doc strong') && document.querySelector('.me-rich-doc').innerText.trim() === 'Here they are.'`), await bodyText());
  // More of the bar: a list item nests with Tab and its button shows pressed; Heading; Remove formatting; a table.
  // "- " starts a list as it is typed.
  await typeBody('-');
  await page.send('Input.insertText', { text: ' ' });
  await page.send('Input.insertText', { text: 'one' });
  await press('Enter', 'Enter', 13);
  await page.send('Input.insertText', { text: 'two' });
  await press('Tab', 'Tab', 9);
  check(`${tag}: Tab nests a list item`, await holds(`document.querySelector('.me-rich-doc ul ul li')?.textContent === 'two'`));
  await holds(`document.querySelector('.me-bar .mc-fmt-bullets')?.getAttribute('aria-pressed') === 'true'`);
  check(`${tag}: the bullets button shows pressed in a list`, (await page.eval(`document.querySelector('.me-bar .mc-fmt-bullets').getAttribute('aria-pressed')`)) === 'true');
  await press('Tab', 'Tab', 9, 8);
  check(`${tag}: Shift+Tab takes it back out`, await holds(`!document.querySelector('.me-rich-doc ul ul') && document.querySelectorAll('.me-rich-doc ul li').length === 2`));
  // Heading, Remove formatting, colour, code, alignment and tables are behind ⋯, which keeps the bar to one row.
  check(`${tag}: the less used buttons wait behind ⋯`, !(await has('.me-bar .mc-fmt-heading')) && !(await has('.me-bar .mc-fmt-table')) && (await has('.me-bar .me-more')));
  await click(await at('.me-more'));
  await typeBody('Plan for Friday');
  await click(await at('.mc-fmt-heading'));
  check(`${tag}: Heading makes the line a heading`, (await page.eval(`document.querySelector('.me-rich-doc h1')?.textContent ?? ''`)) === 'Plan for Friday');
  await click(await at('.mc-fmt-clear'));
  check(`${tag}: Remove formatting takes the heading off`, !(await has('.me-rich-doc h1')) && (await bodyText()) === 'Plan for Friday');
  await typeBody('Plan:');
  await press('Enter', 'Enter', 13);
  await click(await at('.mc-fmt-table'));
  await holds(`!!document.querySelector('.me-rich-doc table')`);
  await page.send('Input.insertText', { text: 'Day' });
  await click(await at('.me-mode', `el => el.textContent === 'HTML'`));
  await frameReady('.me-html-preview iframe', `!!d.querySelector('th')`);
  const cell = await page.eval<{ th: string; border: string }>(`(() => { const d = document.querySelector('.me-html-preview iframe')?.contentDocument; const td = d?.querySelector('td'); return { th: d?.querySelector('th')?.textContent ?? '', border: td ? getComputedStyle(td).borderTopWidth + ' ' + getComputedStyle(td).borderTopStyle : '' }; })()`);
  check(`${tag}: a table goes with its lines`, cell.th.trim() === 'Day' && cell.border === '1px solid', cell);
  await shot(`mail-${tag.replace(/ /g, '-')}-table`);
  // An edit in the HTML view brings the table back as a table, not a sealed block of HTML.
  await page.eval(`document.querySelector('.me-html .cm-content').focus()`);
  await press('End', 'End', 35, 2);
  await page.send('Input.insertText', { text: '\n<p>After the table</p>' });
  // In the view; switching views puts what it holds into the document (MailEditor flush), pause or not.
  await holds(`(document.querySelector('.me-html .cm-content')?.textContent ?? '').includes('After the table')`);
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown')`);
  check(`${tag}: edited in HTML, a table comes back a table`, (await has('.me-rich-doc table')) && !(await has('.me-rich-doc .me-island')) && (await bodyText()).includes('After the table'), await bodyText());
  // Alignment survives an edit in the Markdown view (written there as a small piece of HTML).
  await typeBody('Centred');
  await click(await at('.mc-fmt-align'));
  await click(await at('.me-mode', `el => el.textContent === 'Markdown'`));
  await holds(`!!document.querySelector('.me-markdown.shown .cm-content')`);
  await page.eval(`document.querySelector('.me-markdown .cm-content').focus()`);
  await press('End', 'End', 35, 2);
  await page.send('Input.insertText', { text: '\n\nNext' });
  await holds(`(document.querySelector('.me-markdown .cm-content')?.textContent ?? '').includes('Next')`);
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown')`);
  check(`${tag}: edited in Markdown, centred text stays centred`, (await page.eval(`document.querySelector('.me-rich-doc p[style*="center"]')?.textContent ?? ''`)) === 'Centred', await page.eval(`document.querySelector('.me-rich-doc').innerHTML.slice(0, 300)`));
  // Plain: the fourth view, plain text only, kept with the draft; no pictures choice; Rich again undoes it.
  await click(await at('.me-mode', `el => el.textContent === 'Plain'`));
  await holds(`!!document.querySelector('.me-plain.shown .cm-content')`);
  const plainDraft = async () => ((await fetch(`${base}/api/mail/drafts`).then((r) => r.json())) as any).drafts.find((x: any) => x.draft.subject === 'Photos from Friday')?.draft;
  let pd: any = null;
  for (let i = 0; i < 30 && !pd?.plainOnly; i++) (await Bun.sleep(200), (pd = await plainDraft()));
  check(`${tag}: Plain shows the text as it goes, with no formatting buttons, and the draft says plain text only`, !!pd?.plainOnly && !(await has('.me-bar .mc-fmt-bold')) && (await page.eval<string>(`document.querySelector('.me-plain .cm-content')?.textContent ?? ''`)).includes('Centred'), pd?.plainOnly);
  // The centred line is a piece of HTML in Markdown; plain text has it as words only.
  const plainShown = await page.eval<string>(`document.querySelector('.me-plain .cm-content')?.textContent ?? ''`);
  check(`${tag}: Plain has no HTML tags in it`, !/<\/?[a-z][^>]*>/i.test(plainShown), plainShown.slice(0, 200));
  await shot(`mail-${tag.replace(/ /g, '-')}-plain`);
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown')`);
  for (let i = 0; i < 30 && pd?.plainOnly; i++) (await Bun.sleep(200), (pd = await plainDraft()));
  check(`${tag}: back to Rich, it is HTML again`, pd?.plainOnly === false || pd?.plainOnly === undefined, pd?.plainOnly);
  await typeBody('Here they are.');
  // Closed: kept as a draft, which the Drafts line opens again. Closing writes back what was typed (ComposerCard close).
  await click(await at('.mc-head .icon-btn'));
  await holds(`!!document.querySelector('.mail-drafts-line')`);
  const draftsLine = await page.eval<string>(`document.querySelector('.mail-drafts-line')?.textContent ?? ''`);
  check(`${tag}: closing keeps a draft`, draftsLine.includes('1 draft'), { draftsLine, drafts: ((await fetch(`${base}/api/mail/drafts`).then((r) => r.json())) as any).drafts.map((d: any) => [d.key, d.draft.kind, d.draft.subject, d.draft.text.slice(0, 40), d.draft.html?.slice(0, 80)]) });
  await click(await at('.mail-drafts-line'));
  await click(await at('.cm-item, .context-menu button, [role=menuitem]', `el => el.textContent.includes('Photos from Friday')`));
  await holds(`(document.querySelector('.me-rich-doc')?.innerText ?? '').trim() === 'Here they are.'`);
  check(`${tag}: the draft opens again as it was`, (await page.eval(`document.querySelector('.mc-subject')?.value`)) === 'Photos from Friday' && (await bodyText()) === 'Here they are.');
  // Discarded: Undo in the strip brings it back; once that is over, the draft is gone.
  await click(await at('.mc-discard'));
  await holds(`!document.querySelector('.mc-layer') && !!document.querySelector('.mc-out.discarded .mc-undo')`);
  check(`${tag}: discarding offers Undo, and the Drafts line leaves it out`, (await has('.mc-out.discarded .mc-undo')) && !(await has('.mail-drafts-line')));
  await click(await at('.mc-out.discarded .mc-undo'));
  await holds(`(document.querySelector('.me-rich-doc')?.innerText ?? '').trim() === 'Here they are.'`);
  check(`${tag}: Undo brings the discarded draft back`, (await bodyText()) === 'Here they are.');
  await click(await at('.mc-discard'));
  // Once its Undo has gone by, the hub lets the draft go.
  await holds(`!document.querySelector('.mc-out.discarded')`, 30_000);
  const left = await settles(async () => ((await fetch(`${base}/api/mail/drafts`).then((r) => r.json())) as any).drafts as any[], (d) => !d.length);
  check(`${tag}: after its Undo, the draft is gone`, !(await has('.mail-drafts-line')) && !(await has('.mc-out.discarded')) && !left.length, left.length);
  await forwardWithPictures(tag);
  await leftAsLeft(tag);
}

/** A reply emptied on purpose stays empty when it is opened again. */
async function leftAsLeft(tag: string) {
  const [, , jo] = await mailsOf(lease.id);
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList('v:all:*', lease.id))}`);
  await page.until(`!!document.querySelector(${JSON.stringify(`.mail-thread-pane ${msg(jo.id)}`)})`, 15000);
  // The reader's Reply is the chat's box; the full editor, where a reply can be emptied, is in the mail's menu.
  const reply = async () => {
    await openMenuOn(`${msg(jo.id)} .msg-body`);
    await click(await menuItem('Reply all in the full editor'));
    await page.until(`!!document.querySelector('.me-rich-doc')`, 15000);
  };
  await reply();
  check(`${tag}: a reply starts with its quote`, await holds(`!!document.querySelector('.me-rich-doc blockquote, .me-island')`));
  await typeBody('');
  check(`${tag}: emptying removes the quote`, await holds(`!document.querySelector('.me-rich-doc blockquote, .me-island') && !!document.querySelector('.mc-quote-add')`));
  // Its chat is open beside the list, so it opened in the box's place: there ✕ is "Back to the box".
  await click(await at('.mc-head .icon-btn', `el => /^(Close|Back to the box)/.test(el.getAttribute('aria-label') ?? '')`));
  await holds(`!document.querySelector('.mc-layer')`);
  await reply();
  const reopened = () => page.eval<{ quote: boolean; island: boolean; add: boolean }>(`({ quote: !!document.querySelector('.me-rich-doc blockquote'), island: !!document.querySelector('.me-island'), add: !!document.querySelector('.mc-quote-add') })`);
  await holds(`!!document.querySelector('.mc-quote-add')`);
  const again = await reopened();
  check(`${tag}: emptied and closed, it opens again empty, with "Quote" to put the quote back`, again.add && !again.quote && !again.island, again);
  await click(await at('.mc-discard'));
  // Its "Discarded · Undo" strip gone, and the draft with it: nothing left over for the checks after.
  await holds(`!document.querySelector('.mc-layer') && !document.querySelector('.mc-out.discarded')`);
  check(`${tag}: discarded, the emptied reply is gone`, !(await has('.mc-out.discarded')));
}

/** A big newsletter forwarded: its layout comes along, trackers gone; Embed sends its pictures inside the mail. */
async function forwardWithPictures(tag: string) {
  const sale = (await page1('v:updates:*')).find((t) => t.subject.includes('winter sale'));
  if (!sale) return check(`${tag}: the store newsletter is in Updates`, false);
  const [news] = await mailsOf(sale.id);
  const card = msg(news.id);
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList('v:updates:*', sale.id))}`);
  // A designed newsletter is drawn from its words, its pictures among them, with no frame: long, so cut at about a
  // screen with Show all (its words come with its body, once it is near the view).
  const pics = `document.querySelectorAll(${JSON.stringify(`${card} .mail-words img.mail-pic`)}).length`;
  await page.until(`!!document.querySelector(${JSON.stringify(`${card} .mail-words.mail-long`)}) && ${pics} > 0`, 15000);
  check(`${tag}: a designed newsletter shows its words and pictures, not a frame`, !(await has(`${card} .chat-mail-framed`)));
  const cut = await page.eval<{ box: number; whole: number }>(`(() => { const w = document.querySelector('${card} .mail-words'); return { box: w.clientHeight, whole: w.scrollHeight }; })()`);
  check(`${tag}: cut at about a screen, with Show all and Show as sent under it`, cut.box <= 520 && cut.whole > cut.box && (await page.eval<string>(`document.querySelector('${card} .mail-all')?.textContent ?? ''`)) === 'Show allShow as sent', cut);
  // Its picture bar, over the words: this mail's own choice (none, the ones unlikely to tell, all), from ⋯.
  await click(await at('.mail-img-more'));
  const picMenu = await page.eval<string[]>(`[...document.querySelectorAll('[role=menuitemradio]')].map((e) => e.textContent.trim())`);
  check(`${tag}: the picture bar's ⋯ offers this mail none, only the ones unlikely to tell, or all`, ['No pictures', 'Only the ones unlikely to tell', 'All pictures'].every((x) => picMenu.includes(x)), picMenu);
  // A choice draws the words again: every picture a box of its shape that says what it shows, then pictures again.
  const heldBoxes = `document.querySelectorAll(${JSON.stringify(`${card} .mail-words .mail-pic.held`)}).length`;
  await click(await at('[role=menuitemradio]', `el => el.textContent.trim() === 'No pictures'`));
  check(`${tag}: No pictures, for this mail only: its bar says so, and its words hold a box for each`, await holds(`/not loaded/.test(document.querySelector('.mail-img-banner')?.textContent ?? '') && ${pics} === 0 && ${heldBoxes} > 0`), await page.eval(`[document.querySelector('.mail-img-banner')?.textContent, ${pics}, ${heldBoxes}]`));
  await click(await at('.mail-img-more'));
  await click(await at('[role=menuitem]', `el => el.textContent.trim() === 'Back to the usual'`));
  check(`${tag}: Back to the usual loads them again`, await holds(`!/not loaded|your choice/.test(document.querySelector('.mail-img-banner')?.textContent ?? '') && ${pics} > 0`));
  // Show as sent, from the mail's menu: framed in place (the frame grows as it lays out), and taller than the pane
  // allows, so capped, with Show all, once the grown frame is measured.
  await openMenuOn(`${card} .msg-body`);
  await click(await menuItem('Show as sent'));
  await page.until(`!!document.querySelector(${JSON.stringify(`${card} .chat-mail-framed.capped .chat-mail-all`)})`, 15000);
  const cap = await page.eval<{ box: number; pane: number }>(`(() => ({ box: document.querySelector('${card} .chat-mail-cap').getBoundingClientRect().height, pane: document.querySelector('${card}').closest('.pane').clientHeight }))()`);
  check(`${tag}: Show as sent in its menu frames it in place, its height capped at about 60% of the pane, with Show all`, cap.box <= cap.pane * 0.6 + 2 && (await has(`${card} .chat-mail-framed.capped .chat-mail-all`)), cap);
  // Forward, from the mail's menu, on its words again.
  await click(await at(`${card} .mail-open-chip`, `el => el.textContent.includes('Just the words')`));
  await page.until(`!!document.querySelector(${JSON.stringify(`${card} .msg-body`)})`, 5000);
  await openMenuOn(`${card} .msg-body`);
  await click(await menuItem('Forward'));
  // Wait for the srcdoc load to finish (readyState === 'complete'), not just the first <img>: a large forwarded
  // newsletter streams into the iframe DOM, so querySelector('img[data-dc-src]') can match mid-parse.
  await frameReady('.me-island[data-kind="forward"] iframe', `!!d.querySelector('img[data-dc-src]')`);
  const isl = await page.eval<{ styled: boolean; pictures: number; trackers: number }>(`(() => { const d = document.querySelector('.me-island[data-kind="forward"] iframe')?.contentDocument; return { styled: !!d?.querySelector('.card[style*="border"]'), pictures: d?.querySelectorAll('img[data-dc-src]').length ?? 0, trackers: d ? [...d.querySelectorAll('img[data-dc-src]')].filter((i) => /track|\\/o\\//.test(i.dataset.dcSrc)).length : -1 }; })()`);
  check(`${tag}: a forward keeps its layout (style sheets inlined), its pictures, and none of its trackers`, isl.styled && isl.pictures > 60 && isl.trackers === 0, isl);
  // The footer says how its pictures from the web go, in sight however long the forward is; it opens the choice.
  // The hub's answer on which can tell (the newsletter's personal header) comes after the button draws, and widens it.
  await holds(`!!document.querySelector('.mc-foot .mc-pics-btn .mc-seg-warn')`);
  const picsBtn = await page.eval<string>(`document.querySelector('.mc-foot .mc-pics-btn')?.textContent ?? ''`);
  // Link leaves out the one that can tell unless asked: the footer counts what goes.
  check(`${tag}: the footer says how its pictures from the web go, and that the one that can tell is left out`, /^69 · Link · 1 left out$/.test(picsBtn), picsBtn);
  // The editor shows it: the one left out is faded in the forward, the rest as they are.
  const outIn = `document.querySelector('.me-island[data-kind="forward"] iframe')?.contentDocument?.querySelectorAll('img.dc-out').length ?? -1`;
  await holds(`${outIn} === 1`);
  check(`${tag}: the forward marks the picture Link leaves out`, (await page.eval<number>(outIn)) === 1, await page.eval<number>(outIn));
  // Plain shows the forward's text as it goes, not a chip.
  await click(await at('.me-mode', `el => el.textContent === 'Plain'`));
  await holds(`!!document.querySelector('.me-plain.shown .md-island-text')`);
  const plainFwd = await page.eval<string>(`document.querySelector('.me-plain .md-island-text')?.textContent ?? ''`);
  check(`${tag}: Plain shows the forwarded message's text`, plainFwd.includes('Forwarded message') && plainFwd.includes('Northbound Outfitters'), plainFwd.slice(0, 160));
  check(`${tag}: Plain's forward can be taken out there`, await has('.me-plain .md-island-text .md-island-x'));
  // Taken out in Plain and put back: Rich again, and an HTML part again (the pictures choice is back).
  await click(await at('.me-plain .md-island-x'));
  await holds(`!document.querySelector('.me-plain .md-island-text') && !!document.querySelector('.mc-quote-add')`);
  await click(await at('.mc-quote-add'));
  await holds(`!!document.querySelector('.me-rich.shown .me-island[data-kind="forward"]') && !!document.querySelector('.mc-pics-btn')`);
  check(`${tag}: put back from Plain, the forward goes as HTML again`, (await has('.me-rich.shown .me-island[data-kind="forward"]')) && (await has('.mc-pics-btn')));
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown') && !!document.querySelector('.mc-pics-btn')`);
  await click(await at('.mc-pics-btn'));
  check(`${tag}: under Link, leaving out the one that can tell is on`, await page.eval<boolean>(`!!document.querySelector('.mc-pics-tell input')?.checked`));
  check(`${tag}: it opens the choice`, (await page.eval<string>(`document.querySelector('.mc-pics-pop')?.textContent ?? ''`)).includes('pictures from the web'));
  const linkLabel = await page.eval<string>(`[...document.querySelectorAll('.mc-seg-btn')].find((b) => b.textContent.startsWith('Link'))?.textContent ?? ''`);
  check(`${tag}: Link says on itself how many pictures can tell the original sender`, linkLabel === 'Link · 1 can tell', linkLabel);
  await click(await at('.mc-seg-btn', `el => el.textContent === 'Embed'`));
  const embedBtn = await page.eval<string>(`document.querySelector('.mc-pics-btn')?.textContent ?? ''`);
  check(`${tag}: the footer button follows the choice and counts what goes`, embedBtn === '69 · Embed · 1 left out', embedBtn);
  await click(await at('.mc-seg-btn', `el => el.textContent === 'Leave out'`));
  const allIn = `document.querySelector('.me-island[data-kind="forward"] iframe')?.contentDocument?.querySelectorAll('img[data-dc-src]').length ?? -2`;
  // The forward was put back above, starting a new srcdoc parse: wait for it to finish before comparing counts.
  await frameReady('.me-island[data-kind="forward"] iframe', `d.querySelectorAll('img[data-dc-src]').length > 0 && d.querySelectorAll('img.dc-out').length === d.querySelectorAll('img[data-dc-src]').length`);
  const dropBtn = await page.eval<string>(`document.querySelector('.mc-pics-btn')?.textContent ?? ''`);
  const marked = { dropBtn, out: await page.eval<number>(outIn), all: await page.eval<number>(allIn) };
  check(`${tag}: Leave out marks every picture from the web, and the footer counts none going`, dropBtn === '0 · Leave out' && marked.out === marked.all && marked.all > 60, marked);
  // A picture pasted with an address that has no scheme (//host) is a box in the text, marked left out like the rest;
  // a click picks it (drawn so), and Backspace takes it out again.
  await page.eval(`(() => {
    const dt = new DataTransfer(); dt.setData('text/html', '<p><img src="//pixel.example/o.gif?u=7" width="80" height="20"></p>');
    const t = document.querySelector('.me-rich-doc'); t.focus();
    t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  })()`);
  const bare = `document.querySelector('.me-rich-doc .me-pic-web[data-dc-was^="//pixel.example"]')`;
  await holds(`!!${bare}?.classList.contains('dc-out')`);
  check(`${tag}: a pasted picture whose address has no scheme is marked left out too`, await page.eval<boolean>(`!!${bare}?.classList.contains('dc-out')`));
  await click(await at('.me-rich-doc .me-pic-web[data-dc-was^="//pixel.example"]'));
  const picked = await page.eval<string>(`(() => { const b = ${bare}; return b?.classList.contains('ProseMirror-selectednode') ? getComputedStyle(b).outlineStyle : 'not picked'; })()`);
  check(`${tag}: a click picks a picture box, and it shows it is picked`, picked === 'solid', picked);
  await press('Backspace', 'Backspace', 8);
  await holds(`!${bare}`);
  check(`${tag}: Backspace takes the picked box out`, !(await has('.me-rich-doc .me-pic-web[data-dc-was^="//pixel.example"]')));
  // The click in the text closed the choice: open it again.
  await click(await at('.mc-pics-btn'));
  await click(await at('.mc-seg-btn', `el => el.textContent === 'Embed'`));
  // The one that can tell was held in the reader, so the hub has not got it: Embed leaves it out rather than fetch it.
  const embedNote = await page.eval<string>(`document.querySelector('.mc-pics-note')?.textContent ?? ''`);
  check(`${tag}: Embed says it leaves out the picture that can tell`, embedNote.includes('1 picture that can tell is left out'), embedNote);
  await click(await at('.mc-size-btn'));
  check(`${tag}: the size breakdown counts the embedded pictures`, (await page.eval<string>(`document.querySelector('.mc-size-pop')?.textContent ?? ''`)).includes('embedded'));
  await shot(`mail-${tag.replace(/ /g, '-')}-forward`);
  await click(await at('.mc-size-btn'));
  // The newsletter is kept whole (its layout is its own HTML): Edit HTML opens its HTML under its bar, Done closes it,
  // and only opening it changes nothing that goes.
  const sizeBefore = await page.eval<string>(`document.querySelector('.mc-size-btn')?.textContent ?? ''`);
  await click(await at('.me-island[data-kind="forward"] .me-island-btn', `el => el.textContent === 'Edit HTML'`));
  await holds(`!!document.querySelector('.me-island[data-kind="forward"] .me-island-code .cm-content')`);
  const nested = await page.eval<{ open: boolean; above: boolean; text: string }>(
    `(() => { const i = document.querySelector('.me-island[data-kind="forward"]'); const c = i?.querySelector('.me-island-code'); return { open: !!c?.querySelector('.cm-content') && !c.hidden, above: !!c && c.compareDocumentPosition(i.querySelector('.me-island-sheet')) === Node.DOCUMENT_POSITION_FOLLOWING, text: c?.querySelector('.cm-content')?.textContent.slice(0, 200) ?? '' }; })()`,
  );
  check(`${tag}: a forward kept whole opens its own HTML editor in place, over the forward`, nested.open && nested.above && nested.text.includes('dc-forward-head'), nested);
  await click(await at('.me-island[data-kind="forward"] .me-island-btn', `el => el.textContent === 'Done'`));
  check(`${tag}: Done closes it, and the mail is as it was`, await holds(`document.querySelector('.me-island[data-kind="forward"] .me-island-code').hidden && (document.querySelector('.mc-size-btn')?.textContent ?? '') === ${JSON.stringify(sizeBefore)}`));
  // Make it text turns the block into the document's text, the caret at its start in sight; Undo brings it back.
  await click(await at('.me-island[data-kind="forward"] .me-island-btn', `el => el.textContent === 'Make it text'`));
  await holds(`!document.querySelector('.me-island')`);
  const made = await page.eval<{ island: boolean; text: boolean; top: number }>(
    `({ island: !!document.querySelector('.me-island'), text: (document.querySelector('.me-rich-doc')?.innerText ?? '').includes('Forwarded message'), top: document.querySelector('.me-rich-doc')?.closest('.mc-scroll')?.scrollTop ?? -1 })`,
  );
  check(`${tag}: Make it text makes the forward text, the caret at its start`, !made.island && made.text && made.top >= 0 && made.top < 600, made);
  await press('z', 'KeyZ', 90, 2);
  await holds(`!!document.querySelector('.me-island[data-kind="forward"]')`);
  check(`${tag}: Undo brings the block back`, await has('.me-island[data-kind="forward"]'));
  // Markdown draws it as it arrives, under a bar that names it: not a stand-in.
  await click(await at('.me-mode', `el => el.textContent === 'Markdown'`));
  await holds(`!!document.querySelector('.me-markdown.shown .md-island-sheet iframe')`);
  const sheetBar = await page.eval<string>(`document.querySelector('.me-markdown .md-island-sheet-bar')?.textContent ?? ''`);
  check(`${tag}: Markdown shows the forward kept whole as it arrives, named as its own HTML first`, sheetBar.startsWith('Kept as its own HTML') && sheetBar.includes('Open in HTML view') && (await has('.me-markdown .md-island-sheet iframe')), sheetBar);
  await click(await at('.me-mode', `el => el.textContent === 'Rich'`));
  await holds(`!!document.querySelector('.me-rich.shown .me-island[data-kind="forward"]')`);
  await type('#mc-to', 'jo@park.example');
  await key('#mc-to', 'Enter');
  // A line typed into its HTML and sent at once with Ctrl+Enter (before the editor's pause) goes too.
  await click(await at('.me-island[data-kind="forward"] .me-island-btn', `el => el.textContent === 'Edit HTML'`));
  await holds(`document.activeElement?.closest?.('.me-island-code') != null`);
  await page.send('Input.insertText', { text: '<p>Typed just before sending</p>' });
  await press('Enter', 'Enter', 13, 2);
  await holds(`/left out/.test(document.querySelector('.mc-strip')?.textContent ?? '')`);
  const strip = await page.eval<string>(`document.querySelector('.mc-strip')?.textContent ?? ''`);
  check(`${tag}: the sending strip says how many pictures were left out`, /· 1 picture left out/.test(strip), strip);
  const end = Date.now() + 30_000;
  let sent: any = null;
  while (Date.now() < end && !sent) {
    await Bun.sleep(300);
    sent = (await threadNow(sale.id)).messages.find((m: any) => m.addressed === 'self' && m.subject.startsWith('Fwd:'));
  }
  check(`${tag}: the forward goes`, !!sent);
  if (!sent) return;
  const b = (await fetch(`${base}/api/mail/messages/${sent.id}/body`).then((r) => r.json())) as any;
  const doc = b.html ? await fetch(`${base}${b.html.url}`).then((r) => r.text()) : '';
  check(`${tag}: what was typed into its HTML just before Ctrl+Enter went`, doc.includes('Typed just before sending'));
  check(`${tag}: its pictures went inside the mail, as parts, none linked`, (doc.match(/\/cid\//g)?.length ?? 0) > 60 && !/<img[^>]+src="https?:/.test(doc) && (b.attachments ?? []).filter((a: any) => !a.inline).length === 0, { cid: doc.match(/\/cid\//g)?.length, files: b.attachments?.length });
}

// ------------------------------------------------------------------ summaries without headers (--proton)

const SCOPE_WHEELS = '.sidebar .scope-wheels .scope-wheel.kit-trigger';
const PROTON = 'acc_demo-proton';

/** The Proton-like account: its newsletter in Updates once its body came, never in Inbox; the stranger's note in Inbox. */
async function headerless(themeName: string, onPhone: boolean, first: boolean) {
  const tag = `${onPhone ? 'phone' : 'desktop'} ${themeName}: no headers on summaries`;
  const subjectsOf = async (list: string) => (await page1(list)).map((t) => t.subject as string);
  const proton = (await mailNow()).accounts.find((a) => a.id === PROTON);
  if (!proton?.address) throw new Error('no Proton-like account: start the hub with DITHER_DEMO_MAIL_PROTON=1 for --proton');
  if (first) {
    // Nothing on its summaries says it is a newsletter: only its body, fetched ahead (bodies.ts), does.
    let upd: string[] = [];
    for (let i = 0; i < 60 && !upd.some((s) => s.startsWith('Garden Club Weekly')); i++) {
      if (i) await Bun.sleep(500);
      upd = await subjectsOf(`v:updates:${PROTON}`);
    }
    const inbox = await subjectsOf(`v:inbox:${PROTON}`);
    check(`${tag}: the newsletter is in Updates once its body came`, upd.some((s) => s.startsWith('Garden Club Weekly')), upd);
    check(`${tag}: the receipt Proton sorted into Transactions is in Updates`, upd.includes('Your November statement is ready'), upd);
    check(`${tag}: Inbox keeps the stranger's note and neither of those`, inbox.includes('Found your scarf') && !inbox.some((s) => s.startsWith('Garden Club') || s.startsWith('Your November')), inbox);
  }
  if (onPhone) await page.size(390, 844, true);
  else await page.size(1400, 900);
  const rows = () => page.eval<string[]>(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].map((r) => r.textContent)`);
  await theme(themeName, UPDATES);
  await page.until(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].some((r) => r.textContent.includes('Garden Club Weekly'))`, 15000);
  check(`${tag}: Updates shows the newsletter`, (await rows()).some((r) => r.includes('Garden Club Weekly')));
  check(`${tag}: no sideways overflow: Updates`, !(await overflow()).length, await overflow());
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-proton-updates`);
  // The Inbox (its Mail filter) has the account's people but not its newsletter.
  await layersSettled();
  await page.eval(`location.hash = '#/inbox'`);
  await page.until(`document.querySelectorAll('.sidebar .row[data-row]').length >= 3`, 15000);
  check(`${tag}: Inbox does not show the newsletter`, !(await page.eval<boolean>(`[...document.querySelectorAll('.sidebar .row[data-row]')].some((r) => r.textContent.includes('Garden Club Weekly'))`)));
  check(`${tag}: no sideways overflow: Inbox`, !(await overflow()).length, await overflow());

  // Two accounts: the wheels over a mail list pick whose mail it shows, and their menu says what the rows' dots are.
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList('v:all:*'))}`);
  await page.until(`document.querySelectorAll('${SCOPE_WHEELS}').length === 2`, 15000);
  const press = onPhone ? tap : click;
  const bar = await chipRows();
  check(`${tag}: the mail lists are one row of chips`, bar.rows === 1, bar);
  // Each account has a distinctive thread. Verify both inclusion and exclusion after every switch.
  const checkScope = async (step: string, scope: string, platform: 'Email' | 'Proton' | 'All mail') => {
    await page.until(`location.hash === ${JSON.stringify(inList(`v:all:${scope}`))}`, 5000);
    const matches = (list: string[]) =>
      list.some((r) => r.includes('Dinner on Friday')) === (platform !== 'Proton') &&
      list.some((r) => r.includes('Found your scarf')) === (platform !== 'Email');
    const list = await settles(rows, matches);
    // Ignore the hidden options used to measure width. A single-account platform needs no account wheel.
    const labels = await page.eval<string>(`[...document.querySelectorAll('${SCOPE_WHEELS}')].map((r) => r.innerText.trim()).join(' › ')`);
    const expected = platform === 'All mail' ? 'All mail › All accounts' : platform;
    const filtered = matches(list);
    check(`${tag}: ${step}`, labels === expected && filtered, { labels, rows: filtered ? list.length : list });
  };
  const pickScopeOption = async (wheel: 'Platform' | 'Account', label: string) => {
    await press(await at(`${SCOPE_WHEELS}[aria-label^="${wheel}:"]`));
    await press(await at('.kit-wheel-pop button.kit-opt', `el => el.innerText.trim() === ${JSON.stringify(label)}`));
    await page.until(`!document.querySelector('.kit-wheel-pop')`, 5000);
  };
  await checkScope('the wheels say All mail, All accounts', '*', 'All mail');
  await pickScopeOption('Platform', 'Email');
  await checkScope('picking Email shows only its mail', 'k.email', 'Email');
  await pickScopeOption('Platform', 'Proton');
  await checkScope('picking Proton shows only its mail', 'k.proton', 'Proton');
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-one-account`);
  await pickScopeOption('Platform', 'All mail');
  await checkScope('All mail brings back both accounts', '*', 'All mail');
  await pickScopeOption('Account', proton.address);
  await checkScope('the account wheel shows only the selected account', PROTON, 'Proton');
  await pickScopeOption('Platform', 'All mail');
  await checkScope('All mail clears the selected account', '*', 'All mail');

  // A right-click (a long press on a phone) opens the account menu, which says what the rows' dots are.
  await openMenuOn(SCOPE_WHEELS);
  await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
  const menu = await page.eval<{ text: string; dots: string[] }>(
    `(() => { const m = document.querySelector('.cm-sheet') ?? document.querySelector('.cm'); return { text: m.textContent, dots: [...m.querySelectorAll('.cm-dot')].map((d) => getComputedStyle(d).backgroundColor) }; })()`,
  );
  const rowDot = await page.eval<string>(`(() => { const d = [...document.querySelectorAll('.sidebar .mail-row .mail-acc-dot')].find((x) => x.title === 'zyan@proton.example'); return d ? getComputedStyle(d).backgroundColor : 'none'; })()`);
  check(
    `${tag}: its menu: All accounts, each account with its rows' dot, and what the dot is`,
    ['All accounts', 'zyan@dither.example', 'zyan@proton.example', 'a dot in the account'].every((x) => menu.text.includes(x)) && menu.dots.length === 3 && menu.dots.includes(rowDot),
    { ...menu, rowDot },
  );
  check(`${tag}: no sideways overflow: the account menu`, !(await overflow()).length, await overflow());
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-account-menu`);
  await press(await menuItem(proton.address));
  await checkScope('picking an account in the menu shows only its mail', PROTON, 'Proton');
  await openMenuOn(SCOPE_WHEELS);
  await press(await menuItem('All accounts'));
  await checkScope('All accounts brings back both accounts', '*', 'All mail');
}

// ------------------------------------------------------------------ a Gmail account (--gmail)

const GMAIL_ACC = 'acc_demo-gmail';
const GMAIL_ME = 'zyan@gmail.example';

/** The Gmail account: in the account menu, its labels as mailboxes, its threads once each, archive and trash. */
async function gmail(themeName: string, onPhone: boolean, step: 'archive' | 'trash' | null) {
  const tag = `${onPhone ? 'phone' : 'desktop'} ${themeName}: Gmail`;
  const sz = onPhone ? 'phone' : 'desktop';
  const press = onPhone ? tap : click;
  const now = await mailNow();
  if (!now.accounts?.some((a: any) => a.id === GMAIL_ACC)) throw new Error('no Gmail account: start the hub with DITHER_DEMO_MAIL_GMAIL=1 for --gmail');
  const boxes = now.mailboxes.filter((b: any) => b.accountId === GMAIL_ACC);
  const boxOf = (path: string) => boxes.find((b: any) => b.path === path)!;
  const all = boxOf('[Gmail]/All Mail');
  const travel = boxOf('Travel');
  const family = boxOf('Family');
  const hubThread = async (id: string) => ((await fetch(`${base}/api/mail/threads/${id}`).then((r) => r.json())) as { thread: any }).thread;
  const settled = async (id: string, f: (t: any) => boolean, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const t = await hubThread(id);
      if (!t.pending && f(t)) return true;
      if (Date.now() > end) return false;
      await Bun.sleep(150);
    }
  };
  const once = (ts: any[]) => new Set(ts.map((t) => t.id)).size === ts.length;
  const lists = { inbox: await page1(`v:inbox:${GMAIL_ACC}`), all: await page1(`mb:${all.id}`), travel: await page1(`mb:${travel.id}`), family: await page1(`mb:${family.id}`) };
  const find = (s: string) => [...lists.inbox, ...lists.all].find((t) => t.subject.includes(s));
  const coast = find('Trip to the coast');
  check(`${tag}: one row a thread in Inbox, All Mail and each label`, Object.values(lists).every(once) && lists.all.filter((t) => t.id === coast?.id).length === 1, Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.map((t) => t.subject)])));
  check(`${tag}: a thread's labels are its own, none of Gmail's`, coast?.labels.join() === 'Travel' && lists.all.every((t) => t.labels.every((l: string) => !l.startsWith('\\'))), coast?.labels);
  check(`${tag}: All Mail is the archive (no Archive mailbox), [Gmail] has no counts`, all.role === 'all' && !boxes.some((b: any) => b.role === 'archive') && boxOf('[Gmail]').total === null);

  if (onPhone) await page.size(390, 844, true);
  else await page.size(1400, 900);
  await theme(themeName, inList('v:all:*'));
  await page.until(`document.querySelectorAll('.sidebar .mail-row[data-thread]').length >= 3`, 15000);
  const rows = () => page.eval<string[]>(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].map((r) => r.dataset.thread)`);
  /** A thread's chat over its list, as a row opens it (the list keeps its Undo). */
  const open = async (id: string, list: string) => {
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(inList(list, id))}`);
    await page.until(`!!document.querySelector('.mail-thread-pane .mail-thread-head .hdr-btn') || !!document.querySelector('${PANE} [id^="m-mml_"]')`, 15000);
  };
  /**
   * A thread filed from its chat: by the header's buttons where it is a chat of its own (Trash in its ⋯); in a
   * person's chat, by its subject tag's card (Archive, Unarchive) or a mail's menu (the trash).
   */
  const fileIt = async (id: string, what: 'Archive' | 'Move to Inbox' | 'Move to the trash') => {
    if (await has('.mail-thread-pane')) {
      const btn = (label: string) => `.mail-thread-head .hdr-btn[aria-label="${label}"]`;
      await page.until(`!!document.querySelector(${JSON.stringify(btn(what === 'Move to the trash' ? 'More' : what))})`, 15000);
      if (what !== 'Move to the trash') return press(await at(btn(what)));
      await press(await at(btn('More')));
      await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
      return press(await menuItem('Move to the trash'));
    }
    const card = msg((await mailsOf(id))[0].id);
    await page.until(`!!document.querySelector(${JSON.stringify(`${card} .mail-tag`)})`, 15000);
    if (what === 'Move to the trash') {
      await at(`${card} .msg-body`);
      if (onPhone) await hold(await page.eval<Pt>(`(() => { const b = document.querySelector(${JSON.stringify(`${card} .msg-body`)}).getBoundingClientRect(); return [Math.round(b.x + 16), Math.round(b.y + 10)]; })()`));
      else await openMenuOn(`${card} .msg-body`);
      await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
      return press(await menuItem('Move the thread to the trash'));
    }
    await press(await at(`${card} .mail-tag`));
    await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
    await press(await menuItem(what === 'Archive' ? 'Archive' : 'Unarchive'));
  };
  /** What says it was filed, with its Undo: the list's line, or a toast where the chat's own card filed it. */
  const undoLine = () => page.eval<string>(`[...document.querySelectorAll('.mail-undo, .toast')].map((e) => e.textContent).join(' | ')`);
  const undo = async () => press(await at('.mail-undo .link-btn, .toast', `el => el.textContent.includes('Undo')`));

  // The account menu, on the wheel over a mail list.
  await openMenuOn(SCOPE_WHEELS);
  await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
  const accMenu = await page.eval<string>(`(document.querySelector('.cm-sheet') ?? document.querySelector('.cm')).textContent`);
  check(`${tag}: the account menu has the Gmail account`, accMenu.includes(GMAIL_ME) && accMenu.includes('All accounts'), accMenu);
  await press(await menuItem(GMAIL_ME));
  await page.until(`location.hash.includes(${JSON.stringify(encodeURIComponent(`v:all:${GMAIL_ACC}`))})`, 5000);
  // Its Inbox as a list: the account's view (the Inbox chip is every account's, chats and all).
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList(`v:inbox:${GMAIL_ACC}`))}`);
  await page.until(`document.querySelectorAll('.sidebar .mail-row[data-thread]').length >= 2`, 10000);
  const inboxRows = await rows();
  check(`${tag}: its Inbox, each thread once`, inboxRows.includes(coast.id) && new Set(inboxRows).size === inboxRows.length, inboxRows.length);
  check(`${tag}: no sideways overflow: its Inbox`, !(await overflow()).length, await overflow());
  await shot(`mail-${sz}-${themeName}-gmail-inbox`);

  // More's menu: Inbox, the labels, Gmail's own; not `[Gmail]`, which only holds them.
  await press(await at('.sidebar .mail-more-chip'));
  await page.until(`!!document.querySelector('.cm, .cm-sheet')`, 5000);
  const items = await page.eval<string[]>(`[...(document.querySelector('.cm-sheet') ?? document.querySelector('.cm')).querySelectorAll('.cm-item, button')].map((b) => b.textContent.trim()).filter(Boolean)`);
  check(`${tag}: More's menu has its labels and Gmail's mailboxes`, ['Travel', 'Family', '[Gmail] / All Mail', '[Gmail] / Spam', '[Gmail] / Trash'].every((x) => items.includes(x)), items);
  check(`${tag}: and not [Gmail], which only holds mailboxes`, !items.includes('[Gmail]'), items);
  check(`${tag}: no sideways overflow: More's menu`, !(await overflow()).length, await overflow());
  await shot(`mail-${sz}-${themeName}-gmail-mailboxes`);
  await press(await menuItem('Travel'));
  await page.until(`location.hash.includes(${JSON.stringify(encodeURIComponent(`mb:${travel.id}`))})`, 5000);
  await page.until(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].some((r) => r.dataset.thread === ${JSON.stringify(coast.id)})`, 10000);
  const travelRows = await rows();
  check(`${tag}: a label lists its threads, each once`, travelRows.includes(coast.id) && new Set(travelRows).size === travelRows.length, travelRows.length);
  check(`${tag}: More is lit with the label's name`, (await page.eval<string>(`document.querySelector('.sidebar .mail-more-chip.on')?.textContent ?? ''`)).includes('Travel'));
  check(`${tag}: no sideways overflow: a label`, !(await overflow()).length, await overflow());
  await shot(`mail-${sz}-${themeName}-gmail-label`);

  // The reader showed the thread's labels; a chat shows no labels (dropped). The row opens the thread's chat, and no
  // Gmail system label shows anywhere on it.
  await press(await at(`.sidebar .mail-row[data-thread="${coast.id}"]`));
  await page.until(`!!document.querySelector('${PANE} [id^="m-mml_"]')`, 15000);
  const chatText = await page.eval<string>(`document.querySelector('${PANE}').textContent`);
  check(`${tag}: the thread's chat shows no \\Inbox or \\Important`, !/\\(Inbox|Important|Sent|Starred)/.test(chatText));
  check(`${tag}: no sideways overflow: its chat`, !(await overflowThrough(`${PANE} .timeline-scroll`)).length, await overflowThrough(`${PANE} .timeline-scroll`));
  await shot(`mail-${sz}-${themeName}-gmail-chat`);

  if (step === 'archive') {
    // Garden photos, from Family: Archive, Undo before it reaches Gmail, then Archive for good.
    const photos = find('Garden photos');
    await open(photos.id, `v:inbox:${GMAIL_ACC}`);
    await fileIt(photos.id, 'Archive');
    await holds(`/Archived/.test([...document.querySelectorAll('.mail-undo, .toast')].map((e) => e.textContent).join())`);
    check(`${tag}: Archive says "Archived · Undo"`, /Archived/.test(await undoLine()) && /Undo/.test(await undoLine()), await undoLine());
    await undo();
    check(`${tag}: Undo brings it back before Gmail heard of it`, await settled(photos.id, (t) => t.roles.includes('inbox')));
    await open(photos.id, `v:inbox:${GMAIL_ACC}`);
    await page.eval(`document.querySelectorAll('.toasts .toast-x').forEach((x) => x.click())`);
    await fileIt(photos.id, 'Archive');
    check(`${tag}: Archive for good: out of Inbox, in All Mail`, await settled(photos.id, (t) => !t.roles.includes('inbox') && t.roles.includes('all')));
    const [inAll, inFamily, inbox] = [await page1(`mb:${all.id}`), await page1(`mb:${family.id}`), await page1(`v:inbox:${GMAIL_ACC}`)];
    check(`${tag}: once in All Mail, still in Family, not in Inbox`, inAll.filter((t) => t.id === photos.id).length === 1 && inFamily.some((t) => t.id === photos.id) && !inbox.some((t) => t.id === photos.id));
    await shot(`mail-${sz}-${themeName}-gmail-archived`);

    // Move to Inbox from All Mail: the extractor copies it there (a move out of All Mail would delete it on Gmail).
    const before = await hubThread(photos.id);
    await open(photos.id, `mb:${all.id}`);
    await page.eval(`document.querySelectorAll('.toasts .toast-x').forEach((x) => x.click())`);
    await fileIt(photos.id, 'Move to Inbox');
    await holds(`/Moved to Inbox/.test([...document.querySelectorAll('.mail-undo, .toast')].map((e) => e.textContent).join())`);
    check(`${tag}: Move to Inbox says "Moved to Inbox · Undo"`, /Moved to Inbox/.test(await undoLine()) && /Undo/.test(await undoLine()), await undoLine());
    check(`${tag}: Move to Inbox from All Mail: in Inbox and All Mail`, await settled(photos.id, (t) => t.roles.includes('inbox') && t.roles.includes('all')));
    const back = await hubThread(photos.id);
    const [inAll2, inFamily2, inbox2] = [await page1(`mb:${all.id}`), await page1(`mb:${family.id}`), await page1(`v:inbox:${GMAIL_ACC}`)];
    const named = (ts: any[]) => ts.filter((t) => t.subject === photos.subject).length;
    check(
      `${tag}: back in Inbox once, still once in All Mail and in Family, one message`,
      named(inbox2) === 1 && inbox2.some((t) => t.id === photos.id) && named(inAll2) === 1 && inFamily2.some((t) => t.id === photos.id) && back.count === before.count && back.labels.join() === 'Family',
      { inbox: named(inbox2), all: named(inAll2), count: [before.count, back.count], labels: back.labels },
    );
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(inList(`v:inbox:${GMAIL_ACC}`))}`);
    await holds(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].some((r) => r.dataset.thread === ${JSON.stringify(photos.id)})`);
    const inboxRows2 = await rows();
    check(`${tag}: its row is in the Inbox list once`, inboxRows2.filter((id) => id === photos.id).length === 1, inboxRows2.length);
    await shot(`mail-${sz}-${themeName}-gmail-back-in-inbox`);
  }
  if (step === 'trash') {
    // The booking, archived under Travel: to the trash, out of All Mail and Travel. Trash is in the header's ⋯.
    const hotel = find('Your booking is confirmed');
    await open(hotel.id, `mb:${travel.id}`);
    await fileIt(hotel.id, 'Move to the trash');
    check(`${tag}: Move to the trash: in Trash alone`, await settled(hotel.id, (t) => t.roles.join() === 'trash'));
    const [inAll, inTravel] = [await page1(`mb:${all.id}`), await page1(`mb:${travel.id}`)];
    check(`${tag}: out of All Mail and Travel`, !inAll.some((t) => t.id === hotel.id) && !inTravel.some((t) => t.id === hotel.id));
    check(`${tag}: no sideways overflow: after the trash`, !(await overflow()).length, await overflow());
    await shot(`mail-${sz}-${themeName}-gmail-trashed`);
  }
}

// ------------------------------------------------------------------ from a person (slice 8)

const UPDATES = inList('v:updates:*');

/**
 * With the Mail filter, the Inbox has people's mail and leaves newsletters and notifications to Updates, a chip over
 * the list; Everything has both; a thread's menu says "Not a person" (to Updates) or "This is a person" (back), on
 * Theo's thread, which no other run uses.
 */
async function classification(themeName: string, onPhone: boolean) {
  const tag = `${onPhone ? 'phone' : 'desktop'} ${themeName}: from a person`;
  const go = onPhone ? tap : click;
  if (onPhone) await page.size(390, 844, true);
  else await page.size(1400, 900);
  await theme(themeName, '#/inbox');
  await page.until(`!!document.querySelector('.sidebar .mail-list-chips') && document.querySelectorAll('.sidebar .row[data-row]').length >= 3`, 15000);
  const shownIds = () => page.eval<string[]>(`[...document.querySelectorAll('.sidebar .mail-row[data-thread]')].map((r) => r.dataset.thread)`);
  const bulk = new Set(updateThreads.map((t) => t.id));
  check(`${tag}: Inbox shows no newsletters or notifications`, !(await inboxRows()).some((id) => bulk.has(id)), await inboxRows());
  // The Inbox's one Updates row is gone: Updates is a chip over the list, always there.
  check(`${tag}: no sideways overflow: Inbox with Mail on`, !(await overflow()).length, await overflow());
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-inbox-mail`);
  await go(await at('.sidebar .mail-list-chips .chip-btn', `el => el.textContent === 'Updates'`));
  await page.until(`location.hash.includes('v%3Aupdates')`, 5000);
  await page.until(`document.querySelectorAll('.sidebar .mail-row[data-thread]').length >= 5`, 10000);
  const upd = await shownIds();
  check(`${tag}: Updates: the mail not from a person`, upd.length >= 5 && upd.every((id) => bulk.has(id)), upd.length);
  check(`${tag}: Updates has its chip lit while you are in it`, (await page.eval<string>(`document.querySelector('.sidebar .mail-list-chips .chip-btn.on')?.textContent ?? ''`)) === 'Updates');
  check(`${tag}: no sideways overflow: Updates`, !(await overflow()).length, await overflow());
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-updates`);
  // Ranked and Newest are gone with the Mail page's Inbox: the Inbox ranks mail with the chats (docs/inbox.md).
  // Everything: all of it, the newsletters too.
  await go(await at('.sidebar .mail-list-chips .chip-btn', `el => el.textContent === 'Everything'`));
  await page.until(`location.hash.includes('v%3Aall')`, 5000);
  await page.until(`document.querySelectorAll('.sidebar .mail-row[data-thread]').length >= 8`, 10000);
  const all = await shownIds();
  check(`${tag}: Everything: Dinner, the lease and the newsletters`, all.includes(dinner.id) && all.includes(lease.id) && all.some((id) => bulk.has(id)), all.length);
  check(`${tag}: no sideways overflow: Everything`, !(await overflow()).length, await overflow());
  await shot(`mail-${onPhone ? 'phone' : 'desktop'}-${themeName}-everything`);
  // People has no chip; an old link to the Mail page's People still lists.
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(`#/mail/l/${encodeURIComponent('v:people:*')}`)}`);
  await page.until(`location.hash.includes('v%3Apeople')`, 5000);
  // The list fills in as its pages land.
  const ppl = await settles(shownIds, (ids) => ids.includes(dinner.id) && ids.includes(lease.id));
  // Read as the Inbox's list (routes.ts), the address kept as typed.
  check(`${tag}: an old People link: in the Inbox's place, Dinner and the lease, no newsletters`, (await has('.sidebar .mail-list-chips')) && ppl.includes(dinner.id) && ppl.includes(lease.id) && !ppl.some((id) => bulk.has(id)), { hash: await hash(), n: ppl.length });
  if (onPhone) return;
  // Theo's climbing mail: nobody knows him (rule 11). Not a person, then a person after all.
  const climb = byTitle('Climbing on Sunday');
  const sel = `.sidebar .mail-row[data-thread="${climb.id}"]`;
  const menu = async () => {
    const [x, y] = await at(sel);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'right', buttons: type === 'mousePressed' ? 2 : 0, clickCount: 1 });
    await holds(`!!document.querySelector('.cm .cm-item')`);
    return page.eval<string>(`document.querySelector('.cm')?.textContent ?? ''`);
  };
  const pick = async (label: string) => {
    await click(await at('.cm .cm-item', `el => el.textContent.includes(${JSON.stringify(label)})`));
    await holds(`!document.querySelector('.cm')`);
  };
  const classOf = async () => ((await fetch(`${base}/api/mail/threads/${climb.id}`).then((r) => r.json())) as any).thread;
  check(`${tag}: a sender nobody knows is in People, marked unknown`, (await shownIds()).includes(climb.id) && (await classOf()).unknown === true);
  const m = await menu();
  check(`${tag}: its menu offers both`, m.includes('This is a person') && m.includes('Not a person'), m);
  await pick('Not a person');
  check(`${tag}: "Not a person" sends it to Updates`, (await settles(classOf, (t) => t.class === 'bulk')).class === 'bulk' && (await holds(`!document.querySelector(${JSON.stringify(sel)})`)));
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(UPDATES)}`);
  await page.until(`!!document.querySelector(${JSON.stringify(sel)})`, 5000);
  check(`${tag}: and it is in Updates`, await has(sel));
  check(`${tag}: there its menu says "This is a person"`, (await menu()).includes('This is a person'));
  await pick('This is a person');
  const back = await settles(classOf, (t) => t.class === 'personal' && t.unknown === false);
  check(`${tag}: "This is a person" brings it back, no longer unknown`, back.class === 'personal' && back.unknown === false, back);
  // As it was, for the next run.
  await fetch(`${base}/api/mail/threads/${climb.id}/person`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ person: null }) });
}

// ------------------------------------------------------------------ filing (slice 4)

/** Slice 4 on the library's weekly digests (read, in Inbox's Updates), a pair per run, so the runs do not meet. */
async function filing() {
  const hubThread = async (id: string) => (await fetch(`${base}/api/mail/threads/${id}`).then((r) => r.json())) as { thread: any; messages: any[] };
  const settled = (id: string, f: (t: any) => boolean, what: string) =>
    (async () => {
      const end = Date.now() + 8000;
      for (;;) {
        const t = (await hubThread(id)).thread;
        if (!t.pending && f(t)) return true;
        if (Date.now() > end) throw new Error(`the hub never had ${what}: ${JSON.stringify({ roles: t.roles, unread: t.unread, flagged: t.flagged, pending: t.pending })}`);
        await Bun.sleep(100);
      }
    })();
  const week = (n: number) => threads.find((t) => t.subject === `New arrivals, week ${n}`)!;
  const row = (id: string) => `.sidebar .mail-row[data-thread="${id}"]`;
  const box = async (sel: string) => {
    await at(sel);
    return page.eval<{ l: number; r: number; y: number }>(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { l: b.left, r: b.right, y: b.top + b.height / 2 }; })()`);
  };
  async function swipe(sel: string, dir: 1 | -1) {
    const b = await box(sel);
    const x0 = dir > 0 ? b.l + 30 : b.r - 30;
    await touch('touchStart', [[x0, b.y]]);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', [[x0 + dir * i * 22, b.y + i * 0.5]]);
      await Bun.sleep(16);
    }
    await touch('touchEnd', []);
    await drawn();
  }
  /** Held until the row is picked (the pick bar shows), then lifted. */
  const longPress = async (sel: string) => hold(await at(sel), '.mail-pickbar');
  async function mouse(p: Pt, button: 'left' | 'right', modifiers = 0) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
      await page.send('Input.dispatchMouseEvent', { type, x: p[0], y: p[1], modifiers, button: type === 'mouseMoved' ? 'none' : button, buttons: type === 'mousePressed' ? (button === 'left' ? 1 : 2) : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
    await drawn();
  }
  const key = (k: string) => page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);

  // Read in view (the phone run opened Dinner for a second): the server has it read, not only the hub.
  const dinnerNow = await hubThread(dinner.id);
  check('filing: read in view reaches the server', dinnerNow.messages.every((m) => m.flags.seen), dinnerNow.messages.map((m) => m.flags));

  for (const [themeName, n] of [['dither-dark', 40], ['dither-light', 38]] as const) {
    const tag = `phone ${themeName}: filing`;
    const a = week(n);
    const b = week(n - 1);
    await page.size(390, 844, true);
    await theme(themeName, UPDATES);
    await page.until(`document.querySelectorAll('.sidebar .mail-row').length >= 5`, 15000);
    await swipe(row(a.id), 1);
    await holds(`!document.querySelector(${JSON.stringify(row(a.id))})`);
    check(`${tag}: a swipe right archives the row away`, !(await has(row(a.id))));
    // The row leaves first; the line that says so comes with the move's answer.
    await holds(`(document.querySelector('.mail-undo')?.textContent ?? '').includes('Archived')`);
    const undoLine = await page.eval<string>(`document.querySelector('.mail-undo')?.textContent ?? ''`);
    check(`${tag}: "Archived · Undo" shows`, undoLine.includes('Archived'), { undoLine, strips: await page.eval<string>(`[...document.querySelectorAll('.mc-strip, .mail-ops-note')].map((e) => e.textContent).join(' | ')`) });
    check(`${tag}: the hub archived it on the server`, await settled(a.id, (t) => t.roles.includes('archive') && !t.roles.includes('inbox'), 'it archived'));
    check(`${tag}: no sideways overflow: Undo`, !(await overflow()).length, await overflow());
    await shot(`mail-phone-${themeName}-archived`);
    await tap(await at('.mail-undo .link-btn'));
    await holds(`!!document.querySelector(${JSON.stringify(row(a.id))})`);
    check(`${tag}: Undo brings it back`, (await has(row(a.id))) && (await settled(a.id, (t) => t.roles.includes('inbox'), 'it back in Inbox')));

    const unreadRow = `!!document.querySelector(${JSON.stringify(`${row(b.id)}.unread`)})`;
    await swipe(row(b.id), -1);
    check(`${tag}: a swipe left marks it unread`, (await holds(unreadRow)) && (await settled(b.id, (t) => t.unread === 1, 'it unread')));
    await swipe(row(b.id), -1);
    check(`${tag}: and again marks it read`, (await holds(`!${unreadRow}`)) && (await settled(b.id, (t) => t.unread === 0, 'it read')));

    await longPress(row(a.id));
    const picked = () => page.eval<string[]>(`[...document.querySelectorAll('.mail-swipe.selected .mail-row')].map((r) => r.dataset.thread)`);
    check(`${tag}: a long press picks that thread`, (await page.eval<string>(`document.querySelector('.mail-pickbar-n')?.textContent ?? ''`)) === '1' && (await picked()).join() === a.id, await picked());
    await tap(await at(row(b.id)));
    await holds(`document.querySelectorAll('.mail-swipe.selected .mail-row').length === 2`);
    check(`${tag}: then a tap picks another, and does not open it`, (await picked()).sort().join() === [a.id, b.id].sort().join() && !(await hash()).includes('/c/'), await picked());
    check(`${tag}: no sideways overflow: the selection's bar`, !(await overflow()).length, await overflow());
    await shot(`mail-phone-${themeName}-picked`);
    await tap(await at('.mail-pickbar .icon-btn[aria-label="Star"]'));
    check(`${tag}: the bar stars both`, (await settled(a.id, (t) => t.flagged, 'a starred')) && (await settled(b.id, (t) => t.flagged, 'b starred')) && (await holds(`!document.querySelector('.mail-pickbar')`)));
    await fetch(`${base}/api/mail/flag`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ threadIds: [a.id, b.id], flagged: false }) });
  }

  for (const [themeName, n] of [['dither-dark', 36], ['dither-light', 34]] as const) {
    const tag = `desktop ${themeName}: filing`;
    const c = week(n);
    const d = week(n - 1);
    await page.size(1400, 900);
    await theme(themeName, UPDATES);
    await page.until(`document.querySelectorAll('.sidebar .mail-row').length >= 5`, 15000);
    await click(await at(row(c.id)));
    await page.until(`!!document.querySelector('.mail-thread-pane .mail-thread-head .hdr-btn')`, 15000);
    // The reader's header had Star and Trash beside Archive; a thread's chat has them in ⋯, as a chat's header keeps one
    // row.
    check(`${tag}: the thread's header has Archive and ⋯`, (await headButtons()).join() === 'Archive,More', await headButtons());
    const more = async () => {
      await click(await at('.mail-thread-head .hdr-btn[aria-label="More"]'));
      await page.until(`!!document.querySelector('.cm .cm-item')`, 5000);
      return page.eval<string[]>(`[...document.querySelectorAll('.cm .cm-item')].map((b) => b.textContent.trim())`);
    };
    const items = await more();
    check(`${tag}: ⋯ has Star and Move to the trash`, items.some((l) => l.startsWith('Star')) && items.some((l) => l.startsWith('Move to the trash')), items);
    await click(await at('.cm .cm-item', `el => el.textContent.trim().startsWith('Star')`));
    check(`${tag}: Star stars it`, await settled(c.id, (t) => t.flagged, 'it starred'));
    await holds(`!document.querySelector('.cm')`);
    check(`${tag}: ⋯ then says Unstar`, (await more()).some((l) => l.startsWith('Unstar')));
    await click(await at('.cm .cm-item', `el => el.textContent.trim().startsWith('Unstar')`));
    check(`${tag}: Unstar unstars it`, await settled(c.id, (t) => !t.flagged, 'it unstarred'));
    await holds(`!document.querySelector('.cm')`);
    await shot(`mail-desktop-${themeName}-thread`);
    await page.eval('document.activeElement?.blur?.()');
    await key('e');
    check(`${tag}: e archives the open thread and goes back to the list`, (await holds(`!location.hash.includes('/c/') && !document.querySelector(${JSON.stringify(row(c.id))})`)) && (await settled(c.id, (t) => !t.roles.includes('inbox'), 'it archived')));
    await click(await at('.mail-undo .link-btn'));
    check(`${tag}: Undo brings it back`, await settled(c.id, (t) => t.roles.includes('inbox'), 'it back'));
    await holds(`!!document.querySelector(${JSON.stringify(row(c.id))})`);

    await mouse(await at(row(d.id)), 'right');
    await holds(`!!document.querySelector('.cm .cm-item')`);
    const menu = await page.eval<string>(`document.querySelector('.cm')?.textContent ?? ''`);
    check(`${tag}: a row's right-click menu files it`, ['Archive', 'Move to…', 'Mark as junk', 'Move to the trash', 'Select'].every((l) => menu.includes(l)), menu);
    await page.eval(`document.querySelector('.cm')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await holds(`!document.querySelector('.cm')`);
    await mouse(await at(row(c.id)), 'left', 2);
    await holds(`document.querySelector('.mail-pickbar-n')?.textContent === '1'`);
    await mouse(await at(row(d.id)), 'left', 2);
    check(`${tag}: Ctrl-click picks threads`, await holds(`document.querySelector('.mail-pickbar-n')?.textContent === '2'`));
    check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
    await key('Escape');
    check(`${tag}: Escape lets them go`, await holds(`!document.querySelector('.mail-pickbar')`));
  }

  await layersSettled();
  await page.goto(`${base}/#/settings`);
  await holds(`!!document.querySelector('#set-mail')`);
  await click(await at('.settings-side [data-section="set-mail"]'));
  await holds(`!!document.querySelector('#set-mail .mail-read-set')`);
  check('filing: Settings → Mail has the read setting', (await page.eval<string>(`document.querySelector('#set-mail .mail-read-set')?.textContent ?? ''`)).includes('Only when I mark it'));
}

// ------------------------------------------------------------------ slice 3: the HTML frame (--html)

const FRAME = '.chat-mail-sent .mail-html.ready iframe.mail-frame';
/** The open mail's frame document, as an expression. */
const FD = `[...document.querySelectorAll(${JSON.stringify(FRAME)})].pop().contentDocument`;

/**
 * An element in the open mail's frame, scrolled into view and settled, as a point on the page.
 *
 * Waits across painted frames until the iframe's box and target point stop moving (e.g. from HtmlBody's
 * ResizeObserver refitting after a scrollbar/image change, Capped toggling, or Timeline's stick observer) and
 * hit-testing confirms the exact coordinates land on the target rather than a toast, header, or shifted paragraph.
 */
async function inFrame(sel: string, frame: string): Promise<Pt> {
  const find = `(() => { const f = document.querySelector(${JSON.stringify(frame)}); const el = f?.contentDocument?.querySelector(${JSON.stringify(sel)}); return f && el ? { f, el } : null; })()`;
  await holds(`!!${find}`);
  const r = await page.eval<Pt | { err: string }>(`new Promise((resolve) => {
    let prev = '';
    let stable = 0;
    let frames = 0;
    let lastErr = 'nothing in the frame matches ' + ${JSON.stringify(sel)};
    const step = () => {
      const hit = ${find};
      if (!hit) {
        if (++frames > 300) return resolve({ err: lastErr });
        prev = '';
        stable = 0;
        return requestAnimationFrame(step);
      }
      const { f, el } = hit;
      if (!prev) el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const a = f.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      const x = Math.round(a.left + b.left + Math.min(b.width / 2, 24));
      const y = Math.round(a.top + b.top + b.height / 2);
      const outer = document.elementFromPoint(x, y);
      if (outer?.closest('.toasts')) {
        document.querySelectorAll('.toasts .toast-x').forEach((btn) => btn.click());
        prev = '';
        stable = 0;
        if (++frames > 300) return resolve({ err: 'toast stayed over ' + ${JSON.stringify(sel)} });
        return requestAnimationFrame(step);
      }
      const inner = outer === f ? f.contentDocument.elementFromPoint(x - a.left, y - a.top) : null;
      const ok = outer === f && !!inner && el.contains(inner);
      const key = ok ? [x, y, Math.round(a.left), Math.round(a.top), Math.round(a.width), Math.round(a.height)].join(',') : '';
      if (ok && key === prev) {
        if (++stable >= 2) return resolve([x, y]);
      } else {
        if (!ok) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          lastErr = ${JSON.stringify(sel)} + ' is not at [' + x + ',' + y + '] (outer=' + (outer ? outer.tagName + '.' + (outer.className?.baseVal ?? outer.className) : 'nothing') + ', inner=' + (inner ? inner.tagName : 'nothing') + ')';
        }
        prev = key;
        stable = 0;
      }
      if (++frames > 300) return resolve({ err: lastErr });
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`);
  if (!Array.isArray(r)) throw new Error(r.err);
  return r;
}
async function swipe(a: Pt, b: Pt, steps = 14) {
  await touch('touchStart', [a]);
  for (let i = 1; i <= steps; i++) {
    await touch('touchMove', [[a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps]]);
    await Bun.sleep(16);
  }
  await touch('touchEnd', []);
  await drawn();
}
/** The menu item (desktop) or sheet button (phone) with this text. */
const menuItem = (text: string) => at('.cm-item, .cm-sheet button', `el => el.textContent.includes(${JSON.stringify(text)})`);

/**
 * A mail in a chat as it was sent: "Show as sent" (behind its …, or beside Show all when it is long) frames it in
 * place, and it stays so for the session; when it is taller than the pane allows, Show all takes its cap off (so all of
 * it can be pressed).
 */
async function asSent(card: string, press: (p: Pt) => Promise<void>) {
  const framed = `${card} .chat-mail-framed`;
  const chip = `[...document.querySelectorAll(${JSON.stringify(`${card} .mail-open-chip`)})].some((el) => el.textContent.includes('Show as sent'))`;
  await page.until(`!!document.querySelector(${JSON.stringify(`${card} .mail-quote-dots, ${framed}`)})`, 15000);
  if (!(await has(framed))) {
    if (!(await page.eval<boolean>(chip))) await press(await at(`${card} .mail-quote-dots`));
    await press(await at(`${card} .mail-open-chip`, `el => el.textContent.includes('Show as sent')`));
  }
  await page.until(`!!document.querySelector(${JSON.stringify(`${card} .chat-mail-framed .mail-html.ready`)}) && !!document.querySelector(${JSON.stringify(`${card} .chat-mail-framed${FRAME}`)})?.contentDocument?.querySelector('.dc-mail')`, 15000);
  // Wait for Capped's ResizeObserver to measure the ready frame before deciding whether Show all is needed.
  await page.until(`(() => {
    const cap = document.querySelector(${JSON.stringify(`${card} .chat-mail-framed .chat-mail-cap`)});
    if (!cap) return true;
    const inner = cap.firstElementChild;
    const pane = cap.closest('.pane') ?? document.documentElement;
    const max = Math.max(240, Math.round(pane.clientHeight * 0.6));
    const shouldCap = (inner?.offsetHeight ?? 0) > max + 24;
    return shouldCap === !!cap.closest('.chat-mail-framed.capped');
  })()`, 15000);
  await drawn();
  if (await has(`${card} .chat-mail-framed.capped`)) {
    await press(await at(`${card} .chat-mail-all`));
    check(`Show all takes the cap off a framed mail`, await holds(`!document.querySelector(${JSON.stringify(`${card} .chat-mail-framed.capped`)})`));
  }
}

async function htmlChecks() {
  const autumn = byTitle('Autumn at the library');
  if (!autumn) throw new Error('the demo has no HTML mail (hub demo-html.ts)');
  const autumnCard = msg((await mailsOf(autumn.id))[0].id);
  const [plan] = (await mailsOf(garden.id)).filter((m) => m.addressed !== 'self');
  const planCard = msg(plan.id);
  const autumnFrame = `${autumnCard} ${FRAME}`;
  const planFrame = `${planCard} ${FRAME}`;
  // Every request the page makes from here on, and those the CSP stopped before they went.
  const asked = new Map<string, string>();
  const stopped = new Set<string>();
  page.on('Network.requestWillBeSent', (p) => asked.set(p.requestId, p.request.url));
  page.on('Network.loadingFailed', (p) => p.blockedReason && stopped.add(p.requestId));
  const opened = () => page.eval<[string, string, string][]>('window.__opened');
  const stubOpen = () => page.eval(`(() => { window.__opened = []; window.open = (u, t, f) => (window.__opened.push([String(u), t, f]), null); })()`);
  const checkViewer = async (label: string, source: string, press: typeof tap) => {
    await page.until(`(() => {
      const v = document.querySelector('.viewer-dialog'), img = v?.querySelector('.viewer-img');
      return img?.naturalWidth > 0 && img.src === ${source}.src && v.offsetWidth === innerWidth && v.offsetHeight === innerHeight
        && !!v.querySelector('[aria-label="Zoom in"]:enabled');
    })()`, 15000);
    await press(await at('.viewer-dialog [aria-label="Zoom in"]'));
    check(`${label} opens full screen and zooms`, await holds(`!!document.querySelector('.viewer-dialog[data-zoomed]')`));
    await press(await at('.viewer-dialog [aria-label="Close"]'));
    await page.until(`!document.querySelector('.viewer-dialog') && !history.state?.layer`);
  };

  for (const themeName of ['dither-dark', 'dither-light']) {
    const tag = `html phone ${themeName}`;
    const first = themeName === 'dither-dark';
    await page.size(390, 844, true);
    await theme(themeName, inList('v:updates:*', autumn.id));
    await asSent(autumnCard, tap);
    await stubOpen();

    const frame = await page.eval<{ sandbox: string; referrer: string; sheet: string; body: string }>(`(() => { const f = document.querySelector(${JSON.stringify(FRAME)}); return { sandbox: f.getAttribute('sandbox'), referrer: f.getAttribute('referrerpolicy'), sheet: getComputedStyle(f.parentElement).backgroundColor, body: getComputedStyle(f.contentDocument.body).backgroundColor }; })()`);
    check(`${tag}: the frame is sandboxed without scripts`, frame.sandbox === 'allow-same-origin' && frame.referrer === 'no-referrer', frame);
    check(`${tag}: a white sheet`, frame.sheet === 'rgb(255, 255, 255)' && frame.body === 'rgb(255, 255, 255)', frame);
    const left = await page.eval<string[]>(`(() => { const d = ${FD}, bad = []; for (const el of d.body.querySelectorAll('*')) { if (/^(script|iframe|object|embed|form|input|button|svg|math|meta|base|link|template|noscript)$/i.test(el.tagName)) bad.push(el.tagName); for (const a of el.attributes) if (/^on/i.test(a.name) || /^\\s*javascript:/i.test(a.value)) bad.push(el.tagName + ' ' + a.name); } return bad; })()`);
    check(`${tag}: nothing that runs is left in the mail`, !left.length, left);
    check(`${tag}: none of its script ran`, !(await page.eval<boolean>(`document.title.includes('hacked')`)));
    if (first) {
      // Put there by hand, script still does not run: the frame's sandbox stops it. An image from elsewhere does not load: the CSP stops it.
      const errorsBefore = page.errors.length;
      await page.eval(`(() => { const d = ${FD}; window.__ran = 0;
        const s = d.createElement('script'); s.textContent = 'parent.__ran = 1'; d.body.append(s);
        const i = d.createElement('img'); i.setAttribute('onerror', 'parent.__ran = 2'); i.src = 'data:,x'; i.className = 'probe'; d.body.append(i);
        const im = d.createElement('img'); im.src = 'https://evil.example/canary.png'; im.className = 'probe'; d.body.append(im);
        const st = d.createElement('div'); st.className = 'probe'; st.style.backgroundImage = 'url(https://evil.example/css-canary.png)'; st.style.height = '4px'; d.body.append(st); })()`);
      // Both pictures have failed by now (an onerror allowed to run would have run): a script put in runs as it goes in.
      await holds(`[...${FD}.querySelectorAll('img.probe')].every((i) => i.complete)`);
      check(`${tag}: script put in the frame by hand does not run`, (await page.eval<number>('window.__ran')) === 0);
      await page.eval(`${FD}.querySelectorAll('.probe, script').forEach((x) => x.remove())`);
      // The browser says it blocked them; that is the point, not an error.
      page.errors.splice(errorsBefore, page.errors.length - errorsBefore, ...page.errors.slice(errorsBefore).filter((e) => !/sandbox|allow-scripts|Content Security Policy|canary/i.test(e)));
    }

    // Fit to the width: the 600 px newsletter is scaled down, nothing runs off the side.
    const fit = await page.eval<{ frame: number; mail: number; transform: string; height: number }>(`(() => { const f = document.querySelector(${JSON.stringify(FRAME)}); const m = f.contentDocument.querySelector('.dc-mail'); return { frame: f.clientWidth, mail: Math.round(m.getBoundingClientRect().width), transform: m.style.transform, height: f.clientHeight }; })()`);
    check(`${tag}: a wide mail is scaled to the width`, fit.transform.includes('scale(') && fit.mail <= fit.frame + 1 && fit.height > 200, fit);
    check(`${tag}: no sideways overflow: a mail as sent`, !(await overflowThrough(`${PANE} .timeline-scroll`)).length, await overflowThrough(`${PANE} .timeline-scroll`));

    // The picture bar (docs/mail.md "Pictures and trackers"): those unlikely to tell load through the hub, the one that
    // would tell is held back, the tracker removed; Load all loads it, through the hub too.
    if (first) {
      const banner = await page.eval<string>(`document.querySelector('.mail-img-banner')?.textContent ?? ''`);
      check(`${tag}: a picture that would tell held back, a tracker removed, with a bar saying so`, /\d+ pictures? loaded/.test(banner) && /\d+ held back/.test(banner) && banner.includes('tracker removed'), banner);
      check(`${tag}: a placeholder where it was`, (await page.eval<number>(`${FD}.querySelectorAll('.dc-img-blocked').length`)) >= 1);
      await shot('mail-html-phone-blocked');
      await tap(await at('.mail-img-banner .link-btn', `el => el.textContent.trim() === 'Load all'`));
      // Wait for both the images and HtmlBody's load handler (`.mail-html.ready`), which attaches the frame's click listener and fits its scale.
      await page.until(`(() => { const f = [...document.querySelectorAll(${JSON.stringify(FRAME)})].pop(); const d = f?.contentDocument; const im = [...(d?.querySelectorAll('img') ?? [])].filter((i) => i.getAttribute('src')?.startsWith('/api/mail/img/')); return !!f && (f.getAttribute('src') ?? '').includes('p=all') && im.length >= 3 && im.every((i) => i.complete && i.naturalWidth > 0) && !d.querySelector('.dc-img-blocked'); })()`, 15000);
      check(`${tag}: Load all shows them, through the hub`, !/held back/.test(await page.eval<string>(`document.querySelector('.mail-img-banner')?.textContent ?? ''`)));
      await stubOpen();
    }
    await shot(`mail-html-${tag.replace(/ /g, '-')}`);

    // A link: through the app's opener; the frame stays where it is.
    const url = await page.eval<string>(`${FD}.URL`);
    await tap(await inFrame('a[href="https://library.example/events"]', autumnFrame));
    check(`${tag}: a link opens through the app's opener`, await holds(`JSON.stringify(window.__opened) === ${JSON.stringify(JSON.stringify([['https://library.example/events', '_blank', 'noopener,noreferrer']]))}`), await opened());
    check(`${tag}: and the frame does not follow it`, (await page.eval<string>(`${FD}.URL`)) === url);
    // One whose text names another site: asked first, showing where it really goes.
    await tap(await inFrame('a[href="https://library-events.example/rsvp"]', autumnFrame));
    await page.until(`!!document.querySelector('.cm-sheet .mail-link-ask')`, 5000);
    check(`${tag}: a link whose text names another site asks first`, (await page.eval<string>(`document.querySelector('.mail-link-ask').textContent`)).includes('library-events.example') && (await opened()).length === 1);
    await tap(await menuItem('Open library-events.example'));
    check(`${tag}: and opens once you say so`, await holds(`window.__opened?.[1]?.[0] === 'https://library-events.example/rsvp'`), await opened());

    // Swipe back over the body (wait for the confirmation sheet's layer to close so Pager is not blocked).
    await holds(`!document.querySelector('.cm-sheet')`);
    await layersSettled();
    const start = await inFrame('.dc-mail', autumnFrame);
    await swipe(start, [370, start[1] + 4]);
    check(`${tag}: swiping back over the body goes back`, await holds(`!location.hash.includes('/c/') && ${inViewJs('.sidebar .mail-row')}`), await hash());

    // The files under the mail's words (no need to open it), then as sent: its quote folded, a cid: picture.
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(`#/inbox/c/${encodeURIComponent(aliceRoute.id)}?m=${plan.id}`)}`);
    await page.until(`document.querySelectorAll(${JSON.stringify(`${planCard} .mail-files .att-file`)}).length >= 2`, 15000);
    const cards = await page.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(`${planCard} .mail-files .att-file b`)})].map((b) => b.textContent)`);
    check(`${tag}: the files, but not the picture the mail shows itself`, cards.join() === 'seeds.txt,garden-plan.pdf', cards);
    if (first) {
      const picture = `${planCard} img.mail-pic`;
      const source = `document.querySelector(${JSON.stringify(picture)})`;
      await page.until(`${source}?.naturalWidth === 300`);
      await tap(await at(picture));
      await checkViewer(`${tag}: the picture in the letter`, source, tap);
      await tap(await at(`${planCard} .mail-files .att-file`, `el => el.textContent.includes('seeds.txt')`));
      await page.until(`(document.querySelector('.fviewer')?.textContent ?? '').includes('San Marzano')`, 10000);
      check(`${tag}: a text file opens in the viewer`, true);
      await tap(await at('.fviewer .icon-btn[aria-label="Close"]'));
      await holds(`!document.querySelector('.fviewer')`);
      await tap(await at(`${planCard} .mail-files .att-file`, `el => el.textContent.includes('garden-plan.pdf')`));
      await page.until(`!!document.querySelector('.fviewer[data-kind="pdf"] .fv-page canvas, .fviewer[data-kind="pdf"] .fv-page')`, 20000);
      check(`${tag}: a PDF opens in the viewer`, await page.eval<boolean>(`(document.querySelector('.fviewer .fviewer-name small')?.textContent ?? '').includes('1 page')`), await page.eval(`document.querySelector('.fviewer .fviewer-name small')?.textContent`));
      await shot('mail-html-phone-pdf');
      await tap(await at('.fviewer .icon-btn[aria-label="Close"]'));
    }
    await asSent(planCard, tap);
    await page.until(`!!document.querySelector(${JSON.stringify(FRAME)})?.contentDocument?.querySelector('.dc-fold')`, 15000);
    check(`${tag}: the quote folds behind ···`, await page.eval<boolean>(`(() => { const d = ${FD}; return d.querySelector('.gmail_quote').classList.contains('dc-folded') && getComputedStyle(d.querySelector('.gmail_quote')).display === 'none'; })()`));
    const foldAt = await inFrame('.dc-fold', planFrame);
    const h0 = await page.eval<number>(`document.querySelector(${JSON.stringify(FRAME)}).clientHeight`);
    await tap(foldAt);
    check(`${tag}: ··· shows it, and the frame grows`, await holds(`(() => { const d = ${FD}; return !d.querySelector('.dc-folded') && d.body.innerText.includes('tomatoes go') && document.querySelector(${JSON.stringify(FRAME)}).clientHeight > ${h0}; })()`));
    await page.until(`(() => { const i = ${FD}.querySelector('img[src*="/cid/"]'); return i && i.complete && i.naturalWidth === 300; })()`, 10000);
    check(`${tag}: a picture inside the mail (cid:) shows`, true);
    if (first) {
      await tap(await inFrame('img[src*="/cid/"]', planFrame));
      await checkViewer(`${tag}: the same picture as sent`, `document.querySelector(${JSON.stringify(planFrame)}).contentDocument.querySelector('img[src*="/cid/"]')`, tap);
    }
    await shot(`mail-html-${tag.replace(/ /g, '-')}-garden`);
    // And from outside the frame, over the message's head.
    await page.eval(`document.querySelector(${JSON.stringify(`${planCard} .msg-head`)})?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await drawn();
    const head = await page.eval<{ left: number; y: number }>(`(() => { const h = document.querySelector(${JSON.stringify(`${planCard} .msg-head`)}); const r = h.getBoundingClientRect(); return { left: r.left, y: Math.round(r.top + r.height / 2) }; })()`);
    await swipe([Math.round(head.left + 60), head.y], [370, head.y + 4]);
    check(`${tag}: swiping back over the head goes back too`, await holds(`!location.hash.includes('/c/')`), await hash());
  }

  // The picture's link still works. Holding the picture must never follow that link on release.
  const sale = byTitle('winter sale');
  const card = msg((await mailsOf(sale.id))[0].id);
  await theme('dither-light', inList('v:updates:*', sale.id));
  await asSent(card, tap);
  await stubOpen();
  const frame = `${card} ${FRAME}`;
  const linked = 'a img[alt="Trail runner"]';
  const source = `document.querySelector(${JSON.stringify(frame)}).contentDocument.querySelector('${linked}')`;
  await page.until(`${source}?.naturalWidth > 0`);
  await hold(await inFrame(linked, frame), '.cm-sheet button');
  await tap(await menuItem('Open Image'));
  await checkViewer('html phone: holding a linked picture', source, tap);
  check('html phone: holding the picture did not open its link', !(await opened()).length);
  await tap(await inFrame(linked, frame));
  check('html phone: tapping the picture follows its link', await holds(`window.__opened.length === 1 && window.__opened[0][0] === ${source}.closest('a').href`));

  for (const themeName of ['dither-dark', 'dither-light']) {
    const tag = `html desktop ${themeName}`;
    const shift = 8;
    const events = 'a[href="https://library.example/events"]';
    const rsvp = 'a[href="https://library-events.example/rsvp"]';
    await page.size(1440, 900);
    await theme(themeName, inList('v:updates:*', autumn.id));
    await stubOpen();
    await click(await at(`${autumnCard} .mail-words ${events}`));
    await page.until(`document.querySelector('.cm-target')?.textContent === 'https://library.example/events'`);
    check(`${tag}: a click in the letter offers a shortcut without opening`, !(await opened()).length && await page.eval(`document.querySelector('.cm-item .cm-detail')?.textContent.includes('Shift-click')`));
    await click(await menuItem('Open Link'));
    await page.until(`!document.querySelector('.cm-root') && !history.state?.layer && window.__opened.length === 1`);
    check(`${tag}: Open Link follows the reviewed address`, (await opened())[0][0] === 'https://library.example/events', await opened());
    await click(await at(`${autumnCard} .mail-words ${rsvp}`), shift);
    await page.until(`!!document.querySelector('.cm-root .mail-link-ask')`);
    check(`${tag}: Shift-click still warns about a misleading link in a letter`, (await opened()).length === 1);
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await page.until(`!document.querySelector('.cm-root') && !history.state?.layer`);
    await asSent(autumnCard, click);
    await page.until(`!!document.querySelector(${JSON.stringify(FRAME)})?.contentDocument?.querySelector('.dc-mail img[src^="/api/mail/img/"]')`, 15000);
    await stubOpen();
    const t = await page.eval<string>(`${FD}.querySelector('.dc-mail').style.transform`);
    check(`${tag}: a mail that fits is not scaled`, !t.includes('scale'), t);
    await click(await inFrame('img.hero', autumnFrame));
    await checkViewer(`${tag}: the proxied picture`, `document.querySelector(${JSON.stringify(autumnFrame)}).contentDocument.querySelector('img.hero')`, click);
    const point = await inFrame(events, autumnFrame);
    await click(point);
    await page.until(`document.querySelector('.cm-target')?.textContent === 'https://library.example/events'`);
    check(`${tag}: a click in the frame does not open a page`, !(await opened()).length);
    await click(point, shift);
    check(`${tag}: Shift-click at the same spot opens through the app's opener`, await holds(`window.__opened.length === 1 && window.__opened[0][0] === 'https://library.example/events' && !document.querySelector('.cm-root') && !history.state?.layer`), await opened());
    await click(await inFrame(rsvp, autumnFrame), shift);
    await page.until(`!!document.querySelector('.cm-root .mail-link-ask')`, 5000);
    check(`${tag}: a link whose text names another site asks first`, (await page.eval<string>(`document.querySelector('.cm-root').textContent`)).includes('goes to library-events.example') && (await opened()).length === 1);
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    check(`${tag}: no sideways overflow`, !(await overflow()).length, await overflow());
    await shot(`mail-html-${tag.replace(/ /g, '-')}`);
  }

  const out = [...asked].filter(([id, u]) => !stopped.has(id) && !u.startsWith(base) && !/^(data|blob|about):/.test(u)).map(([, u]) => u);
  check('html: no request left for anywhere but the hub', !out.length, [...new Set(out)].slice(0, 5));
  check('html: the CSP stopped what was put in the frame by hand', [...asked].some(([id, u]) => stopped.has(id) && u.includes('canary')), [...asked].filter(([, u]) => u.includes('canary')).map(([id, u]) => [u, stopped.has(id)]));
}

// ------------------------------------------------------------------ --big: a mailbox of years

const mailNow = () => fetch(`${base}/api/mail`).then((r) => r.json()) as Promise<{ accounts: { id: string; address: string | null; sync: { phase: string; synced: number } }[]; mailboxes: { id: string; role: string | null; name: string; total: number | null }[] }>;

// Virtual lists remove offscreen rows. Count each thread once, when the centre of its row can be clicked.
async function scrollMailbox(name: string, minimum: number, seen = new Set<string>()) {
  const selector = `.mail-list[aria-label="${name}"] .mail-row[data-thread]`;
  const last = await until(async () => {
    const { ids, next } = await page.eval<{ ids: string[]; next: number | null }>(`(() => {
      const el = document.querySelector('.sidebar .side-scroll');
      if (!el) return { ids: [], next: null };
      const ids = [...el.querySelectorAll(${JSON.stringify(selector)})].filter(r => {
        const b = r.getBoundingClientRect();
        return r.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
      }).map(r => r.dataset.thread);
      const end = el.scrollHeight - el.clientHeight;
      return { ids, next: el.scrollTop < end - 1 ? el.scrollTop + el.clientHeight * 0.8 : null };
    })()`);
    for (const id of ids) seen.add(id);
    if (seen.size >= minimum) return ids.at(-1);
    // At the bottom, wait for the next page to extend the list before scrolling again.
    if (ids.length && next !== null) await page.eval(`document.querySelector('.sidebar .side-scroll').scrollTop = ${next}`);
  }, { what: `${minimum} different threads in ${name}`, describe: () => `${seen.size} seen` });
  return { last, count: seen.size };
}

async function big(themeName: string, phoneSize: boolean, first: boolean) {
  const tag = `${phoneSize ? 'phone' : 'desktop'} ${themeName} big`;
  if (phoneSize) await page.size(390, 844, true);
  else await page.size(1400, 900);
  const boxes = (await mailNow()).mailboxes;
  const arc = boxes.find((b) => b.role === 'archive')!;
  const projects = boxes.find((b) => b.name === 'Projects')!;
  await theme(themeName, inList(`mb:${arc.id}`));
  // A hub supplied on the command line may already have finished the backfill.
  if (first && (own || (await mailNow()).accounts[0].sync.phase !== 'idle')) {
    const progress = () => page.eval<number>(`(() => {
      const line = document.querySelector('.sidebar .mail-sync-line');
      if (!line?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 0;
      const match = /^Syncing older mail · ([\\d,.\\s]+), back to /.exec(line.innerText);
      return match ? Number(match[1].replace(/\\D/g, '')) : 0;
    })()`);
    const initial = await settles(progress, (n) => n > 0, 20_000);
    const next = initial && await settles(progress, (n) => n > initial, 20_000);
    check(`${tag}: the progress line advances during backfill`, next > initial, { initial, next });
  }
  const archive = await scrollMailbox(arc.name, 121);
  check(`${tag}: the list goes on as it is scrolled, without a button`, archive.count > 120, archive.count);
  check(`${tag}: no sideways overflow: a long list`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}`);
  if (!first) return;
  // Archive and Projects share the account's synced count. Only measure Projects once Archive is idle.
  const sync = async () => (await mailNow()).accounts[0].sync;
  const held = await until(async () => {
    const state = await sync();
    return state.phase === 'idle' && state;
  }, { what: 'Archive backfill to finish', timeoutMs: 90_000, intervalMs: 500, describe: sync });
  check(`${tag}: the backfill ends, and the progress line with it`, await holds(`!document.querySelector('.sidebar .mail-sync-line')`, 5000));

  // A folder the hub does not follow: its first page when opened, then the server's older pages as it is scrolled.
  await layersSettled();
  await page.eval(`location.hash = ${JSON.stringify(inList(`mb:${projects.id}`))}`);
  const seen = new Set<string>();
  const start = await scrollMailbox(projects.name, 20, seen);
  const opened = (await sync()).synced;
  check(`${tag}: a folder not synced shows its first page when opened`, start.count >= 20 && opened > held.synced, { held: held.synced, opened, rows: start.count });
  const older = await scrollMailbox(projects.name, 71, seen);
  const now = (await sync()).synced;
  check(`${tag}: scrolled past it, the folder's older mail comes from the server`, now > opened && older.count > 70, { opened, now, rows: older.count });
  const t = ((await fetch(`${base}/api/mail/threads/${older.last}`).then((r) => r.json())) as any).thread;
  check(`${tag}: its rows reach past the year the hub keeps`, t?.mailboxIds.includes(projects.id) && t.lastAt < Date.now() - 365 * 86_400_000, t && new Date(t.lastAt).toISOString());
  check(`${tag}: no sideways overflow: a folder`, !(await overflow()).length, await overflow());
  await shot(`mail-${tag.replace(/ /g, '-')}-folder`);
}

/** Slice 7: searching mail, on a phone and a desktop, in both themes. Runs after the rest (it needs the bodies they opened). */
async function search() {
  // "warranty" is only in the text of an old receipt in a folder the hub does not follow (demo.ts): only the server finds
  // it. Neither run opens it, so its text stays on the server.
  const BOX = '.sidebar input[data-track="mail list: search"]';
  for (const themeName of ['dither-dark', 'dither-light']) {
    let tag = `phone ${themeName}`;
    await page.size(390, 844, true);
    await theme(themeName, inList('v:all:*'));
    await page.until(`!!document.querySelector(${JSON.stringify(BOX)})`, 15000);
    // A mail list's search is the Inbox's box over it (docs/inbox.md "Mail lists"), searching that list.
    const type = async (q: string) => {
      await page.eval(`(() => { const i = document.querySelector(${JSON.stringify(BOX)}); i.focus(); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      // Submitted once the box has drawn with the words (its form submits what it holds).
      await page.until(`document.querySelector(${JSON.stringify(BOX)}).value === ${JSON.stringify(q)}`, 5000);
      await page.eval(`new Promise((r) => requestAnimationFrame(() => r(document.querySelector(${JSON.stringify(BOX)}).form.requestSubmit())))`);
      await page.until(`decodeURIComponent(location.hash).includes(${JSON.stringify(q)})`, 5000);
    };
    // A subject the hub has: its own hit; the server finds the same thread, so nothing shows twice.
    await type('lease');
    check(`${tag}: a mail list's search shows in place of the list`, (await hash()).includes('mail=') && (await page.eval<string>(`document.querySelector(${JSON.stringify(BOX)}).getAttribute('aria-label')`)) === 'Search Everything', await hash());
    await page.until(`!!document.querySelector('.mail-hit') && !document.querySelector('.mail-search .loading') && !/Searching the servers/.test(document.querySelector('.mail-search').textContent)`, 15000);
    const leaseHits = await page.eval<string[]>(`[...document.querySelectorAll('.mail-search .mail-hit')].map((r) => r.dataset.thread)`);
    check(`${tag}: the hub's hit, and the server's same thread not again`, leaseHits.length === 1 && leaseHits[0] === lease.id && !(await has('.mail-search-head')), leaseHits);
    const mails = await mailsOf(lease.id);
    await tap(await at(`.mail-search .mail-hit[data-thread="${lease.id}"]`));
    await page.until(`!!document.querySelector(${JSON.stringify(msg(mails.at(-1).id))})`, 15000);
    // The card slides in over the results: in view once it has.
    check(`${tag}: a hit opens its chat over the results`, await holds(`location.hash.includes(${JSON.stringify(`/c/${lease.id}`)}) && ${inViewJs('.center .mail-thread-pane')}`), await hash());
    // A chat arriving meanwhile (the demo world's) shows a toast over the chat's header: out of the way first.
    await page.eval(`document.querySelectorAll('.toasts .toast-x').forEach((b) => b.click())`);
    await holds(`!document.querySelector('.toasts .toast')`);
    await tap(await at(`${PANE} .conv-head .icon-btn.back`));
    check(`${tag}: back goes to the results`, await holds(`!location.hash.includes('/c/') && ${inViewJs('.sidebar .mail-search .mail-hit')}`), await hash());
    // Words in a body the hub holds: marked where they matched.
    await type('signed');
    await page.until(`!!document.querySelector('.mail-search .mail-hit mark')`, 15000);
    check(`${tag}: the hub's hit is marked where it matched`, (await page.eval<string>(`document.querySelector('.mail-search .mail-hit mark').textContent`)).toLowerCase() === 'signed');
    // Words only the server has: they come after the hub's own, under "On the server". A list's search keeps to the list
    // (Everything is all of Inbox), so this one is in all mail, as the search page's "Open in Mail" opens it; the
    // receipt is in a folder the hub does not follow.
    await layersSettled();
    await page.eval(`location.hash = ${JSON.stringify(inList('s:warranty'))}`);
    await page.until(`!!document.querySelector('.mail-search-head') && !/Searching the servers/.test(document.querySelector('.mail-search').textContent)`, 15000);
    const mine = await page.eval<number>(`[...document.querySelectorAll('.mail-search .mail-hit')].filter((r) => !r.matches('.mail-search-head ~ .mail-hit')).length`);
    const theirs = await page.eval<string[]>(`[...document.querySelectorAll('.mail-search-head ~ .mail-hit')].map((r) => r.querySelector('.mail-row-subject')?.textContent ?? '')`);
    check(`${tag}: what only the server has shows under "On the server"`, mine === 0 && theirs.join() === 'Your receipt, order #4102', { mine, theirs });
    check(`${tag}: no sideways overflow: search`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(' ', '-')}-search`);
    // The filter chips under Mail's search are gone: a filter is words in the box, as the empty search says.
    await type('lease is:unread');
    check(`${tag}: words in the box narrow the search`, (await hash()).includes('is%3Aunread'), await hash());

    tag = `desktop ${themeName}`;
    await page.size(1400, 900);
    await theme(themeName, '#/search?q=signed');
    await page.until(`!!document.querySelector('.mail-search-group .mail-hit')`, 15000);
    check(`${tag}: the search page has a Mail group`, (await page.eval<string>(`document.querySelector('.mail-search-group').textContent`)).includes('Lease renewal'));
    check(`${tag}: its hit is marked where it matched`, (await page.eval<string>(`document.querySelector('.mail-search-group .mail-hit mark')?.textContent ?? ''`)).toLowerCase() === 'signed');
    check(`${tag}: no sideways overflow: search page`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(' ', '-')}-search-page`);
    await click(await at('.mail-search-group .mail-search-all'));
    await page.until(`decodeURIComponent(location.hash).startsWith('#/inbox?mail=s:signed')`, 5000);
    await page.until(`!!document.querySelector('.sidebar .mail-search .mail-hit')`, 15000);
    check(`${tag}: "Open in Mail" shows the search in the Inbox's place`, (await page.eval<string>(`document.querySelector(${JSON.stringify(BOX)})?.value ?? ''`)) === 'signed');
    await click(await at(`.sidebar .mail-hit[data-thread="${lease.id}"]`));
    await page.until(`!!document.querySelector('.mail-thread-pane .conv-head')`, 15000);
    check(`${tag}: the results and the thread's chat side by side`, (await inView('.sidebar .mail-search')) && (await inView('.center .mail-thread-pane')) && (await has(`.sidebar .mail-hit.active[data-thread="${lease.id}"]`)));
    check(`${tag}: no sideways overflow: a list's search`, !(await overflow()).length, await overflow());
    await shot(`mail-${tag.replace(' ', '-')}-search`);
  }
}

try {
  if (protonRun) {
    await headerless('dither-dark', false, true);
    await headerless('dither-light', true, false);
  } else if (gmailRun) {
    await gmail('dither-dark', false, 'archive');
    await gmail('dither-light', true, 'trash');
    await gmail('dither-light', false, null);
    await gmail('dither-dark', true, null);
  } else {
    if (bigRun) {
      const box = (await mailNow()).mailboxes.find((b) => b.role === 'archive');
      if (!box || (box.total ?? 0) < 1000) throw new Error('no big Archive: start the hub with DITHER_DEMO_MAIL_BIG=1 for --big');
      await big('dither-dark', true, true);
      await big('dither-light', true, false);
      await big('dither-dark', false, false);
      await big('dither-light', false, false);
    }
    if (runs('phone')) {
      await phone('dither-dark', true);
      await phone('dither-light', false);
    }
    if (runs('desktop')) {
      await desktop('dither-dark');
      await desktop('dither-light');
    }
    if (runs('classification')) {
      await classification('dither-dark', true);
      await classification('dither-light', true);
      await classification('dither-light', false);
      await classification('dither-dark', false);
    }
    if (runs('filing')) await filing();
    if (withHtml && runs('html')) await htmlChecks();
    if (runs('search')) await search();
    if (runs('in-thread')) {
      await inThread('dither-dark');
      await inThread('dither-light');
    }
    if (runs('recipients')) await privateReply();
    // Last: it sends, which changes the demo world.
    if (runs('composer')) {
      await composer('dither-light', false);
      await composerDesktop('dither-light', false);
      await composerDesktop('dither-dark', true);
      await composer('dither-dark', true);
    }
  }
  check('no errors on the page', !page.errors.length, page.errors.slice(0, 5));
} catch (e) {
  failed++;
  console.log(`FAIL  ${(e as Error).message}`);
  await shot('mail-failure');
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
