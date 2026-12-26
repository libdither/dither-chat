/**
 * Scoped navigation capability (Preact Context + DOM-linked focus scope + WeakMap opener caches).
 *
 * Components consume `useNavigation()` instead of calling the browser's global `go()` directly,
 * so different layouts or side-by-side panes can route clicks, context menus, and keyboard
 * shortcuts to their own destinations without modifying the lists themselves.
 */
import { createContext, type ComponentChildren } from 'preact';
import { useContext, useLayoutEffect, useRef } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { convRouteIn } from '../opening.ts';
import { back, db, go, openRouteHooks, previousRoute, route, type Route } from '../state.ts';

export interface Navigation {
  /** Navigate to a route; `replace` overwrites the current entry when history applies. */
  go(r: Route, replace?: boolean): void;
  /** Return to the previous destination, or `fallback` when opened directly. */
  back(fallback: Route): void;
  /** The route `back()` would land on, when known. */
  previousRoute(): Route | null;
  /** Non-reactive snapshot of the active route in this navigation scope. */
  currentRoute(): Route;
  /** Open a conversation, preserving the scope's current list context when it contains it. */
  openConv(c: P.ConversationView): void;
  /** Open a conversation scrolled to a specific message. */
  openMessage(conversationId: string, messageId: string): void;
  /** Open a person's or identity's profile. */
  openProfile(identityId: string | null | undefined): void;
  /** Open a space's or conversation's About profile page. */
  openAbout(kind: 'space' | 'conversation', id: string): void;
}

const openProfileVia = (nav: Pick<Navigation, 'go'>, id: string | null | undefined) => {
  if (!id) return;
  const p = db.identities.get(id)?.personId;
  nav.go(p ? { view: 'profile', person: p } : { view: 'profile', identity: id });
};

const openAboutVia = (nav: Pick<Navigation, 'go'>, kind: 'space' | 'conversation', id: string) =>
  nav.go(kind === 'space' ? { view: 'profile', space: id } : { view: 'profile', conv: id });

const messageRouteIn = (r: Route, conv: string, msg: string): Route =>
  r.view === 'search' ? { view: 'search', q: r.q, conv, msg } : { view: 'inbox', conv, msg };

/** Default navigation backed by the browser URL hash and global history stack. */
export const browserNavigation: Navigation = {
  go: (r, replace) => go(r, replace),
  back: (fallback) => back(fallback),
  previousRoute: () => previousRoute(),
  currentRoute: () => route.peek(),
  openConv: (c) => go(convRouteIn(c, route.peek())),
  openMessage: (conv, msg) => {
    go(messageRouteIn(route.peek(), conv, msg));
    const next = route.peek();
    for (const h of openRouteHooks) h(next);
  },
  openProfile: (id) => openProfileVia(browserNavigation, id),
  openAbout: (kind, id) => openAboutVia(browserNavigation, kind, id),
};

/**
 * Derive a composed `Navigation` from `base` (defaults to `browserNavigation`).
 * When `go` is overridden, unspecified helpers (`openConv`, `openMessage`, `openProfile`,
 * `openAbout`, `back`) route through the new `go` and `currentRoute` rather than leaking to `base`.
 */
export function createNavigation(overrides: Partial<Navigation>, base: Navigation = browserNavigation): Navigation {
  const customGo = !!overrides.go;
  const nav: Navigation = {
    go: overrides.go ?? ((r, replace) => base.go(r, replace)),
    back: overrides.back ?? (customGo ? (fallback) => nav.go(fallback, true) : (fallback) => base.back(fallback)),
    previousRoute: overrides.previousRoute ?? (customGo ? () => null : () => base.previousRoute()),
    currentRoute: overrides.currentRoute ?? (() => base.currentRoute()),
    openConv: overrides.openConv ?? (customGo ? (c) => nav.go(convRouteIn(c, nav.currentRoute())) : (c) => base.openConv(c)),
    openMessage: overrides.openMessage ?? (customGo ? (conv, msg) => nav.go(messageRouteIn(nav.currentRoute(), conv, msg)) : (conv, msg) => base.openMessage(conv, msg)),
    openProfile: overrides.openProfile ?? (customGo ? (id) => openProfileVia(nav, id) : (id) => base.openProfile(id)),
    openAbout: overrides.openAbout ?? (customGo ? (kind, id) => openAboutVia(nav, kind, id) : (kind, id) => base.openAbout(kind, id)),
  };
  return nav;
}

const NavigationContext = createContext<Navigation>(browserNavigation);

export function NavigationProvider({ value, children }: { value: Navigation; children?: ComponentChildren }) {
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

export const useNavigation = (): Navigation => useContext(NavigationContext);

// ------------------------------------------------------------------ focused scope resolution

const SCOPE_ATTR = 'data-nav-scope';
const OVERLAY_SEL = '.ctx-menu, .palette-wrap, .modal, .sheet';
const scopeNodes = new WeakMap<Element, Navigation>();
let activeScopeEl: Element | null = null;
let scopeCount = 0;

function scopeElementOf(target: EventTarget | null | undefined): Element | null {
  if (!target || typeof (target as Element).closest !== 'function') return null;
  const el = (target as Element).closest(`[${SCOPE_ATTR}]`);
  return el && scopeNodes.has(el) ? el : null;
}

const trackScope = (e: Event) => {
  const el = scopeElementOf(e.target);
  if (el) activeScopeEl = el;
  else if (typeof (e.target as Element | null)?.closest === 'function' && !(e.target as Element).closest(OVERLAY_SEL)) {
    activeScopeEl = null;
  }
};

/**
 * Bind a DOM container element to a `Navigation` capability so global keyboard shortcuts
 * (Ctrl+K, Ctrl+F, G+letter, N) and root-mounted overlays resolve against the focused pane.
 */
function useNavigationScope(ref: { current: Element | null }, nav: Navigation) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.setAttribute(SCOPE_ATTR, '');
    scopeNodes.set(el, nav);
    if (scopeCount++ === 0 && typeof document !== 'undefined') {
      document.addEventListener('focusin', trackScope, true);
      document.addEventListener('pointerdown', trackScope, true);
    }
    return () => {
      if (--scopeCount === 0 && typeof document !== 'undefined') {
        document.removeEventListener('focusin', trackScope, true);
        document.removeEventListener('pointerdown', trackScope, true);
      }
      if (scopeNodes.get(el) === nav) {
        scopeNodes.delete(el);
        el.removeAttribute(SCOPE_ATTR);
      }
      if (activeScopeEl === el) activeScopeEl = null;
    };
  }, [ref, nav]);
}

/** Provides `value` to descendants via Preact Context and registers its DOM root as a focusable navigation scope. */
export function NavigationScope({ value, class: className, children }: { value: Navigation; class?: string; children?: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  useNavigationScope(ref, value);
  return (
    <div ref={ref} class={className}>
      <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>
    </div>
  );
}

/** Element of the currently focused navigation scope (when inside a `NavigationScope`), else `null`. */
export function resolveScopeRoot(target?: EventTarget | null): Element | null {
  return (
    scopeElementOf(target) ??
    (typeof document !== 'undefined' ? scopeElementOf(document.activeElement) : null) ??
    (activeScopeEl?.isConnected && scopeNodes.has(activeScopeEl) ? activeScopeEl : null)
  );
}

/** Nearest enclosing navigation scope for `target`, falling back to active focus, last interacted scope, or `browserNavigation`. */
export function resolveNavigation(target?: EventTarget | null): Navigation {
  const el = resolveScopeRoot(target);
  return (el && scopeNodes.get(el)) || browserNavigation;
}

// ------------------------------------------------------------------ scoped handler caches

const scopedCaches = new WeakMap<Navigation, Map<string, Function>>();

function cachedHandler<F extends Function>(nav: Navigation, key: string, open: F, max: number): F {
  let map = scopedCaches.get(nav);
  if (!map) scopedCaches.set(nav, (map = new Map()));
  let f = map.get(key) as F | undefined;
  if (!f) {
    if (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, (f = open));
  }
  return f;
}

/**
 * One stable click handler per `(nav, key)`, bounded per scope so memoized rows keep identical
 * `onClick` references within a pane without colliding across panes or retaining discarded scopes.
 */
export const scopedOpener = (nav: Navigation, key: string, open: () => void): (() => void) => cachedHandler(nav, key, open, 1000);

/** One stable conversation opener per `(nav, key)` for memoized channel and thread trees. */
export const scopedTreeOpener = (nav: Navigation, key: string, open: (c: P.ConversationView) => void): ((c: P.ConversationView) => void) =>
  cachedHandler(nav, `tree:${key}`, open, 1000);
