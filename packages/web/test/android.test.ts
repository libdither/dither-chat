import { describe, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import type { AndroidPort } from '../src/android.ts';
import { reportAppCrashes } from '../src/errors.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, connected, db, navigated, resetStateMock, stateMock } from './fixtures/state.ts';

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

    const p1 = bridge.request({ t: 'device.media', album: 'A' });
    const p2 = bridge.request({ t: 'device.media', album: 'B' });

    expect(sent).toHaveLength(2);
    const rid1 = sent[0].rid as number;
    const rid2 = sent[1].rid as number;
    expect(typeof rid1).toBe('number');
    expect(rid2).toBe(rid1 + 1);

    // Reply out of order: rid2 before rid1.
    deliver({ t: 'device.media', rid: rid2, items: [{ id: 'b1' }] });
    deliver({ t: 'device.media', rid: rid1, items: [{ id: 'a1' }] });

    expect((await p1).items.map((item) => item.id)).toEqual(['a1']);
    expect((await p2).items.map((item) => item.id)).toEqual(['b1']);
  });

  test('unifies ask() on rid, updates push signal, and preserves error metadata', async () => {
    const { port, sent, deliver } = fakePort();
    const bridge = createAndroidBridge(port);
    bridge.connect();

    // Success path with echoed rid updates bridge.push AND resolves ask().
    const reg1 = bridge.ask({ t: 'push.register', vapid: 'v1' }, 'push');
    const rid1 = sent[0].rid as number;
    expect(typeof rid1).toBe('number');
    deliver({ t: 'push', rid: rid1, endpoint: 'https://push.example/1', p256dh: 'k1', auth: 'a1' });

    const r1 = await reg1;
    expect(r1.endpoint).toBe('https://push.example/1');
    expect(bridge.push.value).toEqual({ endpoint: 'https://push.example/1', p256dh: 'k1', auth: 'a1' });

    // Error path with echoed rid rejects with .data metadata intact.
    const reg2 = bridge.ask({ t: 'push.register', vapid: 'v2' }, 'push');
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

    const p = bridge.ask({ t: 'push.register', vapid: 'v1' }, 'push');
    expect(typeof sent[0].rid).toBe('number');
    // Older APK answers without `rid`.
    deliver({ t: 'push', endpoint: 'https://push.example/legacy', p256dh: 'pk', auth: 'ak' });
    expect((await p).endpoint).toBe('https://push.example/legacy');

    const pErr = bridge.ask({ t: 'push.register', vapid: 'v2' }, 'push');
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
    const p = bridge.ask({ t: 'push.register', vapid: 'v1' }, 'push').then((r) => {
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
      expect(sent[0]).toEqual({ t: 'hello', crashAck: 1, links: true, shares: true });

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

    const p = bridge.request({ t: 'crashes.list' });
    const rid = sent[0].rid as number;
    deliver({ t: 'crashes', rid, list: [{ id: 'cr_manual', where: '/android/a', name: 'E', message: 'm' }] });

    const res = await p;
    expect(res.list.map((c) => c.id)).toEqual(['cr_manual']);
    expect(autoUploads).toBe(0);

    bridge.ackCrashes(['cr_manual']);
    expect(sent[1]).toEqual({ t: 'crashes.done', ids: ['cr_manual'] });
  });
});

const { prepareLink } = await import('../src/androidLinks.ts');
const { linkSites, webLinks } = await import('../src/linkSites.ts');
const { paletteStack } = await import('../src/palette.ts');
const { login } = await import('../src/login.ts');
const { accountsRev, freshHooks, spacesRev } = stateMock();

function account(id: string, network: P.Network, ...capabilities: P.Capability[]) {
  const a = { id, network, status: 'online', capabilities } as P.AccountView;
  db.accounts.set(id, a);
  return a;
}

test('the account page lists exactly the Android web hosts for each handler', async () => {
  const xml = await Bun.file(new URL('../../../apps/android/app/src/main/AndroidManifest.xml', import.meta.url)).text();
  const hosts: Record<string, string[]> = {};
  for (const [, kind, body] of xml.matchAll(/<activity-alias android:name="\.Link(\w+)"(.*?)<\/activity-alias>/gs)) {
    const sites = [...body.matchAll(/android:host="([^"]+\.[^"]+)"/g)].map(([, host]) => host);
    if (sites.length) hosts[kind] = sites.sort();
  }
  expect(Object.fromEntries(Object.entries(linkSites).map(([k, v]) => [k, [...v].sort()]))).toEqual(hosts);
});

test('chain icons reflect Android settings on return and only the sites each synced account can open', () => {
  resetStateMock();
  const { port, deliver } = fakePort();
  const bridge = createAndroidBridge(port);
  const existing = new Set(freshHooks);
  const stop = bridge.watchLinks();
  const sync = [...freshHooks].find((h) => !existing.has(h))!;
  const info = { t: 'info', opens: ['links', 'linkSettings'] };
  const state = (a: P.AccountView) => webLinks(a, bridge);
  try {
    bridge.connect();
    const group = account('group', 'signal', 'resolve');
    const direct = account('direct', 'signal', 'openDirect');
    const reader = account('reader', 'x', 'posts');
    connected.value = true;
    deliver(info);
    expect(state(group)).toBeNull(); // old app, no selection information
    deliver({ ...info, linkHosts: ['signal.group', 'x.com'] });
    expect(state(group)?.state).toBe('off');
    sync();
    expect(state(group)).toEqual({ state: 'on', text: 'signal.group' });
    expect(state(direct)?.state).toBe('off');
    expect(state(reader)).toEqual({ state: 'on', text: 'x.com' });
    expect(state(account('other', 'reddit'))).toBeNull();
    expect(webLinks(null, bridge)).toBeNull();
    deliver({ ...info, linkHosts: [] });
    expect(state(group)?.state).toBe('off');
    deliver({ ...info, linkHosts: ['signal.group', 'signal.me'] });
    expect(state(group)?.text).toBe('signal.group, signal.me');
    expect(state(direct)?.text).toBe('signal.me');
    group.status = 'offline';
    accountsRev.value++;
    expect(state(group)?.state).toBe('off');
    expect(state(direct)?.state).toBe('on');
    connected.value = false;
    expect(state(direct)?.state).toBe('off');
  } finally {
    stop();
    resetStateMock();
  }
});

test('Android link handlers wait for sync, follow all capable accounts and clear on disconnect and sign-out', () => {
  resetStateMock();
  const { port, sent, deliver } = fakePort();
  const bridge = createAndroidBridge(port);
  const existing = new Set(freshHooks);
  const stop = bridge.watchLinks();
  const sync = [...freshHooks].find((h) => !existing.has(h))!;
  const kinds = () => sent.filter((m) => m.t === 'links.set').map((m) => m.kinds);
  try {
    bridge.connect();
    deliver({ t: 'info', opens: ['links'] });
    const a = account('a', 'whatsapp', 'openDirect');
    account('b', 'whatsapp', 'resolve');
    connected.value = true;
    accountsRev.value++;
    expect(sent).toEqual([]);
    sync();
    db.accounts.delete('b');
    accountsRev.value++;
    a.status = 'offline';
    accountsRev.value++;
    expect(kinds()).toEqual([['WhatsAppContact', 'WhatsAppGroup'], ['WhatsAppContact'], []]);
    a.status = 'online';
    a.capabilities = ['send'];
    accountsRev.value++;
    expect(kinds()).toHaveLength(3);
    a.capabilities = ['openDirect'];
    accountsRev.value++;
    connected.value = false;
    connected.value = true;
    expect(kinds().slice(3)).toEqual([['WhatsAppContact'], []]);
    sync();
    account('c', 'discord');
    accountsRev.value++;
    db.spaces.set('club', { id: 'club', network: 'discord', accountIds: ['c'] } as P.SpaceView);
    spacesRev.value++;
    db.spaces.delete('club');
    spacesRev.value++;
    login.value = { setup: false };
    expect(kinds().slice(5)).toEqual([['WhatsAppContact'], ['DiscordChat', 'WhatsAppContact'], ['WhatsAppContact'], []]);
  } finally {
    stop();
    login.value = null;
    resetStateMock();
  }
});

test('Android can offer tweets and profiles independently as X accounts change', () => {
  resetStateMock();
  const { port, sent, deliver } = fakePort();
  const bridge = createAndroidBridge(port);
  const existing = new Set(freshHooks);
  const stop = bridge.watchLinks();
  try {
    bridge.connect();
    deliver({ t: 'info', opens: ['links'] });
    const reader = account('reader', 'x', 'posts');
    connected.value = true;
    for (const sync of freshHooks) if (!existing.has(sync)) sync();
    account('profiles', 'x', 'resolve');
    accountsRev.value++;
    reader.status = 'offline';
    accountsRev.value++;
    db.accounts.delete('profiles');
    accountsRev.value++;
    expect(sent.map((m) => m.kinds)).toEqual([['XPost'], ['X', 'XPost'], ['X'], []]);
  } finally {
    stop();
    resetStateMock();
  }
});

test('tweet links open the exact thread only with a live post reader', async () => {
  resetStateMock();
  connected.value = true;
  try {
    const reader = account('reader', 'x', 'posts');
    const profiles = account('profiles', 'x', 'resolve');
    answers.set('/api/links/check', () => ({ accounts: [reader, profiles] }));
    const id = '19' + '0'.repeat(16) + '1'; // too large to round-trip through Number
    const urls = [
      `https://x.com/demo/status/${id}?s=20&t=demo`,
      `https://twitter.com/demo/status/${id}/`,
      `https://mobile.twitter.com/i/web/status/${id}`,
      `https://x.com/i/status/${id}`,
      `https://www.x.com/demo/status/${id}/photo/2`,
      `https://mobile.x.com/demo/status/${id}/video/1`,
    ];
    for (const url of urls) (await prepareLink(url))!();
    expect(navigated).toEqual(urls.map(() => ({ view: 'inbox', conv: `pst_x_${id}` })));
    expect(paletteStack.peek()).toBeNull();
    answers.set('/api/links/check', () => ({ accounts: [profiles] }));
    expect(await prepareLink(urls[0])).toBeNull();
    answers.set('/api/links/check', () => ({ accounts: [{ ...reader, capabilities: ['resolve'] }] }));
    expect(await prepareLink(urls[0])).toBeNull();
  } finally {
    resetStateMock();
  }
});

test('an incoming invite or contact fills New without spending a lookup, sending or exposing the URL to the hub', async () => {
  resetStateMock();
  connected.value = true;
  try {
    for (const [network, url, capability] of [
      ['discord', 'https://discord.gg/club', 'resolve'],
      ['matrix', 'https://matrix.to/#/@demo:example.org', 'openDirect'],
      ['telegram', 'tg://join?invite=DemoClub1', 'resolve'],
      ['telegram', 'tg://resolve?domain=quicktest', 'openDirect'],
      ['telegram', 'https://t.me/s/quicktest', 'openDirect'],
      ['signal', 'https://signal.me/#p/+15550123', 'openDirect'],
      ['signal', 'https://signal.group/#demo-invite', 'resolve'],
      ['whatsapp', 'https://wa.me/15550123', 'openDirect'],
      ['whatsapp', 'https://chat.whatsapp.com/DemoInvite42', 'resolve'],
      ['instagram', 'https://instagram.com/example.test/', 'resolve'],
      ['messenger', 'https://m.me/quicktest', 'resolve'],
      ['x', 'https://x.com/quicktest', 'resolve'],
    ] as const) {
      const a = account('a', network, capability);
      const bodies: unknown[] = [];
      answers.set('/api/links/check', (o) => { bodies.push(o?.body); return { accounts: [a] }; });
      paletteStack.value = null;
      const open = await prepareLink(url);
      expect(paletteStack.value).toBeNull();
      expect(open).toBeFunction();
      open!();
      expect(paletteStack.peek()).toMatchObject([{ kind: 'new', q: url }]);
      expect(bodies).toEqual([{ network, message: undefined }]);
    }
    expect([...new Set(asked)]).toEqual(['/api/links/check']);
    expect(navigated).toEqual([]);
  } finally {
    paletteStack.value = null;
    resetStateMock();
  }
});

test('unsupported links, inactive accounts and changes during the check fall back', async () => {
  resetStateMock();
  connected.value = true;
  try {
    const a = account('a', 'telegram', 'resolve');
    const b = account('b', 'discord', 'openDirect');
    answers.set('/api/links/check', () => ({ accounts: [a, b] }));
    for (const raw of [
      'https://t.me/quicktest/12', 'tg://login?token=demo', 'tg://resolve?domain=quicktest&post=2', 'https://t.me/quicktest?start=x',
      'https://t.me/login', 'https://discord.gg/%zz', 'https://discord.gg.example.org/club', 'https://x.com/example/status/bad',
      'https://x.com/demo/status/12/analytics', 'https://x.com/demo/status/12/photo/5', 'https://twitter.com.example.org/demo/status/12',
      'https://wa.me/15550123?text=hello', 'https://t.me/quicktest#narrow/channel/12', 'https://x@t.me/quicktest', 'javascript:alert(1)',
    ]) expect(await prepareLink(raw)).toBeNull();
    expect(asked).toEqual([]);
    expect(await prepareLink('https://discord.gg/club')).toBeNull();
    answers.set('/api/links/check', () => ({ accounts: [] }));
    expect(await prepareLink('https://t.me/quicktest')).toBeNull();
    answers.set('/api/links/check', () => {
      db.accounts.delete(a.id);
      return { accounts: [a] };
    });
    expect(await prepareLink('https://t.me/quicktest')).toBeNull();
  } finally {
    resetStateMock();
  }
});

test('permalinks require the right chat and a live account in it, including Matrix threads', async () => {
  resetStateMock();
  connected.value = true;
  try {
    const a = account('a', 'discord');
    const b = account('b', 'matrix');
    db.conversations.set('chat', { id: 'chat', network: 'discord', nativeId: '22', shape: 'direct', spaceIds: [] as string[], vantages: [{ accountId: 'a', unread: 0, mentions: 0, lastReadTs: null }] } as P.ConversationView);
    db.conversations.set('thread', { id: 'thread', network: 'matrix', nativeId: '!room:example.org|reply', vantages: [{ accountId: 'b', unread: 0, mentions: 0, lastReadTs: null }] } as P.ConversationView);
    answers.set('/api/links/check', (o) => {
      const { message } = o!.body as { message: string };
      return { accounts: [a, b], target: message === '33' ? { id: 'first', conversationId: 'chat' } : message === '$event' ? { id: 'second', conversationId: 'thread' } : null };
    });
    const url = 'https://discord.com/channels/@me/22';
    (await prepareLink(url))!();
    (await prepareLink(url + '/33'))!();
    (await prepareLink('https://matrix.to/#/!room%3Aexample.org/%24event?via=example.org'))!();
    expect(navigated).toEqual([{ view: 'inbox', conv: 'chat' }, { view: 'inbox', conv: 'chat', msg: 'first' }, { view: 'inbox', conv: 'thread', msg: 'second' }]);
    expect(await prepareLink(url + '/44')).toBeNull();
    expect(await prepareLink('https://discord.com/channels/@me/99/33')).toBeNull();
    expect(await prepareLink('https://matrix.to/#/!other:example.org/$event')).toBeNull();
    a.status = 'offline';
    account('other', 'discord');
    answers.set('/api/links/check', () => ({ accounts: [...db.accounts.values()] }));
    expect(await prepareLink(url)).toBeNull();
  } finally {
    resetStateMock();
  }
});

test('resume, network, and open messages from Android wake the live link immediately', () => {
  resetStateMock();
  const wakes: ('wake' | 'network')[] = [];
  const { port, deliver } = fakePort();
  const bridge = createAndroidBridge(port, { wakeLink: (r) => wakes.push(r) });
  bridge.connect();
  deliver({ t: 'resume' });
  deliver({ t: 'network' });
  deliver({ t: 'open', hash: '#/inbox/c/cnv_tap?n=nid_7' });
  expect(wakes).toEqual(['wake', 'network', 'wake']);
  expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_tap', msg: undefined }]);
  resetStateMock();
});

test('catch-up tidies stale native Android notifications via notifications.list without clearing unread, newer, or keep rows', async () => {
  resetStateMock();
  const { port, sent, deliver } = fakePort();
  const bridge = createAndroidBridge(port);
  const existing = new Set(freshHooks);
  const stop = bridge.watchLinks();
  const sync = [...freshHooks].find((h) => !existing.has(h))!;
  try {
    bridge.connect();
    db.conversations.set('cnv_read', { id: 'cnv_read', network: 'discord', nativeId: '1', shape: 'direct', spaceIds: [], vantages: [{ accountId: 'a', unread: 0, mentions: 0, lastReadTs: 2000 }] } as unknown as P.ConversationView);
    db.conversations.set('cnv_unread', { id: 'cnv_unread', network: 'discord', nativeId: '2', shape: 'direct', spaceIds: [], vantages: [{ accountId: 'a', unread: 1, mentions: 0, lastReadTs: 1000 }] } as unknown as P.ConversationView);
    db.conversations.set('cnv_newer', { id: 'cnv_newer', network: 'discord', nativeId: '3', shape: 'direct', spaceIds: [], vantages: [{ accountId: 'a', unread: 0, mentions: 0, lastReadTs: 1500 }] } as unknown as P.ConversationView);
    connected.value = true;
    deliver({ t: 'info', version: '0.15.19', opens: ['notifications.clear', 'notifications.list'] });
    sync();

    const listReq = sent.find((m) => m.t === 'notifications.list');
    expect(listReq).toBeDefined();
    deliver({
      t: 'notifications',
      rid: listReq!.rid,
      items: [
        { tag: 'cnv_read', ts: 1900 },
        { tag: 'cnv_read', ts: 1900, keep: true },
        { tag: 'cnv_unread', ts: 1800 },
        { tag: 'cnv_newer', ts: 2500 },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    const clears = sent.filter((m) => m.t === 'notifications.clear');
    expect(clears).toEqual([{ t: 'notifications.clear', items: [{ tag: 'cnv_read', upTo: 1900 }] }]);
  } finally {
    stop();
    resetStateMock();
  }
});
