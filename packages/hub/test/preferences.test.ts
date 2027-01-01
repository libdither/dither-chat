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
    put.run(first, now, now);
    put.run(second, now, now);
    store.triageMark(second, { alert: false }, now);
    db.query("INSERT INTO attn_answer (id, message_id, source, answer, at) VALUES (?, ?, 'mark', 'alert_wrong', ?)").run('mk_a_' + second, second, now);
    db.exec('DELETE FROM evidence_pending');
    const model = preferences(db);
    await model.start(now);
    const rows = model.active(now);
    expect(rows.filter((r) => r.message_id === first && r.aspect === 'worth').reduce((n, r) => n + r.weight, 0)).toBeCloseTo(2);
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
