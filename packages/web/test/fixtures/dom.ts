/**
 * Reusable happy-dom + Preact mounting harness for web component tests.
 *
 * Installs a fresh happy-dom Window/Document onto globalThis and restores every touched global
 * descriptor on cleanup so tests never pollute the rest of the single-process `bun test` run.
 * Uses a deterministic requestAnimationFrame queue so Preact effects flush synchronously without
 * real-time waits (scripts/check-tests.ts).
 */
import { Window } from 'happy-dom';
import { type ComponentChild, options, render } from 'preact';

const WINDOW_KEYS = [
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'SVGElement',
  'Element',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'KeyboardEvent',
  'PointerEvent',
  'FocusEvent',
  'InputEvent',
  'MessageEvent',
  'MutationObserver',
  'ResizeObserver',
  'IntersectionObserver',
  'navigator',
  'location',
  'history',
  'localStorage',
  'sessionStorage',
  'getComputedStyle',
  'DOMParser',
  'DOMRect',
  'NodeFilter',
  'Range',
  'matchMedia',
  'Audio',
] as const;

type SavedGlobal = { existed: boolean; desc: PropertyDescriptor | undefined };

export interface DomEnv {
  window: Window;
  document: Document;
  container: HTMLDivElement;
  mount: (vnode: ComponentChild) => Promise<void>;
  rerender: (vnode: ComponentChild) => Promise<void>;
  flush: () => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Create an isolated happy-dom environment on globalThis and return helpers for mounting Preact
 * trees and flushing effects deterministically. Always call `await env.cleanup()` in afterEach/finally.
 */
export function createDom(url = 'http://localhost/'): DomEnv {
  const win = new Window({ url });
  const saved = new Map<string, SavedGlobal>();
  const g = globalThis as Record<string, unknown>;

  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
      saved.set(key, { existed, desc: existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined });
    }
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
  };

  setGlobal('window', win);
  for (const key of WINDOW_KEYS) {
    const val = (win as unknown as Record<string, unknown>)[key];
    if (val !== undefined) {
      setGlobal(key, typeof val === 'function' && (key === 'getComputedStyle' || key === 'matchMedia') ? (val as Function).bind(win) : val);
    }
  }

  // Ensure scrollIntoView exists on happy-dom Elements (Timeline calls it when focusing a message).
  const elProto = win.Element.prototype as unknown as { scrollIntoView?: () => void };
  if (typeof elProto.scrollIntoView !== 'function') elProto.scrollIntoView = () => {};

  // Deterministic RAF queue so Preact's useEffect / useLayoutEffect / animation callbacks flush with zero real-time waits.
  const rafs = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  const raf = (cb: FrameRequestCallback): number => {
    const id = nextRaf++;
    rafs.set(id, cb);
    return id;
  };
  const caf = (id: number): void => {
    rafs.delete(id);
  };
  setGlobal('requestAnimationFrame', raf);
  setGlobal('cancelAnimationFrame', caf);
  (win as unknown as Record<string, unknown>).requestAnimationFrame = raf;
  (win as unknown as Record<string, unknown>).cancelAnimationFrame = caf;

  const prevPreactRaf = options.requestAnimationFrame;
  options.requestAnimationFrame = (cb: () => void) => {
    raf(() => cb());
  };

  const doc = win.document as unknown as Document;
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const flush = async () => {
    for (let pass = 0; pass < 8; pass++) {
      await Promise.resolve();
      const pending = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of pending) cb(0);
      await Bun.sleep(0);
      if (rafs.size === 0 && pass >= 1) break;
    }
  };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      render(null, container);
      await flush();
    } finally {
      rafs.clear();
      options.requestAnimationFrame = prevPreactRaf;
      win.happyDOM.cancelAsync();
      for (const [key, { existed, desc }] of saved) {
        if (existed && desc) Object.defineProperty(globalThis, key, desc);
        else delete g[key];
      }
      saved.clear();
      await win.happyDOM.close();
    }
  };

  const mount = async (vnode: ComponentChild) => {
    render(vnode, container);
    await flush();
  };

  return {
    window: win,
    document: doc,
    container,
    mount,
    rerender: mount,
    flush,
    cleanup,
  };
}
