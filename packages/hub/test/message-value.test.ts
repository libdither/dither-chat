import { expect, test } from 'bun:test';
import { ALERT_PIN, Attention, PIN_FOR, type ScoreInput } from '../src/attention.ts';
import { Delivery } from '../src/delivery.ts';
import { ReplyMarks } from '../src/replymarks.ts';
import { ActionAttention, requestSummary } from '../src/sources/actions.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { inboxImportance, storedValue } from '../src/value.ts';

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
  const send = (nativeId: string, conversation: string, author: string, ts: number, extra: { replyTo?: string; threadRoot?: string } = {}) =>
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
  expect(attention.openReply(cid('room'), afternoon)).toEqual({ messageId: root, openAuthor: person, chance: 1 });
  const evaluate = async (id: string) => (await triage.decide(id, afternoon))!.value;
  expect(await evaluate(send('aside', 'room', 'bob', afternoon))).toMatchObject({ owed: 0, addressed: false });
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
