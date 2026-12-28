import { afterEach, beforeEach, expect, test } from 'bun:test';
import { h } from 'preact';
import { createGrowState, syncGrow, useGrow } from '../src/ui/grow.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';

const LINE = 23;
const PAD = 16;

let env: DomEnv;
let frames: Map<number, FrameRequestCallback>;
let reads: number;
let writes: string[];

beforeEach(() => {
  env = createDom();
  frames = new Map();
  let next = 1;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(next, cb);
    return next++;
  };
  globalThis.cancelAnimationFrame = (id) => void frames.delete(id);
  reads = 0;
  writes = [];
});

afterEach(() => env.cleanup());

/** Run the frame that is waiting. */
function frame() {
  const due = [...frames.values()];
  frames.clear();
  for (const cb of due) cb(0);
}

/** Wait for a second box at the end of the same post-paint queue. */
async function painted() {
  frame();
  const probe = fakeBox();
  const seen = new Promise<void>((resolve) => {
    Object.defineProperty(probe, 'scrollHeight', { get: () => (resolve(), LINE + PAD) });
  });
  probe.value = 'x';
  syncGrow(probe, 'x', createGrowState(), '');
  frame();
  await seen;
  probe.remove();
}

/** A box laid out as a phone's: `perLine` characters fit on a line, and its height is what its style says. */
function measure(el: HTMLTextAreaElement, perLine = 10) {
  let height = '';
  const content = () => PAD + LINE * el.value.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0);
  const client = () => (height === 'auto' || !height ? LINE + PAD : Number.parseInt(height));
  Object.defineProperty(el, 'style', {
    value: {
      get height() {
        return height;
      },
      set height(v: string) {
        writes.push(v);
        height = v;
      },
    },
  });
  Object.defineProperty(el, 'clientHeight', { get: client });
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => {
      reads++;
      return Math.max(content(), client());
    },
  });
  return el;
}

function fakeBox() {
  const el = document.createElement('textarea');
  document.body.appendChild(el);
  return el;
}

function box() {
  const el = measure(fakeBox());
  const st = createGrowState();
  const type = (text: string) => {
    const prev = el.value;
    el.value = text;
    syncGrow(el, text, st, prev);
  };
  const set = (text: string) => {
    el.value = text;
    syncGrow(el, text, st);
  };
  return { el, st, type, set };
}

const lines = (n: number) => `${PAD + LINE * n}px`;

for (const [name, ch] of [['CJK', '漢'], ['W', 'W']] as const) {
  test(`short wide text (${name}) grows the box as soon as it wraps`, async () => {
    const b = box();
    for (let i = 1; i <= 10; i++) b.type(ch.repeat(i));
    await painted();
    expect(b.el.style.height).toBe('');
    b.type(ch.repeat(11));
    expect(reads).toBe(1);
    await painted();
    expect(b.el.style.height).toBe(lines(2));
  });
}

test('typing after a hard break reads nothing in the key handler and never resets the height', async () => {
  const b = box();
  b.type('a');
  b.type('a\n');
  expect(b.el.style.height).toBe(lines(2));
  reads = 0;
  writes = [];
  for (let i = 1; i <= 11; i++) b.type(`a\n${'b'.repeat(i)}`);
  expect(reads).toBe(0);
  expect(frames.size).toBe(1);
  await painted();
  expect(reads).toBe(1);
  expect(writes).toEqual([lines(3)]);
});

test('a hard break grows the box at once, and drops the check that was waiting', () => {
  const b = box();
  b.type('a');
  expect(frames.size).toBe(1);
  b.type('a\n');
  expect(b.el.style.height).toBe(lines(2));
  expect(frames.size).toBe(0);
  b.type('a\n\n');
  expect(b.el.style.height).toBe(lines(3));
});

test('deleting shrinks the box at once, down to its own height', () => {
  const b = box();
  b.type('a\nb\nc');
  expect(b.el.style.height).toBe(lines(3));
  b.type('a\nb');
  expect(b.el.style.height).toBe(lines(2));
  b.type('a');
  expect(b.el.style.height).toBe('');
  expect(b.st.grown).toBe(false);
});

test('pasted text: with breaks at once, one long line after the paint, over a selection at once', async () => {
  const b = box();
  b.type('a\nb\nc');
  expect(b.el.style.height).toBe(lines(3));
  b.type(`a\nb\nc${'d'.repeat(20)}`);
  await painted();
  expect(b.el.style.height).toBe(lines(5));
  b.type('x\ny');
  expect(b.el.style.height).toBe(lines(2));
});

test('text set by the app is measured at once, short wide text too', () => {
  const b = box();
  b.set('漢'.repeat(12));
  expect(b.el.style.height).toBe(lines(2));
  b.set('a\nb\nc');
  expect(b.el.style.height).toBe(lines(3));
  b.set('hi');
  expect(b.el.style.height).toBe('');
  expect(frames.size).toBe(0);
});

test('a typed character that comes through a render waits for the paint too', async () => {
  const b = box();
  b.set('@a\nb');
  reads = 0;
  b.set('@a\nbc');
  expect(reads).toBe(0);
  expect(frames.size).toBe(1);
  await painted();
  expect(reads).toBe(1);
  expect(b.el.style.height).toBe(lines(2));
});

test('clearing cancels the check, before its frame and after it', async () => {
  const b = box();
  b.type('a\nb');
  b.type('a\nbc');
  b.type('');
  expect(b.el.style.height).toBe('');
  expect(frames.size).toBe(0);
  b.type('a');
  frame();
  expect(b.st.queued).not.toBeNull();
  b.type('');
  expect(b.st.queued).toBeNull();
  reads = 0;
  await painted();
  expect(reads).toBe(0);
});

test('unmounting cancels the check, before its frame and after it', async () => {
  for (const afterFrame of [false, true]) {
    const st = { current: createGrowState() };
    const ta: { current: HTMLTextAreaElement | null } = { current: null };
    const Box = () => {
      useGrow(ta, '', st);
      return h('textarea', { ref: ta });
    };
    await env.mount(h(Box, {}));
    const el = measure(ta.current!);
    el.value = 'a';
    syncGrow(el, 'a', st.current, '');
    expect(st.current.raf).not.toBe(0);
    if (afterFrame) {
      frame();
      expect(st.current.queued).not.toBeNull();
    }
    reads = 0;
    await env.mount(null);
    expect(st.current.raf).toBe(0);
    expect(st.current.queued).toBeNull();
    await painted();
    expect(reads).toBe(0);
  }
});
