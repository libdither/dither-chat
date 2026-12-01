/**
 * Conversation continuation (continuation.ts, docs/notifications.md "Still talking with you"): what came between your
 * turn and a message says whether it carries on your conversation, not the clock. And triage weighs it: an answer
 * hours later in a quiet channel shows; the same message after a busy stretch of other talk does not.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Continuations, continuationRecent, continuationScore, type ContinuationMessage } from '../src/continuation.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A conversation written step by step: `me`, `them`, each returning the facts at that message. */
function talk() {
  const c = new Continuations();
  let ts = 1_000_000_000_000;
  let n = 0;
  const say = (m: Partial<ContinuationMessage> & { after?: number }) => {
    ts += m.after ?? MIN;
    const id = m.id ?? `m${++n}`;
    return { id, facts: c.see({ id, author: m.author ?? null, ts, replyTo: m.replyTo ?? null, mine: !!m.mine, question: m.question, mentionsSelf: m.mentionsSelf }) };
  };
  return {
    c,
    me: (x: Partial<ContinuationMessage> & { after?: number } = {}) => say({ ...x, mine: true }),
    them: (author: string, x: Partial<ContinuationMessage> & { after?: number } = {}) => say({ ...x, author }),
    back: (ms: number) => (ts -= ms),
  };
}

describe('the exchange since your turn', () => {
  test('an answer hours later with nothing between, from the person you answered, carries on your conversation', () => {
    const t = talk();
    t.them('ann');
    t.me();
    const { facts } = t.them('ann', { after: 5 * HOUR + 35 * MIN });
    expect(facts).toMatchObject({ othersSince: 0, peopleSince: 0, interlocutor: true, myTurnReplied: true, afterLull: true });
    expect(continuationScore(facts!)).toBeGreaterThan(0.5);
    expect(continuationRecent(continuationScore(facts!))).toBeGreaterThan(0.9);
  });

  test('after a busy stretch of other talk, the same message does not', () => {
    const t = talk();
    t.them('ann');
    t.me();
    for (let i = 0; i < 20; i++) t.them(`p${i % 6}`);
    const { facts } = t.them('ann', { after: 10 * MIN });
    expect(facts).toMatchObject({ othersSince: 20, peopleSince: 6, interlocutor: true });
    expect(continuationScore(facts!)).toBeLessThan(0.15);
    expect(continuationRecent(continuationScore(facts!))).toBeLessThan(0.15);
  });

  test('a question of yours makes the next answer likelier; a reply to someone else makes it unlikely', () => {
    const asked = talk();
    asked.me({ question: true });
    const q = asked.them('bob', { after: 2 * HOUR }).facts!;
    const plain = talk();
    plain.me();
    const p = plain.them('bob', { after: 2 * HOUR }).facts!;
    expect(q.askedQuestion).toBe(true);
    expect(continuationScore(q)).toBeGreaterThan(continuationScore(p));

    const other = talk();
    other.them('cat', { id: 'x' });
    other.me();
    const r = other.them('bob', { replyTo: 'x' }).facts!;
    expect(r.replyElsewhere).toBe(true);
    expect(continuationScore(r)).toBeLessThan(continuationScore({ ...r, replyElsewhere: false }));
  });

  test('a reply to you is certain, and a reply into your chain makes its author someone you are talking with', () => {
    const t = talk();
    t.me({ id: 'mine' });
    const a = t.them('ann', { id: 'a', replyTo: 'mine' }).facts!;
    expect(a.replyToMe).toBe(true);
    expect(continuationScore(a)).toBe(1);
    const b = t.them('bob', { replyTo: 'a' }).facts!;
    expect(b).toMatchObject({ replyToMe: false, replyInChain: true, replyElsewhere: false });
    const b2 = t.them('bob').facts!;
    expect(b2.interlocutor).toBe(true);
  });

  test('your messages close together are one turn, and its question is the last one', () => {
    const t = talk();
    t.them('ann');
    t.me({ question: true });
    t.me({ question: false, after: 2 * MIN });
    const f = t.them('ann').facts!;
    expect(f.askedQuestion).toBe(false);
    expect(f.myTurnReplied).toBe(true);
    expect(f.othersSince).toBe(0);
  });

  test('history fetched late and messages past three days say nothing', () => {
    const t = talk();
    t.me();
    t.them('ann');
    t.back(30 * MIN);
    expect(t.them('old').facts).toBeNull();
    expect(t.them('ann', { after: 31 * MIN }).facts!.othersSince).toBe(1);
    expect(t.them('ann', { after: 3 * DAY }).facts).toBeNull();
  });

  test('nothing before your first message here', () => {
    const t = talk();
    expect(t.them('ann').facts).toBeNull();
  });
});

describe('triage weighs it', () => {
  let store: Store;
  let triage: Triage;
  let d: AccountRow;
  let clock = Date.now() - 2 * DAY;
  let n = 0;
  function post(conversation: string, author: string, x: { after?: number; replyTo?: string } = {}): string {
    clock += x.after ?? MIN;
    const nativeId = `m${++n}`;
    store.ingest(d, { t: 'message', message: { nativeId, conversation, author, ts: clock, body: 'did the package arrive', ...(x.replyTo ? { replyTo: x.replyTo } : {}) }, live: true });
    return store.one<{ id: string }>('SELECT id FROM message WHERE native_id = ?', nativeId)!.id;
  }
  async function decide(id: string) {
    const dec = (await triage.decide(id, clock))!;
    store.setTriage(id, dec, dec.facts);
    return dec;
  }

  beforeAll(() => {
    store = new Store(':memory:', (raw) => raw ?? null);
    triage = new Triage(store);
    d = store.createAccount({ network: 'discord', label: 'd', color: '#111', adapter: 'discord' });
    store.ingest(d, { t: 'status', status: 'online', self: { nativeId: 'dme', isSelf: true, displayName: 'Me' } });
    d = store.account(d.id)!;
    for (const who of ['ann', 'p0', 'p1', 'p2', 'p3', 'p4']) store.ingest(d, { t: 'identity', identity: { nativeId: who, displayName: who } });
    store.ingest(d, { t: 'space', space: { nativeId: 'guild', kind: 'community', name: 'Hobby club', mute: { level: 'mentions' } } });
    for (const c of ['quiet', 'busy']) store.ingest(d, { t: 'conversation', conversation: { nativeId: c, shape: 'channel', name: c, spaces: [{ nativeId: 'guild' }] } });
  });
  afterAll(() => store.db.close());

  test('an answer five hours later in a quiet channel carries on your conversation; after a busy stretch it does not', async () => {
    post('quiet', 'ann');
    post('quiet', 'dme');
    const quiet = await decide(post('quiet', 'ann', { after: 5 * HOUR }));
    expect(quiet.loud?.part?.recent).toBeGreaterThan(0.9);
    expect(quiet.loud?.reasons.some((r) => r.text === 'Carries on your conversation here')).toBe(true);

    post('busy', 'ann');
    post('busy', 'dme');
    for (let i = 0; i < 20; i++) post('busy', `p${i % 5}`);
    const busy = await decide(post('busy', 'ann', { after: 5 * MIN }));
    expect(busy.loud?.part?.recent).toBeLessThan(0.2);
    expect(busy.loud!.loudness).toBeLessThan(quiet.loud!.loudness);
  });
});
