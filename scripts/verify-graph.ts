/**
 * The people graph (docs/people-graph.md), end to end against a demo hub in headless Chromium: /api/graph uses server
 * members only once their switch is on; the graph opens from the People header as a chunk of its own; it draws,
 * filters by network, account and server, finds someone, and a click on a node picks it and opens its page; a Same
 * person? group opens its merge card from its badge, and merges; an empty
 * graph says how it fills in; and a synthetic graph of ~11k nodes stays responsive, capped with "showing N of M".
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
const retention = (b: unknown) => fetch(`${hub}/api/retention`, { method: 'PUT', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } });
const bits = (g: any) => {
  let or = 0;
  for (let i = 2; i < g.links.length; i += 3) or |= g.links[i];
  return or;
};
const pairsUnique = (g: any) => new Set(Array.from({ length: g.links.length / 3 }, (_, k) => `${g.links[3 * k]}:${g.links[3 * k + 1]}`)).size === g.links.length / 3;

// The endpoint: members off, then on.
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
check(!JSON.stringify(on).match(/"(body|text|bio)"/), 'no message text or profile fields');
const dither = on.places.findIndex((p: any) => p.kind === 'space' && /dither/i.test(p.name ?? ''));
check(dither >= 0 && on.places[dither].total > 0, 'the demo server, with the network’s member count', on.places[dither]);

const { page: p, close } = await launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const click = async (sel: string) => {
  const r = await p.eval<{ x: number; y: number } | null>(
    `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  if (!r) throw new Error(`nothing matches ${sel}`);
  await clickAt(r.x, r.y);
};
/** The first shown match whose text has this in it. */
const clickText = async (sel: string, text: string) => {
  const r = await p.eval<{ x: number; y: number } | null>(
    `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getBoundingClientRect().width > 0 && x.textContent.includes(${JSON.stringify(text)})); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
  );
  if (!r) throw new Error(`nothing matches ${sel} with ${text}`);
  await clickAt(r.x, r.y);
};
const clickAt = async (x: number, y: number, clickCount = 1) => {
  for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
};
const status = () => p.eval<string>(`document.querySelector('.pg-showing')?.textContent ?? ''`);
const shownPeople = async () => Number((await status()).match(/Showing ([\d,]+) of/)?.[1].replace(/,/g, '') ?? -1);
const select = (label: string, value: string | number) =>
  p.eval(`(() => { const s = document.querySelector('select[aria-label=${JSON.stringify(label)}]'); s.value = ${JSON.stringify(String(value))}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const setFiltersOpen = async (want: boolean) => {
  const isOpen = await p.eval<boolean>(`!!document.querySelector('.pg-filters-pop')`);
  if (isOpen !== want) {
    await click('.pg-filters-btn');
    await p.until(want ? `!!document.querySelector('.pg-filters-pop')` : `!document.querySelector('.pg-filters-pop')`, 3000);
  }
};
const chunks = () => p.eval<string[]>(`performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /\\.js$/.test(n))`);
/** A graph the hub did not send: the page asks /api/graph and gets this. */
const fake = (g: unknown) =>
  p.eval(`(() => { const body = ${JSON.stringify(JSON.stringify(g))}; const f = window.__realFetch ??= window.fetch; window.fetch = (u, ...a) => /\\/api\\/graph$/.test(String(u)) ? Promise.resolve(new Response(body, { headers: { 'content-type': 'application/json' } })) : f(u, ...a); })()`);

try {
  await p.size(1360, 900);
  await p.goto(`${hub}/#/people`);
  await p.until(`!!document.querySelector('.side-graph')`, 15000);
  check(!(await chunks()).some((n) => n.startsWith('GraphView')), 'the graph is not loaded with the app');
  await click('.side-graph');
  await p.until(`!!document.querySelector('.pg-canvas canvas') && /Showing/.test(document.querySelector('.pg-showing')?.textContent ?? '')`, 15000);
  check((await p.eval('location.hash')) === '#/people/graph', 'the People header opens it', await p.eval('location.hash'));
  check((await chunks()).some((n) => n.startsWith('GraphView')) && (await chunks()).some((n) => n.startsWith('layout.worker')), 'as a chunk of its own, with its layout worker', (await chunks()).filter((n) => /Graph|layout/.test(n)));
  check(!(await p.eval<boolean>(`document.body.innerText.includes('no WebGL')`)), 'drawn with WebGL');
  const all = await shownPeople();
  check(all > 0 && all === on.people.filter((x: any) => !x.bot).length, 'everyone but bots, at first', await status());
  await Bun.sleep(1500);
  if (shots) await p.shot(`${shots}/graph.png`);
  // Something is drawn: read the canvas back in the frame it is drawn (a nudge of the zoom asks for one).
  const drawn = await p.eval<number>(`new Promise((res) => { const h = document.querySelector('.pg-canvas'); const b = h.getBoundingClientRect(); h.dispatchEvent(new WheelEvent('wheel', { deltaY: 0.01, clientX: b.x + 10, clientY: b.y + 10, bubbles: true, cancelable: true })); requestAnimationFrame(() => { const c = document.querySelector('.pg-gl'); const x = document.createElement('canvas'); x.width = c.width; x.height = c.height; const g = x.getContext('2d'); g.drawImage(c, 0, 0); const d = g.getImageData(0, 0, x.width, x.height).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 0) n++; res(n); }); })`);
  check(drawn > 200, 'nodes and links on the canvas', drawn);
  check(await p.eval<boolean>(`!!document.querySelector('.pg-key-closed')`), 'Key starts collapsed by default');

  // Filters (network chips on toolbar, secondary filters in popover, active badge & Reset filters).
  await click('.pg-controls [aria-label="Network"] .chip-btn');
  const netName = await p.eval<string>(`document.querySelector('.pg-controls [aria-label="Network"] .chip-btn.on')?.textContent.trim()`);
  const byNet = await shownPeople();
  check(byNet > 0 && byNet <= all, `by network (${netName})`, await status());
  check(await p.eval<boolean>(`!!document.querySelector('.pg-reset-btn')`), 'Reset filters appears when a filter is active');
  await click('.pg-reset-btn');
  await p.until(`!document.querySelector('.pg-reset-btn')`, 3000);
  check((await shownPeople()) === all, 'Reset filters restores everyone');

  await setFiltersOpen(true);
  const signal = on.accounts.findIndex((id: string) => boot.accounts.find((a: any) => a.id === id)?.network === 'signal');
  await select('Account', signal);
  await Bun.sleep(100);
  const bySignal = await shownPeople();
  check(bySignal > 0 && bySignal < all, 'by account', await status());
  check((await p.eval<string>(`document.querySelector('.pg-filter-badge')?.textContent ?? ''`)) === '1', 'Filters badge shows active secondary count');
  await select('Account', '');
  await select('Server or group', dither);
  await Bun.sleep(100);
  const byServer = await shownPeople();
  const inDither = new Set<number>();
  for (let k = 0; k < on.links.length; k += 3) if (on.links[k + 1] === dither && !on.people[on.links[k]].bot) inDither.add(on.links[k]);
  check(byServer === inDither.size, 'by server: its people', { shown: byServer, members: inDither.size });
  await select('Server or group', '');
  // Group chats go; the people in them stay when you talk with them (linked to you).
  const places = (t: string) => Number(/([\d,]+) of [\d,]+ places/.exec(t)?.[1].replace(/,/g, '') ?? NaN);
  const before = places(await status());
  await click('.pg-filters-pop [aria-label="Show"] .chip-btn');
  check(places(await status()) < before, 'groups off', await status());
  await click('.pg-filters-pop [aria-label="Show"] .chip-btn');
  // Rings on at first inside Display group.
  check((await p.eval<string>(`[...document.querySelectorAll('.pg-filters-pop .chip-btn')].find((b) => b.textContent.trim() === 'Rings')?.getAttribute('aria-pressed')`)) === 'true', 'rings on at first');
  await setFiltersOpen(false);

  // Finder: "No matches" empty row, Escape dismissal, and keyboard navigation (ArrowDown + Enter).
  await p.eval(`(() => { const i = document.querySelector('.pg-find input'); i.focus(); i.value = 'zzznomatchzzz'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.until(`!!document.querySelector('.pg-hits-empty')`, 3000);
  check((await p.eval<string>(`document.querySelector('.pg-hits-empty')?.textContent?.trim() ?? ''`)) === 'No matches', 'Finder shows No matches when nothing matches');
  await p.eval(`document.querySelector('.pg-find input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await p.until(`!document.querySelector('.pg-hits')`, 3000);
  check(await p.eval<boolean>(`!document.querySelector('.pg-hits')`), 'Escape dismisses Finder results');

  // Find someone; they are picked and brought to the middle; a click there picks them on the canvas; a double-click opens.
  const alice = on.people.find((x: any) => x.name === 'Alice Chen');
  await p.eval(`(() => { const i = document.querySelector('.pg-find input'); i.focus(); i.value = 'Alice'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.until(`!!document.querySelector('.pg-hits .pg-row')`, 3000);
  await p.eval(`document.querySelector('.pg-find input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  await p.until(`!!document.querySelector('.pg-card')`, 3000);
  check((await p.eval<string>(`document.querySelector('.pg-card-name').textContent`)) === 'Alice Chen', 'find picks them');
  const card = await p.eval<string>(`document.querySelector('.pg-card').innerText`);
  check(/shares places with/i.test(card) && /in (\d+ places|one place)/i.test(card), 'the card: where they are and who they share it with', card.split('\n').slice(0, 8));
  const circlesShown = Number(await p.eval<string>(`document.querySelector('.pg-canvas').dataset.circles`));
  check(circlesShown > 0, 'circles of people tied to each other, each in a slice', circlesShown);
  const why = await p.eval<string[]>(`[...document.querySelectorAll('.pg-why-row .pg-why-label')].map((e) => e.textContent)`);
  check(/why this size/i.test(card) && why.includes('Talk with you'), 'the card says why they are this size, signal by signal', why);
  await p.until(`document.querySelector('.pg-canvas').dataset.settled === '1'`, 15000);
  if (shots) await p.shot(`${shots}/graph-picked.png`);
  const mid = await p.eval<{ x: number; y: number }>(`(() => { const b = document.querySelector('.pg-canvas').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  await click('.pg-card-head .icon-btn');
  await p.until(`!document.querySelector('.pg-card')`, 3000);
  await clickAt(mid.x, mid.y);
  await p.until(`!!document.querySelector('.pg-card')`, 3000);
  check((await p.eval<string>(`document.querySelector('.pg-card-name')?.textContent`)) === 'Alice Chen', 'a click on a node picks it');
  await clickAt(mid.x, mid.y, 2);
  await p.until(`location.hash.startsWith('#/p/')`, 3000).catch(() => {});
  check((await p.eval('location.hash')) === `#/p/${alice.id}`, 'a double-click opens their page', await p.eval('location.hash'));
  check((await p.eval<number>(`getSelection()?.toString().length ?? 0`)) === 0, 'a double-click selects no text');
  await p.eval('history.back()');
  await p.until(`!!document.querySelector('.pg-card') || !!document.querySelector('.pg-canvas')`, 5000);
  // A place's card opens its About.
  await setFiltersOpen(true);
  await select('Server or group', dither);
  await setFiltersOpen(false);
  await p.eval(`(() => { const i = document.querySelector('.pg-find input'); i.value = ${JSON.stringify(on.places[dither].name)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.until(`!!document.querySelector('.pg-hits .pg-row')`, 3000);
  await click('.pg-hits .pg-row');
  await p.until(`!!document.querySelector('.pg-card')`, 3000);
  await click('.pg-card-name');
  await p.until(`location.hash.startsWith('#/about/s/')`, 3000).catch(() => {});
  check((await p.eval('location.hash')) === `#/about/s/${on.places[dither].id}`, 'a server’s name opens its About', await p.eval('location.hash'));

  // How importance works: open the Key, tune a weight, save it on the hub, back to the defaults; fit to what came next.
  await p.goto(`${hub}/#/people/graph`);
  await p.until(`!!document.querySelector('.pg-key-closed') || !!document.querySelector('.pg-key .link-btn')`, 15000);
  if (await p.eval<boolean>(`!!document.querySelector('.pg-key-closed')`)) {
    await click('.pg-key-closed');
    await p.until(`!!document.querySelector('.pg-key .link-btn')`, 3000);
  }
  await click('.pg-key .link-btn');
  await p.until(`!!document.querySelector('.pg-tune')`, 3000);
  const sliders = await p.eval<number>(`document.querySelectorAll('.pg-tune input[type=range]').length`);
  check(sliders === 7, 'how importance works: a weight for each signal, and the fade', sliders);
  await p.eval(`(() => { const i = document.querySelector('.pg-tune input[aria-label="Places you share weight"]'); i.value = '2'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await clickText('.pg-tune .btn', 'Save');
  await p.until(`fetch('/api/graph/tuning').then((r) => r.json()).then((t) => t?.weights?.places === 2)`, 5000).catch(() => {});
  const kept = await p.eval<any>(`fetch('/api/graph/tuning').then((r) => r.json())`);
  check(kept?.weights?.places === 2 && kept?.weights?.talk === 1, 'a weight tried and saved is kept on the hub', kept?.weights);
  await clickText('.pg-tune .btn', 'Defaults');
  await p.until(`fetch('/api/graph/tuning').then((r) => r.json()).then((t) => t === null)`, 5000).catch(() => {});
  check((await p.eval<any>(`fetch('/api/graph/tuning').then((r) => r.json())`)) === null, 'Defaults forgets it');
  await clickText('.pg-tune .btn', 'Fit to me');
  await p.until(`/Too little talk|Of the \\d+ people/.test(document.querySelector('.pg-tune').innerText)`, 15000).catch(() => {});
  const fitted = await p.eval<string>(`document.querySelector('.pg-tune').innerText`);
  check(/Too little talk|Of the \d+ people/.test(fitted), 'Fit to me says how it did, or that there is too little to go by', fitted.split('\n').slice(-6));
  if (shots) await p.shot(`${shots}/graph-tune.png`);
  await click('.pg-tune .pg-card-head .icon-btn');

  // Light theme too.
  await p.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: 'light' }))`);
  await p.goto(`${hub}/#/people/graph`);
  await p.eval('location.reload()');
  await Bun.sleep(500);
  await p.until(`/Showing/.test(document.querySelector('.pg-showing')?.textContent ?? '')`, 15000);
  await Bun.sleep(1500);
  if (shots) await p.shot(`${shots}/graph-light.png`);
  check((await p.eval('document.documentElement.dataset.theme')) === 'light', 'in the light theme', await p.eval('document.documentElement.dataset.theme'));

  // Same person? groups: shaded on the graph with a badge; a click on the badge opens their merge card, and Merge
  // makes them one person.
  for (let i = 0; i < 80; i++) {
    const m = (await fetch(`${hub}/api/matches`).then((r) => r.json())) as any;
    if (!m.running && m.at) break;
    await Bun.sleep(250);
  }
  await setFiltersOpen(true);
  await p.eval(`[...document.querySelectorAll('.pg-filters-pop .chip-btn')].find((b) => b.textContent.includes('Same person?')).click()`);
  await setFiltersOpen(false);
  await p.until(`!!document.querySelector('.pg-canvas').dataset.badge`, 15000).catch(() => {});
  const badge = await p.eval<string>(`document.querySelector('.pg-canvas').dataset.badge || ''`);
  check(!!badge, 'Same person? groups drawn, with a badge', badge);
  if (badge) {
    const b = await p.eval<{ x: number; y: number }>(`(() => { const b = document.querySelector('.pg-canvas').getBoundingClientRect(); return { x: b.x, y: b.y }; })()`);
    const [bx, by] = badge.split(',').map(Number);
    await clickAt(b.x + bx, b.y + by);
    await p.until(`!!document.querySelector('.pg-same-card')`, 3000).catch(() => {});
    const sameCard = await p.eval<string>(`document.querySelector('.pg-same-card')?.innerText ?? ''`);
    check(/May be one person/.test(sameCard) && /Why/i.test(sameCard), 'a click on its badge opens the merge card', sameCard.split('\n').slice(0, 6));
    const ticked = await p.eval<number>(`document.querySelectorAll('.pg-same-card input[type=checkbox]:checked').length`);
    check(ticked >= 2, 'everyone in it ticked', ticked);
    if (shots) await p.shot(`${shots}/graph-same.png`);
    await p.eval(`document.querySelector('.pg-same-card .pg-card-actions .btn').click()`);
    await p.until(`document.body.innerText.includes('are one person now')`, 5000).catch(() => {});
    check(await p.eval<boolean>(`document.body.innerText.includes('are one person now') && !document.querySelector('.pg-same-card')`), 'Merge makes them one person, and the card closes');
  }

  // Nothing to draw yet: it says how it fills in.
  await fake({ members: false, accounts: [], people: [], places: [], links: [] });
  await click('.pg-head-tools .icon-btn');
  await p.until(`!!document.querySelector('.pg-empty')`, 3000);
  const empty = await p.eval<string>(`document.querySelector('.pg-empty').innerText`);
  check(empty.includes('Record server members') && empty.includes('Adversarial features'), 'an empty graph says how it fills in', empty.split('\n'));

  // ~11k nodes: capped, saying so, and the page keeps up while it lays out.
  const P = 10_500;
  const Q = 1_200;
  const links: number[] = [];
  for (let i = 0; i < P; i++) {
    const k = 1 + Math.floor(Math.random() ** 3 * 4);
    const seen = new Set<number>();
    for (let j = 0; j < k; j++) {
      const q = Math.floor(Math.random() ** 2 * Q);
      if (!seen.has(q)) links.push(i, q, 1), seen.add(q);
    }
  }
  const big = {
    members: true,
    accounts: on.accounts,
    people: Array.from({ length: P }, (_, i) => ({ id: `idn_x${i}`, identity: true, name: `Person ${i}`, networks: [i % 3 ? 'discord' : 'signal'], dm: [] })),
    places: Array.from({ length: Q }, (_, q) => ({ id: `spc_x${q}`, kind: 'space', name: `Server ${q}`, network: q % 3 ? 'discord' : 'signal', accounts: [0] })),
    links,
  };
  await fake(big);
  await click('.pg-head-tools .icon-btn');
  const t0 = Date.now();
  await p.until(`/of 10,500 people/.test(document.querySelector('.pg-showing')?.textContent ?? '')`, 15000);
  const firstPaint = Date.now() - t0;
  const capped = await status();
  check(/^Showing [\d,]+ of 10,500 people/.test(capped) && /busiest/.test(capped), 'a big graph is capped, and says so', capped);
  // Frames while it lays out: the worker keeps the page's thread free.
  const frames = await p.eval<number[]>(`new Promise((res) => { const t = []; let last = performance.now(); const f = (now) => { t.push(now - last); last = now; if (t.length < 90) requestAnimationFrame(f); else res(t); }; requestAnimationFrame(f); })`);
  const sorted = [...frames].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  check(median < 50, 'frames during layout (median ms)', { median: Math.round(median), p90: Math.round(sorted[Math.floor(sorted.length * 0.9)]), firstPaintMs: firstPaint });
  await setFiltersOpen(true);
  await select('At most', 20000);
  await setFiltersOpen(false);
  await p.until(`/Showing 10,500 of 10,500/.test(document.querySelector('.pg-showing')?.textContent ?? '')`, 15000).catch(() => {});
  check(/Showing 10,500 of 10,500 people/.test(await status()), 'all of it, when asked', await status());
  const t1 = performance.now();
  for (let i = 0; i < 20; i++) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mid.x + i * 7, y: mid.y + i * 3 });
  const hoverMs = (performance.now() - t1) / 20;
  check(hoverMs < 50, 'hovering 11k nodes (ms per move, round trip)', Math.round(hoverMs));
  await Bun.sleep(4000);
  if (shots) await p.shot(`${shots}/graph-11k.png`);
  await setFiltersOpen(true);
  await select('At most', 6000);
  await setFiltersOpen(false);

  // On a phone: a page of its own over the People list, nothing wider than the screen.
  await p.size(390, 844, true);
  await p.goto(`${hub}/#/people`);
  await p.eval('location.reload()');
  await Bun.sleep(500);
  await p.until(`[...document.querySelectorAll('.side-graph')].some((e) => e.getBoundingClientRect().width > 0)`, 15000);
  await click('.side-graph');
  await p.until(`/Showing/.test(document.querySelector('.pg-showing')?.textContent ?? '')`, 15000);
  await Bun.sleep(1500);
  const wide = await p.eval<{ page: number; pane: number; w: number }>(`({ page: document.scrollingElement.scrollWidth, pane: document.querySelector('.pg-pane').scrollWidth, w: innerWidth })`);
  check(wide.page <= wide.w && wide.pane <= wide.w, 'on a phone, nothing wider than the screen', wide);
  const stage = await p.eval<number>(`document.querySelector('.pg-canvas').getBoundingClientRect().height`);
  check(stage > 250, 'and the graph has room', Math.round(stage));
  if (shots) await p.shot(`${shots}/graph-phone.png`);

  // A swipe right moves the graph and stays on it (the pager would go back to People); the back button leaves.
  const touch = (type: string, pts: [number, number][]) => p.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y]) => ({ x, y })) });
  for (const y of [420, 30]) {
    await touch('touchStart', [[30, y]]);
    for (let i = 1; i <= 14; i++) await touch('touchMove', [[30 + i * 20, y + i]]);
    await touch('touchEnd', []);
    // Had the pager taken it, the route would change a frame after the finger lifts: wait two.
    await p.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
    const at = await p.eval<{ hash: string; left: number }>(`({ hash: location.hash, left: Math.round(document.querySelector('.pg-pane')?.getBoundingClientRect().left ?? -1) })`);
    check(at.hash === '#/people/graph' && at.left === 0, `on a phone, a swipe right ${y > 100 ? 'on the graph' : 'on its header'} does not go back`, at);
  }
  await click('.pg-pane .dir-back');
  await p.until(`location.hash === '#/people'`, 5000).catch(() => {});
  check((await p.eval<string>('location.hash')) === '#/people', 'and its back button does');

  check(!p.errors.length, 'no page errors', p.errors.slice(0, 5));
} finally {
  await close();
  await retention({ adversarial: false, members: false, confirm: true });
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
