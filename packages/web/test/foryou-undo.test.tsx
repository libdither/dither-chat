/**
 * DOM tests for ForYou delayed hide Undo & unified two-way triage marks (ui/ForYou.tsx):
 * - switching browser tabs (visibilitychange -> hidden) or app tabs (unmount) does NOT prematurely commit pending hides
 * - page unload (beforeunload / pagehide) flushes pending hides cleanly once via keepalive fetch
 * - more / less (Louder / Quieter) toggles stay aligned with main's unified two-way triage marks
 */
import type * as P from '@dither-chat/protocol';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { notifyBootstrapReset } from '../src/versions.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, hub, resetStateMock, stateMock, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { ForYou, refreshForYou } = await import('../src/ui/ForYou.tsx');

function item(id: string, msgId: string, decision: P.TriageDecision = 'quiet', marks?: P.TriageMarks): P.ForYouItem {
  const ts = 1_700_000_000_000;
  return {
    id,
    position: 0,
    slot: 'rank',
    propensity: 1,
    reasons: ['active'],
    burst: { count: 1, from: ts, to: ts },
    message: {
      id: msgId,
      nativeId: msgId,
      conversationId: 'cnv_1',
      network: 'discord',
      authorId: 'idn_1',
      ts,
      editedTs: null,
      deleted: false,
      replyToId: null,
      threadId: null,
      kind: 'text',
      body: `Hello from ${id}`,
      attachments: [],
      reactions: [],
      mentions: [],
      triage: {
        decision,
        reasons: ['active'],
        score: 0.7,
        ...(marks ? { marks } : {}),
      },
    } as unknown as P.MessageView,
  };
}

describe('ForYou delayed hide Undo & unified marks', () => {
  let dom: DomEnv;
  let realSetTimeout: typeof setTimeout;
  let realClearTimeout: typeof clearTimeout;
  let realSetInterval: typeof setInterval;
  let realClearInterval: typeof clearInterval;
  let realFetch: typeof globalThis.fetch;
  let realIO: typeof globalThis.IntersectionObserver;
  let timerSeq = 1;
  const timers = new Map<number, () => void>();
  const fetchCalls: { url: string; body: unknown; keepalive?: boolean }[] = [];
  const apiCalls: { path: string; body?: unknown }[] = [];

  function flushTimers() {
    const batch = [...timers.entries()];
    timers.clear();
    for (const [, fn] of batch) fn();
  }

  beforeEach(() => {
    resetStateMock();
    dom = createDom('http://localhost/#/inbox');
    timers.clear();
    fetchCalls.length = 0;
    apiCalls.length = 0;
    realSetTimeout = globalThis.setTimeout;
    realClearTimeout = globalThis.clearTimeout;
    realSetInterval = globalThis.setInterval;
    realClearInterval = globalThis.clearInterval;
    realFetch = globalThis.fetch;
    realIO = globalThis.IntersectionObserver;

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => {
      const id = timerSeq++;
      timers.set(id, () => fn());
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    globalThis.setInterval = (() => 1 as unknown as ReturnType<typeof setInterval>) as unknown as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({
        url: String(input),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
        keepalive: init?.keepalive,
      });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    // Provide a minimal IntersectionObserver so ForYou's visibilitychange effect registers.
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;
  });

  afterEach(async () => {
    timers.clear();
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    globalThis.fetch = realFetch;
    globalThis.IntersectionObserver = realIO;
    await dom.cleanup();
  });

  async function mountWith(items: P.ForYouItem[]) {
    hub.answer = async (path, opts) => {
      apiCalls.push({ path, body: opts?.body });
      if (path.startsWith('/api/foryou?')) {
        return { epoch: `ep_${Math.random()}`, at: Date.now(), items, quoted: [], identities: [], next: null, reset: true } satisfies P.ForYouPage;
      }
      if (path.startsWith('/api/foryou/fresh')) return { fresh: 0, known: true };
      return { ok: true };
    };
    await dom.mount(<ForYou />);
    await refreshForYou();
    await dom.flush();
    return dom.container;
  }

  test('a journal reset discards the previous feed and ignores a late page', async () => {
    db.sync = { v: 1, seq: 1, epoch: 'previous' };
    const host = await mountWith([item('old', 'old-message')]);
    expect(host.querySelector('[data-item="old"]')).not.toBeNull();
    const pending = Promise.withResolvers<P.ForYouPage>();
    const answer = hub.answer!;
    hub.answer = (path, opts) => path.startsWith('/api/foryou?') ? pending.promise : answer(path, opts);
    const late = refreshForYou();
    hub.answer = async (path, opts) => path.startsWith('/api/foryou?')
      ? { epoch: 'fresh', at: Date.now(), items: [item('new', 'new-message')], quoted: [], identities: [], next: null, reset: true }
      : answer(path, opts);
    db.sync = { v: 1, seq: 1, epoch: 'current' };
    notifyBootstrapReset();
    await dom.flush();
    pending.resolve({ epoch: 'before', at: Date.now(), items: [item('late', 'old-message')], quoted: [], identities: [], next: null, reset: true });
    await late;
    await dom.flush();
    expect(Array.from(host.querySelectorAll('[data-item]'), (el) => el.getAttribute('data-item'))).toEqual(['new']);
  });

  test('switching browser tabs (visibilitychange) or app tabs (unmount) preserves the 6s Undo window', async () => {
    const host = await mountWith([item('fy_1', 'msg_1'), item('fy_2', 'msg_2')]);
    expect(host.querySelectorAll('[data-item]').length).toBe(2);

    // Click Hide on fy_1.
    const hideBtn = host.querySelector('[data-item="fy_1"] [data-track="hide"]') as HTMLButtonElement;
    hideBtn.click();
    await dom.flush();

    expect(host.querySelectorAll('[data-item]').length).toBe(1);
    expect(toasted.length).toBe(1);
    expect(toasted[0]!.actionLabel).toBe('Undo');
    expect(apiCalls.filter((c) => c.path === '/api/foryou/events')).toEqual([]);

    // Switch browser tabs (document.visibilityState -> 'hidden'): must NOT commit pending hides!
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await dom.flush();
    expect(fetchCalls.filter((c) => c.url === '/api/foryou/events')).toEqual([]);

    // Switch app tabs (unmount ForYou): must NOT commit pending hides!
    await dom.rerender(null);
    expect(apiCalls.filter((c) => c.path === '/api/foryou/events')).toEqual([]);

    // Click Undo from the toast, then remount ForYou: fy_1 is restored and timer no longer fires!
    toasted[0]!.action?.();
    flushTimers();
    await dom.flush();
    expect(apiCalls.filter((c) => c.path === '/api/foryou/events')).toEqual([]);

    await dom.rerender(<ForYou />);
    expect(host.querySelector('[data-item="fy_1"]')).not.toBeNull();
  });

  test('beforeunload and pagehide flush pending hides cleanly once via keepalive even after switching app tabs', async () => {
    const host = await mountWith([item('fy_unload', 'msg_u')]);
    (host.querySelector('[data-item="fy_unload"] [data-track="hide"]') as HTMLButtonElement).click();
    await dom.flush();

    // Navigate away to another app tab (unmount ForYou), then reload the page.
    await dom.rerender(null);

    window.dispatchEvent(new Event('beforeunload'));
    window.dispatchEvent(new Event('pagehide'));

    const sent = fetchCalls.filter((c) => c.url === '/api/foryou/events');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.keepalive).toBe(true);
    expect((sent[0]!.body as { events: P.ForYouEvent[] }).events).toEqual([
      expect.objectContaining({ itemId: 'fy_unload', kind: 'hidden' }),
    ]);
  });

  test('more / less toggles send unified two-way triage marks and toggle cleanly off', async () => {
    const host = await mountWith([item('fy_q', 'msg_q', 'quiet'), item('fy_p', 'msg_p', 'push')]);
    const moreQ = host.querySelector('[data-item="fy_q"] [data-track="more like this"]') as HTMLButtonElement;
    const lessQ = host.querySelector('[data-item="fy_q"] [data-track="less like this"]') as HTMLButtonElement;
    const lessP = host.querySelector('[data-item="fy_p"] [data-track="less like this"]') as HTMLButtonElement;

    // Quiet item: click More -> Louder ({ alert: true, less: false })
    moreQ.click();
    await dom.flush();
    expect(moreQ.getAttribute('aria-pressed')).toBe('true');

    // Click More again -> toggle off ({ alert: null, less: false })
    moreQ.click();
    await dom.flush();
    expect(moreQ.getAttribute('aria-pressed')).toBe('false');

    // Click Less on quiet item -> Quieter ({ alert: null, less: true })
    lessQ.click();
    await dom.flush();
    expect(lessQ.getAttribute('aria-pressed')).toBe('true');

    // Push item: click Less -> Alert was wrong ({ alert: false, less: false })
    lessP.click();
    await dom.flush();
    expect(lessP.getAttribute('aria-pressed')).toBe('true');

    // Toggle off on push item -> ({ alert: null, less: false })
    lessP.click();
    await dom.flush();
    expect(lessP.getAttribute('aria-pressed')).toBe('false');

    const fb = apiCalls.filter((c) => c.path.includes('/feedback'));
    expect(fb).toEqual([
      { path: '/api/messages/msg_q/feedback', body: { alert: true, less: false } },
      { path: '/api/messages/msg_q/feedback', body: { alert: null, less: false } },
      { path: '/api/messages/msg_q/feedback', body: { alert: null, less: true } },
      { path: '/api/messages/msg_p/feedback', body: { alert: false, less: false } },
      { path: '/api/messages/msg_p/feedback', body: { alert: null, less: false } },
    ]);
  });
});
