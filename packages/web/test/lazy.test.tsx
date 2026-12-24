/**
 * Unit tests for src/ui/lazy.ts (`lazyChunk`) and src/ui/LazyPane.tsx (`lazyPane`):
 * deduplicated concurrent loads, module caching, want gating, failure recovery, retry, and unmount safety.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { stateMock } from './fixtures/state.ts';
import { lazyChunk } from '../src/ui/lazy.ts';

mock.module('../src/state.ts', stateMock);
const { lazyPane } = await import('../src/ui/LazyPane.tsx');

let dom: DomEnv;

beforeEach(() => {
  dom = createDom('http://localhost/#/inbox');
});

afterEach(async () => {
  await dom.cleanup();
});

describe('lazyChunk', () => {
  test('deduplicates concurrent loads and caches the resolved module', async () => {
    let calls = 0;
    let resolveLoad!: (v: { label: string }) => void;
    const chunk = lazyChunk(
      () =>
        new Promise<{ label: string }>((res) => {
          calls++;
          resolveLoad = res;
        }),
    );

    expect(chunk.current()).toBeNull();
    const p1 = chunk.load();
    const p2 = chunk.load();
    expect(calls).toBe(1);

    resolveLoad({ label: 'ready' });
    const [m1, m2] = await Promise.all([p1, p2]);
    expect(m1.label).toBe('ready');
    expect(m2).toBe(m1);
    expect(chunk.current()).toBe(m1);

    // Subsequent load resolves immediately from cache without invoking loader again.
    const m3 = await chunk.load();
    expect(m3).toBe(m1);
    expect(calls).toBe(1);
  });

  test('respects want=false until enabled, then surfaces loading -> error -> retry -> loaded', async () => {
    let calls = 0;
    let shouldFail = true;
    const chunk = lazyChunk(async () => {
      calls++;
      if (shouldFail) throw new Error('network down');
      return { value: 'loaded-ok' };
    });

    function Box({ want }: { want: boolean }) {
      const { mod, failed, retry } = chunk.use(want);
      if (!want) return <div data-state="idle">idle</div>;
      if (mod) return <div data-state="ok">{mod.value}</div>;
      if (failed) {
        return (
          <div data-state="failed">
            <button data-retry onClick={retry}>
              Retry
            </button>
          </div>
        );
      }
      return <div data-state="loading">loading</div>;
    }

    await dom.mount(<Box want={false} />);
    expect(calls).toBe(0);
    expect(dom.container.querySelector('[data-state="idle"]')).not.toBeNull();

    await dom.rerender(<Box want={true} />);
    await dom.flush();
    expect(calls).toBe(1);
    expect(chunk.current()).toBeNull();
    expect(dom.container.querySelector('[data-state="failed"]')).not.toBeNull();

    // Retry succeeds on second attempt.
    shouldFail = false;
    (dom.container.querySelector('[data-retry]') as HTMLButtonElement).click();
    await dom.flush();
    expect(calls).toBe(2);
    expect(chunk.current()?.value).toBe('loaded-ok');
    expect(dom.container.querySelector('[data-state="ok"]')?.textContent).toBe('loaded-ok');
  });

  test('guards against updating state after unmount when loader settles late', async () => {
    let resolveLoad!: (v: { ok: true }) => void;
    const chunk = lazyChunk(
      () =>
        new Promise<{ ok: true }>((res) => {
          resolveLoad = res;
        }),
    );

    function Box() {
      const { mod } = chunk.use(true);
      return <div>{mod ? 'done' : 'wait'}</div>;
    }

    await dom.mount(<Box />);
    await dom.rerender(<div />);
    resolveLoad({ ok: true });
    await dom.flush();
    expect(chunk.current()?.ok).toBe(true);
  });

  test('notifies all mounted consumers reactively when one consumer retries and succeeds', async () => {
    let calls = 0;
    let shouldFail = true;
    const chunk = lazyChunk(async () => {
      calls++;
      if (shouldFail) throw new Error('temporary failure');
      return { greeting: 'search-ready' };
    });

    function SearchPaneConsumer() {
      const { mod, failed, retry } = chunk.use();
      if (mod) return <div data-consumer="a" data-state="ok">{mod.greeting}</div>;
      if (failed) {
        return (
          <div data-consumer="a" data-state="failed">
            <button data-retry-a onClick={retry}>
              Try again
            </button>
          </div>
        );
      }
      return <div data-consumer="a" data-state="loading">loading</div>;
    }

    function InboxFoundConsumer() {
      const { mod, failed } = chunk.use();
      if (mod) return <div data-consumer="b" data-state="ok">{mod.greeting}</div>;
      return <div data-consumer="b" data-state={failed ? 'failed' : 'loading'}>{failed ? 'failed' : 'loading'}</div>;
    }

    await dom.mount(
      <div>
        <SearchPaneConsumer />
        <InboxFoundConsumer />
      </div>,
    );
    await dom.flush();

    expect(calls).toBe(1);
    expect(dom.container.querySelector('[data-consumer="a"]')?.getAttribute('data-state')).toBe('failed');
    expect(dom.container.querySelector('[data-consumer="b"]')?.getAttribute('data-state')).toBe('failed');

    // Only consumer A triggers retry; both consumer A and consumer B must update immediately once it succeeds.
    shouldFail = false;
    (dom.container.querySelector('[data-retry-a]') as HTMLButtonElement).click();
    await dom.flush();

    expect(calls).toBe(2);
    expect(dom.container.querySelector('[data-consumer="a"]')?.getAttribute('data-state')).toBe('ok');
    expect(dom.container.querySelector('[data-consumer="a"]')?.textContent).toBe('search-ready');
    expect(dom.container.querySelector('[data-consumer="b"]')?.getAttribute('data-state')).toBe('ok');
    expect(dom.container.querySelector('[data-consumer="b"]')?.textContent).toBe('search-ready');
  });
});

describe('lazyPane', () => {
  test('renders error UI with Try again button on failure and loads the component on retry', async () => {
    let attempt = 0;
    const Pane = lazyPane(async () => {
      attempt++;
      if (attempt === 1) throw new Error('chunk 503');
      return function LoadedPane({ title }: { title: string }) {
        return <section data-loaded={title}>{title}</section>;
      };
    }, 'the report');

    await dom.mount(<Pane title="Analytics" />);
    await dom.flush();
    expect(attempt).toBe(1);
    expect(dom.container.textContent).toContain('Could not load the report');

    const btn = dom.container.querySelector('button.link-btn') as HTMLButtonElement | null;
    expect(btn?.textContent).toBe('Try again');
    btn!.click();
    await dom.flush();

    expect(attempt).toBe(2);
    expect(dom.container.querySelector('[data-loaded="Analytics"]')?.textContent).toBe('Analytics');
  });

  test('layer lazyPane invokes onFail when its chunk fails and loads cleanly when remounted after recovery', async () => {
    let attempt = 0;
    let failedCount = 0;
    const Layer = lazyPane(
      async () => {
        attempt++;
        if (attempt === 1) throw new Error('offline 404');
        return function LoadedLayer() {
          return <div data-layer="ok">open</div>;
        };
      },
      'reactions',
      { layer: true, onFail: () => failedCount++ },
    );

    await dom.mount(<Layer />);
    await dom.flush();
    expect(attempt).toBe(1);
    expect(failedCount).toBe(1);
    expect(dom.container.querySelector('[data-layer="ok"]')).toBeNull();

    // Unmounting (as onFail clearing the trigger signal does) and remounting retries cleanly.
    await dom.rerender(<div />);
    await dom.rerender(<Layer />);
    await dom.flush();
    expect(attempt).toBe(2);
    expect(dom.container.querySelector('[data-layer="ok"]')?.textContent).toBe('open');
  });
});
