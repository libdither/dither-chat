/**
 * Browser-only runtime shim for static dither-chat demos (bundled into `demo-shim.js` by `scripts/pr-demo.ts`).
 *
 * Loaded as the very first script in `<head>`, before `index.html`'s inline scripts:
 * - Isolates `localStorage` and `sessionStorage` in memory per window (pre-seeded with `?theme=`).
 * - Stubs `indexedDB` so `index.html` cold-starts cleanly and `snapshot.ts`/`outbox.ts` never collide across demos.
 * - Stubs `navigator.serviceWorker` so no `/sw.js` registers on a shared static origin.
 * - Intercepts `WebSocket`, `fetch`, and `XMLHttpRequest` to serve harvested `demo-data/` and handle local interactive
 *   mutations (sending messages, reactions, reads, edits/deletes, search, mail ops, uploads) purely in memory.
 * - Bridges hash navigation and theme changes with `wrapper.html` via `postMessage`.
 */
import { installActionSync } from './action-sync.ts';
import { installHashBridge } from './hash-bridge.ts';
import { createDemoFetch } from './fetch.ts';
import { isolateBrowser } from './isolation.ts';
import { createDemoStore } from './store.ts';
import { installSockets, installUploads } from './transport.ts';

(() => {
  if ((window as any).__ditherStaticDemoInstalled) return;
  (window as any).__ditherStaticDemoInstalled = true;

  const baseUrl = new URL('./', document.baseURI);
  const pageParams = new URLSearchParams(location.search);
  const sideHint = pageParams.get('side') || (/\/before(\/|$)/.test(location.pathname) ? 'before' : /\/after(\/|$)/.test(location.pathname) ? 'after' : '');

  isolateBrowser(baseUrl, pageParams);
  const broadcast = installSockets();
  const realFetch = window.fetch.bind(window);
  const store = createDemoStore(baseUrl, realFetch, broadcast);
  installUploads(store);
  window.fetch = createDemoFetch(store, realFetch, baseUrl, location.href) as typeof fetch;

  installHashBridge(
    {
      getHash: () => location.hash,
      setHash: (h) => {
        location.hash = h;
      },
      getHref: () => location.href,
      hasParent: () => window.parent !== window,
      postToParent: (msg) => window.parent.postMessage(msg, '*'),
      addEventListener: (type, fn) => window.addEventListener(type, fn),
      removeEventListener: (type, fn) => window.removeEventListener(type, fn),
      history,
      onTheme: (theme) => {
        const nextUrl = new URL(location.href);
        if (nextUrl.searchParams.get('theme') === theme) return;
        nextUrl.searchParams.set('theme', theme);
        location.replace(nextUrl.toString());
      },
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      queueMicrotask: (fn) => queueMicrotask(fn),
    },
    sideHint,
  );

  installActionSync({
    side: sideHint,
    initialEnabled: pageParams.get('syncActions') !== '0',
  });
})();
