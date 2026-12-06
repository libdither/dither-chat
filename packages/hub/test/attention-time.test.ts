/**
 * Shared attention time (attention-time.ts): direct chat session minutes, group co-presence split 1/(k-1) for
 * 2..25 speakers, explicit replies/reactions/mentions, voice calls together, exponential half-life windows,
 * directionality (abPct), person merging, and bot exclusion.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { attentionTime, attentionTimeView } from '../src/attention-time.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-attention-time-'));
let store: Store;
const did = (n: string) => hubId('idn', 'discord', n);
const sid = (n: string) => hubId('idn', 'signal', n);
const NOW = new Date(Date.UTC(2025, 2, 15, 12, 0, 0)); // March 2025
const NOW_MS = NOW.getTime();
const YEAR_AGO_MS = Date.UTC(2024, 2, 15, 12, 0, 0); // 12 months earlier -> 1-year half-life ~ 0.5

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  const d = store.createAccount({ network: 'discord', label: 'main', color: '#111', adapter: 'discord' });
  const s = store.createAccount({ network: 'signal', label: 's', color: '#333', adapter: 'signal' });
  store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
  store.ingest(s, { t: 'status', status: 'online', self: { nativeId: 'mes', displayName: 'Me', isSelf: true } });

  for (const a of ['ann', 'bob', 'dee', 'eve', 'vic']) {
    store.ingest(d, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase() } });
  }
  store.ingest(d, { t: 'identity', identity: { nativeId: 'helper', displayName: 'Helper', isBot: true } });
  for (const a of ['ann-s', 'fay']) {
    store.ingest(s, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase() } });
  }

  // Merge Ann across Discord and Signal
  store.mergePersons(store.ensurePerson(did('ann')), store.ensurePerson(sid('ann-s')));

  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-ann', shape: 'direct', participants: ['me', 'ann'] } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-bob', shape: 'direct', participants: ['me', 'bob'] } });
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'dm-bot', shape: 'direct', participants: ['me', 'helper'] } });
  store.ingest(s, { t: 'conversation', conversation: { nativeId: 'grp', shape: 'group', name: 'Three', participants: ['mes', 'ann-s', 'fay'] } });
  store.ingest(d, { t: 'space', space: { nativeId: 'g1', kind: 'community', name: 'Guild' } });
  store.ingest(d, {
    t: 'conversation',
    conversation: { nativeId: 'ch', shape: 'channel', name: 'general', spaces: [{ nativeId: 'g1' }], participants: ['me', 'dee', 'eve'] },
  });
  store.ingest(d, {
    t: 'conversation',
    conversation: { nativeId: 'vc', shape: 'channel', name: 'Lounge', spaces: [{ nativeId: 'g1' }], participants: ['me', 'vic'] },
  });

  // Crowd group with 27 distinct writers (> CROWD=25) in one 5-min slot
  const crowdIds: string[] = [];
  for (let i = 0; i < 27; i++) {
    const id = `c${i}`;
    crowdIds.push(id);
    store.ingest(d, { t: 'identity', identity: { nativeId: id, displayName: `Crowd ${i}` } });
  }
  store.ingest(d, { t: 'conversation', conversation: { nativeId: 'crowd', shape: 'group', name: 'Crowd', participants: ['me', ...crowdIds] } });

  let n = 0;
  const msg = (acc: typeof d, conversation: string, author: string, ts: number, extra: Record<string, unknown> = {}) =>
    store.ingest(acc, { t: 'message', message: { nativeId: `m${++n}`, conversation, author, ts, body: 'x', ...extra } });

  // 1. Direct chat with Ann (current month): sustained 3-minute back-and-forth
  // m1: opening burst = 0.5m (ann)
  // m2 (+1 min): me replies -> 1.0m (me)
  // m3 (+2 min): ann replies -> 2.0m (ann)
  // Total = 3.5 min (ann->me 2.5m, me->ann 1.0m)
  msg(d, 'dm-ann', 'ann', NOW_MS);
  msg(d, 'dm-ann', 'me', NOW_MS + 60_000);
  msg(d, 'dm-ann', 'ann', NOW_MS + 3 * 60_000);

  // 2. Direct chat with Bob (1 year ago): 10 rapid texts in 10 seconds from Bob alone
  // Opening 0.5m + 9 * (1/60 m) = 0.65m all-time (does NOT explode to 10m!), and ~0.325m at 1-year half-life
  for (let i = 0; i < 10; i++) msg(d, 'dm-bob', 'bob', YEAR_AGO_MS + i * 1_000);

  // 3. Bot direct chat: ignored completely
  for (let i = 0; i < 10; i++) msg(d, 'dm-bot', 'helper', NOW_MS + i * 30_000);

  // 4. Signal group 'grp' of 3 speakers (mes, ann-s, fay) in one 5-min slot spanning 2.5 min -> span = min(5, 2.5 + 0.5) = 3.0m
  // Divided by (k - 1) = 2 -> 1.5m shared per pair (me-ann-s, me-fay, ann-s-fay)
  const slotStart = Math.floor(NOW_MS / 300_000) * 300_000 + 10_000;
  msg(s, 'grp', 'mes', slotStart);
  msg(s, 'grp', 'ann-s', slotStart + 60_000);
  msg(s, 'grp', 'fay', slotStart + 150_000);

  // 5. Crowd group with 27 speakers in one 5-min slot: excluded from co-presence (> 25)
  for (let i = 0; i < 27; i++) msg(d, 'crowd', crowdIds[i], slotStart + i * 1_000);

  // 6. Server channel explicit responses: Dee replies to me (0.75m), mentions me (0.5m), reacts to me (0.2m);
  //    @everyone mention ignored. Eve replies to Dee (0.75m).
  const chSlot = slotStart + 600_000;
  msg(d, 'ch', 'me', chSlot);
  const myChMsg = n;
  msg(d, 'ch', 'dee', chSlot + 10_000, { replyTo: `m${myChMsg}` });
  msg(d, 'ch', 'dee', chSlot + 20_000, { mentionsSelf: true });
  msg(d, 'ch', 'dee', chSlot + 30_000, { mentionsSelf: true, mentionsAll: true });
  const deeMsg = n;
  msg(d, 'ch', 'eve', chSlot + 40_000, { replyTo: `m${deeMsg}` });
  store.db.query(`INSERT INTO reaction (message_id, identity_id, key) VALUES (?, ?, '👍')`).run(hubId('msg', 'discord', `m${myChMsg}`), did('dee'));

  // 7. Voice call in Guild voice channel: me + vic together for 20 minutes -> 20.0 min shared voice
  store.db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('retention', ?)`).run(JSON.stringify({ adversarial: true, voice: true }));
  const vcId = hubId('cnv', 'discord', 'vc');
  const vcStart = NOW_MS - 3_600_000;
  const vcEnd = vcStart + 20 * 60_000;
  const logVoice = (who: string, val: string | null, at: number) =>
    store.db
      .query(`INSERT INTO change_log (target_kind, target_id, field, old, new, at) VALUES ('identity', ?, 'voice', NULL, ?, ?)`)
      .run(who, val, at);
  logVoice(did('me'), JSON.stringify(vcId), vcStart);
  logVoice(did('vic'), JSON.stringify(vcId), vcStart);
  logVoice(did('me'), null, vcEnd);
  logVoice(did('vic'), null, vcEnd);
});

afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function decodePairs(view: ReturnType<typeof attentionTimeView>) {
  const out: {
    a: string;
    b: string;
    months: number;
    abPct: number;
    places: { placeId: string; c: number[] }[];
  }[] = [];
  const p = view.pairs;
  let i = 0;
  while (i < p.length) {
    const a = view.people[p[i++]];
    const b = view.people[p[i++]];
    const months = p[i++];
    const abPct = p[i++];
    const np = p[i++];
    const places: { placeId: string; c: number[] }[] = [];
    for (let k = 0; k < np; k++) {
      const pi = p[i++];
      const c = p.slice(i, i + 12).map((x) => x / 10);
      i += 12;
      places.push({ placeId: pi >= 0 ? view.places[pi].id : '?', c });
    }
    out.push({ a, b, months, abPct, places });
  }
  return out;
}

test('direct chat sessions measure real elapsed conversation time, not raw text spam, and ignore bots', () => {
  const run = attentionTime(store.db, NOW);
  const view = attentionTimeView(store, run);
  const rows = decodePairs(view);

  // Bot excluded completely
  expect(view.people).not.toContain(did('helper'));

  // Ann merged across Discord DM (3.5m) + Signal group (1.5m)
  const annKey = store.ensurePerson(did('ann'));
  const meAnn = rows.find((r) => (r.a === 'me' && r.b === annKey) || (r.b === 'me' && r.a === annKey));
  expect(meAnn).toBeDefined();
  const dmDiscord = meAnn!.places.find((pl) => pl.placeId === 'dm:discord');
  expect(dmDiscord).toBeDefined();
  expect(dmDiscord!.c[0]).toBeCloseTo(3.5, 1); // all-time direct
  expect(dmDiscord!.c[4]).toBeCloseTo(3.5, 1); // 1-yr half-life (current month -> factor 1)

  const grpSignal = meAnn!.places.find((pl) => pl.placeId === hubId('cnv', 'signal', 'grp'));
  expect(grpSignal).toBeDefined();
  expect(grpSignal!.c[1]).toBeCloseTo(1.5, 1); // 3m span / (3-1) speakers

  // Bob's 10 rapid texts in 10s a year ago -> ~0.7m all-time, ~0.3m at 1-year half-life, ~0m at 2-month half-life
  const bobKey = (store.db.query('SELECT person_id FROM identity WHERE id = ?').get(did('bob')) as { person_id: string | null } | null)?.person_id ?? did('bob');
  const meBob = rows.find((r) => (r.a === 'me' && r.b === bobKey) || (r.b === 'me' && r.a === bobKey));
  expect(meBob).toBeDefined();
  const bobDm = meBob!.places.find((pl) => pl.placeId === 'dm:discord')!;
  expect(bobDm.c[0]).toBeCloseTo(0.7, 1); // 0.65 rounded to tenths -> 0.7
  expect(bobDm.c[4]).toBeCloseTo(0.3, 1); // half-life 12 mo -> ~0.325 -> 0.3
  expect(bobDm.c[8]).toBeLessThanOrEqual(0.1); // half-life 2 mo -> ~0.01 -> 0
  // Directionality: Bob initiated everything -> abPct (me -> bob) is 0
  const meToBob = meBob!.a === 'me' ? meBob!.abPct : 100 - meBob!.abPct;
  expect(meToBob).toBe(0);
});

test('group co-presence scales by 1/(k-1), excludes >25 crowds, and records explicit responses + voice calls', () => {
  const run = attentionTime(store.db, NOW);
  const view = attentionTimeView(store, run);
  const rows = decodePairs(view);

  // Crowd of 27 speakers produced zero co-presence pairs
  expect(view.people.some((id) => id === did('c0'))).toBe(false);

  // Ann and Fay shared the 3-person Signal group (1.5m co-presence between peers!)
  const annKey = store.ensurePerson(did('ann'));
  const annFay = rows.find((r) => (r.a === annKey && r.b === sid('fay')) || (r.b === annKey && r.a === sid('fay')));
  expect(annFay).toBeDefined();
  expect(annFay!.places[0].c[1]).toBeCloseTo(1.5, 1);
  expect(annFay!.abPct).toBe(50); // co-presence is undirected

  // Dee in Guild: reply (0.75) + mention (0.50) + reaction (0.20) = 1.45 -> 1.5m responses (@everyone ignored)
  const guildId = hubId('spc', 'discord', 'g1');
  const meDee = rows.find((r) => (r.a === 'me' && r.b === did('dee')) || (r.b === 'me' && r.a === did('dee')));
  expect(meDee).toBeDefined();
  const deeGuild = meDee!.places.find((pl) => pl.placeId === guildId)!;
  expect(deeGuild.c[2]).toBeCloseTo(1.5, 1); // explicit responses channel

  // Eve replied to Dee in Guild: 0.75m responses (plus co-presence in the 3-person channel)
  const deeEve = rows.find((r) => (r.a === did('dee') && r.b === did('eve')) || (r.b === did('dee') && r.a === did('eve')));
  expect(deeEve).toBeDefined();
  const deGuild = deeEve!.places.find((pl) => pl.placeId === guildId)!;
  expect(deGuild.c[2]).toBeCloseTo(0.8, 1); // 0.75 rounded to tenths

  // Voice call with Vic in Guild voice channel -> 20.0m voice keyed under Guild space
  const meVic = rows.find((r) => (r.a === 'me' && r.b === did('vic')) || (r.b === 'me' && r.a === did('vic')));
  expect(meVic).toBeDefined();
  const vicGuild = meVic!.places.find((pl) => pl.placeId === guildId)!;
  expect(vicGuild.c[3]).toBeCloseTo(20.0, 1);
  expect(vicGuild.c[7]).toBeCloseTo(20.0, 1);
  expect(vicGuild.c[11]).toBeCloseTo(20.0, 1);
});
