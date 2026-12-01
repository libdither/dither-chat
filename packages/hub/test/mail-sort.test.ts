/**
 * Sorting bulk mail (mail/sort.ts) and unsubscribe suggestions (mail/unsubscribe.ts) on FakeMailBackend: each bulk
 * message gets a bucket from the model's answers and how you read its sender; the thread's view carries it; its body
 * coming sorts it again; senders you rarely open are suggested, never ones whose mail you need unread; one-click is
 * one POST, a mailto goes out through the outbox, a plain link is handed back to open. Nothing reaches the internet:
 * the one-click POST goes to a fake fetch.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mailId } from '@dither-chat/protocol/ids';
import { FakeMailBackend, type FakeInput } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailPeople } from '../src/mail/people.ts';
import { keywordSortJudge, MAIL_SORT, mailSort, readChance, sortBucket, type SortJudge } from '../src/mail/sort.ts';
import { mailUnsubscriber, methodOf, parseMailto } from '../src/mail/unsubscribe.ts';
import { Store } from '../src/store.ts';

const ACC = 'acc_sortMail';
const ME = { name: 'Me', email: 'me@example.com' };
const NEWS = { name: 'Garden Weekly', email: 'news@gardenclub.example' };
const SHOP = { name: 'Northbound', email: 'orders@store.example' };
const BLOG = { name: 'Slow Rust', email: 'posts@slowrust.example' };
const ACME = { name: 'Acme', email: 'no-reply@acme.example' };
const BANK = { name: 'Harbour Bank', email: 'alerts@harbourbank.example' };
const DAY = 86_400_000;
const ONE_CLICK = { listId: '<weekly.gardenclub.example>', unsubscribe: '<https://gardenclub.example/leave?u=1>, <mailto:leave@gardenclub.example?subject=leave>', precedence: 'bulk', autoSubmitted: null, unsubscribePost: 'List-Unsubscribe=One-Click' };

/** The next time the hub says `event` with `pred` true of it. */
const next = <K extends 'ingested' | 'body'>(hub: MailHub, event: K, pred: (e: any) => boolean) =>
  new Promise<void>((r) => {
    const off = hub.on(event, (e) => {
      if (!pred(e)) return;
      off();
      r();
    });
  });

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

/**
 * Garden Weekly: six issues over four weeks, none opened. Northbound: four receipts, none opened. Slow Rust: four
 * posts, three opened. Acme: a code. Nothing is sorted until the test sets the judge and starts the sorter.
 */
async function world(seed: (put: (i: FakeInput) => void) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dither-mail-sort-'));
  const chat = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  chat.db.exec('PRAGMA synchronous = OFF');
  const fake = new FakeMailBackend();
  fake.addAccount(ACC, { email: ME.email, name: ME.name });
  const now = Date.now();
  let n = 0;
  const put = (i: FakeInput) => void fake.put(ACC, { to: [ME], text: 'Hello.', ...i, messageId: i.messageId ?? `<m${++n}@x>` });
  for (let k = 0; k < 6; k++) put({ from: [NEWS], subject: `Issue ${k + 1}: spring bulbs`, receivedAt: now - (28 - k * 4) * DAY, bulk: ONE_CLICK });
  for (let k = 0; k < 4; k++) put({ from: [SHOP], subject: `Your order receipt #${k + 100}`, receivedAt: now - (27 - k * 5) * DAY, bulk: { listId: null, unsubscribe: '<mailto:leave@store.example>', precedence: null, autoSubmitted: null } });
  for (let k = 0; k < 4; k++) put({ from: [BLOG], subject: `Post ${k + 1}: lifetimes`, receivedAt: now - (26 - k * 5) * DAY, flags: { seen: k < 3 }, bulk: { listId: '<posts.slowrust.example>', unsubscribe: '<https://slowrust.example/leave>', precedence: 'list', autoSubmitted: null } });
  put({ from: [ACME], subject: 'Your Acme login code', receivedAt: now - 5 * DAY });
  seed(put);
  const hub = new MailHub({ db: chat.db, backend: fake, log: () => {} });
  const sorter = mailSort(hub)!;
  MAIL_SORT.everyMs = 5;
  mailPeople(hub)!.connect(chat);
  hub.start();
  await hub.sync(ACC)!.whenSynced();
  cleanup = () => {
    mailPeople(hub)?.stop();
    hub.stop();
    chat.db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  const mid = (messageId: string) => mailId('mml', ACC, `m:${messageId}`);
  const sortOf = (messageId: string) => chat.one<Record<string, any>>('SELECT * FROM mail_sort WHERE message_id = ?', mid(messageId));
  const bulkCount = () => chat.one<{ n: number }>(`SELECT COUNT(*) AS n FROM mail_message WHERE class = 'bulk'`)!.n;
  const sortedCount = () => chat.one<{ n: number }>('SELECT COUNT(*) AS n FROM mail_sort')!.n;
  /** Sets the judge, starts the sorter and waits for everything bulk to be sorted. */
  const sortAll = async (judge: SortJudge | null = keywordSortJudge) => {
    sorter.judge = judge;
    sorter.start();
    await sorter.settled();
    expect(sortedCount()).toBe(bulkCount());
  };
  const bucketsBy = (email: string) => hub.store.all<{ bucket: string }>('SELECT s.bucket FROM mail_sort s JOIN mail_message m ON m.id = s.message_id WHERE s.address = ? ORDER BY m.received_at', email).map((r) => r.bucket);
  return { chat, fake, hub, sorter, mid, sortOf, sortAll, bucketsBy };
}

describe('the rules', () => {
  test('a bucket from the code rule, the answers, then your reading', () => {
    const none = [0, 0, 0, 0, 0];
    expect(sortBucket({ code: true, answers: null, pRead: 0 })).toBe('alert');
    expect(sortBucket({ code: false, answers: [0.9, 0, 0, 0, 0], pRead: 0 })).toBe('alert');
    expect(sortBucket({ code: false, answers: [0, 0.8, 0.9, 0, 0], pRead: 0 })).toBe('act');
    expect(sortBucket({ code: false, answers: [0, 0, 0, 0.8, 0], pRead: 0 })).toBe('act');
    expect(sortBucket({ code: false, answers: [0, 0, 0.8, 0, 0], pRead: 0.9 })).toBe('record');
    expect(sortBucket({ code: false, answers: none, pRead: 0.5 })).toBe('read');
    expect(sortBucket({ code: false, answers: none, pRead: 0.05 })).toBe('rest');
    // Without the model: codes and your reading alone.
    expect(sortBucket({ code: false, answers: null, pRead: 0.05 })).toBe('rest');
  });

  test('how likely you read a sender: their own record, drawn toward their domain while they have sent little', () => {
    expect(readChance(0, 0, 0, 0)).toBeCloseTo(0.17, 2);
    expect(readChance(0, 0, 20, 20)).toBeGreaterThan(0.8);
    expect(readChance(40, 0, 40, 0)).toBeLessThan(0.02);
    expect(readChance(2, 2, 2, 2)).toBeGreaterThan(readChance(2, 0, 2, 0));
  });

  test('how to unsubscribe, from the headers', () => {
    expect(methodOf(ONE_CLICK.unsubscribe, ONE_CLICK.unsubscribePost)).toEqual({ method: 'one-click', url: 'https://gardenclub.example/leave?u=1' });
    expect(methodOf(ONE_CLICK.unsubscribe, null)).toEqual({ method: 'mailto', url: 'mailto:leave@gardenclub.example?subject=leave' });
    expect(methodOf('<https://x.example/out>', null)).toEqual({ method: 'link', url: 'https://x.example/out' });
    // One-click needs an https address; plain http is a page at most, and nothing at all is null.
    expect(methodOf('<http://x.example/out>', 'List-Unsubscribe=One-Click')).toBeNull();
    expect(methodOf(null, null)).toBeNull();
    expect(parseMailto('mailto:leave@list.example?subject=stop%20please&body=bye')).toEqual({ to: 'leave@list.example', subject: 'stop please', text: 'bye' });
    expect(parseMailto('mailto:leave@list.example')).toEqual({ to: 'leave@list.example', subject: 'unsubscribe', text: 'unsubscribe' });
    expect(parseMailto('mailto:a@x.example,b@y.example')).toBeNull();
  });
});

describe('sorting', () => {
  test('each bulk message gets a bucket, and its thread carries the newest', async () => {
    const w = await world();
    await w.sortAll();
    // None of six issues opened: the rest. Receipts are records however rarely opened. The blog you read is read.
    expect(w.bucketsBy(NEWS.email).at(-1)).toBe('rest');
    expect(new Set(w.bucketsBy(SHOP.email))).toEqual(new Set(['record']));
    expect(w.bucketsBy(BLOG.email).at(-1)).toBe('read');
    expect(w.bucketsBy(ACME.email)).toEqual(['alert']);
    const news = w.sortOf('<m6@x>')!;
    expect(JSON.parse(news.answers)).toHaveLength(5);
    expect(news).toMatchObject({ sender_n: 5, sender_read: 0 });
    const [thread] = w.hub.store.threadViews([news.thread_id]);
    expect(thread.sort).toEqual({ bucket: 'rest', why: 'You opened none of 5 from this sender', often: false });
    const blog = w.sortOf('<m14@x>')!;
    expect(w.hub.store.threadViews([blog.thread_id])[0].sort).toEqual({ bucket: 'read', why: 'You opened 3 of 3 from this sender', often: true });
  });

  test('the model down: sorted by codes and your reading alone, and asked again once it answers', async () => {
    const w = await world();
    let up = false;
    const judge: SortJudge = async (q, texts, instruct) => {
      if (!up) throw new Error('jev is down');
      return keywordSortJudge(q, texts, instruct);
    };
    await w.sortAll(judge);
    expect(w.bucketsBy(ACME.email)).toEqual(['alert']);
    expect(w.bucketsBy(SHOP.email).at(-1)).toBe('rest');
    expect(w.bucketsBy(BLOG.email).at(-1)).toBe('read');
    expect(w.chat.one<{ n: number }>('SELECT COUNT(*) AS n FROM mail_sort WHERE answers IS NOT NULL')!.n).toBe(0);
    up = true;
    w.sorter.start();
    await w.sorter.settled();
    expect(w.chat.one<{ n: number }>('SELECT COUNT(*) AS n FROM mail_sort WHERE answers IS NULL')!.n).toBe(0);
    expect(new Set(w.bucketsBy(SHOP.email))).toEqual(new Set(['record']));
  });

  test('new mail is sorted as it comes, and again when its body comes', async () => {
    const w = await world();
    await w.sortAll();
    const id = w.mid('<bank-1@x>');
    const came = next(w.hub, 'ingested', (e) => e.messageIds.includes(id));
    const bodied = next(w.hub, 'body', (e) => e.messageId === id);
    w.fake.deliver(ACC, { messageId: '<bank-1@x>', from: [BANK], to: [ME], subject: 'Harbour Bank', text: 'Your card payment failed. Please update your details.' });
    await came;
    await bodied;
    await w.sorter.settled();
    // The bank's subject says nothing; its text says act.
    expect(w.sortOf('<bank-1@x>')).toMatchObject({ with_body: 1, bucket: 'act' });
    // One sorted from its subject alone (its body not here yet) is sorted again when the body comes.
    w.chat.db.query(`UPDATE mail_sort SET with_body = 0, bucket = 'rest' WHERE message_id = ?`).run(id);
    w.hub.emit('body', { messageId: id });
    await w.sorter.settled();
    expect(w.sortOf('<bank-1@x>')).toMatchObject({ with_body: 1, bucket: 'act' });
  });
});

describe('unsubscribe suggestions', () => {
  const DEALS = { name: 'Deals Daily', email: 'deals@dealsdaily.example' };
  const DIGEST = { name: 'Town Digest', email: 'digest@town.example' };
  const seed = (put: (i: FakeInput) => void) => {
    const now = Date.now();
    for (let k = 0; k < 4; k++) put({ from: [DEALS], subject: `Spring sale: ${20 + k}% off`, receivedAt: now - (20 - k) * DAY, bulk: { listId: null, unsubscribe: '<mailto:leave@dealsdaily.example?subject=stop>', precedence: 'bulk', autoSubmitted: null } });
    for (let k = 0; k < 3; k++) put({ from: [DIGEST], subject: `This week in town ${k}`, receivedAt: now - (15 - k) * DAY, bulk: { listId: null, unsubscribe: '<https://town.example/prefs>', precedence: 'bulk', autoSubmitted: null } });
  };

  test('senders you rarely open, never ones whose mail you need unread or that you read', async () => {
    const w = await world(seed);
    await w.sortAll();
    const u = mailUnsubscriber(w.hub)!;
    const page = u.page();
    expect(page.suggestions.map((s) => [s.address, s.count, s.opened, s.method])).toEqual([
      [NEWS.email, 6, 0, 'one-click'],
      [DEALS.email, 4, 0, 'mailto'],
      [DIGEST.email, 3, 0, 'link'],
    ]);
    expect(page.suggestions[0]).toMatchObject({ name: 'Garden Weekly', lastOpenedAt: null });
    // Keep: no longer suggested, and listed as chosen so it can be taken back.
    u.record(DIGEST.email, 'kept', null, null);
    expect(u.page().suggestions.map((s) => s.address)).not.toContain(DIGEST.email);
    expect(u.page().chosen.map((c) => [c.address, c.state])).toEqual([[DIGEST.email, 'kept']]);
    u.forget(DIGEST.email);
    expect(u.page().suggestions.map((s) => s.address)).toContain(DIGEST.email);
  });

  test('one-click is one POST; a mailto goes out through the outbox; a plain link comes back to open', async () => {
    const w = await world(seed);
    await w.sortAll();
    const u = mailUnsubscriber(w.hub)!;
    const posts: { url: string; method?: string; body: unknown; type: string | null }[] = [];
    let status = 500;
    u.fetch = (async (url: string, init?: RequestInit) => {
      posts.push({ url: String(url), method: init?.method, body: init?.body, type: new Headers(init?.headers).get('content-type') });
      return new Response(null, { status });
    }) as typeof fetch;
    // The sender's server fails: nothing pretends it worked.
    expect(await u.unsubscribe(NEWS.email)).toMatchObject({ state: 'failed', method: 'one-click', error: "The sender's server answered 500" });
    status = 200;
    expect(await u.unsubscribe(NEWS.email)).toEqual({ state: 'done', method: 'one-click' });
    expect(posts.at(-1)).toEqual({ url: 'https://gardenclub.example/leave?u=1', method: 'POST', body: 'List-Unsubscribe=One-Click', type: 'application/x-www-form-urlencoded' });
    expect(await u.unsubscribe(DEALS.email)).toEqual({ state: 'done', method: 'mailto' });
    const out = w.hub.outbox.views();
    expect(out.map((o) => [o.to.map((t) => t.email), o.subject])).toEqual([[['leave@dealsdaily.example'], 'stop']]);
    expect(await u.unsubscribe(DIGEST.email)).toEqual({ state: 'opened', method: 'link', url: 'https://town.example/prefs' });
    expect(posts).toHaveLength(2);
    const page = u.page();
    expect(page.suggestions).toEqual([]);
    expect(new Map(page.chosen.map((c) => [c.address, c.state]))).toEqual(new Map([[NEWS.email, 'done'], [DEALS.email, 'done'], [DIGEST.email, 'opened']]));
    // A sender whose mail gives no way.
    await expect(u.unsubscribe(ACME.email)).rejects.toThrow('This sender gives no way to unsubscribe.');
  });
});
