import { expect, test } from 'bun:test';
import { ALERT_PIN, Attention, PIN_FOR, type ScoreInput } from '../src/attention.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { loadWorld, Rebuild, seenAt } from '../src/rankhistory.ts';
import { Delivery } from '../src/delivery.ts';
import { ReplyMarks } from '../src/replymarks.ts';
import { ActionAttention, requestSummary } from '../src/sources/actions.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { inboxImportance, storedValue, type MessageValue } from '../src/value.ts';

const afternoon = new Date(2026, 4, 12, 14).getTime();
const minute = 60_000;

function world() {
  const store = new Store(':memory:', () => null);
  const a = store.createAccount({ network: 'matrix', label: 'Example', color: '#000', adapter: 'matrix' });
  store.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  const acc = store.account(a.id)!;
  store.ingest(acc, { t: 'identity', identity: { nativeId: 'alice', displayName: 'Alice', contact: true } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['me', 'peer'] } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'group',
    participants: ['me', 'alice', 'bob', ...Array.from({ length: 7 }, (_, i) => 'guest' + i)] } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'topic', shape: 'thread', parentConversation: 'room' } });
  const cid = (id: string) => store.one<{id: string}>('SELECT id FROM conversation WHERE native_id = ?', id)!.id;
  const triage = new Triage(store);
  const delivery = new Delivery(store, triage);
  const attention = new Attention(store, triage, () => afternoon);
  const send = (nativeId: string, conversation: string, author: string, ts: number, extra: { replyTo?: string; threadRoot?: string; mentionsSelf?: boolean } = {}) =>
    store.ingest(acc, { t: 'message', live: true, message: { nativeId, conversation, author, body: 'Hello', ts, ...extra } })[0]!;
  return { store, acc, cid, send, triage, attention, delivery, [Symbol.dispose]() { store.db.close(); } };
}

test('the same DM has the same value and age curve at 2 pm, at 11 pm, at a desk and during a sound burst', async () => {
  const cases = [[14, false, null], [23, false, null], [14, true, null], [14, false, minute]] as const;
  const decisions = [];
  for (const [hour, desk, sinceSound] of cases) {
    using w = world();
    const now = new Date(2026, 4, 12, hour).getTime();
    w.triage.momentOf = () => ({ desk, sinceSound });
    w.triage.judge = async () => 0.06;
    const id = w.send('line', 'dm', 'peer', now);
    const d = (await w.triage.decide(id, now))!;
    w.store.setTriage(id, d, d.facts);
    const value = storedValue(w.store.one<{ value_json: string }>('SELECT value_json FROM triage')!.value_json)!;
    expect(value).toEqual(d.value!);
    expect(value).toMatchObject({ addressed: true, confidence: 0.9, version: 1 });
    const ages = [0, 60 * minute, PIN_FOR].map((age) => inboxImportance(value, age));
    expect(ages[0]).toBeGreaterThan(ages[1]!);
    expect(ages[1]).toBeGreaterThan(ages[2]!);
    decisions.push({ value, ages, decision: d.decision });
  }
  expect(decisions.map((d) => d.decision)).toEqual(['push', 'quiet', 'quiet', 'quiet']);
  for (const d of decisions) {
    expect(d.value).toEqual(decisions[0]!.value);
    expect(d.ages).toEqual(decisions[0]!.ages);
  }
});

test('a group reply belongs to its author, quoted chain and attached thread', async () => {
  using w = world();
  const { attention, triage, store, send, cid } = w;
  const root = send('root', 'room', 'alice', afternoon - minute, { threadRoot: 'topic' });
  new ReplyMarks(store).setMessage(root, 'needs', { surface: 'message', now: afternoon });
  attention.rescoreAll();
  attention.sync([cid('room')]);
  triage.owedOf = (id, at) => attention.openReply(id, at);
  const person = store.one<{ person_id: string }>("SELECT person_id FROM identity WHERE native_id = 'alice'")!.person_id;
  expect(person).toBeTruthy();
  expect(attention.openReply(cid('room'), afternoon)).toMatchObject({ messageId: root, openAuthor: person, openTs: afternoon - minute, chance: 1 });
  const evaluate = async (id: string) => (await triage.decide(id, afternoon))!.value;
  expect(await evaluate(send('aside', 'room', 'bob', afternoon))).toMatchObject({ owed: 0, addressed: false });
  const mention = send('new-question', 'room', 'bob', afternoon, { mentionsSelf: true });
  store.db.query('UPDATE message SET body = ? WHERE id = ?').run('Ready?', mention);
  expect(await evaluate(mention)).toMatchObject({ owed: 0.35, addressed: true });
  expect(await evaluate(send('follow', 'room', 'alice', afternoon))).toMatchObject({ owed: 1, addressed: true });
  expect(await evaluate(send('quote', 'room', 'bob', afternoon, { replyTo: 'root' }))).toMatchObject({ owed: 1, addressed: true });
  expect(await evaluate(send('nested', 'room', 'bob', afternoon, { replyTo: 'quote' }))).toMatchObject({ owed: 1 });
  expect(await evaluate(send('thread', 'topic', 'bob', afternoon))).toMatchObject({ owed: 1 });
});

test('the Sound trigger survives a quieter preview and its own age drives live and shadow scoring', async () => {
  using w = world();
  const { attention, triage, delivery, store, cid, send } = w;
  const dm = cid('dm');
  const a = send('first', 'dm', 'peer', afternoon);
  const b = send('next', 'dm', 'peer', afternoon + minute);
  triage.judge = async () => 0.06;
  const d = (await triage.decide(a, afternoon))!;
  store.setTriage(a, d, d.facts);
  store.setTriage(b, { ...d, decision: 'quiet', value: { ...d.value!, worth: 0.1 } });
  let input: ScoreInput | undefined;
  attention.judge = { shadow(_id, x) { if (_id === dm) input = x; return 25; } };
  attention.rescoreAll();
  attention.sync([dm]);
  expect(attention.view(dm)?.shadow).toBe(25);
  delivery.plan(dm, a, 'push', true, afternoon);
  delivery.plan(dm, b, 'quiet', true, afternoon + minute);
  expect(delivery.state(dm)).toMatchObject({ message_id: b, band: 'quiet', alert_id: a });
  expect(store.one('SELECT alert_at FROM triage WHERE message_id = ?', a)).toEqual({ alert_at: afternoon });
  attention.rescoreAll(afternoon + 2 * minute);
  expect(attention.view(dm)?.score).toBeGreaterThan(ALERT_PIN);
  expect(attention.view(dm)?.shadow).toBe(25 + ALERT_PIN);
  expect(input?.importance).toBe(inboxImportance(d.value!, 2 * minute));
  attention.rescoreAll(afternoon + PIN_FOR + 1);
  expect(attention.view(dm)?.shadow).toBe(25);
  store.db.query("INSERT INTO notification (id, kind, conversation_id, sent_at, dismissed_at) VALUES ('swipe','message',?,?,?)")
    .run(dm, afternoon, afternoon + 1);
  attention.rescoreAll(afternoon + 2 * minute);
  expect(attention.view(dm)?.shadow).toBe(25);
  store.db.exec("DELETE FROM notification WHERE id = 'swipe'");
  store.markRead(dm, afternoon);
  attention.rescoreAll(afternoon + 2 * minute);
  expect(attention.view(dm)?.shadow).toBe(25);
});

test('action rows share the attention bootstrap, updates and removals', () => {
  using w = world();
  const { attention, store, acc } = w;
  const requests = new ActionAttention('requests', () => requestSummary(store));
  const approvals = [{ id: 'apv_chat:example', waiting: 2, unread: 2, lastAt: afternoon }];
  const approval = new ActionAttention('approval', () => approvals);
  attention.inbox.register({ id: 'requests', attention: requests });
  attention.inbox.register({ id: 'approvals', attention: approval });
  for (const [id, spam, other] of [['one', 0, 0], ['spam', 1, 0], ['other', 0, 1]] as const) {
    store.db.query(`INSERT INTO add_request(id,account_id,native_id,kind,ts,answers,spam,for_others)
      VALUES (?,?,?,'message',?,'[]',?,?)`).run(id, acc.id, id, afternoon, spam, other);
  }
  attention.rescoreAll();
  expect(attention.list()).toContainEqual(expect.objectContaining({ id: 'requests', score: 70, needs: true }));
  expect(attention.view('apv_chat:example')).toMatchObject({ kind: 'approval', score: 76 });
  store.db.query("UPDATE add_request SET resolved_at = ? WHERE id = 'one'").run(afternoon);
  requests.touch();
  approvals.pop();
  approval.touch();
  expect(attention.sync([])).toMatchObject([{ t: 'attention', items: [{ id: 'requests', score: 14, needs: false }], removed: ['apv_chat:example'] }]);
});

test('an edit during local inference invalidates the answer', async () => {
  using w = world();
  const id = w.send('edit', 'dm', 'peer', afternoon);
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<number>();
  w.triage.judge = async () => {
    started.resolve();
    return answer.promise;
  };
  const fast = (await w.triage.decide(id, afternoon, 'fast'))!;
  w.store.setTriage(id, fast, fast.facts);
  const pending = w.triage.decide(id, afternoon, { refine: new AbortController().signal });
  await started.promise;
  w.store.db.query('UPDATE message SET body = ? WHERE id = ?').run('Updated', id);
  answer.resolve(1);
  expect(await pending).toBeNull();
});

test('a later turn cannot make earlier chatter a debt when a judgment returns', async () => {
  using w = world();
  const { send, triage, store, attention, cid } = w;
  const id = send('aside', 'room', 'alice', afternoon);
  triage.owedOf = (chat, at) => attention.openReply(chat, at);
  triage.judge = async () => 0.2;
  const fast = (await triage.decide(id, afternoon, 'fast'))!;
  store.setTriage(id, fast, fast.facts);
  expect(fast.value).toMatchObject({ owed: 0, addressed: false });
  const next = send('later', 'room', 'alice', afternoon + minute);
  new ReplyMarks(store).setMessage(next, 'needs', { surface: 'message', now: afternoon + minute });
  attention.rescoreAll(afternoon + minute);
  attention.sync([cid('room')]);
  expect(attention.openReply(cid('room'), afternoon + minute)?.chance).toBe(1);
  const at = afternoon + 2 * minute;
  triage.momentOf = (now) => {
    expect(now).toBe(at);
    return { desk: false, sinceSound: null };
  };
  const refined = await triage.decide(id, at, { refine: new AbortController().signal });
  expect(refined?.value).toMatchObject({ confidence: 0.9, owed: 0, addressed: false });
});

test('deleting the newest Sound restores an earlier planned Sound and ignores skipped ratings', async () => {
  using w = world();
  const { send, triage, store, delivery, attention, cid } = w;
  const dm = cid('dm');
  const ids = ['first', 'skipped', 'last'].map((name, i) => send(name, 'dm', 'peer', afternoon + i * minute));
  for (const [i, id] of ids.entries()) {
    const at = afternoon + i * minute;
    const d = (await triage.decide(id, at))!;
    store.setTriage(id, { ...d, decision: 'push', reasons: ['attempt ' + i] }, d.facts);
    if (i !== 1) delivery.plan(dm, id, 'push', true, at);
  }
  expect(delivery.state(dm)?.alert_id).toBe(ids[2]);
  store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(ids[2]);
  attention.rescoreAll(afternoon + 3 * minute);
  attention.sync([dm]);
  expect(attention.view(dm)?.score).toBeGreaterThan(ALERT_PIN);
  expect(attention.view(dm)?.reasons.join(' ')).toContain('attempt 0');
  store.markRead(dm, afternoon);
  attention.rescoreAll(afternoon + 3 * minute);
  expect(attention.view(dm)?.score).toBeLessThan(ALERT_PIN);
});

test('a sliced rescore discards obsolete action updates and removals', async () => {
  using w = world();
  const approval = { id: 'apv_chat:example', waiting: 1, unread: 1, lastAt: afternoon };
  const rows = [approval];
  const source = new ActionAttention('approval', () => rows);
  w.attention.inbox.register({ id: 'approvals', attention: source });
  w.attention.rescoreAll();
  for (const remove of [false, true]) {
    if (remove) rows.pop();
    else approval.waiting = 3;
    source.touch();
    let changed = false;
    const events = await w.attention.rescoreAllSliced(afternoon, { budgetMs: 0, pause: async () => {
      if (changed || source.busy) return;
      changed = true;
      if (remove) rows.push(approval);
      approval.waiting = 0;
      approval.unread = 0;
      source.touch();
      expect(w.attention.sync([])).toMatchObject([{ t: 'attention', items: [{ id: approval.id, score: 14 }] }]);
    } });
    expect(changed).toBe(true);
    expect(events).toEqual([]);
  }
});

test('invalid or future message values fall back, and a nonfinite age cannot poison ranking', () => {
  const v: MessageValue = { version: 1, confidence: 0.5, owed: 0, addressed: false, worth: 1, urgency: [0, 0, 0, 1] };
  const valid = storedValue(v)!;
  expect(valid).toEqual(v);
  expect(inboxImportance(valid, NaN)).toBe(inboxImportance(valid, 0));
  for (const fields of [{ version: 2 }, { confidence: 2 }, { owed: -1 }, { addressed: 1 }, { worth: -1 },
    { urgency: [0, 1, 0, 1] }, { urgency: [0, 0, -1, 2] }, { urgency: [1] }]) {
    expect(storedValue(JSON.stringify({ ...v, ...fields }))).toBeNull();
  }
  expect(storedValue('{')).toBeNull();
});

for (const offset of [0, minute]) {
  test(`a batched question cannot make an earlier aside owed (gap ${offset})`, async () => {
    using w = world();
    const { send, store, attention, triage, cid } = w;
    const aside = send('aside', 'room', 'alice', afternoon);
    const question = send('question', 'room', 'alice', afternoon + offset, { mentionsSelf: true });
    new ReplyMarks(store).setMessage(question, 'needs', { surface: 'message', now: afternoon + offset });
    attention.rescoreAll(afternoon + offset);
    attention.sync([cid('room')]);
    triage.owedOf = (chat, at) => attention.openReply(chat, at);
    expect(triage.owedOf(cid('room'), afternoon + offset)).toMatchObject({ chance: 1, messageId: question });
    expect((await triage.decide(aside, afternoon + offset, 'fast'))?.value).toMatchObject({ owed: 0, addressed: false });
    expect((await triage.decide(question, afternoon + offset, 'fast'))?.value).toMatchObject({ owed: 1, addressed: true });
  });
}

test('refinement does not apply the learned author multiplier twice', async () => {
  using w = world();
  const { triage, store } = w;
  triage.loud = new LoudLearner(store);
  try {
    const id = w.send('check', 'dm', 'peer', afternoon);
    triage.judge = async () => 0.3;
    const f = triage.rulesFor(id)!.facts!;
    triage.loud.model.owed['author:' + f.author] = Math.log(3);
    const fast = (await triage.decide(id, afternoon, 'fast'))!;
    expect(fast.value?.owed).toBe(0.375);
    store.setTriage(id, fast, fast.facts);
    const refined = await triage.decide(id, afternoon + minute, { refine: new AbortController().signal });
    expect(refined?.value?.owed).toBe(fast.value!.owed);
    expect(refined?.loud?.parts?.owed).toBe(fast.loud!.parts!.owed);
  } finally {
    triage.loud.stop();
  }
});

test('deleting C and upgrading A keeps the newer unread Sound B pinned after reading A', async () => {
  using w = world();
  const { store, delivery, attention, cid, send, triage } = w;
  const dm = cid('dm');
  const ids = ['a', 'b', 'c'].map((id, i) => send(id, 'dm', 'peer', afternoon + i * minute));
  for (const [i, id] of ids.entries()) {
    const d = (await triage.decide(id, afternoon + i * minute))!;
    store.setTriage(id, { ...d, decision: i ? 'push' : 'quiet', reasons: ['planned ' + i] }, d.facts);
    delivery.plan(dm, id, i ? 'push' : 'quiet', true, afternoon + i * minute);
  }
  store.db.query('UPDATE message SET deleted = 1 WHERE id = ?').run(ids[2]);
  store.db.query("UPDATE triage SET decision = 'push' WHERE message_id = ?").run(ids[0]);
  delivery.plan(dm, ids[0], 'push', true, afternoon + 3 * minute);
  expect(delivery.state(dm)?.alert_id).toBe(ids[1]);
  store.markRead(dm, afternoon);
  attention.rescoreAll(afternoon + 3 * minute);
  attention.sync([dm]);
  expect(attention.view(dm)?.score).toBeGreaterThan(ALERT_PIN);
  expect(attention.view(dm)?.reasons.join(' ')).toContain('planned 1');
});

test('replay adds pushed history only when a drop becomes a tier, even for out-of-order answers', () => {
  using w = world();
  const { store, cid, send } = w;
  const dm = cid('dm');
  const ids = ['first', 'later'].map((name, i) => send(name, 'dm', 'peer', afternoon + i * minute));
  for (const [i, id] of ids.entries()) {
    store.setTriage(id, { decision: 'quiet', score: 1, reasons: [], decidedBy: 'rules' });
    store.db.query('UPDATE triage SET created_at = ?, initial_json = ? WHERE message_id = ?')
      .run(afternoon + i * minute, JSON.stringify({ level: 'drop', until: afternoon + (4 - i) * minute }), id);
  }
  const worldAt = loadWorld(store.db, () => null);
  worldAt.logStart = afternoon - 1;
  const samples: [number, string | undefined, string | null | undefined][] = [];
  const replay = new Rebuild(store.db, worldAt, [2, 3, 4, 5].map(i => afternoon + i * minute), (t, current) => {
    const row = seenAt(current, t).find(x => x.conv.id === dm)!;
    samples.push([row.input.state.pushed, row.input.state.lastPush?.id, row.input.pinged]);
  });
  while (!replay.step(Infinity)) {}
  expect(samples[0]).toEqual([0, undefined, null]);
  expect(samples[1]).toEqual([1, ids[1], 'a push']);
  expect(samples[2][0]).toBeCloseTo(2, 3);
  expect(samples[2][1]).toBe(ids[1]);
  expect(samples[3]).toEqual(samples[2]);
});

test('a Sound downgraded only for age still pins the chat within the pin window', async () => {
  using w = world();
  const { store, delivery, attention, cid, send, triage } = w;
  const dm = cid('dm');
  const older = afternoon - 60 * minute;
  const id = send('stale-sound', 'dm', 'peer', older);
  const d = (await triage.decide(id, afternoon))!;
  const decided = { ...d, decision: 'push' as const, reasons: ['Always alert'] };
  store.setTriage(id, decided, d.facts);
  attention.triaged(id, decided);
  delivery.plan(dm, id, 'quiet', true, afternoon, true, true);
  expect(delivery.state(dm)).toMatchObject({ band: 'quiet', alert_id: id });
  expect(store.one('SELECT alert_at FROM triage WHERE message_id = ?', id)).toEqual({ alert_at: afternoon });
  attention.rescoreAll(afternoon);
  attention.sync([dm]);
  expect(attention.view(dm)?.score).toBeGreaterThan(ALERT_PIN);
});
