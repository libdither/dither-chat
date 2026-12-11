/**
 * Parent/iframe hash synchronization bridge + route divergence guard for static PR demos
 * (`scripts/static-demo/shim.ts` <-> `scripts/static-demo/wrapper.html`).
 *
 * Kept separate from `shim.ts`'s top-level browser IIFE so unit tests can exercise the exact coalescing,
 * macrotask-suppression, and route-divergence logic without a DOM.
 */

export type HashBridgeOutbound =
  | { type: 'dither-demo:hash'; side: string; hash: string }
  | { type: 'dither-demo:hash-diverged'; side: string; requested: string; actual: string };

interface HashBridgeHost {
  getHash: () => string;
  setHash: (hash: string) => void;
  getHref: () => string;
  hasParent: () => boolean;
  postToParent: (msg: HashBridgeOutbound) => void;
  addEventListener: (type: 'hashchange' | 'popstate' | 'message', fn: (ev: any) => void) => void;
  removeEventListener: (type: 'hashchange' | 'popstate' | 'message', fn: (ev: any) => void) => void;
  history: Pick<History, 'pushState' | 'replaceState'>;
  onTheme?: (theme: string) => void;
  setTimeout: (fn: () => void, ms: number) => any;
  clearTimeout: (id: any) => void;
  queueMicrotask: (fn: () => void) => void;
  fallbackMs?: number;
}

/**
 * Coarse screen identity used to decide whether two panes are on the same page
 * (and therefore safe to mirror clicks/scrolls across). Distinguishes Mail (`?mail=`)
 * from Inbox, while tolerating benign query-param differences within the same view.
 */
export function screenKeyOfHash(raw: string): string {
  const h = (raw || '#/inbox').startsWith('#') ? raw || '#/inbox' : `#${raw}`;
  const qIdx = h.indexOf('?');
  const base = (qIdx >= 0 ? h.slice(0, qIdx) : h).replace(/\/+$/, '') || '#/inbox';
  const query = qIdx >= 0 ? h.slice(qIdx + 1) : '';
  if (base === '#/inbox' && /(?:^|&)mail=/.test(query)) return '#/mail';
  return base;
}

export interface PendingNavSync {
  from: 'before' | 'after';
  to: 'before' | 'after';
  expected: string;
  at: number;
}

/**
 * Decide whether an incoming `dither-demo:hash` message from `from` represents a router
 * fallback/redirect from a recently forwarded hash (divergence) rather than a new user navigation.
 */
export function isDivergentBounce(
  pending: PendingNavSync | null,
  from: 'before' | 'after',
  incomingHash: string,
  otherCurrentHash: string,
  now: number,
  windowMs = 1000,
): boolean {
  if (!pending) return false;
  if (pending.to !== from) return false;
  if (now - pending.at > windowMs) return false;
  if (incomingHash === pending.expected) return false;
  return otherCurrentHash === pending.expected;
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
        const settled = host.getHash();
        lastNotifiedHash = settled;
        // If this side's router redirected an unknown/feature-specific route elsewhere, report it
        // explicitly as a divergence instead of bouncing the sibling pane back.
        if (settled && settled !== expectedHash && host.hasParent()) {
          try {
            host.postToParent({ type: 'dither-demo:hash-diverged', side: sideHint, requested: expectedHash, actual: settled });
          } catch {}
        }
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
