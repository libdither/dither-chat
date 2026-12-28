/** The line over the message box (OpenBar.tsx): where it got to is only asked for once it has shown, since that lays the page out. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';

mock.module('../src/phone.ts', phoneMock);
const { OpenBar } = await import('../src/ui/OpenBar.tsx');
const { waits } = await import('../src/waits.ts');

let dom: DomEnv;
let asked = 0;
const realNow = Date.now;
let now = 1_000_000;

beforeEach(() => {
  dom = createDom();
  asked = 0;
  Date.now = () => now;
  (dom.window as any).HTMLElement.prototype.animate = () => ({ commitStyles: () => void asked++, cancel() {} });
});
afterEach(async () => {
  waits.value = new Map();
  await dom.cleanup();
  Date.now = realNow;
});
const step = async (began: number, name: 'hub' | 'network') => {
  waits.value = new Map([['c:1', { step: name, at: now, began, steps: ['hub', 'network'] }]]);
  await dom.flush();
};

test('a step or an open that starts before the line has shown asks for no layout; a later step goes on from where it is', async () => {
  await dom.mount(<OpenBar tkey="c:1" />);
  const first = now;
  await step(first, 'hub');
  expect(dom.container.querySelector('.open-bar-fill')).not.toBeNull();
  now += 50;
  await step(first, 'network');
  expect(asked).toBe(0);
  now += 5000;
  const second = now;
  await step(second, 'hub');
  expect(asked).toBe(0);
  now += 500;
  await step(second, 'network');
  expect(asked).toBe(1);
});
