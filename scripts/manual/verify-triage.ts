/**
 * How it sorts (packages/web/src/ui/HowItSorts.tsx, packages/web/src/board.ts, docs/notifications.md), its counts and
 * words, in a real browser against a demo hub:
 *
 *   - four sections in this order: Alerts, Conversations, List, Below the list; one line per conversation in each,
 *     with its importance and Louder and Quieter, its messages under Why; the counts at the top are the sections'
 *     lengths, said plainly, and no "need you" among them;
 *   - the badge on the inbox button is the unread alerts and the unread Conversation messages plus accounts that need
 *     you; the list does not count;
 *   - Louder or Quieter on a line ticks at once on its newest message, the hub has it as the mark it stands for
 *     (Louder "Should have alerted", Quieter "Alert was wrong" on an alert and "Less like this" elsewhere), and
 *     nothing moves: every count and the badge stay;
 *   - the same on a phone, reached from For you's header;
 *   - the four tiers precede the explanation of what Louder and Quieter teach across chat, mail and notices;
 *   - More → Notification shows the tier, its importance and the local model's answer against the hub's bar;
 *   - Settings explains the loudness scale.
 *
 *   DITHER_DEMO_CHATTER=0 bun packages/hub/src/main.ts --demo --data <fresh dir> --port <port> --web <built web>
 *   bun scripts/manual/verify-triage.ts http://127.0.0.1:<port> [screenshot dir]
 *
 * Run it against a demo hub, never a real one: it marks, and sets the list's level (and sets it back).
 * DITHER_DEMO_CHATTER=0 keeps the demo's background chatter from adding messages while this checks that a mark
 * moves none.
 */
import { mkdirSync } from 'node:fs';
import { launch } from '../browser.ts';
import { until as waitForHub } from '../demo-harness.ts';

const base = process.argv[2];
const shots = process.argv[3];
if (!base) throw new Error('usage: bun scripts/manual/verify-triage.ts <hub url> [screenshot dir]');
if (shots) mkdirSync(shots, { recursive: true });

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const hub = async <T = any>(path: string, body?: unknown): Promise<T> => {
  const r = await fetch(base + path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json() as Promise<T>;
};
/** The page updates optimistically. Check the specific mark persisted on this message before reading the counts. */
const savedMark = (id: string, key: 'less' | 'alert', value: boolean) =>
  waitForHub(async () => {
    const marks = (await hub('/api/inbox')).items.find((i: any) => i.message.id === id)?.message.triage.marks;
    return marks?.[key] === value && marks;
  }, `${key}=${value} on ${id}`);

const boot = await hub('/api/bootstrap');
if (!boot.accounts.every((a: any) => a.demo)) throw new Error('not a demo hub');
// A message arriving from the demo's initial mail sync would change the counts independently of a correction.
await waitForHub(async () => {
  const mail = await hub('/api/mail');
  return mail.accounts.length > 0 && mail.accounts.every((a: { sync: { phase: string } }) => a.sync.phase === 'idle');
}, 'demo mail sync before measuring notification counts');
const attention = boot.accounts.filter((a: any) => a.attention).length;
const TIERS = ['push', 'quiet', 'digest', 'drop'] as const;
type Tier = (typeof TIERS)[number];

const { page, close } = await launch();
await page.size(1200, 800);
// Enable numeric unread badges so the rail/tab count equality checks read exact numbers.
await page.goto(`${base}/api/health`);
await page.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ unreadBadges: 'counts' }))`);

/** Open every line's Why, so each message is on the page. */
const openAll = async () => {
  for (let i = 0; i < 5; i++) {
    const n = await page.eval<number>(`(() => { const bs = [...document.querySelectorAll('.model-line .model-why-btn:not(.on)')]; bs.forEach((b) => b.click()); return bs.length; })()`);
    if (!n) return;
    await Bun.sleep(150);
  }
};

/** Everything the page and the badges say, and what the sections hold. */
const state = async () => {
  await page.eval(`document.querySelector('details.below') && (document.querySelector('details.below').open = true)`);
  await Bun.sleep(100);
  await openAll();
  return page.eval<any>(`(() => {
    const n = (k) => Number(document.querySelector('[data-count=' + k + '] b')?.textContent ?? NaN);
    const unread = (k) => Number((document.querySelector('[data-count=' + k + ']')?.textContent.match(/(\\d+) unread/) ?? [0, 0])[1]);
    const block = (tier) => document.querySelector('.board-block[data-tier=' + tier + ']');
    const ids = (b) => (b ? [...b.querySelectorAll('.model-msg[data-mid]')].map((p) => p.dataset.mid) : []);
    const lines = (b) => (b ? [...b.querySelectorAll('.model-line')].map((l) => l.dataset.line) : []);
    const unreadCards = (b) => (b ? [...b.querySelectorAll('.model-msg.unread')].map((p) => p.dataset.mid) : []);
    const shownAll = (b) => !b?.querySelector(':scope > button.btn') && !b?.querySelector('.model-why > .model-msgs > .link-btn');
    const badge = (sel) => Number(document.querySelector(sel)?.textContent ?? 0);
    const tiers = ['push', 'quiet', 'digest', 'drop'];
    const by = (f) => Object.fromEntries(tiers.map((t) => [t, f(block(t))]));
    return {
      alerts: n('alerts'), alertsUnread: unread('alerts'), conversations: n('conversations'), conversationsUnread: unread('conversations'), list: n('list'),
      rail: badge('.rail-item:has(.rail-logo) .rail-count .count'),
      forYou: badge('.tabbar [data-track="tabs: For you"] .tab-badge'),
      heads: [...document.querySelectorAll('.board-block[data-tier]')].map((b) => (b.querySelector(':scope > h3') ?? b.querySelector(':scope > summary')).childNodes[1].textContent.trim()),
      lists: by(ids), lines: by(lines), unreadCards: by(unreadCards), allShown: by(shownAll),
      // Chat and mail both show importance, Louder and Quieter.
      bare: [...document.querySelectorAll('.board-block[data-tier] .model-line')].filter((l) => !l.querySelector('.model-line-row [data-importance]') || !l.querySelector('.model-line-row [data-mark=louder]') || !l.querySelector('.model-line-row [data-mark=quieter]')).map((l) => l.dataset.line),
      words: [...document.querySelectorAll('.model-intro, .model-stats, .board-block > h3, .board-block > summary, .board-block > p.muted, .learned > p')].map((e) => e.innerText).join('\\n'),
    };
  })()`);
};

const agree = (s: any, where: string, badge: number) => {
  check(`${where}: the badge is the unread alerts and Conversation messages plus accounts that need you`, badge === s.alertsUnread + s.conversationsUnread + attention, { badge, alerts: s.alertsUnread, conversations: s.conversationsUnread, attention });
  if (s.allShown.push) {
    check(`${where}: the alerts count is the section's length`, s.alerts === s.lists.push.length, [s.alerts, s.lists.push.length]);
    check(`${where}: …and its unread are the unread messages`, s.alertsUnread === s.unreadCards.push.length, [s.alertsUnread, s.unreadCards.push.length]);
  }
  if (s.allShown.quiet) {
    check(`${where}: the Conversations count is the section's length`, s.conversations === s.lists.quiet.length, [s.conversations, s.lists.quiet.length]);
    check(`${where}: …and its unread are the unread messages`, s.conversationsUnread === s.unreadCards.quiet.length, [s.conversationsUnread, s.unreadCards.quiet.length]);
  }
  if (s.allShown.digest) check(`${where}: the list's count is the section's length`, s.list === s.lists.digest.length, [s.list, s.lists.digest.length]);
  for (const t of TIERS) check(`${where}: ${t}, one line per conversation`, new Set(s.lines[t]).size === s.lines[t].length, s.lines[t].length);
};

/** A mark's button: on a line (its row) or on one message under Why. */
type Mark = 'louder' | 'quieter';
const lineMark = (tier: Tier, key: string, mark: Mark) => `.board-block[data-tier=${tier}] .model-line[data-line="${key}"] .model-line-row [data-mark=${mark}]`;
const msgMark = (id: string, mark: Mark) => `.model-msg[data-mid="${id}"] [data-mark=${mark}]`;
const pressed = (sel: string) => page.eval<boolean>(`document.querySelector(${JSON.stringify(sel)})?.getAttribute('aria-pressed') === 'true'`);
const click = (sel: string) => page.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
const until = (expr: string) => page.until(expr, 5000).catch(() => {});
/** The first line in a tier (one with an unread message, if asked) and its newest message. */
const lineIn = (tier: Tier, unread = false) =>
  page.eval<{ key: string; newest: string } | null>(`(() => {
    const ls = [...document.querySelectorAll('.board-block[data-tier=${tier}] .model-line:not([data-mail])')];
    const l = ${unread} ? ls.find((x) => x.querySelector('.model-msg.unread')) : ls[0];
    return l ? { key: l.dataset.line, newest: [...l.querySelectorAll('.model-msg')].map((m) => m.dataset.mid)[0] } : null;
  })()`);
const counts = (s: any) => [s.alerts, s.alertsUnread, s.conversations, s.conversationsUnread, s.list, s.rail];
/**
 * The tiers where a message that was on the page left or changed place. One that came since is not a move: the
 * demo's mail is still being read when the page opens, and a newsletter lands below the list a little later.
 */
const moved = (a: any, b: any) => {
  const was = new Set(TIERS.flatMap((t) => a.lists[t]));
  return TIERS.filter((t) => JSON.stringify(a.lists[t]) !== JSON.stringify(b.lists[t].filter((id: string) => was.has(id))));
};
const same = (a: any, b: any) => JSON.stringify(counts(a)) === JSON.stringify(counts(b)) && !moved(a, b).length;

try {
  await page.goto(`${base}/#/model`);
  await page.until(`!!document.querySelector('.model-page .model-stats') && !!document.querySelector('.model-line') && performance.getEntriesByName('dither:fresh').length > 0`, 20000);
  await page.until(`!!document.querySelector('.model-line[data-mail] [data-mark=quieter]')`);
  const before = await state();
  console.log(`      the page: ${before.alerts} alerts (${before.alertsUnread} unread) in ${before.lines.push.length} lines, ${before.conversations} in conversations (${before.conversationsUnread} unread), ${before.list} on the list, ${before.lists.drop.length} below it`);
  check('four sections in order: Alerts, Conversations, List, Below the list', before.heads.join() === 'Alerts,Conversations,List,Below the list', before.heads);
  agree(before, 'at first', before.rail);
  check('the counts say what they count, and none is "need you"', /\d+ alerts?\b/.test(before.words) && /messages? in conversations/.test(before.words) && /on the list/.test(before.words) && !/need you/i.test(before.words));
  check('every line has its importance and its marks', before.bare.length === 0, before.bare);
  check('a conversation with several messages in one tier is one line', before.lines.quiet.length < before.lists.quiet.length, [before.lines.quiet.length, before.lists.quiet.length]);
  check('the list counts for nothing in the badge', before.list > 0 && before.rail === before.alertsUnread + before.conversationsUnread + attention, { list: before.list, badge: before.rail });
  const policy0 = await hub('/api/triage/policy');

  // ------------------------------------------------------------------ a line's mark is on its newest message, and moves nothing

  const line = await lineIn('quiet', true);
  if (!line) throw new Error('no unread Conversation message on this demo hub to mark');
  const why = await page.eval<{ reasons: string[]; dupes: boolean }>(`(() => {
    const l = document.querySelector('.board-block[data-tier=quiet] .model-line[data-line="${line.key}"]');
    const rs = [...l.querySelectorAll('.model-reasons .reason')].map((r) => r.firstChild.textContent);
    return { reasons: rs, dupes: new Set(rs).size !== rs.length };
  })()`);
  check("Why lists the line's reasons once each", why.reasons.length > 0 && !why.dupes, why.reasons);
  check('on a Conversation, Louder is not ticked', !(await pressed(lineMark('quiet', line.key, 'louder'))));
  await click(lineMark('quiet', line.key, 'louder'));
  await until(`document.querySelector(${JSON.stringify(lineMark('quiet', line.key, 'louder'))})?.getAttribute('aria-pressed') === 'true'`);
  check('Louder on a line: ticked at once, on the line and on its newest message', (await pressed(lineMark('quiet', line.key, 'louder'))) && (await pressed(msgMark(line.newest, 'louder'))), line);
  const louder = await savedMark(line.newest, 'alert', true);
  const marked = await state();
  check('…and nothing moved: every count, every section and the badge as they were', same(before, marked), { before: counts(before), now: counts(marked) });
  agree(marked, 'after the answer', marked.rail);
  check('…the hub has it as "Should have alerted", on that message', louder.alert === true, louder);
  // Saving the mark updates the count before the background fit updates its error totals.
  const policy1 = await waitForHub(async () => {
    const policy = await hub('/api/triage/policy');
    return policy.votes === policy0.votes + 1 && policy.lastReason === 'a mark' && policy.learnedAt > (policy0.learnedAt ?? 0) && policy;
  }, 'the policy fitted after the Louder correction');
  check('…and counts it', policy1.votes === policy0.votes + 1, { before: policy0.votes, after: policy1.votes });
  const summary = `${policy1.votes} mark${policy1.votes === 1 ? '' : 's'}; the model gets ${policy1.errors} of them wrong, ${policy1.baseline} without what it learned.`;
  await page.until(`document.querySelector('.learned [data-learned=marks]')?.innerText.includes(${JSON.stringify(summary)})`);
  const learnedNow = await page.eval<string>(`document.querySelector('.learned [data-learned=marks]')?.innerText ?? ''`);
  check('…the mark count and both error totals match the fitted model', learnedNow.includes(summary), learnedNow);
  check('…and Quieter on it is not ticked', !(await pressed(msgMark(line.newest, 'quieter'))));

  // Quieter, on the list: "Less like this".
  const listed = await lineIn('digest');
  if (listed) {
    await click(lineMark('digest', listed.key, 'quieter'));
    await until(`document.querySelector(${JSON.stringify(lineMark('digest', listed.key, 'quieter'))})?.getAttribute('aria-pressed') === 'true'`);
    const quieter = await savedMark(listed.newest, 'less', true);
    check('Quieter on a list line: ticked, and the hub has it as "Less like this"', (await pressed(msgMark(listed.newest, 'quieter'))) && quieter.less === true, quieter);
    check('…beside it Louder stays as it was', !(await pressed(msgMark(listed.newest, 'louder'))));
    const less = await state();
    check('…and it stays on the list', less.lists.digest.includes(listed.newest) && same(before, less), counts(less));
  } else console.log('      nothing on the list on this hub: Quieter on the list is not checked');

  // Quieter on an alert: "the alert was wrong".
  const alerted = await lineIn('push');
  if (alerted) {
    await click(lineMark('push', alerted.key, 'quieter'));
    await until(`document.querySelector(${JSON.stringify(lineMark('push', alerted.key, 'quieter'))})?.getAttribute('aria-pressed') === 'true'`);
    const quieter = await savedMark(alerted.newest, 'alert', false);
    check('Quieter on an alert: ticked, the hub has "the alert was wrong", and it stays under Alerts', (await pressed(msgMark(alerted.newest, 'quieter'))) && quieter.alert === false && (await state()).lists.push.includes(alerted.newest), quieter);
  } else console.log('      no alert on this hub: Quieter on an alert is not checked');
  check('no answer asks for an explanation', await page.eval<boolean>(`!document.querySelector('.loud-follow-body')`));
  const back = await state();
  check('after the answers, every count and every section is as it was', same(before, back), { before: counts(before), now: counts(back), moved: moved(before, back).map((t) => [t, before.lists[t], back.lists[t]]) });

  // ------------------------------------------------------------------ what it learned follows the tiers

  check('what it learned follows all four tiers', await page.eval<boolean>(`(() => {
    const learned = document.querySelector('.model-page .learned');
    const tiers = [...document.querySelectorAll('.model-page [data-tier]')];
    return !!learned && tiers.length === 4 && tiers.every(t => t.compareDocumentPosition(learned) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`));
  if (shots) {
    await page.size(1400, 900);
    await page.goto(`${base}/#/model`);
    await page.eval('location.reload()');
    await Bun.sleep(500);
    await page.until(`!!document.querySelector('.model-line')`, 10000);
    await Bun.sleep(600);
    const k = await page.eval<string>(`(() => { const ls = [...document.querySelectorAll('.board-block .model-line')]; const l = ls.find((x) => /^[2-9]|^\\d\\d/.test(x.querySelector('.model-line-sub').textContent)) ?? ls[0]; l.querySelector('.model-why-btn').click(); return l.dataset.line; })()`);
    await Bun.sleep(300);
    await page.eval(`document.querySelector('.model-line[data-line="${k}"]').scrollIntoView({ block: 'center' })`);
    await page.shot(`${shots}/desk-model-why.png`);
    await page.eval(`document.querySelector('.model-page .learned').scrollIntoView({ block: 'start' })`);
    await Bun.sleep(200);
    await page.shot(`${shots}/desk-model-learned.png`);
  }

  // ------------------------------------------------------------------ on a phone, from For you

  await page.size(400, 820, true);
  await page.goto(`${base}/#/foryou`);
  await page.until(`!!document.querySelector('.foryou-head')`, 10000);
  await Bun.sleep(800);
  await page.eval(`[...document.querySelectorAll('.foryou-head .btn')].find((b) => b.textContent.includes('How it sorts')).click()`);
  await page.until(`location.hash === '#/model' && !!document.querySelector('.model-line')`, 8000).catch(() => {});
  await Bun.sleep(800);
  const phone = await state();
  check('on a phone, How it sorts opens from For you', (await page.eval<string>('location.hash')) === '#/model');
  // The rail counts notification tiers on both layouts. Home counts all unread, and For you has no badge.
  agree(phone, 'on a phone', phone.rail);
  check('For you has no notification badge', phone.forYou === 0);
  check('…with every line its importance and its marks', phone.bare.length === 0, phone.bare);
  check('…and nothing runs off the side', await page.eval<boolean>(`document.querySelector('.model-page .board-scroll').scrollWidth <= document.querySelector('.model-page .board-scroll').clientWidth + 1`));
  if (shots) {
    await page.size(390, 844, true);
    await page.goto(`${base}/#/model`);
    await page.eval('location.reload()');
    await Bun.sleep(500);
    await page.until(`!!document.querySelector('.model-line')`, 10000);
    await Bun.sleep(600);
    await page.eval(`(() => { const l = [...document.querySelectorAll('.board-block .model-line')].find((x) => /^[2-9]/.test(x.querySelector('.model-line-sub').textContent)) ?? document.querySelector('.model-line'); l.querySelector('.model-why-btn').click(); l.scrollIntoView({ block: 'start' }); })()`);
    await Bun.sleep(300);
    await page.shot(`${shots}/phone-model-why.png`);
  }
  await page.eval(`document.querySelector('.model-page .icon-btn.back').click()`);
  await Bun.sleep(600);
  check('…and its back button goes back to For you', (await page.eval<string>('location.hash')) === '#/foryou', await page.eval<string>('location.hash'));

  // ------------------------------------------------------------------ the words, and what it learned

  await page.size(1200, 800);
  await page.goto(`${base}/#/model`);
  await page.until(`!!document.querySelector('.model-line') && !!document.querySelector('.learned')`, 10000);
  await Bun.sleep(400);
  const said = await state();
  check('the page names no level from before the tiers', !/\b(Important|Active|Digest|Not interesting|Ping|Notify|votes?|voted?)\b/.test(said.words), said.words.match(/\b(Important|Active|Digest|Not interesting|Ping|Notify|votes?|voted?)\b/g) ?? '');
  check('…and says nothing of three chances, thresholds, a prompt or exploring', !/three chances|threshold|prompt|explor/i.test(said.words));
  const policy = await hub('/api/triage/policy');
  const learned = await page.eval<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll('.learned [data-learned]')].map((e) => [e.dataset.learned, e.innerText]))`);
  check('what it learned explains shared feedback for chat, mail and notices', !!learned.bars && learned.bars.includes('Chat, mail, and notices') && learned.bars.includes('Louder and Quieter'), learned.bars);

  // ------------------------------------------------------------------ a message's notification details

  const inbox = (await hub('/api/inbox')).items.map((i: any) => i.message);
  const shape = new Map(boot.conversations.map((c: any) => [c.id, c.shape]));
  const alertedMsg = inbox.find((m: any) => m.triage?.decision === 'push' && typeof m.triage.judge === 'number');
  const groupMsg = inbox.find((m: any) => m.triage?.decision === 'quiet' && typeof m.triage.judge === 'number' && shape.get(m.conversationId) !== 'direct' && !m.triage.reasons.includes('About you'));
  for (const [m, tier, bar] of [
    [alertedMsg, 'Alert', alertedMsg?.triage.bar],
    [groupMsg, 'Conversation', policy.bars.other],
  ] as const) {
    if (!m) {
      console.log(`      no ${tier} message with the local model's answer on this hub: its details are not checked`);
      continue;
    }
    await page.goto(`${base}/#/inbox/c/${m.conversationId}?m=${m.id}`);
    const row = `#m-${m.id}`;
    await page.until(`!!document.querySelector('${row} .msg-body')`, 15000);
    await page.eval(`document.querySelector('${row} .msg-body').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    await page.until(`!!document.querySelector('${row} .msg-actions .msg-bell [role=combobox]') && !!document.querySelector('${row} [data-track="more"]')`);
    check(`a ${tier}'s bell names its tier`, await page.eval<boolean>(`(document.querySelector('${row} .msg-actions .msg-bell [role=combobox]').getAttribute('aria-label') ?? '').includes('${tier === 'Alert' ? 'Sound' : 'Show silently'}')`));
    await page.eval(`document.querySelector('${row} [data-track="more"]').click()`);
    await page.until(`!!document.querySelector('.cm [data-track="triage note"]')`);
    await page.eval(`document.querySelector('.cm [data-track="triage note"]').click()`);
    await page.until(`document.querySelectorAll('.triage-pop [data-vote]').length === 2`);
    await page.until(`!!document.querySelector('.triage-pop [data-judge]')`, 5000).catch(() => {});
    await page.until(`/the bar here/.test(document.querySelector('.triage-pop [data-judge]')?.textContent ?? '')`, 5000).catch(() => {});
    const bell = await page.eval<{ title: string; importance: string; judge: string; marks: string[] }>(`(() => { const p = document.querySelector('.triage-pop'); return { title: p?.querySelector('.menu-title')?.textContent ?? '', importance: p?.querySelector('[data-importance]')?.textContent ?? '', judge: p?.querySelector('[data-judge]')?.textContent ?? '', marks: [...(p?.querySelectorAll('[data-mark]') ?? [])].map((b) => b.textContent.trim()) }; })()`);
    check(`…it opens on the tier's name and why`, bell.title.startsWith(`${tier}:`), bell.title);
    check('…its importance as a percentage', bell.importance.startsWith(`Importance ${Math.round(m.triage.score * 100)}%`), bell.importance);
    check("…the local model's answer, against the hub's bar for it", typeof bar === 'number' && bell.judge === `The local model's answer: ${m.triage.judge} (the bar here is ${bar})`, bell.judge);
    check('…and Louder and Quieter, by name', bell.marks.join() === 'Louder,Quieter', bell.marks);
    if (shots) await page.shot(`${shots}/desk-bell-${tier.toLowerCase()}.png`);
    await page.eval(`document.querySelector('.cm')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await Bun.sleep(200);
  }

  // ------------------------------------------------------------------ Settings: loudness

  await page.goto(`${base}/#/settings`);
  await page.until(`!!document.querySelector('#set-loudness .loud-settings')`, 10000);
  await Bun.sleep(300);
  const settings = await page.eval<string>(`document.querySelector('#set-notifications').innerText`);
  check('Settings explains the loudness scale in a sentence', /Every message gets a loudness from 0 to 100/.test(settings));
  check('…and has no level picker for everything or a network, and no daily digest or list slider', !(await page.eval<boolean>(`!!document.querySelector('#set-defaults, #daily-digest, #set-list')`)) && !/daily digest|Smart triage|Default notifications|All of (Discord|Signal|Matrix)/i.test(await page.eval<string>(`document.querySelector('.settings-scroll').innerText`)));

  const errors = page.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|WebSocket connection/.test(e));
  check('no script errors', !errors.length, errors);
} finally {
  await close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
