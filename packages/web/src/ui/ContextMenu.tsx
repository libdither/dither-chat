/**
 * Right-click menus, one component for all of them (docs/menus.md). On a desktop it opens at the pointer, stays
 * inside the window, has submenus and works from the keyboard; Shift+right-click is left to the browser. On a
 * phone the same items open as a bottom sheet, from a long press.
 */
import './ContextMenu.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { phone, useLayer } from '../phone.ts';
import { rev, route } from '../state.ts';
import { countKey } from '../clicklog.ts';
import { fullKey, pageOf } from '../clicks.ts';
import { isBackquote, menuKeyName } from '../hoverkeys.ts';
import { Icon } from './icons.tsx';
import { Sheet } from './Sheet.tsx';
import {
  closeMenu,
  contextMenu,
  type MenuEntry,
  type MenuSpec,
  type PaletteHeadCtx,
} from './menuState.tsx';

type Item = Extract<MenuEntry, { label: string; kind?: 'item' }>;

/** An item's label, with its second line when it has one. */
const Label = ({ e }: { e: Item }) =>
  e.detail ? (
    <span class="cm-text cm-two">
      <span class="cm-text">{e.label}</span>
      <span class={`cm-detail ${e.warn ? 'warn' : ''}`}>{e.detail}</span>
    </span>
  ) : (
    <span class="cm-text">{e.label}</span>
  );

const isItem = (e: MenuEntry): e is Item => !e.kind || e.kind === 'item';
const selectable = (e: MenuEntry) => isItem(e) && !e.disabled;

// ------------------------------------------------------------------ desktop

const PAD = 8;

/** Where a box of this size goes: at the point, flipped or pushed back inside the window. */
function place(x: number, y: number, w: number, h: number, vw: number, vh: number, flipX?: number, flipY?: number): { left: number; top: number } {
  let left = x;
  if (left + w > vw - PAD) left = flipX !== undefined ? flipX - w : x - w;
  left = Math.max(PAD, Math.min(left, vw - w - PAD));
  const top = Math.max(PAD, Math.min(flipY !== undefined && y + h > vh - PAD ? flipY - h : y, vh - h - PAD));
  return { left, top };
}

const matchesKey = (x: MenuEntry, name: string): x is Item =>
  selectable(x) && ((x as Item).hint?.toLowerCase() === name || !!(x as Item).altHints?.includes(name));

function Panel({
  items,
  x,
  y,
  flipX,
  flipY,
  depth,
  onClose,
  onBack,
  autoFocus,
  track,
  layout = 'list',
  paletteHead,
}: {
  items: MenuEntry[];
  x: number;
  y: number;
  flipX?: number;
  flipY?: number;
  depth: number;
  onClose: () => void;
  onBack?: () => void;
  autoFocus: 'first' | 'none';
  track?: string;
  layout?: 'list' | 'palette';
  paletteHead?: (ctx: PaletteHeadCtx) => ComponentChildren;
}) {
  const palette = layout === 'palette' && depth === 0;
  const box = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [active, setActive] = useState(autoFocus === 'first' ? items.findIndex(selectable) : -1);
  const [open, setOpen] = useState<{ index: number; x: number; y: number; flipX: number; focus: 'first' | 'none' } | null>(null);
  const [confirmIdx, setConfirmIdx] = useState<number | null>(null);
  const [footHover, setFootHover] = useState('');
  const [placed, setPlaced] = useState(false);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hovered = useRef(-1);
  const rowAt = (i: number) => box.current?.querySelector<HTMLElement>(`[data-i="${i}"]`);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // Its size without the opening animation's scale: measured mid-animation, a tall menu came out a few pixels
    // short and hung past the window's edge.
    const put = () => {
      const p = place(x, y, el.offsetWidth, el.offsetHeight, innerWidth, innerHeight, flipX, flipY);
      el.style.left = `${p.left}px`;
      el.style.top = `${p.top}px`;
    };
    put();
    el.classList.remove('cm-unplaced');
    setPlaced(true);
    el.focus({ preventScroll: true });
    if (autoFocus === 'first') rowAt(active)?.scrollIntoView({ block: 'nearest' });
    // A row that fills in after it opens (a message's loudness, fetched) makes it taller: placed again, so it stays
    // inside the window.
    // Only when it would hang past an edge: moved under the pointer otherwise, a right-click's release could land on it.
    const past = () => {
      const r = el.getBoundingClientRect();
      if (r.bottom > innerHeight || r.right > innerWidth) put();
    };
    const grown = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(past);
    grown?.observe(el);
    return () => grown?.disconnect();
  }, [x, y]);
  useEffect(() => () => clearTimeout(hover.current), []);

  useLayoutEffect(() => {
    if (confirmIdx !== null) box.current?.querySelector('.cm-confirm')?.scrollIntoView({ block: 'nearest' });
  }, [confirmIdx]);

  const highlight = (i: number) => {
    clearTimeout(hover.current);
    hovered.current = -1;
    setFootHover('');
    setActive(i);
    rowAt(i)?.scrollIntoView({ block: 'nearest' });
  };
  const openSub = (i: number, focus: 'first' | 'none') => {
    const row = rowAt(i);
    if (!row) return;
    // A letter can open a submenu from a row that was out of view.
    if (focus === 'first') highlight(i);
    const r = row.getBoundingClientRect();
    setOpen({ index: i, x: r.right - 2, y: r.top - 6, flipX: r.left + 2, focus });
  };
  // Scrolling a keyboard selection under a stationary pointer fires mouseenter. Wait for actual
  // movement before giving the pointer control again, including the timer that opens submenus.
  const hoverRow = (i: number, e: Item, tip = '') => ({
    onPointerMove: () => {
      if (hovered.current === i) return;
      hovered.current = i;
      setActive(i);
      setFootHover(tip);
      clearTimeout(hover.current);
      if (open && open.index !== i) setOpen(null);
      if (e.sub && !e.disabled) hover.current = setTimeout(() => openSub(i, 'none'), 120);
    },
    onPointerLeave: () => {
      hovered.current = -1;
      clearTimeout(hover.current);
      setFootHover('');
    },
  });
  const activate = (i: number, force = false) => {
    const e = items[i];
    if (!e || !isItem(e) || e.disabled) return;
    if (e.sub) return openSub(i, 'first');
    if (force && e.forceRun) {
      onClose();
      e.forceRun();
      return;
    }
    if (!force && e.confirm) {
      setConfirmIdx(i);
      return;
    }
    onClose();
    e.run?.();
  };
  const move = (d: 1 | -1) => {
    const n = items.length;
    for (let k = 1; k <= n; k++) {
      const j = (((active < 0 ? (d > 0 ? -1 : 0) : active) + d * k) % n + n) % n;
      if (selectable(items[j])) return highlight(j);
    }
  };
  const key = (e: KeyboardEvent) => {
    if (open) return; // the submenu has it
    // While the palette's emoji search input has focus, let it handle its own keys.
    if ((e.target as Element | null)?.closest('input, textarea')) return;
    const stop = () => (e.preventDefault(), e.stopPropagation());

    if (confirmIdx !== null) {
      const ci = items[confirmIdx];
      if (!ci || !isItem(ci)) return setConfirmIdx(null);
      if (e.key === 'Escape') {
        stop();
        setConfirmIdx(null);
        box.current?.focus({ preventScroll: true });
        return;
      }
      if (e.key === 'Enter') {
        stop();
        onClose();
        (ci.forceRun ?? ci.run)?.();
        return;
      }
      const cname = menuKeyName(e.key);
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && cname && matchesKey(ci, cname)) {
        stop();
        onClose();
        (ci.forceRun ?? ci.run)?.();
        return;
      }
      return stop();
    }

    if (e.key === 'ArrowDown') return stop(), move(1);
    if (e.key === 'ArrowUp') return stop(), move(-1);
    if (e.key === 'Home') return stop(), highlight(items.findIndex(selectable));
    if (e.key === 'End') return stop(), highlight(items.length - 1 - [...items].reverse().findIndex(selectable));
    if (e.key === 'Enter' || e.key === ' ') return stop(), activate(active, e.shiftKey);
    if (e.key === 'ArrowRight') {
      const it = items[active];
      if (it && isItem(it) && it.sub && !it.disabled) return stop(), openSub(active, 'first');
      if (palette) return stop(), move(1);
      return stop();
    }
    if (e.key === 'ArrowLeft') {
      if (onBack) return stop(), onBack();
      if (palette) return stop(), move(-1);
      return;
    }
    if (e.key === 'Escape') return stop(), (onBack ?? onClose)();
    if (e.key === 'Tab') return stop(), onClose();
    if (isBackquote(e.key, e.code) && !e.shiftKey && !e.altKey && !e.metaKey) return stop(), onClose();

    const name = menuKeyName(e.key);
    if (name && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.shiftKey) {
        const fi = items.findIndex((x) => matchesKey(x, name) && !!(x as Item).forceRun);
        if (fi >= 0) {
          const it = items[fi] as Item;
          if (it.track) countKey(`${fullKey(it.track, track ?? null, pageOf(route.value))} (key Shift+${it.hint ?? name.toUpperCase()})`);
          return stop(), activate(fi, true);
        }
        return;
      }
      if (palette && name === 's' && searchRef.current) {
        countKey(`${fullKey('emoji search', track ?? null, pageOf(route.value))} (key S)`);
        stop();
        searchRef.current.focus();
        return;
      }
      const i = items.findIndex((x) => matchesKey(x, name));
      if (i >= 0) {
        const it = items[i] as Item;
        if (it.track) countKey(`${fullKey(it.track, track ?? null, pageOf(route.value))} (key ${it.hint ?? name.toUpperCase()})`);
        return stop(), activate(i, false);
      }
      if (palette && name === 'a') {
        const more = box.current?.querySelector<HTMLButtonElement>('.cm-emoji-more');
        if (more) {
          countKey(`${fullKey('add reaction (other)', track ?? null, pageOf(route.value))} (key A)`);
          return stop(), more.click();
        }
      }
      if (/^[1-9]$/.test(name)) {
        const quick = box.current?.querySelector<HTMLButtonElement>(`.cm-quick button[data-key="${name}"]`);
        if (quick) {
          countKey(`${fullKey('quick reaction', track ?? null, pageOf(route.value))} (key ${name})`);
          return stop(), quick.click();
        }
        if (depth > 0) {
          let seen = 0;
          const idx = items.findIndex((x) => selectable(x) && ++seen === Number(name));
          if (idx >= 0) {
            const it = items[idx] as Item;
            if (it.track) countKey(`${fullKey(it.track, track ?? null, pageOf(route.value))} (key ${name})`);
            return stop(), activate(idx, false);
          }
        }
      }
    }
  };
  const sub = open ? items[open.index] : null;
  const confirmItem = confirmIdx !== null && isItem(items[confirmIdx]) ? (items[confirmIdx] as Item) : null;
  const activeItem = active >= 0 && isItem(items[active]) ? (items[active] as Item) : null;
  const hasForceDelete = items.some((x) => isItem(x) && !!x.forceRun);
  const footDefault = paletteHead
    ? hasForceDelete
      ? 'S search emoji · Shift+D force delete'
      : 'S search emoji'
    : hasForceDelete
      ? 'Shift+D force delete'
      : '';
  let subSeq = 0;
  return (
    <>
      <div
        class={`cm ${depth ? 'cm-sub' : ''} ${palette ? 'cm-palette' : ''} ${placed ? '' : 'cm-unplaced'}`}
        ref={box}
        role="menu"
        tabIndex={-1}
        onKeyDown={key}
        onContextMenu={(e) => e.preventDefault()}
      >
        {palette && paletteHead && (
          <div class="cm-row cm-palette-head">
            {paletteHead({
              close: onClose,
              searchRef,
              setFoot: setFootHover,
              returnFocus: () => box.current?.focus({ preventScroll: true }),
            })}
          </div>
        )}
        <div class={palette ? 'cm-grid' : 'cm-list'}>
          {items.map((e, i) => {
            if (e.kind === 'sep') return <div class="cm-sep" role="separator" />;
            if (e.kind === 'label') return <div class={`cm-label ${e.note ? 'note' : ''}`}>{e.label}</div>;
            if (e.kind === 'row') return <div class="cm-row">{e.render(onClose, false)}</div>;
            if (palette) {
              const tip = e.confirm
                ? `${e.label} (${e.hint ?? 'D'}) · Shift+${e.hint ?? 'D'} force`
                : e.hint
                  ? `${e.label} (${e.hint})`
                  : e.label;
              return (
                <button
                  data-i={i}
                  data-track={e.track}
                  class={`cm-item cm-tile ${e.danger ? 'danger' : ''} ${e.checked ? 'checked' : ''} ${i === active ? 'active' : ''}`}
                  role={e.checked !== undefined ? (e.radio ? 'menuitemradio' : 'menuitemcheckbox') : 'menuitem'}
                  aria-checked={e.checked}
                  aria-haspopup={e.sub ? 'menu' : undefined}
                  aria-expanded={e.sub ? open?.index === i : undefined}
                  disabled={e.disabled}
                  tabIndex={-1}
                  title={tip}
                  {...hoverRow(i, e, tip)}
                  onClick={(ev) => activate(i, ev.shiftKey)}
                >
                  {e.hint && <kbd class="cm-hint">{e.hint}</kbd>}
                  {e.sub && <Icon name="chevronRight" size={11} class="cm-tile-sub" />}
                  <span class="cm-tile-ic">
                    {e.checked !== undefined ? (
                      <span class={`cm-check ${e.radio ? 'radio' : ''} ${e.checked ? 'on' : ''}`} aria-hidden="true">
                        {!e.radio && e.checked && <Icon name="check" size={12} />}
                      </span>
                    ) : (
                      <Icon name={e.icon ?? (e.sub ? 'chevronRight' : 'more')} size={16} class="cm-icon" />
                    )}
                  </span>
                  <span class="cm-text">{e.label}</span>
                </button>
              );
            }
            const subKey = depth > 0 && !e.disabled && ++subSeq <= 9 && !e.hint ? String(subSeq) : undefined;
            return (
              <button
                data-i={i}
                data-track={e.track}
                data-sub-key={subKey}
                class={`cm-item ${e.danger ? 'danger' : ''} ${i === active ? 'active' : ''}`}
                role={e.checked !== undefined ? (e.radio ? 'menuitemradio' : 'menuitemcheckbox') : 'menuitem'}
                aria-checked={e.checked}
                aria-haspopup={e.sub ? 'menu' : undefined}
                aria-expanded={e.sub ? open?.index === i : undefined}
                disabled={e.disabled}
                tabIndex={-1}
                {...hoverRow(i, e)}
                onClick={(ev) => activate(i, ev.shiftKey)}
              >
                {e.dot && <span class={`cm-dot ${e.warn ? 'warn' : ''}`} style={{ background: e.dot }} aria-hidden="true" />}
                {e.icon && e.checked === undefined && !e.sub && <Icon name={e.icon} size={15} class="cm-icon" />}
                <Label e={e} />
                {!!e.count && <span class="cm-count">{e.count}</span>}
                {e.hint && <kbd class="cm-hint">{e.hint}</kbd>}
                {e.checked !== undefined && <span class={`cm-check ${e.radio ? 'radio' : ''} ${e.checked ? 'on' : ''}`} aria-hidden="true">{!e.radio && e.checked && <Icon name="check" size={13} />}</span>}
                {e.sub && <Icon name="chevronRight" size={14} class="cm-icon cm-sub-chev" />}
              </button>
            );
          })}
        </div>
        {confirmItem ? (
          <div class="cm-foot cm-confirm" role="alertdialog" aria-label={confirmItem.confirm}>
            <span class="cm-confirm-msg">{confirmItem.confirm}</span>
            <div class="cm-confirm-btns">
              <button
                type="button"
                class="cm-confirm-cancel"
                onClick={() => {
                  setConfirmIdx(null);
                  box.current?.focus({ preventScroll: true });
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                class="cm-confirm-go"
                onClick={() => {
                  onClose();
                  (confirmItem.forceRun ?? confirmItem.run)?.();
                }}
              >
                Delete
              </button>
            </div>
          </div>
        ) : palette ? (
          <div class="cm-foot">
            <span class="cm-foot-text">{footHover || activeItem?.label || footDefault}</span>
            <span class="cm-foot-esc">Esc</span>
          </div>
        ) : null}
      </div>
      {open && sub && isItem(sub) && sub.sub && (
        <Panel
          key={open.index}
          items={sub.sub}
          x={open.x}
          y={open.y}
          flipX={open.flipX}
          depth={depth + 1}
          autoFocus={open.focus}
          track={track}
          onClose={onClose}
          onBack={() => {
            setOpen(null);
            box.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

function DesktopMenu({ spec, onClose }: { spec: MenuSpec & { x: number; y: number; from?: Element }; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useLayer(onClose, root);
  // Capture before Panel's useLayoutEffect moves focus onto the menu itself.
  const before = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  useEffect(() => {
    // A press on the button that opened it is left to that button's click, which closes it (openMenu).
    const outside = (e: Event) =>
      root.current && !root.current.contains(e.target as Node) && !(e.type === 'pointerdown' && spec.from?.contains(e.target as Node)) && onClose();
    const gone = () => onClose();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('wheel', outside, { capture: true, passive: true });
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', gone);
    window.addEventListener('blur', gone);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('wheel', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', gone);
      window.removeEventListener('blur', gone);
      const now = document.activeElement;
      const prev = before.current;
      if (prev?.isConnected && (!now || now === document.body || now.closest('.cm-root') !== null)) prev.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div class="cm-root" data-overlay="" ref={root} aria-label={spec.label} data-track-area={spec.track}>
      <Panel items={spec.items} x={spec.x} y={spec.y} flipY={spec.flipY} depth={0} onClose={onClose} autoFocus="none" track={spec.track} layout={spec.layout} paletteHead={spec.paletteHead} />
    </div>
  );
}

// ------------------------------------------------------------------ phone

function SheetMenu({ spec, onClose }: { spec: MenuSpec; onClose: () => void }) {
  const [stack, setStack] = useState<{ title: string; items: MenuEntry[] }[]>([]);
  const top = stack[stack.length - 1];
  const items = top?.items ?? spec.items;
  return (
    <Sheet onClose={onClose} label={spec.label ?? 'Menu'} class="cm-sheet">
      <div key={stack.length} class="cm-sheet-scroll">
        {top ? (
          <button class="cm-sheet-back" onClick={() => setStack(stack.slice(0, -1))}>
            <Icon name="back" size={18} /> {top.title}
          </button>
        ) : (
          spec.head
        )}
        <div class="sheet-actions" role="menu" data-track-area={spec.track}>
          {items.map((e) => {
            if (e.kind === 'sep') return <div class="cm-sep" role="separator" />;
            // A heading that only repeats the menu's name: the sheet's own title says it already.
            if (e.kind === 'label') return spec.head && !top && !e.note && e.label === spec.label ? null : <div class={`cm-label ${e.note ? 'note' : ''}`}>{e.label}</div>;
            if (e.kind === 'row') return e.render(onClose, true);
            return (
              <button
                data-track={e.track}
                class={`sheet-action ${e.danger ? 'danger' : ''}`}
                role="menuitem"
                aria-checked={e.checked}
                disabled={e.disabled}
                onClick={() => {
                  if (e.sub) return setStack([...stack, { title: e.label, items: e.sub }]);
                  onClose();
                  e.run?.();
                }}
              >
                <Icon name={e.sub ? 'chevronRight' : e.checked ? 'check' : (e.icon ?? 'chevronRight')} size={20} class={e.checked === false || (!e.icon && !e.sub && !e.checked) ? 'cm-blank' : ''} />
                {e.dot && <span class={`cm-dot ${e.warn ? 'warn' : ''}`} style={{ background: e.dot }} aria-hidden="true" />}
                <Label e={e} />
                {!!e.count && <span class="cm-count">{e.count}</span>}
              </button>
            );
          })}
        </div>
        {!top && spec.foot}
      </div>
    </Sheet>
  );
}

/** Mounted once at the app root. */
export function ContextMenuLayer() {
  // Rows draw from `db` (a menu's level, who is in it): an open menu follows it.
  rev.value;
  const m = contextMenu.value;
  if (!m) return null;
  // A new menu replaces the old one outright, so its position and focus start over.
  const key = `${m.x},${m.y},${m.items.length}`;
  return phone.value ? <SheetMenu key={key} spec={m} onClose={closeMenu} /> : <DesktopMenu key={key} spec={m} onClose={closeMenu} />;
}
