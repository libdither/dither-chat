/**
 * Minimal reactive state, hooks, and helpers for context menus (ContextMenu.tsx renders the panel/sheet lazily).
 * Keeping state/types in a leaf lets startup components wire right-click/long-press without importing ContextMenu UI
 * or menus.tsx into the initial bundle.
 */
import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { phone } from '../phone.ts';
import { toast } from '../state.ts';
import { useLongPress } from './longpress.ts';
import { resolveNavigation, useNavigation, type Navigation } from './navigation.tsx';

export type MenuEntry =
  | {
      kind?: 'item';
      label: string;
      icon?: string;
      /** A key shown at the right (or corner in palette layout). A letter (or Del) also picks the item while the menu is open. */
      hint?: string;
      /** Alternate lowercase keys that also pick the item (e.g. 'del' alongside hint 'D'). */
      altHints?: string[];
      danger?: boolean;
      disabled?: boolean;
      /** A setting that is on: a tick, or a dot when `radio`. */
      checked?: boolean;
      radio?: boolean;
      sub?: MenuEntry[];
      /** Read the visible message when the phone's Select text sheet opens. */
      selectText?: () => string;
      /** Also available to Browse mode when hovering the message's link or file. */
      hoverShortcuts?: boolean;
      /** A dot of this colour (any CSS background) before the label: a mail account's colour. */
      dot?: string;
      /** A second, smaller line under the label (a mail account's state); `warn` colours it and rings the dot. */
      detail?: string;
      warn?: boolean;
      /** A count at the right, such as unread mail. */
      count?: number;
      run?: () => void;
      /** Inline confirmation prompt shown inside the menu; Shift+<hint> or Shift+click runs `forceRun` directly. */
      confirm?: string;
      /** Runs without confirmation when forced (Shift+<hint> or Shift+click). */
      forceRun?: () => void;
      /** Its key for button counts (clicks.ts): a fixed string, never the label, which may hold a name. */
      track?: string;
    }
  | { kind: 'sep' }
  /** A heading over the entries below it; `note`: a plain line about the entry above it instead. */
  | { kind: 'label'; label: string; note?: boolean }
  /** Anything else in a row of its own, such as quick reactions. Not reachable by arrow keys. */
  | { kind: 'row'; render: (close: () => void, sheet: boolean) => ComponentChildren };

export interface PaletteHeadCtx {
  close: () => void;
  searchRef: { current: HTMLInputElement | null };
  setFoot: (text: string) => void;
  returnFocus: () => void;
}

export type MenuItem = Extract<MenuEntry, { label: string; kind?: 'item' }>;

export interface MenuLink {
  url: string;
  shown: string | null;
  expanded: boolean;
  actions: MenuItem[];
}

export interface MenuSpec {
  link?: MenuLink;
  items: MenuEntry[];
  /** 'palette': message actions with quick reactions and a grid of common commands. */
  layout?: 'list' | 'palette';
  /** Top custom block in palette layout (e.g. emoji search and quick reactions). */
  paletteHead?: (ctx: PaletteHeadCtx) => ComponentChildren;
  /** The sheet's header on a phone: what the menu is about. */
  head?: ComponentChildren;
  quick?: ComponentChildren;
  /** Below the items, in the sheet only. */
  foot?: ComponentChildren;
  label?: string;
  /** The area its items' keys count under (clicks.ts), such as "message menu". */
  track?: string;
  /** Where it ends when it opens upward: a menu that does not fit below its point goes above this line (a button's top). */
  flipY?: number;
}

export type MenuResult = MenuSpec | null | Promise<MenuSpec | null>;

/** Groups of items with a line between each; empty groups and stray lines go. */
export function groups(...gs: (MenuEntry | false | null | undefined | '' | 0)[][]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const g of gs) {
    const items = g.filter(Boolean) as MenuEntry[];
    if (!items.length) continue;
    if (out.length) out.push({ kind: 'sep' });
    out.push(...items);
  }
  return out;
}

/** Keep the target's actions by the pointer. The enclosing message has its own shortcuts and reactions. */
export function withMessageActions(items: MenuEntry[], message: MenuEntry[]): MenuEntry[] {
  return message.length ? groups(items, [{ label: 'Message actions', hint: 'M', sub: message, hoverShortcuts: true }]) : items;
}

export function WhyHere({ reasons }: { reasons: string[] }) {
  return (
    <div class="cm-why">
      <span class="cm-why-head">Why it's here</span>
      {reasons.map((r) => (
        <span class="cm-why-line">{r}</span>
      ))}
    </div>
  );
}

export const contextMenu = signal<(MenuSpec & { x: number; y: number; from?: Element; nav?: Navigation }) | null>(null);

let lastAt = { x: 0, y: 0 };
/** Where the last menu opened, for what an item opens in its place (who reacted). */
export const menuPoint = () => new DOMRect(lastAt.x, lastAt.y, 0, 0);

let peeking = false;
let peeked: MenuSpec | null = null;
let peekedAsync: Promise<MenuSpec | null> | null = null;
let openSeq = 0;

/**
 * `from` is the button that opens it, when a button does: a press on that button doesn't count as outside the menu,
 * and opening it again from there closes it, so the button opens and closes its menu like a dropdown.
 */
export function openMenu(at: { x: number; y: number }, spec: MenuResult, from?: EventTarget | null, nav?: Navigation) {
  const scope = nav ?? resolveNavigation(from);
  if (spec && typeof (spec as Promise<MenuSpec | null>).then === 'function') {
    const p = spec as Promise<MenuSpec | null>;
    if (peeking) {
      lastAt = { x: at.x, y: at.y };
      peekedAsync = p;
      return;
    }
    const el = (from ?? undefined) as Element | undefined;
    if (el && contextMenu.value?.from === el) return void closeMenu();
    const seq = ++openSeq;
    void p.then(
      (resolved) => {
        if (seq !== openSeq || !resolved || !resolved.items.length) return;
        lastAt = { x: at.x, y: at.y };
        contextMenu.value = { ...resolved, x: at.x, y: at.y, from: el, nav: scope };
      },
      () => {},
    );
    return;
  }
  const syncSpec = spec as MenuSpec | null;
  if (peeking) {
    if (syncSpec?.items.length) {
      lastAt = { x: at.x, y: at.y };
      peeked = syncSpec;
    }
    return;
  }
  const el = (from ?? undefined) as Element | undefined;
  if (el && contextMenu.value?.from === el) return void closeMenu();
  if (!syncSpec || !syncSpec.items.length) return;
  openSeq++;
  lastAt = { x: at.x, y: at.y };
  contextMenu.value = { ...syncSpec, x: at.x, y: at.y, from: el, nav: scope };
}
export const closeMenu = () => {
  openSeq++;
  contextMenu.value = null;
};

function dispatchMenu(el: Element | null, x: number, y: number): boolean {
  if (!el) return false;
  const fire = (target: Element) =>
    !target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  if (fire(el)) return true;
  const alt = el.closest('.inbox-row, .rail-item')?.querySelector('.conv-row, .inbox-subrow, .rail-btn');
  if (alt && alt !== el) return fire(alt);
  return false;
}

/** Opens the context menu for whatever sits under `(x, y)`, as if right-clicked. */
export function openHoverMenu(el: Element | null, x: number, y: number): boolean {
  const before = contextMenu.value;
  const seqBefore = openSeq;
  const taken = dispatchMenu(el, x, y);
  return (contextMenu.value !== null && contextMenu.value !== before) || (taken && openSeq !== seqBefore);
}

/** Reads the context menu spec for `el` without opening the menu, resolving asynchronously when a menu builder loads lazily. */
export function peekMenuOrAsync(el: Element | null, x: number, y: number): MenuSpec | Promise<MenuSpec | null> | null {
  peeking = true;
  peeked = null;
  peekedAsync = null;
  try {
    dispatchMenu(el, x, y);
    return peeked ?? peekedAsync;
  } finally {
    peeking = false;
    peeked = null;
    peekedAsync = null;
  }
}

/** onContextMenu for anything with a menu. The innermost one wins; Shift+right-click gets the browser's own. */
export function onMenu(build: (nav: Navigation) => MenuResult, nav?: Navigation) {
  return (e: MouseEvent & { menuTaken?: boolean }) => {
    // Something inside answered it already (a reaction pill shows who reacted).
    if (e.shiftKey || e.menuTaken || e.defaultPrevented) return;
    // Android fires contextmenu for a long press as well; the long press opens it there.
    if ((e as PointerEvent).pointerType === 'touch' || phone.value) return void e.preventDefault();
    const scope = nav ?? resolveNavigation(e.currentTarget ?? e.target);
    const spec = build(scope);
    if (!spec) return;
    e.menuTaken = true;
    e.preventDefault();
    openMenu({ x: e.clientX, y: e.clientY }, spec, undefined, scope);
  };
}

/** Right-click and long-press on one element. A hook: call it from the component that renders the element. */
export function useMenu(build: (nav: Navigation) => MenuResult) {
  const nav = useNavigation();
  const press = useLongPress((e) => openMenu({ x: e.clientX, y: e.clientY }, build(nav), undefined, nav));
  return { ...press, onContextMenu: onMenu(build, nav) };
}

/** useMenu for things drawn in a loop: `<Menuable build={…}>{(p) => <button {...p}>…</button>}</Menuable>`. */
export function Menuable({ build, children }: { build: (nav: Navigation) => MenuResult; children: (props: ReturnType<typeof useMenu>) => ComponentChildren }) {
  return <>{children(useMenu(build))}</>;
}

export async function copy(text: string, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast({ kind: 'info', title: what, body: '' }, 1500);
  } catch {
    toast({ kind: 'error', title: 'Could not copy', body: 'The browser refused.' });
  }
}
