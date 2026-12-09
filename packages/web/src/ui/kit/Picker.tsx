/**
 * Universal drag-and-click dropdown (`UI_DESIGN_PRINCIPLES.md`, "Design Library").
 *
 * - Click / tap: opens an anchored flat popover on desktop or a bottom `Sheet` on phone.
 * - Horizontal drag on the trigger (`scrub`, default true): scrubs smoothly through options live with an inline
 *   prev / current / next HUD and a 2px bottom progress rail (mouse and touch; `touch-action: pan-y` keeps phone
 *   vertical scrolling intact).
 * - Vertical pull-down drag on desktop: opens the popover immediately under the pointer so moving over an option and
 *   releasing selects it in one stroke.
 */
import { createPortal, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { phone, useOverlay } from '../../phone.ts';
import { Icon } from '../icons.tsx';
import { Sheet } from '../Sheet.tsx';
import { clampPopover, classifyDrag, stepIndexWithWrap, typeAheadMatch, type DragKind, type PickerOption, type PopoverRect } from './scrub.ts';
import './kit.css';

export type { PickerOption };

/** Ensures opening one Picker immediately closes any other open Picker popover/sheet. */
let activePickerClose: (() => void) | null = null;
let nextPickerListId = 0;

export interface PickerProps<T> {
  value: T;
  options: readonly PickerOption<T>[];
  /** Called on commit or scrub; `wrapDelta` is non-zero when a `wrap` scrub/arrow step crossed the end boundary. */
  onChange: (value: T, wrapDelta?: number) => void;
  /** Shown when `value` matches no option (e.g. action pickers like `+ Add ending…`). */
  placeholder?: string;
  /** Enable horizontal scrub-drag directly on the trigger (default true). */
  scrub?: boolean;
  /** Wrap around at the ends while scrubbing (e.g. hours 23 -> 00). */
  wrap?: boolean;
  /** Horizontal drag pixels per step (default 26). */
  stepPx?: number;
  /** Render options in a compact N-column grid (e.g. 6 for hours, 4 for minutes, 7 for days). */
  columns?: number;
  /** `'box'` (hairline bordered, settings/forms) or `'line'` (bottom-lined, inline `.mc-field` shelves). */
  variant?: 'box' | 'line';
  /** Compact monochrome/tabular display (useful for numeric / time triggers). */
  mono?: boolean;
  /** Hide the trailing chevron when space is ultra-tight (e.g. `HH : MM` pair). */
  hideCaret?: boolean;
  disabled?: boolean;
  class?: string;
  id?: string;
  title?: string;
  'aria-label'?: string;
  'data-track'?: string;
  /** Optional custom content inside the opened popover/sheet above the option list (e.g. calendar month grid). */
  header?: (close: () => void) => ComponentChildren;
  /** Optional custom content below the option list. */
  footer?: (close: () => void) => ComponentChildren;
  /** Hide the default option list when `header` renders a custom selector (e.g. calendar grid) while keeping scrub options. */
  hideList?: boolean;
}

export function Picker<T>({
  value,
  options,
  onChange,
  placeholder,
  scrub = true,
  wrap = false,
  stepPx = 26,
  columns,
  variant = 'box',
  mono = false,
  hideCaret = false,
  disabled = false,
  class: cls,
  id,
  title,
  'aria-label': ariaLabel,
  'data-track': dataTrack,
  header,
  footer,
  hideList = false,
}: PickerProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [pos, setPos] = useState<PopoverRect | null>(null);
  const [scrubHud, setScrubHud] = useState<{ top: number; left: number; idx: number; progress: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listIdRef = useRef<string | null>(null);
  if (!listIdRef.current) listIdRef.current = `kit-list-${++nextPickerListId}`;
  const listId = listIdRef.current;
  const typeBuf = useRef({ q: '', at: 0 });
  const suppressNextClick = useRef(false);
  const pulldownCleanup = useRef<(() => void) | null>(null);

  const enabledIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < options.length; i++) if (!options[i].disabled) out.push(i);
    return out;
  }, [options]);

  const selectedIdx = useMemo(() => options.findIndex((o) => Object.is(o.value, value)), [options, value]);
  const selectedOpt = selectedIdx >= 0 ? options[selectedIdx] : null;
  const canScrub = scrub && !disabled && enabledIndices.length > 1;

  // Pointer drag state kept in a ref so pointermove stays allocation-free and synchronous.
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    isTouch: boolean;
    kind: DragKind;
    startEnabledPos: number;
    lastEnabledPos: number;
    lastWrapTotal: number;
  } | null>(null);

  useEffect(() => () => pulldownCleanup.current?.(), []);

  const closeSelf = useRef(() => setOpen(false));
  closeSelf.current = () => {
    setOpen(false);
    setActiveIdx(-1);
  };

  useEffect(() => {
    if (!open) return;
    const mine = () => closeSelf.current();
    if (activePickerClose && activePickerClose !== mine) activePickerClose();
    activePickerClose = mine;
    return () => {
      if (activePickerClose === mine) activePickerClose = null;
    };
  }, [open]);

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    setActiveIdx(-1);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const commitIndex = (idx: number, closeAfter = true) => {
    const opt = options[idx];
    if (!opt || opt.disabled) return;
    if (!Object.is(opt.value, value)) onChange(opt.value);
    if (closeAfter) closeMenu(true);
  };

  // Position desktop popover cleanly inside the viewport whenever open or resized.
  useLayoutEffect(() => {
    if (!open || phone.value) {
      setPos(null);
      return;
    }
    const place = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const pop = popRef.current;
      const estW = pop ? pop.offsetWidth : columns ? Math.max(160, columns * 42 + 16) : Math.max(r.width, 168);
      const estH = pop ? pop.offsetHeight : Math.min(320, Math.max(120, options.length * 32 + 16));
      setPos(clampPopover(r, estW, estH, window.innerWidth, window.innerHeight));
    };
    place();
    const raf = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, columns, options.length, hideList]);

  // Desktop LIFO Escape via unified overlay stack (overlayStack.ts) + outside-click dismiss.
  useOverlay(() => closeMenu(true), popRef, open && !phone.value);
  useEffect(() => {
    if (!open || phone.value) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || popRef.current?.contains(t)) return;
      closeMenu(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Scroll the selected/highlighted option into view (or focus a custom header control when `hideList`) on desktop open.
  useEffect(() => {
    if (!open || phone.value) return;
    if (hideList) {
      requestAnimationFrame(() => {
        const target = popRef.current?.querySelector<HTMLElement>('[data-kit-focus]:not(:disabled), button:not(:disabled)');
        target?.focus();
      });
      return;
    }
    const idx = selectedIdx >= 0 ? selectedIdx : enabledIndices[0] ?? -1;
    setActiveIdx(idx);
    requestAnimationFrame(() => {
      const el = popRef.current?.querySelector(`[data-kit-idx="${idx}"]`) as HTMLElement | null;
      el?.scrollIntoView({ block: 'nearest' });
    });
  }, [open, hideList]);

  const armClickSuppress = () => {
    suppressNextClick.current = true;
    queueMicrotask(() => {
      // Clear on the next frame if the browser didn't emit a trailing click (e.g. pointerup outside trigger).
      requestAnimationFrame(() => {
        suppressNextClick.current = false;
      });
    });
  };

  const startPulldownTrack = (pointerId: number) => {
    pulldownCleanup.current?.();
    const onWinMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('[data-kit-idx]') as HTMLElement | null;
      if (el && popRef.current?.contains(el)) {
        const idx = Number(el.dataset.kitIdx);
        if (Number.isInteger(idx) && !options[idx]?.disabled) setActiveIdx(idx);
      } else {
        setActiveIdx(-1);
      }
    };
    const finish = (ev: PointerEvent, canceled: boolean) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      drag.current = null;
      armClickSuppress();
      if (!canceled) {
        const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('[data-kit-idx]') as HTMLElement | null;
        if (el && popRef.current?.contains(el)) {
          const idx = Number(el.dataset.kitIdx);
          if (Number.isInteger(idx) && !options[idx]?.disabled) {
            commitIndex(idx, true);
            return;
          }
        }
      }
      closeMenu(false);
    };
    const onWinUp = (ev: PointerEvent) => finish(ev, false);
    const onWinCancel = (ev: PointerEvent) => finish(ev, true);
    const cleanup = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
      pulldownCleanup.current = null;
    };
    window.addEventListener('pointermove', onWinMove);
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    pulldownCleanup.current = cleanup;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const enabledPos = Math.max(0, enabledIndices.indexOf(selectedIdx));
    drag.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      isTouch: e.pointerType === 'touch',
      kind: 'none',
      startEnabledPos: enabledPos,
      lastEnabledPos: enabledPos,
      lastWrapTotal: 0,
    };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {}
  };

  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;

    if (d.kind === 'none') {
      const nextKind = classifyDrag(dx, dy, canScrub, d.isTouch);
      if (nextKind === 'none') return;
      d.kind = nextKind;
      if (nextKind === 'pulldown') {
        setOpen(true);
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {}
        startPulldownTrack(e.pointerId);
        return;
      }
    }

    if (d.kind === 'scrub') {
      e.preventDefault();
      const { index: nextPos, wraps } = stepIndexWithWrap(d.startEnabledPos, dx, stepPx, enabledIndices.length, wrap);
      const wrapDelta = wraps - d.lastWrapTotal;
      const optIdx = enabledIndices[nextPos];
      if ((nextPos !== d.lastEnabledPos || wrapDelta !== 0) && optIdx !== undefined) {
        d.lastEnabledPos = nextPos;
        d.lastWrapTotal = wraps;
        onChange(options[optIdx].value, wrapDelta);
      }
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect && optIdx !== undefined) {
        setScrubHud({
          top: Math.max(8, rect.top - 34),
          left: Math.max(8, Math.min(window.innerWidth - 180, rect.left + rect.width / 2)),
          idx: optIdx,
          progress: enabledIndices.length > 1 ? nextPos / (enabledIndices.length - 1) : 0,
        });
      }
    }
  };

  const endDrag = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId || d.kind === 'pulldown') return;
    drag.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}

    if (d.kind === 'scrub') {
      armClickSuppress();
      setScrubHud(null);
    }
  };

  const onClick = () => {
    if (disabled) return;
    if (suppressNextClick.current) {
      suppressNextClick.current = false;
      return;
    }
    setOpen((v) => !v);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
        return;
      }
      if (canScrub && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const curPos = Math.max(0, enabledIndices.indexOf(selectedIdx));
        const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const { index: nextPos, wraps } = stepIndexWithWrap(curPos, delta * stepPx, stepPx, enabledIndices.length, wrap);
        const optIdx = enabledIndices[nextPos];
        if (optIdx !== undefined) onChange(options[optIdx].value, wraps);
        return;
      }
      if (!canScrub && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }

    if (hideList) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const curPos = Math.max(0, enabledIndices.indexOf(activeIdx >= 0 ? activeIdx : selectedIdx));
      const stride = columns && (e.key === 'ArrowDown' || e.key === 'ArrowUp') ? columns : 1;
      const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? stride : -stride;
      const nextPos = Math.max(0, Math.min(enabledIndices.length - 1, curPos + dir));
      const nextIdx = enabledIndices[nextPos];
      if (nextIdx !== undefined) {
        setActiveIdx(nextIdx);
        (popRef.current?.querySelector(`[data-kit-idx="${nextIdx}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const nextIdx = e.key === 'Home' ? enabledIndices[0] : enabledIndices[enabledIndices.length - 1];
      if (nextIdx !== undefined) setActiveIdx(nextIdx);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (activeIdx >= 0) commitIndex(activeIdx, true);
      return;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = performance.now();
      const nextQ = now - typeBuf.current.at < 600 ? typeBuf.current.q + e.key : e.key;
      typeBuf.current = { q: nextQ, at: now };
      const hit = typeAheadMatch(options, nextQ, activeIdx);
      if (hit >= 0) {
        setActiveIdx(hit);
        (popRef.current?.querySelector(`[data-kit-idx="${hit}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
      }
    }
  };

  const triggerText = selectedOpt ? (selectedOpt.shortLabel ?? selectedOpt.label) : (placeholder ?? 'Select…');

  const renderOptions = () => {
    if (hideList) return null;
    if (columns && columns > 1) {
      return (
        <div id={listId} class="kit-grid" role="listbox" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
          {options.map((o, i) => {
            const sel = i === selectedIdx;
            const act = i === activeIdx;
            return (
              <button
                key={i}
                id={`${listId}-o-${i}`}
                type="button"
                role="option"
                aria-selected={sel}
                disabled={o.disabled}
                data-kit-idx={i}
                class={`kit-opt kit-opt-cell ${sel ? 'selected' : ''} ${act ? 'active' : ''}`}
                onMouseEnter={() => !o.disabled && setActiveIdx(i)}
                onClick={() => commitIndex(i, true)}
              >
                {o.shortLabel ?? o.label}
              </button>
            );
          })}
        </div>
      );
    }

    let lastGroup: string | undefined;
    return (
      <div id={listId} class="kit-list" role="listbox">
        {options.map((o, i) => {
          const sel = i === selectedIdx;
          const act = i === activeIdx;
          const showGroup = o.group && o.group !== lastGroup;
          if (o.group) lastGroup = o.group;
          return (
            <>
              {showGroup && <div class="kit-group">{o.group}</div>}
              <button
                key={i}
                id={`${listId}-o-${i}`}
                type="button"
                role="option"
                aria-selected={sel}
                disabled={o.disabled}
                data-kit-idx={i}
                class={`kit-opt ${sel ? 'selected' : ''} ${act ? 'active' : ''}`}
                onMouseEnter={() => !o.disabled && setActiveIdx(i)}
                onClick={() => commitIndex(i, true)}
              >
                <span class="kit-opt-main">
                  <span class="kit-opt-lbl">{o.label}</span>
                  {o.detail && <span class="kit-opt-detail">{o.detail}</span>}
                </span>
                {sel && <Icon name="check" size={13} class="kit-opt-chk" />}
              </button>
            </>
          );
        })}
      </div>
    );
  };

  // Adjacent labels for the live scrub HUD (`prev · [current] · next`).
  const hudNeighbors = useMemo(() => {
    if (!scrubHud) return null;
    const posInEnabled = enabledIndices.indexOf(scrubHud.idx);
    if (posInEnabled < 0) return null;
    const n = enabledIndices.length;
    const prevIdx = posInEnabled > 0 ? enabledIndices[posInEnabled - 1] : wrap ? enabledIndices[n - 1] : -1;
    const nextIdx = posInEnabled < n - 1 ? enabledIndices[posInEnabled + 1] : wrap ? enabledIndices[0] : -1;
    return {
      prev: prevIdx >= 0 ? (options[prevIdx].shortLabel ?? options[prevIdx].label) : null,
      cur: options[scrubHud.idx].shortLabel ?? options[scrubHud.idx].label,
      next: nextIdx >= 0 ? (options[nextIdx].shortLabel ?? options[nextIdx].label) : null,
    };
  }, [scrubHud, enabledIndices, options, wrap]);

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup={hideList ? 'dialog' : 'listbox'}
        aria-expanded={open}
        aria-controls={!hideList && open ? listId : undefined}
        aria-activedescendant={!hideList && open && activeIdx >= 0 ? `${listId}-o-${activeIdx}` : undefined}
        aria-label={ariaLabel}
        data-track={dataTrack}
        title={title ?? (canScrub ? `${ariaLabel ?? triggerText} (click to pick, drag sideways to scrub)` : undefined)}
        disabled={disabled}
        class={`kit-trigger kit-${variant} ${canScrub ? 'scrubbable' : ''} ${scrubHud ? 'scrubbing' : ''} ${open ? 'open' : ''} ${mono ? 'mono' : ''} ${!selectedOpt && placeholder ? 'placeholder' : ''} ${cls ?? ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <span class="kit-trigger-lbl">{triggerText}</span>
        {!hideCaret && (
          <svg class="kit-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
        {scrubHud && <span class="kit-scrub-rail" style={{ width: `${Math.max(8, Math.round(scrubHud.progress * 100))}%` }} />}
      </button>

      {scrubHud &&
        hudNeighbors &&
        createPortal(
          <div class="kit-hud" style={{ top: `${scrubHud.top}px`, left: `${scrubHud.left}px` }} aria-hidden="true">
            {hudNeighbors.prev && <span class="kit-hud-dim">{hudNeighbors.prev}</span>}
            <span class="kit-hud-cur">{hudNeighbors.cur}</span>
            {hudNeighbors.next && <span class="kit-hud-dim">{hudNeighbors.next}</span>}
          </div>,
          document.body,
        )}

      {open &&
        (phone.value ? (
          <Sheet onClose={() => closeMenu(false)} label={title ?? ariaLabel ?? 'Choose'}>
            <div class="kit-sheet">
              {(title || ariaLabel) && <div class="kit-sheet-head">{title ?? ariaLabel}</div>}
              {header?.(() => closeMenu(false))}
              {renderOptions()}
              {footer?.(() => closeMenu(false))}
            </div>
          </Sheet>
        ) : (
          createPortal(
            <div
              ref={popRef}
              class="kit-pop"
              data-overlay
              style={pos ? { top: `${pos.top}px`, left: `${pos.left}px`, minWidth: `${pos.minWidth}px`, maxHeight: `${pos.maxHeight}px` } : { visibility: 'hidden' }}
            >
              {header?.(() => closeMenu(true))}
              {renderOptions()}
              {footer?.(() => closeMenu(true))}
            </div>,
            document.body,
          )
        ))}
    </>
  );
}
