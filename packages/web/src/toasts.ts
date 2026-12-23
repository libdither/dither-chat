import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';

export interface Toast {
  id: number;
  title: string;
  body: string;
  conversationId?: string;
  /** Only a chat or email message shares a banner with updates to its conversation. */
  message?: Pick<Extract<P.ClientEvent, { t: 'notify' }>, 'conversationId' | 'mailThreadId' | 'ts'>;
  reasons?: string[];
  kind?: 'notify' | 'error' | 'info';
  /** A notification's sender picture (a hub media path) and network. */
  icon?: string;
  network?: P.Network;
  /** What a tap does when opening the conversation alone would not be enough. */
  action?: () => void;
  /** What the tap does, shown on the toast ("Undo"). */
  actionLabel?: string;
  /** The conversation that was open when this toast was made. Leaving it closes the toast and its Undo. */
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
    return entry;
  };

  const dismissToast = (id: number) => {
    clearTimer(id);
    const list = toasts.peek();
    if (list.some((x) => x.id === id)) toasts.value = list.filter((x) => x.id !== id);
  };

  const dismissToastsWhere = (pred: (t: Toast) => boolean) => {
    const list = toasts.peek();
    const kept = list.filter((t) => {
      if (!pred(t)) return true;
      clearTimer(t.id);
      return false;
    });
    if (kept.length !== list.length) toasts.value = kept;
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
    const fallback = t.kind === 'error' ? ERROR_TOAST_MS : DEFAULT_TOAST_MS;
    const duration = ms === undefined || Number.isNaN(ms) ? fallback : ms;
    const next = toasts.peek().slice();
    // Meeting reminders arrive as distinct messages in a single Calendar chat.
    const target = t.network !== 'calendar' && t.message?.conversationId;
    const index = target ? next.findIndex((x) => x.message?.conversationId === target) : -1;
    const previous = next[index];
    if (previous && (previous.message?.ts ?? -Infinity) > (t.message?.ts ?? Infinity)) return previous.id;

    // Keep the same element under the pointer or keyboard focus, with a full countdown for the new text.
    // A completed swipe has already hidden the element and scheduled dismissal by ID.
    const timer = previous && clearTimer(previous.id);
    const reuse = previous && !timer?.holds.has('leaving');
    const id = reuse ? previous.id : ++seq;
    const holds = (reuse && timer?.holds) || new Set<string>();
    if (!previous && next.length >= MAX_TOASTS) clearTimer(next.splice(evictIndex(next), 1)[0]!.id);
    next[previous ? index : next.length] = { ...t, id };

    const entry: ToastTimer = {
      remaining: Number.isFinite(duration) ? Math.max(0, duration) : Infinity,
      startedAt: null,
      handle: null,
      holds,
    };
    timers.set(id, entry);
    if (!holds.size) armTimer(id, entry);
    toasts.value = next;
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
