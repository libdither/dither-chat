/**
 * Tests for menu/toolbar keyboard navigation (menuKeys.ts) and desktop <Menu> ARIA, role="menuitem",
 * ArrowDown/ArrowUp/Home/End navigation, and LIFO useOverlay Escape focus restoration (ui/bits.tsx).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { useState } from 'preact/hooks';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { stateMock } from './fixtures/state.ts';
import { nextMenuIndex, nextToolbarIndex } from '../src/menuKeys.ts';
import { installEscape } from '../src/escape.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { closeTopLayer, dropLayer, layerCount, pushOverlay, targetInTopLayer } = await import('../src/phone.ts');
const { Menu } = await import('../src/ui/bits.tsx');

describe('nextMenuIndex & nextToolbarIndex', () => {
  test('nextMenuIndex moves across vertical items with ArrowDown, ArrowUp, Home and End', () => {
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

  test('nextToolbarIndex moves across horizontal toolbar buttons with ArrowRight, ArrowLeft, Home and End', () => {
    expect(nextToolbarIndex('ArrowRight', -1, 4)).toBe(0);
    expect(nextToolbarIndex('ArrowRight', 1, 4)).toBe(2);
    expect(nextToolbarIndex('ArrowRight', 3, 4)).toBe(0);
    expect(nextToolbarIndex('ArrowLeft', -1, 4)).toBe(3);
    expect(nextToolbarIndex('ArrowLeft', 0, 4)).toBe(3);
    expect(nextToolbarIndex('ArrowLeft', 2, 4)).toBe(1);
    expect(nextToolbarIndex('Home', 3, 4)).toBe(0);
    expect(nextToolbarIndex('End', 0, 4)).toBe(3);
    expect(nextToolbarIndex('ArrowDown', 0, 4)).toBeNull();
    expect(nextToolbarIndex('ArrowRight', 0, 0)).toBeNull();
  });
});

describe('desktop <Menu> ARIA, keyboard navigation, and useOverlay focus restoration', () => {
  let dom: DomEnv;
  let uninstallEscape: (() => void) | null = null;
  let realSetTimeout: typeof setTimeout;
  let realClearTimeout: typeof clearTimeout;
  let timerSeq = 1;
  const queuedTimers = new Map<number, () => void>();
  const extraIds: number[] = [];

  function flushTimers() {
    for (let pass = 0; pass < 4 && queuedTimers.size > 0; pass++) {
      const batch = [...queuedTimers.entries()];
      queuedTimers.clear();
      for (const [, fn] of batch) fn();
    }
  }

  function pressKey(target: EventTarget, key: string) {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(ev);
    return ev;
  }

  beforeEach(() => {
    dom = createDom('http://localhost/#/inbox/c/cnv_1');
    uninstallEscape = null;
    queuedTimers.clear();
    extraIds.length = 0;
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
    while (extraIds.length) dropLayer(extraIds.pop()!);
    while (layerCount() > 0) closeTopLayer();
    flushTimers();
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    await dom.cleanup();
  });

  test('exposes trigger aria-haspopup/aria-expanded, role="menu"/"menuitem", arrow/Home/End navigation, and restores focus on Escape', async () => {
    let left = 0;
    uninstallEscape = installEscape({
      layers: layerCount,
      closeLayer: closeTopLayer,
      targetInTopLayer,
      canLeave: () => true,
      leave: () => left++,
    });

    function DemoMenu() {
      const [more, setMore] = useState(false);
      return (
        <div>
          <button class="outside-btn">Outside</button>
          <Menu
            trigger={(toggle) => (
              <button class="menu-trigger" onClick={toggle}>
                Options
              </button>
            )}
          >
            {(close) => (
              <>
                <button class="menu-item item-1" onClick={close}>
                  First
                </button>
                <button class="menu-item item-disabled" disabled>
                  Disabled
                </button>
                <button class="menu-item item-2" onClick={() => setMore(true)}>
                  Expand
                </button>
                {more && (
                  <button class="menu-item item-3" onClick={close}>
                    Dynamic
                  </button>
                )}
              </>
            )}
          </Menu>
        </div>
      );
    }

    await dom.mount(<DemoMenu />);
    const trigger = dom.container.querySelector('.menu-trigger') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(dom.container.querySelector('[role="menu"]')).toBeNull();

    // Open the menu.
    trigger.focus();
    trigger.click();
    await dom.flush();

    const menu = dom.container.querySelector('[role="menu"]') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const item1 = menu!.querySelector('.item-1') as HTMLButtonElement;
    const disabled = menu!.querySelector('.item-disabled') as HTMLButtonElement;
    const item2 = menu!.querySelector('.item-2') as HTMLButtonElement;
    expect(item1.getAttribute('role')).toBe('menuitem');
    expect(disabled.getAttribute('role')).toBe('menuitem');
    expect(item2.getAttribute('role')).toBe('menuitem');

    // ArrowDown starts at first enabled item, skips disabled item, wraps around.
    pressKey(trigger, 'ArrowDown');
    expect(dom.document.activeElement).toBe(item1);
    pressKey(item1, 'ArrowDown');
    expect(dom.document.activeElement).toBe(item2);
    pressKey(item2, 'ArrowDown');
    expect(dom.document.activeElement).toBe(item1);
    pressKey(item1, 'ArrowUp');
    expect(dom.document.activeElement).toBe(item2);
    pressKey(item2, 'Home');
    expect(dom.document.activeElement).toBe(item1);
    pressKey(item1, 'End');
    expect(dom.document.activeElement).toBe(item2);

    // Dynamically added buttons inside the open menu also receive role="menuitem".
    item2.click();
    await dom.flush();
    const item3 = menu!.querySelector('.item-3') as HTMLButtonElement | null;
    expect(item3).not.toBeNull();
    expect(item3!.getAttribute('role')).toBe('menuitem');
    pressKey(item2, 'End');
    expect(dom.document.activeElement).toBe(item3);

    // A stacked overlay above Menu prevents Menu from stealing ArrowDown.
    const topId = pushOverlay(() => {});
    extraIds.push(topId);
    const blockedEv = pressKey(item3!, 'ArrowDown');
    expect(blockedEv.defaultPrevented).toBe(false);
    expect(dom.document.activeElement).toBe(item3);
    dropLayer(topId);
    extraIds.pop();

    // Escape closes the menu through useOverlay, restores focus to trigger, and does not leave the page.
    pressKey(item3!, 'Escape');
    flushTimers();
    await dom.flush();
    expect(dom.container.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(dom.document.activeElement).toBe(trigger);
    expect(left).toBe(0);

    // A second Escape with the menu closed leaves the page normally.
    pressKey(trigger, 'Escape');
    flushTimers();
    expect(left).toBe(1);

    // Outside mousedown closes without stealing focus back to trigger.
    trigger.click();
    await dom.flush();
    expect(dom.container.querySelector('[role="menu"]')).not.toBeNull();
    const outside = dom.container.querySelector('.outside-btn') as HTMLButtonElement;
    outside.focus();
    outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await dom.flush();
    expect(dom.container.querySelector('[role="menu"]')).toBeNull();
    expect(dom.document.activeElement).toBe(outside);
  });
});
