/**
 * What the networks say about a person (people.ts, docs/profile.md), against the demo world's adapters run in
 * process: which account asks, native ids turned into hub ones, the answer kept and shown first next time, and what
 * an offline account or an adapter without `profile` still gets.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { createDemoAccounts, demoFactory } from '../src/demo.ts';
import { keepAbout, People } from '../src/people.ts';
import { mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-people-'));
let store: Store;
let people: People;
const offline = new Set<string>();
const asked: { account: string; who: string }[] = [];
const adapters = new Map<string, { command: (c: P.AdapterCommand) => void }>();
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

/** Alice, by her handle on each network. */
const ALICE: Partial<Record<P.Network, string>> = { discord: 'alice.chen', signal: '+1 555 0137', whatsapp: '+15550137', matrix: '@alicechen:matrix.org' };
const identityOf = (net: P.Network) => store.one<{ id: string }>('SELECT id FROM identity WHERE network = ? AND handle = ?', net, ALICE[net]!)!.id;

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  // The world's first events in one transaction: one write to disk, not one per event (seconds on a busy disk).
  store.db.transaction(() => {
    for (const acc of createDemoAccounts(store)) {
      const adir = join(dir, acc.id);
      mkdirSync(adir, { recursive: true });
      const a = demoFactory(acc, adir)!;
      adapters.set(acc.id, a);
      a.start((ev) => {
        if (ev.t === 'reply') {
          const p = pending.get(ev.id);
          pending.delete(ev.id);
          if (ev.ok) p?.resolve(ev.result);
          else p?.reject(new Error(ev.error));
          return;
        }
        store.ingest(store.account(acc.id)!, ev);
      });
    }
  })();
  store.flush();
  people = new People({
    store,
    online: (a) => !offline.has(a),
    command: <T>(account: string, cmd: Parameters<ConstructorParameters<typeof People>[0]['command']>[1]) =>
      new Promise<T>((resolve, reject) => {
        const id = crypto.randomUUID();
        asked.push({ account, who: cmd.t === 'profile' ? cmd.who : 'set' });
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        adapters.get(account)!.command({ ...cmd, id } as P.AdapterCommand);
      }),
  });
});

afterAll(() => {
  for (const a of adapters.values()) (a as unknown as { stop(): void }).stop();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('Discord: bio, status, a friend, servers in common with their nickname and roles, mutual friends in hub ids', async () => {
  const id = identityOf('discord');
  const v = await people.get(id);
  expect(v.stale).toBeUndefined();
  expect(v.network).toBe('discord');
  expect(v.bio).toContain('film photography');
  expect(v.pronouns).toBe('she/her');
  expect(v.status).toEqual({ text: 'at the crag', emoji: '🧗' });
  expect(v.relationship).toBe('friend');
  const libdither = store.one<{ id: string }>(`SELECT id FROM space WHERE name = 'libdither'`)!.id;
  expect(v.mutualSpaces).toContainEqual({ spaceId: libdither, nativeId: expect.any(String), nick: 'alice (testing)', roles: [{ name: 'Testers', color: '#3BA55C' }] });
  expect(v.mutualFriends!.length).toBe(3);
  expect(v.mutualFriends!.every((f) => f.startsWith('idn_'))).toBe(true);
  expect(v.identities.map((i) => i.displayName).sort()).toEqual(['Jordan', 'Ravi', 'Theo']);
  expect(v.links).toContainEqual({ label: 'GitHub', value: 'alicechen', url: 'https://github.com/alicechen', verified: true });
});

test('asked through an account that shares a conversation with them, and once per ten minutes', async () => {
  const id = identityOf('signal');
  asked.length = 0;
  const a = await people.get(id);
  expect(a.accountId).toBe('acc_demo-signal');
  expect(a.bio).toBe('on the wall, back at 8');
  expect(a.links).toEqual([{ label: 'Phone', value: '+1 555 0137', url: 'tel:+15550137' }]);
  await people.get(id);
  expect(asked.length).toBe(1);
  await people.get(id, true);
  expect(asked.length).toBe(2);
  // Kept, for the profile's first paint.
  expect(people.kept([id]).map((k) => k.bio)).toEqual(['on the wall, back at 8']);
});

test('your own: your friends; an offline account: what it said last, saying why', async () => {
  const me = store.one<{ self_identity: string }>(`SELECT self_identity FROM account WHERE id = 'acc_demo-signal'`)!.self_identity;
  const mine = await people.get(me);
  expect(mine.relationship).toBeUndefined();
  expect(mine.friends!.length).toBeGreaterThan(5);
  offline.add('acc_demo-signal');
  const id = identityOf('signal');
  const v = await people.get(id, true);
  expect(v.stale).toContain('is not connected');
  expect(v.bio).toBe('on the wall, back at 8');
  offline.delete('acc_demo-signal');
});

test('your own bio through the demo adapter: set, kept, and on Signal the status line too', async () => {
  const me = store.one<{ self_identity: string }>(`SELECT self_identity FROM account WHERE id = 'acc_demo-signal'`)!.self_identity;
  const v = await people.setBio(me, 'climbing at 6');
  expect(v.bio).toBe('climbing at 6');
  expect(people.kept([me])[0].bio).toBe('climbing at 6');
  expect(JSON.parse(store.one<{ status: string }>('SELECT status FROM identity WHERE id = ?', me)!.status).text).toBe('climbing at 6');
  expect((await people.get(me, true)).bio).toBe('climbing at 6');
  await expect(people.setBio(me, 'x'.repeat(141))).rejects.toThrow('Too long for Signal: 141 characters, and it takes 140.');
  // Someone else's, and Matrix's (no bio there): refused before asking.
  asked.length = 0;
  await expect(people.setBio(identityOf('signal'), 'hi')).rejects.toThrow('Only your own profile');
  const mx = store.one<{ self_identity: string }>(`SELECT self_identity FROM account WHERE id = 'acc_demo-matrix'`)!.self_identity;
  await expect(people.setBio(mx, 'hi')).rejects.toThrow('cannot be changed from here');
  expect(asked.length).toBe(0);
});

test('an adapter without profile: said plainly, nothing asked', async () => {
  const acc = store.account('acc_demo-matrix')!;
  store.ingest(acc, { t: 'hello', network: 'matrix', version: '1', capabilities: ['send'] });
  asked.length = 0;
  const v = await people.get(identityOf('matrix'), true);
  expect(v.stale).toBe('The Matrix adapter cannot read profiles yet.');
  expect(asked.length).toBe(0);
});

test('someone Signal knows only by SMS (an imported tel: or mailto: id): said plainly, Signal not asked', async () => {
  const acc = store.account('acc_demo-signal')!;
  store.ingest(acc, { t: 'hello', network: 'signal', version: '1', capabilities: ['send', 'profile'] });
  for (const nativeId of ['tel:+15550199', 'mailto:ann.lee@example.com']) {
    store.ingest(acc, { t: 'identity', identity: { nativeId, displayName: 'Ann Lee' } });
    store.flush();
    const id = store.one<{ id: string }>('SELECT id FROM identity WHERE network = ? AND native_id = ?', 'signal', nativeId)!.id;
    asked.length = 0;
    const v = await people.get(id, true);
    expect(v.stale).toBe('Known only from SMS in an imported backup: there is no Signal profile to ask for.');
    expect(asked.length).toBe(0);
  }
});

test('keepAbout preserves mutualFriends/friends/posts on unasked and light reads, marks gone without erasing metadata, and handles deferMs', async () => {
  const s = new Store(':memory:', mediaSigner('s'));
  try {
    const acc = s.createAccount({ id: 'acc_x', network: 'x', label: 'main', color: '#000', adapter: 'x' });
    s.ingest(acc, { t: 'hello', network: 'x', version: '1', capabilities: ['profile'] });
    s.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'self-x', isSelf: true } });
    s.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', displayName: 'Cara', handle: 'cara_c' } });
    s.ingest(acc, { t: 'identity', identity: { nativeId: 'u2', displayName: 'Dan', handle: 'dan_d' } });
    const id = s.one<{ id: string }>(`SELECT id FROM identity WHERE network = 'x' AND native_id = 'u1'`)!.id;

    // Full active fetch populates bio, mutualFriends, and posts.
    const t0 = 1_700_000_000_000;
    keepAbout(s, id, acc.id, 'x', {
      bio: 'original bio',
      mutualFriends: ['u2'],
      posts: [{ id: 'p1', url: 'https://x.com/u1/status/p1', ts: t0, author: 'u1', text: 'hello' }],
    }, t0);

    // Passive unasked event without mutualFriends/posts keeps them intact.
    keepAbout(s, id, acc.id, 'x', { bio: 'updated bio' }, t0 + 1000, true);
    const afterUnasked = JSON.parse(s.one<{ data: string }>('SELECT data FROM about WHERE target_id = ?', id)!.data) as P.PersonAbout & { unasked?: true };
    expect(afterUnasked.bio).toBe('updated bio');
    expect(afterUnasked.unasked).toBe(true);
    expect(afterUnasked.mutualFriends).toEqual(['u2']);
    expect(afterUnasked.posts?.map((p) => p.id)).toEqual(['p1']);

    // Light read preserves posts and omitted mutualFriends while clearing unasked.
    keepAbout(s, id, acc.id, 'x', { bio: 'light bio' }, t0 + 2000, false, { light: true });
    const afterLight = JSON.parse(s.one<{ data: string }>('SELECT data FROM about WHERE target_id = ?', id)!.data) as P.PersonAbout & { unasked?: true };
    expect(afterLight.bio).toBe('light bio');
    expect(afterLight.unasked).toBeUndefined();
    expect(afterLight.mutualFriends).toEqual(['u2']);
    expect(afterLight.posts?.map((p) => p.id)).toEqual(['p1']);

    // deferMs from adapter returns deferMs + stale without overwriting the kept profile.
    const cmds: unknown[] = [];
    let reply: P.PersonAbout = { deferMs: 900_000 };
    const p = new People({
      store: s,
      online: () => true,
      command: async (_a, cmd) => {
        cmds.push(cmd);
        return reply as never;
      },
    });
    const deferred = await p.get(id, { force: true, light: true, mutuals: false });
    expect(cmds[0]).toEqual({ t: 'profile', who: 'u1', light: true, mutuals: false });
    expect(deferred.deferMs).toBe(900_000);
    expect(deferred.stale).toContain('try again later');
    expect(deferred.bio).toBe('light bio');
    expect((JSON.parse(s.one<{ data: string }>('SELECT data FROM about WHERE target_id = ?', id)!.data) as P.PersonAbout).deferMs).toBeUndefined();

    // Permanent gone preserves prior metadata while recording the gone tombstone.
    reply = { gone: 'suspended' };
    const gone = await p.get(id, { force: true });
    expect(gone.gone).toBe('suspended');
    expect(gone.bio).toBe('light bio');
    expect(gone.stale).toBeUndefined();

    // Stale-while-revalidate returns the kept profile immediately while triggering a background refresh.
    let resolveBg!: (v: P.PersonAbout) => void;
    const bgPromise = new Promise<P.PersonAbout>((r) => (resolveBg = r));
    s.db.query('UPDATE about SET fetched_at = ? WHERE target_id = ?').run(Date.now() - 60 * 60_000, id);
    const pSwr = new People({
      store: s,
      online: () => true,
      command: async () => bgPromise as never,
    });
    const immediate = await pSwr.get(id, { swr: true });
    expect(immediate.bio).toBe('light bio');
    resolveBg({ bio: 'refreshed bio' });
    await bgPromise;
    await Promise.resolve();
    expect(pSwr.kept([id])[0].bio).toBe('refreshed bio');
  } finally {
    s.db.close();
  }
});
