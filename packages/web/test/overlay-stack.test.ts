/**
 * Unit tests for the unified LIFO overlay & Escape stack (phone.ts + escape.ts)
 * and Pager overlay swipe blocking (Pager.ts isBlockedByOverlay / OVERLAY_SELECTOR).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { stateMock } from './fixtures/state.ts';
import {
  blockingLayerCount,
  closeTopLayer,
  dropLayer,
  isTopLayer,
  layerCount,
  pushLayer,
  pushOverlay,
  targetInTopLayer,
} from '../src/phone.ts';
import { installEscape } from '../src/escape.ts';

mock.module('../src/state.ts', stateMock);
const { isBlockedByOverlay, OVERLAY_SELECTOR } = await import('../src/ui/Pager.ts');

let dom: DomEnv;
const cleanupIds: number[] = [];
let uninstallEscape: (() => void) | null = null;

// Deterministic timer queue so installEscape's `setTimeout(..., 0)` flushes synchronously without real-time waits.
let realSetTimeout: typeof setTimeout;
let realClearTimeout: typeof clearTimeout;
let timerSeq = 1;
const queuedTimers = new Map<number, () => void>();

function flushTimers() {
  for (let pass = 0; pass < 4 && queuedTimers.size > 0; pass++) {
    const batch = [...queuedTimers.entries()];
    queuedTimers.clear();
    for (const [, fn] of batch) fn();
  }
}

function track(id: number): number {
  cleanupIds.push(id);
  return id;
}

function fireEscape(
  target: EventTarget,
  opts: { isComposing?: boolean; keyCode?: number; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    altKey: opts.altKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
  });
  if (opts.isComposing) Object.defineProperty(ev, 'isComposing', { value: true });
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  target.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  dom = createDom('http://localhost/#/inbox');
  cleanupIds.length = 0;
  uninstallEscape = null;
  queuedTimers.clear();
  realSetTimeout = globalThis.setTimeout;
  realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => {
    const id = timerSeq++;
    queuedTimers.set(id, () => fn());
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) queuedTimers.delete(id as unknown as number);
  }) as typeof clearTimeout;
});

afterEach(async () => {
  uninstallEscape?.();
  uninstallEscape = null;
  while (cleanupIds.length) dropLayer(cleanupIds.pop()!);
  while (layerCount() > 0) closeTopLayer();
  flushTimers();
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  await dom.cleanup();
});

describe('unified LIFO overlay and Escape stack', () => {
  test('Escape dismisses stacked history layers and non-history overlays strictly top-first, one per press', () => {
    const closed: string[] = [];
    let leftPage = 0;

    const modal1 = dom.document.createElement('div');
    const modal2 = dom.document.createElement('div');
    const pop = dom.document.createElement('div');
    dom.document.body.append(modal1, modal2, pop);

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => true,
      leave: () => leftPage++,
    });

    const id1 = track(pushLayer(() => { closed.push('modal1'); dropLayer(id1); }, { contains: (el) => !!el && modal1.contains(el) }));
    const id2 = track(pushLayer(() => { closed.push('modal2'); dropLayer(id2); }, { contains: (el) => !!el && modal2.contains(el) }));
    const id3 = track(pushOverlay(() => { closed.push('pop'); dropLayer(id3); }, { contains: (el) => !!el && pop.contains(el) }));

    expect(layerCount()).toBe(3);
    expect(isTopLayer(id3)).toBe(true);
    expect(isTopLayer(id2)).toBe(false);

    // First Escape closes only the topmost non-history popover.
    fireEscape(pop);
    flushTimers();
    expect(closed).toEqual(['pop']);
    expect(layerCount()).toBe(2);
    expect(isTopLayer(id2)).toBe(true);

    // Second Escape closes modal2 only (history.back -> popstate).
    fireEscape(modal2);
    flushTimers();
    expect(closed).toEqual(['pop', 'modal2']);
    expect(layerCount()).toBe(1);
    expect(isTopLayer(id1)).toBe(true);

    // Third Escape closes modal1 only.
    fireEscape(modal1);
    flushTimers();
    expect(closed).toEqual(['pop', 'modal2', 'modal1']);
    expect(layerCount()).toBe(0);
    expect(leftPage).toBe(0);

    // Fourth Escape with no overlays left leaves the page.
    fireEscape(dom.document.body);
    flushTimers();
    expect(leftPage).toBe(1);
  });

  test('Escape fired outside the top layer is intercepted in capture phase so underlying controls never steal it', () => {
    const closed: string[] = [];
    let underlyingListenerRan = 0;

    const underlying = dom.document.createElement('input');
    const topOverlay = dom.document.createElement('div');
    dom.document.body.append(underlying, topOverlay);

    underlying.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        underlyingListenerRan++;
        e.preventDefault();
      }
    });

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => false,
      leave: () => {},
    });

    const id = track(
      pushOverlay(
        () => {
          closed.push('top');
          dropLayer(id);
        },
        { contains: (el) => !!el && topOverlay.contains(el) },
      ),
    );

    const ev = fireEscape(underlying);
    flushTimers();
    expect(ev.defaultPrevented).toBe(true);
    expect(underlyingListenerRan).toBe(0);
    expect(closed).toEqual(['top']);
    expect(layerCount()).toBe(0);
  });

  test('an inner control inside the top layer calling preventDefault handles Escape before closing the layer', () => {
    const closed: string[] = [];
    const modal = dom.document.createElement('div');
    const innerInput = dom.document.createElement('input');
    modal.append(innerInput);
    dom.document.body.append(modal);

    let cleared = false;
    innerInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !cleared) {
        cleared = true;
        e.preventDefault();
      }
    });

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => false,
      leave: () => {},
    });

    const id = track(
      pushLayer(
        () => {
          closed.push('modal');
          dropLayer(id);
        },
        { contains: (el) => !!el && modal.contains(el) },
      ),
    );

    // First Escape clears the inner input and does NOT close the modal.
    fireEscape(innerInput);
    flushTimers();
    expect(cleared).toBe(true);
    expect(closed).toEqual([]);
    expect(layerCount()).toBe(1);

    // Second Escape is not taken by the inner input and closes the modal.
    fireEscape(innerInput);
    flushTimers();
    expect(closed).toEqual(['modal']);
    expect(layerCount()).toBe(0);
  });

  test('rootless layer does not intercept Escape in capture phase: inner control consumes Escape first, then unhandled Escape closes the layer', () => {
    const closed: string[] = [];
    const innerControl = dom.document.createElement('input');
    dom.document.body.append(innerControl);

    let consumeNext = true;
    let innerSaw = 0;
    innerControl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        innerSaw++;
        if (consumeNext) {
          consumeNext = false;
          e.preventDefault();
        }
      }
    });

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => false,
      leave: () => {},
    });

    // Rootless layer (no `contains` root, e.g. Accounts live view, Panel, BarLayer, VideoPlayer, TheirDay).
    const id = track(
      pushLayer(() => {
        closed.push('rootless');
        dropLayer(id);
      }),
    );

    expect(targetInTopLayer(innerControl)).toBeNull();

    // First Escape: inner control receives it, calls preventDefault(), and rootless layer stays open.
    const ev1 = fireEscape(innerControl);
    flushTimers();
    expect(innerSaw).toBe(1);
    expect(ev1.defaultPrevented).toBe(true);
    expect(closed).toEqual([]);
    expect(layerCount()).toBe(1);

    // Second Escape: inner control does NOT call preventDefault(), so deferred Escape closes the rootless layer.
    const ev2 = fireEscape(innerControl);
    flushTimers();
    expect(innerSaw).toBe(2);
    expect(ev2.defaultPrevented).toBe(false);
    expect(closed).toEqual(['rootless']);
    expect(layerCount()).toBe(0);
  });

  test('IME composition Escape (isComposing or keyCode 229) does not dismiss overlays', () => {
    const closed: string[] = [];
    const modal = dom.document.createElement('div');
    dom.document.body.append(modal);

    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => false,
      leave: () => {},
    });

    const id = track(pushLayer(() => { closed.push('modal'); dropLayer(id); }, { contains: (el) => !!el && modal.contains(el) }));

    fireEscape(modal, { isComposing: true });
    fireEscape(modal, { keyCode: 229 });
    flushTimers();
    expect(closed).toEqual([]);
    expect(layerCount()).toBe(1);
  });

  test('popstate closes the history layer without disturbing an underlying non-history overlay', () => {
    const closed: string[] = [];
    const popId = track(pushOverlay(() => { closed.push('pop'); dropLayer(popId); }));
    const sheetId = track(pushLayer(() => { closed.push('sheet'); dropLayer(sheetId); }));

    expect(layerCount()).toBe(2);
    // Simulate browser Back stepping to state before sheetId (no layer in history.state).
    dom.window.history.replaceState({}, '');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));

    expect(closed).toEqual(['sheet']);
    expect(layerCount()).toBe(1);
    expect(isTopLayer(popId)).toBe(true);
  });
});

describe('Pager overlay swipe blocking', () => {
  test('blocks swipe gestures whenever blockingLayerCount() > 0, while allowing blocksPager:false details layers', () => {
    const body = dom.document.body;
    expect(isBlockedByOverlay(body)).toBe(false);

    // Phone details panel opts out of blocking pager swipes so swiping right can close it.
    const detailsId = track(pushLayer(() => {}, { blocksPager: false }));
    expect(layerCount()).toBe(1);
    expect(blockingLayerCount()).toBe(0);
    expect(isBlockedByOverlay(body)).toBe(false);

    // A modal or popover stacked on top DOES block pager swipes.
    const popId = track(pushOverlay(() => {}));
    expect(blockingLayerCount()).toBe(1);
    expect(isBlockedByOverlay(body)).toBe(true);

    dropLayer(popId);
    expect(blockingLayerCount()).toBe(0);
    expect(isBlockedByOverlay(body)).toBe(false);

    dropLayer(detailsId);
  });

  test('blocks swipe gestures on any element matching the uniform data-overlay marker attribute', () => {
    expect(OVERLAY_SELECTOR).toBe('[data-overlay]');
    const toast = dom.document.createElement('div');
    toast.setAttribute('data-overlay', 'passive');
    const innerBtn = dom.document.createElement('button');
    toast.append(innerBtn);
    const plain = dom.document.createElement('div');
    dom.document.body.append(toast, plain);

    expect(layerCount()).toBe(0);
    expect(isBlockedByOverlay(plain)).toBe(false);
    expect(isBlockedByOverlay(toast)).toBe(true);
    expect(isBlockedByOverlay(innerBtn)).toBe(true);
  });

  test('non-page-covering layers with blocksPager:false and data-overlay block swipes on the panel while allowing touches on the chat behind', () => {
    const chatBehind = dom.document.createElement('div');
    const panel = dom.document.createElement('div');
    panel.setAttribute('data-overlay', '');
    const panelBtn = dom.document.createElement('button');
    panel.append(panelBtn);
    dom.document.body.append(chatBehind, panel);

    const panelId = track(pushLayer(() => {}, { blocksPager: false }));
    expect(layerCount()).toBe(1);
    expect(blockingLayerCount()).toBe(0);
    // Touches starting on the panel itself are blocked via [data-overlay].
    expect(isBlockedByOverlay(panel)).toBe(true);
    expect(isBlockedByOverlay(panelBtn)).toBe(true);
    // Touches starting on the chat behind remain unblocked.
    expect(isBlockedByOverlay(chatBehind)).toBe(false);

    dropLayer(panelId);
  });
});
