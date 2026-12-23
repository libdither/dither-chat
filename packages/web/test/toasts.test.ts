/**
 * Toast timers, priority eviction, and DOM accessibility semantics (toasts.ts, ui/Toasts.tsx).
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { h, render } from 'preact';
import { phoneMock } from './fixtures/phone.ts';
import { navigated, stateMock } from './fixtures/state.ts';
import {
  createToastStore,
  DEFAULT_TOAST_MS,
  dismissToastsWhere,
  ERROR_TOAST_MS,
  isToastPaused,
  MAX_TOASTS,
  toast,
  toasts,
  type ToastClock,
} from '../src/toasts.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { Toasts } = await import('../src/ui/Toasts.tsx');

// ------------------------------------------------------------------ virtual clock

interface Scheduled {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

function makeClock(start = 1000) {
  let now = start;
  let nextId = 1;
  const jobs = new Map<number, Scheduled>();
  const clock: ToastClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      jobs.set(id, { id, at: now + ms, fn, cleared: false });
      return id;
    },
    clearTimeout: (handle) => {
      const j = jobs.get(handle as number);
      if (j) j.cleared = true;
      jobs.delete(handle as number);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let next: Scheduled | null = null;
      for (const j of jobs.values()) {
        if (!j.cleared && j.at <= target && (!next || j.at < next.at || (j.at === next.at && j.id < next.id))) next = j;
      }
      if (!next) break;
      now = next.at;
      jobs.delete(next.id);
      next.fn();
    }
    now = target;
  };
  const activeTimers = () => jobs.size;
  return { clock, advance, activeTimers };
}

// ------------------------------------------------------------------ minimal DOM harness for Preact

class FakeNode {
  parentNode: FakeElement | null = null;
  nodeType: number;
  data = '';
  constructor(nodeType: number, data = '') {
    this.nodeType = nodeType;
    this.data = data;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  childNodes: FakeNode[] = [];
  attrs = new Map<string, string>();
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
  listeners = new Map<string, { fn: (e: any) => void; capture: boolean }[]>();
  onclick = null;
  onpointerenter = null;
  onpointerleave = null;
  onfocusin = null;
  onfocusout = null;
  ontouchstart = null;
  ontouchmove = null;
  ontouchend = null;
  ontouchcancel = null;
  private _innerHTML = '';

  constructor(tag: string) {
    super(1);
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get className() {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
  }
  get type() {
    return this.attrs.get('type') ?? '';
  }
  set type(v: string) {
    this.attrs.set('type', v);
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
    this.childNodes = [];
  }
  override get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  override set textContent(v: string) {
    this.childNodes = v ? [new FakeNode(3, String(v))] : [];
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = before ? this.childNodes.indexOf(before) : -1;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const key = type.toLowerCase();
    const list = this.listeners.get(key) ?? [];
    list.push({ fn, capture: Boolean(capture) });
    this.listeners.set(key, list);
  }
  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const key = type.toLowerCase();
    const list = this.listeners.get(key);
    if (!list) return;
    const idx = list.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
    if (idx >= 0) list.splice(idx, 1);
  }
  findAll(pred: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    for (const c of this.childNodes) {
      if (c instanceof FakeElement) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
  hasClass(cls: string) {
    return this.className.split(/\s+/).includes(cls);
  }
}

function dispatch(target: FakeElement, type: string, init: Record<string, unknown> = {}, bubbles = true) {
  const path: FakeElement[] = [];
  for (let cur: FakeElement | null = target; cur; cur = cur.parentNode) path.push(cur);
  let stopped = false;
  let defaultPrevented = false;
  const ev = {
    type,
    target,
    currentTarget: target,
    defaultPrevented: false,
    stopPropagation() {
      stopped = true;
    },
    preventDefault() {
      defaultPrevented = true;
      ev.defaultPrevented = true;
    },
    ...init,
  };
  const key = type.toLowerCase();
  for (const el of [...path].reverse()) {
    if (stopped) break;
    ev.currentTarget = el;
    for (const l of el.listeners.get(key) ?? []) if (l.capture) l.fn.call(el, ev);
  }
  const targets = bubbles ? path : [target];
  for (const el of targets) {
    if (stopped) break;
    ev.currentTarget = el;
    for (const l of el.listeners.get(key) ?? []) if (!l.capture) l.fn.call(el, ev);
  }
  return { defaultPrevented };
}

const origDocument = (globalThis as any).document;
const origInnerWidth = (globalThis as any).innerWidth;
const origInnerHeight = (globalThis as any).innerHeight;

function mountToasts() {
  const root = new FakeElement('div');
  (globalThis as any).document = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeNode(3, text),
    querySelectorAll: () => [],
  };
  (globalThis as any).innerWidth = 1400;
  (globalThis as any).innerHeight = 900;
  render(h(Toasts, null), root as unknown as Element);
  return {
    root,
    rerender: () => render(h(Toasts, null), root as unknown as Element),
    unmount: () => render(null, root as unknown as Element),
  };
}

afterEach(() => {
  dismissToastsWhere(() => true);
  navigated.length = 0;
  (globalThis as any).document = origDocument;
  (globalThis as any).innerWidth = origInnerWidth;
  (globalThis as any).innerHeight = origInnerHeight;
});

// ------------------------------------------------------------------ timer & pause/resume tests

describe('toast store timers and pause/resume', () => {
  test('info toasts expire at DEFAULT_TOAST_MS and error toasts at ERROR_TOAST_MS', () => {
    const { clock, advance, activeTimers } = makeClock();
    const s = createToastStore(clock);

    const infoId = s.toast({ kind: 'info', title: 'Pinned', body: '' });
    const errId = s.toast({ kind: 'error', title: 'Could not send', body: 'Check connection and retry.' });
    expect(s.toasts.value.map((t) => t.id)).toEqual([infoId, errId]);

    advance(DEFAULT_TOAST_MS - 1);
    expect(s.toasts.value.map((t) => t.id)).toEqual([infoId, errId]);

    advance(1);
    expect(s.toasts.value.map((t) => t.id)).toEqual([errId]);

    advance(ERROR_TOAST_MS - DEFAULT_TOAST_MS - 1);
    expect(s.toasts.value.map((t) => t.id)).toEqual([errId]);

    advance(1);
    expect(s.toasts.value).toEqual([]);
    expect(activeTimers()).toBe(0);
  });

  test('an equal timestamp restarts a running timer, and a late older message leaves the new deadline alone', () => {
    const { clock, advance, activeTimers } = makeClock();
    const s = createToastStore(clock);
    const banner = (body: string, ts: number) => s.toast({
      kind: 'notify', title: 'Chat', body, conversationId: 'cnv_1', message: { conversationId: 'cnv_1', ts },
    }, 8000);
    const id = banner('First', 2);
    advance(7000);
    expect(banner('Second', 2)).toBe(id);
    expect(activeTimers()).toBe(1);
    advance(7999);
    expect(banner('Delayed', 1)).toBe(id);
    expect(s.toasts.value.map((t) => t.body)).toEqual(['Second']);
    advance(1);
    expect(s.toasts.value).toEqual([]);
    expect(activeTimers()).toBe(0);
  });

  test('a replacement at capacity keeps the focused banner and restarts only its timer', () => {
    const { clock, advance, activeTimers } = makeClock();
    const s = createToastStore(clock);
    const banner = (body: string) => s.toast({
      kind: 'notify', title: 'Chat', body, conversationId: 'cnv_1', message: { conversationId: 'cnv_1' },
    }, 8000);
    const id = banner('First');
    for (let i = 0; i < MAX_TOASTS - 1; i++) s.toast({ kind: 'notify', title: 'Other', body: String(i) }, 9000);
    advance(7000);
    s.pauseToast(id, 'focus');
    expect(banner('Second')).toBe(id);
    expect(s.toasts.value.map((t) => t.body)).toEqual(['Second', '0', '1', '2']);
    advance(10_000);
    expect(s.toasts.value.map((t) => t.body)).toEqual(['Second']);
    expect(activeTimers()).toBe(0);
    s.resumeToast(id, 'focus');
    expect(activeTimers()).toBe(1);
    advance(7999);
    expect(s.toasts.value).toHaveLength(1);
    advance(1);
    expect(s.toasts.value).toEqual([]);
    expect(activeTimers()).toBe(0);
  });

  test('pauseToast tracks remaining ms across hover and resumes cleanly on leave', () => {
    const { clock, advance, activeTimers } = makeClock();
    const s = createToastStore(clock);

    const id = s.toast({ kind: 'info', title: 'Archived', body: '', actionLabel: 'Undo', action: () => {} }, 5000);
    advance(2000);
    s.pauseToast(id, 'hover');

    // Long hover well past the original 5s deadline never dismisses the toast.
    advance(60_000);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);
    expect(activeTimers()).toBe(0);

    // Resuming runs only the remaining 3000ms.
    s.resumeToast(id, 'hover');
    advance(2999);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);

    advance(1);
    expect(s.toasts.value).toEqual([]);
    expect(activeTimers()).toBe(0);
  });

  test('independent hover and focus holds keep a toast paused until both release', () => {
    const { clock, advance } = makeClock();
    const s = createToastStore(clock);

    const id = s.toast({ kind: 'error', title: 'Not sent', body: 'Network down.' }, 10_000);
    advance(4000);
    s.pauseToast(id, 'hover');
    s.pauseToast(id, 'focus');

    // Pointer leaves while keyboard focus is still on the toast: stays paused.
    s.resumeToast(id, 'hover');
    advance(20_000);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);

    // Focus leaves: resumes the remaining 6000ms.
    s.resumeToast(id, 'focus');
    advance(5999);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);
    advance(1);
    expect(s.toasts.value).toEqual([]);
  });

  test('multiple pause/resume cycles preserve exact remaining lifetime', () => {
    const { clock, advance } = makeClock();
    const s = createToastStore(clock);

    const id = s.toast({ kind: 'info', title: 'Saved', body: '' }, 4000);
    advance(1000);
    s.pauseToast(id, 'hover');
    advance(5000);
    s.resumeToast(id, 'hover');

    advance(1500);
    s.pauseToast(id, 'focus');
    advance(5000);
    s.resumeToast(id, 'focus');

    // 4000 - 1000 - 1500 = 1500ms left.
    advance(1499);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);
    advance(1);
    expect(s.toasts.value).toEqual([]);
  });

  test('manual dismissal and chat-leave dismissal cancel pending timers', () => {
    const { clock, activeTimers } = makeClock();
    const s = createToastStore(clock);

    const a = s.toast({ kind: 'info', title: 'A', body: '', chat: 'cnv_1' }, 6000);
    const b = s.toast({ kind: 'info', title: 'B', body: '', chat: 'cnv_2' }, 6000);
    expect(activeTimers()).toBe(2);

    s.dismissToast(a);
    expect(s.toasts.value.map((t) => t.id)).toEqual([b]);
    expect(activeTimers()).toBe(1);

    s.dismissToastsWhere((t) => t.chat === 'cnv_2');
    expect(s.toasts.value).toEqual([]);
    expect(activeTimers()).toBe(0);
  });

  test('sticky toasts (ms = Infinity) stay until explicitly dismissed', () => {
    const { clock, advance, activeTimers } = makeClock();
    const s = createToastStore(clock);

    const id = s.toast({ kind: 'error', title: 'Sticky', body: 'Stays put.' }, Infinity);
    advance(1_000_000);
    expect(s.toasts.value.map((t) => t.id)).toEqual([id]);
    expect(activeTimers()).toBe(0);
    s.dismissToast(id);
    expect(s.toasts.value).toEqual([]);
  });
});

// ------------------------------------------------------------------ eviction priority tests

describe('toast eviction priority', () => {
  test('routine toasts are evicted before unread errors and active Undo toasts', () => {
    const { clock, activeTimers } = makeClock();
    const s = createToastStore(clock);

    const err = s.toast({ kind: 'error', title: 'Send failed', body: 'Try again.' });
    const undo = s.toast({ kind: 'info', title: 'No reply needed', body: '', actionLabel: 'Undo', action: () => {} });
    s.toast({ kind: 'info', title: 'Pinned', body: '' });
    const info2 = s.toast({ kind: 'info', title: 'Copied', body: '' });
    expect(s.toasts.value.length).toBe(MAX_TOASTS);

    // Adding another routine toast evicts oldest routine toast (info1), keeping error and undo.
    const info3 = s.toast({ kind: 'info', title: 'Saved', body: '' });
    expect(s.toasts.value.map((t) => t.id)).toEqual([err, undo, info2, info3]);

    // Adding a routine notify toast evicts info2, still keeping error and undo.
    const notify1 = s.toast({ kind: 'notify', title: 'Ann Lee', body: 'Hello', conversationId: 'cnv_1' });
    expect(s.toasts.value.map((t) => t.id)).toEqual([err, undo, info3, notify1]);

    // Evicted toasts had their timers cleaned up.
    expect(activeTimers()).toBe(MAX_TOASTS);
  });

  test('actionable Undo toasts are evicted before errors when no routine toast remains', () => {
    const { clock } = makeClock();
    const s = createToastStore(clock);

    const err = s.toast({ kind: 'error', title: 'Failed', body: 'Details.' });
    s.toast({ kind: 'info', title: 'Undo 1', body: '', actionLabel: 'Undo', action: () => {} });
    const undo2 = s.toast({ kind: 'info', title: 'Undo 2', body: '', actionLabel: 'Undo', action: () => {} });
    const undo3 = s.toast({ kind: 'info', title: 'Undo 3', body: '', actionLabel: 'Undo', action: () => {} });

    const info = s.toast({ kind: 'info', title: 'Routine', body: '' });
    expect(s.toasts.value.map((t) => t.id)).toEqual([err, undo2, undo3, info]);
  });

  test('a paused (hovered/focused) toast is protected from eviction while unpaused toasts exist', () => {
    const { clock } = makeClock();
    const s = createToastStore(clock);

    const info1 = s.toast({ kind: 'info', title: 'Reading this', body: '' });
    s.toast({ kind: 'info', title: 'Second', body: '' });
    const info3 = s.toast({ kind: 'info', title: 'Third', body: '' });
    const info4 = s.toast({ kind: 'info', title: 'Fourth', body: '' });

    s.pauseToast(info1, 'hover');
    const info5 = s.toast({ kind: 'info', title: 'Fifth', body: '' });
    expect(s.toasts.value.map((t) => t.id)).toEqual([info1, info3, info4, info5]);
  });
});

// ------------------------------------------------------------------ Toasts DOM semantics tests

describe('Toasts component DOM semantics and interactions', () => {
  test('live region attributes stay mounted and toasts use div + alert/status with no nested buttons', () => {
    const view = mountToasts();
    const container = view.root.findAll((el) => el.hasClass('toasts'))[0];
    expect(container).toBeDefined();
    expect(container!.getAttribute('aria-live')).toBe('polite');
    expect(container!.getAttribute('aria-atomic')).toBe('false');

    let undone = 0;
    toast({ kind: 'info', title: 'No reply needed', body: 'It no longer waits on you.', actionLabel: 'Undo', action: () => undone++ }, Infinity);
    toast({ kind: 'error', title: 'Could not send', body: 'Line one. Line two. Line three.' }, Infinity);
    toast({ kind: 'notify', title: 'Ann Lee', body: 'See you soon', conversationId: 'cnv_9', network: 'signal' }, Infinity);
    view.rerender();

    const items = container!.findAll((el) => el.hasClass('toast'));
    expect(items.length).toBe(3);

    // Every toast is a <div>, never a <button>.
    for (const item of items) expect(item.localName).toBe('div');
    expect(items[0]!.getAttribute('role')).toBe('status');
    expect(items[1]!.getAttribute('role')).toBe('alert');
    expect(items[2]!.getAttribute('role')).toBe('status');

    // No nested interactive controls anywhere inside any button.
    const buttons = container!.findAll((el) => el.localName === 'button');
    for (const btn of buttons) {
      expect(btn.getAttribute('type')).toBe('button');
      const nested = btn.findAll((el) => el.localName === 'button' || el.getAttribute('role') === 'button');
      expect(nested).toEqual([]);
    }

    // Undo toast: clicking body text does NOT trigger Undo or dismiss; clicking × does NOT trigger Undo; clicking Undo does.
    const undoCard = items[0]!;
    const undoText = undoCard.findAll((el) => el.hasClass('toast-text'))[0]!;
    const undoBtn = undoCard.findAll((el) => el.hasClass('toast-action'))[0]!;
    const undoClose = undoCard.findAll((el) => el.hasClass('toast-x'))[0]!;
    expect(undoBtn.localName).toBe('button');
    expect(undoBtn.textContent).toBe('Undo');
    expect(undoClose.localName).toBe('button');
    expect(undoClose.getAttribute('aria-label')).toBe('Dismiss');

    dispatch(undoText, 'click');
    dispatch(undoCard, 'click');
    expect(undone).toBe(0);
    expect(toasts.value.length).toBe(3);

    dispatch(undoBtn, 'click');
    expect(undone).toBe(1);
    expect(toasts.value.length).toBe(2);

    // Error toast: body is not inside a button; dismiss button closes it.
    view.rerender();
    const errCard = container!.findAll((el) => el.hasClass('error'))[0]!;
    expect(errCard.findAll((el) => el.hasClass('toast-main'))).toEqual([]);
    const errClose = errCard.findAll((el) => el.hasClass('toast-x'))[0]!;
    dispatch(errClose, 'click');
    expect(toasts.value.length).toBe(1);

    // Notify toast: toast-main navigates to conversation and dismisses; toast-x is a separate sibling button.
    view.rerender();
    const notifyCard = container!.findAll((el) => el.hasClass('notify'))[0]!;
    const notifyMain = notifyCard.findAll((el) => el.hasClass('toast-main'))[0]!;
    expect(notifyMain.localName).toBe('button');
    dispatch(notifyMain, 'click');
    expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_9' }]);
    expect(toasts.value.length).toBe(0);

    view.unmount();
  });

  test('a replacement preserves the focused element and uses only the new tap action', () => {
    const view = mountToasts();
    const main = () => view.root.findAll((el) => el.hasClass('toast-main'))[0]!;
    const banner = (body: string, action?: () => void) => toast({
      kind: 'notify', title: 'Chat', body, conversationId: 'cnv_1', message: { conversationId: 'cnv_1' }, action,
    });
    const opened: string[] = [];
    try {
      for (const custom of [true, false]) {
        const id = banner('First', () => opened.push('First'));
        view.rerender();
        const button = main();
        dispatch(button, 'focusin');
        banner('Second', custom ? () => opened.push('Second') : undefined);
        view.rerender();
        expect(main()).toBe(button);
        expect(isToastPaused(id)).toBe(true);
        dispatch(button, 'click');
        expect(toasts.value).toHaveLength(0);
      }
      expect(opened).toEqual(['Second']);
      expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_1' }]);
    } finally {
      view.unmount();
    }
  });

  test('a follow-up during a swipe animation gets a fresh element and survives the scheduled dismissal', () => {
    const view = mountToasts();
    const card = () => view.root.findAll((el) => el.hasClass('toast'))[0]!;
    const banner = (body: string) => toast({
      kind: 'notify', title: 'Chat', body, conversationId: 'cnv_1', message: { conversationId: 'cnv_1' },
    });
    const old = banner('First');
    try {
      view.rerender();
      const first = card();
      dispatch(first, 'touchstart', { touches: [{ clientX: 20, clientY: 30 }] });
      dispatch(first, 'touchmove', { touches: [{ clientX: 190, clientY: 30 }] });
      dispatch(first, 'touchend');
      expect(first.style.opacity).toBe('0');
      const next = banner('Next');
      view.rerender();
      expect(card()).not.toBe(first);
      dismissToastsWhere((t) => t.id === old);
      expect(toasts.value.map((t) => t.id)).toEqual([next]);
    } finally {
      view.unmount();
    }
  });

  test('clicking Dismiss on an Undo toast never invokes Undo', () => {
    const view = mountToasts();
    let undone = 0;
    toast({ kind: 'info', title: 'Archived', body: '', actionLabel: 'Undo', action: () => undone++ }, Infinity);
    view.rerender();

    const closeBtn = view.root.findAll((el) => el.hasClass('toast-x'))[0]!;
    dispatch(closeBtn, 'click');
    expect(undone).toBe(0);
    expect(toasts.value.length).toBe(0);

    view.unmount();
  });

  test('pointer hover and focus-within wire up pause and resume on the toast card', () => {
    const view = mountToasts();
    const id = toast({ kind: 'info', title: 'Marked', body: 'Details', actionLabel: 'Undo', action: () => {} }, 60_000);
    view.rerender();

    const card = view.root.findAll((el) => el.hasClass('toast'))[0]!;
    const actionBtn = card.findAll((el) => el.hasClass('toast-action'))[0]!;
    const closeBtn = card.findAll((el) => el.hasClass('toast-x'))[0]!;

    expect(isToastPaused(id)).toBe(false);

    // Mouse hover pauses, leave resumes; touch pointerenter is ignored.
    dispatch(card, 'pointerenter', { pointerType: 'mouse' }, false);
    expect(isToastPaused(id)).toBe(true);
    dispatch(card, 'pointerleave', { pointerType: 'mouse' }, false);
    expect(isToastPaused(id)).toBe(false);
    dispatch(card, 'pointerenter', { pointerType: 'touch' }, false);
    expect(isToastPaused(id)).toBe(false);

    // Focus-in pauses; moving focus between buttons inside the toast stays paused; leaving resumes.
    dispatch(actionBtn, 'focusin', {});
    expect(isToastPaused(id)).toBe(true);
    dispatch(actionBtn, 'focusout', { relatedTarget: closeBtn });
    expect(isToastPaused(id)).toBe(true);
    dispatch(closeBtn, 'focusout', { relatedTarget: null });
    expect(isToastPaused(id)).toBe(false);

    view.unmount();
  });

  test('the toast stylesheet keeps toast text selectable and removes 2-line clamping on error toasts', () => {
    const css = readFileSync(new URL('../src/styles/toasts.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.toast-text\s*\{[^}]*user-select:\s*text;/);
    expect(css).toMatch(/\.toast\.error\s+\.toast-text\s+span\s*\{[^}]*-webkit-line-clamp:\s*unset;/);
  });
});
