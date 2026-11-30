/**
 * What a post can hold beyond words and pictures (docs/feed.md "What a post can hold"), and posts sent in a chat
 * (docs/rich-messages.md "Shared posts"), in a real browser against a demo hub of its own on a fresh data dir. The
 * demo's X account follows one post of each kind and has one group conversation.
 *
 *   bun scripts/verify-x-kinds.ts [--port <port>] [--web <built dist>] [--work <empty dir>] [--keep] [--shots <dir>]
 *
 * Checks, on a computer: a video shows its poster with its length and plays in place once pressed, leaving the list
 * where it is; a GIF loops silently with no controls; a picture under a warning loads nothing until pressed; link
 * cards large and small and a Space's, each opening its link; a poll open (choices, then Vote), voted in (bars, your
 * choice marked) and closed ("Final results"); a Community Note; an edited post; a quote X does not show; a bookmark
 * put on and taken off; where a post was posted and who can reply; a vote made in a post's thread showing on its card
 * in the list too, sent to X once; an Article's whole body in its thread; a quiet line where a post that cannot be
 * shown would be above its reply; the composer's poll (two to four choices, a length, never beside a picture, its
 * problems said, posted with one press) and X's refusal of a vote said in X's words; the group chat's shared posts
 * as cards that open the post's thread, its notices naming people, its calls, a GIF, a voice message, a timer and a
 * read tick. Then the same on a phone, nothing sideways. Every press is real input (DevTools Input events).
 *
 * Builds the web app unless --web names a build.
 */
import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch } from './browser.ts';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => (args.includes(`--${k}`) ? args[args.indexOf(`--${k}`) + 1] : d);
const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
const PORT = Number(opt('port', '0')) || (await freePort());
const root = resolve(import.meta.dir, '..');
const base = `http://127.0.0.1:${PORT}`;
const work = args.includes('--work') ? opt('work', '') : mkdtempSync(join(tmpdir(), `dither-verify-x-kinds-${PORT}-`));
mkdirSync(work, { recursive: true });
const shots = opt('shots', '');
if (shots) mkdirSync(shots, { recursive: true });

const X1 = 'acc_demo-x';

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
async function until(fn: () => Promise<boolean> | boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await Promise.resolve().then(fn).catch(() => false)) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out: ${what}`);
}
const json = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init).then((r) => r.json()) as Promise<any>;
const action = (acc: string, name: string) => json(`/api/accounts/${acc}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: name }) });
const writes = async (what: string) => (((await action(X1, 'writeLog')).result?.writes ?? []) as string[]).filter((w) => w === what).length;

let web = opt('web', '');
if (!web) {
  web = join(work, 'web');
  console.log('building the web app…');
  const b = Bun.spawnSync(['bunx', '--bun', 'vite', 'build', '--outDir', web, '--emptyOutDir'], { cwd: join(root, 'packages/web'), stdout: 'pipe', stderr: 'pipe' });
  if (b.exitCode !== 0) throw new Error('web build failed:\n' + b.stderr.toString());
}
if ((await fetch(`${base}/api/health`).catch(() => null))?.ok) throw new Error(`something is already listening on ${PORT}`);
const log = openSync(join(work, 'hub.log'), 'a');
const hub = Bun.spawn(['bun', join(root, 'packages/hub/src/main.ts'), '--demo', '--data', join(work, 'data'), '--port', String(PORT), '--host', '127.0.0.1', '--web', web], {
  env: { ...process.env, DITHER_DEMO_CHATTER: '0', DITHER_DEMO_POSTS: '0' },
  stdout: log,
  stderr: log,
});
await until(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok ?? false, 30_000, 'the hub did not start');
let boot = await json('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
await until(async () => (boot = await json('/api/bootstrap')).conversations.some((c: any) => c.network === 'x' && c.shape === 'group'), 15_000, 'the X group conversation');
const group = boot.conversations.find((c: any) => c.network === 'x' && c.shape === 'group');
// A picture to try beside a poll.
const PNG = join(work, 'shot.png');
writeFileSync(PNG, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

const { page, close } = await launch();
const q = (s: string) => JSON.stringify(s);
/** A real press at the middle of the first element matching, once nothing on the page is moving and nothing else lies
 * over that point (a toast stays a few seconds). */
async function tap(sel: string) {
  let r: { x: number; y: number; over?: string } | null = null;
  const end = Date.now() + 15_000;
  do {
    r = await page.eval<{ x: number; y: number; over?: string } | null>(
      `(() => { const e = document.querySelector(${q(sel)}); if (!e) return null; const moving = document.getAnimations().find((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity); if (moving) return { x: 0, y: 0, over: 'an animation still running' }; e.scrollIntoView({ block: 'center' }); window.scrollTo(0, 0); const b = e.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; const at = document.elementFromPoint(x, y); return { x, y, ...(b.width && b.height && at && (at === e || e.contains(at)) ? {} : { over: at ? at.outerHTML.slice(0, 120) : 'nothing' }) }; })()`,
    );
    if (r && !r.over) break;
    await Bun.sleep(50);
  } while (Date.now() < end);
  if (!r) throw new Error(`nothing to press: ${sel}`);
  if (r.over) throw new Error(`${sel} is covered or not drawn: ${r.over}`);
  for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
}
const typeText = (text: string) => page.send('Input.insertText', { text });
const count = (sel: string) => page.eval<number>(`document.querySelectorAll(${q(sel)}).length`);
const text = (sel: string) => page.eval<string>(`document.querySelector(${q(sel)})?.textContent ?? ''`);
/** Into the middle of its scroller, for a screenshot. */
const show = (sel: string) => page.eval(`document.querySelector(${q(sel)})?.scrollIntoView({ block: 'center' })`);
const shot = async (name: string) => shots && (await page.shot(join(shots, `${name}.png`)));
const sideways = () => page.eval<number>(`Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.feed-scroll, .timeline-scroll, .thread-scroll')].map((s) => s.scrollWidth - s.clientWidth))`);

try {
  await page.size(1410, 940);
  await page.goto(`${base}/#/feed`);
  await page.until(`document.querySelectorAll('.feed-main .feed-entry').length >= 20`, 30000);
  const entries = (await json('/api/feed/entries?source=following')).entries as any[];
  const find = (re: RegExp) => {
    const e = entries.find((e) => re.test(e.post.text));
    if (!e) throw new Error(`no post matches ${re}`);
    return e.post;
  };
  const P = {
    video: find(/Ten seconds from the rehearsal/),
    gif: find(/proof finally type-checks/),
    warned: find(/node 217 caught fire/),
    large: find(/Wrote up last month at work/),
    small: find(/changelog for repo-tools/),
    space: find(/Talking sheaves/),
    open: find(/reading group do next/),
    voted: find(/push or by pull/),
    closed: find(/Tabs or spaces/),
    noted: find(/Leap seconds end next year/),
    edited: find(/talk is on the 14th/),
    quotedGone: find(/best explanation of blame/),
    saved: find(/Reading list for the winter/),
    article: find(/Every draft I like started as a list/),
    community: find(/errata for the second edition/),
    gated: find(/review the gossip write-up/),
    underLimited: find(/notation is the crime/),
  };
  const card = (p: any) => `.feed-main [data-post="${p.id}"]`;

  // ---------------------------------------------------------------- video, GIF, warning
  const poster = await page.eval<any>(`(() => { const b = document.querySelector(${q(`${card(P.video)} .post-play`)}); return b && { img: !!b.querySelector('img'), badge: b.querySelector('.post-pic-kind')?.textContent, label: b.getAttribute('aria-label'), video: !!document.querySelector(${q(`${card(P.video)} video`)}) }; })()`);
  check('a video: its poster with its length, nothing playing yet', !!poster && poster.img && poster.badge === '0:10' && poster.label === 'Play the video, 0:10' && !poster.video, poster);
  const gif = await page.eval<any>(`(() => { const v = document.querySelector(${q(`${card(P.gif)} .post-gif video`)}); return v && { loop: v.loop, muted: v.muted, controls: v.controls, auto: v.autoplay, src: v.getAttribute('src'), badge: v.parentElement.querySelector('.post-pic-kind')?.textContent }; })()`);
  check('a GIF: a silent loop with no controls, its file through the hub', !!gif && gif.loop && gif.muted && !gif.controls && gif.auto && gif.src.startsWith('/media/') && gif.badge === 'GIF', gif);
  await show(`${card(P.gif)} .post-gif video`);
  await page.until(`(() => { const v = document.querySelector(${q(`${card(P.gif)} .post-gif video`)}); return !!v && !v.paused && v.currentTime > 0; })()`, 15000);
  check('…and it plays by itself', true);
  const veil = await page.eval<any>(`(() => { const b = document.querySelector(${q(`${card(P.warned)} .post-veil`)}); return b && { text: b.textContent, img: document.querySelectorAll(${q(`${card(P.warned)} .post-media img`)}).length, label: b.getAttribute('aria-label') }; })()`);
  check("a picture under a warning: covered, in the network's words, nothing loaded", !!veil && /Graphic violence/.test(veil.text) && /Show/.test(veil.text) && veil.img === 0 && veil.label === 'Graphic violence: show the picture', veil);
  await show(`${card(P.gif)}`);
  await shot('feed-desktop-video-gif-warning');
  const hashBefore = await page.eval<string>(`location.hash`);
  await tap(`${card(P.video)} .post-play`);
  await page.until(`(() => { const v = document.querySelector(${q(`${card(P.video)} .post-video video`)}); return !!v && !v.paused && v.currentTime > 0; })()`, 20000);
  check('pressed, the video plays in place, and the post is not opened', (await page.eval<string>(`location.hash`)) === hashBefore && (await page.eval<string>(`document.querySelector(${q(`${card(P.video)} .post-video video`)}).getAttribute('src')`)).startsWith('/media/'));
  await page.eval(`document.querySelector(${q(`${card(P.video)} .post-video video`)}).pause()`);
  await tap(`${card(P.warned)} .post-veil`);
  await page.until(`document.querySelectorAll(${q(`${card(P.warned)} .post-media img`)}).length === 1 && !document.querySelector(${q(`${card(P.warned)} .post-veil`)})`, 5000);
  check('pressed, the warned picture shows, and the post is not opened', (await page.eval<string>(`location.hash`)) === hashBefore);

  // ---------------------------------------------------------------- link cards
  const cardOf = (p: any) =>
    page.eval<any>(`(() => { const a = document.querySelector(${q(`${card(p)} .post-card`)}); return a && { cls: a.className, href: a.getAttribute('href'), target: a.target, rel: a.rel, img: !!a.querySelector('img.post-card-pic'), glyph: !!a.querySelector('.post-card-glyph'), site: a.querySelector('.post-card-site')?.textContent.trim(), kind: a.querySelector('.post-card-kind')?.textContent.trim() ?? null, title: a.querySelector('.post-card-title')?.textContent ?? null, desc: a.querySelector('.post-card-desc')?.textContent ?? null, column: getComputedStyle(a).flexDirection, w: a.querySelector('.post-card-pic')?.getBoundingClientRect().width ?? 0, cw: a.getBoundingClientRect().width }; })()`);
  const large = await cardOf(P.large);
  check('a large link card: its picture over the title, the description and the site, opening the link in a new tab', !!large && /\blarge\b/.test(large.cls) && large.img && large.column === 'column' && large.w >= large.cw - 4 && large.title === 'Fan-out in six hops' && /anti-entropy/.test(large.desc) && large.site === 'alicechen.example' && large.href === 'https://alicechen.example/notes/fan-out' && large.target === '_blank' && /noopener/.test(large.rel), large);
  const small = await cardOf(P.small);
  check('a small link card: a thumbnail beside the words', !!small && /\bsmall\b/.test(small.cls) && small.img && small.column === 'row' && small.w < 120 && small.title === 'repo-tools 2.0' && small.site === 'repo-tools.example', small);
  const space = await cardOf(P.space);
  check('a Space: marked Audio, with its title, opening on X', !!space && space.kind === 'Audio' && space.glyph && /X Spaces/.test(space.site) && space.title === 'Sheaves for people who route packets' && space.href.startsWith('https://x.com/i/spaces/'), space);
  await show(`${card(P.small)}`);
  await shot('feed-desktop-cards');

  // ---------------------------------------------------------------- polls
  const pollOf = (sel: string) =>
    page.eval<any>(`(() => { const p = document.querySelector(${q(sel)}); return p && { radios: [...p.querySelectorAll('button[role="radio"]')].map((b) => b.textContent.trim()), results: [...p.querySelectorAll('.post-poll-option.result')].map((o) => ({ text: o.querySelector('.post-poll-text').textContent.trim(), share: o.querySelector('.post-poll-share')?.textContent ?? null, mine: o.classList.contains('mine'), top: o.classList.contains('top'), bar: o.querySelector('.post-poll-bar')?.style.width })), foot: p.querySelector('.post-poll-foot span').textContent, vote: !!p.querySelector('.post-poll-vote'), error: p.querySelector('.post-poll-error')?.textContent.trim() ?? null }; })()`);
  let open = await pollOf(`${card(P.open)} .post-poll`);
  check('an open poll you have not voted in: its choices to press, no results, the votes and the time left', !!open && open.radios.join() === 'Chord,Kademlia,Pastry,Something newer' && !open.results.length && /^50 votes · (19|20) hours left$/.test(open.foot) && !open.vote, open);
  const voted = await pollOf(`${card(P.voted)} .post-poll`);
  check('a poll you voted in: a bar and a share per choice, yours marked', !!voted && !voted.radios.length && voted.results.map((r: any) => `${r.text}=${r.share}`).join() === 'Push=31%,Pull=58%,Both, badly=11%' && voted.results.filter((r: any) => r.mine).map((r: any) => r.text).join() === 'Pull' && voted.results[1].bar === '58%' && /^100 votes · (2|3) days left$/.test(voted.foot), voted);
  const closed = await pollOf(`${card(P.closed)} .post-poll`);
  check('a closed poll: the results, the winner marked, "Final results"', !!closed && !closed.radios.length && closed.results.map((r: any) => r.share).join() === '41%,59%' && closed.results[1].top && !closed.results[0].top && closed.foot === '1,000 votes · Final results', closed);
  await show(`${card(P.voted)}`);
  await shot('feed-desktop-polls');

  // ---------------------------------------------------------------- note, edited, gone, place, gate
  const note = await page.eval<any>(`(() => { const n = document.querySelector(${q(`${card(P.noted)} .post-note`)}); return n && { head: n.querySelector('.post-note-head').textContent.trim(), text: n.querySelector('.post-note-text').textContent, more: n.querySelector('.post-note-more')?.getAttribute('href') }; })()`);
  check('a Community Note under its post, with where it is read', !!note && note.head === 'Readers added context' && /by 2035, not next year/.test(note.text) && note.more.startsWith('https://x.com/i/birdwatch/n/'), note);
  check('an edited post says Edited by its time', (await text(`${card(P.edited)} .thread-head .post-tag`)).trim() === 'Edited' && (await count(`${card(P.noted)} .thread-head .post-tag`)) === 0);
  const gone = await page.eval<any>(`(() => { const g = document.querySelector(${q(`${card(P.quotedGone)} .post-quoted .post-gone`)}); return g && { text: g.textContent.trim(), link: g.closest('.post-quoted').getAttribute('role') }; })()`);
  check("a quote X does not show: X's words for why, in the quote's place, opening nothing", !!gone && gone.text === 'This Post is from an account that no longer exists.' && gone.link === null, gone);
  check('a post in a Community says where', (await text(`${card(P.community)} .post-place`)).replace(/\s+/g, ' ').trim() === 'in Graph Theory' && (await page.eval<string>(`document.querySelector(${q(`${card(P.community)} .post-place a`)})?.getAttribute('href') ?? ''`)).startsWith('https://x.com/i/communities/'));
  check('a post only some may answer says who', (await text(`${card(P.gated)} .post-gate`)).trim() === 'People the author follows can reply');
  await show(`${card(P.edited)}`);
  await shot('feed-desktop-note-edited-unavailable');

  // ---------------------------------------------------------------- bookmarks
  const mark = (p: any) => page.eval<any>(`(() => { const b = document.querySelector(${q(`${card(p)} .pa-btn.bookmark`)}); return b && { on: b.getAttribute('aria-pressed'), label: b.getAttribute('aria-label'), n: b.querySelector('.pa-n')?.textContent ?? null }; })()`);
  let saved = await mark(P.saved);
  check('a bookmarked post: its bookmark pressed in, with the count', !!saved && saved.on === 'true' && saved.label === 'Remove the bookmark, 40' && saved.n === '40', saved);
  let other = await mark(P.large);
  check('another: not pressed, its count beside it', !!other && other.on === 'false' && other.label === 'Bookmark, 21', other);
  await tap(`${card(P.large)} .pa-btn.bookmark`);
  await page.until(`document.querySelector(${q(`${card(P.large)} .pa-btn.bookmark`)})?.getAttribute('aria-pressed') === 'true'`, 5000);
  await until(async () => (await writes('postAct:bookmark')) === 1, 10000, 'the bookmark sent to X');
  other = await mark(P.large);
  check('a press bookmarks it at once, one more counted, and X is told once', other.label === 'Remove the bookmark, 22', other);
  await show(`${card(P.saved)}`);
  await shot('feed-desktop-bookmark-article-community');
  await tap(`${card(P.saved)} .pa-btn.bookmark`);
  await until(async () => (await writes('postAct:unbookmark')) === 1, 10000, 'the bookmark taken off on X');
  saved = await mark(P.saved);
  check('a press on a bookmarked one takes it off', saved.on === 'false' && saved.label === 'Bookmark, 39', saved);

  // ---------------------------------------------------------------- a poll's thread, before and after a vote
  await tap(`${card(P.open)} .post-text`);
  const focal = `.feed-thread .thread-focal[data-post="${P.open.id}"]`;
  await page.until(`document.querySelectorAll(${q(`${focal} .post-poll button[role="radio"]`)}).length === 4`, 20000);
  check("a post's thread has its poll, to vote in", true);
  await shot('thread-poll-before');
  await tap(`${focal} .post-poll-options li:nth-child(2) button`);
  await page.until(`document.querySelector(${q(`${focal} .post-poll-options li:nth-child(2) button`)})?.getAttribute('aria-checked') === 'true' && !!document.querySelector(${q(`${focal} .post-poll-vote`)})`, 5000);
  check('a choice pressed is only chosen: nothing is sent until Vote', (await writes('postVote')) === 0 && (await text(`${focal} .post-poll-vote`)).trim() === 'Vote');
  await tap(`${focal} .post-poll-vote`);
  await page.until(`!!document.querySelector(${q(`${focal} .post-poll-option.result.mine`)})`, 15000);
  open = await pollOf(`${focal} .post-poll`);
  check('Vote: the poll updates in place, your choice marked, one more vote counted', !open.radios.length && open.results.filter((r: any) => r.mine).map((r: any) => r.text).join() === 'Kademlia' && /^51 votes · /.test(open.foot) && open.results.map((r: any) => r.share).join() === '27%,45%,10%,18%', open);
  check('…sent to X once', (await writes('postVote')) === 1);
  await page.until(`!!document.querySelector(${q(`${card(P.open)} .post-poll-option.result.mine`)})`, 5000);
  check('…and its card in the list shows the vote too', (await pollOf(`${card(P.open)} .post-poll`)).results[1].mine);
  const kept = (await json('/api/feed/entries?source=following')).entries.find((e: any) => e.post.id === P.open.id);
  check('…as the hub keeps it for the next read', kept.post.poll.mine?.join() === '2' && kept.post.poll.voters === 51, kept.post.poll);
  await shot('thread-poll-after');

  // ---------------------------------------------------------------- an Article, and an answer to a post not shown
  await tap(`${card(P.article)} .post-title`);
  await page.until(`!!document.querySelector(${q(`.feed-thread .thread-focal[data-post="${P.article.id}"] .thread-article h2`)})`, 20000);
  const art = await page.eval<any>(`(() => { const a = document.querySelector('.feed-thread .thread-focal .thread-article'); return { title: document.querySelector('.feed-thread .thread-focal .post-title')?.textContent, heads: [...a.querySelectorAll('h2')].map((h) => h.textContent), list: a.querySelectorAll('ol li').length, quote: !!a.querySelector('blockquote') }; })()`);
  check("an X Article's thread has its whole body: headings, a list, a quote", art.title === 'Lists first' && art.heads.join() === 'Why a list,Putting it in order,When to stop' && art.list === 3 && art.quote, art);
  await shot('thread-article');
  await tap(`${card(P.underLimited)} .post-text`);
  await page.until(`!!document.querySelector(${q(`.feed-thread .thread-focal[data-post="${P.underLimited.id}"]`)}) && !!document.querySelector('.feed-thread .thread-gone .post-gone')`, 20000);
  const above = await page.eval<any>(`(() => { const g = document.querySelector('.feed-thread .thread-gone'); const f = document.querySelector('.feed-thread .thread-focal'); return { text: g.querySelector('.post-gone').textContent.trim(), before: !!(g.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING), face: g.querySelectorAll('img, .avatar').length, tab: g.getAttribute('tabindex') }; })()`);
  check("above an answer to a post X does not show: X's words for why, quietly, where that post would be", /limits who can view their Posts/.test(above.text) && above.before && above.face === 0 && above.tab === null, above);
  await shot('thread-unavailable-above');

  // ---------------------------------------------------------------- the composer's poll
  await page.eval(`document.querySelector('.feed-main .feed-scroll').scrollTop = 0`);
  await tap('.feed-main .feed-compose-closed');
  await page.until(`!!document.querySelector('.feed-composer textarea')`, 10000);
  check('the composer offers a poll, where the account can post one', (await count('.feed-composer .feed-poll-add')) === 1 && (await count('.feed-composer [data-poll-form]')) === 0);
  const file = await page.send<any>('Runtime.evaluate', { expression: `document.querySelector('.feed-composer input[type=file]')` });
  await page.send('DOM.setFileInputFiles', { files: [PNG], objectId: file.result.objectId });
  await page.until(`!!document.querySelector('.feed-pic') && !document.querySelector('.feed-pic.up')`, 15000);
  check('…not beside a picture: with one attached the poll button is gone', (await count('.feed-composer .feed-poll-add')) === 0);
  await tap('.feed-composer .feed-pic-x');
  await page.until(`!document.querySelector('.feed-pic') && !!document.querySelector('.feed-composer .feed-poll-add')`, 5000);
  await tap('.feed-composer textarea');
  await typeText('Which day suits the plot?');
  await tap('.feed-composer .feed-poll-add');
  await page.until(`document.querySelectorAll('.feed-composer [data-poll-form] .compose-poll-row input').length === 2`, 5000);
  const formAt = await page.eval<any>(`({ limit: document.querySelector('.compose-poll-limit').textContent.trim(), lengths: [...document.querySelectorAll('.compose-poll-length option')].map((o) => o.textContent), length: document.querySelector('.compose-poll-length select').selectedOptions[0].textContent, pics: document.querySelector('.feed-composer button[aria-label="Add pictures"]').disabled, sched: document.querySelector('.feed-composer button[aria-label="Schedule"]').disabled, max: document.querySelector('.compose-poll-row input').maxLength, send: document.querySelector('.feed-composer .compose-send').disabled })`);
  check('the poll form: two choices to start, 2 to 4 said, 25 characters each, a length to pick starting at a day', formAt.limit === '2 to 4 choices' && formAt.max === 25 && formAt.length === '1 day' && formAt.lengths.join() === '5 minutes,30 minutes,1 hour,6 hours,1 day,3 days,7 days', formAt);
  check('…with it open, no picture can be added and it cannot be scheduled, and it cannot go with no choices', formAt.pics && formAt.sched && formAt.send, formAt);
  const row = (n: number) => `.feed-composer .compose-poll-row:nth-of-type(${n + 1}) input`;
  await tap(row(1));
  await typeText('Saturday');
  await tap(row(2));
  await typeText('Sunday');
  await page.until(`document.querySelectorAll('.feed-composer .compose-poll-row input').length === 3`, 5000);
  check('a third choice is offered once the second is written', (await page.eval<string>(`document.querySelector(${q(row(3))}).placeholder`)) === 'Add a choice' && !(await page.eval<boolean>(`document.querySelector('.feed-composer .compose-send').disabled`)));
  await tap(row(3));
  await typeText('sunday');
  await page.until(`!!document.querySelector('.feed-composer [data-poll-problem]')`, 5000);
  check('two choices the same: said, and it cannot be posted', (await text('.feed-composer [data-poll-problem]')).trim() === 'Two choices say the same.' && (await page.eval<boolean>(`document.querySelector('.feed-composer .compose-send').disabled`)));
  await tap('.feed-composer button[aria-label="Remove choice 3"]');
  await page.until(`!document.querySelector('.feed-composer [data-poll-problem]') && !document.querySelector('.feed-composer .compose-send').disabled`, 5000);
  await page.eval(`(() => { const s = document.querySelector('.compose-poll-length select'); s.value = '60'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await page.until(`document.querySelector('.compose-poll-length select').selectedOptions[0].textContent === '1 hour'`, 5000);
  await shot('composer-poll-desktop');
  await tap('.feed-composer .compose-send');
  const mine = () => json('/api/feed/entries?source=mine');
  await until(async () => (await mine()).entries.some((e: any) => e.post.text === 'Which day suits the plot?'), 15000, 'the post with its poll');
  const made = (await mine()).entries.find((e: any) => e.post.text === 'Which day suits the plot?').post;
  check('Post: one post on X with the poll, its two choices and its hour', made.poll?.options.map((o: any) => o.text).join() === 'Saturday,Sunday' && Math.abs(made.poll.expires - Date.now() - 3_600_000) < 120_000 && (await writes('publish')) === 1, made.poll);
  await page.until(`document.querySelectorAll(${q(`${card(made)} .post-poll button[role="radio"]`)}).length === 2 && !document.querySelector('.feed-composer [data-poll-form]')`, 10000);
  check('…on top of Following with its poll, and the form gone from the box', true);

  // X refuses a vote: its sentence under the poll, and the vote can be made again.
  await action(X1, 'failNextAct');
  await tap(`${card(made)} .post-poll-options li:nth-child(1) button`);
  await tap(`${card(made)} .post-poll-vote`);
  await page.until(`!!document.querySelector(${q(`${card(made)} .post-poll-error`)})`, 10000);
  let own = await pollOf(`${card(made)} .post-poll`);
  check("a vote X refuses: X's sentence under the poll, nothing marked, the choice still picked", /X said no/.test(own.error) && own.radios.length === 2 && !own.results.length && own.vote, own);
  await tap(`${card(made)} .post-poll-vote`);
  await page.until(`!!document.querySelector(${q(`${card(made)} .post-poll-option.result.mine`)})`, 10000);
  own = await pollOf(`${card(made)} .post-poll`);
  check('…voted again, it counts, and the sentence is gone', own.results[0].mine && own.results[0].share === '100%' && /^1 vote · /.test(own.foot) && own.error === null, own);
  check('nothing sideways on a computer', (await sideways()) <= 0, await sideways());

  // ---------------------------------------------------------------- the group chat
  await page.goto(`${base}/#/inbox/c/${group.id}`);
  await page.until(`document.querySelectorAll('.timeline-scroll .shared-post').length === 3`, 30000);
  const chat = await page.eval<any>(`(() => {
    const msgs = [...document.querySelectorAll('.timeline-scroll [data-mid], .timeline-scroll .msg')];
    const all = document.querySelector('.timeline-scroll').textContent;
    const groups = [...document.querySelectorAll('.timeline-scroll .shared-posts')];
    return {
      n: msgs.length,
      added: /Alice Chen added you, @?Ravi\\./.test(all.replace(/@/g, '')),
      named: all.includes('You named the group “Allotment”.'),
      raw: /<@\\d/.test(all),
      missed: all.includes('📞 Missed voice call'),
      call: all.includes('📹 Video call, 1:01'),
      groups: groups.map((g) => g.querySelectorAll('.shared-post').length),
      first: groups[0] && { who: groups[0].querySelector('.post-who b')?.textContent, poll: groups[0].querySelectorAll('.post-poll-option.result').length, mine: groups[0].querySelector('.post-poll-option.mine')?.textContent.trim() },
      second: groups[1] && { play: !!groups[1].querySelector('.post-play'), gone: groups[1].querySelector('.post-gone')?.textContent.trim() },
      embed: document.querySelector('.timeline-scroll .embed .embed-title')?.textContent ?? null,
      gif: (() => { const v = document.querySelector('.timeline-scroll video.att-gif'); return v && { loop: v.loop, muted: v.muted, controls: v.controls }; })(),
      timers: document.querySelectorAll('.timeline-scroll .msg-disappears').length,
    };
  })()`);
  check("the group's notices name people, never a raw id", chat.added && chat.named && !chat.raw, chat);
  check('its calls are lines: a missed one, and one with its length', chat.missed && chat.call, chat);
  check("a post sent with words is the feed's card under them, with its poll as you left it", chat.groups.join() === '1,2' && chat.first?.who === 'Ravi' && chat.first.poll === 3 && /^Pull/.test(chat.first.mine ?? ''), chat);
  check('posts sent alone stack: one with its video to play, one X does not show as its quiet line', chat.second?.play && chat.second.gone === 'This Post is from an account that no longer exists.', chat.second);
  check("a link's card, a GIF that loops with no controls, and the timer on messages that disappear", chat.embed === 'Plot 14, north row' && chat.gif?.loop && chat.gif.muted && !chat.gif.controls && chat.timers === 2, chat);
  await show('.timeline-scroll .shared-posts');
  await shot('chat-shared-posts-desktop');
  await page.eval(`(() => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = s.scrollHeight; })()`);
  await shot('chat-calls-notices-desktop');
  check('nothing sideways in the chat', (await sideways()) <= 0, await sideways());
  await tap('.timeline-scroll .shared-posts .shared-post .post-text');
  await page.until(`location.hash.includes(${q(`pst_x_${P.voted.id}`)}) && !!document.querySelector(${q(`.thread-focal[data-post="${P.voted.id}"]`)})`, 20000);
  check("a press on a shared post opens the post's thread here", true, await page.eval<string>(`location.hash`));

  // ---------------------------------------------------------------- a phone
  await page.goto('about:blank');
  await page.size(390, 844, true);
  await page.goto(`${base}/#/feed`);
  await page.until(`document.querySelectorAll('.feed-main .feed-entry').length >= 20`, 30000);
  for (const [name, p] of [['video-gif-warning', P.gif], ['cards', P.small], ['polls', P.voted], ['note-edited-unavailable', P.edited], ['bookmark-article-community', P.article]] as const) {
    await show(card(p));
    await page.until(`(() => { const b = document.querySelector(${q(card(p))})?.getBoundingClientRect(); return !!b && b.bottom > 0 && b.top < innerHeight; })()`, 5000);
    await shot(`feed-phone-${name}`);
  }
  const phone = { video: await count(`${card(P.video)} .post-play`), cardW: (await cardOf(P.large)).cw, polls: (await pollOf(`${card(P.voted)} .post-poll`)).results.length, veil: await count(`${card(P.warned)} .post-veil`) };
  check('on a phone: the same parts, a card as wide as the post', phone.video === 1 && phone.veil === 1 && phone.polls === 3 && phone.cardW > 250 && phone.cardW <= 390, phone);
  check('…nothing sideways', (await sideways()) <= 0, await sideways());
  await tap('.feed-fab');
  await page.until(`!!document.querySelector('.feed-compose-sheet .feed-composer textarea')`, 5000);
  await page.until(`document.activeElement === document.querySelector('.feed-compose-sheet textarea')`, 3000);
  await typeText('Rain cover or no rain cover?');
  await tap('.feed-compose-sheet .feed-poll-add');
  await page.until(`document.querySelectorAll('.feed-compose-sheet [data-poll-form] .compose-poll-row input').length === 2`, 5000);
  await tap('.feed-compose-sheet .compose-poll-row:nth-of-type(2) input');
  await typeText('Cover');
  await tap('.feed-compose-sheet .compose-poll-row:nth-of-type(3) input');
  await typeText('No cover');
  await page.until(`!document.querySelector('.feed-compose-sheet .compose-send').disabled`, 5000);
  check("on a phone, the poll form is in the composer's sheet, inside its width", (await page.eval<number>(`(() => { const f = document.querySelector('.feed-compose-sheet [data-poll-form]').getBoundingClientRect(); return f.right; })()`)) <= 390 && (await sideways()) <= 0);
  await shot('composer-poll-phone');
  await page.goto('about:blank');
  await page.goto(`${base}/#/inbox/c/${group.id}`);
  await page.until(`document.querySelectorAll('.timeline-scroll .shared-post').length === 3`, 30000);
  await show('.timeline-scroll .shared-posts');
  await page.until(`(() => { const b = document.querySelector('.timeline-scroll .shared-posts').getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; })()`, 5000);
  check('on a phone, a shared post fits the chat', (await page.eval<number>(`Math.max(...[...document.querySelectorAll('.timeline-scroll .shared-post')].map((e) => e.getBoundingClientRect().right))`)) <= 390 && (await sideways()) <= 0, await sideways());
  await shot('chat-shared-posts-phone');
  await page.eval(`(() => { const s = document.querySelector('.timeline-scroll'); s.scrollTop = s.scrollHeight; })()`);
  await shot('chat-calls-notices-phone');

  const errors = page.errors.filter((e) => !/WebSocket connection|Failed to load resource/.test(e));
  check('no script errors', !errors.length, errors);
} catch (e) {
  failed++;
  console.log('FAIL  ', e);
  if (shots) await page.shot(join(shots, 'x-kinds-failed.png')).catch(() => {});
} finally {
  await close();
  hub.kill('SIGTERM');
  await hub.exited;
  if (!args.includes('--keep')) rmSync(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
