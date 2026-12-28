/**
 * Clicking a notification while the app is already open (docs/notifications.md), in headless Chromium against a demo
 * hub of its own behind a controllable TCP proxy (scripts/link-proxy.ts):
 *
 *   1. Phone viewport, cold chat, hung POST /api/activity/notifications: sw.js posts { t: 'open' } before focus() and
 *      does not wait on outcome(..., 'tapped'), so the open page navigates and paints the chat's messages while the
 *      tapped-outcome request is still hanging; the phone pager snaps with transition: none (whereas a normal row click
 *      still slides over 280 ms).
 *   2. Open hidden tab + live notify warming: when a live `notify` event arrives over WebSocket for a cold DM while the
 *      tab is hidden (so prefetch.ts is paused), App.tsx warms its timeline in the background; clicking a notification
 *      for it paints the newly arrived reply immediately even when subsequent /messages requests are held.
 *   3. Multi-window routing: with a hub-owned /calendar/ tab open and focused in front of the hidden app tab, sw.js
 *      skips /calendar/, routes { t: 'open' } to the existing app tab, leaves /calendar/ untouched, and opens no extra
 *      window.
 *   4. Open-page disconnect + push arrived copy: while the app stays open on #/inbox, the hub stops and a push carrying
 *      an `arrived` message copy is delivered and clicked; the already-open page shows the push copy under the inline divider
 *      without reloading, refuses to persist the synthetic overlay into the IndexedDB snapshot/pages on visibilitychange,
 *      and replaces the copy cleanly once the hub restarts and catches up.
 *   5. Open-page stalled WebSocket + reachable HTTP: with live WebSocket connections cut and stalled while HTTP still
 *      reaches the hub, clicking a notification for a cold chat navigates and loads messages over parallel HTTP without
 *      waiting for socketOpen(), then recovers cleanly once WebSockets are unblocked.
 *
 * Pushes reach the worker via DevTools (ServiceWorker.deliverPushMessage) and clicks dispatch a NotificationEvent
 * against the real Notification object returned by registration.getNotifications().
 *
 *   bun run web:build && bun scripts/verify-notification-click.ts [--web <built dist>]
 */
import type * as P from '@dither-chat/protocol';
import { launch } from './browser.ts';
import { startDemoHub, until } from './demo-harness.ts';
import { linkProxy } from './link-proxy.ts';

interface FetchRec {
  path: string;
  search: string;
  method: string;
  at: number;
  end: number;
  status: number;
  error: string;
  reqBody?: string;
}

interface SockRec {
  at: number;
  open: number;
  close: number;
}

interface PagerTransitionRec {
  hash: string;
  rest: string;
  transition: string;
  transform: string;
}

const demoHub = await startDemoHub({ prefix: 'dither-notif-click-hub-' });
const link = await linkProxy(demoHub.port);
const url = `http://127.0.0.1:${link.port}`;

const t0 = performance.now();
const at = () => `+${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(7);
let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${at()} ${what}${detail !== undefined ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const note = (what: string) => console.log(`     ${at()} ${what}`);

const hubApi = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${demoHub.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: demoHub.url },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res;
};

/** Count matching request lines seen across all connections through linkProxy. */
const proxyRequestCount = (re: RegExp) => link.conns.reduce((n, c) => n + c.requests.filter((r) => re.test(r)).length, 0);

/** Destroy any open connections that linkProxy marked silent so held fetches abort cleanly between steps. */
const dropSilentConns = () => {
  for (const c of link.conns) {
    if (c.silent && !c.closed) {
      c.closed = true;
      c.client.destroy();
      c.hub.destroy();
    }
  }
};

/** Destroy all currently open WebSocket connections in linkProxy. */
const dropWebSockets = () => {
  for (const c of link.conns) {
    if (c.kind === 'ws' && !c.closed) {
      c.closed = true;
      c.client.destroy();
      c.hub.destroy();
    }
  }
};

const browser = await launch();
const p = browser.page;
const runtimeExceptions: string[] = [];
p.on('Runtime.exceptionThrown', (e) => {
  runtimeExceptions.push(String(e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text ?? 'exception'));
});

// Instrument fetch, WebSocket, and phone pager card transitions on every document load.
await p.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    if (location.search.includes('hiddenWarm=1')) {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    }
    const S = (window.__nc = { fetches: [], sockets: [], pagerTransitions: [], swMessages: [] });
    navigator.serviceWorker?.addEventListener('message', (e) => {
      S.swMessages.push({ t: e.data?.t, hash: e.data?.hash, at: Date.now() });
    });
    const W = window.WebSocket;
    window.WebSocket = class extends W {
      constructor(...a) {
        super(...a);
        const rec = { at: Date.now(), open: 0, close: 0 };
        S.sockets.push(rec);
        this.addEventListener('open', () => (rec.open = Date.now()));
        this.addEventListener('close', () => (rec.close = Date.now()));
      }
    };
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const u = new URL(input instanceof Request ? input.url : String(input), location.href);
      const reqBody = typeof init?.body === 'string' && u.pathname === '/api/sync' ? init.body : undefined;
      const rec = { path: u.pathname, search: u.search, method: init?.method ?? (input instanceof Request ? input.method : 'GET'), at: Date.now(), end: 0, status: 0, error: '', ...(reqBody !== undefined ? { reqBody } : {}) };
      S.fetches.push(rec);
      return origFetch.apply(this, arguments).then(
        (res) => ((rec.status = res.status), res),
        (err) => ((rec.end = Date.now()), (rec.error = err?.name || 'error'), Promise.reject(err)),
      ).finally(() => (rec.end ||= Date.now()));
    };
    let observed = null;
    const attachPagerObserver = () => {
      const card = document.querySelector('main.center');
      if (!card || card === observed) return;
      observed = card;
      new MutationObserver(() => {
        const app = document.querySelector('.app');
        S.pagerTransitions.push({
          hash: location.hash,
          rest: app ? [...app.classList].find((c) => c.startsWith('rest-')) ?? '' : '',
          transition: card.style.transition,
          transform: card.style.transform,
        });
      }).observe(card, { attributes: true, attributeFilter: ['style'] });
    };
    new MutationObserver(attachPagerObserver).observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', attachPagerObserver);
  })()`,
});

try {
  await p.send('Browser.grantPermissions', { origin: url, permissions: ['notifications'] });
  const regs: { registrationId: string; scopeURL: string }[] = [];
  p.on('ServiceWorker.workerRegistrationUpdated', (e) => regs.push(...e.registrations));
  await p.send('ServiceWorker.enable');

  type LiveEv = { t: string; conversationId?: string; messageId?: string; title?: string; body?: string; level?: string };
  const liveEvents: LiveEv[] = [];
  p.on('Network.webSocketFrameReceived', (e) => {
    try {
      const parsed = JSON.parse(String(e.response?.payloadData ?? ''));
      if (Array.isArray(parsed)) liveEvents.push(...parsed);
    } catch {}
  });

  const fetches = () => p.eval<FetchRec[]>('window.__nc.fetches');
  const sockets = () => p.eval<SockRec[]>('window.__nc.sockets');
  const pagerTransitions = () => p.eval<PagerTransitionRec[]>('window.__nc.pagerTransitions');
  const clearPagerTransitions = () => p.eval<number>('((window.__nc.pagerTransitions.length = 0), 0)');

  const boot = await demoHub.json<{ conversations: P.ConversationView[]; persons: P.PersonView[] }>('/api/bootstrap');
  const withMessages = boot.conversations.filter((c) => c.lastMessage && c.shape !== 'channel');
  // Pick distinct conversations for each scenario so no kept/in-memory cache leaks across cases.
  const groups = boot.conversations
    .filter((c) => c.shape === 'group' && c.lastMessage && c.lastMessageAt)
    .sort((a, b) => b.lastMessageAt! - a.lastMessageAt!);
  const discordDms = boot.conversations.filter((c) => c.shape === 'direct' && c.network === 'discord');
  const conv1 = groups[0];
  const convSlide = groups[1] ?? withMessages.find((c) => c.id !== conv1?.id);
  const conv3 = groups[2] ?? groups.find((c) => c.id !== conv1?.id && c.id !== convSlide?.id);
  const conv2 = withMessages.find((c) => c.shape === 'group' && ![conv1?.id, convSlide?.id, conv3?.id].includes(c.id))
    ?? withMessages.find((c) => ![conv1?.id, convSlide?.id, conv3?.id].includes(c.id));
  const conv4 = withMessages.find((c) => c.shape === 'group' && ![conv1?.id, convSlide?.id, conv3?.id, conv2?.id].includes(c.id))
    ?? withMessages.find((c) => ![conv1?.id, convSlide?.id, conv3?.id, conv2?.id].includes(c.id));
  if (!conv1 || !convSlide || !conv2 || !conv3 || !conv4 || !discordDms.length) {
    throw new Error('demo world lacks enough distinct conversations for notification-click verification');
  }

  // Open the app at phone viewport with ?ahead=0 so cold chats are not prefetched.
  await p.size(412, 915, true);
  await p.goto(`${url}/?ahead=0#/inbox`);
  await p.until(`navigator.serviceWorker.getRegistration().then((r) => !!r?.active)`, 30_000);
  await p.goto(`${url}/?ahead=0#/inbox`);
  await p.until(`!!navigator.serviceWorker?.controller && !!document.querySelector('.app') && performance.getEntriesByName('dither:fresh').length > 0`, 30_000);
  const reg = regs.find((r) => r.scopeURL.startsWith(url));
  if (!reg) throw new Error('no service worker registration');

  const deliverPush = (payload: Record<string, unknown>) =>
    p.send('ServiceWorker.deliverPushMessage', { origin: url, registrationId: reg.registrationId, data: JSON.stringify(payload) });

  const swNotifications = (tag?: string) =>
    p.evalWorker<{ tag: string; title: string }[]>(
      '/sw.js',
      `self.registration.getNotifications(${tag ? `{ tag: ${JSON.stringify(tag)} }` : ''}).then((ns) => ns.map((n) => ({ tag: n.tag, title: n.title })))`,
    );

  const swWindows = () =>
    p.evalWorker<{ url: string; focused: boolean; visibilityState: string }[]>(
      '/sw.js',
      `self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => cs.map((c) => ({ url: c.url, focused: c.focused, visibilityState: c.visibilityState })))`,
    );

  // A separate non-app tab used to genuinely background the open app tab (visibilityState: 'hidden') before pushes,
  // matching a user looking at another tab or app when a notification arrives.
  const blankTab = await browser.newPage('about:blank');
  const switchToBlank = async () => {
    await p.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await blankTab.send('Page.bringToFront');
    await until(
      async () => {
        const ws = await swWindows();
        return ws.length > 0 && ws.every((w) => !w.focused || w.visibilityState !== 'visible');
      },
      { what: 'app window to be backgrounded behind about:blank', timeoutMs: 10_000, describe: swWindows },
    );
  };
  const switchToApp = async () => {
    await p.send('Page.bringToFront');
    await p.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  };
  await switchToApp();

  const arrivedRecordsCount = () =>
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
          a.onerror = () => (d.close(), res(-1));
        };
      })`,
    );

  /** Push a notification and wait until sw.js finishes showNotification() (dither:shown mark) and keeps it open. */
  const pushAndShow = async (payload: { conversationId: string } & Record<string, unknown>) => {
    await p.evalWorker('/sw.js', `performance.clearMarks('dither:shown')`);
    await deliverPush(payload);
    await until(
      async () => {
        const marks = await p.evalWorker<string[]>('/sw.js', `performance.getEntriesByName('dither:shown').map((m) => m.detail)`);
        return marks.includes(payload.conversationId);
      },
      { what: `sw.js to mark dither:shown for ${payload.conversationId}`, timeoutMs: 20_000 },
    );
    await until(
      async () => (await swNotifications(payload.conversationId)).length > 0,
      {
        what: `notification ${payload.conversationId} to stay open in sw.js`,
        timeoutMs: 10_000,
        describe: async () => ({ windows: await swWindows(), notifs: await swNotifications() }),
      },
    );
  };

  /** Dispatch a real NotificationEvent('notificationclick') against the shown Notification in sw.js. */
  const clickNotification = async (tag: string) => {
    const res = await p.evalWorker<{ found: boolean; waited: number }>(
      '/sw.js',
      `(async () => {
        const ns = await self.registration.getNotifications({ tag: ${JSON.stringify(tag)} });
        const n = ns[0];
        if (!n) return { found: false, waited: 0 };
        const ev = new NotificationEvent('notificationclick', { notification: n });
        let waited = 0;
        Object.defineProperty(ev, 'waitUntil', { value: (p) => { waited++; Promise.resolve(p).catch(() => {}); } });
        self.dispatchEvent(ev);
        return { found: true, waited };
      })()`,
    );
    if (!res.found) throw new Error(`no open notification with tag ${tag} to click`);
    return res;
  };

  // ==================================================================
  // 1. Phone viewport, hung POST /api/activity/notifications, instant pager snap
  // ==================================================================
  note('1. phone viewport: hung /api/activity/notifications + instant pager snap');
  await switchToBlank();
  const outcomeRe = /^POST \/api\/activity\/notifications\b/;
  const outcomesBefore = proxyRequestCount(outcomeRe);
  await pushAndShow({
    title: conv1.name ?? 'Group chat',
    body: 'New message while open',
    conversationId: conv1.id,
    nid: 'n_verify_slow_outcome',
    device: 'dev_verify',
    tier: 'push',
    alert: true,
    lines: [{ author: 'Someone', key: 'k1', body: 'New message while open', ts: Date.now() }],
  });
  // Wait for push's own delivered + shown outcomes to finish before hanging the tapped outcome.
  await until(
    () => proxyRequestCount(outcomeRe) >= outcomesBefore + 2,
    { what: 'push delivered+shown outcomes before hanging tapped outcome', timeoutMs: 10_000, describe: () => proxyRequestCount(outcomeRe) },
  );

  await clearPagerTransitions();
  const outcomesBeforeClick = proxyRequestCount(outcomeRe);
  link.hangOn(outcomeRe);
  await clickNotification(conv1.id);

  await p.until(
    `location.hash === ${JSON.stringify(`#/inbox/c/${conv1.id}`)} && document.querySelectorAll('.timeline-scroll .msg').length > 0`,
    15_000,
  );
  const hungOutcomeConn = link.conns.find((c) => c.silent && !c.closed && c.requests.some((r) => outcomeRe.test(r)));
  const outcomeCallsAfterClick = proxyRequestCount(outcomeRe);
  check(
    outcomeCallsAfterClick > outcomesBeforeClick && !!hungOutcomeConn,
    'open page navigates and paints messages while POST /api/activity/notifications is still hung',
    { before: outcomesBeforeClick, after: outcomeCallsAfterClick, silentOpen: !!hungOutcomeConn },
  );
  check(
    await until(async () => (await swNotifications(conv1.id)).length === 0, { what: 'clicked notification closed', timeoutMs: 5_000 }).catch(() => false),
    'clicked notification closes immediately',
  );
  const notifTransitions = await pagerTransitions();
  const notifOpen = [...notifTransitions].reverse().find((t) => t.rest === 'rest-open' && t.hash === `#/inbox/c/${conv1.id}`);
  check(
    !!notifOpen && notifOpen.transition === 'none',
    'phone pager snaps with transition: none on notification open',
    notifOpen ?? notifTransitions,
  );
  link.clear();
  dropSilentConns();

  // Contrast sanity check: normal tap on an inbox row still uses the 280 ms slide transition.
  await switchToApp();
  await p.eval(`location.hash = '#/inbox'`);
  await p.until(`document.querySelector('.app.phone.rest-away, .app.phone.rest-peek') && !!document.querySelector('.inbox-side [data-row]')`, 10_000);
  await clearPagerTransitions();
  const clickedRow = await p.eval<string | null>(`(() => {
    const row = document.querySelector('.inbox-side [data-row=${JSON.stringify(convSlide.id)}]') ?? [...document.querySelectorAll('.inbox-side [data-row]')].find((el) => el.getAttribute('data-row') !== ${JSON.stringify(conv1.id)});
    if (!row) return null;
    row.click();
    return row.getAttribute('data-row');
  })()`);
  check(!!clickedRow, 'normal tap finds another inbox row', clickedRow);
  await p.until(`!!document.querySelector('.app.phone.rest-open')`, 10_000);
  const normalTransitions = await pagerTransitions();
  const normalOpen = [...normalTransitions].reverse().find((t) => t.rest === 'rest-open');
  check(
    !!normalOpen && normalOpen.transition.includes('280ms'),
    'normal inbox row tap still animates with 280ms slide (instant snap is one-shot)',
    normalOpen ?? normalTransitions,
  );

  // ==================================================================
  // 2. Open hidden tab + live `notify` background warming (App.tsx)
  // ==================================================================
  note('2. hidden open tab: live notify warms cold chat timeline before click');
  await switchToApp();
  await p.size(1280, 800, false);
  // ?hiddenWarm=1 sets document.visibilityState='hidden' from t=0 so prefetch.ts stays paused while App.tsx notify warming stays enabled.
  await p.goto(`${url}/?hiddenWarm=1#/inbox`);
  await p.until(`!!navigator.serviceWorker?.controller && performance.getEntriesByName('dither:fresh').length > 0 && document.querySelectorAll('.inbox-side .row').length > 0`, 30_000);
  await switchToBlank();

  const preWarmFetches = await fetches();
  const fetchedIds = new Set(
    preWarmFetches.flatMap((f) => {
      const out: string[] = [];
      const mc = /^\/api\/conversations\/([^/]+)\/messages$/.exec(f.path);
      if (mc) out.push(mc[1]!);
      const mp = /^\/api\/chats\/person:([^/]+)\/messages$/.exec(f.path);
      if (mp) out.push(mp[1]!);
      if (f.path === '/api/sync' && f.search.includes('ahead=1') && f.reqBody) {
        for (const c of discordDms) {
          if (f.reqBody.includes(c.id)) out.push(c.id);
          if (c.peerPersonId && f.reqBody.includes(c.peerPersonId)) out.push(c.peerPersonId);
        }
      }
      return out;
    }),
  );
  // Pick a cold Discord DM not already fetched and set Always alert so the demo reply emits live `notify`.
  let convWarm: P.ConversationView | null = null;
  for (const c of discordDms) {
    if (fetchedIds.has(c.id) || (c.peerPersonId && fetchedIds.has(c.peerPersonId))) continue;
    if (!(await hubApi('PUT', '/api/rules', { scope: 'conversation', target: c.id, level: 'all' })).ok) continue;
    liveEvents.length = 0;
    if ((await hubApi('POST', `/api/conversations/${c.id}/send`, { body: 'ping to warm notification target' })).ok) {
      convWarm = c;
      break;
    }
  }
  check(!!convWarm, 'picked a cold Discord DM and sent a message to trigger demo reply', convWarm?.id);
  if (!convWarm) throw new Error('no cold Discord DM took a send');

  const warmPath = `/api/conversations/${convWarm.id}/messages`;
  const personWarmPath = convWarm.peerPersonId ? `/api/chats/person:${convWarm.peerPersonId}/messages` : null;
  const isWarmFetch = (f: FetchRec) => f.method === 'GET' && (f.path === warmPath || (personWarmPath !== null && f.path === personWarmPath));

  const notifyEv = await until(
    () => liveEvents.find((e) => e.t === 'notify' && e.conversationId === convWarm!.id) ?? null,
    { what: `live WS notify event for ${convWarm.id}`, timeoutMs: 20_000, describe: () => liveEvents.map((e) => `${e.t}:${e.conversationId ?? ''}`) },
  );
  check(!!notifyEv.body, 'hub sent live notify event for the demo reply', { conv: convWarm.id, msg: notifyEv.messageId });

  const warmed = await until(
    async () => (await fetches()).find((f) => isWarmFetch(f) && f.end > 0 && f.status === 200) ?? null,
    { what: `App.tsx notify warmer to fetch ${warmPath} while hidden on #/inbox`, timeoutMs: 10_000, describe: async () => (await fetches()).slice(-10) },
  );
  const aheadSyncedWarm = (await fetches()).some((f) => f.path === '/api/sync' && f.search.includes('ahead=1') && !!f.reqBody?.includes(convWarm!.id));
  check(
    !!warmed && !aheadSyncedWarm && (await p.eval<string>('location.hash')) === '#/inbox',
    'live notify warmed the cold chat timeline in the background while hidden on #/inbox',
    { path: warmed.path, aheadSyncedWarm },
  );

  // Now hold all new /messages fetches and click a notification for convWarm: the warmed reply must paint immediately.
  const msgFetchRe = /^GET \/api\/(?:conversations\/[^/]+|chats\/[^/]+)\/messages\b/;
  await pushAndShow({
    title: notifyEv.title ?? convWarm.name ?? 'DM',
    body: notifyEv.body ?? 'reply',
    conversationId: convWarm.id,
    messageId: notifyEv.messageId,
    tier: 'push',
    alert: true,
    lines: [{ author: notifyEv.title ?? 'Someone', key: 'kw', body: notifyEv.body ?? 'reply', ts: Date.now() }],
  });
  await p.eval(`Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); 0`);
  const completedMsgFetchesBeforeClick = (await fetches()).filter((f) => isWarmFetch(f) && f.end > 0).length;
  link.hangOn(msgFetchRe);
  await clickNotification(convWarm.id);
  // Headless Chromium's WindowClient.focus() does not undo blankTab's CDP Page.bringToFront(); bring the app tab to
  // front as a real OS window raise does so rAF runs and the flash highlight plays.
  await switchToApp();

  await p.until(
    `location.hash === ${JSON.stringify(`#/inbox/c/${convWarm.id}`)} && [...document.querySelectorAll('.timeline-scroll .msg')].some((e) => e.textContent.includes(${JSON.stringify(notifyEv.body!)}))`,
    10_000,
  );
  await p.until(`!!document.querySelector('#m-${notifyEv.messageId} .msg-main > .msg-bell')`);
  await p.until(`document.querySelector('#m-${notifyEv.messageId}')?.classList.contains('flash')`, 5_000);
  check(await p.eval<boolean>(`document.querySelectorAll('.msg-main > .msg-bell').length === 1`), 'only the tapped reply has inline notification feedback');
  check(
    await p.eval<boolean>(`(() => {
      const s = document.querySelector('.timeline-scroll');
      const m = document.querySelector('#m-${notifyEv.messageId}');
      if (!s || !m) return false;
      const sr = s.getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      return mr.top >= sr.top - 2 && mr.bottom <= sr.bottom + 2;
    })()`),
    'clicking the notification scrolls the notified message into view and flashes it',
  );
  const completedMsgFetchesAfterClick = (await fetches()).filter((f) => isWarmFetch(f) && f.end > 0).length;
  check(
    completedMsgFetchesAfterClick === completedMsgFetchesBeforeClick,
    'clicking the warmed notification renders the reply immediately from memory without waiting for a new /messages response',
    { completedBefore: completedMsgFetchesBeforeClick, completedAfter: completedMsgFetchesAfterClick, replyPreview: notifyEv.body?.slice(0, 40) },
  );
  link.clear();
  dropSilentConns();

  // Also verify clicking a notification for an older off-screen message scrolls it to center and flashes it.
  const olderPick = await p.eval<{ id: string; count: number } | null>(`(() => {
    const s = document.querySelector('.timeline-scroll');
    const msgs = [...document.querySelectorAll('.timeline-scroll .msg[id^="m-msg_"]')];
    if (!s || msgs.length < 2) return null;
    const sr = s.getBoundingClientRect();
    const off = msgs.find((el) => el.getBoundingClientRect().bottom < sr.top);
    const chosen = off ?? msgs[0];
    return { id: chosen.id.slice(2), count: msgs.length };
  })()`);
  if (olderPick) {
    // The first tap marks this chat read and closes notifications by tag. Let that read finish
    // before reusing its tag, then keep the app hidden until the second tap raises it.
    const readPath = `/api/conversations/${convWarm.id}/read`;
    await until(
      async () => (await fetches()).some((f) => f.path === readPath && f.method === 'POST' && f.end > 0 && f.status === 200),
      { what: 'the warmed reply to be marked read' },
    );
    await p.eval('delete document.visibilityState');
    await switchToBlank();
    await pushAndShow({
      title: convWarm.name ?? 'DM',
      body: 'Older notified message',
      conversationId: convWarm.id,
      messageId: olderPick.id,
      tier: 'push',
      alert: true,
      lines: [{ author: 'Someone', key: 'ko', body: 'Older notified message', ts: Date.now() }],
    });
    await clickNotification(convWarm.id);
    await switchToApp();
    await p.until(`document.querySelector('#m-${olderPick.id}')?.classList.contains('flash')`, 5_000);
    const centered = await p.eval<{ inView: boolean; scrollTop: number }>(`(() => {
      const s = document.querySelector('.timeline-scroll');
      const m = document.querySelector('#m-${olderPick.id}');
      if (!s || !m) return { inView: false, scrollTop: 0 };
      const sr = s.getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      return { inView: mr.top >= sr.top - 2 && mr.bottom <= sr.bottom + 2, scrollTop: s.scrollTop };
    })()`);
    check(centered.inView, 'clicking a notification for an older message scrolls it into view and flashes it', { ...olderPick, ...centered });
  }

  // ==================================================================
  // 3. Multi-window selection: skip focused /calendar/ tab, route to open app tab
  // ==================================================================
  note('3. multi-window routing: skip /calendar/ tab and pick open app window');
  await p.eval(`location.hash = '#/inbox'`);
  await p.until(`location.hash === '#/inbox'`, 5_000);
  await p.send('Emulation.setFocusEmulationEnabled', { enabled: false });

  const calTab = await browser.newPage(`${url}/calendar/`);
  const { targetInfo: calTarget } = await calTab.send<{ targetInfo: { targetId: string } }>('Target.getTargetInfo');
  await until(
    async () => {
      const ws = await swWindows();
      return ws.some((w) => new URL(w.url).pathname.startsWith('/calendar')) && ws.some((w) => new URL(w.url).pathname === '/');
    },
    { what: 'sw.js to see both /calendar/ and app window clients', timeoutMs: 10_000, describe: swWindows },
  );

  await pushAndShow({
    title: conv2.name ?? 'Chat 2',
    body: 'Route to app tab, not calendar',
    conversationId: conv2.id,
    tier: 'push',
    alert: true,
    lines: [{ author: 'Someone', key: 'k2', body: 'Route to app tab, not calendar', ts: Date.now() }],
  });
  await clickNotification(conv2.id);

  await p.until(
    `location.hash === ${JSON.stringify(`#/inbox/c/${conv2.id}`)} && document.querySelectorAll('.timeline-scroll .msg').length > 0`,
    15_000,
  );
  const calUrl = await calTab.eval<string>('location.href');
  const windowsAfter = await swWindows();
  check(
    new URL(calUrl).pathname.startsWith('/calendar') && windowsAfter.length === 2,
    'sw.js skipped focused /calendar/ tab, routed open app tab, and opened no extra window',
    { calUrl, windowCount: windowsAfter.length },
  );
  await p.send('Target.closeTarget', { targetId: calTarget.targetId });
  await until(async () => (await swWindows()).length === 1, { what: '/calendar/ tab to close', timeoutMs: 10_000, describe: swWindows });
  await switchToApp();

  // ==================================================================
  // 4. Open-page disconnect -> push arrived copy -> tap offline -> snapshot guard -> reconnect
  // ==================================================================
  note('4. open-page disconnect: push copy shows on tap, snapshot stays clean, hub catch-up replaces it');
  await p.size(412, 915, true);
  await p.goto(`${url}/?ahead=0#/inbox`);
  await p.until(`!!navigator.serviceWorker?.controller && performance.getEntriesByName('dither:fresh').length > 0 && !!document.querySelector('.app.phone')`, 30_000);

  // Ensure initial snapshot is written before going offline.
  await p.eval(`Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); 0`);
  await until(
    () =>
      p.eval<boolean>(`new Promise((res) => {
        const q = indexedDB.open('dither-chat');
        q.onerror = () => res(false);
        q.onsuccess = () => {
          const d = q.result;
          try {
            const a = d.transaction('snapshot', 'readonly').objectStore('snapshot').get('last');
            a.onsuccess = () => (d.close(), res(!!a.result));
            a.onerror = () => (d.close(), res(false));
          } catch { d.close(); res(false); }
        };
      })`),
    { what: 'snapshot to persist before offline disconnect', timeoutMs: 15_000 },
  );

  // Build synthetic push arrived payload for conv3 from one real template message.
  const conv3Page = await demoHub.json<{ messages: P.MessageView[] }>(`/api/conversations/${conv3.id}/messages?limit=1`);
  const like = conv3Page.messages[0];
  if (!like) throw new Error(`conversation ${conv3.id} has no messages`);
  const ARRIVED_BODY = 'Arrived while app stayed open and offline';
  const ARRIVED_ID = 'msg_verify_open_arrived';
  const arrivedTs = Math.max(Date.now(), (conv3.lastMessageAt ?? 0) + 1);
  const arrivedMsg: P.MessageView = {
    ...like,
    id: ARRIVED_ID,
    nativeId: 'verify-open-arrived',
    ts: arrivedTs,
    editedTs: null,
    body: ARRIVED_BODY,
    replyToId: null,
    attachments: [],
    embeds: [],
    reactions: [],
    deleted: false,
  };
  const arrivedPayload: P.PushArrived = {
    message: arrivedMsg,
    lastMessage: { id: arrivedMsg.id, authorId: arrivedMsg.authorId, ts: arrivedTs, kind: arrivedMsg.kind, text: ARRIVED_BODY },
    lastMessageAt: arrivedTs,
    vantages: conv3.vantages.map((v) => ({ ...v, unread: v.unread + 1 })),
  };

  // Stop the hub and cut connections while the app page stays open on #/inbox (backgrounded behind about:blank).
  await switchToBlank();
  await demoHub.kill('SIGKILL');
  link.cut();
  await until(
    async () => !(await sockets()).some((s) => s.open > 0 && !s.close),
    { what: 'already-open page to observe WebSocket close', timeoutMs: 15_000, describe: sockets },
  );

  await pushAndShow({
    title: conv3.name ?? 'Group chat',
    body: ARRIVED_BODY,
    conversationId: conv3.id,
    tier: 'push',
    alert: true,
    arrived: arrivedPayload,
  });
  await until(
    async () => (await arrivedRecordsCount()) === 1,
    { what: 'sw.js to store arrived copy in dither-arrived IDB', timeoutMs: 10_000, describe: arrivedRecordsCount },
  );

  await clearPagerTransitions();
  await clickNotification(conv3.id);

  const arrivedShownExpr = `[...document.querySelectorAll('.timeline-scroll .msg')].some((e) => e.textContent.includes(${JSON.stringify(ARRIVED_BODY)}))`;
  await until(
    () => p.eval<boolean>(`location.hash === ${JSON.stringify(`#/inbox/c/${conv3.id}`)} &&
      !!document.querySelector('.timeline-scroll .arrived-sep + .msg')?.textContent.includes(${JSON.stringify(ARRIVED_BODY)})`),
    {
      what: 'open disconnected page to render push copy under a divider',
      timeoutMs: 15_000,
      describe: async () => ({
        page: await p.eval(`({
          hash: location.hash,
          appClass: document.querySelector('.app')?.className ?? null,
          paneText: document.querySelector('main.center')?.textContent?.slice(0, 200) ?? null,
          msgs: [...document.querySelectorAll('.timeline-scroll .msg')].map((e) => e.textContent?.slice(0, 80)),
          sep: !!document.querySelector('.arrived-sep'),
          rowText: document.querySelector('[data-row=${JSON.stringify(conv3.id)}]')?.textContent?.slice(0, 120) ?? null,
          swMessages: window.__nc?.swMessages ?? [],
        })`),
        swWindows: await swWindows(),
        errors: p.errors,
      }),
    },
  );
  check(true, 'tapping notification on open disconnected page renders the push below the divider without reloading');

  // Snapshot guard: triggering visibilitychange -> hidden while overlay is active must NOT write the synthetic message.
  await p.eval(`Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); 0`);
  const leakedToIdb = await p.eval<boolean>(`new Promise((res) => {
    const q = indexedDB.open('dither-chat');
    q.onerror = () => res(false);
    q.onsuccess = () => {
      const d = q.result;
      const stores = [...d.objectStoreNames].filter((n) => n === 'snapshot' || n === 'pages');
      if (!stores.length) return (d.close(), res(false));
      const tx = d.transaction(stores, 'readonly');
      let found = false;
      for (const s of stores) {
        const req = tx.objectStore(s).getAll();
        req.onsuccess = () => {
          const text = JSON.stringify(req.result);
          if (text.includes(${JSON.stringify(ARRIVED_ID)}) || text.includes(${JSON.stringify(ARRIVED_BODY)})) found = true;
        };
      }
      tx.oncomplete = () => (d.close(), res(found));
      tx.onerror = tx.onabort = () => (d.close(), res(false));
    };
  })`);
  check(!leakedToIdb, 'hasArrivedOverlay() guard keeps synthetic push copy out of IndexedDB snapshot and kept pages', { leakedToIdb });

  // Restart hub: open page reconnects, catches up, replaces the synthetic copy, and clears dither-arrived.
  await p.eval(`performance.clearMarks('dither:fresh'); 0`);
  await demoHub.restart();
  await p.until(`performance.getEntriesByName('dither:fresh').length > 0`, 45_000);
  await p.until(`!document.querySelector('.arrived-sep') && !(${arrivedShownExpr})`, 20_000);
  check(true, 'after hub returns, catch-up removes synthetic copy and .arrived-sep');
  await until(
    async () => (await arrivedRecordsCount()) === 0,
    { what: 'dither-arrived record to be deleted after reconnect', timeoutMs: 15_000, describe: arrivedRecordsCount },
  );
  check(true, 'and deletes the arrived record in sw.js');

  // ==================================================================
  // 5. Open-page stalled/reconnecting WebSocket + reachable HTTP -> parallel HTTP timeline fetch
  // ==================================================================
  note('5. open-page stalled WebSocket + reachable HTTP: notification click fetches cold chat in parallel');
  await switchToApp();
  await p.size(1280, 800, false);
  await p.goto(`${url}/?ahead=0#/inbox`);
  await p.until(`!!navigator.serviceWorker?.controller && performance.getEntriesByName('dither:fresh').length > 0`, 30_000);
  await until(
    async () => (await sockets()).some((s) => s.open > 0 && !s.close),
    { what: 'live WebSocket to be open before stalling', timeoutMs: 10_000, describe: sockets },
  );

  // Stall all future WebSockets and drop the current one; HTTP remains reachable.
  await switchToBlank();
  link.stall((c) => c.kind === 'ws', true);
  dropWebSockets();
  await until(
    async () => !(await sockets()).some((s) => s.open > 0 && !s.close),
    { what: 'open page to see its WebSocket drop', timeoutMs: 10_000, describe: sockets },
  );

  await pushAndShow({
    title: conv4.name ?? 'Cold group chat',
    body: 'Loaded over HTTP while WS stalls',
    conversationId: conv4.id,
    tier: 'push',
    alert: true,
    lines: [{ author: 'Someone', key: 'k4', body: 'Loaded over HTTP while WS stalls', ts: Date.now() }],
  });
  await clickNotification(conv4.id);

  await p.until(
    `location.hash === ${JSON.stringify(`#/inbox/c/${conv4.id}`)} && document.querySelectorAll('.timeline-scroll .msg').length > 0`,
    15_000,
  );
  const wsStillDown = !(await sockets()).some((s) => s.open > 0 && !s.close);
  check(wsStillDown, 'cold chat opened and painted via parallel HTTP while WebSocket stayed stalled/disconnected', { wsStillDown });

  // Unblock WebSockets and verify clean reconnect.
  link.clear();
  dropSilentConns();
  // Trigger wakeLink on the page so reconnect does not sit on exponential backoff.
  await p.eval(`window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); 0`);
  await until(
    async () => (await sockets()).some((s) => s.open > 0 && !s.close),
    { what: 'live WebSocket to reconnect after unblocking', timeoutMs: 20_000, describe: sockets },
  );
  check(true, 'live WebSocket reconnects cleanly after unblocking');

  check(runtimeExceptions.length === 0, 'no uncaught JS exceptions', runtimeExceptions.length ? runtimeExceptions : undefined);
  const unexpectedErrors = p.errors.filter(
    (e) =>
      !/^Failed to load resource: net::ERR_[A-Z_]+ http:\/\/127\.0\.0\.1:\d+\/api\//.test(e) &&
      !/^WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/api\/live\b/.test(e),
  );
  check(unexpectedErrors.length === 0, 'no unexpected console errors', unexpectedErrors.length ? unexpectedErrors : undefined);
} catch (err) {
  check(false, 'ran to completion', err instanceof Error ? err.message : String(err));
} finally {
  await browser.close();
  await link.close();
  await demoHub.stop();
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
