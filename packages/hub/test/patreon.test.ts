/**
 * Patreon from a patron's side (docs/feed.md "Patreon"), through the demo world's account (demo-patreon.ts): the
 * Following timeline of creators' posts, a locked post with its lock, a post's files through the hub's media path,
 * comment threads, likes, a poll voted in once, comments as the only thing written from here, the notifications
 * read-only in Patreon's words, and the chats: a space per creator, its community chat, a thread and a direct message.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DEMO_PATREON_ACCOUNT, DemoPatreon } from '../src/demo-patreon.ts';
import { feedRefusalFor, postView } from '../src/feed.ts';
import { Posts } from '../src/posts.ts';
import { mediaSigner } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Timelines } from '../src/timelines.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-patreon-'));
let store: Store;
let adapter: DemoPatreon;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const sent: { accountId: string; cmd: Record<string, any> }[] = [];
const ACC = DEMO_PATREON_ACCOUNT.id;

function command<T>(accountId: string, cmd: object): Promise<T> {
  const id = crypto.randomUUID();
  sent.push({ accountId, cmd });
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    adapter.command({ ...cmd, id } as P.AdapterCommand);
  });
}
let posts: Posts;
let tl: Timelines;

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  const acc = store.createAccount({ ...DEMO_PATREON_ACCOUNT, adapter: 'demo', demo: true, config: { epoch: Date.now() } });
  const adir = join(dir, acc.id);
  mkdirSync(adir, { recursive: true });
  adapter = new DemoPatreon(acc, adir);
  store.db.transaction(() =>
    adapter.start((ev) => {
      if (ev.t === 'reply') {
        const p = pending.get(ev.id);
        pending.delete(ev.id);
        if (ev.ok) p?.resolve(ev.result);
        else p?.reject(new Error(ev.error));
        return;
      }
      store.ingest(store.account(acc.id)!, ev);
    }),
  )();
  store.flush();
  posts = new Posts({ store, online: () => true, command });
  tl = new Timelines({ store, posts, online: () => true, command });
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const byTitle = async (title: string) => (await tl.read(`${ACC}:following`)).entries.find((e) => e.post.title === title)!.post;

describe('the Feed', () => {
  test('one timeline, Following, of the creators\' posts, each in its creator\'s place; no For you', async () => {
    expect(tl.sources().accounts.find((a) => a.accountId === ACC)).toMatchObject({ network: 'patreon', home: true, publish: true });
    const v = await tl.read(`${ACC}:following`);
    expect(v.entries.length).toBe(4);
    expect(v.entries.every((e) => e.post.title && e.post.place?.id.startsWith('campaign:') && e.post.url.startsWith('https://www.patreon.com/posts/'))).toBe(true);
    await expect(tl.read(`${ACC}:foryou`)).rejects.toMatchObject({ status: 404, message: 'Patreon has no foryou timeline.' });
    // Following, the built-in mix, takes it.
    expect((await tl.read('following')).entries.some((e) => e.network === 'patreon')).toBe(true);
  });

  test('a locked post keeps its teaser and its lock: the tier, the price and where it unlocks', async () => {
    const p = await byTitle("Bonus: director's commentary for season two");
    expect(p.locked).toEqual({ reason: 'Join Lantern Bearer to unlock', minAmount: 500, currency: 'USD', url: 'https://www.patreon.com/hollowpine/membership' });
    expect(p.text).toStartWith('Two hours of me');
  });

  test("a post's files come with their names, kinds, sizes and the audio's length", async () => {
    const p = await byTitle('Episode 12: The Lantern Keeper');
    expect(p.files?.map((f) => [f.name, f.mime])).toEqual([
      ['Episode 12 - The Lantern Keeper.mp3', 'audio/wav'],
      ['Episode 12 script.pdf', 'application/pdf'],
    ]);
    expect(p.files?.[0]).toMatchObject({ bytes: 31_457_280, durationMs: 32 * 60_000 + 14_000 });
  });

  test('a file goes through the hub\'s media path as a picture does; an unlock link that is not http(s) is dropped', () => {
    const sign = mediaSigner('s');
    const v = postView({ id: '1', url: 'https://www.patreon.com/posts/1', ts: 1, text: '', files: [{ name: 'a.mp3', url: 'https://c10.example/a.mp3' }], locked: { reason: 'Paid members', url: 'javascript:alert(1)' } }, 'patreon', (u) => sign(u, ACC));
    expect(v.files?.[0]?.url).toStartWith('/media/');
    expect(v.files?.[0]?.name).toBe('a.mp3');
    expect(v.locked).toEqual({ reason: 'Paid members' });
  });
});

describe('threads, likes, polls and comments', () => {
  test("a post's comments and a reply to one, opened as a thread", async () => {
    const ep = await byTitle('Episode 12: The Lantern Keeper');
    const t = await posts.thread('patreon', ep.id);
    const all = t.replies.flat();
    expect(all.map((c) => c.id).sort()).toEqual(['c-5501', 'c-5502', 'c-5503', 'c-5504']);
    const answer = all.find((c) => c.id === 'c-5503')!;
    expect(answer.replyTo?.id).toBe('c-5502');
    const sub = await posts.thread('patreon', 'c-5503');
    expect(sub.ancestors.map((p) => p.id)).toEqual([ep.id, 'c-5502']);
  });

  test('a like takes back; a repost is refused before anything is sent', async () => {
    const ep = await byTitle('Episode 12: The Lantern Keeper');
    expect((await posts.act('patreon', ep.id, 'like')).viewer.liked).toBe(true);
    expect((await posts.act('patreon', ep.id, 'unlike')).viewer.liked).toBe(false);
    const before = sent.length;
    await expect(posts.act('patreon', ep.id, 'repost')).rejects.toMatchObject({ status: 409 });
    expect(sent.length).toBe(before);
  });

  test("a creator's poll is voted in once", async () => {
    const poll = await byTitle('Which region should I map next?');
    const r = await posts.vote('patreon', poll.id, ['c1']);
    expect(r.post.poll?.mine).toEqual(['c1']);
    expect(r.post.poll?.voters).toBe(123);
    await expect(posts.vote('patreon', poll.id, ['c2'])).rejects.toThrow('You already voted in this poll: Patreon takes one vote for good.');
  });

  test('only comments: no new post (409, nothing sent), a comment on a post and a reply to a comment', async () => {
    const before = sent.length;
    await expect(posts.publish('patreon', { text: 'A new post', key: 'p1' })).rejects.toMatchObject({ status: 409, message: 'Patreon takes only comments from here: answer a post or a comment.' });
    expect(sent.length).toBe(before);
    const ep = await byTitle('Episode 12: The Lantern Keeper');
    const c = await posts.publish('patreon', { text: 'Loved the storm.', replyTo: ep.id, key: 'p2' });
    expect(c.replyTo?.id).toBe(ep.id);
    const r = await posts.publish('patreon', { text: 'Same here.', replyTo: 'c-5501', key: 'p3' });
    expect(r.root).toBe(ep.id);
    await expect(posts.publish('patreon', { text: 'with a picture', replyTo: ep.id, key: 'p4', media: [{ kind: 'image', mime: 'image/png', path: 'nowhere.png', name: 'p.png', size: 1 }] })).rejects.toMatchObject({ status: 422 });
  });
});

describe('notifications and chats', () => {
  test("the notifications say what Patreon says, and are read-only in Patreon's words", () => {
    const conv = tl.sources().accounts.find((a) => a.accountId === ACC)!.feedConvId!;
    const msgs = store.db.query('SELECT body, extra FROM message WHERE conversation_id = ? ORDER BY ts').all(conv) as { body: string; extra: string }[];
    expect(msgs.map((m) => JSON.parse(m.extra).feed.type)).toEqual(['other', 'like', 'reply']);
    expect(msgs[0]!.body).toBe('Hollow Pine Audio posted Episode 12: The Lantern Keeper');
    expect(feedRefusalFor(store.db, conv)).toBe("Patreon's notifications are read-only here: answer on Patreon");
  });

  test('each creator is a space with its community chat; a thread hangs off the chat; a DM with a creator', () => {
    const spaces = store.db.query("SELECT native_id, name FROM space WHERE network = 'patreon' ORDER BY native_id").all() as { native_id: string; name: string }[];
    expect(spaces).toEqual([
      { native_id: 'campaign:70101', name: 'Hollow Pine Audio' },
      { native_id: 'campaign:70102', name: 'Tamsin Draws Maps' },
    ]);
    const convs = store.db.query("SELECT c.native_id, c.shape, p.native_id AS parent FROM conversation c LEFT JOIN conversation p ON p.id = c.parent_id WHERE c.network = 'patreon' AND c.variant NOT IN ('feed', 'posts') ORDER BY c.native_id").all() as { native_id: string; shape: string; parent: string | null }[];
    expect(convs).toEqual([
      { native_id: 'community_chat_lounge:hp-lounge-70101', shape: 'channel', parent: null },
      { native_id: 'community_chat_lounge:hp-lounge-70101|msg-hp-3', shape: 'thread', parent: 'community_chat_lounge:hp-lounge-70101' },
      { native_id: 'community_chat_lounge:tm-room-70102', shape: 'channel', parent: null },
      { native_id: 'dm_creator_to_fan:70102-90001', shape: 'direct', parent: null },
    ]);
  });
});
