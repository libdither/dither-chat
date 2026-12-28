/** The page behind a phone's lists (HeldPane.tsx) and Settings' sections below the view (WhenNear.tsx): drawn when they are wanted. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';

mock.module('../src/phone.ts', phoneMock);
const { phone } = await import('../src/phone.ts');
const { HeldPane } = await import('../src/ui/HeldPane.tsx');
const { WhenNear } = await import('../src/ui/WhenNear.tsx');
const { drawLater } = await import('../src/ui/Later.tsx');
const { pageBehind } = await import('../src/slices.ts');

let dom: DomEnv;
let idle: Map<number, () => void>;
const g = globalThis as Record<string, any>;
const saved = { ric: g.requestIdleCallback, cic: g.cancelIdleCallback, io: g.IntersectionObserver };

beforeEach(() => {
  dom = createDom();
  idle = new Map();
  let n = 0;
  g.requestIdleCallback = (fn: () => void) => (idle.set(++n, fn), n);
  g.cancelIdleCallback = (id: number) => idle.delete(id);
});
afterEach(async () => {
  await dom.cleanup();
  phone.value = false;
  g.requestIdleCallback = saved.ric;
  g.cancelIdleCallback = saved.cic;
  g.IntersectionObserver = saved.io;
});
const runIdle = async () => {
  const fns = [...idle.values()];
  idle.clear();
  for (const f of fns) f();
  await dom.flush();
};
const up = () => dom.container.querySelector('.chat')?.textContent ?? null;
const pane = (id: string, behind: boolean) => <HeldPane id={id} mount behind={behind}><div class="chat">{id}</div></HeldPane>;

test('a page coming back behind the lists waits for idle; one opened meanwhile is drawn at once', async () => {
  await dom.mount(pane('settings', false));
  expect(up()).toBe('settings');
  // Home, from the You tab: the chat that was open comes back at the edge, after the lists.
  await dom.rerender(pane('chat a', true));
  expect(up()).toBeNull();
  expect(pageBehind.value).toBe(true);
  await runIdle();
  expect(up()).toBe('chat a');

  await dom.rerender(pane('settings', false));
  await dom.rerender(pane('chat a', true));
  expect(up()).toBeNull();
  await dom.rerender(pane('chat a', false));
  expect(up()).toBe('chat a');
  expect(pageBehind.value).toBe(false);
  expect(idle.size).toBe(0);
});

test('a page already up stays up, the same elements, as it goes behind the lists and back', async () => {
  await dom.mount(pane('chat a', false));
  const el = dom.container.querySelector('.chat');
  await dom.rerender(pane('chat a', true));
  expect(dom.container.querySelector('.chat')).toBe(el);
  await dom.rerender(pane('chat a', false));
  expect(dom.container.querySelector('.chat')).toBe(el);
});

test('with no page to draw the card is empty, and the page after it waits behind the lists again', async () => {
  const at = (mount: boolean) => <HeldPane id="chat a" mount={mount} behind><div class="chat">chat a</div></HeldPane>;
  await dom.mount(at(false));
  expect(idle.size).toBe(0);
  await dom.rerender(at(true));
  await runIdle();
  expect(up()).toBe('chat a');
  await dom.rerender(at(false));
  expect(up()).toBeNull();
  await dom.rerender(at(true));
  expect(up()).toBeNull();
  await runIdle();
  expect(up()).toBe('chat a');
});

test("a phone's section draws its heading, then the rest as the view nears it or a section is gone to", async () => {
  const near: (() => void)[] = [];
  g.IntersectionObserver = class {
    constructor(cb: (es: { isIntersecting: boolean }[]) => void) {
      near.push(() => cb([{ isIntersecting: true }]));
    }
    observe() {}
    disconnect() {}
  };
  phone.value = true;
  const section = (id: string) => <WhenNear id={id} of={whole[id]} />;
  const whole: Record<string, () => any> = {};
  const ids = ['set-sending', 'set-privacy', 'set-calls'];
  for (const id of ids) whole[id] = () => <section id={id} class="whole">all of it</section>;
  await dom.mount(<div class="settings-scroll">{ids.map(section)}</div>);
  const drawn = () => [...dom.container.querySelectorAll('.whole')].map((e) => e.id);
  expect(drawn()).toEqual([]);
  expect([...dom.container.querySelectorAll('section h3')].map((h) => h.textContent)).toEqual(['Sending', 'Privacy', 'Calls']);
  near[1]();
  await dom.flush();
  expect(drawn()).toEqual(['set-privacy']);
  expect(drawLater()).toBe(true);
  await dom.flush();
  expect(drawn()).toEqual(ids);
  expect(drawLater()).toBe(false);
});

test('widening the screen draws deferred settings and narrowing keeps their controls mounted', async () => {
  g.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  };
  phone.value = true;
  await dom.mount(<WhenNear id="set-sending" of={() => <input />} />);
  expect(dom.container.querySelector('input')).toBeNull();
  phone.value = false;
  await dom.flush();
  const control = dom.container.querySelector('input');
  expect(control).not.toBeNull();
  phone.value = true;
  await dom.flush();
  expect(dom.container.querySelector('input')).toBe(control);
  expect(drawLater()).toBe(false);
});
