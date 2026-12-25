import { afterEach, beforeEach, expect, test } from 'bun:test';
import { holdTimers } from './fixtures/pollTimers.ts';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { useMutation, useRead, useResource, useSubscription } from '../src/ui/lifetime.ts';
import { usePagedResource, useWhileLoading } from '../src/ui/pages.ts';
import { queuedAction, transition, type Destination } from '../src/ui/composer/interaction.ts';
import type { AccountId, ConversationId, MessageId } from '../src/ui/ids.ts';

let dom: DomEnv;
beforeEach(() => { dom = createDom(); });
afterEach(async () => { await dom.cleanup(); });

test('a superseded A cannot publish into another A, even if the transport ignores abort', async () => {
  const reads: Array<{ signal: AbortSignal; resolve: (s: string) => void }> = [];
  const read = (_id: string, signal: AbortSignal) => new Promise<string>((resolve) => reads.push({ signal, resolve }));
  function Latest({ id }: { id: string | null }) {
    const result = useResource(id, read);
    return <span>{result?.tag === 'ready' ? result.data : result?.tag}</span>;
  }
  for (const id of ['a', 'b', 'a']) await dom.rerender(<Latest id={id} />);
  expect(reads.map((r) => r.signal.aborted)).toEqual([true, true, false]);
  reads[2].resolve('new');
  reads[0].resolve('old');
  reads[1].resolve('other');
  await dom.flush();
  expect(dom.container.textContent).toBe('new');
  await dom.rerender(<Latest id={null} />);
  expect(dom.container.textContent).toBe('');
  expect(reads[2].signal.aborted).toBe(true);
});

test('one cursor at a time, no stale appends across repeated queries and no stale buttons', async () => {
  const calls: Array<{ signal: AbortSignal; resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  const first = async (id: string) => id;
  const append = (_id: string, _data: string, signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => calls.push({ signal, resolve, reject }));
  let more!: () => Promise<void>;
  function Results({ id }: { id: string }) {
    const pages = usePagedResource(id, first, append);
    more = pages.more;
    return <span>{useWhileLoading(pages.result)} {pages.progress?.tag}</span>;
  }
  await dom.mount(<Results id="a" />);
  const stale = more;
  const old = more();
  await more();
  expect(calls.length).toBe(1);
  await dom.rerender(<Results id="b" />);
  expect(calls[0].signal.aborted).toBe(true);
  await dom.rerender(<Results id="a" />);
  await stale();
  const bad = more();
  calls[1].reject(new Error('offline'));
  await bad;
  await dom.flush();
  expect(dom.container.textContent).toBe('a failed');
  const retry = more();
  calls[2].resolve('a + new');
  calls[0].resolve('a + obsolete');
  await Promise.all([old, retry]);
  await dom.flush();
  expect(dom.container.textContent).toBe('a + new idle');
});

test('duplicate commands are gated synchronously and the next owner can start immediately', async () => {
  const commands: string[] = [];
  const done = Promise.withResolvers<void>();
  let run!: (command: string) => Promise<void>;
  function Editor({ id }: { id: string }) {
    const op = useMutation(id, (body: string) => {
      commands.push(body);
      return done.promise;
    }, () => commands.push('error'));
    run = op.run;
    return null;
  }
  await dom.mount(<Editor id="a" />);
  const saving = run('');
  await run('duplicate');
  await dom.rerender(<Editor id="b" />);
  const other = run('b');
  done.reject(new Error('offline'));
  await Promise.all([saving, other]);
  expect(commands).toEqual(['', 'b', 'error']);
});

test('one subscription uses the current handler and unsubscribes on exit', async () => {
  const seen: string[] = [];
  const listeners = new Set<(value: string) => void>();
  const subscribe = (fn: (value: string) => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  };
  function Watch({ id }: { id: string }) {
    useSubscription(subscribe, (v) => seen.push(id + v));
    return null;
  }
  await dom.mount(<Watch id="a" />);
  const [listener] = listeners;
  await dom.rerender(<Watch id="b" />);
  expect([...listeners]).toEqual([listener]);
  listener('!');
  expect(seen).toEqual(['b!']);
  await dom.rerender(null);
  expect(listeners.size).toBe(0);
  listener('late');
  expect(seen).toEqual(['b!']);
});

test('a late dismissal only closes the surface that sent it', () => {
  const review = transition({ kind: 'camera' }, { kind: 'review', start: 2 });
  expect(transition(review, { kind: 'dismiss', which: 'camera' })).toEqual({ kind: 'review', start: 2 });
  expect(transition(review, { kind: 'dismiss', which: 'review' })).toEqual({ kind: 'closed' });
});

test('a deferred send requires the same conversation, account and reply target', () => {
  const to: Destination = { convId: 'room' as ConversationId, accountId: 'sender' as AccountId, replyTo: 'reply' as MessageId };
  expect(queuedAction(to, to, false, true)).toBe('wait');
  expect(queuedAction(to, to, false, false)).toBe('send');
  expect(queuedAction(to, to, true, false)).toBe('cancel');
  expect(queuedAction(to, { ...to, convId: 'other' as ConversationId }, false, false)).toBe('cancel');
  expect(queuedAction(to, { ...to, accountId: undefined }, false, false)).toBe('cancel');
  expect(queuedAction(to, { ...to, replyTo: undefined }, false, false)).toBe('cancel');
  expect(queuedAction(to, { ...to, newTopic: 'new topic' }, false, false)).toBe('cancel');
});

test('a completed write replaces the poll in flight and disposal prevents a late refresh', async () => {
  const old = Promise.withResolvers<string>();
  let calls = 0;
  let request!: AbortSignal;
  const read = (_id: string, signal: AbortSignal) => {
    request = signal;
    calls++;
    return old.promise;
  };
  let replace!: (data: string) => void;
  let refresh!: () => Promise<void>;
  function Status() {
    const status = useRead('a', read, 4000);
    ({ replace, refresh } = status);
    return <span>{status.result?.tag === 'ready' && status.result.data}</span>;
  }
  await dom.mount(<Status />);
  replace('new');
  expect(request.aborted).toBe(true);
  old.resolve('stale');
  await dom.flush();
  expect(dom.container.textContent).toBe('new');
  await dom.rerender(null);
  await refresh();
  expect(calls).toBe(1);
});

test('polling waits for a manual retry on first failure and for the pending read when its interval changes', async () => {
  using timers = holdTimers(1500, 15_000);
  const next = Promise.withResolvers<string>();
  let calls = 0;
  const read = async () => {
    if (++calls === 1) throw new Error('offline');
    return calls === 2 ? 'first' : next.promise;
  };
  function Status({ ms }: { ms: number }) {
    const result = useResource('owner', read, { pollMs: ms });
    if (result?.tag === 'failed') return <button onClick={result.retry}>Retry</button>;
    return <span>{result?.tag === 'ready' && result.data}</span>;
  }
  await dom.mount(<Status ms={1500} />);
  expect(timers.pending()).toEqual([]);
  dom.container.querySelector('button')!.click();
  await dom.flush();
  timers.fire(1500);
  await dom.rerender(<Status ms={15_000} />);
  expect(calls).toBe(3);
  expect(timers.pending()).toEqual([]);
  expect(dom.container.textContent).toBe('first');
  next.resolve('second');
  await dom.flush();
  expect(dom.container.textContent).toBe('second');
  expect(timers.pending()).toEqual([15_000]);
  await dom.rerender(null);
  expect(timers.pending()).toEqual([]);
});
