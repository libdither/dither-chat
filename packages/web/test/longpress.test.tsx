import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useState } from 'preact/hooks';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';

mock.module('../src/phone.ts', phoneMock);
const { useLongPress } = await import('../src/ui/longpress.ts');

const at = { bubbles: true, cancelable: true, clientX: 12, clientY: 32, detail: 1 };
const finger = { ...at, pointerType: 'touch', pointerId: 7 };
const realTimeout = globalThis.setTimeout;
const timers: (() => void)[] = [];
const fireTimers = () => timers.splice(0).forEach((fn) => fn());
let dom: DomEnv;
let action: HTMLButtonElement;
let clicks: number;

beforeEach(async () => {
  dom = createDom();
  clicks = 0;
  function Menu() {
    const [open, setOpen] = useState(false);
    const hold = useLongPress(() => setOpen(true));
    return open ? <button onClick={() => clicks++}>Copy</button> : <a {...hold}>Link</a>;
  }
  await dom.mount(<Menu />);
  globalThis.setTimeout = ((fn: () => void) => timers.push(fn)) as unknown as typeof setTimeout;
  const source = dom.container.querySelector('a')!;
  source.dispatchEvent(new PointerEvent('pointerdown', finger));
  fireTimers();
  await dom.flush();
  expect(source.isConnected).toBe(false);
  action = dom.container.querySelector('button')!;
});

afterEach(async () => {
  globalThis.setTimeout = realTimeout;
  timers.length = 0;
  await dom.cleanup();
});

test('lifting over an action after the link disappears cannot click through, even after a slow lift', () => {
  fireTimers();
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  action.dispatchEvent(new PointerEvent('click', { ...finger, clientY: 56 }));
  expect(clicks).toBe(0);
  action.dispatchEvent(new PointerEvent('click', finger));
  expect(clicks).toBe(1);
});

test('a new tap in the same spot works even when the hold made no click', () => {
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  action.dispatchEvent(new PointerEvent('pointerdown', finger));
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  action.dispatchEvent(new PointerEvent('click', finger));
  expect(clicks).toBe(1);
});

test('keyboard, mouse and other fingers do not consume the guard', () => {
  action.dispatchEvent(new MouseEvent('click', { ...at, detail: 0 }));
  action.dispatchEvent(new PointerEvent('click', { ...finger, pointerType: 'mouse' }));
  action.dispatchEvent(new PointerEvent('click', { ...finger, pointerId: 8 }));
  expect(clicks).toBe(3);
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  action.dispatchEvent(new PointerEvent('click', finger));
  expect(clicks).toBe(3);
});

test('a legacy click without a pointer ID must be near the hold', () => {
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  action.dispatchEvent(new MouseEvent('click', { ...at, clientX: 80 }));
  action.dispatchEvent(new MouseEvent('click', at));
  expect(clicks).toBe(1);
});

test('cancelling the gesture clears the guard', () => {
  action.dispatchEvent(new PointerEvent('pointercancel', finger));
  action.dispatchEvent(new MouseEvent('click', at));
  expect(clicks).toBe(1);
});

test('the guard expires after release when there is no click', () => {
  action.dispatchEvent(new PointerEvent('pointerup', finger));
  fireTimers();
  action.dispatchEvent(new MouseEvent('click', at));
  expect(clicks).toBe(1);
});
