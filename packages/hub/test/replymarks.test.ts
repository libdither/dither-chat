/** Reply marks (replymarks.ts, docs/inbox.md "Marks"): "No reply needed" settles as dismissed, "Reply needed" holds. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { Attention, emptyTally, foldMessage, freshState, scoreConversation, WEIGHTS, type ConvState, type FoldMessage, type Settled, type Tally } from '../src/attention.ts';
import { NEEDS_HOLD, ReplyMarks } from '../src/replymarks.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 9, 1, 9);

const msg = (m: Partial<FoldMessage> & { ts: number }): FoldMessage => ({ id: `m${m.ts}`, author: 'sam', authorKey: 'p_sam', mine: false, bot: false, mentionsMe: false, repliesToMe: false, question: false, pushed: false, ignore: false, ...m });

describe('the fold', () => {
  const dm = { shape: 'direct' as const, members: 2 };
  const group = { shape: 'group' as const, members: 30 };

  test('"No reply needed" settles what was owed up to the message, as dismissed: neither addressed nor answered', () => {
    const s = freshState();
    const tallies = new Map<string, Tally>();
    const tallyOf = (k: string) => tallies.get(k) ?? tallies.set(k, emptyTally()).get(k)!;
    const closed: Settled[] = [];
    foldMessage(s, tallyOf, msg({ ts: T0 }), dm, (t) => closed.push(t));
    foldMessage(s, tallyOf, msg({ ts: T0 + MIN, clearedByMe: true }), dm, (t) => closed.push(t));
    expect(s.turn).toBeNull();
    expect(closed).toEqual([{ addressed: T0, kind: 'direct', authorKey: 'p_sam', answeredAt: null, timed: false, dismissed: true }]);
    expect(s.tally.addressed).toBe(0);
    expect(s.tally.replied).toBe(0);
    expect(s.tally.dismissed).toBe(1);
    expect(tallyOf('p_sam').dismissed).toBe(1);
    // What they write after it is owed afresh.
    foldMessage(s, tallyOf, msg({ ts: T0 + HOUR }), dm);
    expect(s.turn?.addressed).toBe(T0 + HOUR);
  });

  test('a reaction is an answer, whatever the mark says', () => {
    const s = freshState();
    foldMessage(s, () => emptyTally(), msg({ ts: T0 }), dm);
    foldMessage(s, () => emptyTally(), msg({ ts: T0 + 1, reactedByMe: true, clearedByMe: true }), dm);
    expect(s.tally.replied).toBe(1);
    expect(s.tally.dismissed ?? 0).toBe(0);
  });

  test('"Reply needed" holds the turn; on a message not meant for you it makes one', () => {
    const s: ConvState = freshState();
    foldMessage(s, () => emptyTally(), msg({ ts: T0 }), group);
    expect(s.turn?.addressed ?? null).toBeNull();
    foldMessage(s, () => emptyTally(), msg({ ts: T0 + MIN, neededByMe: T0 + HOUR }), group);
    expect(s.turn).toMatchObject({ addressed: T0 + MIN, kind: 'marked', held: T0 + HOUR });
    // Your answer ends it.
    foldMessage(s, () => emptyTally(), msg({ ts: T0 + 2 * HOUR, mine: true, author: 'me', authorKey: 'me' }), group);
    expect(s.turn).toBeNull();
  });

  test('held, it is owed in full at any age for a week from the mark, and says so', () => {
    const s = freshState();
    foldMessage(s, () => emptyTally(), msg({ ts: T0, neededByMe: T0 + HOUR }), dm);
    const at = (now: number) => scoreConversation({ now, shape: 'direct', members: 2, lastMessageAt: T0, state: s, author: null, authorName: 'Sam', unread: 0, mentions: 0, pinged: null, muted: null, usage: null });
    const held = at(T0 + 5 * DAY);
    expect(held.parts.owed).toBe(WEIGHTS.owed);
    expect(held.needs).toBe(true);
    expect(held.owedSince).toBe(T0);
    expect(held.owed?.held).toBe(true);
    expect(held.reasons[0]).toBe('You marked it Reply needed; unanswered for 5 days');
    const after = at(T0 + HOUR + NEEDS_HOLD + MIN);
    expect(after.owed?.held).toBeUndefined();
    expect(after.parts.owed ?? 0).toBe(0);
  });
});

describe('marks in the hub', () => {
  let dir: string;
  let store: Store;
  let att: Attention;
  let marks: ReplyMarks;
  let a1: AccountRow;
  let a2: AccountRow;
  let clock = T0;
  let n = 0;
  const say = (acc: AccountRow, conversation: string, author: string, ts: number) => {
    const nativeId = `m${++n}`;
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts, body: '' }, live: true });
    return (store.db.query('SELECT id FROM message WHERE native_id = ?').get(nativeId) as { id: string }).id;
  };
  const cid = (acc: AccountRow, native: string) => (store.db.query('SELECT id FROM conversation WHERE native_id = ? AND network = ?').get(native, acc.network) as { id: string }).id;
  const state = (c: string) => JSON.parse((store.db.query('SELECT state FROM conv_feature WHERE conversation_id = ?').get(c) as { state: string }).state) as ConvState;
  /** The store's changes, then the refold a mark asks for (after the quiet a few seconds give it), and the scores. */
  const settle = () => {
    store.flush();
    att.sync([]);
    clock += 10_000;
    while (att.pump() > 0);
    const out: P.ClientEvent[] = [];
    out.push(...att.sync([]));
    while (att.busy) out.push(...att.sync([]));
    return out;
  };
  const view = (c: string) => att.list().find((v) => v.id === c);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dither-marks-'));
    store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    for (const [label, network] of [['a', 'matrix'], ['b', 'discord']] as const) {
      let acc = store.createAccount({ network, label, color: '#000', adapter: network });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: `me-${label}`, displayName: 'Me' } });
      acc = store.account(acc.id)!;
      store.ingest(acc, { t: 'identity', identity: { nativeId: `sam-${label}`, displayName: 'Sam', contact: true } });
      store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: [`me-${label}`, `sam-${label}`] } });
      if (label === 'a') a1 = acc;
      else a2 = acc;
    }
    // Sam on both networks is one person: one chat of two routes.
    const person = (acc: AccountRow, native: string) => (store.db.query('SELECT person_id FROM identity WHERE native_id = ? AND network = ?').get(native, acc.network) as { person_id: string }).person_id;
    store.mergePersons(person(a1, 'sam-a'), person(a2, 'sam-b'));
    att = new Attention(store, new Triage(store), () => clock);
    att.rescoreAll(T0);
    store.flush();
    marks = new ReplyMarks(store);
  });
  afterAll(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a chat of several routes is one chat to a mark', () => {
    expect(new Set(marks.routesOf(cid(a1, 'dm')))).toEqual(new Set([cid(a1, 'dm'), cid(a2, 'dm')]));
  });

  test('"No reply needed" on a message clears the turn on every route of the chat, kept as dismissed; undo brings it back', () => {
    clock = T0 + HOUR;
    say(a2, 'dm', 'sam-b', T0 - 30 * MIN);
    const m = say(a1, 'dm', 'sam-a', T0);
    settle();
    expect(state(cid(a1, 'dm')).turn?.addressed).toBe(T0);
    expect(state(cid(a2, 'dm')).turn?.addressed).toBe(T0 - 30 * MIN);
    expect(view(cid(a1, 'dm'))?.owedSince).toBe(T0);

    const r = marks.setMessage(m, 'none', { surface: 'message', device: 'dev1', now: clock })!;
    expect(r.marked).toHaveLength(2);
    expect(store.messageView(m)?.replyMark).toBe('none');
    settle();
    expect(state(cid(a1, 'dm')).turn).toBeNull();
    expect(state(cid(a2, 'dm')).turn).toBeNull();
    expect(view(cid(a1, 'dm'))?.owedSince ?? null).toBeNull();
    expect(store.db.query('SELECT COUNT(*) AS n FROM owed_turn WHERE dismissed = 1').get()).toEqual({ n: 2 });

    // Taken back: both routes owe again, and the rows stay with when they were undone.
    marks.setMessage(m, null, { now: clock });
    expect(store.messageView(m)?.replyMark).toBeUndefined();
    settle();
    expect(state(cid(a1, 'dm')).turn?.addressed).toBe(T0);
    expect(state(cid(a2, 'dm')).turn?.addressed).toBe(T0 - 30 * MIN);
    expect(store.db.query('SELECT COUNT(*) AS n FROM reply_mark WHERE undone_at IS NOT NULL').get()).toEqual({ n: 2 });
  });

  test('"Reply needed" on a row holds the newest message of the chat, without notifying; your answer ends it', () => {
    const r = marks.setRow([cid(a1, 'dm')], 'needs', { device: 'dev1', now: clock });
    expect(r.marked).toHaveLength(1);
    const pushes = store.db.query('SELECT COUNT(*) AS n FROM triage').get();
    settle();
    // Days later it still needs you, flagged as marked.
    clock = T0 + 5 * DAY;
    att.rescoreAll(clock);
    expect(view(cid(a1, 'dm'))).toMatchObject({ needs: true, replyMark: 'needs', owedSince: T0 });
    expect(store.db.query('SELECT COUNT(*) AS n FROM triage').get()).toEqual(pushes);
    say(a1, 'dm', 'me-a', clock);
    settle();
    expect(view(cid(a1, 'dm'))?.replyMark).toBeUndefined();
  });

  test('"No reply needed" on a row marks each route\'s newest message from them; a message of yours cannot be marked', () => {
    clock += HOUR;
    say(a1, 'dm', 'sam-a', clock - 2 * MIN);
    say(a2, 'dm', 'sam-b', clock - MIN);
    settle();
    const r = marks.setRow([cid(a1, 'dm')], 'none', { now: clock });
    expect(r.marked).toHaveLength(2);
    settle();
    expect(state(cid(a1, 'dm')).turn).toBeNull();
    expect(state(cid(a2, 'dm')).turn).toBeNull();
    const mine = say(a1, 'dm', 'me-a', clock);
    expect(marks.setMessage(mine, 'none')).toBeNull();
    expect(marks.setRow([cid(a1, 'dm')], 'none').marked).toEqual([]);
  });

  test('marks stay when the activity log is deleted', async () => {
    const { ActivityStore } = await import('../src/activity.ts');
    const before = store.db.query('SELECT COUNT(*) AS n FROM reply_mark').get();
    new ActivityStore(store).clear();
    expect(store.db.query('SELECT COUNT(*) AS n FROM reply_mark').get()).toEqual(before);
  });

  test('marking "No reply needed" or "Reply needed" updates immediately on the next sync without waiting for QUIET or refolding history, matching a full fold', () => {
    // Seed a group chat so we also exercise non-addressed chatter held with "Reply needed" and released.
    store.ingest(a1, { t: 'identity', identity: { nativeId: 'lee-a', displayName: 'Lee', contact: true } });
    store.ingest(a1, {
      t: 'conversation',
      conversation: { nativeId: 'grp', shape: 'group', participants: ['me-a', 'sam-a', 'lee-a', 'u4', 'u5', 'u6', 'u7'] },
    });
    const dm1 = cid(a1, 'dm');
    const grp = cid(a1, 'grp');
    const fromScratch = (c: string) => {
      store.db.query('DELETE FROM owed_turn WHERE conversation_id = ?').run(c);
      store.db.query('DELETE FROM conv_author_feature WHERE conversation_id = ?').run(c);
      store.db.query('DELETE FROM conv_feature WHERE conversation_id = ?').run(c);
      while (att.fold(c, 500) > 0);
      return {
        state: state(c),
        authors: store.db.query('SELECT author_key, tally FROM conv_author_feature WHERE conversation_id = ? ORDER BY author_key').all(c),
        turns: store.db.query('SELECT addressed, shape, author_key, answered_at, timed, dismissed FROM owed_turn WHERE conversation_id = ? ORDER BY addressed').all(c),
      };
    };
    const snapshot = (c: string) => ({
      state: state(c),
      authors: store.db.query('SELECT author_key, tally FROM conv_author_feature WHERE conversation_id = ? ORDER BY author_key').all(c),
      turns: store.db.query('SELECT addressed, shape, author_key, answered_at, timed, dismissed FROM owed_turn WHERE conversation_id = ? ORDER BY addressed').all(c),
    });

    // DM: owe a reply, advance clock so score/reasons have drifted since last rescore, then mark "No reply needed".
    clock += 2 * HOUR;
    say(a1, 'dm', 'sam-a', clock - 30 * MIN);
    store.flush();
    att.sync([]);
    expect(view(dm1)?.owedSince).toBe(clock - 30 * MIN);
    clock += 3 * HOUR;
    const rNone = marks.setRow([dm1], 'none', { now: clock });
    expect(rNone.marked).toHaveLength(1);
    store.flush();
    // Single sync, NO clock advance, NO pump: immediately cleared and emitted (never a stale owed view).
    const evsNone = att.sync([]);
    const attNone = evsNone.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention');
    expect(attNone?.items.find((v) => v.id === dm1)?.owedSince).toBeNull();
    expect(view(dm1)?.owedSince ?? null).toBeNull();
    expect(att.waiting).toBe(false);
    expect(snapshot(dm1)).toEqual(fromScratch(dm1));

    // Undo "No reply needed": refolds immediately on the same sync without waiting for QUIET.
    marks.setMessage(rNone.marked[0]!, null, { now: clock });
    store.flush();
    const evsUndo = att.sync([]);
    const attUndo = evsUndo.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention');
    expect(attUndo?.items.find((v) => v.id === dm1)?.owedSince).toBe(clock - 3 * HOUR - 30 * MIN);
    expect(att.waiting).toBe(false);
    expect(snapshot(dm1)).toEqual(fromScratch(dm1));

    // Group chatter (unaddressed): mark "Reply needed", then release it with "No reply needed", both immediately in place.
    const gm = say(a1, 'grp', 'lee-a', clock - MIN);
    store.flush();
    att.sync([]);
    expect(view(grp)?.owedSince ?? null).toBeNull();

    marks.setMessage(gm, 'needs', { surface: 'row', now: clock });
    store.flush();
    const evsNeeds = att.sync([]);
    const attNeeds = evsNeeds.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention');
    expect(attNeeds?.items.find((v) => v.id === grp)).toMatchObject({ needs: true, replyMark: 'needs', owedSince: clock - MIN });
    expect(att.waiting).toBe(false);
    expect(snapshot(grp)).toEqual(fromScratch(grp));

    marks.setRow([grp], 'none', { now: clock + MIN });
    store.flush();
    const evsRel = att.sync([]);
    const attRel = evsRel.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention');
    expect(attRel?.items.find((v) => v.id === grp)?.owedSince).toBeNull();
    expect(attRel?.items.find((v) => v.id === grp)?.replyMark).toBeUndefined();
    expect(att.waiting).toBe(false);
    expect(snapshot(grp)).toEqual(fromScratch(grp));
  });

  test('in a >500-message conversation, "No reply needed" settles in place and Undo refolds without emitting mid-history views', () => {
    store.ingest(a1, { t: 'identity', identity: { nativeId: 'big-a', displayName: 'Big', contact: true } });
    store.ingest(a1, { t: 'conversation', conversation: { nativeId: 'bigdm', shape: 'direct', participants: ['me-a', 'big-a'] } });
    const big = cid(a1, 'bigdm');
    const base = clock + DAY;
    // Commit the history once so fixture setup doesn't depend on 550 separate disk writes.
    store.db.transaction(() => {
      for (let i = 0; i < 550; i++) {
        say(a1, 'bigdm', i % 2 === 0 ? 'me-a' : 'big-a', base + i * 1000);
      }
    })();
    clock = base + 600_000;
    store.flush();
    while (att.pump() > 0);
    att.sync([]);
    const owedTs = base + 549 * 1000;
    expect(view(big)?.owedSince).toBe(owedTs);

    // "No reply needed" settles in place immediately (no 550-message reset).
    const r = marks.setRow([big], 'none', { now: clock });
    expect(r.marked).toHaveLength(1);
    store.flush();
    const evs = att.sync([]);
    expect(evs.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention')?.items.find((v) => v.id === big)?.owedSince).toBeNull();
    expect(att.waiting).toBe(false);

    // Undo resets and refolds immediately without QUIET: sync() folds the first 500 without emitting a partial view.
    marks.setMessage(r.marked[0]!, null, { now: clock + 1000 });
    store.flush();
    const mid = att.sync([]);
    expect(mid.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention')?.items.find((v) => v.id === big)).toBeUndefined();
    expect(att.waiting).toBe(true);
    // Pump finishes the remaining 50 messages without any QUIET clock advance, and the next sync emits the restored turn.
    expect(att.pump()).toBe(50);
    const done = att.sync([]);
    expect(done.find((e): e is Extract<P.ClientEvent, { t: 'attention' }> => e.t === 'attention')?.items.find((v) => v.id === big)?.owedSince).toBe(owedTs);
    expect(att.waiting).toBe(false);
  });
});
