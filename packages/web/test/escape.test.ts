/**
 * Escape is the back button of a keyboard (docs/desktop.md "Escape and back", escape.ts): what nothing else took closes
 * the top layer, or with none open leaves the page, but never from where a message is being written.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { escapeAct, installEscape } from '../src/escape.ts';
import { nextMenuIndex } from '../src/menuKeys.ts';

const base = { handled: false, layers: 0, field: 'none' as const, canLeave: true };

describe('an Escape nothing took', () => {
  test('leaves a page with somewhere to go back to', () => {
    expect(escapeAct(base)).toBe('page');
  });
  test('stays on a list, which has nowhere to go', () => {
    expect(escapeAct({ ...base, canLeave: false })).toBe('none');
  });
  test('closes the top layer first, wherever the cursor is', () => {
    expect(escapeAct({ ...base, layers: 2 })).toBe('layer');
    expect(escapeAct({ ...base, layers: 1, field: 'text' })).toBe('layer');
  });
  test('leaves from a one-line box (search), not from where text is written', () => {
    expect(escapeAct({ ...base, field: 'line' })).toBe('page');
    expect(escapeAct({ ...base, field: 'text' })).toBe('none');
  });
});

describe('an Escape something took', () => {
  test('goes no further: no layer closed, no page left', () => {
    expect(escapeAct({ ...base, handled: true })).toBe('none');
    expect(escapeAct({ ...base, handled: true, layers: 1 })).toBe('none');
  });
});

describe('desktop Menu Escape with installEscape', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, location: g.location, history: g.history, HTMLElement: g.HTMLElement, setTimeout: g.setTimeout };
  let uninstall: (() => void) | undefined;

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  });

  test('Escape closes an open desktop menu and restores focus without leaving the chat', () => {
    const win = new EventTarget();
    class FakeHTMLElement {}
    let focused: unknown = null;
    const trigger = Object.assign(new FakeHTMLElement(), { tagName: 'BUTTON', isContentEditable: false, focus: () => (focused = trigger) });
    const item = Object.assign(new FakeHTMLElement(), { tagName: 'BUTTON', isContentEditable: false, focus: () => (focused = item) });
    focused = item;

    const tasks: (() => void)[] = [];
    const flush = () => {
      while (tasks.length) tasks.shift()!();
    };
    g.setTimeout = (fn: () => void) => (tasks.push(fn), tasks.length);
    g.HTMLElement = FakeHTMLElement;
    g.window = win;
    g.document = { get activeElement() { return focused; } };
    g.location = { hash: '#/inbox/c/conv-1' };
    let historyBacks = 0;
    g.history = { back: () => historyBacks++ };

    let open = true;
    let layers = 1;
    let left = 0;
    uninstall = installEscape({ layers: () => layers, canLeave: () => true, leave: () => left++ });

    // Mirrors DesktopMenu's capture keydown listener in ui/bits.tsx.
    const onMenuKey = (e: Event) => {
      const ke = e as Event & { key: string; isComposing?: boolean };
      if (ke.isComposing || ke.key !== 'Escape') return;
      ke.preventDefault();
      ke.stopPropagation();
      open = false;
      layers = 0;
      trigger.focus();
      win.removeEventListener('keydown', onMenuKey, true);
    };
    win.addEventListener('keydown', onMenuKey, true);

    const ev = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', repeat: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
    win.dispatchEvent(ev);
    flush();

    expect(open).toBe(false);
    expect(focused).toBe(trigger);
    expect(left).toBe(0);
    expect(historyBacks).toBe(0);

    // Once the menu is closed, a second Escape leaves the chat as usual.
    const ev2 = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', repeat: false, isComposing: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
    win.dispatchEvent(ev2);
    flush();

    expect(left).toBe(1);
    expect(historyBacks).toBe(0);
  });
});

describe('desktop Menu keyboard navigation', () => {
  test('moves across enabled menu buttons with ArrowDown, ArrowUp, Home and End', () => {
    expect(nextMenuIndex('ArrowDown', -1, 3)).toBe(0);
    expect(nextMenuIndex('ArrowDown', 0, 3)).toBe(1);
    expect(nextMenuIndex('ArrowDown', 2, 3)).toBe(0);
    expect(nextMenuIndex('ArrowUp', -1, 3)).toBe(2);
    expect(nextMenuIndex('ArrowUp', 0, 3)).toBe(2);
    expect(nextMenuIndex('ArrowUp', 2, 3)).toBe(1);
    expect(nextMenuIndex('Home', 2, 3)).toBe(0);
    expect(nextMenuIndex('End', 0, 3)).toBe(2);
    expect(nextMenuIndex('Tab', 0, 3)).toBeNull();
    expect(nextMenuIndex('ArrowDown', -1, 0)).toBeNull();
  });
});

describe('keyboard-focusable message actions (.msg-actions)', () => {
  test('stays in the tab tree instead of display: none and reveals on :focus-within', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    const baseRule = css.match(/^\.msg-actions\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(baseRule).toContain('display: flex');
    expect(baseRule).toContain('opacity: 0');
    expect(baseRule).toContain('pointer-events: none');
    expect(baseRule).not.toContain('display: none');

    const revealRule = css.match(/\.msg:hover\s*>\s*\.msg-actions,\s*\.msg:focus-within\s*>\s*\.msg-actions[^{]*\{([^}]*)\}/)?.[1] ?? '';
    expect(revealRule).toContain('opacity: 1');
    expect(revealRule).toContain('pointer-events: auto');
  });
});
