import { expect, test } from 'bun:test';
import { http } from '@dither-chat/protocol';
import { bundleShim } from '../../../scripts/pr-demo.ts';
import { createDemoFetch } from '../../../scripts/static-demo/fetch.ts';
import { createDemoStore, type FetchData } from '../../../scripts/static-demo/store.ts';

function fixture() {
  const base = new URL('https://example.org/after/');
  const data: Record<string, unknown> = {
    'manifest.json': { conversations: { room: 'room.json' }, mediaMap: { '/media/photo': './demo-data/media/photo' } },
    'bootstrap.json': {
      accounts: [{ id: 'account', selfIdentityId: 'self' }],
      identities: [{ id: 'self' }],
      conversations: [{ id: 'room', shape: 'direct', peerPersonId: 'peer', vantages: [{ accountId: 'account', unread: 2 }] }],
      mail: { threads: [{ id: 'letter', unread: 1, roles: ['inbox'] }] },
      sync: { seq: 7 },
    },
    'room.json': { messages: [{ id: 'first', ts: 1 }, { id: 'second', ts: 2 }], identities: [] },
    'extras.json': { accountsKinds: { kinds: ['demo'] } },
    'media/photo': 'photo',
  };
  const loads: string[] = [];
  const fetchData: FetchData = async (input) => {
    const path = String(input).replace(base.href + 'demo-data/', '');
    loads.push(path);
    return path in data ? Response.json(data[path]) : new Response(null, { status: 404 });
  };
  const events: { t: string; seq?: number }[][] = [];
  const store = createDemoStore(base, fetchData, (payload) => events.push(JSON.parse(payload)));
  const request = createDemoFetch(store, fetchData, base, base.href);
  const json = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const response = await request(path, { method, body: JSON.stringify(body) });
    expect(response.ok).toBe(true);
    return response.json() as Promise<any>;
  };
  return { loads, events, request, json };
}

test('concurrent reads share a page and respect before, after and limit', async () => {
  const { loads, json } = fixture();
  const page = '/api/conversations/room/messages';
  const [before, after, last] = await Promise.all([json(page + '?before=2:second'), json(page + '?after=1'), json(page + '?limit=1')]);
  expect(before.messages).toEqual([{ id: 'first', ts: 1 }]);
  expect(after.messages).toEqual([{ id: 'second', ts: 2 }]);
  expect(last.hasMore).toBe(true);
  expect(loads).toEqual(['manifest.json', 'room.json']);
});

test('send, edit, react and delete share the conversation, person timeline, search and live sequence', async () => {
  const { events, json } = fixture();
  await json('/api/bootstrap');
  const { messageId } = await json('/api/chats/person%3Apeer/messages', { body: 'first draft' });
  expect(events[0].map((e) => e.t)).toEqual(['sent', 'message', 'conversation', 'sends', 'sync']);
  expect(events[0][4].seq).toBe(8);
  expect((await json('/api/bootstrap')).conversations[0].vantages[0].unread).toBe(0);
  const path = '/api/messages/' + messageId;
  await json(path + '/edit', { body: 'revised' });
  await json(path + '/react', { key: 'star' });
  expect((await json('/api/search?q=revised')).hits[0].message.id).toBe(messageId);
  expect((await json('/api/persons/peer/timeline')).messages[0]).toMatchObject({
    body: 'revised', prevBody: 'first draft', reactions: [{ key: 'star', count: 1, me: true }],
  });
  await json(path + '/delete', {});
  expect((await json('/api/conversations/room/messages?limit=1')).messages[0]).toMatchObject({ deleted: true, body: '' });
  expect((await json('/api/sync', {})).sync.seq).toBe(11);
});

test('mail, preferences and uploads stay local to one demo frame', async () => {
  const { json } = fixture();
  await json('/api/mail/flag', { threadIds: ['letter'], seen: true });
  await json('/api/mail/move', { threadIds: ['letter'], to: 'archive' });
  await json(http.rule.path, { scope: 'all', target: null, level: 'none' }, http.rule.method);
  expect(await json('/api/bootstrap')).toMatchObject({ mail: { threads: [{ unread: 0, roles: [] }] }, rules: [{ level: 'none' }] });
  expect((await fixture().json('/api/bootstrap')).mail.threads[0].unread).toBe(1);
  const upload = await json('/api/uploads/start', { name: 'note.txt', size: 4 });
  expect(await json('/api/uploads/' + upload.id)).toEqual(upload);
});

test('media resolves relative to the frame, typed routes work and unsupported API calls stay offline', async () => {
  const { request, json, loads } = fixture();
  expect(await json('/media/photo')).toBe('photo');
  expect(await json(http.kinds.path)).toEqual({ kinds: ['demo'] });
  expect((await request('/api/unknown')).status).toBe(404);
  expect((await request('/api/unknown', { method: 'POST' })).status).toBe(501);
  expect(loads).toEqual(['manifest.json', 'media/photo', 'extras.json']);
});

test('the PR demo produces a self-contained browser bundle', async () => {
  const js = await bundleShim();
  expect(js).toContain('__ditherStaticDemoInstalled');
  expect(js).not.toContain('node:fs');
  expect(() => new Function(js)).not.toThrow();
});
