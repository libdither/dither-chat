/**
 * Universal same-width rolling-drum / stationary-expanded-popup selector (`UI_DESIGN_PRINCIPLES.md`, "Design Library").
 *
 * - Click / tap closed chip: portals a same-width floating container directly over the chip, expanding around the
 *   currently selected item (clamped to viewport/bounds, opening purely downward/upward when edge-pinned, and
 *   scrolling internally when shorter than all options). Once open, the container stays 100% stationary while you
 *   click items, drag/scrub vertically inside it, or press arrow keys; clicking outside, pressing Escape, or clicking
 *   the already-selected row collapses it back onto the chip with the newly selected item landing cleanly in place.
 * - Drag or scroll-wheel closed chip: expands into a bounded 1–3 row rolling drum (borrowing rows on the free side
 *   when edge-pinned, never showing blank rows past the first/last option, keeping the active row locked at the chip's
 *   exact row) with rubber-band detents and optional continuous scrub hooks (`onScrubStart`, `onScrub`, `onScrubEnd`),
 *   collapsing cleanly on release.
 * - Custom grid/calendar pickers (`columns`, `hideList`, `header`, `footer` — e.g. `TimePicker`, `DatePicker`) keep
 *   their grid/calendar popover (desktop) and `Sheet` (phone) on click, while gaining the bounded rolling drum on
 *   drag and scroll-wheel.
 */
import { createPortal, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { haptic, imeHeight, phone, reducedMotion, useOverlay } from '../../phone.ts';
import { Icon } from '../icons.tsx';
import { Sheet } from '../Sheet.tsx';
import {
  SLIDE_GIVE,
  WHEEL_PAD_EDGE,
  clampPopover,
  computeDrumFrame,
  computeDrumGeo,
  computeStationaryMenuGeo,
  doubleActivation,
  settleIndex,
  settleIndexWithWrap,
  slidePosition,
  slidePositionWrapped,
  stepIndexWithWrap,
  typeAheadMatch,
  type DrumGeo,
  type PickerOption,
  type PopoverRect,
  type StationaryMenuGeo,
  type WheelAnchor,
  type WheelBounds,
} from './scrub.ts';
import './kit.css';

export type { PickerOption };

/** Ensures opening one Picker immediately closes any other open Picker popover/sheet. */
let activePickerClose: (() => void) | null = null;
let nextPickerListId = 0;

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const easeOutCubic = (k: number) => 1 - Math.pow(1 - k, 3);
const easeInOutCubic = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const easeMenuOpen = (k: number) => 0.45 * easeInOutCubic(k) + 0.55 * easeOutCubic(k);
const easeMenuCloseRemain = (k: number) => Math.pow(Math.max(0, 1 - k), 1.8);
const isCoarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

function readViewportBounds(extraBounds?: HTMLElement | null | (() => HTMLElement | null)): WheelBounds {
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const vw = vv ? vv.width : typeof window !== 'undefined' ? window.innerWidth : 1024;
  const vh = vv ? vv.height : typeof window !== 'undefined' ? window.innerHeight : 768;
  const ox = vv ? vv.offsetLeft : 0;
  const oy = vv ? vv.offsetTop : 0;
  let top = oy;
  if (typeof document !== 'undefined') {
    const tb = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--titlebar-h') || '0');
    if (Number.isFinite(tb) && tb > 0) top = Math.max(top, tb);
  }
  const bottom = Math.max(top + 48, oy + vh - Math.max(0, imeHeight.value));
  let b: WheelBounds = { top, bottom, left: ox, right: ox + vw };
  const el = typeof extraBounds === 'function' ? extraBounds() : extraBounds;
  if (el) {
    const r = el.getBoundingClientRect();
    b = {
      top: Math.max(b.top, r.top),
      bottom: Math.min(b.bottom, r.bottom),
      left: Math.max(b.left, r.left),
      right: Math.min(b.right, r.right),
    };
  }
  return b;
}

export interface PickerProps<T> {
  value: T;
  options: readonly PickerOption<T>[];
  /** Called on commit or scrub; `wrapDelta` is non-zero when a `wrap` scrub/arrow step crossed the end boundary. */
  onChange: (value: T, wrapDelta?: number) => void;
  /** Shown when `value` matches no option (e.g. action pickers like `+ Add ending…`). */
  placeholder?: string;
  /** Enable rolling-drum drag & wheel directly on the trigger (default true). */
  scrub?: boolean;
  /** Wrap around at the ends while scrubbing (e.g. hours 23 -> 00). */
  wrap?: boolean;
  /** Drag pixels per option step (default 30 for vertical drum, 26 for horizontal touch scrub). */
  stepPx?: number;
  /** Render options in a compact N-column grid (e.g. 6 for hours, 4 for minutes, 7 for days). */
  columns?: number;
  /** Visual variant: `'box'` (forms/settings), `'line'` (inline composer shelves), `'chip'` (compact switcher), `'ghost'` (minimal sidebar wheel), `'icon'` (leading icons and popup labels). */
  variant?: 'box' | 'line' | 'chip' | 'ghost' | 'icon';
  /** Double-click or double-tap the unchanged selection without delaying the first click. */
  onDoubleActivate?: () => void;
  /** Single-click or Enter on the already-selected row in the open menu (e.g. confirm/clear toggle). */
  onSelectCurrent?: () => void;
  /** Lets a transient toolbar stay mounted while its picker is open (and optionally keep open after picking outside it). */
  onOpenChange?: (open: boolean, closedRect?: { left: number; top: number; right: number; bottom: number }) => void;
  /** Lock trigger width to the widest option via invisible CSS grid sizer (defaults true for `'chip'`). */
  fitWidth?: boolean;
  /** Highlight the closed trigger with a subtle accent tint when a non-default option is active. */
  accented?: boolean;
  /** Indicator glyph on the trigger: `'caret'`, `'grip'` (`↕`), or `'none'`. */
  indicator?: 'caret' | 'grip' | 'none';
  /** Touch drag axis: `'vertical'` captures vertical touch drags directly (`PictureChip`, `ScopeWheel`); `'auto'` keeps phone vertical scroll free via horizontal touch scrub. */
  scrubAxis?: 'auto' | 'vertical';
  /** Whether clicking an option in the stationary popup immediately collapses it (defaults `false` when `onScrub` is given, `true` otherwise). */
  closeOnSelect?: boolean;
  /** Optional continuous scrub hooks (live-morphing controls like `PictureChip`). Return `false` from `onScrubStart` to veto. */
  onScrubStart?: () => boolean | void;
  onScrub?: (g: number) => void;
  onScrubEnd?: (value: T) => void;
  /** Externally driven continuous scrub position (e.g. two-finger pinch on `PictureChip`). */
  externalG?: number | null;
  /** Optional bounding element to clamp the floating drum/popup inside (intersected with viewport). */
  bounds?: HTMLElement | null | (() => HTMLElement | null);
  /** Optional secondary/context menu handler on right-click (preserves `ScopeWheel`'s rich account menu). */
  onContextMenu?: (e: MouseEvent, from: HTMLElement) => void;
  /** Stop click event bubbling from the trigger (useful inside clickable chat messages). */
  stopClickPropagation?: boolean;
  /** Keep the active editor and its software keyboard while picking with a pointer. */
  keepInputFocus?: boolean;
  /** Compact monochrome/tabular display (useful for numeric / time triggers). */
  mono?: boolean;
  /** Compact 28px trigger sizing for tight icon toolbars (e.g. message hover actions). */
  compact?: boolean;
  /** Hide the trailing indicator when space is ultra-tight (e.g. `HH : MM` pair). */
  hideCaret?: boolean;
  disabled?: boolean;
  class?: string;
  id?: string;
  title?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-track'?: string;
  /** Optional custom content inside the opened popover/sheet above the option list (e.g. calendar month grid). */
  header?: (close: () => void) => ComponentChildren;
  /** Optional custom content below the option list. */
  footer?: (close: () => void) => ComponentChildren;
  /** Hide the default option list when `header` renders a custom selector (e.g. calendar grid) while keeping scrub options. */
  hideList?: boolean;
}

type WheelMode = 'idle' | 'drum' | 'menu';

interface AttachedToolbarGeo {
  hasLeft: boolean;
  hasRight: boolean;
  opensUp: boolean;
  opensDown: boolean;
  barTop: number;
  barH: number;
}

interface ActiveDrumState {
  kind: 'drum';
  anchor: WheelAnchor;
  geo: DrumGeo;
  rowH: number;
  attached?: AttachedToolbarGeo;
}

interface ActiveMenuState {
  kind: 'menu';
  openedBy?: MouseEvent;
  anchor: WheelAnchor;
  geo: StationaryMenuGeo;
  rowH: number;
  openIdx: number;
  closeIdx: number;
  closeScroll: number;
  closing: boolean;
  overTrigger: boolean;
  scrollReady: boolean;
  attached?: AttachedToolbarGeo;
  keepRect?: { left: number; top: number; right: number; bottom: number };
}

export function Picker<T>({
  value,
  options,
  onChange,
  placeholder,
  scrub = true,
  wrap = false,
  stepPx,
  columns,
  variant = 'box',
  onDoubleActivate,
  onSelectCurrent,
  onOpenChange,
  fitWidth,
  accented = false,
  indicator,
  scrubAxis,
  closeOnSelect,
  onScrubStart,
  onScrub,
  onScrubEnd,
  externalG = null,
  bounds,
  onContextMenu,
  stopClickPropagation = false,
  keepInputFocus = false,
  mono = false,
  compact = false,
  hideCaret = false,
  disabled = false,
  class: cls,
  id,
  title,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'data-track': dataTrack,
  header,
  footer,
  hideList = false,
}: PickerProps<T>) {
  const isCustomPopover = Boolean((columns && columns > 1) || hideList || header || footer);
  const editing = () => keepInputFocus && document.activeElement?.matches('textarea, input, [contenteditable]');
  const effectiveFit = fitWidth ?? (variant === 'chip');
  const effectiveAxis = scrubAxis ?? (variant === 'chip' || variant === 'ghost' || variant === 'icon' ? 'vertical' : 'auto');
  const effectiveCloseOnSelect = closeOnSelect ?? !onScrub;
  const effectiveIndicator = hideCaret || variant === 'icon' ? 'none' : indicator ?? (variant === 'chip' ? 'grip' : 'caret');

  const [mode, setMode] = useState<WheelMode>('idle');
  const [customOpen, setCustomOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [customPos, setCustomPos] = useState<PopoverRect | null>(null);
  const [drumWrapCenter, setDrumWrapCenter] = useState(0);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const reelRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const drumSlotRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listIdRef = useRef<string | null>(null);
  if (!listIdRef.current) listIdRef.current = `kit-list-${++nextPickerListId}`;
  const listId = listIdRef.current;

  const modeRef = useRef<WheelMode>('idle');
  const stateRef = useRef<ActiveDrumState | ActiveMenuState | null>(null);
  const openKRef = useRef(0);
  const scrubbingRef = useRef(false);
  const scrubGRef = useRef(0);
  const rawPosRef = useRef(0);
  const lastHapticIdxRef = useRef(-1);
  const lastWrapTotalRef = useRef(0);
  const openRafRef = useRef(0);
  const settleRafRef = useRef(0);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typeBuf = useRef({ q: '', at: 0 });
  const suppressNextClick = useRef(false);
  const pointerClickHandled = useRef(false);
  const externalActiveRef = useRef(false);
  const closedRectRef = useRef<{ left: number; top: number; right: number; bottom: number } | undefined>(undefined);

  const enabledIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < options.length; i++) if (!options[i].disabled) out.push(i);
    return out;
  }, [options]);

  const selectedIdx = useMemo(() => options.findIndex((o) => Object.is(o.value, value)), [options, value]);
  const selectedOpt = selectedIdx >= 0 ? options[selectedIdx] : null;
  const selectedEnabledPos = useMemo(() => {
    const pos = enabledIndices.indexOf(selectedIdx);
    return pos >= 0 ? pos : 0;
  }, [enabledIndices, selectedIdx]);
  const canScrub = scrub && !disabled && enabledIndices.length > 1;
  const hasDetail = useMemo(() => options.some((o) => !!o.detail), [options]);
  const hasShortLabels = useMemo(() => options.some((o) => o.shortLabel && o.shortLabel !== o.label), [options]);

  const latestRef = useRef({
    options,
    value,
    onChange,
    onSelectCurrent,
    onScrubStart,
    onScrub,
    onScrubEnd,
    enabledIndices,
    selectedIdx,
    selectedEnabledPos,
    wrap,
    canScrub,
    effectiveCloseOnSelect,
    bounds,
    variant,
    hasDetail,
    hasShortLabels,
    isCustomPopover,
  });
  latestRef.current = {
    options,
    value,
    onChange,
    onSelectCurrent,
    onScrubStart,
    onScrub,
    onScrubEnd,
    enabledIndices,
    selectedIdx,
    selectedEnabledPos,
    wrap,
    canScrub,
    effectiveCloseOnSelect,
    bounds,
    variant,
    hasDetail,
    hasShortLabels,
    isCustomPopover,
  };

  const computeRowH = (forMode: 'drum' | 'menu') => {
    const coarse = isCoarsePointer();
    if (forMode === 'menu' && latestRef.current.hasDetail) return coarse ? 48 : 42;
    if (coarse) return variant === 'ghost' ? 30 : 34;
    if (variant === 'ghost') return 24;
    if (variant === 'chip') return 26;
    return 28;
  };

  const stopOpenAnim = () => {
    if (openRafRef.current) {
      cancelAnimationFrame(openRafRef.current);
      openRafRef.current = 0;
    }
  };
  const stopSettleAnim = () => {
    if (settleRafRef.current) {
      cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = 0;
    }
  };
  const stopAllAnims = () => {
    stopOpenAnim();
    stopSettleAnim();
    clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = undefined;
  };

  /** Apply current `openK` and continuous position `g` directly to the portaled DOM without Preact re-renders. */
  const layoutWheelPop = (g: number) => {
    const pop = popRef.current;
    const reel = reelRef.current;
    const thumb = thumbRef.current;
    const slot = drumSlotRef.current;
    const st = stateRef.current;
    if (!pop || !reel || !st) return;
    pop.style.setProperty('--kit-open', String(openKRef.current));
    pop.style.setProperty('--kit-row-h', `${st.rowH}px`);

    if (st.kind === 'drum') {
      const n = latestRef.current.enabledIndices.length;
      const last = Math.max(0, n - 1);
      const frame = computeDrumFrame(st.anchor, st.geo, g, last, st.rowH, openKRef.current, latestRef.current.wrap);
      pop.style.left = `${st.geo.left}px`;
      pop.style.width = `${st.geo.width}px`;
      pop.style.top = `${frame.top}px`;
      pop.style.height = `${frame.height}px`;

      if (latestRef.current.wrap) {
        const center = Math.round(g);
        const offsetInWindow = frame.gVis - (center - 2);
        reel.style.top = `${st.geo.innerPadY + (frame.slotTop - st.geo.innerPadY) - offsetInWindow * st.rowH}px`;
      } else {
        reel.style.top = `${frame.reelTop}px`;
      }
      if (slot) {
        slot.style.top = `${frame.slotTop}px`;
        slot.style.height = `${st.rowH}px`;
        slot.style.opacity = String(openKRef.current);
      }
      if (thumb) thumb.style.opacity = '0';

      const rows = rowRefs.current;
      const curPos = latestRef.current.wrap ? Math.round(g) : clamp(Math.round(g), 0, last);
      for (let i = 0; i < rows.length; i++) {
        const el = rows[i];
        if (!el) continue;
        const virtualIdx = latestRef.current.wrap ? Math.round(g) - 2 + i : i;
        const dist = Math.abs(virtualIdx - g);
        el.classList.toggle('kit-cur', virtualIdx === curPos);
        el.style.opacity = String(Math.max(0.18, 1 - dist * 0.42));
      }
    } else {
      const { anchor, geo, rowH } = st;
      const k = openKRef.current;
      const curTop = lerp(anchor.top, geo.targetTop, k);
      const curH = lerp(anchor.height, geo.targetH, k);
      pop.style.left = `${geo.left}px`;
      pop.style.width = `${geo.width}px`;
      pop.style.top = `${curTop}px`;
      pop.style.height = `${curH}px`;

      if (st.scrollReady) {
        reel.style.top = `${geo.innerPadY}px`;
      } else {
        const refIdx = st.closing ? st.closeIdx : st.openIdx;
        const refScroll = st.closing ? st.closeScroll : geo.initScroll;
        reel.style.top = `${lerp(geo.innerPadY - refIdx * rowH, geo.innerPadY - refScroll, k)}px`;
      }
      if (slot) slot.style.opacity = '0';
      if (thumb) {
        thumb.style.height = `${Math.max(18, rowH - 2)}px`;
        thumb.style.opacity = latestRef.current.variant === 'icon' && !scrubbingRef.current ? '0' : String(k);
        thumb.style.transform = `translateY(${g * rowH + 1}px)`;
        thumb.classList.toggle('kit-scrub', scrubbingRef.current);
        thumb.classList.toggle('kit-cont', scrubbingRef.current && Math.abs(g - Math.round(g)) > 0.06);
      }
      const rows = rowRefs.current;
      const rounded = clamp(Math.round(g), 0, Math.max(0, latestRef.current.options.length - 1));
      for (let i = 0; i < rows.length; i++) {
        const el = rows[i];
        if (!el) continue;
        el.classList.toggle('kit-cur', i === rounded);
        el.style.opacity = '1';
      }
    }
  };

  const unmountWheel = (restoreFocus = false) => {
    const prev = stateRef.current;
    closedRectRef.current = prev?.kind === 'menu' ? prev.keepRect : undefined;
    stopAllAnims();
    scrubbingRef.current = false;
    stateRef.current = null;
    openKRef.current = 0;
    modeRef.current = 'idle';
    setMode('idle');
    setActiveIdx(-1);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        if (!editing()) triggerRef.current?.focus();
      });
    } else if (typeof document !== 'undefined' && document.activeElement === triggerRef.current) {
      triggerRef.current?.blur();
    }
  };

  const closeMenuAnimated = (restoreFocus = false, targetCloseIdx?: number, overTrigger = false) => {
    const st = stateRef.current;
    if (modeRef.current !== 'menu' || !st || st.kind !== 'menu') {
      if (modeRef.current !== 'idle') unmountWheel(restoreFocus);
      return;
    }
    stopOpenAnim();
    stopSettleAnim();
    st.closing = true;
    st.overTrigger = overTrigger;
    st.closeIdx = targetCloseIdx !== undefined ? targetCloseIdx : latestRef.current.selectedIdx >= 0 ? latestRef.current.selectedIdx : st.openIdx;
    st.closeScroll = popRef.current ? popRef.current.scrollTop : 0;
    st.scrollReady = false;
    if (popRef.current) {
      popRef.current.classList.remove('kit-scrollable');
      popRef.current.classList.add('kit-closing');
      popRef.current.classList.toggle('kit-over-trigger', overTrigger);
    }

    if (reducedMotion()) {
      unmountWheel(restoreFocus);
      return;
    }
    const startK = openKRef.current;
    let t0: number | null = null;
    const tick = (now: number) => {
      if (t0 === null) t0 = now;
      const k = Math.min(1, (now - t0) / 210);
      openKRef.current = startK * easeMenuCloseRemain(k);
      layoutWheelPop(st.closeIdx);
      if (k < 1) openRafRef.current = requestAnimationFrame(tick);
      else {
        openRafRef.current = 0;
        unmountWheel(restoreFocus);
      }
    };
    openRafRef.current = requestAnimationFrame(tick);
  };

  const closeCustom = (restoreFocus = false) => {
    setCustomOpen(false);
    setActiveIdx(-1);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const closeAnyRef = useRef(() => {});
  closeAnyRef.current = () => {
    if (customOpen) closeCustom(false);
    if (modeRef.current === 'menu') unmountWheel(false);
    else if (modeRef.current === 'drum') unmountWheel(false);
  };

  const open = customOpen || mode !== 'idle';
  useLayoutEffect(() => {
    if (!open || !onOpenChange) return;
    closedRectRef.current = undefined;
    onOpenChange(true);
    return () => {
      const rect = closedRectRef.current;
      closedRectRef.current = undefined;
      onOpenChange(false, rect);
    };
  }, [open, onOpenChange]);

  // Ensure only one Picker is open at a time across the app.
  const anyMenuOpen = customOpen || mode === 'menu';
  useEffect(() => {
    if (!anyMenuOpen) return;
    const mine = () => closeAnyRef.current();
    if (activePickerClose && activePickerClose !== mine) activePickerClose();
    activePickerClose = mine;
    return () => {
      if (activePickerClose === mine) activePickerClose = null;
    };
  }, [anyMenuOpen]);

  // Unified LIFO Escape & Android back-button integration when a stationary menu or desktop custom popover is open.
  useOverlay(
    () => {
      if (modeRef.current === 'menu') closeMenuAnimated(true);
      else if (customOpen) closeCustom(true);
    },
    popRef,
    mode === 'menu' || (customOpen && !phone.value),
  );

  // Close stationary menu on outside scroll, window resize, or window blur so a fixed popup never drifts off its chip.
  // The Android app resizes only the layout when the keyboard slides, without a window resize.
  const keyboard = mode === 'menu' ? imeHeight.value : 0;
  const openedAt = useRef(0);
  useLayoutEffect(() => {
    if (mode === 'menu' && keyboard !== openedAt.current) unmountWheel(false);
  }, [mode, keyboard]);
  useEffect(() => {
    if (mode !== 'menu') return;
    const onScroll = (e: Event) => {
      const t = e.target as Node | null;
      if (t && popRef.current && (t === popRef.current || popRef.current.contains(t))) return;
      unmountWheel(false);
    };
    const onGone = () => unmountWheel(false);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onGone);
    window.addEventListener('blur', onGone);
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onGone);
      window.removeEventListener('blur', onGone);
    };
  }, [mode]);

  // Cleanup animations on unmount.
  useEffect(() => () => stopAllAnims(), []);

  // Measure anchor and start opening either 'drum' or stationary 'menu'.
  const mountWheel = (nextMode: 'drum' | 'menu', openedBy?: MouseEvent) => {
    const btn = triggerRef.current;
    if (!btn) return false;
    openedAt.current = imeHeight.peek();
    const r = btn.getBoundingClientRect();
    let anchor: WheelAnchor = { left: r.left, top: r.top, width: r.width, height: r.height };
    let attached: AttachedToolbarGeo | undefined;
    if (compact && variant === 'icon') {
      const bar = btn.closest<HTMLElement>('[role="toolbar"]');
      if (bar) {
        const br = bar.getBoundingClientRect();
        const cs = getComputedStyle(bar);
        const padX = Math.max(2, Math.round((parseFloat(cs.paddingRight) || 0) + (parseFloat(cs.borderRightWidth) || 0)));
        const w = r.width + padX * 2;
        const rawLeft = r.left - padX;
        const flushRight = Math.abs(br.right - (rawLeft + w)) <= 2;
        const left = flushRight ? br.right - w : rawLeft;
        anchor = { left, top: br.top, width: w, height: br.height };
        attached = {
          hasLeft: left > br.left + 4,
          hasRight: br.right > left + w + 4,
          opensUp: false,
          opensDown: false,
          barTop: br.top,
          barH: br.height,
        };
      }
    }
    const vBounds = readViewportBounds(latestRef.current.bounds);
    const rowH = attached ? Math.max(28, Math.round(r.height)) : computeRowH(nextMode);

    if (nextMode === 'drum') {
      const geo = computeDrumGeo(anchor, rowH, vBounds, WHEEL_PAD_EDGE);
      if (attached) {
        attached.opensUp = geo.rowsUp > 0;
        attached.opensDown = geo.rowsDown > 0;
      }
      stateRef.current = { kind: 'drum', anchor, geo, rowH, attached };
      if (latestRef.current.wrap) setDrumWrapCenter(Math.round(scrubGRef.current));
    } else {
      const openIdx = Math.max(0, latestRef.current.selectedIdx >= 0 ? latestRef.current.selectedIdx : (latestRef.current.enabledIndices[0] ?? 0));
      const totalH = latestRef.current.options.length * rowH;
      const minW = latestRef.current.hasDetail
        ? Math.max(anchor.width, 280)
        : latestRef.current.hasShortLabels
          ? Math.max(anchor.width, 136)
          : latestRef.current.variant === 'ghost'
            ? anchor.width + 10
            : anchor.width;
      const geo = computeStationaryMenuGeo(anchor, openIdx * rowH, rowH, totalH, vBounds, WHEEL_PAD_EDGE, minW);
      if (attached) {
        attached.opensUp = geo.targetTop < anchor.top - 1;
        attached.opensDown = geo.targetTop + geo.targetH > anchor.top + anchor.height + 1;
      }
      stateRef.current = {
        kind: 'menu',
        openedBy,
        anchor,
        geo,
        rowH,
        openIdx,
        closeIdx: openIdx,
        closeScroll: geo.initScroll,
        closing: false,
        overTrigger: false,
        scrollReady: false,
        attached,
      };
      scrubGRef.current = openIdx;
      rawPosRef.current = openIdx;
      setActiveIdx(openIdx);
    }

    openKRef.current = reducedMotion() ? 1 : 0;
    modeRef.current = nextMode;
    setMode(nextMode);
    return true;
  };

  // Start expand animation as soon as the portaled DOM mounts for `mode` ('drum' or 'menu').
  useLayoutEffect(() => {
    if (mode === 'idle') return;
    const st = stateRef.current;
    if (!st) return;

    const finishOpen = () => {
      openKRef.current = 1;
      layoutWheelPop(scrubbingRef.current ? scrubGRef.current : st.kind === 'menu' ? st.openIdx : latestRef.current.selectedEnabledPos);
      if (st.kind === 'menu' && st.geo.scrollable && popRef.current && reelRef.current) {
        st.scrollReady = true;
        reelRef.current.style.top = `${st.geo.innerPadY}px`;
        popRef.current.classList.add('kit-scrollable');
        popRef.current.scrollTop = st.geo.initScroll;
      }
    };

    layoutWheelPop(scrubbingRef.current ? scrubGRef.current : st.kind === 'menu' ? st.openIdx : latestRef.current.selectedEnabledPos);
    if (reducedMotion() || openKRef.current >= 0.999) {
      finishOpen();
      return;
    }
    stopOpenAnim();
    const dur = mode === 'menu' ? 230 : 130;
    let t0: number | null = null;
    const tick = (now: number) => {
      if (t0 === null) t0 = now;
      const k = Math.min(1, (now - t0) / dur);
      openKRef.current = mode === 'menu' ? easeMenuOpen(k) : easeOutCubic(k);
      layoutWheelPop(scrubbingRef.current ? scrubGRef.current : st.kind === 'menu' ? st.openIdx : latestRef.current.selectedEnabledPos);
      if (k < 1) openRafRef.current = requestAnimationFrame(tick);
      else {
        openRafRef.current = 0;
        finishOpen();
      }
    };
    openRafRef.current = requestAnimationFrame(tick);
  }, [mode]);

  // Keep stationary menu's thumb synced if controlled `value` updates while open (e.g. keyboard or external update).
  useLayoutEffect(() => {
    if (mode !== 'menu' || scrubbingRef.current) return;
    const st = stateRef.current;
    if (st?.kind === 'menu' && st.closing) return;
    const idx = selectedIdx >= 0 ? selectedIdx : (enabledIndices[0] ?? 0);
    scrubGRef.current = idx;
    rawPosRef.current = idx;
    layoutWheelPop(idx);
  }, [value, mode, selectedIdx, enabledIndices]);

  // Support externally driven continuous scrub (e.g. PictureChip two-finger pinch).
  useLayoutEffect(() => {
    if (externalG == null) {
      if (externalActiveRef.current) {
        externalActiveRef.current = false;
        if (modeRef.current === 'drum') unmountWheel(false);
      }
      return;
    }
    externalActiveRef.current = true;
    scrubbingRef.current = true;
    scrubGRef.current = externalG;
    rawPosRef.current = externalG;
    if (modeRef.current === 'idle') {
      mountWheel('drum');
    } else if (modeRef.current === 'drum') {
      layoutWheelPop(externalG);
    }
  }, [externalG]);

  // Position custom popover (columns grid / DatePicker calendar) on desktop.
  useLayoutEffect(() => {
    if (!customOpen || phone.value) {
      setCustomPos(null);
      return;
    }
    const place = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const pop = popRef.current;
      const estW = pop ? pop.offsetWidth : columns ? Math.max(160, columns * 42 + 16) : Math.max(r.width, 168);
      const estH = pop ? pop.offsetHeight : Math.min(320, Math.max(120, options.length * 32 + 16));
      setCustomPos(clampPopover(r, estW, estH, window.innerWidth, window.innerHeight));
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
  }, [customOpen, columns, options.length, hideList]);

  // Outside-click dismiss for custom desktop popover.
  useEffect(() => {
    if (!customOpen || phone.value) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || popRef.current?.contains(t)) return;
      closeCustom(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [customOpen]);

  useEffect(() => {
    if (!customOpen || phone.value) return;
    if (hideList) {
      requestAnimationFrame(() => {
        const target = popRef.current?.querySelector<HTMLElement>('[data-kit-focus]:not(:disabled), button:not(:disabled)');
        target?.focus();
      });
      return;
    }
    const idx = selectedIdx >= 0 ? selectedIdx : (enabledIndices[0] ?? -1);
    setActiveIdx(idx);
    requestAnimationFrame(() => {
      const el = popRef.current?.querySelector(`[data-kit-idx="${idx}"]`) as HTMLElement | null;
      el?.scrollIntoView({ block: 'nearest' });
    });
  }, [customOpen, hideList]);

  const armClickSuppress = () => {
    suppressNextClick.current = true;
    queueMicrotask(() => {
      requestAnimationFrame(() => {
        suppressNextClick.current = false;
      });
    });
  };

  /** Begin scrubbing (drum or in-menu); returns false if `onScrubStart` vetoes. */
  const ensureScrubStarted = (forMode: 'drum' | 'menu'): boolean => {
    if (scrubbingRef.current) {
      stopSettleAnim();
      return true;
    }
    stopSettleAnim();
    const ok = latestRef.current.onScrubStart?.();
    if (ok === false) return false;
    scrubbingRef.current = true;
    const startIdx = forMode === 'drum' ? latestRef.current.selectedEnabledPos : Math.max(0, latestRef.current.selectedIdx);
    rawPosRef.current = startIdx;
    scrubGRef.current = startIdx;
    lastHapticIdxRef.current = startIdx;
    lastWrapTotalRef.current = 0;
    return true;
  };

  /** Apply a new continuous scrub position during drum or in-menu drag/wheel. */
  const applyDrumRaw = (nextRaw: number) => {
    const n = latestRef.current.enabledIndices.length;
    if (n <= 1) return;
    const last = n - 1;
    let g: number;
    if (latestRef.current.wrap) {
      rawPosRef.current = nextRaw;
      g = slidePositionWrapped(nextRaw);
      const center = Math.round(g);
      setDrumWrapCenter((prev) => (prev === center ? prev : center));
    } else {
      const clamped = clamp(nextRaw, -SLIDE_GIVE, last + SLIDE_GIVE);
      rawPosRef.current = clamped;
      g = slidePosition(clamped, last);
    }
    scrubGRef.current = g;
    layoutWheelPop(g);

    const rounded = Math.round(g);
    if (rounded !== lastHapticIdxRef.current) {
      lastHapticIdxRef.current = rounded;
      if (isCoarsePointer()) haptic(6);
      // For wrapping numeric pickers without continuous onScrub (like TimePicker HH:MM), emit live wrapDelta ticks.
      if (latestRef.current.wrap && !latestRef.current.onScrub) {
        const { index, wraps } = settleIndexWithWrap(g, n, true);
        const wrapDelta = wraps - lastWrapTotalRef.current;
        lastWrapTotalRef.current = wraps;
        const opt = latestRef.current.options[latestRef.current.enabledIndices[index]];
        if (opt && (!Object.is(opt.value, latestRef.current.value) || wrapDelta !== 0)) {
          latestRef.current.onChange(opt.value, wrapDelta);
        }
      }
    }
    latestRef.current.onScrub?.(g);
  };

  /** Find nearest enabled option index to continuous option-space position `g` (for in-menu scrubbing). */
  const nearestEnabledOptIdx = (g: number): number => {
    const enabled = latestRef.current.enabledIndices;
    if (!enabled.length) return 0;
    let best = enabled[0];
    let bestDist = Infinity;
    for (const idx of enabled) {
      const d = Math.abs(idx - g);
      if (d < bestDist) {
        bestDist = d;
        best = idx;
      }
    }
    return best;
  };

  /** Settle active scrub; in `drum` mode also collapses back onto the chip. */
  const finishScrub = (collapsePop: boolean) => {
    if (!scrubbingRef.current) {
      if (collapsePop && modeRef.current === 'drum') unmountWheel(false);
      return;
    }
    stopSettleAnim();
    stopOpenAnim();

    const fromG = scrubGRef.current;
    const fromOpen = openKRef.current;
    const inDrum = modeRef.current === 'drum';
    const { enabledIndices: en, options: opts, wrap: isWrap } = latestRef.current;

    let targetG: number;
    let targetOptIdx: number;
    let finalWrapDelta = 0;

    if (inDrum) {
      if (isWrap) {
        const settled = settleIndexWithWrap(fromG, en.length, true);
        targetG = Math.round(fromG);
        targetOptIdx = en[settled.index] ?? 0;
        finalWrapDelta = settled.wraps - lastWrapTotalRef.current;
        lastWrapTotalRef.current = settled.wraps;
      } else {
        const settledPos = settleIndex(fromG, Math.max(0, en.length - 1));
        targetG = settledPos;
        targetOptIdx = en[settledPos] ?? 0;
      }
    } else {
      targetOptIdx = nearestEnabledOptIdx(fromG);
      targetG = targetOptIdx;
    }

    const targetOpt = opts[targetOptIdx];

    const finalize = () => {
      settleRafRef.current = 0;
      scrubbingRef.current = false;
      scrubGRef.current = targetG;
      rawPosRef.current = targetG;
      if (targetOpt && !targetOpt.disabled) {
        if (!Object.is(targetOpt.value, latestRef.current.value) || finalWrapDelta !== 0) {
          latestRef.current.onChange(targetOpt.value, finalWrapDelta || undefined);
        }
        latestRef.current.onScrubEnd?.(targetOpt.value);
      }
      if (collapsePop) {
        unmountWheel(false);
      } else if (latestRef.current.effectiveCloseOnSelect && modeRef.current === 'menu') {
        closeMenuAnimated(false, targetOptIdx, false);
      } else {
        setActiveIdx(targetOptIdx);
        layoutWheelPop(targetG);
      }
    };

    if (reducedMotion()) {
      latestRef.current.onScrub?.(targetG);
      finalize();
      return;
    }

    const t0 = performance.now();
    const dur = 240;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / dur);
      const e = easeOutCubic(k);
      const g = lerp(fromG, targetG, e);
      scrubGRef.current = g;
      rawPosRef.current = g;
      if (collapsePop) openKRef.current = fromOpen * (1 - e);
      layoutWheelPop(g);
      latestRef.current.onScrub?.(g);
      if (k < 1) settleRafRef.current = requestAnimationFrame(step);
      else finalize();
    };
    settleRafRef.current = requestAnimationFrame(step);
  };

  const selectMenuIndex = (idx: number, click?: MouseEvent) => {
    const menu = stateRef.current;
    if (menu?.kind !== 'menu' || menu.closing) return;
    const opt = latestRef.current.options[idx];
    if (!opt || opt.disabled) return;
    const restoreFocus = !click;
    const overTrigger = Boolean(
      click &&
        click.clientX >= menu.anchor.left &&
        click.clientX <= menu.anchor.left + menu.anchor.width &&
        click.clientY >= menu.anchor.top &&
        click.clientY <= menu.anchor.top + menu.anchor.height,
    );
    const isMousePickOutside = Boolean(click && !overTrigger && (!('pointerType' in click) || (click as PointerEvent).pointerType !== 'touch'));
    if (isMousePickOutside && menu.attached) {
      menu.keepRect = {
        left: menu.geo.left,
        top: menu.geo.targetTop,
        right: menu.geo.left + menu.geo.width,
        bottom: menu.geo.targetTop + menu.geo.targetH,
      };
    }
    if (idx === latestRef.current.selectedIdx) {
      if (latestRef.current.onSelectCurrent) latestRef.current.onSelectCurrent();
      else if (menu.openedBy && click && doubleActivation(menu.openedBy, click)) onDoubleActivate?.();
      closeMenuAnimated(restoreFocus, idx, overTrigger);
      return;
    }
    scrubGRef.current = idx;
    rawPosRef.current = idx;
    setActiveIdx(idx);
    layoutWheelPop(idx);
    latestRef.current.onChange(opt.value);
    if (latestRef.current.effectiveCloseOnSelect) {
      closeMenuAnimated(restoreFocus, idx, overTrigger);
    } else if (stateRef.current?.kind === 'menu' && stateRef.current.geo.scrollable) {
      rowRefs.current[idx]?.scrollIntoView({ block: 'nearest' });
    }
  };

  // ------------------------------------------------------------------ Trigger pointer & wheel interactions

  const chipDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    isTouch: boolean;
    startRaw: number;
    axis: 'none' | 'vertical' | 'horizontal';
    moved: boolean;
    captured: boolean;
  } | null>(null);

  const startDrumOpenAnim = () => {
    stopOpenAnim();
    const startK = openKRef.current;
    if (reducedMotion() || startK >= 0.999) {
      openKRef.current = 1;
      layoutWheelPop(scrubGRef.current);
      return;
    }
    const t0 = performance.now();
    const tick = (now: number) => {
      const k = Math.min(1, (now - t0) / 130);
      openKRef.current = lerp(startK, 1, easeOutCubic(k));
      layoutWheelPop(scrubGRef.current);
      if (k < 1) openRafRef.current = requestAnimationFrame(tick);
      else openRafRef.current = 0;
    };
    openRafRef.current = requestAnimationFrame(tick);
  };

  const onTriggerPointerDown = (e: PointerEvent) => {
    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (editing()) e.preventDefault();
    clearTimeout(wheelTimerRef.current);
    const isTouch = e.pointerType === 'touch';
    if (!isTouch || effectiveAxis === 'vertical') {
      (e as PointerEvent & { longPressTaken?: boolean }).longPressTaken = true;
    }
    const startRaw = scrubbingRef.current ? rawPosRef.current : selectedEnabledPos;
    let captured = false;
    if (!isTouch || effectiveAxis === 'vertical') {
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        captured = true;
      } catch {}
    }
    chipDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      isTouch,
      startRaw,
      axis: 'none',
      moved: false,
      captured,
    };
  };

  const onTriggerPointerMove = (e: PointerEvent) => {
    const d = chipDragRef.current;
    if (!d || d.pointerId !== e.pointerId || !canScrub) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);

    if (!d.moved) {
      if (d.isTouch && effectiveAxis !== 'vertical') {
        // On touch inside scrollable pages, only horizontal drags hijack into the drum so vertical page scrolling stays native.
        if (ay > 8 && ay > ax) {
          chipDragRef.current = null;
          return;
        }
        if (ax < 7 || ax < ay * 1.15) return;
        d.axis = 'horizontal';
      } else {
        if (Math.max(ax, ay) < 5) return;
        // Prefer vertical drum drag; allow horizontal drag on mono/time pickers if strongly horizontal.
        d.axis = ax > ay * 1.4 && (mono || isCustomPopover) ? 'horizontal' : 'vertical';
      }
      if (!ensureScrubStarted('drum')) {
        chipDragRef.current = null;
        return;
      }
      d.moved = true;
      if (!d.captured) {
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          d.captured = true;
        } catch {}
      }
      if (modeRef.current === 'idle') mountWheel('drum');
      else if (modeRef.current === 'drum') startDrumOpenAnim();
    }

    e.preventDefault();
    const pxPerStep = d.axis === 'horizontal' ? (stepPx ?? 26) : (stepPx ?? 32);
    const delta = d.axis === 'horizontal' ? dx / pxPerStep : -dy / pxPerStep;
    applyDrumRaw(d.startRaw + delta);
  };

  const endTriggerDrag = (e: PointerEvent, allowClick: boolean) => {
    const d = chipDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    chipDragRef.current = null;
    if (d.captured) {
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
    }
    if (d.moved) {
      armClickSuppress();
      finishScrub(true);
    } else if (!allowClick && modeRef.current === 'drum') {
      finishScrub(true);
    }
  };

  const onTriggerClick = (e: MouseEvent) => {
    if (stopClickPropagation) e.stopPropagation();
    if (disabled) return;
    if (suppressNextClick.current) {
      suppressNextClick.current = false;
      return;
    }
    if (modeRef.current === 'drum') {
      unmountWheel(false);
    }
    if (isCustomPopover) {
      setCustomOpen((v) => !v);
      return;
    }
    if (modeRef.current === 'menu') {
      closeMenuAnimated(true);
    } else {
      mountWheel('menu', onDoubleActivate && e.detail > 0 ? e : undefined);
    }
  };

  const onWheel = (e: WheelEvent) => {
    if (!canScrub) return;
    const st = stateRef.current;
    if (modeRef.current === 'menu' && st?.kind === 'menu' && st.geo.scrollable) return;
    e.preventDefault();
    if (modeRef.current === 'menu') {
      if (!ensureScrubStarted('menu')) return;
      const last = Math.max(0, options.length - 1);
      const nextRaw = clamp(rawPosRef.current + e.deltaY / 110, -SLIDE_GIVE, last + SLIDE_GIVE);
      rawPosRef.current = nextRaw;
      scrubGRef.current = slidePosition(nextRaw, last);
      layoutWheelPop(scrubGRef.current);
      latestRef.current.onScrub?.(scrubGRef.current);
    } else {
      if (!ensureScrubStarted('drum')) return;
      if (modeRef.current === 'idle') mountWheel('drum');
      else if (openKRef.current < 0.999) startDrumOpenAnim();
      applyDrumRaw(rawPosRef.current + e.deltaY / 110);
    }
    clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = setTimeout(() => finishScrub(modeRef.current === 'drum'), 200);
  };

  // ------------------------------------------------------------------ Stationary menu drag & click interactions

  const menuDragRef = useRef<{ pointerId: number; startY: number; isTouch: boolean; moved: boolean } | null>(null);

  const gAtMenuClientY = (clientY: number): number => {
    const reel = reelRef.current;
    const st = stateRef.current;
    if (!reel || !st || st.kind !== 'menu') return 0;
    const y = clientY - reel.getBoundingClientRect().top;
    const last = Math.max(0, latestRef.current.options.length - 1);
    return clamp((y - st.rowH / 2) / st.rowH, -SLIDE_GIVE, last + SLIDE_GIVE);
  };

  const idxAtMenuClientY = (clientY: number): number => {
    const reel = reelRef.current;
    const st = stateRef.current;
    if (!reel || !st || st.kind !== 'menu') return 0;
    const y = clientY - reel.getBoundingClientRect().top;
    return clamp(Math.floor(y / st.rowH), 0, Math.max(0, latestRef.current.options.length - 1));
  };

  const onMenuPointerDown = (e: PointerEvent) => {
    if (modeRef.current !== 'menu') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (editing()) e.preventDefault();
    const pop = popRef.current;
    const st = stateRef.current;
    if (!pop || !st || st.kind !== 'menu') return;
    // Allow native scrollbar interaction on scrollable menus.
    if (st.geo.scrollable && e.offsetX > pop.clientWidth - 2) return;
    e.stopPropagation();
    menuDragRef.current = { pointerId: e.pointerId, startY: e.clientY, isTouch: e.pointerType === 'touch', moved: false };
    if (variant === 'icon' && e.pointerType === 'touch') rowRefs.current[idxAtMenuClientY(e.clientY)]?.classList.add('kit-hot');
    // Touch already captures the target. Leave the option as the target for its click.
    if (e.pointerType !== 'touch') {
      try {
        pop.setPointerCapture(e.pointerId);
      } catch {}
    }
  };

  const onMenuPointerMove = (e: PointerEvent) => {
    if (modeRef.current !== 'menu') return;
    const hi = idxAtMenuClientY(e.clientY);
    const rows = rowRefs.current;
    for (let i = 0; i < rows.length; i++) {
      rows[i]?.classList.toggle('kit-hot', i === hi && !latestRef.current.options[i]?.disabled);
    }
    const md = menuDragRef.current;
    if (!md || md.pointerId !== e.pointerId) return;
    const st = stateRef.current;
    // Let touch finger scroll natively when the menu is scrollable.
    if (md.isTouch && st?.kind === 'menu' && st.geo.scrollable) return;
    if (!md.moved && Math.abs(e.clientY - md.startY) < 5) return;
    if (!md.moved) {
      if (!ensureScrubStarted('menu')) {
        menuDragRef.current = null;
        return;
      }
      md.moved = true;
    }
    const raw = gAtMenuClientY(e.clientY);
    const last = Math.max(0, latestRef.current.options.length - 1);
    rawPosRef.current = raw;
    scrubGRef.current = slidePosition(raw, last);
    layoutWheelPop(scrubGRef.current);
    latestRef.current.onScrub?.(scrubGRef.current);
  };

  const endMenuPointer = (e: PointerEvent | null, cancelled: boolean) => {
    const md = menuDragRef.current;
    if (!md) return;
    if (e && md.pointerId !== e.pointerId) return;
    menuDragRef.current = null;
    if (md.moved) {
      pointerClickHandled.current = true;
      queueMicrotask(() => (pointerClickHandled.current = false));
      finishScrub(false);
      return;
    }
    if (cancelled || !e) return;
    // A touch tap selects through the option's click. Closing on pointerup could
    // deliver that click to a link in the chat underneath the disappearing menu.
    if (md.isTouch) return;
    pointerClickHandled.current = true;
    queueMicrotask(() => (pointerClickHandled.current = false));
    selectMenuIndex(idxAtMenuClientY(e.clientY), e);
  };

  // ------------------------------------------------------------------ Keyboard navigation

  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled) return;
    const open = isCustomPopover ? customOpen : modeRef.current === 'menu';

    if (!open) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (isCustomPopover) setCustomOpen(true);
        else mountWheel('menu');
        return;
      }
      if (canScrub && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const curPos = Math.max(0, enabledIndices.indexOf(selectedIdx));
        const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const { index: nextPos, wraps } = stepIndexWithWrap(curPos, delta * 26, 26, enabledIndices.length, wrap);
        const optIdx = enabledIndices[nextPos];
        if (optIdx !== undefined) onChange(options[optIdx].value, wraps || undefined);
        return;
      }
      if (!canScrub && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        if (isCustomPopover) setCustomOpen(true);
        else mountWheel('menu');
      }
      return;
    }

    if (hideList) return;

    if (e.key === 'Tab') {
      if (isCustomPopover) closeCustom(false);
      else closeMenuAnimated(false);
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const curIdx = activeIdx >= 0 ? activeIdx : selectedIdx;
      const curPos = Math.max(0, enabledIndices.indexOf(curIdx));
      const stride = columns && (e.key === 'ArrowDown' || e.key === 'ArrowUp') ? columns : 1;
      const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? stride : -stride;
      const nextPos = clamp(curPos + dir, 0, enabledIndices.length - 1);
      const nextIdx = enabledIndices[nextPos];
      if (nextIdx !== undefined) {
        setActiveIdx(nextIdx);
        if (!isCustomPopover) {
          scrubGRef.current = nextIdx;
          rawPosRef.current = nextIdx;
          layoutWheelPop(nextIdx);
          if (!effectiveCloseOnSelect && !Object.is(options[nextIdx].value, value)) {
            onChange(options[nextIdx].value);
          }
        }
        (popRef.current?.querySelector(`[data-kit-idx="${nextIdx}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const nextIdx = e.key === 'Home' ? enabledIndices[0] : enabledIndices[enabledIndices.length - 1];
      if (nextIdx !== undefined) {
        setActiveIdx(nextIdx);
        if (!isCustomPopover) {
          scrubGRef.current = nextIdx;
          rawPosRef.current = nextIdx;
          layoutWheelPop(nextIdx);
        }
        (popRef.current?.querySelector(`[data-kit-idx="${nextIdx}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (activeIdx >= 0) {
        if (isCustomPopover) {
          const opt = options[activeIdx];
          if (opt && !opt.disabled) {
            if (!Object.is(opt.value, value)) onChange(opt.value);
            closeCustom(true);
          }
        } else {
          selectMenuIndex(activeIdx);
        }
      }
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = performance.now();
      const nextQ = now - typeBuf.current.at < 600 ? typeBuf.current.q + e.key : e.key;
      typeBuf.current = { q: nextQ, at: now };
      const hit = typeAheadMatch(options, nextQ, activeIdx);
      if (hit >= 0) {
        setActiveIdx(hit);
        if (!isCustomPopover) {
          scrubGRef.current = hit;
          rawPosRef.current = hit;
          layoutWheelPop(hit);
        }
        (popRef.current?.querySelector(`[data-kit-idx="${hit}"]`) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
      }
    }
  };

  // ------------------------------------------------------------------ Rendering helpers

  const triggerText = selectedOpt ? (selectedOpt.shortLabel ?? selectedOpt.label) : (placeholder ?? 'Select…');
  const openAny = isCustomPopover ? customOpen : mode === 'menu';

  const renderIndicator = () => {
    if (effectiveIndicator === 'none') return null;
    if (effectiveIndicator === 'grip') {
      return (
        <span class="kit-grip" aria-hidden="true">
          ↕
        </span>
      );
    }
    return (
      <svg class="kit-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m6 9 6 6 6-6" />
      </svg>
    );
  };

  const renderCustomOptions = () => {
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
                onClick={() => {
                  if (o.disabled) return;
                  if (!Object.is(o.value, value)) onChange(o.value);
                  closeCustom(true);
                }}
              >
                {o.shortLabel ?? o.label}
              </button>
            );
          })}
        </div>
      );
    }
    return null;
  };

  const renderWheelPopup = () => {
    const st = stateRef.current;
    if (mode === 'idle' || !st) return null;
    const isDrum = st.kind === 'drum';
    const rowH = st.rowH;
    const nEnabled = enabledIndices.length;

    const drumEntries: { opt: PickerOption<T>; key: string }[] = [];
    if (isDrum) {
      if (wrap) {
        for (let offset = -2; offset <= 2; offset++) {
          const virt = drumWrapCenter + offset;
          const wrappedPos = ((virt % nEnabled) + nEnabled) % nEnabled;
          const opt = options[enabledIndices[wrappedPos]];
          if (opt) drumEntries.push({ opt, key: `w-${virt}` });
        }
      } else {
        for (let i = 0; i < nEnabled; i++) {
          const opt = options[enabledIndices[i]];
          if (opt) drumEntries.push({ opt, key: `d-${i}` });
        }
      }
    }

    rowRefs.current = [];
    const kNow = openKRef.current;
    let popInitStyle: Record<string, string>;
    let reelInitStyle: Record<string, string>;
    if (isDrum) {
      const last = Math.max(0, nEnabled - 1);
      const frame = computeDrumFrame(st.anchor, st.geo, scrubGRef.current, last, rowH, kNow, wrap);
      popInitStyle = {
        left: `${st.geo.left}px`,
        width: `${st.geo.width}px`,
        top: `${frame.top}px`,
        height: `${frame.height}px`,
        '--kit-open': String(kNow),
        '--kit-row-h': `${rowH}px`,
      };
      const reelTop = wrap
        ? st.geo.innerPadY + (frame.slotTop - st.geo.innerPadY) - (frame.gVis - (Math.round(scrubGRef.current) - 2)) * rowH
        : frame.reelTop;
      reelInitStyle = { top: `${reelTop}px` };
    } else {
      const refIdx = st.closing ? st.closeIdx : st.openIdx;
      const refScroll = st.closing ? st.closeScroll : st.geo.initScroll;
      popInitStyle = {
        left: `${st.geo.left}px`,
        width: `${st.geo.width}px`,
        top: `${lerp(st.anchor.top, st.geo.targetTop, kNow)}px`,
        height: `${lerp(st.anchor.height, st.geo.targetH, kNow)}px`,
        '--kit-open': String(kNow),
        '--kit-row-h': `${rowH}px`,
      };
      reelInitStyle = {
        top: st.scrollReady ? `${st.geo.innerPadY}px` : `${lerp(st.geo.innerPadY - refIdx * rowH, st.geo.innerPadY - refScroll, kNow)}px`,
      };
    }
    const att = st.attached;
    if (att) {
      popInitStyle.borderTopLeftRadius = att.hasLeft && !att.opensUp ? '0px' : '8px';
      popInitStyle.borderBottomLeftRadius = att.hasLeft && !att.opensDown ? '0px' : '8px';
      popInitStyle.borderTopRightRadius = att.hasRight && !att.opensUp ? '0px' : '8px';
      popInitStyle.borderBottomRightRadius = att.hasRight && !att.opensDown ? '0px' : '8px';
    }

    return createPortal(
      <>
        {!isDrum && (
          <div
            class="kit-shade"
            data-overlay
            role="presentation"
            onPointerDown={(e) => {
              e.stopPropagation();
              if (editing()) e.preventDefault();
            }}
            onClick={(e) => {
              e.stopPropagation();
              closeMenuAnimated(false);
            }}
          />
        )}
        <div
          ref={popRef}
          id={!isDrum ? listId : undefined}
          role={!isDrum ? 'listbox' : undefined}
          aria-label={!isDrum ? (ariaLabel ?? title) : undefined}
          aria-hidden={isDrum ? 'true' : undefined}
          data-overlay
          style={popInitStyle}
          class={`kit-pop kit-wheel-pop ${isDrum ? 'kit-drum-mode' : 'kit-menu-mode'} ${!isDrum && st.closing ? 'kit-closing' : ''} ${!isDrum && st.closing && st.overTrigger ? 'kit-over-trigger' : ''} ${att ? 'kit-attached' : ''} ${mono ? 'mono' : ''} ${variant === 'ghost' ? 'kit-ghost-pop' : variant === 'icon' ? 'kit-icon-pop' : ''}`}
          onWheel={onWheel}
          onPointerDown={!isDrum ? onMenuPointerDown : undefined}
          onPointerMove={!isDrum ? onMenuPointerMove : undefined}
          onPointerUp={!isDrum ? (e) => endMenuPointer(e, false) : undefined}
          onPointerCancel={!isDrum ? () => endMenuPointer(null, true) : undefined}
          onLostPointerCapture={!isDrum ? () => endMenuPointer(null, true) : undefined}
          onPointerLeave={
            !isDrum
              ? () => {
                  for (const el of rowRefs.current) el?.classList.remove('kit-hot');
                }
              : undefined
          }
        >
          <div ref={innerRef} class="kit-wheel-inner" style={!isDrum && st.geo.scrollable ? { height: `${st.geo.fullH}px` } : undefined}>
            <div ref={drumSlotRef} class="kit-drum-slot" aria-hidden="true" />
            <div ref={reelRef} class="kit-wheel-reel" style={reelInitStyle}>
              <div ref={thumbRef} class="kit-wheel-thumb" aria-hidden="true" />
              {isDrum
                ? drumEntries.map(({ opt, key }, i) => (
                    <div
                      key={key}
                      ref={(el) => {
                        rowRefs.current[i] = el as unknown as HTMLButtonElement | null;
                      }}
                      class="kit-opt kit-wheel-row"
                      style={{ height: `${rowH}px` }}
                    >
                      <span class="kit-wheel-row-main">
                        {opt.leading && <span class="kit-opt-lead">{opt.leading}</span>}
                        <span class="kit-opt-lbl">{opt.shortLabel ?? opt.label}</span>
                      </span>
                      {opt.trailing && <span class="kit-opt-trail">{opt.trailing}</span>}
                    </div>
                  ))
                : options.map((opt, i) => {
                    const sel = i === selectedIdx;
                    const act = i === activeIdx;
                    const sep = i < options.length - 1 && opt.group !== undefined && options[i + 1]?.group !== undefined && opt.group !== options[i + 1].group;
                    return (
                      <button
                        key={i}
                        ref={(el) => {
                          rowRefs.current[i] = el;
                        }}
                        id={`${listId}-o-${i}`}
                        type="button"
                        role="option"
                        aria-selected={sel}
                        disabled={opt.disabled}
                        data-kit-idx={i}
                        aria-label={variant === 'icon' ? opt.label : undefined}
                        title={opt.title}
                        class={`kit-opt kit-wheel-row ${sel ? 'selected kit-cur' : ''} ${act ? 'active' : ''} ${sep ? 'kit-wheel-sep' : ''}`}
                        style={{ height: `${rowH}px` }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (pointerClickHandled.current) return;
                          selectMenuIndex(i, e);
                        }}
                      >
                        <span class="kit-wheel-row-main">
                          {opt.leading && <span class="kit-opt-lead">{opt.leading}</span>}
                          <span class="kit-opt-main">
                            <span class="kit-opt-lbl">{opt.label}</span>
                            {opt.detail && <span class="kit-opt-detail">{opt.detail}</span>}
                          </span>
                        </span>
                        {opt.trailing ? <span class="kit-opt-trail">{opt.trailing}</span> : sel && !opt.detail ? null : sel ? <Icon name="check" size={13} class="kit-opt-chk" /> : null}
                      </button>
                    );
                  })}
            </div>
          </div>
        </div>
        {att && att.hasLeft && (
          <div
            class="kit-attach-seam"
            aria-hidden="true"
            style={{
              left: `${st.geo.left - 3}px`,
              top: `${att.barTop + 1}px`,
              width: '5px',
              height: `${Math.max(0, att.barH - 2)}px`,
            }}
          />
        )}
        {att && att.hasRight && (
          <div
            class="kit-attach-seam"
            aria-hidden="true"
            style={{
              left: `${st.geo.left + st.geo.width - 2}px`,
              top: `${att.barTop + 1}px`,
              width: '5px',
              height: `${Math.max(0, att.barH - 2)}px`,
            }}
          />
        )}
      </>,
      document.body,
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup={hideList ? 'dialog' : 'listbox'}
        aria-expanded={openAny}
        aria-controls={!hideList && openAny ? listId : undefined}
        aria-activedescendant={!hideList && openAny && activeIdx >= 0 ? `${listId}-o-${activeIdx}` : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        data-track={dataTrack}
        title={title ?? (canScrub ? `${ariaLabel ?? triggerText} (click to open · drag or scroll to switch)` : undefined)}
        disabled={disabled}
        class={`kit-trigger kit-${variant} ${compact ? 'kit-compact' : ''} ${canScrub ? 'scrubbable' : ''} ${effectiveAxis === 'vertical' ? 'kit-axis-v' : ''} ${effectiveFit ? 'kit-fit' : ''} ${accented ? 'kit-accented' : ''} ${mode === 'drum' ? 'kit-hidden-under' : ''} ${mode === 'menu' ? 'kit-hidden-menu open' : ''} ${customOpen ? 'open' : ''} ${mono ? 'mono' : ''} ${!selectedOpt && placeholder ? 'placeholder' : ''} ${cls ?? ''}`}
        onPointerDown={onTriggerPointerDown}
        onPointerMove={onTriggerPointerMove}
        onPointerUp={(e) => endTriggerDrag(e, true)}
        onPointerCancel={(e) => endTriggerDrag(e, false)}
        onLostPointerCapture={(e) => endTriggerDrag(e, false)}
        onTouchStart={effectiveAxis === 'vertical' ? (e) => e.stopPropagation() : undefined}
        onWheel={onWheel}
        onClick={onTriggerClick}
        onKeyDown={onKeyDown}
        onContextMenu={
          onContextMenu
            ? (e) => {
                e.preventDefault();
                onContextMenu(e, e.currentTarget as HTMLElement);
              }
            : undefined
        }
      >
        {effectiveFit && (
          <span class="kit-size" aria-hidden="true">
            {options.map((o, i) => (
              <span key={i} class="kit-size-row">
                {o.leading && <span class="kit-opt-lead">{o.leading}</span>}
                <span>{o.shortLabel ?? o.label}</span>
                {o.trailing && <span class="kit-opt-trail">{o.trailing}</span>}
                {renderIndicator()}
              </span>
            ))}
          </span>
        )}
        {variant === 'icon' ? selectedOpt?.leading : (
          <span class={`kit-trigger-face ${effectiveFit ? 'kit-trigger-live' : ''}`}>
            <span class="kit-trigger-main">
              {selectedOpt?.leading && <span class="kit-opt-lead">{selectedOpt.leading}</span>}
              <span class="kit-trigger-lbl">{triggerText}</span>
            </span>
            {selectedOpt?.trailing && <span class="kit-opt-trail">{selectedOpt.trailing}</span>}
            {renderIndicator()}
          </span>
        )}
      </button>

      {renderWheelPopup()}

      {customOpen &&
        isCustomPopover &&
        (phone.value ? (
          <Sheet onClose={() => closeCustom(false)} label={title ?? ariaLabel ?? 'Choose'}>
            <div class="kit-sheet">
              {(title || ariaLabel) && <div class="kit-sheet-head">{title ?? ariaLabel}</div>}
              {header?.(() => closeCustom(false))}
              {renderCustomOptions()}
              {footer?.(() => closeCustom(false))}
            </div>
          </Sheet>
        ) : (
          createPortal(
            <div
              ref={popRef}
              class="kit-pop"
              data-overlay
              style={customPos ? { top: `${customPos.top}px`, left: `${customPos.left}px`, minWidth: `${customPos.minWidth}px`, maxHeight: `${customPos.maxHeight}px` } : { visibility: 'hidden' }}
            >
              {header?.(() => closeCustom(true))}
              {renderCustomOptions()}
              {footer?.(() => closeCustom(true))}
            </div>,
            document.body,
          )
        ))}
    </>
  );
}
