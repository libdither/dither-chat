/**
 * Parent/iframe hash synchronization bridge for static PR demos (`scripts/static-demo/shim.ts` <-> `wrapper.html`).
 *
 * Kept separate from `shim.ts`'s top-level browser IIFE so unit tests can exercise the exact coalescing and
 * macrotask-suppression logic without a DOM.
 */

interface HashBridgeHost {
  getHash: () => string;
  setHash: (hash: string) => void;
  getHref: () => string;
  hasParent: () => boolean;
  postToParent: (msg: { type: 'dither-demo:hash'; side: string; hash: string }) => void;
  addEventListener: (type: 'hashchange' | 'popstate' | 'message', fn: (ev: any) => void) => void;
  removeEventListener: (type: 'hashchange' | 'popstate' | 'message', fn: (ev: any) => void) => void;
  history: Pick<History, 'pushState' | 'replaceState'>;
  onTheme?: (theme: string) => void;
  setTimeout: (fn: () => void, ms: number) => any;
  clearTimeout: (id: any) => void;
  queueMicrotask: (fn: () => void) => void;
  fallbackMs?: number;
}

export function installHashBridge(host: HashBridgeHost, sideHint: string): void {
  let suppressNotify = false;
  let lastNotifiedHash = host.getHash();
  let notifyScheduled = false;
  let suppressToken = 0;
  let cancelPendingSuppression: (() => void) | null = null;
  const fallbackMs = host.fallbackMs ?? 150;

  function flushNotifyParentHash(): void {
    notifyScheduled = false;
    if (suppressNotify || !host.hasParent()) return;
    const h = host.getHash();
    if (h === lastNotifiedHash) return;
    lastNotifiedHash = h;
    try {
      host.postToParent({ type: 'dither-demo:hash', side: sideHint, hash: h });
    } catch {}
  }

  // Coalesce into a microtask so a synchronous replaceState + pushState pair (e.g. `write()` calling
  // `listUnder()` on phone-width panes) only inspects the settled `location.hash` once.
  function scheduleNotifyParentHash(): void {
    if (suppressNotify || !host.hasParent() || notifyScheduled) return;
    notifyScheduled = true;
    host.queueMicrotask(flushNotifyParentHash);
  }

  host.addEventListener('hashchange', scheduleNotifyParentHash);
  host.addEventListener('popstate', scheduleNotifyParentHash);

  // `packages/web/src/state.ts` uses `history.pushState` / `replaceState` for navigation, which does not fire `hashchange`.
  const origPushState = host.history.pushState.bind(host.history);
  const origReplaceState = host.history.replaceState.bind(host.history);
  host.history.pushState = function (data: any, unused: string, url?: string | URL | null) {
    origPushState(data, unused, url);
    scheduleNotifyParentHash();
  };
  host.history.replaceState = function (data: any, unused: string, url?: string | URL | null) {
    origReplaceState(data, unused, url);
    scheduleNotifyParentHash();
  };

  host.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'dither-demo:set-hash' && typeof msg.hash === 'string') {
      const target = msg.hash.startsWith('#') ? msg.hash : `#${msg.hash}`;
      if (host.getHash() === target) {
        lastNotifiedHash = target;
        return;
      }
      if (cancelPendingSuppression) {
        cancelPendingSuppression();
        cancelPendingSuppression = null;
      }
      const token = ++suppressToken;
      suppressNotify = true;
      lastNotifiedHash = target;

      let expectedHash = target;
      try {
        expectedHash = new URL(target, host.getHref()).hash;
      } catch {}

      const finish = () => {
        if (suppressToken !== token) return;
        cancelPendingSuppression?.();
        cancelPendingSuppression = null;
        suppressNotify = false;
        lastNotifiedHash = host.getHash();
      };

      const onHashChange = (hcEv: HashChangeEvent) => {
        if (suppressToken !== token) return;
        try {
          if (hcEv?.newURL && new URL(hcEv.newURL).hash !== expectedHash) return;
        } catch {}
        host.removeEventListener('hashchange', onHashChange);
        // Wait a microtask so `state.ts`'s hashchange handler (and any synchronous
        // replaceState + pushState inside `write()`) complete before re-enabling notify.
        host.queueMicrotask(finish);
      };

      const fallbackTimer = host.setTimeout(finish, fallbackMs);
      host.addEventListener('hashchange', onHashChange);
      cancelPendingSuppression = () => {
        host.removeEventListener('hashchange', onHashChange);
        host.clearTimeout(fallbackTimer);
      };

      host.setHash(target);
    } else if (msg.type === 'dither-demo:set-theme' && typeof msg.theme === 'string') {
      host.onTheme?.(msg.theme);
    }
  });
}
