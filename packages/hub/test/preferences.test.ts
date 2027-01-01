import { Database } from 'bun:sqlite';
import { Hindsight } from '../src/hindsight.ts';
import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityStore } from '../src/activity.ts';
import { FITTED_AT } from '../src/calfeed.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { preferences, PRIOR_VARIANCE } from '../src/preferences.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { memTempDir } from './fixtures/memdir.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = new Date(2026, 6, 8, 15).getTime();

test('precision adds across subjects, halves in 60 days, and respects intersecting Forget keys', () => {
  const { db } = new Store(':memory:', () => null);
  try {
    const put = db.query("INSERT INTO evidence (at, subject_kind, subject_id, aspect, value, weight, source, source_key) VALUES (?, ?, ?, 'worth', ?, 4, 'sheet', ?)");
    put.run(now - 60 * DAY, 'chat', 'club', 1, 'answer:first');
    put.run(now, 'person', 'peer', -1, 'answer:second');
    put.run(now, 'topic', 'outing', 0.75, 'answer:third');
    put.run(now, 'sender', 'digest', -1, 'answer:news');
    put.run(now, 'place', 'repo', 0.25, 'answer:news');
    const model = preferences(db);
    const subjects = { chat: 'club', person: 'peer', topics: ['outing'] };
    const post = model.estimate(subjects, now);
    expect(post.variance).toBeCloseTo(1 / (1 / PRIOR_VARIANCE + 10), 8);
    expect(post.mean).toBeCloseTo((2 - 4 + 3) * post.variance, 8);
    expect(post.effectiveN).toBeCloseTo(2.5);
    expect(post.top.map((r) => r.weight)).toEqual([4, 4, 2]);
    expect(model.estimate(subjects, now + 60 * DAY).effectiveN).toBeCloseTo(1.25);
    expect(model.estimate(subjects, now, 'urgency').effectiveN).toBe(0);
    const other = { place: 'repo', sender: 'digest' };
    expect(model.estimate(other, now).mean).toBeCloseTo(-3 / (1 / PRIOR_VARIANCE + 8));
    model.forget('topic:outing', true, now);
    expect(model.estimate(subjects, now).mean).toBeLessThan(0);
    model.forget('sender:digest', true, now);
    expect(model.estimate(other, now).mean).toBeGreaterThan(0);
    model.forget('answer:news', true, now);
    model.forget('sender:digest', false, now);
    expect(model.estimate(other, now).effectiveN).toBe(0);
  } finally {
    db.close();
  }
});

test('taps and foreground reads only affect timing, a reply replaces a dismissal, explicit answers outweigh passive events', () => {
  const { db } = new Store(':memory:', () => null);
  try {
    const model = preferences(db);
    const post = () => model.forMessage({ chat: 'room' }, false, now);
    const put = db.query("INSERT INTO notification (id, kind, conversation_id, message_id, sent_at, visible_at, tapped_at, dismissed_at) VALUES (?, 'message', 'room', ?, ?, ?, ?, ?)");
    put.run('read', 'one', now - HOUR, now, null, null);
    put.run('tap', 'two', now - HOUR, null, now, null);
    expect(post().worth.effectiveN).toBe(0);
    expect(post().timing.effectiveN).toBeGreaterThan(0);
    put.run('dismiss', 'three', now - HOUR, null, null, now);
    expect(post().worth.mean).toBeLessThan(0);
    db.query("UPDATE notification SET replied_at = ? WHERE id = 'dismiss'").run(now);
    expect(post().worth.mean).toBeGreaterThan(0);
    for (let i = 0; i < 100; i++) put.run('d' + i, 'msg' + i, now - HOUR, null, null, now);
    expect(post().worth.effectiveN).toBeCloseTo(0.25);
    db.query("INSERT INTO attn_answer (id, conversation_id, source, answer, at) VALUES ('correction','room','sheet','louder',?)").run(now);
    expect(post().worth.mean).toBeGreaterThan(0.35);
    expect(post().worth.top[0].source).toBe('sheet');
    db.exec('DELETE FROM notification');
    expect(post().timing.effectiveN).toBe(0);
    expect(post().worth.effectiveN).toBeCloseTo(1);
  } finally {
    db.close();
  }
});

test('an older chat vote imports once alongside a mirrored mark and survives clearing the activity log', async () => {
  const store = new Store(':memory:', () => null);
  const { db } = store;
  try {
    const acc = store.createAccount({ network: 'signal', label: 'Example', color: '#000', adapter: 'signal' });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'direct', participants: ['peer'] } });
    const put = db.query(`INSERT INTO triage (message_id, decision, reasons, decided_by, created_at, feedback, feedback_at)
      VALUES (?, 'quiet', '[]', 'model', ?, 'push', ?)`);
    const send = (nativeId: string) => store.ingest(acc, { t: 'message', live: true,
      message: { nativeId, conversation: 'room', author: 'peer', ts: now, body: 'Outing' } })[0]!;
    const first = send('first');
    const second = send('second');
    put.run(first, now, null);
    put.run(second, now, now);
    store.triageMark(second, { alert: false }, now);
    db.query("INSERT INTO attn_answer (id, message_id, source, answer, at) VALUES (?, ?, 'mark', 'alert_wrong', ?)").run('mk_a_' + second, second, now);
    db.exec('DELETE FROM evidence_pending');
    const model = preferences(db);
    await model.start(now);
    const rows = model.active(now);
    expect(rows.filter((r) => r.message_id === first && r.aspect === 'worth').reduce((n, r) => n + r.weight, 0)).toBeCloseTo(2);
    expect(rows.find((r) => r.message_id === first)?.at).toBe(0);
    const marked = rows.filter((r) => r.message_id === second);
    expect(marked.every((r) => r.aspect === 'urgency' && r.value < 0)).toBe(true);
    expect(marked.reduce((n, r) => n + r.weight, 0)).toBeCloseTo(4);
    const activity = new ActivityStore(store);
    activity.setSettings({ enabled: true }, now);
    const id = activity.notification({ kind: 'message', messageId: first, conversationId: 'room' }, now)!;
    const tap = { id, event: 'tapped' as const, at: now, device: 'test' };
    expect(activity.events([tap, tap], now)).toBe(1);
    expect(store.raw("SELECT id FROM evidence WHERE source = 'tap'")).toHaveLength(1);
    activity.clear();
    expect(model.active(now)).toEqual(rows);
  } finally {
    db.close();
  }
});

test('old records backfill in pages once, changes while rolled back reconcile without reviving forgotten evidence', async () => {
  const dir = memTempDir('dither-evidence-');
  const open = () => new Store(join(dir, 'hub.sqlite'), () => null);
  let store = open();
  try {
    const { db } = store;
    const put = db.query("INSERT INTO attn_answer (id, conversation_id, answer, source, at) VALUES (?, ?, 'louder', 'sheet', ?)");
    for (let i = 0; i < 150; i++) put.run('a' + i, 'c' + i, now);
    db.query("INSERT INTO notification (id, kind, conversation_id, message_id, sent_at, tapped_at) VALUES ('n', 'message', 'c0', 'm', ?, ?)").run(now - HOUR, now);
    db.exec('DELETE FROM evidence_pending');
    const model = preferences(db);
    await model.start(now);
    expect(model.active(now)).toHaveLength(301);
    db.exec("DELETE FROM meta WHERE key LIKE 'evidence:%'");
    await model.start(now);
    expect(store.raw('SELECT id FROM evidence')).toHaveLength(301);
    model.forget('chat:c0', true, now);
    expect(model.estimate({ chat: 'c0' }, now).effectiveN).toBe(0);
    expect(store.raw("SELECT id FROM evidence WHERE subject_id = 'c0' AND revoked_at = ?", now)).toHaveLength(3);
    db.close();
    store = open();
    // Only previous-release writes. Triggers must survive without any new code running.
    store.db.exec("UPDATE attn_answer SET answer = 'quieter' WHERE id IN ('a0', 'a1'); DELETE FROM attn_answer WHERE id = 'a2'");
    store.db.close();
    store = open();
    const upgraded = preferences(store.db);
    await upgraded.start(now);
    expect(upgraded.estimate({ chat: 'c0' }, now).effectiveN).toBe(0);
    expect(upgraded.estimate({ chat: 'c1' }, now).mean).toBeLessThan(0);
    expect(upgraded.estimate({ chat: 'c2' }, now).effectiveN).toBe(0);
    expect(store.raw('SELECT id FROM evidence')).toHaveLength(301);
    expect(store.raw('SELECT * FROM evidence_pending')).toHaveLength(0);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a quiet, uncertain chat gets one question without a notification. Delivery, Why and calibration share corrections and undo', async () => {
  const store = new Store(':memory:', () => null);
  const { db } = store;
  const triage = new Triage(store);
  const loud = new LoudLearner(store);
  triage.loud = loud;
  triage.momentOf = () => ({ desk: false, sinceSound: null });
  triage.judge = async () => 0.01;
  try {
    const a = store.createAccount({ network: 'discord', label: 'Example', color: '#000', adapter: 'discord' });
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
    const acc = store.account(a.id)!;
    const seed = db.query("INSERT INTO attn_answer (id, conversation_id, answer, source, at) VALUES (?, 'elsewhere', 'worth', 'sheet', ?)");
    for (let i = 0; i < FITTED_AT; i++) seed.run('seed' + i, now - DAY);
    const make = async (room: string, at: number) => {
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: room, name: room, shape: 'channel' } });
      const id = store.ingest(acc, { t: 'message', live: true, message: { nativeId: room, author: 'peer-' + room, conversation: room, body: 'Weekend outing', ts: at } })[0]!;
      const d = (await triage.decide(id, at))!;
      store.setTriage(id, d, d.facts);
      db.query('UPDATE triage SET created_at = ? WHERE message_id = ?').run(at, id);
      expect(d.loud!.loudness).toBeLessThan(30);
      return { id, d, cid: d.facts!.conversation };
    };
    const quiet = await make('quiet', now - 6 * HOUR);
    const familiar = await make('recent', now - 4 * HOUR);
    db.query("INSERT INTO attn_answer (id, conversation_id, answer, source, at) VALUES ('known', ?, 'quieter', 'sheet', ?)").run(familiar.cid, now - 8 * HOUR);
    const prefs = { ...loud.prefs(), ask: 'often' as const };
    loud.feed.fill(prefs, now, true);
    loud.feed.fill(prefs, now, true);
    const items = loud.feed.view(prefs, now).items;
    expect(items.map((r) => r.messageId)).toEqual([quiet.id]);
    const card = items[0];
    const before = loud.preview(quiet.id, now)!;
    expect(before.loud.shadowVal).toEqual(quiet.d.loud!.shadowVal);
    expect(before.loud.reasons).toEqual(quiet.d.loud!.reasons);
    const result = loud.feedAnswer(card.id, 'sound', now);
    expect(result.before).toEqual(card.p);
    const after = loud.preview(quiet.id, now)!;
    expect(after.pref.worth.variance).toBeLessThan(before.pref.worth.variance);
    expect(after.pref.urgency.variance).toBeLessThan(before.pref.urgency.variance);
    expect(after.loud.messageValue!.worth).toBeGreaterThan(before.loud.messageValue!.worth);
    expect(after.loud.reasons.some((r) => r.text.includes('(feed)'))).toBe(true);
    expect(loud.affinity({ conv: quiet.cid }, now)).toBeGreaterThan(0);
    expect((await triage.decide(quiet.id, now))!.value!.worth).toBeGreaterThan(quiet.d.value!.worth);
    expect(result.after).toEqual(loud.feed.afterOf(loud.feed.get(card.id)!, now)!);
    const pending = loud.forgetAsync('answer:' + result.answerId, true, now);
    expect(loud.preview(quiet.id, now)!.loud).toEqual(before.loud);
    expect(loud.feed.afterOf(loud.feed.get(card.id)!, now)).toEqual(result.before);
    expect(loud.affinity({ conv: quiet.cid }, now)).toBe(0);
    expect((await triage.decide(quiet.id, now))!.value!.worth).toBe(quiet.d.value!.worth);
    await pending;
    loud.forget('answer:' + result.answerId, false, now);
    loud.feedSettle(card.id, 'undo', now);
    expect(loud.preview(quiet.id, now)!.loud).toEqual(before.loud);
    expect(store.raw('SELECT id FROM notification')).toHaveLength(0);
  } finally {
    loud.stop();
    db.close();
  }
});

function chatWorld() {
  const store = new Store(':memory:', () => null);
  const { db } = store;
  const a = store.createAccount({ network: 'discord', label: 'Example', color: '#000', adapter: 'discord' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  const account = store.account(a.id)!;
  const triage = new Triage(store);
  const loud = new LoudLearner(store);
  triage.loud = loud;
  triage.momentOf = () => ({ desk: false, sinceSound: null });
  loud.mark = (id, marks, at) => store.triageMark(id, marks, at);
  const make = async (room: string, direct = true, at = now) => {
    const author = 'peer-' + room;
    store.ingest(account, { t: 'identity', identity: { nativeId: author, displayName: room, contact: true } });
    store.ingest(account, { t: 'conversation', conversation: { nativeId: room, name: room,
      shape: direct ? 'direct' : 'channel', participants: ['me', author] } });
    const id = store.ingest(account, { t: 'message', live: true, message: {
      nativeId: room, author, conversation: room, body: 'Weekend outing', ts: at,
    } })[0]!;
    triage.judge = async () => direct ? 0.3 : 0.01;
    const d = (await triage.decide(id, at))!;
    store.setTriage(id, d, d.facts);
    db.query('UPDATE triage SET created_at = ? WHERE message_id = ?').run(at, id);
    const identity = store.one<{ id: string }>('SELECT id FROM identity WHERE native_id = ?', author)!.id;
    return { id, cid: d.facts!.conversation, person: d.facts!.author!, identity, d };
  };
  const model = preferences(db);
  return { store, db, triage, loud, account, make, model, [Symbol.dispose]() { loud.stop(); db.close(); } };
}

for (const scenario of ['thumb down', 'step down', 'could wait ten minutes', 'feed show']) {
  test(`a Sound gets quieter after ${scenario}, in delivery and calibration`, async () => {
    using w = chatWorld();
    const { id, cid, d } = await w.make('room');
    expect(d.decision).toBe('push');
    w.db.query(`INSERT INTO notification (id, kind, message_id, conversation_id, sent_at, accepted, alert)
      VALUES ('n', 'message', ?, ?, ?, 1, 1)`).run(id, cid, now);
    const { loud, triage } = w;
    const card = loud.feed.place(id, 'card', now)!;
    const predict = () => loud.feed.afterOf(loud.feed.get(card)!, now)![0];
    const before = predict();
    if (scenario === 'thumb down') loud.vote(id, 'down', now);
    if (scenario === 'step down') loud.answer({ messageId: id, source: 'notification', original: 'sound', answer: 'regular' }, now);
    if (scenario === 'could wait ten minutes') {
      const { answerId } = loud.answer({ messageId: id, answer: 'quieter', source: 'sheet' }, now);
      await loud.why({ answerId, reason: 'could_wait', wait: '10min' }, now);
    }
    if (scenario === 'feed show') loud.feedAnswer(card, 'show', now);
    const after = (await triage.decide(id, now))!;
    expect(after.value!.urgency[0]).toBeLessThan(d.value!.urgency[0]);
    expect(after.value!.worth).toBeLessThanOrEqual(d.value!.worth);
    expect(after.loud!.loudness).toBeLessThan(d.loud!.loudness);
    expect(loud.preview(id, now)!.loud.loudness).toBe(after.loud!.loudness);
    expect(predict()).toBeLessThan(before);
    expect(triage.marked(now).convs.has(cid)).toBe(false);
  });
}

test('one observation per message across selected parts, two attempts, and an explicit correction after a reply', async () => {
  using w = chatWorld();
  const { id, cid } = await w.make('room');
  const put = w.db.query(`INSERT INTO notification (id, kind, message_id, conversation_id, sent_at, dismissed_at, visible_at)
    VALUES (?, 'message', ?, ?, ?, ?, ?)`);
  put.run('a', id, cid, now, now, null);
  const pref = () => w.loud.preview(id, now)!.pref;
  const dismissal = pref().worth.mean;
  expect(dismissal).toBeLessThan(0);
  put.run('b', id, cid, now, null, now);
  w.db.query('UPDATE notification SET visible_at = ?').run(now);
  expect(pref().worth.mean).toBe(dismissal);
  expect(pref().timing.effectiveN).toBeCloseTo(0.05 / 4);
  w.db.query('UPDATE notification SET replied_at = ?').run(now);
  expect(pref().worth.effectiveN).toBeCloseTo(0.25 / 4);
  const { answerId } = w.loud.answer({ messageId: id, answer: 'louder', source: 'sheet' }, now);
  expect(pref().worth.effectiveN).toBeCloseTo(1);
  expect(pref().timing.effectiveN).toBeCloseTo(0.05 / 4);
  w.db.query("UPDATE attn_answer SET answer = 'sound', source = 'feed', parts = ? WHERE id = ?")
    .run(JSON.stringify(['person', 'chat', 'topic']), answerId);
  expect(pref().worth.effectiveN).toBeCloseTo(1);
  expect(w.model.active(now).filter((r) => r.aspect === 'worth').map((r) => r.subject_kind).sort()).toEqual(['chat', 'person', 'topic', 'topic']);
});

test('a newer independent mark displaces a plain Why answer, even when both were mirrored', async () => {
  using w = chatWorld();
  const { id } = await w.make('room');
  w.loud.answer({ messageId: id, answer: 'louder', source: 'sheet' }, now);
  expect(w.loud.preview(id, now)!.pref.worth.effectiveN).toBeCloseTo(1);
  const marks = { alert: false, less: true };
  w.store.triageMark(id, marks, now + 1);
  expect(w.model.active(now + 1).some((r) => r.source === 'mark' && r.value < 0)).toBe(true);
  w.loud.fromMark(id, marks, now + 1);
  expect(w.loud.preview(id, now + 1)!.pref.worth.mean).toBeLessThan(0);
  expect(w.loud.preview(id, now + 1)!.pref.urgency.mean).toBeLessThan(0);
  expect(w.model.active(now + 1).every((r) => r.source === 'mark')).toBe(true);
});

test('merge, split and Forget follow the author of each message in Why, delivery and DM hindsight', async () => {
  using w = chatWorld();
  const a = await w.make('first');
  const b = await w.make('second');
  const { store, loud, model, triage } = w;
  const answer = (id: string) => loud.answer({ messageId: id, source: 'sheet', answer: 'louder', scope: 'person' }, now);
  answer(a.id);
  expect(loud.preview(b.id, now)!.pref.worth.mean).toBe(0);
  store.mergePersons(b.person, a.person);
  expect(loud.preview(b.id, now)!.pref.worth.effectiveN).toBeCloseTo(1);
  answer(b.id);
  const check = async (n: number) => {
    const why = loud.preview(a.id, now)!;
    expect(why.pref.worth.effectiveN).toBeCloseTo(n);
    expect((await triage.decide(a.id, now))!.value!.preference).toBe(why.loud.messageValue!.preference);
    expect(new Hindsight(w.db).posteriorFor(a.cid, null, now).n).toBeCloseTo(n);
  };
  await check(2);
  model.forget('author:' + b.person, true, now);
  await check(0);
  const separate = store.splitIdentity(a.identity)!;
  await check(0);
  model.forget('author:' + separate, false, now);
  await check(1);
  expect(loud.preview(b.id, now)!.pref.worth.mean).toBe(0);
  model.forget('author:' + separate, true, now);
  model.forget('author:' + b.person, false, now);
  store.mergePersons(b.person, separate);
  await check(0);
});

test('activation and expiration invalidate marked and estimates exactly at the boundary', () => {
  using w = chatWorld();
  w.db.query(`INSERT INTO attn_answer(id, conversation_id, answer, source, at, until)
    VALUES ('later','room','louder','sheet',?,?)`).run(now + 1, now + 2);
  for (const [at, active] of [[now, false], [now + 1, true], [now + 2, false]] as const) {
    expect(w.triage.marked(at).convs.has('room')).toBe(active);
    expect(w.model.estimate({ chat: 'room' }, at).mean > 0).toBe(active);
    expect(w.loud.signals(at)).toBe(+active);
  }
});

test('a short visit cannot pull a muted chat up to the bounce target', async () => {
  using w = chatWorld();
  const { cid } = await w.make('muted', false);
  w.db.query("INSERT INTO notify_rule VALUES ('rule','conversation',?,'none',?)").run(cid, now);
  const worth = () => new Hindsight(w.db).behavioralEstimate(cid, null, now).mean;
  const before = worth();
  const visit = w.db.query(`INSERT INTO visit(id, device, view, conversation_id, start_at, end_at, active, source, updated_at)
    VALUES (?, 'device', 'conversation', ?, ?, ?, 10, 'notification', ?)`);
  for (let i = 1; i <= 4; i++) visit.run('v' + i, cid, now - i * HOUR, now - i * HOUR + 10_000, now);
  expect(worth()).toBeLessThanOrEqual(before);
});

test('timing from any sound also applies at the desk, with an additive desk adjustment and readable labels', () => {
  using w = chatWorld();
  const put = w.db.query(`INSERT INTO evidence(at, subject_kind, subject_id, aspect, value, weight, source)
    VALUES (?, 'place', ?, 'timing', ?, 4, 'sheet')`);
  put.run(now, 'moment:all', 0.5);
  put.run(now, 'moment:desk', 0.25);
  const h = new Hindsight(w.db, [], () => now);
  const general = w.model.forMessage({}, false, now).timing.mean;
  const desk = w.model.forMessage({}, true, now).timing.mean;
  expect(general).toBeGreaterThan(0);
  expect(h.priceParams.switchLog + h.priceParams.deskSwitchLog).toBeCloseTo(desk);
  expect(desk).toBeCloseTo(general + w.model.estimate({ place: 'moment:desk' }, now, 'timing').mean);
  const labels = w.model.learned(null, now).map((x) => x.text);
  expect(labels).toEqual(['Any sound: interrupt less', 'At a computer: interrupt less']);
  w.model.forget('moment|desk', true, now);
  expect(w.model.forMessage({}, true, now).timing.mean).toBe(general);
});

test('combined decayed weight determines the top contributor and its weighted target', () => {
  using w = chatWorld();
  const put = w.db.query(`INSERT INTO evidence(at, subject_kind, subject_id, aspect, value, weight, source)
    VALUES (?, 'chat', 'room', 'worth', ?, ?, ?)`);
  put.run(now, 1, 4, 'sheet');
  put.run(now - 60 * DAY, -1, 4, 'sheet');
  put.run(now, -1, 5, 'vote');
  const top = w.model.estimate({ chat: 'room' }, now).top;
  expect(top.map((r) => r.weight)).toEqual([6, 5]);
  expect(top[0].value).toBeCloseTo(1 / 3);
});

test('author Forget includes sender aliases and a re-allow survives stale legacy settings on restart', () => {
  const dir = memTempDir('preference-allow-');
  const open = () => new Store(join(dir, 'hub.sqlite'), () => null);
  let s = open();
  try {
    const key = 'author:peer';
    s.setMetaValue('attn_model', { rejected: [key] });
    s.setMetaValue('triage_policy', { rejected: [key] });
    s.db.exec("DELETE FROM meta WHERE key = 'evidence:legacy-rejections'");
    s.db.query(`INSERT INTO evidence(at, subject_kind, subject_id, aspect, value, weight, source)
      VALUES (?, 'sender', 'peer', 'worth', 1, 4, 'sheet')`).run(now);
    s.db.close();
    s = open();
    const worth = () => preferences(s.db).estimate({ sender: 'peer' }, now).mean;
    expect(worth()).toBe(0);
    preferences(s.db).forget(key, false, now);
    expect(worth()).toBeGreaterThan(0);
    s.db.close();
    s = open();
    expect(worth()).toBeGreaterThan(0);
  } finally {
    s.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only snapshots with queued work or pre-evidence schema remain usable for hindsight', async () => {
  const dir = memTempDir('preference-snapshot-');
  const file = join(dir, 'hub.sqlite');
  try {
    const { db } = new Store(file, () => null);
    db.query("INSERT INTO attn_answer(id, conversation_id, answer, source, at) VALUES ('a','room','louder','sheet',?)").run(now);
    db.close();
    for (const legacy of [false, true]) {
      if (legacy) {
        const old = new Database(file);
        old.exec('DROP TABLE evidence; DROP TABLE evidence_rejection; DROP TABLE evidence_pending');
        old.close();
      }
      const snapshot = new Database(file, { readonly: true });
      try {
        const h = new Hindsight(snapshot);
        await preferences(snapshot).start(now);
        expect(h.worthDetail('room', null, now).ratings).toBe(0);
        expect(h.posteriorFor('room', null, now).n).toBe(0);
      } finally {
        snapshot.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fitQuiet(w: ReturnType<typeof chatWorld>) {
  const seed = w.db.query("INSERT INTO attn_answer (id, conversation_id, answer, source, at) VALUES (?, 'elsewhere', 'worth', 'sheet', ?)");
  for (let i = 0; i < FITTED_AT; i++) seed.run('seed' + i, now - DAY);
  const prefs = { ...w.loud.prefs(), ask: 'often' as const };
  const feed = w.loud.feed;
  return () => {
    feed.fill(prefs, now, true);
    return feed.view(prefs, now).items.map((x) => x.messageId);
  };
}

test('the quiet pool limits settled messages and skips forgotten chats and authors', async () => {
  using w = chatWorld();
  const sample = fitQuiet(w);
  const eligible = await w.make('eligible', false, now - 7 * HOUR);
  const forgotten = await w.make('forgotten', false, now - 5 * HOUR);
  const ignored = await w.make('ignored', false, now - 4 * HOUR);
  w.model.forget('want|conv:' + forgotten.cid, true, now);
  w.model.forget('author:' + ignored.person, true, now);
  w.db.transaction(() => {
    const put = w.db.query(`INSERT INTO triage(message_id, decision, reasons, decided_by, facts, loud, created_at)
      VALUES (?, 'drop', '[]', 'model', '{}', 10, ?)`);
    for (let i = 0; i < 401; i++) {
      const [id] = w.store.ingest(w.account, { t: 'message', live: true, message: {
        nativeId: 'new' + i, author: 'peer-eligible', conversation: 'eligible', body: 'New', ts: now - i,
      } });
      put.run(id, now - i);
      const ts = now - 4 * HOUR - i;
      const [settled] = w.store.ingest(w.account, { t: 'message', live: true, message: {
        nativeId: 'old' + i, author: 'peer-forgotten', conversation: 'forgotten', body: 'Settled', ts,
      } });
      put.run(settled, ts);
    }
  })();
  expect(sample()).toEqual([eligible.id]);
  expect(w.store.raw('SELECT * FROM notification')).toEqual([]);
});

for (const reason of ['mute', 'native mute', 'ignore', 'block', 'request', 'archive', 'feed', 'self', 'self person', 'watched', 'deleted', 'answered', 'forgotten']) {
  test(`quiet cards respect ${reason} on draw and after selection, including pending counts`, async () => {
    using w = chatWorld();
    const sample = fitQuiet(w);
    const at = now - 4 * HOUR;
    const { id, cid, identity } = await w.make('quiet', false, at);
    const { db, account, loud } = w;
    const change = () => {
      switch (reason) {
        case 'mute': db.query("INSERT INTO notify_rule VALUES ('rule', 'conversation', ?, 'none', ?)").run(cid, now); break;
        case 'native mute': db.query('UPDATE vantage SET native_mute = ? WHERE target_id = ?').run(JSON.stringify({ muted: true }), cid); break;
        case 'ignore': db.query('INSERT INTO person_ignore VALUES (?, ?)').run(account.id, identity); break;
        case 'block': db.query("INSERT INTO person_link VALUES (?, ?, 'blocked', ?)").run(account.id, identity, now); break;
        case 'request': db.query(`INSERT INTO add_request(id, account_id, native_id, kind, target_kind, target_id, ts, answers)
          VALUES ('request', ?, 'request', 'message', 'conversation', ?, ?, '[]')`).run(account.id, cid, now); break;
        case 'archive': db.query('UPDATE conversation SET archived = 1 WHERE id = ?').run(cid); break;
        case 'feed': db.query("UPDATE conversation SET variant = 'feed' WHERE id = ?").run(cid); break;
        case 'self person': db.query('UPDATE identity SET person_id = (SELECT id FROM person WHERE is_self = 1) WHERE id = ?').run(identity); break;
        case 'self': db.query("UPDATE conversation SET shape = 'self' WHERE id = ?").run(cid); break;
        case 'watched': db.query(`INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, source, updated_at)
          VALUES ('watch','device','conversation',?,?,?,'inbox',?)`).run(cid, at - 1, at, now); break;
        case 'deleted': db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(id); break;
        case 'answered': loud.answer({ messageId: id, answer: 'louder', source: 'sheet' }, now); break;
        case 'forgotten': w.model.forget('chat:' + cid, true, now); break;
      }
    };
    expect(sample()).toEqual([id]);
    expect(loud.feed.pendingCount(now)).toBe(1);
    change();
    expect(loud.feed.pendingCount(now)).toBe(0);
    expect(sample()).toEqual([]);
    db.exec('DELETE FROM cal_item');
    expect(sample()).toEqual([]);
  });
}

test('Louder today and an upward move to Silent both raise urgency', async () => {
  using w = chatWorld();
  const { id } = await w.make('room');
  const { answerId } = w.loud.answer({ messageId: id, answer: 'louder', source: 'sheet' }, now);
  await w.loud.why({ answerId, reason: 'time_sensitive', wait: 'today' }, now);
  const target = () => w.loud.preview(id, now)!.pref.urgency.top[0].value;
  expect(target()).toBeCloseTo(0.4);
  w.db.query("UPDATE attn_answer SET source = 'notification', answer = 'silent', band = 'inbox', reason = NULL WHERE id = ?").run(answerId);
  expect(target()).toBeCloseTo(0.4);
});

test('a Sound downvote cannot undo an earlier stronger correction or its dismissal', async () => {
  using w = chatWorld();
  const { id, cid, person } = await w.make('room');
  w.db.query(`INSERT INTO attn_answer(id, conversation_id, author, answer, source, at)
    VALUES ('prior', ?, ?, 'could_wait', 'sheet', ?)`).run(cid, person, now - 10);
  w.db.query(`INSERT INTO notification (id, kind, message_id, conversation_id, sent_at, accepted, alert, dismissed_at)
    VALUES ('n', 'message', ?, ?, ?, 1, 1, ?)`).run(id, cid, now - 1, now);
  const before = w.loud.preview(id, now)!;
  expect(before.pref.urgency.mean).toBeLessThan(-1.2);
  expect(before.pref.worth.mean).toBeLessThan(0);
  w.loud.vote(id, 'down', now);
  const after = w.loud.preview(id, now)!;
  expect(after.pref.urgency.mean).toBeCloseTo(before.pref.urgency.mean);
  expect(after.pref.worth).toEqual(before.pref.worth);
  expect(after.loud.loudness).toBeLessThanOrEqual(before.loud.loudness);
  expect(after.loud.messageValue!.urgency[0]).toBeLessThanOrEqual(before.loud.messageValue!.urgency[0]);
});

test('the reached attempt sets tap latency and a dismissal remains effective until the reply', () => {
  using w = chatWorld();
  const put = w.db.query(`INSERT INTO notification(id, kind, message_id, conversation_id, sent_at, accepted, tapped_at, dismissed_at, replied_at)
    VALUES (?, 'message', 'message', 'room', ?, ?, ?, ?, ?)`);
  put.run('failed', now - 12 * 60_000, 0, now, null, null);
  put.run('reached', now - 5_000, 1, now, now, now + 1);
  const post = (at: number) => w.model.forMessage({ chat: 'room' }, false, at);
  expect(post(now + 1).worth.mean).toBeGreaterThan(0);
  expect(post(now).timing.top[0].value).toBe(-0.15);
  expect(post(now).worth.top[0].source).toBe('dismiss');
  expect(post(now).worth.mean).toBeLessThan(0);
  expect(post(now - 1).worth.effectiveN).toBe(0);
});

test('a legacy delayed mirror shares the original answer’s precision, Forget and expiration', async () => {
  using w = chatWorld();
  const { id, cid } = await w.make('room');
  const { answerId } = w.loud.answer({ messageId: id, source: 'sheet', answer: 'louder' }, now);
  w.db.query('UPDATE attn_answer SET until = ? WHERE id = ?').run(now + 10, answerId);
  w.db.query('UPDATE triage SET marked_at = ? WHERE message_id = ?').run(now + 1, id);
  w.db.exec("DELETE FROM evidence; DELETE FROM evidence_pending; DELETE FROM meta WHERE key LIKE 'evidence:%'");
  await w.model.start(now + 1);
  const check = (at: number, active: boolean) => {
    expect(w.loud.preview(id, at)!.pref.worth.effectiveN).toBeCloseTo(+active);
    expect(w.triage.marked(at).convs.has(cid)).toBe(active);
  };
  check(now + 1, true);
  w.model.forget('answer:' + answerId, true, now + 2);
  check(now + 2, false);
  w.model.forget('answer:' + answerId, false, now + 3);
  check(now + 3, true);
  check(now + 10, false);
  w.store.triageMark(id, { alert: true }, now + HOUR);
  expect(w.model.active(now + HOUR).some((r) => r.source === 'mark')).toBe(true);
});

for (const louder of [true, false]) {
  test(`a partial mark replaces and clears a mirrored ${louder ? 'Louder' : 'Quieter'}`, async () => {
    using w = chatWorld();
    const { id } = await w.make('room');
    w.loud.answer({ messageId: id, source: 'sheet', answer: louder ? 'louder' : 'quieter' }, now);
    const apply = (marks: { alert?: boolean | null; less?: boolean }) => {
      w.store.triageMark(id, marks, now + 1);
      w.loud.fromMark(id, marks, now + 1);
      return w.store.one('SELECT alert_mark, less_mark FROM triage WHERE message_id = ?', id);
    };
    expect(apply(louder ? { less: true } : { alert: true })).toEqual(louder
      ? { alert_mark: null, less_mark: 1 } : { alert_mark: 1, less_mark: null });
    const rows = w.model.active(now + 1);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.source === 'mark' && (louder ? r.value < 0 : r.value > 0))).toBe(true);
    expect(apply(louder ? { less: false } : { alert: null })).toEqual({ alert_mark: null, less_mark: null });
    expect(w.model.active(now + 1)).toEqual([]);
  });
}

test('unlinked identities retain their own answers, DM ratings and Forget rules through promotion, linking and undo', async () => {
  using w = chatWorld();
  const a = await w.make('first'), b = await w.make('second');
  const { store, db, loud, model } = w;
  db.query('UPDATE identity SET person_id = NULL WHERE id IN (?, ?)').run(a.identity, b.identity);
  const snap = store.snapshotPersonsForMerge([a.identity, b.identity]);
  for (const x of [a, b]) {
    loud.answer({ messageId: x.id, source: 'sheet', answer: 'louder', scope: 'person' }, now);
    new Hindsight(db).rateConversation(x.cid, x.identity, 'more', now);
  }
  const count = (id: string) => model.active(now).filter((r) => r.subject_id === id && r.aspect === 'worth').length;
  expect(count(a.identity)).toBe(2);
  model.forget('author:' + a.identity, true, now);
  const into = store.ensurePerson(a.identity);
  expect(model.isRejected('person', into)).toBe(true);
  expect(model.isRejected('person', a.identity)).toBe(false);
  model.forget('author:' + into, false, now);
  expect(count(into)).toBe(2);
  store.ingest(w.account, { t: 'identity', identity: { nativeId: 'peer-second', sameAs: 'peer-first' } });
  expect(count(into)).toBe(4);
  model.forget('author:' + into, true, now);
  store.restoreMergeSnapshot(snap, [into], [into]);
  expect(model.isRejected('person', into)).toBe(false);
  for (const x of [a, b]) {
    expect(model.isRejected('person', x.identity)).toBe(true);
    expect(store.one('SELECT person_key FROM session_feedback WHERE conversation_id = ?', x.cid)).toEqual({ person_key: x.identity });
    expect(count(x.identity)).toBe(0);
    model.forget('author:' + x.identity, false, now);
    expect(count(x.identity)).toBe(2);
  }
});

test('a withdrawn copy cannot overwrite active session evidence on split and re-merge', async () => {
  using w = chatWorld();
  const a = await w.make('first'), b = await w.make('second');
  new Hindsight(w.db).rateConversation(a.cid, a.person, 'more', now);
  w.store.mergePersons(b.person, a.person);
  const split = w.store.splitIdentity(a.identity)!;
  expect(w.model.estimate({ person: split }, now).mean).toBeGreaterThan(0);
  w.store.mergePersons(b.person, split);
  expect(w.model.estimate({ person: b.person }, now).mean).toBeGreaterThan(0);
  expect(w.model.active(now).filter((r) => r.subject_kind === 'person')).toHaveLength(1);
});

test('six minutes reading a muted channel cannot raise worth by weakening the prior against an explicit rating', async () => {
  using w = chatWorld();
  const { cid } = await w.make('muted', false, now - HOUR);
  w.db.query("INSERT INTO notify_rule VALUES ('rule','conversation',?,'none',?)").run(cid, now - DAY);
  for (let i = 1; i <= 25; i++) w.store.ingest(w.account, { t: 'message', live: true, message: {
    nativeId: 'post' + i, author: 'peer-muted', conversation: 'muted', body: 'Update', ts: now - HOUR + i,
  } });
  new Hindsight(w.db).rateConversation(cid, null, 'more', now);
  const worth = () => new Hindsight(w.db).worthDetail(cid, null, now).multiplier;
  const before = worth();
  expect(before).toBeLessThan(1);
  w.db.query(`INSERT INTO visit(id, device, view, conversation_id, start_at, end_at, active, source, updated_at)
    VALUES ('visit', 'device', 'conversation', ?, ?, ?, 360, 'inbox', ?)`).run(cid, now - 360_000, now, now);
  expect(worth()).toBeLessThanOrEqual(before);
});

for (const change of ['archive', 'forget', 'other answer', 'self', 'other mark']) {
  test(`returning quiet cards exempt their own answer and mirror but recheck ${change}`, async () => {
    using w = chatWorld();
    const sample = fitQuiet(w);
    const { id, cid, identity } = await w.make('quiet', false, now - 4 * HOUR);
    expect(sample()).toEqual([id]);
    const { loud, db } = w;
    const feed = loud.feed;
    const prefs = { ...loud.prefs(), ask: 'often' as const };
    const card = feed.view(prefs, now).items[0];
    loud.feedAnswer(card.id, 'sound', now);
    const later = now + DAY;
    expect(feed.pendingCount(later)).toBe(1);
    expect(feed.view(prefs, later).items[0]?.kind).toBe('past');
    if (change === 'archive') db.query('UPDATE conversation SET archived = 1 WHERE id = ?').run(cid);
    if (change === 'forget') w.model.forget('chat:' + cid, true, later);
    if (change === 'other answer') loud.answer({ messageId: id, source: 'sheet', answer: 'quieter' }, later);
    if (change === 'self') db.query('UPDATE identity SET person_id = (SELECT id FROM person WHERE is_self = 1) WHERE id = ?').run(identity);
    if (change === 'other mark') w.store.triageMark(id, { alert: true }, later);
    if (change === 'archive') expect(feed.view(prefs, later).items).toEqual([]);
    expect(feed.pendingCount(later)).toBe(0);
    expect(feed.view(prefs, later).items).toEqual([]);
  });
}

test('deleting a chat account erases learned topic words inside the transaction', async () => {
  using w = chatWorld();
  const { id } = await w.make('gone', false, now);
  w.db.query("UPDATE message SET body = 'Juniper telescope' WHERE id = ?").run(id);
  const { answerId } = w.loud.answer({ messageId: id, source: 'sheet', answer: 'louder' }, now);
  await w.loud.why({ answerId, reason: 'topic_matters' }, now);
  expect(w.model.estimate({ topics: ['juniper'] }, now).effectiveN).toBeGreaterThan(0);
  w.store.deleteAccount(w.account.id);
  expect(w.model.estimate({ topics: ['juniper'] }, now).effectiveN).toBe(0);
  expect(w.db.query("SELECT 1 FROM evidence WHERE subject_kind = 'topic' AND subject_id = 'juniper'").get()).toBeNull();
});

test('promoting an unlinked identity preserves forgotten sender exclusions', async () => {
  using w = chatWorld();
  const { identity } = await w.make('sender-promo', false, now);
  w.db.query('UPDATE identity SET person_id = NULL WHERE id = ?').run(identity);
  w.db.query(`INSERT INTO evidence(source_key, at, subject_kind, subject_id, aspect, value, weight, source, ambient)
    VALUES ('answer:s1', ?, 'sender', ?, 'worth', 0.85, 4, 'answer:louder', 1)`).run(now, identity);
  w.model.forget('want|author:' + identity, true, now);
  expect(w.model.estimate({ sender: identity }, now).mean).toBe(0);
  const pid = w.store.ensurePerson(identity)!;
  expect(w.model.isRejected('person', pid)).toBe(true);
  expect(w.model.estimate({ sender: identity }, now).mean).toBe(0);
});

test('a rolled-back merge leaves in-memory Forget exclusions consistent with SQLite', async () => {
  using w = chatWorld();
  const a = await w.make('rb-a'), b = await w.make('rb-b');
  w.model.forget('author:' + a.person, true, now);
  expect(() => w.db.transaction(() => {
    w.model.movePerson(a.person, b.person);
    throw new Error('simulated abort');
  })()).toThrow('simulated abort');
  expect(w.model.isRejected('person', a.person)).toBe(true);
  expect(w.model.isRejected('person', b.person)).toBe(false);
});

test('late notification shown_at update recomputes outcome timing evidence', async () => {
  using w = chatWorld();
  const { id, cid } = await w.make('late-shown', true, now - 12 * 60_000);
  w.db.query(`INSERT INTO notification(id, kind, message_id, conversation_id, sent_at, accepted, visible_at)
    VALUES ('n_old', 'message', ?, ?, ?, 1, ?)`).run(id, cid, now - 12 * 60_000, now);
  w.db.query(`INSERT INTO notification(id, kind, message_id, conversation_id, sent_at, accepted, visible_at)
    VALUES ('n_new', 'message', ?, ?, ?, 0, ?)`).run(id, cid, now - 1_000, now);
  expect(w.model.forMessage({ chat: cid }, false, now).timing.mean).toBeGreaterThan(0);
  w.db.query("UPDATE notification SET shown_at = ? WHERE id = 'n_new'").run(now - 500);
  expect(w.model.forMessage({ chat: cid }, false, now).timing.mean).toBeLessThan(0);
});
