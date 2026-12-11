/**
 * Closeness (closeness.ts): how much you have had to do with each person, month by month. Direct chats count every
 * message either way, groups count their messages less the bigger the group, servers count replies between you and
 * their mentions of you; bots count for nothing; activityView sums a person's identities, and the graph sends you
 * apart. Ties between two other people: replies, reactions, turns in a small group, and friends a profile names.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { activityView, Closeness, closeTo, closeness } from '../src/closeness.ts';
import { graphTuning, peopleGraph, setGraphTuning } from '../src/graph.ts';
import { HubServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-closeness-'));
let store: Store;
const did = (n: string) => hubId('idn', 'discord', n);
const sid = (n: string) => hubId('idn', 'signal', n);
const month = (y: number, m: number) => y * 12 + m;
const MAR24 = Date.UTC(2024, 2, 15);
const JAN23 = Date.UTC(2023, 0, 10);

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  const d = store.createAccount({ network: 'discord', label: 'main', color: '#111', adapter: 'discord' });
  const s = store.createAccount({ network: 'signal', label: 's', color: '#333', adapter: 'signal' });
  store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
  store.ingest(s, { t: 'status', status: 'online', self: { nativeId: 'mes', displayName: 'Me', isSelf: true } });
  for (const a of ['ann', 'dee']) store.ingest(d, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase() } });
  store.ingest(d, { t: 'identity', identity: { nativeId: 'helper', displayName: 'Helper', isBot: true } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-bot', shape: 'direct', participants: ['me', 'helper'] } });
  for (const a of ['ann-s', 'fay']) store.ingest(s, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase() } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-ann', shape: 'direct', participants: ['me', 'ann'] } });
  store.ingest(s, { t: 'conversation', conversation: { nativeId: 'grp', shape: 'group', name: 'Three', participants: ['mes', 'ann-s', 'fay'] } });
  store.ingest(d, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild' } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'ch', shape: 'channel', name: 'general', spaces: [{ nativeId: 'g1' }], participants: ['me', 'dee'] } });
  store.mergePersons(store.ensurePerson(did('ann')), store.ensurePerson(sid('ann-s')));
  let n = 0;
  const msg = (acc: typeof d, conversation: string, author: string, ts: number, extra: Record<string, unknown> = {}) =>
    store.ingest(acc, { t: 'message', message: { nativeId: `m${++n}`, conversation, author, ts, body: 'x', ...extra } });
  // A direct chat: two from Ann, one from you, all counted for Ann.
  msg(d, 'dm-ann', 'ann', MAR24);
  msg(d, 'dm-ann', 'ann', MAR24 + 1);
  msg(d, 'dm-ann', 'me', MAR24 + 2);
  // A bot's direct chat, however busy.
  for (let i = 0; i < 5; i++) msg(d, 'dm-bot', 'helper', MAR24 + i);
  // A group of three: each of their messages is worth 2/3; yours count for no one.
  for (let i = 0; i < 3; i++) msg(s, 'grp', 'fay', JAN23 + i);
  msg(s, 'grp', 'ann-s', JAN23 + 5);
  msg(s, 'grp', 'mes', JAN23 + 6);
  // A server channel: Dee replies to you (1.5) and mentions you (1); an @everyone and talk among others do not count.
  msg(d, 'ch', 'me', MAR24);
  msg(d, 'ch', 'dee', MAR24 + 1, { replyTo: `m${n}` });
  msg(d, 'ch', 'dee', MAR24 + 2, { mentionsSelf: true });
  msg(d, 'ch', 'dee', MAR24 + 3, { mentionsSelf: true, mentionsAll: true });
  msg(d, 'ch', 'dee', MAR24 + 4);
  store.db.query('INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, ?, ?)').run(did('dee'), d.id, JSON.stringify({ mutualFriends: [{ id: 'a' }, { id: 'b' }] }), 1);
  // Others in the channel: Eve answers Dee twice and reacts to one of Dee's; a profile says Eve and Dee are friends.
  store.ingest(d, { t: 'identity', identity: { nativeId: 'eve', displayName: 'Eve' } });
  msg(d, 'ch', 'dee', MAR24 + 10);
  const dee = n;
  msg(d, 'ch', 'eve', MAR24 + 11, { replyTo: `m${dee}` });
  msg(d, 'ch', 'eve', MAR24 + 12, { replyTo: `m${dee}` });
  store.db.query(`INSERT INTO reaction (message_id, identity_id, key) VALUES (?, ?, '👍')`).run(hubId('msg', 'discord', `m${dee}`), did('eve'));
  store.db.query('INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, ?, ?)').run(did('eve'), d.id, JSON.stringify({ mutualFriends: ['dee'] }), 1);
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('each kind of talk, by month, weight × 10; you are never counted', () => {
  const run = closeness(store.db);
  expect(run.byIdentity[did('ann')]).toEqual([month(2024, 2), 30]);
  expect(run.byIdentity[sid('fay')]).toEqual([month(2023, 0), 20]);
  expect(run.byIdentity[sid('ann-s')]).toEqual([month(2023, 0), 7]);
  expect(run.byIdentity[did('dee')]).toEqual([month(2024, 2), 25]);
  expect(Object.keys(run.byIdentity).some((k) => k === did('me') || k === sid('mes'))).toBe(false);
  expect(run.byIdentity[did('helper')]).toBeUndefined();
  expect(run.mutual).toEqual({ [did('dee')]: 2, [did('eve')]: 1 });
  expect(run.from).toBe(month(2023, 0));
});

test('a person is the sum of their identities, keyed as the graph keys them', () => {
  const view = activityView(store, closeness(store.db));
  const ann = store.ensurePerson(did('ann'));
  expect(view.people[ann]).toEqual([month(2023, 0), 7, month(2024, 2), 30]);
  expect(view.people[did('dee')]).toEqual([month(2024, 2), 25]);
  expect(view.mutual[did('dee')]).toBe(2);
});

test('the graph sends you apart, by your name, and everyone you have a direct chat with', () => {
  const g = peopleGraph(store);
  expect(g.me?.name).toBe('Me');
  expect(g.people.some((p) => p.name === 'Me')).toBe(false);
  expect(g.people.find((p) => p.id === store.ensurePerson(did('ann')))?.dm.length).toBeGreaterThan(0);
});

test('places: your own messages in a server (any channel) or a group, and the time you spent in them', () => {
  const MAY24 = Date.UTC(2024, 4, 3);
  const visit = (id: string, conv: string | null, space: string | null, active: number) =>
    store.db
      .query(`INSERT INTO visit (id, device, view, conversation_id, space_id, start_at, end_at, active, source, updated_at) VALUES (?, 'dev', 'conversation', ?, ?, ?, ?, ?, 'rail', ?)`)
      .run(id, conv, space, MAY24, MAY24 + active * 1000, active, MAY24);
  const ch = hubId('cnv', 'discord', 'ch');
  const guild = hubId('spc', 'discord', 'g1');
  const grp = hubId('cnv', 'signal', 'grp');
  visit('v1', ch, null, 120);
  visit('v2', null, guild, 60);
  visit('v3', hubId('cnv', 'discord', 'dm-ann'), null, 300);
  const run = closeness(store.db);
  expect(run.byPlace[guild]).toEqual([month(2024, 2), 10, month(2024, 4), 30]);
  expect(run.byPlace[grp]).toEqual([month(2023, 0), 10]);
  // Time in a direct chat counts for the person in it.
  expect(run.byIdentity[did('ann')]).toEqual([month(2024, 2), 30, month(2024, 4), 50]);
  expect(activityView(store, run).places?.[guild]).toEqual(run.byPlace[guild]);
  store.db.query('DELETE FROM visit').run();
});

test('the graph says which accounts list someone as a friend', () => {
  const d = (store.db.query(`SELECT id FROM account WHERE network = 'discord'`).get() as { id: string }).id;
  store.db.query(`INSERT INTO person_link (account_id, identity_id, relationship) VALUES (?, ?, 'friend')`).run(d, did('dee'));
  const g = peopleGraph(store);
  const ai = g.accounts.indexOf(d);
  expect(g.people.find((p) => p.id === did('dee'))?.friend).toEqual([ai]);
  expect(g.people.find((p) => p.id === store.ensurePerson(did('ann')))?.friend).toBeUndefined();
});

test('ties between two others: replies and reactions either way, turns in a small group; never you', () => {
  const run = closeness(store.db);
  const key = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
  // Eve answered Dee twice (1 each) and reacted once (0.3).
  expect(run.ties[key(did('dee'), did('eve'))]).toEqual([month(2024, 2), 23]);
  // In the group of three, Ann spoke right after Fay: a turn (0.5). Your own turns and replies tie no one to you.
  expect(run.ties[key(sid('ann-s'), sid('fay'))]).toEqual([month(2023, 0), 5]);
  expect(Object.keys(run.ties).some((k) => k.includes(did('me')) || k.includes(sid('mes')))).toBe(false);
  expect(run.friendPairs).toEqual([did('eve'), did('dee')]);
});

test('the activity keys ties as the graph does, leaving out pairs under 2', () => {
  const t = activityView(store, closeness(store.db)).ties!;
  const pairs: [string, string, number[]][] = [];
  for (let k = 0; k < t.links.length; ) {
    const n = t.links[k + 2];
    pairs.push([t.ids[t.links[k]], t.ids[t.links[k + 1]], t.links.slice(k + 3, k + 3 + 2 * n)]);
    k += 3 + 2 * n;
  }
  // Ann and Fay's one turn is too little; Dee and Eve's 2.3 is kept.
  expect(pairs.map(([a, b, m]) => [[a, b].sort(), m])).toEqual([[[did('dee'), did('eve')].sort(), [month(2024, 2), 23]]]);
  expect([t.ids[t.friends[0]], t.ids[t.friends[1]]].sort()).toEqual([did('dee'), did('eve')].sort());
});

test('your tuning of importance is kept, checked, and can be forgotten', () => {
  expect(graphTuning(store.db)).toBeNull();
  const tuning = { weights: { talk: 1, places: 0.5, friends: 0.4, listed: 0.6, networks: 0.3, circle: 0.8 }, fade: 12, fitted: { at: 5, before: 0.4, after: 0.6 } };
  expect(setGraphTuning(store.db, tuning)).toEqual(tuning);
  expect(graphTuning(store.db)).toEqual(tuning);
  expect(() => setGraphTuning(store.db, { ...tuning, fade: 100 })).toThrow();
  expect(() => setGraphTuning(store.db, { ...tuning, weights: { ...tuning.weights, talk: -1 } })).toThrow();
  expect(graphTuning(store.db)).toEqual(tuning);
  setGraphTuning(store.db, null);
  expect(graphTuning(store.db)).toBeNull();
});

test('third-party @mentions, small-event co-attendance, and two-way reciprocity rank real friendships above one-way replies', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-closeness-ties-'));
  const s = new Store(join(d2, 'hub.sqlite'), (raw) => raw ?? null);
  try {
    const dc = s.createAccount({ network: 'discord', label: 'dc', color: '#111', adapter: 'discord' });
    s.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
    for (const id of ['cora', 'milo', 'fan', 'celeb']) s.ingest(dc, { t: 'identity', identity: { nativeId: id, displayName: id } });
    s.ingest(dc, { t: 'space', space: { nativeId: 'srv', kind: 'community', name: 'Big Server' } });
    s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'chan', shape: 'channel', name: 'general', spaces: [{ nativeId: 'srv' }], participants: ['me', 'cora', 'milo', 'fan', 'celeb'] } });
    let seq = 0;
    const msg = (author: string, body: string, replyTo?: string) => {
      const nativeId = `m${++seq}`;
      s.ingest(dc, { t: 'message', message: { nativeId, conversation: 'chan', author, ts: MAR24 + seq * 1000, body, ...(replyTo ? { replyTo } : {}) } });
      return nativeId;
    };
    // Cora and Milo: 2-way mutual replies + third-party @mentions + a shared small event (2 attendees).
    const m1 = msg('cora', 'hey <@milo> <@milo> check this');
    const m2 = msg('milo', 'thanks <@cora>!', m1);
    const m3 = msg('cora', 'anytime', m2);
    msg('milo', 'see you there', m3);
    const insEv = s.db.query(`INSERT INTO event_seen (identity_id, network, event_id, role, first_at, seen_at) VALUES (?, 'luma', ?, 'guest', ?, ?)`);
    for (const id of ['cora', 'milo']) insEv.run(did(id), 'evt-small', MAR24, MAR24);
    // Fan replying 5 times one-way to Celeb (no replies back).
    const c1 = msg('celeb', 'announcement');
    for (let i = 0; i < 5; i++) msg('fan', `reply ${i}`, c1);

    const r = closeness(s.db);
    const coraClose = closeTo(s, r, did('cora'), null, 10, new Date(MAR24));
    const miloTie = coraClose.find((x) => x.key === did('milo'));
    expect(miloTie).toBeDefined();
    expect(miloTie!.replies).toBe(3);
    expect(miloTie!.mentions).toBe(2);
    expect(miloTie!.events).toBe(1);
    expect(miloTie!.mutual).toBe(true);

    const celebClose = closeTo(s, r, did('celeb'), null, 10, new Date(MAR24));
    const fanTie = celebClose.find((x) => x.key === did('fan'));
    expect(fanTie).toBeDefined();
    expect(fanTie!.mutual).toBeUndefined();
    expect(miloTie!.strength).toBeGreaterThan(fanTie!.strength);
  } finally {
    s.db.close();
    rmSync(d2, { recursive: true, force: true });
  }
});

test('Closeness.stop() terminates worker threads, rejects in-flight work, and HubServer.stop() stops closeness', async () => {
  const d3 = mkdtempSync(join(tmpdir(), 'dither-closeness-stop-'));
  const file = join(d3, 'hub.sqlite');
  const s = new Store(file, (raw) => raw ?? null);
  try {
    // Spawn both closeness and time workers, then terminate them cleanly.
    const c = new Closeness({ store: s, file });
    const run = await c.get();
    expect(run.byIdentity).toEqual({});
    const time = await c.getTime();
    expect(time.pairs).toEqual({});
    c.stop();
    // Idempotent second stop, and peek() does not respawn workers after stop().
    c.stop();
    expect(c.peek()).toBe(run);
    expect((c as unknown as { closenessWorker: Worker | null; timeWorker: Worker | null }).closenessWorker).toBeNull();
    expect((c as unknown as { closenessWorker: Worker | null; timeWorker: Worker | null }).timeWorker).toBeNull();

    // Calling stop() while a fresh worker request is in flight rejects cleanly instead of hanging.
    s.db.exec('DELETE FROM rollup_cache');
    const c2 = new Closeness({ store: s, file });
    const inflight = c2.get();
    c2.stop();
    await expect(inflight).rejects.toThrow('closeness stopped');

    // HubServer.stop() delegates to this.closeness.stop() and cleans up its workers.
    const sup = { authorize: () => null, online: () => false, command: async () => ({}) } as any;
    const hub = new HubServer(s, sup, new Triage(s), {
      port: 0,
      hostname: '127.0.0.1',
      dataDir: d3,
      webDist: d3,
      open: true,
      secret: 's',
      matches: { file, jevUrl: null, visionDir: null },
    });
    hub.start();
    await hub.closeness.get();
    expect((hub.closeness as unknown as { closenessWorker: Worker | null }).closenessWorker).not.toBeNull();
    hub.stop();
    expect((hub.closeness as unknown as { closenessWorker: Worker | null }).closenessWorker).toBeNull();
    expect((hub.closeness as unknown as { timeWorker: Worker | null }).timeWorker).toBeNull();
  } finally {
    s.db.close();
    rmSync(d3, { recursive: true, force: true });
  }
});
