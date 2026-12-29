/**
 * Unified hub-local profile bundles (profilebundle.ts, routes/people.ts):
 * - GET /api/profiles/:key returns person, loose-identity, conversation, and space bundles without calling adapters.
 * - If-None-Match returns 304 Not Modified while unchanged and invalidates when about, note, or messages change.
 * - POST /api/profiles/batch returns mixed bundle / notModified / notFound results in one request.
 * - keepAbout / Abouts.keep record `about` changes in the sync journal so clients revalidate passively.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Abouts } from '../src/about.ts';
import { keepAbout } from '../src/people.ts';
import { parseProfileKey } from '../src/profilebundle.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

let dir: string;
let store: Store;
let srv: HubServer;
let base: string;
let discord: AccountRow;
let aliceId: string;
let alicePerson: string;
let strangerId: string;
let groupConvId: string;
let spaceId: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dither-pbuf-'));
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('test-secret'));
  discord = store.createAccount({ network: 'discord', label: 'main', color: '#5865f2', adapter: 'discord' });
  store.ingest(discord, { t: 'identity', identity: { nativeId: 'al', displayName: 'Alice', handle: 'alice', contact: true } });
  store.ingest(discord, { t: 'identity', identity: { nativeId: 'st', displayName: 'Stranger' } });
  store.ingest(discord, { t: 'space', space: { nativeId: 'srv1', kind: 'community', name: 'Guild One' } });
  store.ingest(discord, { t: 'conversation', conversation: { nativeId: 'gm1', shape: 'group', name: 'Weekend Crew', participants: ['al'] } });
  store.ingest(discord, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['al'] } });
  store.ingest(discord, { t: 'message', message: { nativeId: 'm1', conversation: 'dm1', author: 'al', ts: Date.now() - 60_000, body: 'hey there' } });
  store.ingest(discord, { t: 'message', message: { nativeId: 'm2', conversation: 'gm1', author: 'st', ts: Date.now() - 30_000, body: 'hi group' } });

  aliceId = hubId('idn', 'discord', 'al');
  strangerId = hubId('idn', 'discord', 'st');
  alicePerson = store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', aliceId)!.person_id;
  groupConvId = hubId('cnv', 'discord', 'gm1');
  spaceId = hubId('spc', 'discord', 'srv1');

  keepAbout(store, aliceId, discord.id, 'discord', { bio: 'First bio', pronouns: 'she/her' }, Date.now() - 10_000);

  const sup = {
    authorize: () => null,
    online: () => true,
    stop: async () => {},
    command: async () => {
      throw new Error('profile bundle routes must stay hub-local and never call adapters');
    },
  } as any;
  const triage = new Triage(store);
  srv = new HubServer(store, sup, triage, {
    port: 0,
    hostname: '127.0.0.1',
    dataDir: dir,
    webDist: dir,
    open: true,
    secret: 'test-secret',
  });
  const port = srv.start().port!;
  base = `http://127.0.0.1:${port}`;
  srv.flush();
  await srv.matches.refresh();
});

afterAll(() => {
  srv.stop();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('parseProfileKey accepts valid prefixed keys and rejects malformed ones', () => {
  expect(parseProfileKey('p:per_123')).toEqual({ kind: 'person', id: 'per_123', key: 'p:per_123' });
  expect(parseProfileKey('i:idn_abc')).toEqual({ kind: 'identity', id: 'idn_abc', key: 'i:idn_abc' });
  expect(parseProfileKey('c:cnv_1')).toEqual({ kind: 'conversation', id: 'cnv_1', key: 'c:cnv_1' });
  expect(parseProfileKey('s:spc_1')).toEqual({ kind: 'space', id: 'spc_1', key: 's:spc_1' });
  expect(parseProfileKey('x:per_1')).toBeNull();
  expect(parseProfileKey('p:bad/path')).toBeNull();
  expect(parseProfileKey('per_1')).toBeNull();
});

test('GET /api/profiles/:key bundles person data and supports 304 ETag validation', async () => {
  const r1 = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`);
  expect(r1.status).toBe(200);
  const etag1 = r1.headers.get('etag');
  expect(etag1).toBeTruthy();
  const b1 = (await r1.json()) as P.PersonProfileBundle;
  expect(b1.kind).toBe('person');
  expect(b1.key).toBe(`p:${alicePerson}`);
  expect(b1.coreOnly).toBeUndefined();
  expect(b1.profile.abouts[0]?.bio).toBe('First bio');
  expect(b1.profile.totalMessages).toBe(1);
  expect(b1.chart?.days).toBe(30);
  expect(b1.changes).toBeDefined();
  expect(b1.voice).toBeDefined();
  expect(b1.counts).toBeDefined();

  // Conditional GET with matching ETag returns 304 Not Modified (including URL-encoded colons).
  const r2 = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`, {
    headers: { 'if-none-match': etag1! },
  });
  expect(r2.status).toBe(304);
  const r2Enc = await fetch(`${base}/api/profiles/${encodeURIComponent(`p:${alicePerson}`)}?days=30&tz=UTC`, {
    headers: { 'if-none-match': etag1! },
  });
  expect(r2Enc.status).toBe(304);

  // Core-only mode returns a smaller payload omitting chart/changes/voice/matches.
  const rCore = await fetch(`${base}/api/profiles/p:${alicePerson}?core=1`);
  expect(rCore.status).toBe(200);
  const bCore = (await rCore.json()) as P.PersonProfileBundle;
  expect(bCore.coreOnly).toBe(true);
  expect(bCore.chart).toBeUndefined();
  expect(bCore.changes).toBeUndefined();
  expect(bCore.voice).toBeUndefined();
  expect(bCore.etag).not.toBe(etag1);

  // Updating the person's bio invalidates the ETag and returns fresh data.
  keepAbout(store, aliceId, discord.id, 'discord', { bio: 'Updated bio', pronouns: 'she/her' }, Date.now());
  srv.flush();
  const r3 = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`, {
    headers: { 'if-none-match': etag1! },
  });
  expect(r3.status).toBe(200);
  const b3 = (await r3.json()) as P.PersonProfileBundle;
  expect(b3.etag).not.toBe(etag1);
  expect(b3.profile.abouts[0]?.bio).toBe('Updated bio');
});

test('GET /api/profiles/:key handles loose identities, conversations, spaces, and 404s', async () => {
  const rId = await fetch(`${base}/api/profiles/i:${strangerId}?core=1`);
  expect(rId.status).toBe(200);
  const bId = (await rId.json()) as P.PersonProfileBundle;
  expect(bId.kind).toBe('person');
  expect(bId.profile.personId).toBeNull();
  expect(bId.profile.totalMessages).toBe(1);

  const rConv = await fetch(`${base}/api/profiles/c:${groupConvId}`);
  expect(rConv.status).toBe(200);
  const bConv = (await rConv.json()) as P.PlaceProfileBundle;
  expect(bConv.kind).toBe('place');
  expect(bConv.about).toBeNull();
  expect(bConv.changes).toBeDefined();

  const rSpace = await fetch(`${base}/api/profiles/s:${spaceId}`);
  expect(rSpace.status).toBe(200);
  const bSpace = (await rSpace.json()) as P.PlaceProfileBundle;
  expect(bSpace.kind).toBe('place');

  const rMissing = await fetch(`${base}/api/profiles/p:per_nonexistent`);
  expect(rMissing.status).toBe(404);
});

test('POST /api/profiles/batch returns bundles, 304 notModified, and notFound in one call', async () => {
  const first = (await (await fetch(`${base}/api/profiles/p:${alicePerson}?core=1`)).json()) as P.PersonProfileBundle;

  const r = await fetch(`${base}/api/profiles/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      coreOnly: true,
      items: [
        { key: `p:${alicePerson}`, etag: first.etag },
        { key: `i:${strangerId}` },
        { key: `s:${spaceId}` },
        { key: 'p:per_missing' },
      ],
    } satisfies P.ProfileBatchRequest),
  });
  expect(r.status).toBe(200);
  const data = (await r.json()) as P.ProfileBatchResponse;
  expect(data.items).toHaveLength(4);
  expect(data.items[0]).toEqual({ key: `p:${alicePerson}`, notModified: true, etag: first.etag });
  expect('bundle' in data.items[1]! && data.items[1].bundle.kind === 'person').toBe(true);
  expect('bundle' in data.items[2]! && data.items[2].bundle.kind === 'place').toBe(true);
  expect(data.items[3]).toEqual({ key: 'p:per_missing', notFound: true });
});

test('keepAbout journals an about event replayed by POST /api/sync', async () => {
  const before = store.journal.position();
  const at = Date.now() + 5000;
  keepAbout(store, strangerId, discord.id, 'discord', { bio: 'Hello from journal' }, at);
  srv.flush();

  const r = await fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ v: before.v, epoch: before.epoch, since: before.seq, timelines: [] }),
  });
  expect(r.status).toBe(200);
  const sync = (await r.json()) as { events?: P.ClientEvent[] };
  const aboutEv = sync.events?.find((e): e is Extract<P.ClientEvent, { t: 'about' }> => e.t === 'about' && e.targetId === strangerId);
  expect(aboutEv).toEqual({ t: 'about', targetKind: 'identity', targetId: strangerId, at });
});

test('person ETag invalidates when a recent message body is edited', async () => {
  const r1 = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`);
  expect(r1.status).toBe(200);
  const etag1 = r1.headers.get('etag')!;
  const msgId = hubId('msg', 'discord', 'm1');
  store.db.query('UPDATE message SET body = ?, edited_ts = ? WHERE id = ?').run('edited body text', Date.now(), msgId);

  const r2 = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`, { headers: { 'if-none-match': etag1 } });
  expect(r2.status).toBe(200);
  const b2 = (await r2.json()) as P.PersonProfileBundle;
  expect(b2.etag).not.toBe(etag1);
  expect(b2.profile.recent.some((m) => m.body === 'edited body text')).toBe(true);
});

test('bundle GETs perform zero SQLite writes under PRAGMA query_only = ON and honor strict account selection', async () => {
  const alt = store.createAccount({ network: 'discord', label: 'alt', color: '#999', adapter: 'discord' });
  store.ingest(alt, { t: 'conversation', conversation: { nativeId: 'gm1', shape: 'group', name: 'Weekend Crew', participants: ['al'] } });
  store.db
    .query('INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at')
    .run(
      groupConvId,
      discord.id,
      JSON.stringify({
        fields: { name: { value: 'Weekend Crew', canEdit: true } },
        members: { list: [{ id: 'unknown_member_99' }], complete: true },
        moderation: { banned: ['unknown_banned_1'], requesting: ['unknown_req_1'] },
        ownership: { owner: 'unknown_owner_1', canTransfer: false },
        pinned: { messages: ['m2'], complete: true, canEdit: false },
      }),
      Date.now(),
    );
  srv.flush();

  store.db.exec('PRAGMA query_only = ON');
  let groupEtag = '';
  try {
    const rPerson = await fetch(`${base}/api/profiles/p:${alicePerson}?days=30&tz=UTC`);
    expect(rPerson.status).toBe(200);
    const rGroupA = await fetch(`${base}/api/profiles/c:${groupConvId}?account=${discord.id}`);
    expect(rGroupA.status).toBe(200);
    groupEtag = rGroupA.headers.get('etag')!;
    const bGroupA = (await rGroupA.json()) as P.PlaceProfileBundle;
    expect(bGroupA.accountId).toBe(discord.id);
    expect(bGroupA.about?.accountId).toBe(discord.id);
    expect(bGroupA.about?.pinned?.messages).toHaveLength(1);

    // Requesting account B (which has no kept About) must NOT return account A's About.
    const rGroupB = await fetch(`${base}/api/profiles/c:${groupConvId}?account=${alt.id}`);
    expect(rGroupB.status).toBe(200);
    const bGroupB = (await rGroupB.json()) as P.PlaceProfileBundle;
    expect(bGroupB.accountId).toBe(alt.id);
    expect(bGroupB.about).toBeNull();
  } finally {
    store.db.exec('PRAGMA query_only = OFF');
  }

  // Editing a pinned message invalidates the place ETag.
  const pinId = hubId('msg', 'discord', 'm2');
  store.db.query('UPDATE message SET body = ?, edited_ts = ? WHERE id = ?').run('edited pinned text', Date.now(), pinId);
  const rGroupAfter = await fetch(`${base}/api/profiles/c:${groupConvId}?account=${discord.id}`, {
    headers: { 'if-none-match': groupEtag },
  });
  expect(rGroupAfter.status).toBe(200);
  const bGroupAfter = (await rGroupAfter.json()) as P.PlaceProfileBundle;
  expect(bGroupAfter.about?.pinned?.messages[0]?.body).toBe('edited pinned text');

  // A move between two places this account sees changes the destination, even
  // if none of the original's content or the pinning place's settings changed.
  const destination = hubId('cnv', 'discord', 'dm1');
  store.db.query('UPDATE message SET conversation_id = ? WHERE id = ?').run(destination, pinId);
  try {
    const moved = await fetch(`${base}/api/profiles/c:${groupConvId}?account=${discord.id}`, {
      headers: { 'if-none-match': bGroupAfter.etag },
    });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as P.PlaceProfileBundle).about?.pinned?.messages[0]?.conversationId).toBe(destination);
  } finally {
    store.db.query('UPDATE message SET conversation_id = ? WHERE id = ?').run(groupConvId, pinId);
  }
});

for (const forum of [false, true]) test('a network-only pin respects removals during and after a ' + (forum ? 'forum' : 'group') + ' refresh', async () => {
  const account = store.createAccount({ network: 'telegram', label: 'observer', color: '#999', adapter: 'telegram' });
  store.ingest(account, { t: 'hello', network: 'telegram', version: '1', capabilities: ['about', 'configure'] });
  const conversation = forum ? 'club/topic' : 'group';
  const message = `${conversation}-agenda`;
  if (forum) store.ingest(account, { t: 'space', space: { nativeId: 'club', kind: 'community', name: 'Club' } });
  store.ingest(account, { t: 'conversation', conversation: { nativeId: conversation, shape: forum ? 'channel' : 'group',
    ...(forum ? { spaces: [{ nativeId: 'club', position: '1' }] } : {}) } });
  store.ingest(account, { t: 'message', live: false, message: { nativeId: message, conversation, author: 'peer', ts: 1, body: 'Agenda' } });
  const id = forum ? hubId('spc', 'telegram', 'club') : hubId('cnv', 'telegram', conversation);
  const kind = forum ? 'space' : 'conversation';
  const listed: P.About = { fields: { name: { value: 'Club', canEdit: true } }, pinned: { messages: [message], canEdit: true } };
  let now = 10;
  let writing = Promise.withResolvers<void>();
  let edited = Promise.withResolvers<P.About>();
  let answer = Promise.resolve(listed);
  const profiles = new Abouts({
    store, now: () => now, online: () => true, pickAccount: () => account.id,
    command: <T>(_account: string, cmd: { t: string }) => {
      if (cmd.t !== 'configure') return answer as Promise<T>;
      writing.resolve();
      return edited.promise as Promise<T>;
    },
  });
  const refresh = () => profiles.get(kind, id, account.id);
  const unpin = (ts = ++now) => store.ingest(account, { t: 'pin', conversation, message, pinned: false, ts });
  const read = async (etag = '') => {
    srv.flush();
    const response = await fetch(`${base}/api/profiles/${forum ? 's' : 'c'}:${id}?account=${account.id}`, { headers: { 'if-none-match': etag } });
    expect(response.status).toBe(200);
    return await response.json() as P.PlaceProfileBundle;
  };
  if (!forum) {
    // The member picker stores About directly, even if no profile is open.
    answer = Promise.resolve({ ...listed, pinned: { ...listed.pinned!, observedAt: now + 100 } });
    await profiles.candidates(id, account.id);
    expect(profiles.keptView(kind, id, account.id)?.pinned?.observedAt).toBe(now);
    answer = Promise.resolve(listed);
  }
  await refresh();
  const before = await read();
  expect(before.about?.pinned?.messages).toHaveLength(1);
  expect(before.about?.pinned?.messages[0]?.pinned).toBeUndefined();
  const delayed = Promise.withResolvers<P.About>();
  answer = delayed.promise;
  now++;
  const pending = refresh();
  unpin();
  now++;
  delayed.resolve(listed);
  expect((await pending).pinned).toMatchObject({ messages: [], missing: 0 });
  const after = await read(before.etag);
  expect(after.about?.pinned).toMatchObject({ messages: [], missing: 0 });
  now++;
  expect((await refresh()).pinned?.messages).toHaveLength(1);
  const restored = await read(after.etag);
  expect(restored.about?.pinned?.messages).toHaveLength(1);
  unpin();
  expect((await read(restored.etag)).about?.pinned?.messages).toHaveLength(0);

  // A second unpin arrives before the network list that could confirm
  // the intervening re-pin. Coalescing the history must not lose the state.
  const relisted = Promise.withResolvers<P.About>();
  answer = relisted.promise;
  now++;
  const inFlight = refresh();
  unpin();
  const removedAt = now;
  now++;
  relisted.resolve(listed);
  expect((await inFlight).pinned).toMatchObject({ messages: [], missing: 0 });
  expect((await read()).about?.pinned?.messages).toHaveLength(0);
  expect(store.messageView(hubId('msg', 'telegram', message))?.unpinnedAt).toBe(removedAt);

  // A concurrent read can confirm a re-pin. The completed edit wins for
  // settings, but an unpin during the write wins in either delivery order.
  for (const late of [false, true]) {
    const name = late ? 'Chess club' : 'Book club';
    writing = Promise.withResolvers<void>();
    edited = Promise.withResolvers<P.About>();
    const started = ++now;
    const change = profiles.configure(kind, id, { key: 'name', value: name }, account.id);
    await writing.promise;
    now++;
    expect((await refresh()).pinned?.messages).toHaveLength(1);
    const removed = ++now;
    if (!late) unpin(removed);
    now++;
    edited.resolve({ ...listed, fields: { name: { value: name, canEdit: true } } });
    const saved = await change;
    expect(saved).toMatchObject({ fetchedAt: now, fields: { name: { value: name } }, pinned: { observedAt: started } });
    expect(saved.pinned?.messages).toHaveLength(late ? 1 : 0);
    const etag = late ? (await read()).etag : '';
    if (late) unpin(removed);
    expect((await read(etag)).about).toMatchObject({ fields: { name: { value: name } }, pinned: { messages: [], missing: 0 } });
  }

  // An adapter can reuse an older list on a later request. That isn't a
  // re-pin, even for history deduplication when the same unpin is replayed.
  const count = () => store.one<{ n: number }>("SELECT COUNT(*) AS n FROM message_event WHERE message_id = ? AND kind = 'unpin'", hubId('msg', 'telegram', message))!.n;
  const beforeReplay = count();
  now++;
  unpin();
  expect(count()).toBe(beforeReplay);
  answer = Promise.resolve({ ...listed, pinned: { ...listed.pinned!, observedAt: before.about!.fetchedAt } });
  now++;
  expect((await refresh()).pinned?.messages).toHaveLength(0);
  unpin();
  expect(count()).toBe(beforeReplay);
});

test('POST /api/profiles/batch rejects oversized batches explicitly', async () => {
  const items = Array.from({ length: 45 }, (_, i) => ({ key: `p:per_${i}` }));
  const r = await fetch(`${base}/api/profiles/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  expect(r.status).toBe(400);
});

test('POST /api/profiles/batch yields to the event loop between items so concurrent requests are not starved', async () => {
  const items = [
    { key: `p:${alicePerson}` },
    { key: `i:${strangerId}` },
    { key: `c:${groupConvId}` },
    { key: `s:${spaceId}` },
  ];
  let turns = 0;
  const timer = setInterval(() => {
    turns++;
  }, 0);
  try {
    const [batchRes, ctxRes] = await Promise.all([
      fetch(`${base}/api/profiles/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items, days: 30, tz: 'UTC' } satisfies P.ProfileBatchRequest),
      }),
      fetch(`${base}/api/messages/${hubId('msg', 'discord', 'm1')}/context`),
    ]);
    expect(batchRes.status).toBe(200);
    expect(ctxRes.status).toBe(200);
    const data = (await batchRes.json()) as P.ProfileBatchResponse;
    expect(data.items).toHaveLength(4);
    expect(turns).toBeGreaterThanOrEqual(1);
  } finally {
    clearInterval(timer);
  }
});
