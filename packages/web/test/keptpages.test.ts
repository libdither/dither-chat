/** src/keptpages.ts: which message pages a device keeps, when each is written again, and what goes. IndexedDB: snapshot.ts. */
import { expect, test } from 'bun:test';
import { INDEX_KEY, MAX_PAGE_MESSAGES, MAX_PAGES, MAX_PAGES_CHARS, PageCache, pageText, type LiveTimeline, type PageRecord } from '../src/keptpages.ts';

const msg = (id: string, ts: number, extra: Record<string, unknown> = {}): any => ({ id, conversationId: 'c', ts, authorId: `idn_${id}`, body: 'x', replyToId: null, reactions: [], attachments: [], embeds: [], ...extra });
const tl = (key: string, n: number, extra: Partial<LiveTimeline> = {}): LiveTimeline => ({ messages: Array.from({ length: n }, (_, i) => msg(`${key}-${i}`, i)), sync: { v: 1, epoch: 'e', seq: 10 }, ...extra });
const pos = (seq: number, epoch = 'e') => ({ v: 1, epoch, seq });

/** A cache over a clock, and the timelines in memory. */
function cache(now = { t: 1000 }) {
  const live = new Map<string, LiveTimeline>();
  const gone = new Set<string>();
  const c = new PageCache('s1', () => now.t);
  const save = () => c.save({ live: (k) => live.get(k), exists: (k) => !gone.has(k), identities: new Map(), quoted: new Map() });
  return { c, live, gone, now, save };
}

test('a page keeps its newest messages, the people they name and what replies quote', () => {
  const ids = new Map<string, any>([['idn_a-59', { id: 'idn_a-59' }], ['idn_q', { id: 'idn_q' }], ['idn_r', { id: 'idn_r' }], ['idn_unused', { id: 'idn_unused' }]]);
  const t = tl('a', 60);
  t.messages[59] = msg('a-59', 59, { replyToId: 'q', reactions: [{ identityIds: ['idn_r'] }] });
  const p = JSON.parse(pageText('c:a', t, ids, new Map([['q', msg('q', -1)]]) as any));
  expect(p.messages).toHaveLength(MAX_PAGE_MESSAGES);
  expect(p.messages.at(-1).id).toBe('a-59');
  expect(p.sync).toEqual(pos(10));
  expect(p.quoted.map((m: any) => m.id)).toEqual(['q']);
  expect(p.identities.map((i: any) => i.id).sort()).toEqual(['idn_a-59', 'idn_q', 'idn_r']);
});

test('opened and fetched-ahead pages are kept; one never opened or fetched ahead, a window around an old message, one loading or nothing are not', () => {
  const k = cache();
  for (const [key, t] of [['c:a', tl('a', 3)], ['c:ahead', { ...tl('ahead', 3), glance: true } as LiveTimeline], ['c:old', tl('old', 3, { detached: true })], ['c:busy', tl('busy', 3, { loading: true })], ['c:none', tl('none', 0)]] as const) {
    k.live.set(key, t);
    k.c.touch(key);
  }
  // Catch up's glance: in memory, never touched.
  k.live.set('c:look', { ...tl('look', 3), glance: true } as LiveTimeline);
  const w = k.save();
  expect(w.put.map((r) => r.key)).toEqual(['c:a', 'c:ahead']);
  expect(w.index.at.map(([key]) => key)).toEqual(['c:a', 'c:ahead']);
  expect(w.del).toEqual([]);
});

test('a page is written again only when its messages changed, not for a newer position alone', () => {
  const k = cache();
  const t = tl('a', 5);
  k.live.set('c:a', t);
  k.c.touch('c:a');
  expect(k.save().put).toHaveLength(1);
  // The live socket moved the client's position; the messages are the same objects.
  t.sync = pos(50);
  expect(k.save().put).toHaveLength(0);
  // An edit replaces a message object; a new one adds one.
  t.messages[2] = { ...t.messages[2], body: 'edited' };
  expect(k.save().put.map((r) => JSON.parse(r.text).messages[2].body)).toEqual(['edited']);
  t.messages.push(msg('new', 99));
  expect(k.save().put).toHaveLength(1);
  // Another epoch: the old position means nothing there.
  t.sync = pos(1, 'other');
  expect(k.save().put).toHaveLength(1);
  expect(k.save().put).toHaveLength(0);
});

test('past the bounds the least recently used go, by count and by size', () => {
  const k = cache();
  for (let i = 0; i < MAX_PAGES + 3; i++) {
    k.now.t = 1000 + i;
    k.live.set(`c:${i}`, tl(String(i), 2));
    k.c.touch(`c:${i}`);
  }
  const w = k.save();
  expect(w.put).toHaveLength(MAX_PAGES);
  expect(w.put.some((r) => r.key === 'c:0' || r.key === 'c:2')).toBe(false);
  // Opening an old one again puts it first; the least recent of the rest goes from the store.
  k.now.t = 5000;
  k.c.touch('c:0');
  const again = k.save();
  expect(again.put.map((r) => r.key)).toEqual(['c:0']);
  expect(again.del).toEqual(['c:3']);
  expect(again.index.at[0]).toEqual(['c:0', 5000]);
  // A page as big as all of them together is not kept, and leaves the rest alone.
  k.now.t = 6000;
  const big = tl('big', 1);
  big.messages[0] = msg('big', 1, { body: 'x'.repeat(MAX_PAGES_CHARS) });
  k.live.set('c:big', big);
  k.c.touch('c:big');
  const w3 = k.save();
  expect(w3.put).toEqual([]);
  expect(w3.del).toEqual([]);
});

test('a late index fills missing timestamps and preserves a page opened at time zero', () => {
  const k = cache({ t: 0 });
  k.c.touch('c:open');
  k.c.adopt(['c:open', 'c:unread'].map((key) => ({ schema: 's1', key, text: pageText(key, tl(key, 1), new Map(), new Map()) })));
  k.c.adopt([{ schema: 's1', at: [['c:open', 3], ['c:unread', 2]] }]);
  expect(k.save().index.at).toEqual([['c:unread', 2], ['c:open', 0]]);
});

test('read back after a start: given once, parsed only then, and not written again unless it changes', () => {
  const k = cache();
  k.live.set('c:a', tl('a', 3));
  k.c.touch('c:a');
  k.now.t = 2000;
  k.live.set('c:b', tl('b', 2));
  k.c.touch('c:b');
  const w = k.save();
  // The next start: the store's records, an index, and one record of another schema.
  const next = cache({ t: 3000 });
  next.c.adopt([...w.put, w.index, { schema: 'old', key: 'c:stale', text: '{}' } as PageRecord]);
  expect(next.c.unopened().sort()).toEqual(['c:a', 'c:b']);
  expect(next.c.has('c:a')).toBe(true);
  const a = next.c.take('c:a')!;
  expect(a.messages.map((m) => m.id)).toEqual(['a-0', 'a-1', 'a-2']);
  expect(next.c.take('c:a')).toBeUndefined();
  // Opened: the timeline holds the kept messages themselves, caught up with nothing new.
  next.live.set('c:a', { messages: a.messages, sync: a.sync });
  next.c.touch('c:a');
  const w2 = next.save();
  expect(w2.put).toEqual([]);
  expect(w2.del).toEqual(['c:stale']);
  expect(w2.index.at.map(([key]) => key)).toEqual(['c:a', 'c:b']);
  // A record that does not parse is dropped.
  const bad = cache();
  bad.c.adopt([{ schema: 's1', key: 'c:x', text: '{' }]);
  expect(bad.c.take('c:x')).toBeUndefined();
  expect(bad.save().del).toEqual(['c:x']);
  expect(INDEX_KEY.startsWith('#')).toBe(true);
});

test('a conversation or person gone from the hub takes its page along', () => {
  const k = cache();
  for (const key of ['c:a', 'c:b', 'p:x']) {
    k.live.set(key, tl(key, 2));
    k.c.touch(key);
  }
  k.save();
  k.c.forget('c:a');
  k.gone.add('p:x');
  const w = k.save();
  expect(w.del.sort()).toEqual(['c:a', 'p:x']);
  expect(w.index.at.map(([key]) => key)).toEqual(['c:b']);
});

test('a malformed unread page is discarded on purge even with an unlimited byte budget', () => {
  const c = new PageCache('s1');
  c.adopt([{ schema: 's1', key: 'c:broken', text: '{' }]);
  c.forgetRooms(new Set(['old']));
  expect(c.stats()).toEqual({ count: 0, chars: 0 });
  c.touch('c:broken');
  const w = c.save({ live: () => undefined, exists: () => true, identities: new Map(), quoted: new Map(), maxChars: Infinity });
  expect(w.del).toEqual(['c:broken']);
  expect(w.index.at).toEqual([]);
});

test('purging a room drops dependent records even after take or a re-open before save', () => {
  const k = cache();
  const quoted = new Map([['target', msg('target', 1, { conversationId: 'old' })]]);
  const put = (c: PageCache) => c.save({ live: (key) => k.live.get(key), exists: () => true, identities: new Map(), quoted });
  for (const key of ['c:old', 'c:reply', 'p:person', 'k:channel', 'c:kept']) {
    k.c.touch(key);
    k.live.set(key, tl(key, 2));
  }
  k.live.get('c:reply')!.messages[0]!.replyToId = 'target';
  k.live.get('p:person')!.conversationIds = ['old', 'another'];
  k.live.get('k:channel')!.messages[0]!.conversationId = 'old';
  const written = put(k.c);
  expect(written.put.find((r) => r.key === 'c:reply')?.rooms).toContain('old');
  const read = new PageCache('s1');
  read.adopt(written.put);
  expect(read.take('c:reply')?.quoted).toHaveLength(1);
  k.live.clear();
  for (const cache of [k.c, read]) {
    cache.forgetRooms(new Set(['old']));
    expect(cache.has('c:old')).toBe(false);
    expect(cache.has('c:kept')).toBe(true);
    cache.touch('c:old');
    expect(put(cache).del.sort()).toEqual(['c:old', 'c:reply', 'k:channel', 'p:person']);
    expect(put(cache).del).toEqual([]);
  }
});

test("an older build's pages, kept inside its snapshot, are kept as records at the next save", () => {
  const k = cache({ t: 9000 });
  k.c.adoptLegacy([{ key: 'c:l1', messages: [msg('x', 1)], sync: pos(3), identities: [], quoted: [] }, { key: 'c:l2', messages: [msg('y', 1)], identities: [], quoted: [] }]);
  expect(k.c.take('c:l2')?.messages[0].id).toBe('y');
  const w = k.save();
  expect(w.put.map((r) => r.key)).toEqual(['c:l1', 'c:l2']);
  expect(JSON.parse(w.put[0].text).sync).toEqual(pos(3));
  expect(k.save().put).toEqual([]);
});

test('an arrival before the loaded range defers a new save until paging fills the gap', () => {
  const { c, live, save } = cache();
  c.touch('c:a');
  const t = tl('a', 2, { before: '1:a-1' });
  live.set('c:a', t);
  expect(save().put).toEqual([]);
  t.before = undefined;
  expect(save().put.map((p) => p.key)).toEqual(['c:a']);
});

test('a changed, missing or newly resolved quote rewrites only the pages embedding it, also after a restart', () => {
  const k = cache();
  const q = msg('source', 0);
  const quoted = new Map([[q.id, q]]);
  const save = () => k.c.save({ live: (key) => k.live.get(key), exists: () => true, identities: new Map(), quoted });
  for (const key of ['c:a', 'k:b', 'c:other']) {
    const replyToId = key === 'c:other' ? 'unrelated' : q.id;
    k.live.set(key, tl(key, 2, { messages: [msg('one', 1, { replyToId }), msg('two', 2, { replyToId })] }));
    k.c.touch(key);
  }
  const first = save();
  expect(first.put).toHaveLength(3);
  expect(save().put).toEqual([]);
  quoted.set(q.id, { ...q, body: 'corrected' });
  const edits = save();
  expect(edits.put.map((r) => r.key)).toEqual(['c:a', 'k:b']);
  expect(save().put).toEqual([]);
  k.c.clear();
  k.c.adopt([...edits.put, edits.index]);
  for (const r of edits.put) {
    const page = k.c.take(r.key)!;
    expect(page.quoted.map((m) => m.body)).toEqual(['corrected']);
    k.live.set(r.key, page);
    quoted.set(q.id, page.quoted[0]);
  }
  quoted.set(q.id, { ...q, body: '', deleted: true });
  const deleted = save();
  expect(deleted.put.map((r) => JSON.parse(r.text).quoted)).toEqual([[quoted.get(q.id)], [quoted.get(q.id)]]);
  expect(save().put).toEqual([]);
  quoted.delete(q.id);
  expect(save().put.map((r) => JSON.parse(r.text).quoted)).toEqual([[], []]);
  expect(save().put).toEqual([]);
  quoted.set(q.id, q);
  expect(save().put).toHaveLength(2);
});

test('a quote inside the loaded window but outside the saved tail travels with its reply', () => {
  const t = tl('a', MAX_PAGE_MESSAGES + 1);
  const first = t.messages[0];
  t.messages.at(-1)!.replyToId = first.id;
  const k = cache();
  k.live.set('c:a', t);
  k.c.touch('c:a');
  const saved = () => JSON.parse(k.save().put[0]!.text).quoted;
  expect(saved()).toEqual([first]);
  expect(k.save().put).toEqual([]);
  t.messages[0] = { ...first, body: 'changed' };
  expect(saved()).toEqual([t.messages[0]]);
  t.messages.unshift(msg('earlier', -1));
  expect(k.save().put).toEqual([]);
  t.messages.splice(1, 1);
  expect(saved()).toEqual([]);
  t.messages = [first, ...t.messages.slice(1)];
  expect(saved()).toEqual([first]);
});

test('a move and insertion between saves can resolve a missing quote without growing the timeline', async () => {
  const { leaveOtherTimelines, upsertInto } = await import('../src/syncmodel.ts');
  const t = { ...tl('a', MAX_PAGE_MESSAGES + 1), key: 'c:c' };
  const target = msg('target', 0);
  t.messages.at(-1)!.replyToId = target.id;
  const text = () => JSON.parse(pageText(t.key, t, new Map(), new Map())).quoted;
  expect(text()).toEqual([]);
  const before = t.messages.length;
  expect(leaveOtherTimelines([t], { ...t.messages[0], conversationId: 'other' })).toEqual([t.key]);
  upsertInto(t.messages, target);
  expect(t.messages).toHaveLength(before);
  expect(text()).toEqual([target]);
});

test('saved system notices keep the subject even if only the author is in the roster', () => {
  const system = [{ account: 'one', event: { v: 1, items: [{ kind: 'membership', event: 'invited', subjects: ['guest'] }] } }];
  const t = tl('chat', 0, { messages: [msg('note', 1, { kind: 'system', system, seenVia: ['one'] })] });
  const people = new Map([['guest', { id: 'guest' } as any]]);
  expect(JSON.parse(pageText('chat', t, people, new Map())).identities).toEqual([{ id: 'guest' }]);
});
