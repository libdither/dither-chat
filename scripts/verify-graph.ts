/**
 * The people graph (docs/people-graph.md), end to end against a demo hub in headless Chromium:
 * /api/graph and /api/graph/time carry no message text; the graph opens from the People header as a chunk of its own;
 * it draws shared-attention-time nodes, smooth-min SDF place blobs, and the permanent hover-live inspector;
 * switching Time / % Share, decay windows, platform filters, Find, pinning, POV switching, multi-select, Tune, light
 * theme, empty state, and phone layout all work cleanly with zero page errors.
 *
 *   bun scripts/verify-graph.ts http://127.0.0.1:8670 [/tmp/shots]
 * The hub must be a demo hub (--demo). It turns server members on (and back off at the end).
 */
import { mkdirSync } from 'node:fs';
import { launch } from './browser.ts';

const hub = process.argv[2] ?? 'http://127.0.0.1:8670';
const shots = process.argv[3];
if (shots) mkdirSync(shots, { recursive: true });

const boot = (await fetch(`${hub}/api/bootstrap`).then((r) => r.json())) as any;
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');

let failures = 0;
const check = (ok: unknown, what: string, detail: unknown = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail !== '' ? `  ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};
const graph = () => fetch(`${hub}/api/graph`).then((r) => r.json()) as Promise<any>;
const graphTime = () => fetch(`${hub}/api/graph/time`).then((r) => r.json()) as Promise<any>;
const retention = (b: unknown) => fetch(`${hub}/api/retention`, { method: 'PUT', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } });
const bits = (g: any) => {
  let or = 0;
  for (let i = 2; i < g.links.length; i += 3) or |= g.links[i];
  return or;
};
const pairsUnique = (g: any) => new Set(Array.from({ length: g.links.length / 3 }, (_, k) => `${g.links[3 * k]}:${g.links[3 * k + 1]}`)).size === g.links.length / 3;

// Endpoints: /api/graph (members off, then on) and /api/graph/time.
await retention({ adversarial: false, members: false, confirm: true });
const off = await graph();
check(off.members === false && !(bits(off) & 1), 'members off: no link from members seen', { members: off.members, sources: bits(off) });
check(off.places.some((p: any) => p.kind === 'group') && off.links.length > 0, 'group chats already link people', { people: off.people.length, places: off.places.length });

await retention({ adversarial: true, members: true });
await fetch(`${hub}/api/demo/reset`, { method: 'POST' });
let on: any = null;
for (let i = 0; i < 40; i++) {
  on = await graph();
  if (bits(on) & 1) break;
  await Bun.sleep(250);
}
check(on.members === true && bits(on) & 1, 'members on: members seen link people to their server', { sources: bits(on) });
check(pairsUnique(on), 'each person–place pair once');
check(!JSON.stringify(on).match(/"(body|text|bio)"/), 'no message text or profile fields in /api/graph');

const tm = await graphTime();
check(tm.people?.[0] === 'me' && tm.people.length > 1 && tm.pairs.length > 0, '/api/graph/time returns people, places and pairs', {
  people: tm.people?.length,
  places: tm.places?.length,
  pairsLen: tm.pairs?.length,
});
check(!JSON.stringify(tm).match(/"(body|text|bio)"/), 'no message text or profile fields in /api/graph/time');

const { page: p, close } = await launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const clickAt = async (x: number, y: number, clickCount = 1) => {
  for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
};
const click = async (sel: string) => {
  const r = await p.eval<{ x: number; y: number } | null>(
    `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  if (!r) throw new Error(`nothing matches ${sel}`);
  await clickAt(r.x, r.y);
};
const clickText = async (sel: string, text: string) => {
  const r = await p.eval<{ x: number; y: number } | null>(
    `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getBoundingClientRect().width > 0 && x.textContent.includes(${JSON.stringify(text)})); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  if (!r) throw new Error(`nothing matches ${sel} with ${text}`);
  await clickAt(r.x, r.y);
};
const chunks = () => p.eval<string[]>(`performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /\\.js$/.test(n))`);
const fakeEmpty = () =>
  p.eval(
    `(() => { const f = window.__realFetch ??= window.fetch; window.fetch = (u, ...a) => /\\/api\\/graph\\/time$/.test(String(u)) ? Promise.resolve(new Response(JSON.stringify({ people: ['me'], places: [], pairs: [] }), { headers: { 'content-type': 'application/json' } })) : f(u, ...a); })()`,
  );
const restoreFetch = () => p.eval(`(() => { if (window.__realFetch) window.fetch = window.__realFetch; })()`);

try {
  await p.size(1360, 900);
  await p.goto(`${hub}/#/people`);
  await p.until(`!!document.querySelector('.side-graph')`, 15000);
  check(!(await chunks()).some((n) => n.startsWith('GraphView')), 'the graph is not loaded with the app');

  await click('.side-graph');
  await p.until(`!!document.querySelector('.pgt-cv') && !!document.querySelector('.pgt-aside')`, 15000);
  check((await p.eval('location.hash')) === '#/people/graph', 'the People header opens it', await p.eval('location.hash'));
  check((await chunks()).some((n) => n.startsWith('GraphView')), 'loaded as a lazy chunk of its own', (await chunks()).filter((n) => /Graph/.test(n)));

  // Wait for force layout to draw pixels on the 2D canvas.
  await p.until(
    `(() => { const c = document.querySelector('.pgt-cv'); if (!c || !c.width) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 23) if (d[i] > 0) n++; return n > 200; })()`,
    10000,
  );
  await Bun.sleep(900);
  if (shots) await p.shot(`${shots}/after-overview.png`);
  check(true, 'nodes, links, and smooth-min blobs draw on the canvas');
  check(await p.eval<boolean>(`!!document.querySelector('.pgt-key-closed')`), 'Key starts collapsed by default');
  await click('.pgt-key-closed');
  await p.until(`document.querySelectorAll('.pgt-key-row').length >= 3`, 3000);
  check((await p.eval<number>(`document.querySelectorAll('.pgt-key-row').length`)) >= 3, 'Key expands to show legend rows');
  await click('.pgt-key .pgt-x');
  await p.until(`!!document.querySelector('.pgt-key-closed')`, 3000);

  // Permanent right-hand inspector is visible immediately with perspective overview.
  const asideText = await p.eval<string>(`document.querySelector('.pgt-aside')?.innerText ?? ''`);
  check(/overview|closest people/i.test(asideText) && asideText.length > 40, 'permanent inspector renders perspective summary immediately');

  // Switching Time / % Share and decay windows works.
  await clickText('.pgt-seg button', '% Share');
  check((await p.eval<string>(`document.querySelector('.pgt-blurb')?.innerText ?? ''`)).includes('mutual fraction'), '% Share metric active');
  await clickText('.pgt-seg button', 'All');
  await clickText('.pgt-seg button', '1 yr');
  await clickText('.pgt-seg button', 'Time');

  // Platform filter + Reset filters + Filters popover with active count badge.
  const netBtns = await p.eval<number>(`document.querySelectorAll('.pgt-nets button').length`);
  if (netBtns > 2) {
    await p.eval(`document.querySelectorAll('.pgt-nets button')[1].click()`);
    await Bun.sleep(150);
    const pressed = await p.eval<string>(`document.querySelectorAll('.pgt-nets button')[1].getAttribute('aria-pressed')`);
    check(pressed === 'true', 'platform filter toggles cleanly');
    check(await p.eval<boolean>(`!!document.querySelector('.pgt-reset-btn')`), 'Reset filters appears when platform filter is active');
    await click('.pgt-reset-btn');
    await p.until(`!document.querySelector('.pgt-reset-btn')`, 3000);
    check(await p.eval<boolean>(`!document.querySelector('.pgt-reset-btn')`), 'Reset filters clears active platform filter');
  }
  await click('.pgt-filters-btn');
  await p.until(`!!document.querySelector('.pgt-filters-pop')`, 3000);
  await clickText('.pgt-filters-pop [aria-label="Show"] button', 'Groups');
  await p.until(`document.querySelector('.pgt-filter-badge')?.textContent === '1'`, 3000);
  check((await p.eval<string>(`document.querySelector('.pgt-filter-badge')?.textContent ?? ''`)) === '1', 'Filters popover badge tracks active secondary filters');
  await p.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await p.until(`!document.querySelector('.pgt-filters-pop')`, 3000);
  check((await p.eval<string>('location.hash')) === '#/people/graph', 'Escape closes Filters popover without leaving the graph');
  await click('.pgt-reset-btn');
  await p.until(`!document.querySelector('.pgt-reset-btn')`, 3000);

  // Finder combobox: "No matches" empty row, Escape dismissal, and Enter to pick + pin in inspector.
  await p.eval(`(() => { const i = document.querySelector('.pgt-find'); i.focus(); i.value = 'zzznomatchzzz'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.until(`!!document.querySelector('.pgt-hits-empty')`, 3000);
  check((await p.eval<string>(`document.querySelector('.pgt-hits-empty')?.textContent?.trim() ?? ''`)) === 'No matches', 'Finder shows No matches when nothing matches');
  await p.eval(`document.querySelector('.pgt-find').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await p.until(`!document.querySelector('.pgt-hits')`, 3000);
  check(await p.eval<boolean>(`!document.querySelector('.pgt-hits')`), 'Escape dismisses Finder results');

  const targetPerson = on.people.find((x: any) => tm.people.includes(x.id) && x.name);
  const targetName = targetPerson?.name ?? '';
  check(!!targetName, 'graph has a named person to find', targetName);
  if (targetName) {
    await p.eval(
      `(() => { const i = document.querySelector('.pgt-find'); i.focus(); i.value = ${JSON.stringify(targetName)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
    await p.until(`!!document.querySelector('.pgt-hits .pgt-hit')`, 3000);
    await p.eval(`document.querySelector('.pgt-find').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await p.until(`(document.querySelector('.pgt-aside')?.innerText ?? '').includes(${JSON.stringify(targetName)})`, 5000);
    await Bun.sleep(450);
    if (shots) await p.shot(`${shots}/after-pinned.png`);
    const pinText = await p.eval<string>(`document.querySelector('.pgt-aside')?.innerText ?? ''`);
    check(pinText.includes(targetName) && /Profile|View from/i.test(pinText), 'Find pins person in permanent inspector with actions');

    // Switch perspective (POV) to that person.
    await clickText('.pgt-aside button', 'View from');
    await p.until(`document.querySelector('.pgt-pov')?.classList.contains('custom')`, 5000);
    await Bun.sleep(900);
    if (shots) await p.shot(`${shots}/after-pov.png`);
    check((await p.eval<string>(`document.querySelector('.pgt-pov-lbl')?.textContent ?? ''`)).length > 0, 'switched perspective to person');
    // Reset perspective back to You and unpin.
    await click('.pgt-pov-x');
    await p.until(`!document.querySelector('.pgt-pov')?.classList.contains('custom')`, 5000);
    await click('.pgt-aside .pgt-x');
    await p.until(`document.querySelectorAll('.pgt-aside .pgt-tie').length >= 2`, 5000);
  }

  // Multi-select: click Select +, click two rows in the inspector to compare bridges.
  await clickText('.pgt-bar .pgt-btn', 'Select +');
  const rowCount = await p.eval<number>(`document.querySelectorAll('.pgt-aside .pgt-tie').length`);
  check(rowCount >= 2, 'overview lists closest people for multi-select', rowCount);
  if (rowCount >= 2) {
    await p.eval(`document.querySelectorAll('.pgt-aside .pgt-tie')[0].click()`);
    await Bun.sleep(150);
    await p.eval(`document.querySelectorAll('.pgt-aside .pgt-tie')[0].click()`);
    await p.until(`!!document.querySelector('.pgt-selfloat')`, 5000);
    await Bun.sleep(450);
    if (shots) await p.shot(`${shots}/after-multiselect.png`);
    check((await p.eval<number>(`document.querySelectorAll('.pgt-selchip').length`)) >= 2, 'multi-select shows floating selection chips and shared comparison');
    await clickText('.pgt-aside button', 'Clear');
  }

  // Tune drawer opens inside the aside slot.
  await clickText('.pgt-bar .pgt-btn', 'Tune');
  await p.until(`!!document.querySelector('.pgt-tweaks')`, 3000);
  const sliders = await p.eval<number>(`document.querySelectorAll('.pgt-tweaks input[type=range]').length`);
  check(sliders >= 5, 'Tune panel opens with channel and layout sliders', sliders);
  if (shots) await p.shot(`${shots}/after-tune.png`);
  await clickText('.pgt-bar .pgt-btn', 'Tune');

  // Same person? button navigates cleanly.
  await click('.pgt-same-btn');
  await p.until(`location.hash === '#/people/same'`, 5000);
  check((await p.eval('location.hash')) === '#/people/same', 'Same person? button opens merge review');
  await p.goto(`${hub}/#/people/graph`);
  await p.until(`!!document.querySelector('.pgt-cv')`, 10000);

  // Light theme renders cleanly.
  await p.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: 'light' }))`);
  await p.eval('location.reload()');
  await p.until(`!!document.querySelector('.pgt-cv') && document.documentElement.dataset.theme === 'light'`, 15000);
  await Bun.sleep(700);
  if (shots) await p.shot(`${shots}/after-light.png`);
  check((await p.eval('document.documentElement.dataset.theme')) === 'light', 'light theme supported');
  await p.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: 'dark' }))`);

  // Empty state explains how attention time fills in.
  await fakeEmpty();
  await click('button[aria-label="Reload graph"]');
  await p.until(`!!document.querySelector('.pgt-empty')`, 5000);
  const empty = await p.eval<string>(`document.querySelector('.pgt-empty')?.innerText ?? ''`);
  check(empty.includes('No shared attention time yet'), 'empty graph explains how it fills in', empty.slice(0, 80));
  await restoreFetch();

  // Phone layout: nothing wider than the screen, swipe right stays on graph, back button leaves.
  await p.size(390, 844, true);
  await p.goto(`${hub}/#/people`);
  await p.eval('location.reload()');
  await p.until(`[...document.querySelectorAll('.side-graph')].some((e) => e.getBoundingClientRect().width > 0)`, 15000);
  await click('.side-graph');
  await p.until(`!!document.querySelector('.pgt-cv')`, 15000);
  await Bun.sleep(700);
  const wide = await p.eval<{ page: number; pane: number; w: number }>(
    `({ page: document.scrollingElement.scrollWidth, pane: document.querySelector('.pg-pane').scrollWidth, w: innerWidth })`,
  );
  check(wide.page <= wide.w && wide.pane <= wide.w, 'on a phone, nothing wider than the screen', wide);
  const stage = await p.eval<number>(`document.querySelector('.pgt-stage').getBoundingClientRect().height`);
  check(stage > 220, 'and the graph canvas has room', Math.round(stage));
  if (shots) await p.shot(`${shots}/after-phone.png`);

  const touch = (type: string, pts: [number, number][]) => p.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y]) => ({ x, y })) });
  for (const y of [320, 30]) {
    await touch('touchStart', [[30, y]]);
    for (let i = 1; i <= 14; i++) await touch('touchMove', [[30 + i * 20, y + i]]);
    await touch('touchEnd', []);
    await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
    const at = await p.eval<{ hash: string; left: number }>(
      `({ hash: location.hash, left: Math.round(document.querySelector('.pg-pane')?.getBoundingClientRect().left ?? -1) })`,
    );
    check(at.hash === '#/people/graph' && at.left === 0, `on a phone, swipe right ${y > 100 ? 'on canvas' : 'on header'} stays on graph`, at);
  }
  await click('.pg-pane .dir-back');
  await p.until(`location.hash === '#/people'`, 5000).catch(() => {});
  check((await p.eval<string>('location.hash')) === '#/people', 'and its back button leaves');

  check(!p.errors.length, 'no page errors', p.errors.slice(0, 5));
} finally {
  await close();
  await retention({ adversarial: false, members: false, confirm: true });
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
