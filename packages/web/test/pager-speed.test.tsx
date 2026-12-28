/** The pager's swipes go by when the finger moved, not by when a busy page got round to handling it. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useRef } from 'preact/hooks';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { stateMock } from './fixtures/state.ts';
import { phone } from '../src/phone.ts';

mock.module('../src/state.ts', stateMock);
const { forwardTouches, usePager } = await import('../src/ui/Pager.ts');

let dom: DomEnv;
let wasPhone: boolean;
let backs = 0;

function Panels() {
  const app = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const pull = useRef<HTMLDivElement>(null);
  usePager(app, card, pull, {
    ready: true,
    rest: 'open',
    back: 'peek',
    details: false,
    onBack: () => backs++,
    onDetails: () => {},
    onForward: () => {},
    onRefresh: async () => {},
  });
  return (
    <div ref={app} class="app">
      <div ref={card} class="center">
        <p>words</p>
        <iframe />
      </div>
      <div ref={pull} />
    </div>
  );
}

beforeEach(async () => {
  dom = createDom();
  // Reduced motion: the page changes as the finger lifts, with no settle to wait for.
  globalThis.matchMedia = ((query: string) => ({ matches: query.includes('reduced-motion') })) as unknown as typeof matchMedia;
  wasPhone = phone.value;
  phone.value = true;
  backs = 0;
  await dom.mount(<Panels />);
  Object.defineProperty(dom.document.querySelector('.app')!, 'clientWidth', { value: 390 });
});
afterEach(async () => {
  await dom.cleanup();
  phone.value = wasPhone;
});

/** A finger going `px` to the right in `steps` moves `ms` apart by the events' times, all handled at once. */
async function burst(target: EventTarget, px: number, steps: number, ms: number) {
  const fire = (type: string, i: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'timeStamp', { value: 1000 + i * ms });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 30 + (px * i) / steps, clientY: 420 }] });
    target.dispatchEvent(e);
  };
  fire('touchstart', 0);
  for (let i = 1; i <= steps; i++) fire('touchmove', i);
  fire('touchend', steps);
  await dom.flush();
}

test('a short slow swipe handled in a burst stays on the page', async () => {
  await burst(dom.document.querySelector('p')!, 80, 10, 40);
  expect(backs).toBe(0);
});

test('a short fast flick goes back', async () => {
  await burst(dom.document.querySelector('p')!, 90, 4, 8);
  expect(backs).toBe(1);
});

test("a mail frame's touches keep the finger's times", async () => {
  const inner = dom.document.implementation.createHTMLDocument('');
  Object.defineProperty(inner, 'defaultView', { value: dom.window });
  const frame = dom.document.querySelector('iframe')!;
  Object.defineProperty(frame, 'contentDocument', { value: inner });
  const stop = forwardTouches(frame);
  await burst(inner.body, 80, 10, 40);
  expect(backs).toBe(0);
  await burst(inner.body, 90, 4, 8);
  expect(backs).toBe(1);
  stop();
});
