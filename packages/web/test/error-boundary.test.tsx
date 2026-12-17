/**
 * DOM rendering tests for src/ui/ErrorBoundary.tsx (AppErrorBoundary and PaneErrorBoundary).
 * Verifies render error catching, fallback UI copy, /api/errors reporting via reportCaughtError,
 * and recovery via button click or PaneErrorBoundary resetKey change.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { AppErrorBoundary, PaneErrorBoundary } from '../src/ui/ErrorBoundary.tsx';

let dom: DomEnv;
let realFetch: typeof fetch;
let realConsoleError: typeof console.error;
let reported: { url: string; body: Record<string, unknown> }[];

beforeEach(() => {
  dom = createDom('http://localhost/#/inbox/c/cnv_demo_1');
  realFetch = globalThis.fetch;
  realConsoleError = console.error;
  reported = [];
  console.error = () => {};
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (href === '/api/errors' && init?.body) {
      reported.push({ url: href, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
  await dom.cleanup();
});

test('AppErrorBoundary renders children on the healthy path and catches throws, reporting to /api/errors and recovering on Try again', async () => {
  let shouldThrow = false;
  const tag = crypto.randomUUID().slice(0, 8);
  function Flaky() {
    if (shouldThrow) throw new Error(`app boom ${tag}`);
    return <main data-ok="yes">Healthy app</main>;
  }

  await dom.mount(
    <AppErrorBoundary>
      <Flaky />
    </AppErrorBoundary>,
  );
  expect(dom.container.querySelector('[data-ok="yes"]')?.textContent).toBe('Healthy app');
  expect(dom.container.querySelector('[role="alert"]')).toBeNull();

  shouldThrow = true;
  await dom.rerender(
    <AppErrorBoundary>
      <Flaky />
    </AppErrorBoundary>,
  );

  const alert = dom.container.querySelector('section[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert?.textContent).toContain('Something went wrong');
  expect(alert?.textContent).toContain(`app boom ${tag}`);
  const retryBtn = alert?.querySelector('button.primary') as HTMLButtonElement | null;
  expect(retryBtn?.textContent).toBe('Try again');
  expect(reported).toHaveLength(1);
  expect(reported[0]?.body.message).toBe(`app boom ${tag}`);
  expect(reported[0]?.body.where).toBe('#/inbox/c/:id');
  expect(reported[0]?.body.extra).toEqual({ boundary: 'app' });

  shouldThrow = false;
  retryBtn?.click();
  await dom.flush();
  expect(dom.container.querySelector('[role="alert"]')).toBeNull();
  expect(dom.container.querySelector('[data-ok="yes"]')?.textContent).toBe('Healthy app');
});

test('PaneErrorBoundary reports its custom scope and recovers when resetKey changes', async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  let failKey = 'conv-bad';
  function Pane({ id }: { id: string }) {
    if (id === failKey) throw new Error(`pane boom ${tag}`);
    return <div data-pane={id}>Pane {id}</div>;
  }

  await dom.mount(
    <PaneErrorBoundary scope="timeline" resetKey="conv-bad">
      <Pane id="conv-bad" />
    </PaneErrorBoundary>,
  );

  const alert = dom.container.querySelector('section[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert?.querySelector('button.primary')?.textContent).toBe('Reload pane');
  expect(alert?.textContent).toContain(`pane boom ${tag}`);
  expect(reported).toHaveLength(1);
  expect(reported[0]?.body.extra).toEqual({ boundary: 'timeline' });

  // Switching to another conversation changes resetKey, which clears the boundary automatically.
  await dom.rerender(
    <PaneErrorBoundary scope="timeline" resetKey="conv-good">
      <Pane id="conv-good" />
    </PaneErrorBoundary>,
  );
  expect(dom.container.querySelector('[role="alert"]')).toBeNull();
  expect(dom.container.querySelector('[data-pane="conv-good"]')?.textContent).toBe('Pane conv-good');

  // Re-entering with failKey fixed also renders normally.
  failKey = '';
  await dom.rerender(
    <PaneErrorBoundary scope="timeline" resetKey="conv-bad">
      <Pane id="conv-bad" />
    </PaneErrorBoundary>,
  );
  expect(dom.container.querySelector('[data-pane="conv-bad"]')?.textContent).toBe('Pane conv-bad');
});

test('ErrorBoundary falls back cleanly for thrown strings and empty errors', async () => {
  // Keep this test offline so repeated --rerun-each runs never consume errors.ts's 20/min limiter.
  Object.defineProperty(dom.window.navigator, 'onLine', { value: false, configurable: true });
  let errToThrow: unknown = 'string failure';
  function Thrower() {
    if (errToThrow !== null) throw errToThrow;
    return <p>Recovered</p>;
  }

  await dom.mount(
    <PaneErrorBoundary resetKey="a">
      <Thrower />
    </PaneErrorBoundary>,
  );
  expect(dom.container.querySelector('[role="alert"] p')?.textContent).toBe('string failure');

  errToThrow = new Error('');
  await dom.rerender(
    <PaneErrorBoundary resetKey="b">
      <Thrower />
    </PaneErrorBoundary>,
  );
  expect(dom.container.querySelector('[role="alert"] p')?.textContent).toBe('Unexpected error.');
});

test('AppErrorBoundary render prop catches throws, recovers on Try again, and does not pin the initial child VNode in props', async () => {
  let shouldThrow = false;
  let bump: (() => void) | null = null;
  const { useState } = await import('preact/hooks');
  function Inner() {
    const [n, setN] = useState(0);
    bump = () => setN((v) => v + 1);
    if (shouldThrow) throw new Error('render prop boom');
    return <main data-count={String(n)}>Count {n}</main>;
  }
  const renderInner = () => <Inner />;

  await dom.mount(<AppErrorBoundary render={renderInner} />);
  expect(dom.container.querySelector('main')?.getAttribute('data-count')).toBe('0');

  // Re-rendering Inner directly replaces Boundary's child slot without any props.children retaining the first VNode.
  bump!();
  await dom.flush();
  expect(dom.container.querySelector('main')?.getAttribute('data-count')).toBe('1');
  const rootVNode = (dom.container as unknown as { __k?: { __k?: Array<{ props?: Record<string, unknown> }> } }).__k;
  expect(rootVNode?.__k?.[0]?.props?.children).toBeUndefined();

  shouldThrow = true;
  bump!();
  await dom.flush();
  const alert = dom.container.querySelector('section[role="alert"]');
  expect(alert?.textContent).toContain('render prop boom');

  shouldThrow = false;
  (alert?.querySelector('button.primary') as HTMLButtonElement | null)?.click();
  await dom.flush();
  expect(dom.container.querySelector('[role="alert"]')).toBeNull();
  expect(dom.container.querySelector('main')?.getAttribute('data-count')).toBe('0');
});
