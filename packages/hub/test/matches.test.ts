/**
 * Same person? (matches.ts, samepeople.ts): reading claims out of profiles, pairs found by what they share, each kind
 * of evidence, you and bots left out, decisions kept, merging, learning, picture hashes, and profiles collected only
 * with the adversarial switch on, at its pace.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { closeness } from '../src/closeness.ts';
import { solveComponent } from '../src/match-cluster.ts';
import { averagePrecision, diagnoseMissed, evaluateHoldout, expectedCalibrationError, recallAtPrecision } from '../src/match-eval.ts';
import { crowdStrangerPenalty, moderateLogOdds, placeOverlapLLR, propagateBridges } from '../src/match-graph.ts';
import { buildDiurnalProfile, diurnalLLR, extractSelfClaims, normalizeSharedUrl } from '../src/match-history.ts';
import { CharLM, channelEditCost, editDistance, nullFreq, priorLogOdds, softMatchLLR } from '../src/match-info.ts';
import { centerVisionEmbeddings, dequantizeVision, l2Normalize, quantizeVision, VISION_MODEL, visionCosine, visionLLR, visionSimHashBands } from '../src/match-vision.ts';
import { claimsOf, domainKey, fitScales, jaroWinkler, nameHandle, norm, ownKeys, pairKey, phoneKey, puppetOf, run } from '../src/matches.ts';
import { keepAbout } from '../src/people.ts';
import { READING, ReadingPace } from '../src/readingpace.ts';
import { COLLECT_PACE, ProfileCollector, SameMatches } from '../src/samepeople.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { FakeClock } from './fixtures/clock.ts';

const did = (n: string) => hubId('idn', 'discord', n);
const sid = (n: string) => hubId('idn', 'signal', n);
const xid = (n: string) => hubId('idn', 'x', n);
const mid = (n: string) => hubId('idn', 'matrix', n);

describe('reading profiles', () => {
  test('names and phone numbers compare as their letters and digits', () => {
    expect(norm('Ána-Lee_99')).toBe('analee99');
    expect(phoneKey('+1 (555) 010-0118')).toBe('5550100118');
    expect(phoneKey('12')).toBeNull();
    expect(jaroWinkler('annalee', 'annaleee')).toBeGreaterThan(0.95);
    expect(jaroWinkler('annalee', 'bobsmith')).toBeLessThan(0.6);
  });

  test("connected accounts, links in the bio, and contacts become claims; a site's own words are kept", () => {
    const c = claimsOf({
      links: [
        { label: 'X', value: 'ann_lee', url: 'https://x.com/ann_lee', verified: true },
        { label: 'GitHub', value: 'annlee', url: 'https://github.com/annlee' },
      ],
      bio: 'code at github.com/annlee · t.me/annlee_tg · mail ann@example.com · signal +1 555 0142',
    });
    const keys = c.map((x) => x.key).sort();
    expect(keys).toEqual(['email:ann@example.com', 'github:annlee', 'phone:15550142', 'telegram:annlee_tg', 'x:ann_lee'].sort());
    expect(c.find((x) => x.key === 'x:ann_lee')).toMatchObject({ network: 'x', handle: 'ann_lee', verified: true });
  });

  test('an account is known by its handle, number or address; a bridge stand-in by what it stands for', () => {
    expect(ownKeys({ network: 'x', native_id: '1', handle: '@Ann_Lee' }).map((k) => k.key)).toEqual(['x:ann_lee']);
    expect(ownKeys({ network: 'whatsapp', native_id: '15550142@s.whatsapp.net' }).map((k) => k.key)).toEqual(['phone:15550142']);
    expect(ownKeys({ network: 'signal', native_id: 'uuid-1', handle: '+1 555 0142' }).map((k) => k.key)).toEqual(['phone:15550142']);
    expect(puppetOf('@discord_700000000000000001:bridge.example')).toEqual({ network: 'discord', native: '700000000000000001' });
    expect(puppetOf('@whatsapp_15550142:bridge.example')).toEqual({ network: 'whatsapp', native: '15550142@s.whatsapp.net' });
    expect(puppetOf('@ann:matrix.example')).toBeNull();
  });

  test('a fit to decisions needs a few of each, and moves weights toward what was decided', () => {
    expect(fitScales([{ x: { name: 3 }, y: 1 }])).toBeNull();
    const rows = [
      ...Array.from({ length: 6 }, () => ({ x: { name: 3.7 }, y: 0 as const })),
      ...Array.from({ length: 6 }, () => ({ x: { claims: 5.5 }, y: 1 as const })),
    ];
    const f = fitScales(rows)!;
    expect(f.scales.name).toBeLessThan(1);
    expect(f.scales.claims).toBeGreaterThanOrEqual(1);
  });
});

describe('suggestions on a hub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-matches-'));
  let store: Store;
  let dc: AccountRow;
  let sg: AccountRow;
  let xa: AccountRow;
  let mx: AccountRow;

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    dc = store.createAccount({ network: 'discord', label: 'd', color: '#111', adapter: 'discord' });
    sg = store.createAccount({ network: 'signal', label: 's', color: '#222', adapter: 'signal' });
    xa = store.createAccount({ network: 'x', label: 'x', color: '#333', adapter: 'x' });
    mx = store.createAccount({ network: 'matrix', label: 'm', color: '#444', adapter: 'matrix' });
    store.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me-d', displayName: 'Me', handle: 'me', isSelf: true } });
    store.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me-s', displayName: 'Me', isSelf: true } });
    store.ingest(xa, { t: 'status', status: 'online', self: { nativeId: 'me-x', displayName: 'Me', handle: 'me', isSelf: true } });
    store.ingest(mx, { t: 'status', status: 'online', self: { nativeId: '@me:matrix.example', displayName: 'Me', isSelf: true } });
    // Ann: Discord, whose profile links her X account.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', handle: 'ann.l' } });
    store.ingest(xa, { t: 'identity', identity: { nativeId: '9001', displayName: 'Ann', handle: 'ann_lee' } });
    keepAbout(store, did('ann'), dc.id, 'discord', { links: [{ label: 'X', value: 'ann_lee', verified: true }] }, Date.now());
    // Bo: Discord, with his Signal number in the bio.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'bo', displayName: 'Bo', handle: 'bo.k' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-bo', displayName: 'Bo K', handle: '+1 555 0161' } });
    keepAbout(store, did('bo'), dc.id, 'discord', { bio: 'signal me: +1 555 0161' }, Date.now());
    // Cy: a bridge's stand-in on Matrix for Cy on Discord.
    store.ingest(dc, { t: 'identity', identity: { nativeId: '700000000000000003', displayName: 'Cyril', handle: 'cyril' } });
    store.ingest(mx, { t: 'identity', identity: { nativeId: '@discord_700000000000000003:bridge.example', displayName: 'Cyril (Discord)' } });
    // Dee and Dee: one rare full name on two networks, nothing else.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'dee', displayName: 'Delphine Quarry', handle: 'dq' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-dee', displayName: 'Delphine Quarry' } });
    // Eve on Discord and a different Eve on Discord: same network, so less likely.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'eve1', displayName: 'Evangeline Moss', handle: 'evem' } });
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'eve2', displayName: 'Evangeline Moss', handle: 'evangeline' } });
    // A bot named like Ann, and you: never suggested.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'annbot', displayName: 'Ann', handle: 'ann_lee', isBot: true } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-me-again', displayName: 'Me', handle: 'me' } });
  });
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const find = (r: { suggestions: P.MatchSuggestion[] }, a: string, b: string) => r.suggestions.find((s) => s.key === pairKey(a, b));

  test('a profile linking the other account is near certain, and says which', () => {
    const r = run(store.db);
    const s = find(r, did('ann'), xid('9001'));
    expect(s?.p).toBeGreaterThan(0.95);
    expect(s?.evidence[0]).toMatchObject({ kind: 'claims' });
    expect(s?.evidence[0].text).toContain("Ann's Discord profile links X ann_lee (verified): Ann's X account");
  });

  test('a phone number in a bio matches the Signal account with it', () => {
    const s = find(run(store.db), did('bo'), sid('uuid-bo'));
    expect(s?.p).toBeGreaterThan(0.95);
    expect(s?.evidence.map((e) => e.kind)).toContain('claims');
  });

  test("a bridge's stand-in is the account it stands for", () => {
    const s = find(run(store.db), did('700000000000000003'), mid('@discord_700000000000000003:bridge.example'));
    expect(s?.evidence[0].kind).toBe('bridge');
    expect(s?.p).toBeGreaterThan(0.95);
  });

  test('a rare full name is a fair guess; the same name on one network counts against', () => {
    const r = run(store.db);
    const dee = find(r, did('dee'), sid('uuid-dee'));
    expect(dee?.p).toBeGreaterThan(0.5);
    expect(dee?.p).toBeLessThan(0.9);
    const eve = find(r, did('eve1'), did('eve2'));
    expect(eve === undefined || eve.p < dee!.p).toBe(true);
    if (eve) expect(eve.evidence.some((e) => e.kind === 'against')).toBe(true);
  });

  test('bots and you are never suggested', () => {
    const r = run(store.db);
    const ids = new Set(r.suggestions.flatMap((s) => [s.a.id, s.b.id]));
    expect(ids.has(did('annbot'))).toBe(false);
    for (const self of [did('me-d'), sid('me-s'), xid('me-x')]) expect(ids.has(self)).toBe(false);
  });

  test('the same picture counts; a picture many share does not', () => {
    const put = store.db.query('INSERT OR REPLACE INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, 0)');
    put.run(did('dee'), 'u1', 'f0f0f0f0f0f0f0f0');
    put.run(sid('uuid-dee'), 'u2', 'f0f0f0f0f0f0f0f1');
    const r = run(store.db);
    expect(find(r, did('dee'), sid('uuid-dee'))?.evidence.some((e) => e.kind === 'picture')).toBe(true);
    // Four more with the same picture: a default one, saying nothing.
    for (const id of [did('ann'), did('bo'), did('eve1'), did('eve2')]) put.run(id, 'u', 'f0f0f0f0f0f0f0f0');
    expect(find(run(store.db), did('dee'), sid('uuid-dee'))?.evidence.some((e) => e.kind === 'picture')).toBe(false);
    store.db.query('DELETE FROM picture_hash').run();
  });

  test('mostly flat pictures (letter pictures) count for nothing, however near their hashes', () => {
    const put = store.db.query('INSERT OR REPLACE INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, 0)');
    // Initials on one colour: a few bits from the letters, the rest flat. Two bits apart, and from different people.
    put.run(did('dee'), 'u1', '0000140c14000000');
    put.run(sid('uuid-dee'), 'u2', '0000141c14000000');
    expect(find(run(store.db), did('dee'), sid('uuid-dee'))?.evidence.some((e) => e.kind === 'picture') ?? false).toBe(false);
    store.db.query('DELETE FROM picture_hash').run();
  });

  test('Not the same keeps a pair out; Later for a month; merging makes one person and is learned as a yes', async () => {
    const m = new SameMatches({ store, file: null, jevUrl: null });
    await m.refresh();
    const key = pairKey(did('dee'), sid('uuid-dee'));
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(true);
    m.decide(key, 'no');
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(false);
    await m.refresh();
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(false);
    await m.undecide(key);
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(true);
    // Undo while a run is going (one started by the decision): it waits for a run that began after it.
    m.decide(key, 'no');
    const going = m.refresh();
    await m.undecide(key);
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(true);
    await going;

    const bo = pairKey(did('bo'), sid('uuid-bo'));
    m.decide(bo, 'later');
    expect(m.view().suggestions.some((s) => s.key === bo)).toBe(false);
    expect((store.db.query('SELECT until FROM match_decision WHERE key = ?').get(bo) as { until: number }).until).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const person = m.merge([did('ann'), xid('9001')]);
    const ids = (store.db.query('SELECT id FROM identity WHERE person_id = ? ORDER BY id').all(person) as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual([did('ann'), xid('9001')].sort());
    const yes = store.db.query('SELECT decision, features FROM match_decision WHERE key = ?').get(pairKey(did('ann'), xid('9001'))) as { decision: string; features: string };
    expect(yes.decision).toBe('yes');
    expect(JSON.parse(yes.features).claims).toBeGreaterThan(0);
    expect(m.view().suggestions.some((s) => s.a.id === did('ann') || s.b.id === did('ann'))).toBe(false);
    expect(() => m.merge([did('me-d'), did('bo')])).toThrow();
    m.stop();
  });

  test('a pair merged elsewhere (a profile, the details panel) is gone from the list at once, before the next run', async () => {
    const m = new SameMatches({ store, file: null, jevUrl: null });
    await m.refresh();
    const key = pairKey(did('dee'), sid('uuid-dee'));
    expect(m.view().suggestions.some((s) => s.key === key)).toBe(true);
    // As the profile's merge box does: a person for each, then one merged into the other, with no run after.
    const into = store.ensurePerson(did('dee'));
    store.mergePersons(into, store.ensurePerson(sid('uuid-dee')));
    const v = m.view();
    expect(v.suggestions.some((s) => s.key === key)).toBe(false);
    expect(v.faint?.some((s) => s.key === key)).toBe(false);
    expect(v.groups.some((g) => g.sides.includes(did('dee')) || g.sides.includes(sid('uuid-dee')))).toBe(false);
    // Split apart again, the next run offers them again (as the persons each now has).
    store.splitIdentity(sid('uuid-dee'));
    await m.refresh();
    const has = (x: P.MatchSide, id: string) => x.identities.some((i) => i.id === id);
    expect(m.view().suggestions.some((s) => (has(s.a, did('dee')) && has(s.b, sid('uuid-dee'))) || (has(s.b, did('dee')) && has(s.a, sid('uuid-dee'))))).toBe(true);
    m.stop();
    // Left as they were, accounts no person holds, for the tests after.
    store.db.run(`UPDATE identity SET person_id = NULL WHERE id IN ('${did('dee')}', '${sid('uuid-dee')}')`);
    store.db.run(`DELETE FROM person WHERE NOT EXISTS (SELECT 1 FROM identity i WHERE i.person_id = person.id) AND is_self = 0`);
  });

  test('picture hashes are taken only as 16 hex digits, and a picture hashed is not asked for again', async () => {
    const m = new SameMatches({ store, file: null, jevUrl: null });
    store.db.query("UPDATE identity SET avatar_url = 'https://cdn.example/dee.png' WHERE id = ?").run(did('dee'));
    await m.refresh();
    expect(m.pictures(100).some((p) => p.identityId === did('dee'))).toBe(true);
    expect(m.savePictures([{ identityId: did('dee'), url: 'https://cdn.example/dee.png', hash: 'not hex' }])).toBe(0);
    expect(m.savePictures([{ identityId: did('dee'), url: 'https://cdn.example/dee.png', hash: '0123456789abcdef' }])).toBe(1);
    expect(m.pictures(100).some((p) => p.identityId === did('dee'))).toBe(false);
    m.stop();
  });

  test('profiles are collected only with the switch on, one per network per gap, and each new version is kept', async () => {
    const asked: string[] = [];
    let now = 1_000_000_000_000;
    // The command answers as a profile open would: kept through keepAbout.
    const people = {
      get: async (id: string) => {
        asked.push(id);
        keepAbout(store, id, dc.id, 'discord', { bio: `seen at ${now}` }, now);
        return { identityId: id } as P.PersonAboutView;
      },
    };
    store.db.query('UPDATE account SET capabilities = ? WHERE id = ?').run(JSON.stringify(['profile']), dc.id);
    store.ingest(dc, { t: 'conversation', conversation: { nativeId: 'dm-eve', shape: 'direct', participants: ['me-d', 'eve1'] } });
    store.ingest(dc, { t: 'conversation', conversation: { nativeId: 'grp', shape: 'group', name: 'Friends', participants: ['me-d', 'eve1', 'dee'] } });
    const c = new ProfileCollector({ store, people, online: (a) => a === dc.id, now: () => now });
    store.setRetention({ ...DEFAULT_RETENTION });
    expect(await c.tick()).toEqual([]);
    store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, profiles: true });
    const first = await c.tick();
    // People you have direct chats with first.
    expect(first).toEqual([did('eve1')]);
    // Within the gap, nothing more.
    now += COLLECT_PACE.discord!.gapMs - 1;
    expect(await c.tick()).toEqual([]);
    now += 2;
    const second = await c.tick();
    // Then your groups.
    expect(second).toEqual([did('dee')]);
    const versions = (store.db.query('SELECT COUNT(*) AS n FROM profile_version WHERE identity_id = ?').get(did('eve1')) as { n: number }).n;
    expect(versions).toBe(1);
    // The same again is not a new version; a change is.
    keepAbout(store, did('eve1'), dc.id, 'discord', { bio: `seen at ${1_000_000_000_000}` }, now);
    expect((store.db.query('SELECT COUNT(*) AS n FROM profile_version WHERE identity_id = ?').get(did('eve1')) as { n: number }).n).toBe(1);
    keepAbout(store, did('eve1'), dc.id, 'discord', { bio: 'new bio' }, now + 1);
    expect((store.db.query('SELECT COUNT(*) AS n FROM profile_version WHERE identity_id = ?').get(did('eve1')) as { n: number }).n).toBe(2);
    expect(c.status()).toMatchObject({ on: true, versions: expect.any(Number) });
    // Off again: nothing kept as versions, nothing asked.
    store.setRetention({ ...DEFAULT_RETENTION });
    keepAbout(store, did('eve1'), dc.id, 'discord', { bio: 'newer bio' }, now + 2);
    expect((store.db.query('SELECT COUNT(*) AS n FROM profile_version WHERE identity_id = ?').get(did('eve1')) as { n: number }).n).toBe(2);
    now += 10 * COLLECT_PACE.discord!.gapMs;
    expect(await c.tick()).toEqual([]);
  });
});

describe('weaker leads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-matches-weak-'));
  let store: Store;
  const wid = (n: string) => hubId('idn', 'whatsapp', n);

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    const acc = (network: P.Network, self: string) => {
      const a = store.createAccount({ network, label: network, color: '#111', adapter: network });
      store.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
      return a;
    };
    const dc = acc('discord', 'me-d');
    const sg = acc('signal', 'me-s');
    const mx = acc('matrix', '@me:matrix.example');
    const wa = acc('whatsapp', '15550100@s.whatsapp.net');
    // Moth: one handle, the Matrix one inside its id.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'moth', displayName: 'Moth', handle: 'mothlight' } });
    store.ingest(mx, { t: 'identity', identity: { nativeId: '@mothlight:matrix.example', displayName: 'night moth', handle: '@mothlight:matrix.example' } });
    // Pippa: a Discord handle with a number on the end, her Signal name.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'pip', displayName: 'pip', handle: 'pippa22' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-pippa', displayName: 'Pippa', handle: '+1 555 0139' } });
    // Two strangers whose names are their numbers, a digit apart.
    store.ingest(wa, { t: 'identity', identity: { nativeId: '15550121@s.whatsapp.net', handle: '+15550121' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-other', displayName: '+1 555 0120', handle: '+1 555 0120' } });
  });
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const all = (r: { suggestions: P.MatchSuggestion[]; faint: P.MatchSuggestion[] }) => [...r.suggestions, ...r.faint];
  const find = (r: { suggestions: P.MatchSuggestion[]; faint: P.MatchSuggestion[] }, a: string, b: string) => all(r).find((s) => s.key === pairKey(a, b));

  test("a Matrix id's own part is a handle like any other", () => {
    const s = find(run(store.db), did('moth'), mid('@mothlight:matrix.example'));
    expect(s?.evidence.find((e) => e.kind === 'name')?.text).toContain('The same handle, mothlight');
  });

  test('a handle less its number is the name on the other', () => {
    const s = find(run(store.db), did('pip'), sid('uuid-pippa'));
    expect(s?.evidence.find((e) => e.kind === 'name')?.text).toContain('less its number, is the name on the other: pippa');
  });

  test('a phone number is not a name: numbers a digit apart are no lead', () => {
    expect(find(run(store.db), wid('15550121@s.whatsapp.net'), sid('uuid-other'))).toBeUndefined();
  });

  test('pairs under the shown mark are kept apart as faint, and never under the faint one', () => {
    const r = run(store.db);
    for (const s of r.faint) expect(s.p).toBeLessThan(0.35);
    for (const s of r.faint) expect(s.p).toBeGreaterThanOrEqual(0.15);
    for (const s of r.suggestions) expect(s.p).toBeGreaterThanOrEqual(0.35);
  });
});

describe('Zulip addresses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-matches-zulip-'));
  let store: Store;
  const zid = (n: string) => hubId('idn', 'zulip', n);
  const eid = (n: string) => hubId('idn', 'email', n);

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    const zu = store.createAccount({ network: 'zulip', label: 'z', color: '#111', adapter: 'zulip' });
    const dc = store.createAccount({ network: 'discord', label: 'd', color: '#222', adapter: 'discord' });
    store.ingest(zu, { t: 'status', status: 'online', self: { nativeId: 'chat.example.org/u/1', displayName: 'Me', isSelf: true } });
    store.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me-d', displayName: 'Me', isSelf: true } });
    // Sam on Zulip, whose address is the one mail knows, and Sam's handle on Discord, the address's own part.
    store.ingest(zu, { t: 'identity', identity: { nativeId: 'chat.example.org/u/7', displayName: 'S. Quill', handle: 'Sam.Quill@Example.org' } });
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'samq', displayName: 'sq', handle: 'sam.quill' } });
    // Four others at the same place, nothing else alike.
    for (const [n, name, local] of [['8', 'Wren Ashby', 'wren'], ['9', 'Tomas Ilk', 'tilk'], ['10', 'Ola Varn', 'ola.v'], ['11', 'Ruth Mbeki', 'rmbeki']] as const)
      store.ingest(zu, { t: 'identity', identity: { nativeId: `chat.example.org/u/${n}`, displayName: name, handle: `${local}@example.org` } });
    const at = Date.now();
    for (const [addr, name] of [['sam.quill@example.org', 'Sam Quill'], ['wren.other@example.org', 'Jo Pell']])
      store.db.query('INSERT INTO identity (id, network, native_id, display_name, updated_at) VALUES (?, ?, ?, ?, ?)').run(eid(addr), 'email', addr, name, at);
  });
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const all = (r: { suggestions: P.MatchSuggestion[]; faint: P.MatchSuggestion[] }) => [...r.suggestions, ...r.faint];

  test("a Zulip account is known by its address, and its handle is the address's own part", () => {
    expect(ownKeys({ network: 'zulip', native_id: 'chat.example.org/u/7', handle: 'Sam.Quill@Example.org' }).map((k) => k.key)).toEqual(['email:sam.quill@example.org']);
    expect(ownKeys({ network: 'zulip', native_id: 'chat.example.org/u/7' })).toEqual([]);
    expect(nameHandle('zulip', 'Sam.Quill@Example.org')).toBe('Sam.Quill');
    expect(nameHandle('email', 'sam@example.org')).toBeNull();
    expect(nameHandle('discord', 'sam.quill')).toBe('sam.quill');
  });

  test('the same address in mail is a contact match, and the handle matches the address\'s own part elsewhere', () => {
    const r = run(store.db);
    const mail = all(r).find((s) => s.key === pairKey(zid('chat.example.org/u/7'), eid('sam.quill@example.org')));
    expect(mail?.evidence.find((e) => e.kind === 'contact')?.text).toBe('The same email address on both (sam.quill@example.org)');
    expect(mail?.p).toBeGreaterThan(0.95);
    const dis = all(r).find((s) => s.key === pairKey(zid('chat.example.org/u/7'), did('samq')));
    expect(dis?.evidence.find((e) => e.kind === 'name')?.text).toContain('The same handle, samquill');
  });

  test('sharing the domain makes no pair', () => {
    const zulip = ['7', '8', '9', '10', '11'].map((n) => zid(`chat.example.org/u/${n}`));
    const r = run(store.db);
    for (const s of all(r)) {
      const [a, b] = s.key.split('+');
      // Only Sam's pairs: none between people who share nothing but where their address is.
      if (zulip.includes(a) && zulip.includes(b)) throw new Error(`paired ${s.key}`);
      if (s.key.includes(eid('wren.other@example.org'))) throw new Error(`paired ${s.key}`);
    }
    // Every pair is two of Sam's three accounts.
    const sam = [zid('chat.example.org/u/7'), did('samq'), eid('sam.quill@example.org')];
    expect(all(r).map((s) => s.key).sort()).toEqual([pairKey(sam[0], sam[1]), pairKey(sam[0], sam[2]), pairKey(sam[1], sam[2])].sort());
  });
});

describe('recall improvements: domains, feed networks, close handles and side faint matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-matches-recall-'));
  let store: Store;
  const bid = (n: string) => hubId('idn', 'bluesky', n);
  const rid = (n: string) => hubId('idn', 'reddit', n);
  const mstid = (n: string) => hubId('idn', 'mastodon', n);

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    const acc = (network: P.Network, self: string) => {
      const a = store.createAccount({ network, label: network, color: '#111', adapter: network });
      store.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
      return a;
    };
    const dc = acc('discord', 'me-d');
    const sg = acc('signal', 'me-s');
    const bs = acc('bluesky', 'did:plc:me');
    const rd = acc('reddit', 't2_me');
    const ms = acc('mastodon', '100');

    // Feed networks matched by bio claims: Discord linking Bluesky, Reddit, Mastodon.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'nora-d', displayName: 'Nora', handle: 'nora.d' } });
    store.ingest(bs, { t: 'identity', identity: { nativeId: 'did:plc:nora', displayName: 'Nora', handle: 'nora.example' } });
    store.ingest(rd, { t: 'identity', identity: { nativeId: 't2_nora', displayName: 'nora_writes', handle: 'nora_writes' } });
    store.ingest(ms, { t: 'identity', identity: { nativeId: '201', displayName: 'Nora', handle: 'nora@toot.example' } });
    keepAbout(store, did('nora-d'), dc.id, 'discord', { bio: 'https://nora.example · /u/nora_writes · @nora@toot.example' }, Date.now());

    // Two profiles sharing a rare personal website (no name overlap).
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'kestrel', displayName: 'Kestrel', handle: 'kstl' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-corin', displayName: 'Corin', handle: 'corin.01' } });
    keepAbout(store, did('kestrel'), dc.id, 'discord', { links: [{ label: 'Website', value: 'https://www.corinkestrel.example/' }] }, Date.now());
    keepAbout(store, sid('uuid-corin'), sg.id, 'signal', { bio: 'notes at corinkestrel.example' }, Date.now());

    // Four coworkers linking the same company site: must not pair.
    for (const [k, net, a, name, handle, bio] of [
      ['c1', 'discord', dc, 'Ada Finch', 'adaf', 'frontend engineer at https://bigcorp.example'],
      ['c2', 'signal', sg, 'Ben Okafor', 'beno', 'systems design https://bigcorp.example'],
      ['c3', 'discord', dc, 'Cara Zhou', 'caraz', 'product lead https://bigcorp.example'],
      ['c4', 'signal', sg, 'Dan Novak', 'dann', 'security research https://bigcorp.example'],
    ] as const) {
      store.ingest(a, { t: 'identity', identity: { nativeId: k, displayName: name, handle } });
      keepAbout(store, hubId('idn', net, k), a.id, net, { bio }, Date.now());
    }

    // Close spelling handles (Jaro-Winkler >= 0.92) with no shared exact name/word: prefix blocking lets them meet in faint.
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'qv1', displayName: 'Quinn V', handle: 'quinnvale' } });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-qv2', displayName: 'Q. Vale', handle: 'quinnvales' } });
  });

  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const all = (r: { suggestions: P.MatchSuggestion[]; faint: P.MatchSuggestion[] }) => [...r.suggestions, ...r.faint];

  test('ownKeys covers Bluesky (with custom domain), Mastodon, Reddit, Substack, LessWrong and Lemmy', () => {
    expect(ownKeys({ network: 'bluesky', native_id: 'did:plc:nora', handle: 'nora.example' }).map((k) => k.key)).toEqual(['bluesky:nora.example', 'domain:nora.example']);
    expect(ownKeys({ network: 'bluesky', native_id: 'did:plc:b', handle: 'bob.bsky.social' }).map((k) => k.key)).toEqual(['bluesky:bob.bsky.social']);
    expect(ownKeys({ network: 'mastodon', native_id: '201', handle: 'nora@toot.example' }).map((k) => k.key)).toEqual(['mastodon:nora@toot.example']);
    expect(ownKeys({ network: 'reddit', native_id: 't2_nora', handle: 'nora_writes' }).map((k) => k.key)).toEqual(['reddit:nora_writes']);
    expect(ownKeys({ network: 'substack', native_id: '1', handle: 'slowgraph' }).map((k) => k.key)).toEqual(['substack:slowgraph']);
    expect(ownKeys({ network: 'lesswrong', native_id: '1', handle: 'maren-holt' }).map((k) => k.key)).toEqual(['lesswrong:maren-holt']);
    expect(ownKeys({ network: 'lemmy', native_id: '1', handle: 'pip@lemmy.example' }).map((k) => k.key)).toEqual(['lemmy:pip@lemmy.example']);
  });

  test('domainKey keeps personal sites and drops generic platforms', () => {
    expect(domainKey('https://www.MySite.dev/about')).toBe('mysite.dev');
    expect(domainKey('github.com')).toBeNull();
    expect(domainKey('alice.bsky.social')).toBeNull();
    expect(domainKey('alice.github.io')).toBe('alice.github.io');
  });

  test('bio links match Bluesky custom domain, Reddit and Mastodon accounts', () => {
    const r = run(store.db);
    expect(r.suggestions.find((s) => s.key === pairKey(did('nora-d'), bid('did:plc:nora')))?.p).toBeGreaterThan(0.9);
    expect(r.suggestions.find((s) => s.key === pairKey(did('nora-d'), rid('t2_nora')))?.p).toBeGreaterThan(0.9);
    expect(r.suggestions.find((s) => s.key === pairKey(did('nora-d'), mstid('201')))?.p).toBeGreaterThan(0.9);
  });

  test('a rare shared personal domain matches, while a site four people share does not', () => {
    const r = run(store.db);
    const shared = r.suggestions.find((s) => s.key === pairKey(did('kestrel'), sid('uuid-corin')));
    expect(shared?.p).toBeGreaterThan(0.7);
    expect(shared?.evidence[0]).toMatchObject({ kind: 'claims' });
    expect(all(r).some((s) => s.key === pairKey(did('c1'), sid('c2')))).toBe(false);
  });

  test('close handles meet via prefix blocking and show up in side faint matches', async () => {
    const m = new SameMatches({ store, file: null, jevUrl: null });
    await m.refresh();
    const v = m.view({ side: did('qv1') });
    const f = v.faint?.find((s) => s.key === pairKey(did('qv1'), sid('uuid-qv2')));
    expect(f).toBeDefined();
    expect(f!.p).toBeGreaterThanOrEqual(0.15);
    expect(f!.p).toBeLessThan(0.35);
    expect(f!.evidence.some((e) => e.text.includes('Names alike'))).toBe(true);
    m.stop();
  });

  test('mergeCandidates also finds loose non-email identities, excluding self and except', () => {
    const hit = store.mergeCandidates('quinnvales', did('qv1'));
    expect(hit.identities.some((i) => i.id === sid('uuid-qv2') && !i.personId)).toBe(true);
    const excluded = store.mergeCandidates('quinnvale', did('qv1'));
    expect(excluded.identities.some((i) => i.id === did('qv1'))).toBe(false);
  });

  test('rich side details, score breakdown, jev cards, Mastodon server isolation and batched merges', async () => {
    const d2 = mkdtempSync(join(tmpdir(), 'dither-matches-detail-'));
    const s2 = new Store(join(d2, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s2.createAccount({ network, label: network, color: '#111', adapter: network });
        s2.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const ms = acc('mastodon', '100');

      // Two Mastodon users on the same server: must not false-match via server domain or handle domain word.
      s2.ingest(ms, { t: 'identity', identity: { nativeId: '201', displayName: 'Basil', handle: 'basil@mastodon.example' } });
      s2.ingest(ms, { t: 'identity', identity: { nativeId: '202', displayName: 'Fern', handle: 'fern@mastodon.example' } });
      keepAbout(s2, hubId('idn', 'mastodon', '201'), ms.id, 'mastodon', { links: [{ label: 'Mastodon', value: 'basil@mastodon.example', url: 'https://mastodon.example/@basil' }] }, Date.now());
      keepAbout(s2, hubId('idn', 'mastodon', '202'), ms.id, 'mastodon', { links: [{ label: 'Mastodon', value: 'fern@mastodon.example', url: 'https://mastodon.example/@fern' }] }, Date.now());

      // Two accounts of one person with rich profile details, shared group, DM, and a jev judgment.
      s2.ingest(dc, { t: 'identity', identity: { nativeId: 'tara-d', displayName: 'Tara Solis', handle: 'tarasolis' } });
      s2.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-tara', displayName: 'Tara Solis', handle: 'tara.solis' } });
      keepAbout(s2, did('tara-d'), dc.id, 'discord', { bio: 'climbing boulders and baking sourdough bread', pronouns: 'she/her', links: [{ label: 'GitHub', value: 'tarasolis', verified: true }] }, Date.now());
      keepAbout(s2, sid('uuid-tara'), sg.id, 'signal', { bio: 'baking sourdough and climbing outdoors' }, Date.now());
      s2.ingest(dc, { t: 'conversation', conversation: { nativeId: 'grp-climb', shape: 'group', name: 'Climbing crew', participants: ['me-d', 'tara-d'] } });
      s2.ingest(sg, { t: 'conversation', conversation: { nativeId: 'grp-climb-s', shape: 'group', name: 'Climbing crew', participants: ['me-s', 'uuid-tara'] } });
      s2.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm-tara', shape: 'direct', participants: ['me-s', 'uuid-tara'] } });
      s2.ingest(sg, { t: 'message', live: false, message: { nativeId: 'm1', conversation: 'dm-tara', author: 'uuid-tara', ts: Date.now() - 1000, body: 'hi' } });

      const taraSignal = ((s2.db.query('SELECT person_id FROM identity WHERE id = ?').get(sid('uuid-tara')) as { person_id: string | null })?.person_id) ?? sid('uuid-tara');
      const key = pairKey(did('tara-d'), taraSignal);
      s2.db.query('INSERT INTO match_model (key, card, p, at) VALUES (?, ?, ?, ?)').run(key, 'h', 0.88, Date.now());

      const r = run(s2.db);
      // Mastodon same-server pair is not suggested.
      expect([...r.suggestions, ...r.faint].some((x) => x.key === pairKey(hubId('idn', 'mastodon', '201'), hubId('idn', 'mastodon', '202')))).toBe(false);

      const sug = r.suggestions.find((x) => x.key === key)!;
      expect(sug).toBeDefined();
      expect(sug.base).toBeCloseTo(priorLogOdds(4), 1);
      expect(sug.sharedPlaces).toEqual(['Climbing crew']);
      const sideA = sug.a.id === did('tara-d') ? sug.a : sug.b;
      const sideB = sug.a.id === did('tara-d') ? sug.b : sug.a;
      expect(sideA.pronouns).toBe('she/her');
      expect(sideA.bio).toContain('sourdough');
      expect(sideA.links?.[0]).toMatchObject({ label: 'GitHub', value: 'tarasolis', verified: true });
      expect(sideA.places).toContain('Climbing crew');
      expect(sideA.hasProfile).toBe(true);
      expect(sideB.direct).toBe(true);
      expect(sideB.directMessages).toBe(1);
      expect(sug.evidence.find((e) => e.kind === 'bio')?.text).toContain('sourdough');
      const jevEv = sug.evidence.find((e) => e.kind === 'model');
      expect(jevEv?.detail).toContain('Account 1 -');
      expect(jevEv?.detail).toContain('Account 2 -');

      // Merging only dirties direct conversations, not group chats, and mergeMany batches cleanly.
      s2.flush();
      let flushes = 0;
      const closeRun = closeness(s2.db);
      const m = new SameMatches({ store: s2, file: null, jevUrl: null, closeness: () => closeRun, flush: () => flushes++ });
      await m.refresh();
      const beforeView = m.view();
      const beforeSug = beforeView.suggestions.find((x) => x.key === key)!;
      expect((beforeSug.a.closeness ?? 0) + (beforeSug.b.closeness ?? 0)).toBeGreaterThan(0);

      // Merge with undo, then unmerge restores identities, person rows, decisions and cached suggestion immediately.
      const { persons: merged, undoId } = m.mergeManyWithUndo([[did('tara-d'), taraSignal]]);
      expect(merged).toHaveLength(1);
      expect(flushes).toBe(1);
      const events = s2.flush();
      const dirtyConvs = events.filter((e) => e.t === 'conversation').map((e) => (e as { conversation: P.ConversationView }).conversation);
      expect(dirtyConvs.every((c) => c.shape === 'direct')).toBe(true);
      expect(m.view().suggestions.some((x) => x.key === key)).toBe(false);
      expect(s2.db.query('SELECT decision FROM match_decision WHERE key = ?').get(key)).toEqual({ decision: 'yes' });

      const undone = m.unmerge(undoId);
      expect(undone.restoredKeys).toContain(key);
      // Discord identity was standalone before merge and is back to person_id = NULL.
      expect((s2.db.query('SELECT person_id FROM identity WHERE id = ?').get(did('tara-d')) as { person_id: string | null }).person_id).toBeNull();
      expect((s2.db.query('SELECT person_id FROM identity WHERE id = ?').get(sid('uuid-tara')) as { person_id: string | null }).person_id).toBe(taraSignal);
      expect(s2.db.query('SELECT decision FROM match_decision WHERE key = ?').get(key)).toBeNull();
      expect(m.view().suggestions.some((x) => x.key === key)).toBe(true);
      // Double undo returns 404.
      expect(() => m.unmerge(undoId)).toThrow();

      // Merging two existing persons with nickname/route/notify_rule + a second merge on top enforces LIFO undo.
      const p1 = s2.ensurePerson(did('tara-d'));
      s2.db.query('UPDATE person SET nickname = ? WHERE id = ?').run('Tara-DC', p1);
      s2.db.query('INSERT INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, ?)').run(`person:${p1}`, 'conv_1', dc.id, 100);
      s2.db.query(`INSERT INTO notify_rule (id, scope, target, level, created_at) VALUES ('nr_tara', 'person', ?, 'all', 100)`).run(taraSignal);
      s2.ingest(dc, { t: 'identity', identity: { nativeId: 'tara-alt', displayName: 'Tara Alt', handle: 'tara_alt' } });
      const p3 = s2.ensurePerson(did('tara-alt'));

      const firstMerge = m.mergeManyWithUndo([[p1, taraSignal]]);
      const secondMerge = m.mergeManyWithUndo([[p3, firstMerge.persons[0]]]);
      // Out-of-order undo is refused while p3 holds the identities.
      expect(() => m.unmerge(firstMerge.undoId)).toThrow(/later merge/);
      // Undoing in LIFO order restores everything verbatim.
      m.unmerge(secondMerge.undoId);
      m.unmerge(firstMerge.undoId);
      expect((s2.db.query('SELECT nickname FROM person WHERE id = ?').get(p1) as { nickname: string | null }).nickname).toBe('Tara-DC');
      expect(s2.db.query('SELECT conversation_id FROM chat_route WHERE chat_id = ?').get(`person:${p1}`)).toEqual({ conversation_id: 'conv_1' });
      expect(s2.db.query(`SELECT target, level FROM notify_rule WHERE id = 'nr_tara'`).get()).toEqual({ target: taraSignal, level: 'all' });
      expect((s2.db.query('SELECT person_id FROM identity WHERE id = ?').get(sid('uuid-tara')) as { person_id: string | null }).person_id).toBe(taraSignal);
      expect((s2.db.query('SELECT person_id FROM identity WHERE id = ?').get(did('tara-alt')) as { person_id: string | null }).person_id).toBe(p3);
      m.stop();
    } finally {
      s2.db.close();
      rmSync(d2, { recursive: true, force: true });
    }
  });
});

describe('information-theoretic scoring (Stage 1)', () => {
  test('CharLM, hub-size prior, empirical-Bayes null frequency, and noisy-channel edit costs behave monotonically', () => {
    const lm = new CharLM(['alex', 'john', 'smith', 'sam', 'rivera', 'delphine', 'quarry', 'mothlight', 'kestrel', 'pippa']);
    expect(lm.tokenSurprisal('mothlight')).toBeGreaterThan(lm.tokenSurprisal('alex'));
    expect(lm.phraseSurprisal(['delphine', 'quarry'])).toBeGreaterThan(lm.phraseSurprisal(['john']));
    expect(priorLogOdds(10_000)).toBeLessThan(priorLogOdds(1_000));
    expect(priorLogOdds(1_000)).toBeLessThan(priorLogOdds(10));
    // More third-party people sharing a value increases null frequency and lowers LLR.
    expect(nullFreq(20, 100, 8)).toBeGreaterThan(nullFreq(0, 100, 8));
    expect(softMatchLLR(0, 100, 8.5, 0.35)).toBeGreaterThan(softMatchLLR(10, 100, 8.5, 0.35));
    // Edit distance & noisy channel: trailing digits cost less than arbitrary character edits.
    expect(editDistance('quinnvale', 'quinnvales')).toBe(1);
    expect(editDistance('kestrel', 'kesrtel')).toBe(1); // adjacent transposition
    const dig = channelEditCost('pippa22', 'pippa')!;
    const ed = channelEditCost('quinnvale', 'quinnvales')!;
    expect(dig.kind).toBe('digits');
    expect(ed.kind).toBe('edit');
    expect(dig.cost).toBeLessThan(ed.cost);
    expect(channelEditCost('alex', 'zork')).toBeNull();
  });

  test('rare names beat common names, rare bio words beat buzzwords, low-degree friends beat super-connectors, and mismatches subtract', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-info-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const now = Date.now();

      // Many people named Alex on Discord + many bios with "software engineer" -> locally common.
      for (let i = 0; i < 12; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `alex-${i}`, displayName: 'Alex', handle: `alex${i}` } });
        keepAbout(s, did(`alex-${i}`), dc.id, 'discord', { bio: 'software engineer building web apps' }, now);
      }
      // Common first name pair (Alex on Discord vs Alex on Signal) vs rare full name pair (Orin Castellan).
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-alex', displayName: 'Alex', handle: '+1 555 0190' } });
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'orin-d', displayName: 'Orin Castellan', handle: 'oc' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-orin', displayName: 'Orin Castellan', handle: '+1 555 0191' } });

      // Two accounts sharing only common bio buzzwords vs two sharing rare bio words (with matching avatar so both enter candidates).
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'buzz-d', displayName: 'Wren', handle: 'wren_b' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-buzz', displayName: 'Wren', handle: '+1 555 0192' } });
      keepAbout(s, did('buzz-d'), dc.id, 'discord', { bio: 'software engineer building apps' }, now);
      keepAbout(s, sid('uuid-buzz'), sg.id, 'signal', { bio: 'software engineer building things' }, now);

      s.ingest(dc, { t: 'identity', identity: { nativeId: 'rare-d', displayName: 'Wren', handle: 'wren_r' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-rare', displayName: 'Wren', handle: '+1 555 0193' } });
      keepAbout(s, did('rare-d'), dc.id, 'discord', { bio: 'mycology foraging and letterpress typesetting' }, now);
      keepAbout(s, sid('uuid-rare'), sg.id, 'signal', { bio: 'letterpress typesetting and mycology walks' }, now);

      // Conflicting verified X accounts: same picture but verified different X handles -> negative evidence pulls score down.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'conf-d', displayName: 'Clara Vance', handle: 'clarav' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-conf', displayName: 'Marcus Sterling', handle: '+1 555 0194' } });
      keepAbout(s, did('conf-d'), dc.id, 'discord', { links: [{ label: 'X', value: 'clara_real', verified: true }] }, now);
      keepAbout(s, sid('uuid-conf'), sg.id, 'signal', { links: [{ label: 'X', value: 'marcus_real', verified: true }] }, now);
      const putHash = s.db.query('INSERT OR REPLACE INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, 0)');
      putHash.run(did('conf-d'), 'u1', 'f0e1d2c3b4a59687');
      putHash.run(sid('uuid-conf'), 'u2', 'f0e1d2c3b4a59687');

      // Handle subsumes name: zephyr_labs + display name Zephyr must NOT double-count Zephyr as a second name line.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'sub-d', displayName: 'Zephyr', handle: 'zephyr_labs' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-sub', displayName: 'Zephyr', handle: 'zephyr_labs' } });

      // Adamic-Adar friends: sharing 2 low-degree friends in small groups beats sharing 2 high-degree super-connectors.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'low-a', displayName: 'Sable', handle: 'sable_d' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-low-b', displayName: 'Sable', handle: '+1 555 0195' } });
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'hub-a', displayName: 'Sable', handle: 'sable_h' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-hub-b', displayName: 'Sable', handle: '+1 555 0196' } });
      const mkBridge = (tag: string) => {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `br-${tag}-d`, displayName: `Bridge ${tag}` } });
        s.ingest(sg, { t: 'identity', identity: { nativeId: `br-${tag}-s`, displayName: `Bridge ${tag}` } });
        const pid = s.ensurePerson(did(`br-${tag}-d`));
        s.mergePersons(pid, s.ensurePerson(sid(`br-${tag}-s`)));
        return pid;
      };
      mkBridge('low1');
      mkBridge('low2');
      mkBridge('hi1');
      mkBridge('hi2');
      // Small 3-person groups around low1 & low2
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'g-low-d', shape: 'group', name: 'Tiny D', participants: ['me-d', 'low-a', 'br-low1-d', 'br-low2-d'] } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'g-low-s', shape: 'group', name: 'Tiny S', participants: ['me-s', 'uuid-low-b', 'br-low1-s', 'br-low2-s'] } });
      // Same group size for hub-a/hub-b, EXCEPT hi1 & hi2 are also connected to all 12 Alexes (high degree!)
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'g-hi-d', shape: 'group', name: 'Hi D', participants: ['me-d', 'hub-a', 'br-hi1-d', 'br-hi2-d'] } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'g-hi-s', shape: 'group', name: 'Hi S', participants: ['me-s', 'uuid-hub-b', 'br-hi1-s', 'br-hi2-s'] } });
      s.ingest(dc, {
        t: 'conversation',
        conversation: {
          nativeId: 'g-crowd',
          shape: 'group',
          name: 'Big Crowd',
          participants: ['me-d', 'br-hi1-d', 'br-hi2-d', ...Array.from({ length: 12 }, (_, i) => `alex-${i}`)],
        },
      });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const byPair = (a: string, b: string) => all.find((x) => x.key === pairKey(a, b));

      // Rare full name strongly beats common first name (in fact Alex-0 vs uuid-alex shouldn't even make strong/shown).
      const orin = byPair(did('orin-d'), sid('uuid-orin'))!;
      const alex = byPair(did('alex-0'), sid('uuid-alex'));
      expect(orin).toBeDefined();
      expect(orin.p).toBeGreaterThan(0.65);
      expect(alex === undefined || alex.p < orin.p - 0.35).toBe(true);

      // Rare bio words produce a bio evidence line; common software-engineer buzzwords do not (or score much lower).
      const rareBio = byPair(did('rare-d'), sid('uuid-rare'))!;
      const buzzBio = byPair(did('buzz-d'), sid('uuid-buzz'));
      const rareBioW = rareBio.evidence.find((e) => e.kind === 'bio')?.weight ?? 0;
      const buzzBioW = buzzBio?.evidence.find((e) => e.kind === 'bio')?.weight ?? 0;
      expect(rareBioW).toBeGreaterThan(1.0);
      expect(rareBioW).toBeGreaterThan(buzzBioW + 0.8);

      // Conflicting verified X + incompatible full names suppress a same-picture coincidence below shown threshold.
      const conf = byPair(did('conf-d'), sid('uuid-conf'));
      expect(conf === undefined || conf.p < 0.35).toBe(true);

      // Handle subsuming display name emits only one name evidence line (no double counting).
      const sub = byPair(did('sub-d'), sid('uuid-sub'))!;
      expect(sub).toBeDefined();
      expect(sub.evidence.filter((e) => e.kind === 'name')).toHaveLength(1);

      // Low-degree shared friends give strictly higher friends LLR than high-degree super-connectors.
      const lowPair = byPair(did('low-a'), sid('uuid-low-b'))!;
      const hiPair = byPair(did('hub-a'), sid('uuid-hub-b'))!;
      const lowFW = lowPair.evidence.find((e) => e.kind === 'friends')?.weight ?? 0;
      const hiFW = hiPair.evidence.find((e) => e.kind === 'friends')?.weight ?? 0;
      expect(lowFW).toBeGreaterThan(hiFW);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('cluster-level MAP partitioning and explaining away (Stage 2)', () => {
  test('solveComponent handles isolated pairs, explaining away, ties, triangles, chains, vetoes, and large components', () => {
    const base = -3.8;
    const sig = (z: number) => 1 / (1 + Math.exp(-z));

    // 1. Isolated pair matches exact pairwise sigmoid.
    const iso = solveComponent(['a', 'b'], base, [{ a: 'a', b: 'b', pos: 5.0, neg: 0 }]);
    expect(iso.marginals.get('a+b')).toBeCloseTo(sig(base + 5.0), 6);
    expect(iso.mapClusters).toEqual([['a', 'b']]);

    // 2. Explaining away: a~b strong (+10), a~c moderate (+4.5), b~c same-network contradiction (+1.8 pos, -2.6 neg).
    const expAway = solveComponent(['a', 'b', 'c'], base, [
      { a: 'a', b: 'b', pos: 10.0, neg: 0 },
      { a: 'a', b: 'c', pos: 4.5, neg: 0 },
      { a: 'b', b: 'c', pos: 1.8, neg: -2.6 },
    ]);
    expect(expAway.mapClusters.map((x) => x.sort()).sort()).toEqual([['a', 'b'], ['c']]);
    expect(expAway.marginals.get('a+b')!).toBeGreaterThan(0.99);
    // Standalone pairwise for a~c is sigmoid(-3.8+4.5) = 67%; explaining away drops it sharply below 25%.
    expect(expAway.marginals.get('a+c')!).toBeLessThan(0.25);

    // 3. Ambiguous tie: a matches b (+5.2 -> 80%) and c (+5.2 -> 80%), while b and c conflict (-2.6).
    const tie = solveComponent(['a', 'b', 'c'], base, [
      { a: 'a', b: 'b', pos: 5.2, neg: 0 },
      { a: 'a', b: 'c', pos: 5.2, neg: 0 },
      { a: 'b', b: 'c', pos: 0, neg: -2.6 },
    ]);
    expect(tie.mapClusters.some((x) => x.length === 3)).toBe(false);
    expect(tie.marginals.get('a+b')!).toBeLessThan(0.6);
    expect(tie.marginals.get('a+c')!).toBeLessThan(0.6);
    expect(tie.marginals.get('a+b')!).toBeCloseTo(tie.marginals.get('a+c')!, 4);

    // 4. True 3-way triangle reinforces each pair above its standalone pairwise probability.
    const tri = solveComponent(['d', 'm', 't'], base, [
      { a: 'd', b: 'm', pos: 4.8, neg: 0 },
      { a: 'd', b: 't', pos: 4.8, neg: 0 },
      { a: 'm', b: 't', pos: 4.8, neg: 0 },
    ]);
    expect(tri.mapClusters.map((x) => x.sort())).toEqual([['d', 'm', 't']]);
    expect(tri.marginals.get('d+m')!).toBeGreaterThan(sig(base + 4.8) + 0.05);

    // 5. Chain with neutral chord merges cleanly into one 3-side cluster.
    const chain = solveComponent(['d', 's', 'x'], base, [
      { a: 'd', b: 'x', pos: 9.2, neg: 0 },
      { a: 'd', b: 's', pos: 8.2, neg: 0 },
    ]);
    expect(chain.mapClusters.map((x) => x.sort())).toEqual([['d', 's', 'x']]);
    expect(chain.marginals.get('s+x')!).toBeGreaterThan(0.95);

    // 6. User 'no' veto (-20) blocks 3-way merge even when both legs are strong.
    const veto = solveComponent(['a', 'b', 'c'], base, [
      { a: 'a', b: 'b', pos: 5.5, neg: 0 },
      { a: 'b', b: 'c', pos: 5.5, neg: 0 },
      { a: 'a', b: 'c', pos: 0, neg: -20 },
    ]);
    expect(veto.mapClusters.some((x) => x.length === 3)).toBe(false);
    expect(veto.marginals.get('a+c')!).toBeLessThan(0.001);

    // 7. Large component (n = 9 > exact threshold): deterministic Rao-Blackwellized Gibbs explains away competitors.
    const nodes = ['sig', ...Array.from({ length: 8 }, (_, i) => `dc${i}`)];
    const bigEdges = [
      { a: 'sig', b: 'dc0', pos: 10.5, neg: 0 },
      ...Array.from({ length: 7 }, (_, i) => ({ a: 'sig', b: `dc${i + 1}`, pos: 4.5, neg: 0 })),
      ...Array.from({ length: 8 }, (_, i) => Array.from({ length: 7 - i }, (_, j) => ({ a: `dc${i}`, b: `dc${i + j + 1}`, pos: 0, neg: -2.6 }))).flat(),
    ];
    const big1 = solveComponent(nodes, base, bigEdges);
    const big2 = solveComponent(nodes, base, bigEdges);
    expect(big1.mapClusters.some((c) => c.includes('sig') && c.includes('dc0') && c.length === 2)).toBe(true);
    expect(big1.marginals.get('dc0+sig')!).toBeGreaterThan(0.98);
    expect(big1.marginals.get('dc1+sig')!).toBeLessThan(0.25);
    // Deterministic across runs.
    expect(big1.marginals.get('dc1+sig')).toBe(big2.marginals.get('dc1+sig'));
  });

  test('hub run() explains away competing same-network candidates, avoids bogus 3-way groups, and keeps true 3-network groups', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-cluster-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const mx = acc('matrix', '@me:matrix.example');
      const tg = acc('telegram', 'me-tg');
      const now = Date.now();

      // Competing Discord accounts for one Signal contact:
      // Signal "Corin Bell" has phone +1 555 0177; dc1 links that exact phone, dc2 merely shares the name.
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-corin', displayName: 'Corin Bell', handle: '+1 555 0177' } });
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'corin-real', displayName: 'Corin Bell', handle: 'corin_real' } });
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'corin-other', displayName: 'Corin Bell', handle: 'corin_other' } });
      keepAbout(s, did('corin-real'), dc.id, 'discord', { bio: 'signal +1 555 0177' }, now);

      // True 3-network person (Moth on Discord, Matrix, Telegram) -> forms one coherent 3-side MAP group.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'moth-d', displayName: 'Moth', handle: 'mothlight' } });
      s.ingest(mx, { t: 'identity', identity: { nativeId: '@mothlight:matrix.example', displayName: 'moth', handle: '@mothlight:matrix.example' } });
      s.ingest(tg, { t: 'identity', identity: { nativeId: 'moth-tg', displayName: 'moth', handle: 'mothlight' } });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const realPair = r.suggestions.find((x) => x.key === pairKey(sid('uuid-corin'), did('corin-real')));
      const rivalPair = all.find((x) => x.key === pairKey(sid('uuid-corin'), did('corin-other')));

      // Real match stays ~100%; rival is explained away (either dropped below faint or flagged with negative clusterDelta < 0.35).
      expect(realPair?.p).toBeGreaterThan(0.98);
      expect(rivalPair === undefined || rivalPair.p < 0.35).toBe(true);
      if (rivalPair) {
        expect(rivalPair.clusterDelta!).toBeLessThan(-0.5);
        expect(rivalPair.clusterReason).toContain('Explained away');
      }
      // No bogus 3-person group glues corin-real and corin-other together.
      expect(r.groups.some((g) => g.sides.includes(did('corin-real')) && g.sides.includes(did('corin-other')))).toBe(false);

      // True 3-network Moth DOES form one coherent 3-side MAP group with positive triadic reinforcement.
      const mothGroup = r.groups.find((g) => g.sides.includes(did('moth-d')));
      expect(mothGroup).toBeDefined();
      expect(mothGroup!.sides).toHaveLength(3);
      const mothPair = r.suggestions.find((x) => x.key === pairKey(did('moth-d'), mid('@mothlight:matrix.example')));
      expect(mothPair?.clusterDelta ?? 0).toBeGreaterThan(0);
      expect(mothPair?.clusterReason).toContain('Both also match');
      expect(mothPair?.clusterReason).toContain('Telegram');

      // User 'no' veto between two sides of Moth prevents the 3-way group from forming.
      s.db.query(`INSERT INTO match_decision (key, decision, until, features, at) VALUES (?, 'no', NULL, NULL, ?)`).run(pairKey(did('moth-d'), hubId('idn', 'telegram', 'moth-tg')), now);
      const rVeto = run(s.db);
      expect(rVeto.groups.some((g) => g.sides.includes(did('moth-d')))).toBe(false);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('graph-structural propagation, calibrated uncertainty, and debiased learning (Stage 3)', () => {
  test('fitScales stays class-balanced and never inflates name scale or bias on imbalanced hubs', () => {
    const rows: { x: Record<string, number>; y: 0 | 1 }[] = [];
    for (let i = 0; i < 40; i++) rows.push({ x: { name: 3.5 }, y: 1 });
    for (let i = 0; i < 10; i++) rows.push({ x: { claims: 8, name: 3.5 }, y: 1 });
    for (let i = 0; i < 6; i++) rows.push({ x: { name: 4.0 }, y: 0 });
    const fit = fitScales(rows, -6.5)!;
    expect(fit.scales.name).toBeLessThanOrEqual(1.05);
    expect(fit.bias).toBeLessThanOrEqual(0.5);
  });

  test('placeOverlapLLR, crowdStrangerPenalty, and moderateLogOdds behave cleanly', () => {
    const df = new Map<string, number>([
      ['alpineclub', 4],
      ['general', 200],
      ['megaserver', 120],
    ]);
    const hit = placeOverlapLLR({ networks: new Set(['discord']), places: new Set(['Alpine Club']) }, { networks: new Set(['signal']), places: new Set(['Alpine Club']) }, df, 200, false);
    expect(hit).not.toBeNull();
    expect(hit!.weight).toBeGreaterThan(0.5);
    expect(hit!.names).toEqual(['Alpine Club']);
    // Same network is ignored; generic and oversized places are ignored.
    expect(placeOverlapLLR({ networks: new Set(['discord']), places: new Set(['Alpine Club']) }, { networks: new Set(['discord']), places: new Set(['Alpine Club']) }, df, 200, false)).toBeNull();
    expect(placeOverlapLLR({ networks: new Set(['discord']), places: new Set(['General']) }, { networks: new Set(['signal']), places: new Set(['General']) }, df, 200, false)).toBeNull();
    expect(placeOverlapLLR({ networks: new Set(['discord']), places: new Set(['Mega Server']) }, { networks: new Set(['signal']), places: new Set(['Mega Server']) }, df, 200, false)).toBeNull();
    // Damped when friends already fired.
    const damped = placeOverlapLLR({ networks: new Set(['discord']), places: new Set(['Alpine Club']) }, { networks: new Set(['signal']), places: new Set(['Alpine Club']) }, df, 200, true)!;
    expect(damped.weight).toBeLessThan(hit!.weight);

    // Passive crowd stranger penalty fires only without corroboration and >= 40 members.
    expect(crowdStrangerPenalty({ direct: false, around: new Map(), minGroupSize: 120 }, { direct: true, around: new Map(), minGroupSize: 2 }, false)?.weight).toBeLessThan(-0.8);
    expect(crowdStrangerPenalty({ direct: false, around: new Map(), minGroupSize: 120 }, { direct: true, around: new Map(), minGroupSize: 2 }, true)).toBeNull();
    expect(crowdStrangerPenalty({ direct: false, around: new Map(), minGroupSize: 12 }, { direct: true, around: new Map(), minGroupSize: 2 }, false)).toBeNull();

    // Epistemic uncertainty moderation: hard links & negative log-odds untouched; single-signal name-only moderated.
    expect(moderateLogOdds(3.2, { hasHardLink: true, positiveKinds: ['claims'], hasStrongPicture: false, hasStrongFriends: false, missingProfiles: 2, missingPictures: true }).delta).toBe(0);
    expect(moderateLogOdds(-1.5, { hasHardLink: false, positiveKinds: ['name'], hasStrongPicture: false, hasStrongFriends: false, missingProfiles: 2, missingPictures: true }).delta).toBe(0);
    const singleMod = moderateLogOdds(2.6, { hasHardLink: false, positiveKinds: ['name'], hasStrongPicture: false, hasStrongFriends: false, missingProfiles: 2, missingPictures: true });
    expect(singleMod.delta).toBeLessThan(-0.3);
    expect(singleMod.zMod).toBeGreaterThan(0);
    const multiMod = moderateLogOdds(2.6, { hasHardLink: false, positiveKinds: ['name', 'picture'], hasStrongPicture: true, hasStrongFriends: false, missingProfiles: 0, missingPictures: false });
    expect(Math.abs(multiMod.delta)).toBeLessThan(Math.abs(singleMod.delta));
  });

  test('common first name with digit-handle + unrelated handle + large server never double-counts or hits 99%', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-nondbl-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const mx = acc('matrix', '@me:matrix.example');

      // Seed a 55-member Discord server containing 10 distinct people named "Alex" plus filler members.
      const now = Date.now();
      const spId = hubId('spc', 'discord', 'big-srv');
      s.db.query(`INSERT INTO space (id, network, native_id, kind, name, updated_at) VALUES (?, 'discord', 'big-srv', 'community', 'Big Public Server', ?)`).run(spId, now);
      const addMem = s.db.query(`INSERT INTO membership (space_id, identity_id, source, first_seen, last_seen) VALUES (?, ?, 'walk', ?, ?)`);
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'alex-dc', displayName: 'alex', handle: 'alex42' } });
      addMem.run(spId, did('alex-dc'), now, now);
      for (let i = 0; i < 9; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `alex-extra-${i}`, displayName: 'Alex', handle: `alex_extra_${i}` } });
        addMem.run(spId, did(`alex-extra-${i}`), now, now);
      }
      for (let i = 0; i < 45; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `member-${i}`, displayName: `Member ${i}`, handle: `mem${i}x` } });
        addMem.run(spId, did(`member-${i}`), now, now);
      }

      // Unrelated Matrix user named "Alex" with unrelated handle, and Signal DM named "Alex".
      s.ingest(mx, { t: 'identity', identity: { nativeId: '@bramble:matrix.example', displayName: 'Alex', handle: '@bramble:matrix.example' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'uuid-alex-sg', displayName: 'Alex', handle: '+1 555 0188' } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm-alex', shape: 'direct', participants: ['me-s', 'uuid-alex-sg'] } });
      s.ingest(sg, { t: 'message', live: false, message: { nativeId: 'm1', conversation: 'dm-alex', author: 'uuid-alex-sg', ts: now - 1000, body: 'hey' } });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const dcMx = all.find((x) => x.key === pairKey(did('alex-dc'), mid('@bramble:matrix.example')));
      const dcSg = all.find((x) => x.key === pairKey(did('alex-dc'), sid('uuid-alex-sg')));

      // Neither pair should reach shown suggestions (>= 35%), no bogus 3-way group should form, and no pair should ever
      // have 2 'name' evidence entries for the same 4-letter first name.
      expect(dcMx === undefined || dcMx.p < 0.35).toBe(true);
      expect(dcSg === undefined || dcSg.p < 0.35).toBe(true);
      for (const p of [dcMx, dcSg].filter((x): x is P.MatchSuggestion => !!x)) {
        expect(p.evidence.filter((e) => e.kind === 'name').length).toBeLessThanOrEqual(1);
      }
      expect(r.groups.some((g) => g.sides.includes(did('alex-dc')))).toBe(false);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('Pass-2 soft-bridge propagation discovers cross-network alias pairs through unmerged high-confidence friends', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-prop-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const now = Date.now();

      // Add background population so inverse-degree Adamic-Adar surprisal is meaningful.
      for (let i = 0; i < 40; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `bg-${i}`, displayName: `Person ${i}`, handle: `person_${i}` } });
      }

      // Three unmerged bridge friends (B1, B2, B3) who match cleanly in Pass 1 via phone numbers in Discord bios.
      for (const [id, name, phone] of [
        ['b1', 'Bram', '+1 555 0141'],
        ['b2', 'Cleo', '+1 555 0142'],
        ['b3', 'Daria', '+1 555 0144'],
      ] as const) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `${id}-d`, displayName: name, handle: `${id}_dc` } });
        s.ingest(sg, { t: 'identity', identity: { nativeId: `${id}-s`, displayName: name, handle: phone } });
        keepAbout(s, did(`${id}-d`), dc.id, 'discord', { bio: `signal ${phone}` }, now);
      }

      // Target alias pair ("Kestrel" on Discord, "Sol" on Signal) share ZERO names/handles/avatars, ONLY small groups
      // with the three unmerged bridge friends (and a matching cross-network small group name).
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'target-d', displayName: 'Kestrel', handle: 'kestrel_x' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'target-s', displayName: 'Sol', handle: '+1 555 0143' } });

      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'grp-dc-1', shape: 'group', name: 'Canyon Crew', participants: ['me-d', 'b1-d', 'b2-d', 'target-d'] } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'grp-sg-1', shape: 'group', name: 'Canyon Crew', participants: ['me-s', 'b1-s', 'b2-s', 'target-s'] } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'grp-dc-2', shape: 'group', name: 'Route Planning', participants: ['me-d', 'b3-d', 'target-d'] } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'grp-sg-2', shape: 'group', name: 'Route Planning', participants: ['me-s', 'b3-s', 'target-s'] } });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const target = all.find((x) => x.key === pairKey(did('target-d'), sid('target-s')));
      expect(target).toBeDefined();
      expect(target!.p).toBeGreaterThanOrEqual(0.15);
      expect(target!.evidence.some((e) => e.kind === 'friends' && e.text.includes('likely-shared'))).toBe(true);
      expect(target!.sharedPlaces).toContain('Canyon Crew');
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('propagateBridges unit check ignores low-confidence and cross-cluster inconsistent seeds', () => {
    const sides = new Map([
      ['u', { id: 'u', name: 'U', networks: new Set<P.Network>(['discord']), around: new Map([['a', 0.5]]), direct: false, minGroupSize: 4, places: new Set<string>() }],
      ['v', { id: 'v', name: 'V', networks: new Set<P.Network>(['signal']), around: new Map([['b', 0.5]]), direct: false, minGroupSize: 4, places: new Set<string>() }],
      ['a', { id: 'a', name: 'A', networks: new Set<P.Network>(['discord']), around: new Map([['u', 0.5]]), direct: false, minGroupSize: 4, places: new Set<string>() }],
      ['b', { id: 'b', name: 'B', networks: new Set<P.Network>(['signal']), around: new Map([['v', 0.5]]), direct: false, minGroupSize: 4, places: new Set<string>() }],
    ]);
    // Low-confidence seed ignored.
    expect(propagateBridges(sides, [{ a: 'u', b: 'v', p: 0.5 }], new Map(), 100).scores.size).toBe(0);
    // Cross-cluster conflicting seed ignored.
    expect(
      propagateBridges(
        sides,
        [{ a: 'u', b: 'v', p: 0.9 }],
        new Map([
          ['u', 1],
          ['v', 2],
        ]),
        100,
      ).scores.size,
    ).toBe(0);
    // Consistent high-confidence seed propagates to (a, b).
    const ok = propagateBridges(
      sides,
      [{ a: 'u', b: 'v', p: 0.95 }],
      new Map([
        ['u', 1],
        ['v', 1],
      ]),
      100,
    );
    expect(ok.scores.get('a+b')?.weight).toBeGreaterThan(0.5);
  });

  test('reciprocal interaction ties in a large server channel flow into Same person? friends matching', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-ties-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const now = Date.now();

      for (let i = 0; i < 45; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `bg-${i}`, displayName: `Member ${i}`, handle: `member_${i}` } });
      }
      // Three merged friends (F1, F2, F3) present on both Discord and Signal.
      for (const [id, name, digits] of [
        ['f1', 'Nadia', '51'],
        ['f2', 'Toby', '52'],
        ['f3', 'Oren', '54'],
      ] as const) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `${id}-d`, displayName: name, handle: `${id}_dc` } });
        s.ingest(sg, { t: 'identity', identity: { nativeId: `${id}-s`, displayName: name, handle: `+1 555 01${digits}` } });
        s.mergePersons(s.ensurePerson(did(`${id}-d`)), s.ensurePerson(sid(`${id}-s`)));
      }
      // Target alias pair (Discord "Rowan", Signal "Puck") with NO shared name/handle/group on Discord — ONLY a big server channel!
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'rowan-d', displayName: 'Rowan', handle: 'rowan_dc' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'puck-s', displayName: 'Puck', handle: '+1 555 0153' } });

      s.ingest(dc, { t: 'space', space: { nativeId: 'big', kind: 'community', name: 'Huge Community' } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'ch-big', shape: 'channel', name: 'chat', spaces: [{ nativeId: 'big' }], participants: ['me-d', 'f1-d', 'f2-d', 'f3-d', 'rowan-d'] } });
      // On Signal, Puck is in a small group with F1, F2, and F3.
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'sg-grp', shape: 'group', name: 'Crew', participants: ['me-s', 'f1-s', 'f2-s', 'f3-s', 'puck-s'] } });

      // Before any server interactions, Rowan and Puck are not connected at all.
      const before = run(s.db);
      expect([...before.suggestions, ...before.faint].some((x) => x.key === pairKey(did('rowan-d'), sid('puck-s')))).toBe(false);

      // Reciprocal replies & @mentions between Rowan and all three merged friends inside the server channel.
      let seq = 0;
      const dcMsg = (author: string, body: string, replyTo?: string) => {
        const nativeId = `dm${++seq}`;
        s.ingest(dc, { t: 'message', message: { nativeId, conversation: 'ch-big', author, ts: now - (80 - seq) * 1000, body, ...(replyTo ? { replyTo } : {}) } });
        return nativeId;
      };
      for (const fid of ['f1-d', 'f2-d', 'f3-d']) {
        const a = dcMsg(fid, 'hey <@rowan-d>');
        const b = dcMsg('rowan-d', `yo <@${fid}>`, a);
        const c = dcMsg(fid, 'nice', b);
        dcMsg('rowan-d', 'totally', c);
      }

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const hit = all.find((x) => x.key === pairKey(did('rowan-d'), sid('puck-s')));
      expect(hit).toBeDefined();
      expect(hit!.evidence.some((e) => e.kind === 'friends' && /Nadia|Toby|Oren/.test(e.text))).toBe(true);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('chat-history mining and uncertainty-driven profile collection (PR 3)', () => {
  test('extractSelfClaims, normalizeSharedUrl, and diurnalLLR extract clean signals without third-party false positives', () => {
    // First-person self-claims are extracted.
    const selfFound = extractSelfClaims('hey add me on signal +1 555 0192 or my github is orion_dev, my site is orion.example', phoneKey, domainKey);
    expect(selfFound.map((c) => c.key).sort()).toEqual(['domain:orion.example', 'github:orion_dev', 'phone:15550192']);
    // Third-party mentions without first-person cue are ignored.
    expect(extractSelfClaims('check out github.com/someone_else or email bob@other.example', phoneKey, domainKey)).toEqual([]);

    // URL normalization strips tracking params and drops generic root homepages / media CDNs.
    expect(normalizeSharedUrl('https://www.orion.example/notes/p2p-sync?utm_source=x&id=42.')?.key).toBe('orion.example/notes/p2p-sync?id=42');
    expect(normalizeSharedUrl('https://example.org/')).toBeNull();
    expect(normalizeSharedUrl('https://cdn.discordapp.com/attachments/123/456/img.png')).toBeNull();

    // Diurnal profiles: matching schedules give mild corroboration; inverted 12h schedules subtract; sparse (< 40) ignored.
    const sparse = Array(24).fill(1);
    expect(buildDiurnalProfile(sparse)).toBeNull();
    const dayCounts = Array.from({ length: 24 }, (_, h) => (h >= 14 && h <= 21 ? 10 : 0));
    const nightCounts = Array.from({ length: 24 }, (_, h) => (h >= 2 && h <= 9 ? 10 : 0));
    const pDay = buildDiurnalProfile(dayCounts)!;
    const pNight = buildDiurnalProfile(nightCounts)!;
    expect(diurnalLLR(pDay, pDay, false, true)?.weight).toBeGreaterThan(0);
    expect(diurnalLLR(pDay, pNight, false, true)?.weight).toBeLessThan(0);
    expect(diurnalLLR(pDay, pNight, true, true)).toBeNull();
  });

  test('hub run() matches chat self-claims, rare personal email domains, cross-posted URLs, and diurnal mismatch', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-matches-history-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = (network: P.Network, self: string) => {
        const a = s.createAccount({ network, label: network, color: '#111', adapter: network });
        s.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        return a;
      };
      const dc = acc('discord', 'me-d');
      const sg = acc('signal', 'me-s');
      const xa = acc('x', 'me-x');
      const now = Date.now();

      // 1. Self-claim in chat: Discord "Lyra" says "my x is lyra_sky" in a DM -> matches X @lyra_sky even with no profile fetched.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'lyra-d', displayName: 'Lyra', handle: 'lyra_dc' } });
      s.ingest(xa, { t: 'identity', identity: { nativeId: 'lyra-x', displayName: 'Starlight', handle: '@lyra_sky' } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'dm-lyra', shape: 'direct', participants: ['me-d', 'lyra-d'] } });
      s.ingest(dc, { t: 'message', message: { nativeId: 'm-lyra-1', conversation: 'dm-lyra', author: 'lyra-d', ts: now - 5000, body: 'btw my x is lyra_sky' } });

      // 2. Rare custom email domain: email "v@vesper.example" matches Discord bio linking vesper.example.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'vesp-d', displayName: 'Vesper', handle: 'vesp_dc' } });
      keepAbout(s, did('vesp-d'), dc.id, 'discord', { bio: 'writing at https://vesper.example' }, now);
      const emailId = hubId('idn', 'email', 'v@vesper.example');
      s.db.query('INSERT INTO identity (id, network, native_id, display_name, updated_at) VALUES (?, ?, ?, ?, ?)').run(emailId, 'email', 'v@vesper.example', 'V. Park', now);

      // 3. Cross-posted rare URL across Discord and Signal within 2 days (completely different names).
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'url-d', displayName: 'Cedar', handle: 'cedar_d' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'url-s', displayName: 'Maple', handle: '+1 555 0195' } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'dm-url-d', shape: 'direct', participants: ['me-d', 'url-d'] } });
      s.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm-url-s', shape: 'direct', participants: ['me-s', 'url-s'] } });
      s.ingest(dc, { t: 'message', message: { nativeId: 'm-u1', conversation: 'dm-url-d', author: 'url-d', ts: now - 86_400_000, body: 'draft: https://cedar.example/posts/trail-log-7?utm_source=dc' } });
      s.ingest(sg, { t: 'message', message: { nativeId: 'm-u2', conversation: 'dm-url-s', author: 'url-s', ts: now - 43_200_000, body: 'here it is https://cedar.example/posts/trail-log-7' } });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];
      const sideOf = (id: string) => ((s.db.query('SELECT person_id FROM identity WHERE id = ?').get(id) as { person_id: string | null })?.person_id) ?? id;

      const lyra = r.suggestions.find((x) => x.key === pairKey(sideOf(did('lyra-d')), sideOf(xid('lyra-x'))));
      expect(lyra).toBeDefined();
      expect(lyra!.p).toBeGreaterThan(0.85);
      expect(lyra!.evidence.some((e) => e.kind === 'claims' && e.text.includes('mentioned their x handle'))).toBe(true);

      const vesp = r.suggestions.find((x) => x.key === pairKey(sideOf(did('vesp-d')), sideOf(emailId)));
      expect(vesp).toBeDefined();
      expect(vesp!.p).toBeGreaterThan(0.85);

      const urlPair = all.find((x) => x.key === pairKey(sideOf(did('url-d')), sideOf(sid('url-s'))));
      expect(urlPair).toBeDefined();
      expect(urlPair!.evidence.some((e) => e.kind === 'handoff' && e.text.includes('cedar.example/posts/trail-log-7'))).toBe(true);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('ProfileCollector fetches prioritized uncertain-match identities ahead of normal direct/group backlog', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-collector-prio-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const dc = s.createAccount({ network: 'discord', label: 'dc', color: '#111', adapter: 'discord' });
      s.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
      s.db.query('UPDATE account SET capabilities = ? WHERE id = ?').run(JSON.stringify(['profile']), dc.id);
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'dm-person', displayName: 'Direct Friend' } });
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'uncertain-person', displayName: 'Uncertain Match' } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'dm-1', shape: 'direct', participants: ['me', 'dm-person'] } });
      s.setRetention({ ...DEFAULT_RETENTION, adversarial: true, profiles: true });

      const fetched: string[] = [];
      const collector = new ProfileCollector({
        store: s,
        people: {
          async get(id) {
            fetched.push(id);
            return { identityId: id } as P.PersonAboutView;
          },
        },
        online: () => true,
        prioritize: () => [did('uncertain-person')],
        now: () => 1_700_000_000_000,
      });
      const first = await collector.tick();
      expect(first).toEqual([did('uncertain-person')]);
      expect(fetched).toEqual([did('uncertain-person')]);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('ProfileCollector obeys ReadingPace, deferMs circuit breaker, tiered TTLs, unasked/gone handling, person_link queuing, durable backoff, and multi-account pacing', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-collector-policy-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const x1 = s.createAccount({ network: 'x', label: 'main', color: '#111', adapter: 'x' });
      const x2 = s.createAccount({ network: 'x', label: 'alt', color: '#222', adapter: 'x' });
      for (const [acc, self] of [[x1, 'me-1'], [x2, 'me-2']] as const) {
        s.ingest(acc, { t: 'status', status: 'online', self: { nativeId: self, displayName: 'Me', isSelf: true } });
        s.db.query('UPDATE account SET capabilities = ? WHERE id = ?').run(JSON.stringify(['profile', 'relationships']), acc.id);
      }
      // Identities:
      // - friend-1 (person_link 'friend' -> rank 0, mutuals: true, 14d TTL) with ONLY an unasked passive profile
      // - follow-1 (person_link 'following' -> rank 1, mutuals: false, 30d TTL), never fetched
      // - gone-1 (direct chat -> rank 0, already marked gone: 'suspended' -> skipped permanently)
      // - fresh-member (membership -> rank 3, 90d TTL, fetched 40d ago -> still fresh, skipped)
      // - stale-dm (direct chat -> rank 0, 14d TTL, fetched 20d ago -> due after never-fetched rank 0)
      for (const n of ['friend-1', 'follow-1', 'gone-1', 'fresh-member', 'stale-dm']) {
        s.ingest(x1, { t: 'identity', identity: { nativeId: n, displayName: n } });
      }
      s.ingest(x1, { t: 'conversation', conversation: { nativeId: 'dm-gone', shape: 'direct', participants: ['me-1', 'gone-1'] } });
      s.ingest(x1, { t: 'conversation', conversation: { nativeId: 'dm-stale', shape: 'direct', participants: ['me-1', 'stale-dm'] } });
      s.ingest(x1, { t: 'relationships', list: [{ identity: 'friend-1', relationship: 'friend' }, { identity: 'follow-1', relationship: 'following' }] });
      const sp = hubId('spc', 'x', 'sp1');
      s.db.query(`INSERT INTO space (id, network, native_id, kind, name, updated_at) VALUES (?, 'x', 'sp1', 'community', 'Club', 0)`).run(sp);
      s.db.query(`INSERT INTO membership (space_id, identity_id, source, first_seen, last_seen) VALUES (?, ?, 'walk', 0, 0)`).run(sp, xid('fresh-member'));
      s.setRetention({ ...DEFAULT_RETENTION, adversarial: true, profiles: true, members: true });

      const DAY = 86_400_000;
      const at = (h: number, day = 1) => new Date(2026, 4, day, h, 0).getTime();
      const clock = new FakeClock(at(3)); // 3:00 AM (outside default 9:00-1:00 awake hours)
      const pace = new ReadingPace(s, READING, clock, () => 0.5);

      // Seed passive unasked profile on friend-1 (must NOT count as fresh), gone on gone-1, 20d-old on stale-dm, 40d-old on fresh-member.
      keepAbout(s, xid('friend-1'), x1.id, 'x', { bio: 'seen in notifs' }, at(10) - 1000, true);
      keepAbout(s, xid('gone-1'), x1.id, 'x', { gone: 'suspended' }, at(10) - 100 * DAY);
      keepAbout(s, xid('stale-dm'), x1.id, 'x', { bio: 'old' }, at(10) - 20 * DAY);
      keepAbout(s, xid('fresh-member'), x1.id, 'x', { bio: 'ok' }, at(10) - 40 * DAY);

      const calls: { id: string; opts: unknown }[] = [];
      let nextMode: 'ok' | 'defer' | 'fail' = 'ok';
      const mkCollector = () =>
        new ProfileCollector({
          store: s,
          pace,
          online: () => true,
          now: () => clock.now(),
          people: {
            async get(id, opts) {
              calls.push({ id, opts });
              if (nextMode === 'defer') {
                nextMode = 'ok';
                return { identityId: id, stale: 'X asked to try again later', deferMs: 30 * 60_000 } as P.PersonAboutView;
              }
              if (nextMode === 'fail') {
                nextMode = 'ok';
                return { identityId: id, stale: 'Could not ask X: network error' } as P.PersonAboutView;
              }
              keepAbout(s, id, x1.id, 'x', { bio: 'fetched' }, clock.now(), false, { light: true });
              return { identityId: id } as P.PersonAboutView;
            },
          },
        });

      const collector = mkCollector();
      // 1. Out of awake hours (3 AM): nothing is fetched.
      expect(await collector.tick()).toEqual([]);
      expect(calls).toHaveLength(0);

      // 2. Inside awake hours (10 AM): both X accounts fire independently in one tick!
      //    friend-1 (rank 0, unasked ignored, oldest/never-actively-fetched) goes first with mutuals: true;
      //    stale-dm (rank 0, 20d > 14d TTL) goes second with mutuals: true. gone-1 is skipped!
      clock.now = () => at(10);
      const batch1 = await collector.tick();
      expect(batch1).toEqual([xid('friend-1'), xid('stale-dm')]);
      expect(calls[0]).toEqual({ id: xid('friend-1'), opts: { light: true, mutuals: true, accountId: x1.id } });
      expect(calls[1]).toEqual({ id: xid('stale-dm'), opts: { light: true, mutuals: true, accountId: x2.id } });
      // ReadingPace turn was released after fetching so other readers aren't starved.
      expect(pace.wait(x1.id, 'jobs')).toBe(0);
      pace.release(x1.id, 'jobs');

      // 3. After gapMs, follow-1 (rank 1, mutuals: false) hits a deferMs circuit breaker:
      //    it re-queues follow-1 instead of backing it off, and holds x1 in ReadingPace for 30 min.
      clock.now = () => at(10) + COLLECT_PACE.x!.gapMs + 1000;
      nextMode = 'defer';
      const batch2 = await collector.tick();
      // x1 picks follow-1 and defers; x2 then picks the re-queued follow-1 cleanly in the same tick!
      expect(batch2).toEqual([xid('follow-1'), xid('follow-1')]);
      expect(calls[2]).toEqual({ id: xid('follow-1'), opts: { light: true, mutuals: false, accountId: x1.id } });
      expect(pace.resting(x1.id)?.why).toBe('break');
      // fresh-member (40d < 90d rank-3 TTL) is NOT fetched.
      expect(calls.some((c) => c.id === xid('fresh-member'))).toBe(false);

      // 4. Durable failure backoff survives a collector restart (24 h on 1st failure).
      s.ingest(x2, { t: 'identity', identity: { nativeId: 'flaky-u', displayName: 'Flaky' } });
      s.ingest(x2, { t: 'conversation', conversation: { nativeId: 'dm-flaky', shape: 'direct', participants: ['me-2', 'flaky-u'] } });
      clock.now = () => at(12);
      nextMode = 'fail';
      const c2 = mkCollector();
      expect(await c2.tick()).toEqual([xid('flaky-u')]);
      // Restarted collector 1 hour later still skips flaky-u due to persisted 24 h backoff.
      clock.now = () => at(13);
      const c3 = mkCollector();
      expect(await c3.tick()).toEqual([]);
      // 25 hours later, backoff expired and flaky-u is retried.
      clock.now = () => at(13, 2);
      expect(await c3.tick()).toEqual([xid('flaky-u')]);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('held-out evaluation harness', () => {
  test('averagePrecision, recallAtPrecision, and ECE match exact values with conservative tie breaking', () => {
    const preds = [
      { p: 0.95, y: true },
      { p: 0.85, y: true },
      { p: 0.5, y: false },
      { p: 0.5, y: true },
      { p: 0.1, y: false },
    ];
    // Sorted with negatives before positives on ties: (0.95,T), (0.85,T), (0.5,F), (0.5,T), (0.1,F)
    // Precisions at positives: 1/1, 2/2, 3/4 -> AP = (1 + 1 + 0.75) / 3 = 11/12
    expect(averagePrecision(preds)).toBeCloseTo(11 / 12, 6);
    // At threshold 0.85: 2/2 = 100% precision -> recall = 2/3. At 0.5: 3/4 = 75% < 95%.
    expect(recallAtPrecision(preds, 0.95)).toBeCloseTo(2 / 3, 6);
    expect(recallAtPrecision(preds, 0.75)).toBeCloseTo(1, 6);
    expect(expectedCalibrationError([{ p: 0.9, y: true }, { p: 0.1, y: false }])).toBeCloseTo(0.1, 6);
  });

  test('evaluateHoldout splits merged people without leaking merged person names and respects disableKinds', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-match-eval-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const dc = s.createAccount({ network: 'discord', label: 'dc', color: '#111', adapter: 'discord' });
      const sg = s.createAccount({ network: 'signal', label: 'sg', color: '#222', adapter: 'signal' });
      s.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me-d', displayName: 'Me', isSelf: true } });
      s.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me-s', displayName: 'Me', isSelf: true } });

      // Person 1: strong matching rare handle across Discord and Signal.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'p1-d', handle: 'zephyrkite', displayName: 'Zephyr Kite', avatarUrl: 'https://img.example/p1d.png' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'p1-s', handle: 'zephyrkite', displayName: 'Zephyr Kite', avatarUrl: 'https://img.example/p1s.png' } });
      // Person 2: completely unrelated names/handles across networks, merged manually under one person name.
      // Splitting must NOT leak the merged person's name onto the separate sides!
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'p2-d', handle: 'northstar77', displayName: 'NorthStar', avatarUrl: 'https://img.example/p2d.png' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'p2-s', handle: 'cinderbox99', displayName: 'CinderBox', avatarUrl: 'https://img.example/p2s.png' } });

      const p1 = s.ensurePerson(did('p1-d'));
      s.mergePersons(p1, s.ensurePerson(sid('p1-s')));
      const p2 = s.ensurePerson(did('p2-d'));
      s.mergePersons(p2, s.ensurePerson(sid('p2-s')));
      s.db.query('UPDATE person SET name = ? WHERE id = ?').run('LeakedMergedName', p2);

      const full = evaluateHoldout(s.db, { folds: 1 });
      expect(full.summary.peopleCount).toBe(2);
      expect(full.summary.truePairs).toBe(2);
      // Person 1 should be found; Person 2 must NOT match on the leaked merged name.
      expect(full.summary.recallAt35).toBeCloseTo(0.5, 6);
      expect(full.summary.blockingRecall).toBeCloseTo(0.5, 6);

      const diag = diagnoseMissed(s.db, full.pairOutcomes);
      expect(diag.missedAt35).toBe(1);
      expect(diag.missedBlocking).toBe(1);
      expect(diag.missedWithBothAvatars).toBe(1);

      // Disabling 'name' removes Person 1's only signal as well.
      const noName = evaluateHoldout(s.db, { folds: 1, disableKinds: new Set(['name']) });
      expect(noName.summary.recallAt35).toBe(0);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('local CLIP vision avatar embeddings', () => {
  const makeVec = (seed: number, dims = 512): Float32Array => {
    const out = new Float32Array(dims);
    let x = seed >>> 0 || 1;
    for (let i = 0; i < dims; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      out[i] = ((x >>> 0) / 0x7fffffff) - 1;
    }
    return l2Normalize(out);
  };

  test('quantization round-trip, SimHash bands, generic filtering, and visionLLR thresholds behave cleanly', () => {
    const v = makeVec(42);
    const { blob, scale } = quantizeVision(v);
    expect(blob.byteLength).toBe(512);
    const back = dequantizeVision(blob, scale)!;
    expect(back).not.toBeNull();
    expect(visionCosine(v, back)).toBeGreaterThan(0.999);
    expect(visionSimHashBands(v)).toHaveLength(6);

    // 5 identical avatars among 24 distinct ones get flagged as generic/default.
    const raw = new Map<string, Float32Array>();
    const def = makeVec(999);
    for (let i = 0; i < 6; i++) raw.set(`def-${i}`, def);
    for (let i = 0; i < 20; i++) raw.set(`uniq-${i}`, makeVec(1000 + i));
    const { centered, generic } = centerVisionEmbeddings(raw);
    expect(generic.has('def-0')).toBe(true);
    expect(generic.has('uniq-0')).toBe(false);
    expect(centered.has('uniq-0')).toBe(true);

    expect(visionLLR(0.45, true)).toBeNull();
    expect(visionLLR(0.56, false)).toBeNull();
    expect(visionLLR(0.56, true)!.weight).toBeGreaterThan(1.0);
    expect(visionLLR(0.70, false)!.weight).toBeGreaterThan(2.5);
    expect(visionLLR(0.85, false)!.weight).toBeGreaterThan(3.8);
  });

  test('hub run() blocks and scores cropped avatars via CLIP without double-counting dHash or matching generic defaults', () => {
    const d = mkdtempSync(join(tmpdir(), 'dither-match-vision-'));
    const s = new Store(join(d, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const dc = s.createAccount({ network: 'discord', label: 'dc', color: '#111', adapter: 'discord' });
      const sg = s.createAccount({ network: 'signal', label: 'sg', color: '#222', adapter: 'signal' });
      s.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'me-d', displayName: 'Me', isSelf: true } });
      s.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me-s', displayName: 'Me', isSelf: true } });

      // Pair 1: completely different names/handles and unrelated dHashes, but nearly identical CLIP embeddings (cropped avatar).
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'crop-d', handle: 'pinecone88', displayName: 'Pinecone', avatarUrl: 'https://img.example/crop-d.png' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'crop-s', handle: 'marigold77', displayName: 'Marigold', avatarUrl: 'https://img.example/crop-s.png' } });
      // Pair 2: BOTH exact dHash AND identical CLIP embedding -> must emit only ONE picture evidence row (max, not sum).
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'both-d', handle: 'solstice4', displayName: 'Solstice', avatarUrl: 'https://img.example/both-d.png' } });
      s.ingest(sg, { t: 'identity', identity: { nativeId: 'both-s', handle: 'solstice4', displayName: 'Solstice', avatarUrl: 'https://img.example/both-s.png' } });
      // Generic default avatar shared by 6 accounts -> must NOT match.
      for (let i = 0; i < 6; i++) {
        const net = i % 2 === 0 ? dc : sg;
        s.ingest(net, { t: 'identity', identity: { nativeId: `gen-${i}`, displayName: `User${i}X`, avatarUrl: `https://img.example/gen-${i}.png` } });
      }
      // Filler distinct avatars so mean-centering runs cleanly.
      for (let i = 0; i < 16; i++) {
        s.ingest(dc, { t: 'identity', identity: { nativeId: `fill-${i}`, displayName: `Fill${i}`, avatarUrl: `https://img.example/fill-${i}.png` } });
      }

      const now = Date.now();
      const putEmb = s.db.query('INSERT INTO picture_embed (identity_id, url, model, vec, scale, at) VALUES (?, ?, ?, ?, ?, ?)');
      const saveV = (id: string, url: string, v: Float32Array) => {
        const { blob, scale } = quantizeVision(v);
        putEmb.run(id, url, VISION_MODEL, blob, scale, now);
      };

      const vCropA = makeVec(101);
      const vCropNoise = makeVec(102);
      const vCropB = l2Normalize(Float32Array.from(vCropA, (x, i) => 0.94 * x + 0.1 * vCropNoise[i]));
      saveV(did('crop-d'), 'https://img.example/crop-d.png', vCropA);
      saveV(sid('crop-s'), 'https://img.example/crop-s.png', vCropB);
      // Unrelated dHashes for crop-d / crop-s (32 bits apart)
      s.db.query('INSERT INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, ?)').run(did('crop-d'), 'https://img.example/crop-d.png', 'a5a5a5a5a5a5a5a5', now);
      s.db.query('INSERT INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, ?)').run(sid('crop-s'), 'https://img.example/crop-s.png', '5a5a5a5a5a5a5a5a', now);

      const vBoth = makeVec(202);
      saveV(did('both-d'), 'https://img.example/both-d.png', vBoth);
      saveV(sid('both-s'), 'https://img.example/both-s.png', vBoth);
      s.db.query('INSERT INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, ?)').run(did('both-d'), 'https://img.example/both-d.png', 'f0e1d2c3b4a59687', now);
      s.db.query('INSERT INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, ?)').run(sid('both-s'), 'https://img.example/both-s.png', 'f0e1d2c3b4a59687', now);

      const vGen = makeVec(303);
      for (let i = 0; i < 6; i++) {
        saveV(i % 2 === 0 ? did(`gen-${i}`) : sid(`gen-${i}`), `https://img.example/gen-${i}.png`, vGen);
      }
      for (let i = 0; i < 16; i++) {
        saveV(did(`fill-${i}`), `https://img.example/fill-${i}.png`, makeVec(500 + i));
      }

      // Add an unembedded identity with an avatar and a DM message to verify embedPictures queues it.
      s.ingest(dc, { t: 'identity', identity: { nativeId: 'todo-emb', displayName: 'TodoEmb', avatarUrl: 'https://img.example/todo.png' } });
      s.ingest(dc, { t: 'conversation', conversation: { nativeId: 'dm-todo', shape: 'direct', participants: ['me-d', 'todo-emb'] } });
      s.ingest(dc, { t: 'message', message: { nativeId: 'm-todo', conversation: 'dm-todo', author: 'todo-emb', ts: now, body: 'hi there' } });

      const r = run(s.db);
      const all = [...r.suggestions, ...r.faint];

      // 1. Cropped avatar pair discovered by SimHash blocking and scored via CLIP.
      const cropHit = all.find((x) => x.key === pairKey(did('crop-d'), sid('crop-s')));
      expect(cropHit).toBeDefined();
      expect(cropHit!.evidence.some((e) => e.kind === 'picture' && e.text.includes('profile picture'))).toBe(true);

      // 2. Both dHash + CLIP pair has exactly ONE picture evidence entry (no double counting).
      const bothHit = all.find((x) => x.key === pairKey(did('both-d'), sid('both-s')));
      expect(bothHit).toBeDefined();
      expect(bothHit!.evidence.filter((e) => e.kind === 'picture')).toHaveLength(1);

      // 3. Generic default avatar accounts do NOT match each other.
      expect(all.some((x) => x.key === pairKey(did('gen-0'), sid('gen-1')))).toBe(false);

      // 4. embedPictures includes unembedded direct contact and omits already-embedded crop-d.
      expect(r.embedPictures.some((x) => x.identityId === did('todo-emb'))).toBe(true);
      expect(r.embedPictures.some((x) => x.identityId === did('crop-d'))).toBe(false);
    } finally {
      s.db.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
