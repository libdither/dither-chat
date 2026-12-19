import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';

export interface Toast {
  id: number;
  title: string;
  body: string;
  conversationId?: string;
  reasons?: string[];
  kind?: 'notify' | 'error' | 'info';
  /** A notification's sender picture (a hub media path) and network. */
  icon?: string;
  network?: P.Network;
  /** What a tap does when opening the conversation alone would not be enough. */
  action?: () => void;
  /** What the tap does, shown on the toast ("Undo"). */
  actionLabel?: string;
  /** The chat it is about (`openChat()` when it was made): it goes when you leave that chat, its Undo with it. */
  chat?: string;
}

export const DEFAULT_TOAST_MS = 6000;
export const ERROR_TOAST_MS = 12_000;
export const MAX_TOASTS = 4;

export interface ToastClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realClock: ToastClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface ToastTimer {
  remaining: number;
  startedAt: number | null;
  handle: unknown | null;
  holds: Set<string>;
}

/**
 * Toast stack with pausable auto-dismiss timers and priority-aware eviction.
 * Error and actionable toasts outlive routine ones when the stack is full, and hovering or focusing a toast pauses
 * its countdown until every hold is released.
 */
export function createToastStore(clock: ToastClock = realClock) {
  const toasts = signal<Toast[]>([]);
  const timers = new Map<number, ToastTimer>();
  let seq = 0;

  const clearTimer = (id: number) => {
    const entry = timers.get(id);
    if (!entry) return;
    if (entry.handle !== null) clock.clearTimeout(entry.handle);
    timers.delete(id);
  };

  const dismissToast = (id: number) => {
    clearTimer(id);
    const list = toasts.peek();
    if (list.some((x) => x.id === id)) toasts.value = list.filter((x) => x.id !== id);
  };

  const dismissToastsWhere = (pred: (t: Toast) => boolean) => {
    const list = toasts.peek();
    const dropped = list.filter(pred);
    if (!dropped.length) return;
    for (const t of dropped) clearTimer(t.id);
    toasts.value = list.filter((t) => !pred(t));
  };

  const armTimer = (id: number, entry: ToastTimer) => {
    if (!Number.isFinite(entry.remaining)) return;
    entry.startedAt = clock.now();
    entry.handle = clock.setTimeout(() => {
      entry.handle = null;
      entry.startedAt = null;
      dismissToast(id);
    }, entry.remaining);
  };

  /** Lower priority is evicted first when the visible stack is full; ties evict the oldest toast. */
  const priorityOf = (t: Toast): number => {
    const actionable = Boolean(t.actionLabel || (t.action && t.kind !== 'notify'));
    let score = t.kind === 'error' ? (actionable ? 3 : 2) : actionable ? 1 : 0;
    const entry = timers.get(t.id);
    if (entry && entry.holds.size > 0) score += 4;
    return score;
  };

  const evictIndex = (list: Toast[]): number => {
    let best = 0;
    let bestScore = priorityOf(list[0]!);
    for (let i = 1; i < list.length; i++) {
      const score = priorityOf(list[i]!);
      if (score < bestScore) {
        best = i;
        bestScore = score;
      }
    }
    return best;
  };

  const toast = (t: Omit<Toast, 'id'>, ms?: number): number => {
    const id = ++seq;
    const fallback = t.kind === 'error' ? ERROR_TOAST_MS : DEFAULT_TOAST_MS;
    const duration = ms === undefined || Number.isNaN(ms) ? fallback : ms;
    const next = toasts.peek().slice();
    while (next.length >= MAX_TOASTS) {
      const idx = evictIndex(next);
      const [dropped] = next.splice(idx, 1);
      if (dropped) clearTimer(dropped.id);
    }
    next.push({ ...t, id });
    toasts.value = next;

    const entry: ToastTimer = {
      remaining: Number.isFinite(duration) ? Math.max(0, duration) : Infinity,
      startedAt: null,
      handle: null,
      holds: new Set(),
    };
    timers.set(id, entry);
    armTimer(id, entry);
    return id;
  };

  const pauseToast = (id: number, reason = 'hover') => {
    const entry = timers.get(id);
    if (!entry) return;
    const wasRunning = entry.holds.size === 0;
    entry.holds.add(reason);
    if (wasRunning && entry.handle !== null) {
      clock.clearTimeout(entry.handle);
      entry.handle = null;
      const elapsed = entry.startedAt === null ? 0 : Math.max(0, clock.now() - entry.startedAt);
      entry.remaining = Math.max(0, entry.remaining - elapsed);
      entry.startedAt = null;
    }
  };

  const resumeToast = (id: number, reason = 'hover') => {
    const entry = timers.get(id);
    if (!entry) return;
    entry.holds.delete(reason);
    if (entry.holds.size > 0 || entry.handle !== null) return;
    if (!Number.isFinite(entry.remaining)) return;
    if (entry.remaining <= 0) {
      dismissToast(id);
      return;
    }
    armTimer(id, entry);
  };

  const isToastPaused = (id: number): boolean => (timers.get(id)?.holds.size ?? 0) > 0;

  return { toasts, toast, dismissToast, dismissToastsWhere, pauseToast, resumeToast, isToastPaused };
}

export const { toasts, toast, dismissToast, dismissToastsWhere, pauseToast, resumeToast, isToastPaused } = createToastStore();
