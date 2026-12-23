/** src/snapshot.ts: what the start-up snapshot keeps, and its caps. Kept message pages: keptpages.test.ts. IndexedDB itself: docs/android.md's measurements. */
import { expect, mock, setSystemTime, test } from 'bun:test';
import { IDBFactory } from 'fake-indexeddb';
import { openAppDb, PAGES_STORE } from '../src/idb.ts';
import { stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { buildRest, cachedTimelineAsync, compactEdges, pages, dropPages, dropSnapshot, mailRest, MAX_MAIL_BODIES, MAX_MAIL_CHARS, persistNow, readSnapshot, resetSnapshotForTest, saveDelay, SAVE_WITHIN_MS } = await import('../src/snapshot.ts');
const { db: storeDb, loaded } = await import('../src/store.ts');
const { changed } = await import('../src/versions.ts');
const { applyBootstrapTo, emptyDb } = await import('../src/syncmodel.ts');

const msg = (id: string, ts: number, extra: Record<string, unknown> = {}): any => ({ id, conversationId: 'c', ts, authorId: `idn_${id}`, body: 'x', replyToId: null, reactions: [], attachments: [], embeds: [], ...extra });
const ids = new Map<string, any>([['idn_a-59', { id: 'idn_a-59' }], ['idn_q', { id: 'idn_q' }], ['idn_r', { id: 'idn_r' }], ['idn_unused', { id: 'idn_unused' }]]);

test('the inbox brings along what its messages quote and who reacted; kept pages are not in the rest', () => {
  const quoted = new Map([['q', msg('q', 0)]]) as any;
  const rest = JSON.parse(buildRest({ inbox: [msg('m', 1, { replyToId: 'q', authorId: null, reactions: [{ identityIds: ['idn_r'] }] }), msg('a-59', 2)], identities: ids, quoted }));
  expect(rest.quoted.map((m: any) => m.id)).toEqual(['q']);
  expect(rest.identities.map((i: any) => i.id).sort()).toEqual(['idn_a-59', 'idn_q', 'idn_r']);
  expect(rest.timelines).toBeUndefined();
});

test('mail: the threads and bodies the reader opened last, within the caps', () => {
  const body = (i: number, n = 10): any => ({ messageId: `m${i}`, text: 'x'.repeat(n), quoteAt: null, html: null, bcc: [], replyTo: [], attachments: [], warnings: [] });
  const detail = (i: number): any => ({ thread: { id: `t${i}` }, messages: [] });
  const kept = mailRest({ details: [detail(1), detail(2)], bodies: Array.from({ length: MAX_MAIL_BODIES + 5 }, (_, i) => body(i)) });
  expect(kept.details.map((d: any) => d.thread.id)).toEqual(['t2', 't1']);
  expect(kept.bodies).toHaveLength(MAX_MAIL_BODIES);
  expect(kept.bodies[0].messageId).toBe(`m${MAX_MAIL_BODIES + 4}`);
  // One too big is left out; smaller ones still fit.
  expect(mailRest({ details: [], bodies: [body(1, 10), body(2, MAX_MAIL_CHARS)] }).bodies.map((b: any) => b.messageId)).toEqual(['m1']);
  const rest = JSON.parse(buildRest({ inbox: [], identities: new Map(), quoted: new Map(), mail: { details: [detail(1)], bodies: [] } }));
  expect(rest.mail.details).toHaveLength(1);
});

test('keeps the Triage board’s mail, newest first, as many as the inbox (slice 9)', () => {
  const item = (i: number): any => ({ kind: 'mail', id: `mml_${i}`, threadId: 'mth_a', accountId: 'a', from: { name: null, email: 'x@y.example' }, subject: 's', preview: null, ts: i, unread: true, triage: { decision: 'push', score: 1, reasons: [], decidedBy: 'rules', feedback: null } });
  const rest = JSON.parse(buildRest({ inbox: [], identities: ids, quoted: new Map(), mailTriage: Array.from({ length: 150 }, (_, i) => item(150 - i)) }));
  expect(rest.mailTriage).toHaveLength(100);
  expect(rest.mailTriage[0].id).toBe('mml_150');
  expect(JSON.parse(buildRest({ inbox: [], identities: ids, quoted: new Map() })).mailTriage).toBeUndefined();
});

test('a save waits for things to settle, but never past SAVE_WITHIN_MS from the first ask, and the first bootstrap a device keeps goes at once', () => {
  // Quiet: the usual wait after the last ask.
  expect(saveDelay({ now: 1000, askedAt: 1000, ms: 1500, first: false })).toBe(1500);
  // A run of chats fetched ahead keeps asking: each ask waits less, and the save is due SAVE_WITHIN_MS after the first.
  expect(saveDelay({ now: 1000 + SAVE_WITHIN_MS - 400, askedAt: 1000, ms: 1500, first: false })).toBe(400);
  expect(saveDelay({ now: 1000 + SAVE_WITHIN_MS + 50, askedAt: 1000, ms: 1500, first: false })).toBe(0);
  // Nothing kept yet on this device: the hub's answer is written straight away.
  expect(saveDelay({ now: 1000, askedAt: 1000, ms: 1500, first: true })).toBe(0);
});

test("the bootstrap written again keeps the hub's compact edges, and reads back to the same places", () => {
  const conv = (id: string, spaceIds: string[]): any => ({ id, spaceIds });
  const edge = (parentId: string, childKind: 'space' | 'conversation', childId: string, position: string | null): any => ({ parentId, childKind, childId, position });
  const full: any = {
    identities: [], accounts: [], persons: [], spaces: [{ id: 'spc_a' }, { id: 'spc_b' }, { id: 'spc_c' }], rules: [], folders: [],
    conversations: [conv('cnv_1', ['spc_a']), conv('cnv_2', ['spc_a', 'spc_b']), conv('cnv_3', [])],
    // cnv_3 sits in spc_c without spc_c in its spaceIds: it goes as an edge of its own.
    edges: [edge('spc_a', 'space', 'spc_b', '1'), edge('spc_a', 'conversation', 'cnv_1', '0|a'), edge('spc_a', 'conversation', 'cnv_2', null), edge('spc_b', 'conversation', 'cnv_2', '5'), edge('spc_c', 'conversation', 'cnv_3', '2')],
  };
  const before = emptyDb();
  applyBootstrapTo(before, full);
  const compact = compactEdges(full.conversations, before.parents, before.children);
  expect(compact.conversationEdges).toEqual([['0|a'], [null, '5'], []]);
  expect(compact.edges.map((e) => `${e.parentId}>${e.childId}`).sort()).toEqual(['spc_a>spc_b', 'spc_c>cnv_3']);
  const after = emptyDb();
  applyBootstrapTo(after, { ...full, ...compact });
  const sorted = (m: Map<string, any[]>) => [...m].map(([k, es]) => [k, es.map((e) => JSON.stringify(e)).sort()]).sort();
  expect(sorted(after.children)).toEqual(sorted(before.children));
  expect(sorted(after.parents)).toEqual(sorted(before.parents));
});

test('clearing pages during an IndexedDB read drops even a legacy page with no journal position', async () => {
  await resetSnapshotForTest();
  if (!globalThis.indexedDB) (globalThis as any).indexedDB = new IDBFactory();
  try {
    const d = await openAppDb();
    const tx = d.transaction(PAGES_STORE, 'readwrite');
    for (const key of ['c:first', 'c:later']) {
      const text = JSON.stringify({ key, messages: [msg('old', 1)], identities: [], quoted: [] });
      tx.objectStore(PAGES_STORE).put({ key, schema: pages.schema, text }, key);
    }
    expect((await cachedTimelineAsync('c:first'))?.messages[0]?.id).toBe('old');
    expect(pages.take('c:later')).toBeUndefined();
    // IndexedDB orders this read before the clear, but its answer arrives after the reset began.
    const pending = cachedTimelineAsync('c:later');
    await dropPages();
    expect(await pending).toBeUndefined();
    expect(pages.take('c:later')).toBeUndefined();
  } finally {
    await resetSnapshotForTest();
  }
});

test('persistNow single-flight guard prevents back-to-back visibilitychange + pagehide from duplicating bootstrap serialization', async () => {
  await resetSnapshotForTest();
  if (!globalThis.indexedDB) (globalThis as any).indexedDB = new IDBFactory();
  await dropSnapshot();
  await dropPages();
  Object.assign(storeDb, emptyDb());
  loaded.value = true;
  changed('meta');

  const realStringify = JSON.stringify;
  let bootstrapSerializations = 0;
  JSON.stringify = ((v: unknown, ...rest: unknown[]) => {
    if (v && typeof v === 'object' && 'conversations' in v && 'spaces' in v) bootstrapSerializations++;
    return (realStringify as (...a: unknown[]) => string)(v, ...rest);
  }) as typeof JSON.stringify;

  try {
    const p1 = persistNow(true);
    const p2 = persistNow(true);
    expect(p2).toBe(p1);
    await p1;
    expect(bootstrapSerializations).toBe(1);
    const saved = await readSnapshot();
    expect(saved).not.toBeNull();

    // Once the in-flight save settles, a later change can persist again.
    changed('meta');
    const p3 = persistNow(true);
    expect(p3).not.toBe(p1);
    await p3;
    expect(bootstrapSerializations).toBe(2);
  } finally {
    JSON.stringify = realStringify;
    loaded.value = false;
    await dropSnapshot();
    await dropPages();
    await resetSnapshotForTest();
  }
});

test('a changed quote alone updates the saved inbox preview', async () => {
  const { inbox, quoted } = await import('../src/store.ts');
  await resetSnapshotForTest();
  if (!globalThis.indexedDB) (globalThis as any).indexedDB = new IDBFactory();
  await dropSnapshot();
  Object.assign(storeDb, emptyDb());
  const original = msg('q', 1);
  loaded.value = true;
  inbox.value = [msg('reply', 2, { replyToId: original.id })];
  quoted.set(original.id, original);
  try {
    changed('meta');
    await persistNow();
    const before = (await readSnapshot())!;
    expect(JSON.parse(before.rest).quoted).toEqual([original]);
    setSystemTime(before.savedAt + 1);
    const removed = { ...original, deleted: true, body: '' };
    quoted.set(original.id, removed);
    await persistNow(false);
    const after = (await readSnapshot())!;
    expect(after.savedAt).toBe(before.savedAt);
    expect(JSON.parse(after.rest).quoted).toEqual([removed]);
  } finally {
    setSystemTime();
    loaded.value = false;
    inbox.value = [];
    quoted.clear();
    await dropSnapshot();
    await resetSnapshotForTest();
  }
});
