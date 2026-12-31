/**
 * A push's copy of its message shows before the hub answers (docs/notifications.md, "A copy in the push"), in headless
 * Chromium at a phone's size against a demo hub of its own:
 *   1. the app opens online, so a snapshot is kept, and is left;
 *   2. the hub stops, and a push about a new message in a group arrives at the worker, with its copy: the worker keeps it;
 *   3. the app opens on that chat with the hub still gone: its row in the list and the chat show the message, with a
 *      divider above the push that also says when the phone is offline;
 *   4. the hub is back: its answer replaces the copy (this hub never had that message, so it goes), the line goes, and
 *      the worker's record is deleted;
 *   5. opening a saved chat normally, only the second message pushed, sync opens space for the first;
 *   6. tapping a notification centers the message with its context, even as a tall later reply arrives during sync.
 * Pushes go to the worker over DevTools (ServiceWorker.deliverPushMessage): headless Chromium cannot reach a relay.
 *
 *   bun run web:build && bun scripts/verify-arrived.ts [--shots <dir>]
 * Starts its own hub on a free port with a throwaway data dir. DITHER_WEB_DIST serves another web build.
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { launch } from './browser.ts';
import { startDemoHub, until as waitUntil } from './demo-harness.ts';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;
if (shots) mkdirSync(shots, { recursive: true });

const t0 = performance.now();
const at = () => `+${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(7);
let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${at()} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
};
const until = <T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 20_000) =>
  waitUntil(f, { what: `${what} (at ${at().trim()})`, timeoutMs: ms });

const hub = await startDemoHub({ prefix: 'dither-arrived-hub-' });
const { url } = hub;
const { page: p, close } = await launch();
const BODY = 'Arrived while you were away';
try {
  await p.size(412, 915, true);
  await p.send('Browser.grantPermissions', { origin: url, permissions: ['notifications'] });
  const regs: { registrationId: string; scopeURL: string }[] = [];
  p.on('ServiceWorker.workerRegistrationUpdated', (e) => regs.push(...e.registrations));
  await p.send('ServiceWorker.enable');

  // 1. Online: the snapshot is kept.
  const boot = (await (await fetch(`${url}/api/bootstrap`)).json()) as P.Bootstrap;
  const conv = boot.conversations.filter((c) => c.shape === 'group' && c.lastMessageAt).sort((a, b) => b.lastMessageAt! - a.lastMessageAt!)[0];
  if (!conv) throw new Error('the demo world has no group with messages');
  await p.goto(`${url}/#/inbox`);
  await p.until(`!!navigator.serviceWorker?.controller && !!document.querySelector('.app')`, 30_000);
  const kept = (store = 'snapshot', key = 'last') =>
    p.eval<boolean>(`new Promise((res) => {
      const q = indexedDB.open('dither-chat');
      q.onerror = () => res(false);
      q.onsuccess = () => {
        const d = q.result;
        try {
          const a = d.transaction('${store}', 'readonly').objectStore('${store}').get(${JSON.stringify(key)});
          a.onsuccess = () => (d.close(), res(!!a.result));
          a.onerror = () => (d.close(), res(false));
        } catch { d.close(); res(false); }
      };
    })`);
  await until('the snapshot to be kept', kept);
  check(true, 'online: the snapshot is kept');
  const reg = regs.find((r) => r.scopeURL.startsWith(url));
  if (!reg) throw new Error('no service worker registration');

  // 2. The hub gone; a push about a new message, with its copy, reaches the worker.
  const page = (await (await fetch(`${url}/api/conversations/${conv.id}/messages?limit=1`)).json()) as { messages: P.MessageView[] };
  const like = page.messages[0];
  const ts = Math.max(Date.now(), (conv.lastMessageAt ?? 0) + 1);
  const message: P.MessageView = { ...like, id: 'msg_verify_arrived', nativeId: 'verify-arrived', ts, editedTs: null, body: BODY, replyToId: null, attachments: [], embeds: [], reactions: [], deleted: false };
  const arrived: P.PushArrived = {
    message,
    lastMessage: { id: message.id, authorId: message.authorId, ts, kind: message.kind, text: BODY },
    lastMessageAt: ts,
    vantages: conv.vantages.map((v) => ({ ...v, unread: v.unread + 1 })),
  };
  await p.goto('about:blank');
  await hub.kill('SIGKILL');
  await p.send('ServiceWorker.startWorker', { scopeURL: reg.scopeURL });
  await p.send('ServiceWorker.deliverPushMessage', { origin: url, registrationId: reg.registrationId, data: JSON.stringify({ title: 'Someone', body: BODY, conversationId: conv.id, arrived }) });
  const records = () =>
    p.evalWorker<number>(
      '/sw.js',
      `new Promise((res) => {
        const q = indexedDB.open('dither-arrived', 1);
        q.onupgradeneeded = () => q.result.createObjectStore('arrived');
        q.onerror = () => res(-1);
        q.onsuccess = () => {
          const d = q.result;
          const a = d.transaction('arrived', 'readonly').objectStore('arrived').count();
          a.onsuccess = () => (d.close(), res(a.result));
        };
      })`,
    );
  await until('the worker to keep the copy', async () => (await records()) === 1);
  check(true, 'the hub gone, a push with its copy: the worker keeps it');

  const centered = (id: string) => `(() => {
    const row = document.getElementById('m-${id}');
    const box = document.querySelector('.timeline-scroll').getBoundingClientRect();
    const r = row?.getBoundingClientRect();
    return !!r && r.height > 0 && Math.abs((r.top + r.bottom - box.top - box.bottom) / 2) < 1;
  })()`;

  // 3. A tap on the latest message stays by the composer as the offline warning appears.
  await p.goto(`${url}/#/inbox/c/${conv.id}?nm=${message.id}`);
  const shown = `document.querySelectorAll('.timeline-scroll .msg').length > 0 && [...document.querySelectorAll('.timeline-scroll .msg')].some((e) => e.textContent.includes(${JSON.stringify(BODY)}))`;
  try {
    await p.until(shown, 20_000);
    check(true, 'offline: the chat shows the message from the push');
  } catch {
    check(false, 'offline: the chat shows the message from the push', await p.eval(`({ app: !!document.querySelector('.app'), msgs: document.querySelectorAll('.timeline-scroll .msg').length })`).catch(() => null));
  }
  await p.until(`document.querySelector('.timeline-scroll .arrived-sep')?.textContent.includes('Offline')`, 20_000);
  check(await p.eval<boolean>(`document.querySelector('.arrived-sep + .msg')?.textContent.includes(${JSON.stringify(BODY)})`), 'the offline warning sits just above the message');
  check(await p.eval<boolean>(`(() => {
    const row = document.getElementById('m-${message.id}').getBoundingClientRect();
    const box = document.querySelector('.timeline-scroll').getBoundingClientRect();
    return !document.querySelector('.tap-below, .tap-check') && Math.abs(box.bottom - row.bottom) < 24;
  })()`), 'the latest push stays by the composer without speculative replies through the offline warning');
  if (shots) await p.shot(join(shots, 'arrived-chat.png'));
  await p.eval(`history.back()`);
  await p.until(`!!document.querySelector('[data-row]')`, 10_000).catch(() => {});
  const row = await p.eval<string | null>(`document.querySelector('[data-row=${JSON.stringify(conv.id)}]')?.textContent ?? null`);
  check(!!row?.includes(BODY), "and the chat's row in the list shows it", row?.slice(0, 120));
  await p.eval(`location.hash = '#/inbox/c/${conv.id}'`);
  await p.until(shown, 10_000).catch(() => {});

  // 4. The hub back: its answer replaces the copy.
  await hub.restart();
  await p.until(`performance.getEntriesByName('dither:fresh').length > 0`, 45_000);
  await p.until(`!document.querySelector('.arrived-sep') && !(${shown})`, 20_000).catch(() => {});
  check(await p.eval<boolean>(`!document.querySelector('.arrived-sep') && !(${shown})`), "the hub back: its answer replaces the copy (it never had this message), and the line goes");
  await until("the worker's record to be deleted", async () => (await records()) === 0).then(
    () => check(true, "the worker's record is deleted"),
    () => check(false, "the worker's record is deleted"),
  );

  // 5. Close with the old page kept, then miss one message before the push. A clean hub stop
  // preserves the journal so the phone resumes its saved page instead of discarding it.
  await until('the chat to be saved', () => kept('pages', 'c:' + conv.id));
  await p.goto('about:blank');
  const author = boot.identities.find(i => i.network === conv.network && !boot.accounts.some(a => a.selfIdentityId === i.id))!;
  const say = async (body: string) => {
    await hub.json(`/api/accounts/${conv.vantages[0].accountId}/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'say', args: { conversation: conv.nativeId, author: author.nativeId, body } }),
    });
    return until(body, async () => {
      const { messages } = await hub.json<{ messages: P.MessageView[] }>(`/api/conversations/${conv.id}/messages`);
      return messages.find(m => m.body === body);
    });
  };
  const gap = await say('Missed before the notification');
  const pushed = await say('Only this message was pushed');
  const openPush = async (pushed: P.MessageView, tap?: { before: P.MessageView[]; latest: P.MessageView }) => {
    await hub.kill('SIGTERM');
    const copy: P.PushArrived = {
      message: pushed, before: tap?.before, lastMessageAt: tap?.latest.ts ?? pushed.ts, vantages: arrived.vantages,
      lastMessage: { id: tap?.latest.id ?? pushed.id, authorId: pushed.authorId, ts: tap?.latest.ts ?? pushed.ts, kind: pushed.kind, text: tap?.latest.body ?? pushed.body },
    };
    await p.send('ServiceWorker.startWorker', { scopeURL: reg.scopeURL });
    await p.send('ServiceWorker.deliverPushMessage', { origin: url, registrationId: reg.registrationId, data: JSON.stringify({ title: 'Someone', body: pushed.body, conversationId: conv.id, arrived: copy }) });
    await until('the worker to keep the tapped message', async () => (await records()) === 1);
    const visit = tap ? `?n=push-${pushed.id}&nm=${pushed.id}` : '';
    await p.goto(`${url}/#/inbox/c/${conv.id}${visit}`);
    await p.until(`document.getElementById('m-${like.id}') && document.getElementById('m-${pushed.id}')`, 20_000);
  };
  await openPush(pushed);
  check(await p.eval<boolean>(`document.querySelector('.arrived-sep + .msg')?.id === 'm-${pushed.id}' && !document.querySelector('.new-sep + .arrived-sep')`), 'one divider at the gap before sync');
  // Sample synchronously at insertion so this also works when the driver is slower than the animation.
  await p.eval(`(() => {
    const old = document.getElementById('m-${like.id}'), tail = document.getElementById('m-${pushed.id}');
    const y = tail.getBoundingClientRect().bottom;
    const observer = new MutationObserver(() => {
      const row = document.getElementById('m-${gap.id}');
      if (!row) return;
      observer.disconnect();
      const animates = (el, prop) => el.getAnimations().some(a => a.effect.getKeyframes().some(k => prop in k));
      window.__filled = {
        cleared: !document.querySelector('.arrived-sep'),
        slide: animates(old, 'transform'), fade: animates(row, 'opacity'),
        steady: tail === document.getElementById(tail.id) && tail.getBoundingClientRect().bottom === y &&
          !animates(tail.closest('.timeline-inner'), 'transform') && !animates(tail, 'transform') && !animates(tail, 'opacity'),
      };
    });
    observer.observe(document.querySelector('.timeline-scroll'), { childList: true, subtree: true });
  })()`);
  await hub.restart();
  await p.until('!!window.__filled', 45_000);
  const motion = await p.eval<Record<string, boolean>>('window.__filled');
  check(motion.cleared && motion.slide && motion.fade && motion.steady, 'sync slides earlier rows and fades in the gap while the pushed message stays put', motion);

  // 6. A tap centers the target even before there are enough replies to fill the view.
  await until('the previous push to clear', async () => (await records()) === 0);
  await p.goto('about:blank');
  const before = await say('Where should we meet?');
  const tapped = await say('Meet by the gate');
  const later = await say('A longer follow-up after the alert. '.repeat(60));
  await openPush(tapped, { before: [before], latest: later });
  await p.until(`document.querySelector('.tap-below')?.offsetHeight > 0 && document.getElementById('m-${before.id}')`, 20_000);
  check(await p.eval<boolean>(centered(tapped.id)), 'the tapped row is centered with preceding context and space for replies offline');
  await hub.restart();
  await p.until(`document.getElementById('m-${later.id}') && !document.querySelector('.arrived-sep')`, 45_000);
  // A gap can animate either the whole page or the individual row.
  await p.eval(`Promise.all([...document.querySelectorAll('.timeline-inner, #m-${tapped.id}')]
    .flatMap(el => el.getAnimations()).filter(a => a.effect.getKeyframes().some(k => 'transform' in k)).map(a => a.finished))`);
  check(await p.eval<boolean>(centered(tapped.id)), 'the tapped row stays centered after newer replies load');
  check(await p.eval<boolean>(`!document.querySelector('.tap-below') && document.querySelectorAll('#m-${before.id}').length === 1`), 'the synced page replaces the placeholders and preview without duplicates');
} catch (e) {
  check(false, e instanceof Error ? e.message : String(e));
} finally {
  await close();
  await hub.stop();
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);

