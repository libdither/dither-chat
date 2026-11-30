/**
 * What a post can hold beyond words and pictures (docs/feed.md "What a post can hold"), through the hub with the demo
 * X account: a video's file and a link card's picture signed wherever the post sits, bookmarks, a vote in a poll and
 * the post as it then stands, a poll on a post being written, posts sent in a message (docs/rich-messages.md "Shared
 * posts") as the message's view and its preview, and a video's bytes served in ranges so it can be sought.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { postNativeId } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { DEMO_X_ACCOUNT, DemoX, X } from '../src/demo-x.ts';
import { postView, sharedLine, sharedOf } from '../src/feed.ts';
import { Posts } from '../src/posts.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { previewOfRow, Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-post-kinds-'));
let store: Store;
let acc: AccountRow;
let adapter: DemoX;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const sent: P.AdapterCommand[] = [];
const idn = (i: P.IdentityFact) => hubId('idn', 'x', i.nativeId);

function command<T>(cmd: P.AdapterCommand): Promise<T> {
  sent.push(cmd);
  return new Promise<T>((resolve, reject) => {
    if ('id' in cmd) pending.set(cmd.id, { resolve: resolve as (v: unknown) => void, reject });
    adapter.command(cmd);
  });
}
const ask = <T,>(cmd: object) => command<T>({ ...cmd, id: crypto.randomUUID() } as P.AdapterCommand);
const deps = () => ({ store, online: () => true, command: <T,>(_: string, cmd: object) => ask<T>(cmd) });
/** The account's capabilities with these left out, until put back. */
const without = (...caps: P.Capability[]) => {
  const had = store.account(acc.id)!.capabilities;
  store.updateAccount(acc.id, { capabilities: JSON.stringify((JSON.parse(had) as P.Capability[]).filter((c) => !caps.includes(c))) });
  return () => store.updateAccount(acc.id, { capabilities: had });
};

/** The demo's Following, as X gives it: one post of each kind is in it. */
let home: P.PostFact[] = [];
const byText = (re: RegExp) => {
  const p = home.find((p) => re.test(p.text));
  if (!p) throw new Error(`no demo post matches ${re}`);
  return p;
};
const logged = (post: string) => JSON.parse(store.one<{ extra: string }>('SELECT extra FROM message WHERE id = ?', hubId('msg', 'x', postNativeId(post)))!.extra).post as P.PostFact;

beforeAll(async () => {
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  acc = store.createAccount({ ...DEMO_X_ACCOUNT, adapter: 'demo', demo: true, config: { epoch: Date.now() } });
  const adir = join(dir, acc.id);
  mkdirSync(adir, { recursive: true });
  adapter = new DemoX(acc, adir);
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
  home = (await ask<P.HomePage>({ t: 'home', feed: 'following' })).items.map((i) => i.post);
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a post for the page', () => {
  const sign = (raw: string) => (raw.startsWith('nope:') ? null : `/media/signed/${encodeURIComponent(raw)}`);
  const video: P.PostFact = {
    id: '1',
    url: 'https://x.com/a/status/1',
    ts: 1,
    text: 'a clip',
    media: [{ kind: 'video', url: 'https://img.example/poster.jpg', durationMs: 4000, play: { url: 'https://video.example/clip.mp4', mime: 'video/mp4', width: 640, height: 360 } }],
    card: { url: 'https://site.example/page', title: 'A page', image: 'https://img.example/card.jpg', size: 'large' },
  };

  test("a video's file and a link card's picture go through the hub, as its poster does", () => {
    const v = postView(video, 'x', sign);
    expect(v.media![0]).toMatchObject({ url: sign('https://img.example/poster.jpg'), durationMs: 4000, play: { url: sign('https://video.example/clip.mp4'), mime: 'video/mp4', width: 640, height: 360 } });
    expect(v.card).toEqual({ url: 'https://site.example/page', title: 'A page', image: sign('https://img.example/card.jpg')!, size: 'large' });
  });

  test('…in the post it quotes and the post it reposts too', () => {
    const v = postView({ id: '2', url: 'u', ts: 2, text: '', repostOf: { ...video, id: '3', quoteOf: { ...video, id: '4' } } }, 'x', sign);
    for (const p of [v.repostOf!, v.repostOf!.quoteOf!]) {
      expect(p.media![0].play!.url).toBe(sign('https://video.example/clip.mp4')!);
      expect(p.card!.image).toBe(sign('https://img.example/card.jpg')!);
    }
  });

  test('a file the hub will not sign leaves the poster, which opens the post; a card that is no web address is left out', () => {
    const v = postView({ ...video, media: [{ ...video.media![0], play: { url: 'nope:clip', mime: 'video/mp4' } }], card: { url: 'javascript:alert(1)', title: 'x' } }, 'x', sign);
    expect(v.media![0].url).toBe(sign('https://img.example/poster.jpg')!);
    expect(v.media![0].play).toBeUndefined();
    expect(v.card).toBeUndefined();
    // A card whose picture cannot be signed keeps its words.
    expect(postView({ ...video, card: { url: 'https://site.example/', title: 'T', image: 'nope:pic' } }, 'x', sign).card).toEqual({ url: 'https://site.example/', title: 'T' });
  });

  test('the demo has one of each kind', () => {
    const has = (f: (p: P.PostFact) => unknown) => home.some((p) => !!f(p));
    expect(has((p) => p.media?.some((m) => m.kind === 'video' && m.play && m.durationMs))).toBe(true);
    expect(has((p) => p.media?.some((m) => m.kind === 'gif' && m.play))).toBe(true);
    expect(has((p) => p.media?.some((m) => m.warning))).toBe(true);
    expect(has((p) => p.card?.size === 'large' && p.card.image)).toBe(true);
    expect(has((p) => p.card?.size === 'small' && !p.card.kind)).toBe(true);
    expect(has((p) => p.card?.kind === 'audio')).toBe(true);
    expect(has((p) => p.poll && !p.poll.mine && !p.poll.ended)).toBe(true);
    expect(has((p) => p.poll?.mine?.length)).toBe(true);
    expect(has((p) => p.poll?.ended)).toBe(true);
    expect(has((p) => p.note)).toBe(true);
    expect(has((p) => p.edited)).toBe(true);
    expect(has((p) => p.quoteOf?.unavailable)).toBe(true);
    expect(has((p) => p.viewer?.bookmarked)).toBe(true);
    expect(has((p) => p.title && !p.place)).toBe(true);
    expect(has((p) => p.place)).toBe(true);
    expect(has((p) => p.replies === 'following')).toBe(true);
    // Never a card beside a poll: on X the poll is the card.
    expect(has((p) => p.poll && p.card)).toBe(false);
  });
});

describe('bookmarks', () => {
  test('a bookmark is one press: X is told, the logged post says so and counts one more; taking it off goes back', async () => {
    const posts = new Posts(deps());
    const p = byText(/gossip write-up/);
    await posts.thread('x', p.id);
    const r = await posts.act('x', p.id, 'bookmark');
    expect(sent.at(-1)).toMatchObject({ t: 'postAct', post: p.id, act: 'bookmark' });
    expect(r.viewer.bookmarked).toBe(true);
    expect(logged(p.id).viewer).toMatchObject({ bookmarked: true });
    const off = await posts.act('x', p.id, 'unbookmark');
    expect(off.viewer.bookmarked).toBe(false);
    expect(logged(p.id).viewer).toMatchObject({ bookmarked: false });
  });

  test('a post with a count of bookmarks counts yours, once', async () => {
    const posts = new Posts(deps());
    const p = byText(/Ten seconds from the rehearsal/);
    await posts.thread('x', p.id);
    const before = logged(p.id).counts!.bookmarks!;
    await posts.act('x', p.id, 'bookmark');
    await posts.act('x', p.id, 'bookmark');
    expect(logged(p.id).counts!.bookmarks).toBe(before + 1);
    await posts.act('x', p.id, 'unbookmark');
    expect(logged(p.id).counts!.bookmarks).toBe(before);
  });

  test('an account that cannot keep bookmarks is not asked', async () => {
    const posts = new Posts(deps());
    const back = without('postBookmarks');
    const n = sent.length;
    await expect(posts.act('x', byText(/gossip write-up/).id, 'bookmark')).rejects.toThrow(/bookmark/i);
    expect(sent.length).toBe(n);
    back();
  });
});

describe('a vote in a poll', () => {
  test('goes to X once, and the post as logged then has your vote and the new counts', async () => {
    const posts = new Posts(deps());
    const p = byText(/reading group do next/);
    await posts.thread('x', p.id);
    const before = logged(p.id).poll!;
    expect(before.mine).toBeUndefined();
    const r = await posts.vote('x', p.id, ['2']);
    expect(sent.at(-1)).toMatchObject({ t: 'postVote', post: p.id, options: ['2'] });
    expect(r.accountId).toBe(acc.id);
    expect(r.post.poll).toMatchObject({ mine: ['2'], voters: before.voters! + 1 });
    expect(r.post.poll!.counts!['2']).toBe(before.counts!['2']! + 1);
    // What the answer left out of the post as logged stays.
    expect(logged(p.id)).toMatchObject({ text: p.text, author: p.author, poll: { mine: ['2'] } });
    // And a thread read after has it.
    expect((await posts.thread('x', p.id)).focal!.poll!.mine).toEqual(['2']);
  });

  test('a second vote, a closed poll and a choice that is not one are refused before X is asked', async () => {
    const posts = new Posts(deps());
    const voted = byText(/reading group do next/);
    const closed = byText(/Tabs or spaces/);
    const open = byText(/push or by pull/);
    await posts.thread('x', closed.id);
    await posts.thread('x', open.id);
    const n = sent.length;
    await expect(posts.vote('x', voted.id, ['1'])).rejects.toThrow(/already voted/);
    await expect(posts.vote('x', closed.id, ['1'])).rejects.toThrow('This poll has ended.');
    // The demo's own vote from the start is one too.
    await expect(posts.vote('x', open.id, ['1'])).rejects.toThrow(/already voted/);
    await expect(posts.vote('x', voted.id, [])).rejects.toThrow(/choices/);
    await expect(posts.vote('x', voted.id, 'one')).rejects.toThrow(/choices/);
    await expect(posts.vote('x', byText(/gossip write-up/).id, ['1'])).rejects.toThrow('That post has no poll.');
    await expect(posts.vote('mastodon', '1', ['1'])).rejects.toThrow(/no polls/);
    expect(sent.length).toBe(n);
  });

  test("a poll made here can be voted in, more than one choice or an unknown one is refused, and X's refusal is said in its words", async () => {
    const posts = new Posts(deps());
    const made = await posts.publish('x', { text: 'Which day for the plot?', poll: { options: ['Saturday', 'Sunday'], minutes: 60 }, key: 'poll-1' });
    expect(sent.filter((c) => c.t === 'publish').at(-1)).toMatchObject({ text: 'Which day for the plot?', poll: { options: ['Saturday', 'Sunday'], minutes: 60 } });
    expect(made.poll).toMatchObject({ question: '', options: [{ id: '1', text: 'Saturday' }, { id: '2', text: 'Sunday' }], voters: 0 });
    expect(made.poll!.expires).toBeGreaterThan(Date.now() + 59 * 60_000);
    const n = sent.length;
    await expect(posts.vote('x', made.id, ['1', '2'])).rejects.toThrow('This poll takes one choice.');
    await expect(posts.vote('x', made.id, ['9'])).rejects.toThrow('Not a choice of this poll.');
    expect(sent.length).toBe(n);
    adapter.command({ t: 'action', id: 'f1', action: 'failNextAct' });
    await expect(posts.vote('x', made.id, ['1'])).rejects.toThrow('X said no (the demo was asked to refuse this one)');
    expect(logged(made.id).poll!.mine).toBeUndefined();
    expect((await posts.vote('x', made.id, ['1'])).post.poll).toMatchObject({ mine: ['1'], voters: 1, counts: { 1: 1, 2: 0 } });
  });

  test('an account that cannot vote is not asked', async () => {
    const posts = new Posts(deps());
    const made = await posts.publish('x', { text: 'Another one?', poll: { options: ['Yes', 'No'], minutes: 5 }, key: 'poll-2' });
    const back = without('postVote');
    const n = sent.length;
    await expect(posts.vote('x', made.id, ['1'])).rejects.toThrow(/vote in polls/);
    expect(sent.length).toBe(n);
    back();
  });
});

describe('a poll on a post being written', () => {
  test("is checked against X's limits before anything is sent", async () => {
    const posts = new Posts(deps());
    const n = sent.length;
    const poll = (options: unknown, minutes: unknown = 60, more: object = {}) => posts.publish('x', { text: 'A question', poll: { options, minutes }, ...more });
    await expect(poll(['Only one'])).rejects.toThrow('A poll needs at least 2 choices.');
    await expect(poll(['1', '2', '3', '4', '5'])).rejects.toThrow('A poll on X has at most 4 choices.');
    await expect(poll(['Yes', ' '])).rejects.toThrow('A choice is empty.');
    await expect(poll(['Yes', 'x'.repeat(26)])).rejects.toThrow('A choice is at most 25 characters on X.');
    await expect(poll(['Yes', 'yes'])).rejects.toThrow('Two choices say the same.');
    await expect(poll(['Yes', 'No'], 4)).rejects.toThrow('A poll on X runs from 5 minutes to 7 days.');
    await expect(poll(['Yes', 'No'], 8 * 24 * 60)).rejects.toThrow('A poll on X runs from 5 minutes to 7 days.');
    await expect(poll(['Yes', 'No'], '60')).rejects.toThrow('How long does the poll run?');
    await expect(poll('Yes, No')).rejects.toThrow('A poll needs its choices.');
    await expect(poll(['Yes', 'No'], 60, { quote: byText(/gossip write-up/).id })).rejects.toThrow('A poll on X goes without a quoted post.');
    expect(sent.length).toBe(n);
  });

  test('goes trimmed; an account that cannot make one is not asked', async () => {
    const posts = new Posts(deps());
    await posts.publish('x', { text: 'Tea or coffee?', poll: { options: [' Tea ', 'Coffee'], minutes: 1440 } });
    expect(sent.at(-1)).toMatchObject({ t: 'publish', poll: { options: ['Tea', 'Coffee'], minutes: 1440 } });
    const back = without('postPoll');
    const n = sent.length;
    await expect(posts.publish('x', { text: 'Tea or coffee, again?', poll: { options: ['Tea', 'Coffee'], minutes: 60 } })).rejects.toThrow(/cannot post a poll/);
    expect(sent.length).toBe(n);
    back();
  });
});

describe('posts sent in a message', () => {
  const group = () => store.one<{ id: string }>(`SELECT id FROM conversation WHERE network = 'x' AND shape = 'group'`)!.id;
  const views = () => store.messages(group(), null, 100).messages;

  test('come in the message\'s view as the feed\'s posts do: authors as hub ids, files signed, one gone in its words', () => {
    const ms = views();
    const withWords = ms.find((m) => /water rota/.test(m.body))!;
    expect(withWords.shared).toHaveLength(1);
    expect(withWords.shared![0]).toMatchObject({ author: idn(X.ravi), poll: { mine: ['2'] } });
    const alone = ms.find((m) => !m.body && m.shared?.length)!;
    expect(alone.shared!.map((p) => !!p.unavailable)).toEqual([false, true]);
    const clip = alone.shared![0].media![0];
    expect(clip.play!.url).toMatch(/^\/media\/[\w-]+\/[\w-]+\?a=/);
    expect(clip.url.startsWith('data:image/svg+xml')).toBe(true);
    expect(alone.shared![1]).toMatchObject({ text: '', unavailable: 'This Post is from an account that no longer exists.' });
    // A message with none has no key at all.
    expect('shared' in ms.find((m) => /gate code/.test(m.body))!).toBe(false);
  });

  test('their authors are among the identities the page gets, so names draw', () => {
    const ids = new Set(store.identitiesOf(views()).map((i) => i.id));
    expect(ids.has(idn(X.quinn))).toBe(true);
    expect(ids.has(idn(X.ravi))).toBe(true);
  });

  test('a message of only a post says "Shared a post" and its first words where a list shows one line', () => {
    const row = store.one<{ body: string; kind: string; extra: string }>(`SELECT body, kind, extra FROM message WHERE conversation_id = ? AND body = '' AND extra LIKE '%"shared"%'`, group())!;
    expect(previewOfRow(row)).toBe('Shared a post: Ten seconds from the rehearsal: the slide that is only a list.');
    // Its own words win; a long post is cut; one with no words still says what it is.
    expect(previewOfRow({ body: 'look', kind: 'text', extra: row.extra })).toBe('look');
    const long = sharedLine({ shared: [{ id: '1', url: 'u', ts: 1, text: 'word '.repeat(40) }] })!;
    expect(long.length).toBe('Shared a post: '.length + 80);
    expect(long.endsWith('…')).toBe(true);
    expect(sharedLine({ shared: [{ id: '1', url: 'u', ts: 0, text: '', unavailable: 'Gone.' }] })).toBe('Shared a post');
    expect(sharedLine({ shared: [{ id: '1', url: 'u', ts: 1, text: '', repostOf: { id: '2', url: 'u', ts: 1, text: 'the original' } }] })).toBe('Shared a post: the original');
    expect(sharedLine({})).toBeNull();
    expect(sharedOf({ shared: [null, 'x', { id: 7 }, { id: 'ok', url: 'u', ts: 1, text: '' }] })).toHaveLength(1);
  });

  test("the group's notices name people, its calls are lines, and a timer, a GIF and a voice message are kept", () => {
    const ms = views();
    expect(ms.find((m) => m.kind === 'system')!.body).toBe(`<@${X.alice.nativeId}> added you, <@${X.ravi.nativeId}>.`);
    expect(ms.filter((m) => m.kind === 'call').map((m) => m.body)).toEqual(['📞 Missed voice call', '📹 Video call, 1:01']);
    expect(ms.find((m) => /gate code/.test(m.body))!.disappears).toBe(7 * 24 * 3600);
    expect(ms.some((m) => m.attachments.some((a) => a.gif && a.kind === 'video'))).toBe(true);
    expect(ms.some((m) => m.attachments.some((a) => a.voice?.seconds === 10))).toBe(true);
    expect(ms.find((m) => /Saturday watering/.test(m.body))!.receipts).toMatchObject({ read: 1, latest: { identityId: idn(X.alice), state: 'read' } });
    expect(ms.find((m) => /Plot 14 is ours/.test(m.body))!.embeds[0]).toMatchObject({ url: 'https://allotments.example/plots/14', title: 'Plot 14, north row', provider: 'allotments.example' });
  });
});

describe('the hub', () => {
  let hub: HubServer;
  let port = 0;
  const req = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  const post = (path: string, b: unknown) => req(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  beforeAll(() => {
    const sup = { authorize: () => null, online: () => true, command: (_: string, c: P.AdapterCommand) => command({ ...c, id: crypto.randomUUID() } as P.AdapterCommand) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
    port = hub.start().port!;
  });
  afterAll(() => hub.stop());

  test('POST /api/posts/x/:id/vote votes and answers the post with the account it went as; a bad body is refused', async () => {
    const made = await new Posts(deps()).publish('x', { text: 'Route by hand or by script?', poll: { options: ['Hand', 'Script'], minutes: 30 } });
    const n = sent.length;
    expect((await post(`/api/posts/x/${made.id}/vote`, {})).status).toBe(400);
    expect((await post(`/api/posts/x/${made.id}/vote`, { options: ['3'] })).status).toBe(400);
    expect((await post(`/api/posts/nowhere/${made.id}/vote`, { options: ['1'] })).status).toBe(404);
    expect(sent.length).toBe(n);
    const res = await post(`/api/posts/x/${made.id}/vote`, { options: ['2'] });
    expect(res.status).toBe(200);
    const r = (await res.json()) as { post: P.PostView; accountId: string };
    expect(r.accountId).toBe(acc.id);
    expect(r.post.poll).toMatchObject({ mine: ['2'], voters: 1 });
    const again = await post(`/api/posts/x/${made.id}/vote`, { options: ['1'] });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/already voted/);
  });

  test('POST /api/posts/x/:id/act takes a bookmark, and publish a poll', async () => {
    const p = byText(/gossip write-up/);
    const res = await post(`/api/posts/x/${p.id}/act`, { act: 'bookmark' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { viewer: P.PostViewer }).viewer.bookmarked).toBe(true);
    await post(`/api/posts/x/${p.id}/act`, { act: 'unbookmark' });
    const made = await post('/api/posts/x/publish', { text: 'North row or south row?', poll: { options: ['North', 'South'], minutes: 60 } });
    expect(made.status).toBe(200);
    expect(((await made.json()) as P.PostView).poll!.options.map((o) => o.text)).toEqual(['North', 'South']);
    expect((await post('/api/posts/x/publish', { text: 'One choice?', poll: { options: ['North'], minutes: 60 } })).status).toBe(422);
  });

  test("a video's bytes come whole, or the part asked for, so the player can seek", async () => {
    const clip = byText(/Ten seconds from the rehearsal/).media![0].play!.url;
    const path = store.mediaUrl(clip, acc.id)!;
    const whole = await req(path);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/webm');
    const bytes = new Uint8Array(await whole.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(50_000);
    const part = await req(path, { headers: { range: 'bytes=1000-1999' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 1000-1999/${bytes.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.subarray(1000, 2000));
    const tail = await req(path, { headers: { range: `bytes=${bytes.length - 500}-` } });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.subarray(bytes.length - 500));
  });
});
