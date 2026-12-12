/**
 * Sort modes and the Organize view (docs/organize.md): pick how the rail and the lists sort, freeze an
 * automatic order into your own, and rearrange many servers at once (OrganizeServers.tsx, a chunk of its own).
 */
import type { SortMode, SortScope } from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { arrange, beforeOrderChange, freezeOrder, organizing, resort, setInteracting, setQuietShelf, setSort, snapshot, SORT_LABELS, sortOf, startArrange } from '../arrange.ts';
import { quietShelfOn } from '../quiet.ts';
import { whenIdle } from '../slices.ts';
import { askConfirm } from '../confirm.ts';
import { rev, toast } from '../state.ts';
import { resetUsage } from '../usage.ts';
import { contextMenu, openMenu, type MenuEntry } from './ContextMenu.tsx';
import { drag } from './dnd.tsx';
import { lazyPane } from './LazyPane.tsx';

// ------------------------------------------------------------------ when the order may change

let pointerOnList = false;
let touchedAt = 0;
let listening = false;
const LISTS = '.rail, .sidebar .side-scroll';
/** Moving through a list by keyboard; a button merely left focused by a click does not count. */
const keyboardIn = () => {
  const el = document.activeElement;
  return !!el?.closest(LISTS) && el.matches(':focus-visible');
};
/** Starts measuring and sorting, and tells the sorter what counts as "in use". Idempotent. */
export function startOrganize() {
  if (typeof window === 'undefined') return;
  startArrange();
  if (listening) return;
  listening = true;
  document.addEventListener('pointerover', (e) => (pointerOnList = !!(e.target as Element)?.closest?.(LISTS)), { passive: true });
  // Out of the window altogether.
  document.addEventListener('pointerout', (e) => !e.relatedTarget && (pointerOnList = false), { passive: true });
  window.addEventListener('blur', () => (pointerOnList = false));
  document.addEventListener('touchstart', (e) => (e.target as Element)?.closest?.(LISTS) && (touchedAt = Date.now()), { passive: true, capture: true });
  setInteracting(() => !!drag.value || !!contextMenu.value || pointerOnList || Date.now() - touchedAt < 4000 || keyboardIn());
}

/** Where each row is, from the top of the list's content. */
function rowTops(box: HTMLElement, sel: string) {
  const origin = box.getBoundingClientRect().top - box.scrollTop;
  const id = (x: HTMLElement) => `${x.dataset.dndKey ?? x.dataset.row ?? x.dataset.rowKey}|${x.dataset.dndFolder ?? ''}`;
  return new Map([...box.querySelectorAll<HTMLElement>(sel)].map((x) => [id(x), { el: x, top: x.getBoundingClientRect().top - origin }]));
}

/**
 * Moves animate: each row slides from where it was when the order changed. Rows are `sel`, keyed by their data.
 * Baseline row positions are captured outside render — lazily on mount, re-captured on ResizeObserver / window
 * resize, and captured synchronously right before `resort` / `resortInbox` bumps `version` (`beforeOrderChange`) —
 * so rows never animate from stale coordinates after a resize or reflow.
 */
export function useFlip(ref: { current: HTMLElement | null }, version: number, sel = '[data-dnd-key]') {
  const seen = useRef(version);
  const lastTops = useRef<Map<string, number> | null>(null);
  const selRef = useRef(sel);
  selRef.current = sel;
  useEffect(() => {
    const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const capture = () => {
      if (reduced()) return;
      const box = ref.current;
      if (!box) return;
      const tops = new Map<string, number>();
      for (const [k, { top }] of rowTops(box, selRef.current)) tops.set(k, top);
      lastTops.current = tops;
    };
    let cancelIdle: (() => void) | null = null;
    const schedule = () => {
      cancelIdle?.();
      cancelIdle = whenIdle(() => {
        cancelIdle = null;
        capture();
      });
    };
    beforeOrderChange.add(capture);
    schedule();
    const box = ref.current;
    const ro = box && typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    if (ro && box) ro.observe(box);
    const onResize = () => schedule();
    if (typeof window !== 'undefined') window.addEventListener('resize', onResize);
    return () => {
      beforeOrderChange.delete(capture);
      cancelIdle?.();
      ro?.disconnect();
      if (typeof window !== 'undefined') window.removeEventListener('resize', onResize);
    };
  }, [sel]);
  useLayoutEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    const was = lastTops.current;
    lastTops.current = null;
    const box = ref.current;
    if (!box || !was || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)) return;
    const nextTops = new Map<string, number>();
    for (const [key, { el, top }] of rowTops(box, sel)) {
      nextTops.set(key, top);
      const from = was.get(key);
      if (from === undefined || Math.abs(from - top) < 1) continue;
      el.animate([{ transform: `translateY(${from - top}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
    lastTops.current = nextTops;
  }, [version, sel]);
}

// ------------------------------------------------------------------ the sort menu

export const MODES: Record<SortScope, SortMode[]> = { rail: ['manual', 'smart', 'recent', 'az'], people: ['recent', 'smart', 'az'] };
export const HELP: Record<SortMode, string> = {
  manual: 'Your order',
  smart: 'Time you spend',
  recent: 'Latest message first',
  az: 'By name',
};

export function sortEntries(scope: SortScope): MenuEntry[] {
  const mode = sortOf(scope);
  return [
    { kind: 'label', label: scope === 'rail' ? 'Order servers by' : 'Order by' },
    ...MODES[scope].map((m): MenuEntry => ({ label: m === 'manual' || m === 'smart' ? `${SORT_LABELS[m]} (${HELP[m].toLowerCase()})` : SORT_LABELS[m], radio: true, checked: mode === m, run: () => setSort(scope, m) })),
    { kind: 'sep' },
    scope === 'rail' && { label: 'Freeze This Order', icon: 'lock', disabled: mode === 'manual', run: () => freezeOrder() },
    mode === 'smart' && { label: 'Sort Again Now', icon: 'refresh', run: () => resort('asked') },
    scope === 'rail' && { label: 'Quiet Servers on a Shelf', checked: quietShelfOn(), run: () => setQuietShelf(!quietShelfOn()) },
    { label: 'Organize Servers…', icon: 'layers', run: () => (organizing.value = true) },
    {
      label: 'Reset Usage History…',
      icon: 'trash',
      danger: true,
      run: () => {
        void askConfirm({
          title: 'Reset usage history?',
          body: 'Forget how much you used each place, on every device? Smart order starts over from recent activity.',
          confirmLabel: 'Reset history',
          danger: true,
        }).then((ok) => {
          if (!ok) return;
          resetUsage()
            .then(() => (resort('asked'), toast({ kind: 'info', title: 'Usage history cleared', body: 'Smart order starts over.' })))
            .catch((e) => toast({ kind: 'error', title: 'Could not reset', body: e.message }));
        });
      },
    },
  ].filter(Boolean) as MenuEntry[];
}

export function SortIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 6h11M3 12h7M3 18h4" />
      <path d="M18 4v16M15 17l3 3 3-3" />
    </svg>
  );
}

/** A small button that opens the sort menu; it says which order is on. */
export function SortButton({ scope, class: cls }: { scope: SortScope; class?: string }) {
  const mode = sortOf(scope);
  const label = `Order: ${SORT_LABELS[mode]}. Click to change`;
  return (
    <button
      class={`icon-btn small sort-btn ${mode !== MODES[scope][0] ? 'on' : ''} ${cls ?? ''}`}
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openMenu({ x: r.left, y: r.bottom + 4 }, { items: sortEntries(scope), label: 'Order', head: <div class="cm-sheet-title">Order</div> }, e.currentTarget);
      }}
    >
      <SortIcon size={15} />
    </button>
  );
}

// ------------------------------------------------------------------ the Organize view

const Organize = lazyPane(() => import('./OrganizeServers.tsx').then((m) => m.Organize), 'Organize', { layer: true });

export function OrganizeView() {
  rev.value;
  snapshot.value;
  arrange.value;
  if (!organizing.value) return null;
  return <Organize onClose={() => (organizing.value = false)} />;
}
