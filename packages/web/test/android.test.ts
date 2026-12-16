import { describe, expect, mock, test } from 'bun:test';
import type { AndroidPort } from '../src/android.ts';
import { reportAppCrashes } from '../src/errors.ts';
import { phoneMock } from './fixtures/phone.ts';
import { stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { createAndroidBridge } = await import('../src/android.ts');

function fakePort() {
  const sent: Record<string, unknown>[] = [];
  let listener: ((e: { data: string }) => void) | null = null;
  const port: AndroidPort = {
    postMessage(msg: string) {
      sent.push(JSON.parse(msg));
    },
    addEventListener(_type: 'message', fn: (e: { data: string }) => void) {
      listener = fn;
    },
  };
  const deliver = (msg: Record<string, unknown>) => {
    listener?.({ data: JSON.stringify(msg) });
  };
  return { port, sent, deliver };
}

describe('android bridge unified rid RPC', () => {
  test('correlates concurrent out-of-order request() calls strictly by rid', async () => {
    const { port, sent, deliver } = fakePort();
    const bridge = createAndroidBridge(port);
    bridge.connect();

    const p1 = bridge.request<{ items: string[] }>({ t: 'device.media', album: 'A' });
    const p2 = bridge.request<{ items: string[] }>({ t: 'device.media', album: 'B' });

    expect(sent).toHaveLength(2);
    const rid1 = sent[0].rid as number;
    const rid2 = sent[1].rid as number;
    expect(typeof rid1).toBe('number');
    expect(rid2).toBe(rid1 + 1);

    // Reply out of order: rid2 before rid1.
    deliver({ t: 'device.media', rid: rid2, items: ['b1'] });
    deliver({ t: 'device.media', rid: rid1, items: ['a1'] });

    expect((await p1).items).toEqual(['a1']);
    expect((await p2).items).toEqual(['b1']);
  });

  test('unifies ask() on rid, updates push signal, and preserves error metadata', async () => {
    const { port, sent, deliver } = fakePort();
    const bridge = createAndroidBridge(port);
    bridge.connect();

    // Success path with echoed rid updates bridge.push AND resolves ask().
    const reg1 = bridge.ask<{ endpoint: string }>({ t: 'push.register', vapid: 'v1' }, 'push');
    const rid1 = sent[0].rid as number;
    expect(typeof rid1).toBe('number');
    deliver({ t: 'push', rid: rid1, endpoint: 'https://push.example/1', p256dh: 'k1', auth: 'a1' });

    const r1 = await reg1;
    expect(r1.endpoint).toBe('https://push.example/1');
    expect(bridge.push.value).toEqual({ endpoint: 'https://push.example/1', p256dh: 'k1', auth: 'a1' });

    // Error path with echoed rid rejects with .data metadata intact.
    const reg2 = bridge.ask<{ endpoint: string }>({ t: 'push.register', vapid: 'v2' }, 'push');
    const rid2 = sent[1].rid as number;
    deliver({ t: 'push.error', rid: rid2, error: 'Refused', server: 'https://push.example', http: false });

    let caught: any;
    try {
      await reg2;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe('Refused');
    expect(caught.data.server).toBe('https://push.example');
    expect(caught.data.http).toBe(false);
  });

  test('ask() remains backwards compatible with older APKs that omit rid', async () => {
    const { port, sent, deliver } = fakePort();
    const bridge = createAndroidBridge(port);
    bridge.connect();

    const p = bridge.ask<{ endpoint: string }>({ t: 'push.register', vapid: 'v1' }, 'push');
    expect(typeof sent[0].rid).toBe('number');
    // Older APK answers without `rid`.
    deliver({ t: 'push', endpoint: 'https://push.example/legacy', p256dh: 'pk', auth: 'ak' });
    expect((await p).endpoint).toBe('https://push.example/legacy');

    const pErr = bridge.ask<{ endpoint: string }>({ t: 'push.register', vapid: 'v2' }, 'push');
    deliver({ t: 'push.error', error: 'No distributor', action: 'open', pkg: 'org.example.push' });
    let err: any;
    try {
      await pErr;
    } catch (e) {
      err = e;
    }
    expect(err.message).toBe('No distributor');
    expect(err.data.pkg).toBe('org.example.push');
  });

  test('ask() ignores rid-less broadcasts once the APK advertises a rid-capable bridge', async () => {
    const { port, sent, deliver } = fakePort();
    const bridge = createAndroidBridge(port);
    bridge.connect();

    // New APK announces crashes.done (and therefore rid-correlated bridge RPCs).
    deliver({ t: 'info', version: '1.3.0', distributors: [], opens: ['crashes.done'] });

    let settled = false;
    const p = bridge.ask<{ endpoint: string }>({ t: 'push.register', vapid: 'v1' }, 'push').then((r) => {
      settled = true;
      return r;
    });
    const rid = sent[0].rid as number;

    // An unrelated rid-less broadcast (e.g. push status on hello/unregister) updates the signal but must NOT settle ask().
    deliver({ t: 'push', endpoint: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.push.value).toBeNull();
    expect(settled).toBe(false);

    // Only the matching rid reply settles the pending ask().
    deliver({ t: 'push', rid, endpoint: 'https://push.example/corr', p256dh: 'pk', auth: 'ak' });
    expect((await p).endpoint).toBe('https://push.example/corr');
    expect(settled).toBe(true);
  });
});

describe('two-phase crashes.done acknowledgement', () => {
  test('hello() advertises crashAck: 1 and legacy crashes without ids upload without sending crashes.done', async () => {
    const { port, sent, deliver } = fakePort();
    const realFetch = globalThis.fetch;
    const seen: any[] = [];
    let uploaded!: () => void;
    const uploadDone = new Promise<void>((r) => (uploaded = r));

    globalThis.fetch = ((_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)));
      uploaded();
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;

    try {
      const bridge = createAndroidBridge(port);
      bridge.connect();
      bridge.hello();
      expect(sent[0]).toEqual({ t: 'hello', crashAck: 1, shares: true });

      // Older APK does not list crashes.done and sends crashes without ids (already deleted via legacy take()).
      deliver({ t: 'info', version: '1.0.0', distributors: [], opens: ['camera'] });
      deliver({ t: 'crashes', list: [{ where: '/android/old', name: 'Boom', message: 'legacy' }] });

      await uploadDone;
      await Promise.resolve();
      await Promise.resolve();
      expect(seen).toHaveLength(1);
      expect(sent.some((m) => m.t === 'crashes.done')).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('acknowledges accepted and non-429 4xx crashes while keeping 429, 5xx, and network errors on disk', async () => {
    const { port, sent, deliver } = fakePort();
    const realFetch = globalThis.fetch;
    const seenBodies: any[] = [];
    let resolveDone!: () => void;
    const doneSent = new Promise<void>((r) => (resolveDone = r));

    const origPost = port.postMessage;
    port.postMessage = (msg: string) => {
      origPost(msg);
      const parsed = JSON.parse(msg);
      if (parsed.t === 'crashes.done') resolveDone();
    };

    globalThis.fetch = ((_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seenBodies.push(body);
      if (body.where === '/android/ok') return Promise.resolve(new Response(null, { status: 204 }));
      if (body.where === '/android/400') return Promise.resolve(new Response('bad request', { status: 400 }));
      if (body.where === '/android/422') return Promise.resolve(new Response('invalid', { status: 422 }));
      if (body.where === '/android/429') return Promise.resolve(new Response('slow down', { status: 429 }));
      if (body.where === '/android/500') return Promise.resolve(new Response('fail', { status: 500 }));
      return Promise.reject(new Error('network offline'));
    }) as typeof fetch;

    try {
      const bridge = createAndroidBridge(port);
      bridge.connect();
      deliver({ t: 'info', version: '1.2.3', distributors: [], opens: ['crashes.done'] });
      deliver({
        t: 'crashes',
        list: [
          { id: 'cr_ok', where: '/android/ok', name: 'Boom', message: 'first' },
          { id: 'cr_400', where: '/android/400', name: 'Boom', message: 'bad' },
          { id: 'cr_422', where: '/android/422', name: 'Boom', message: 'unproc' },
          { id: 'cr_429', where: '/android/429', name: 'Boom', message: 'rate-limited' },
          { id: 'cr_500', where: '/android/500', name: 'Boom', message: 'second' },
          { id: 'cr_net', where: '/android/net', name: 'Boom', message: 'third' },
        ],
      });

      await doneSent;
      expect(seenBodies).toHaveLength(6);
      const ack = sent.find((m) => m.t === 'crashes.done');
      expect(ack).toEqual({ t: 'crashes.done', ids: ['cr_ok', 'cr_400', 'cr_422'] });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('does not send crashes.done when all crash uploads fail', async () => {
    const { port, sent, deliver } = fakePort();
    let releaseUpload!: () => void;
    const uploadFinished = new Promise<void>((r) => (releaseUpload = r));

    const bridge = createAndroidBridge(port, {
      reportCrashes: async (list) => {
        const realFetch = globalThis.fetch;
        globalThis.fetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
        try {
          const ids = await reportAppCrashes(list, '1.0.0');
          releaseUpload();
          return ids;
        } finally {
          globalThis.fetch = realFetch;
        }
      },
    });
    bridge.connect();

    deliver({
      t: 'crashes',
      list: [{ id: 'cr_fail', where: '/android/uncaught', name: 'Err', message: 'offline' }],
    });
    await uploadFinished;
    // Flush microtask queue so any erroneous crashes.done post would have executed.
    await Promise.resolve();
    await Promise.resolve();

    expect(sent.some((m) => m.t === 'crashes.done')).toBe(false);
  });

  test('explicit crashes.list request correlates by rid without duplicate auto-upload and ackCrashes sends crashes.done', async () => {
    const { port, sent, deliver } = fakePort();
    let autoUploads = 0;
    const bridge = createAndroidBridge(port, {
      reportCrashes: async () => {
        autoUploads++;
        return [];
      },
    });
    bridge.connect();

    const p = bridge.request<{ list: { id: string }[] }>({ t: 'crashes.list' });
    const rid = sent[0].rid as number;
    deliver({ t: 'crashes', rid, list: [{ id: 'cr_manual', where: '/android/a', name: 'E', message: 'm' }] });

    const res = await p;
    expect(res.list.map((c) => c.id)).toEqual(['cr_manual']);
    expect(autoUploads).toBe(0);

    bridge.ackCrashes(['cr_manual']);
    expect(sent[1]).toEqual({ t: 'crashes.done', ids: ['cr_manual'] });
  });
});
