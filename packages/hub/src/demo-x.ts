/**
 * The demo world's X account (docs/feed.md): a feed of notifications about your posts, one message per actor as
 * packages/protocol/src/feed.ts says, `personAbout` events for the people in it, and their recent posts when a profile
 * asks. Everyone and everything here is made up.
 *
 * The feed, newest first: a reply, five likes on one post, a repost of it, a quote, a mention, two follows, two likes
 * on another post. The newest four arrive live on the first run, so triage decides them (reply, mention and quote
 * at most a silent row on the list; likes never).
 *
 * Its Following also holds one post of each kind a post can be (docs/feed.md "What a post can hold": `kindPosts`), and
 * its messages one group conversation with posts shared into it, calls and notices (`groupMessages`). It answers
 * votes, bookmarks, a poll on a new post and follows, and serves the demo's video file through `fetchMedia`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import type { AccountRow } from './store.ts';
import type { InprocAdapter } from './supervisor.ts';

export const DEMO_X_ACCOUNT = { id: 'acc_demo-x', network: 'x' as const, label: 'personal', color: '#8899A6' };
/** A second X account (docs/feed.md "The Feed page"): posting as several accounts, a post followed through both. */
export const DEMO_X2_ACCOUNT = { id: 'acc_demo-x2', network: 'x' as const, label: 'work', color: '#0B7285' };

const pic = (bg: string, fg: string, letter: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${bg}"/><text x="32" y="42" font-family="sans-serif" font-size="30" font-weight="700" text-anchor="middle" fill="${fg}">${letter}</text></svg>`)}`;
/** A wide picture for a post. */
const shot = (bg: string, body: string, w = 640, h = 360) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${bg}"/>${body}</svg>`)}`;

const xid = (n: number) => String(1_600_000_000_000_000_000n + BigInt(n) * 7_919n);
const person = (n: number, handle: string, displayName: string, bg: string, fg = '#fff'): P.IdentityFact => ({ nativeId: xid(n), handle, displayName, avatarUrl: pic(bg, fg, displayName[0]) });

export const X = {
  self: person(1, 'zyan_demo', 'Zyan', '#F7D154', '#2b2b33'),
  alice: person(2, 'alicechen_dev', 'Alice Chen', '#e86a92'),
  ravi: person(3, 'ravi_routes', 'Ravi', '#5c7cfa'),
  quinn: person(4, 'quinnwrites', 'Quinn', '#0dbd8b'),
  maya: person(5, 'maya_k', 'Maya K.', '#f2a541', '#2b2b33'),
  theo: person(6, 'theo_builds', 'Theo', '#7c5cff'),
  nora: person(7, 'nora_on_nets', 'Nora', '#d9480f'),
  lee: person(8, 'lee_sheaves', 'Lee', '#263238', '#7fd1ae'),
  sam: person(9, 'samdoesmath', 'Sam', '#5277c3'),
  /** The second account's own identity. */
  work: person(10, 'work_demo', 'Work account', '#0b7285'),
};
type Who = keyof typeof X;

const MIN = 60_000;
const url = (who: P.IdentityFact, id: string) => `https://x.com/${who.handle}/status/${id}`;
const pid = (n: number) => String(1_900_000_000_000_000_000n + BigInt(n) * 104_729n);

/** A post at `min` minutes before the epoch. */
function post(epoch: number, n: number, who: P.IdentityFact, min: number, text: string, x: Partial<P.PostFact> = {}): P.PostFact {
  const id = pid(n);
  return { id, url: url(who, id), ts: epoch - min * MIN, author: who.nativeId, text, ...x };
}

const ROUTING = shot('#1f2a4a', `<g stroke="#5cc8ff" stroke-width="4" fill="none"><path d="M60 300 C 180 80, 300 320, 420 120 S 560 200, 600 60"/></g><g fill="#f7d154">${[[60, 300], [180, 170], [300, 230], [420, 120], [600, 60]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="12"/>`).join('')}</g><text x="40" y="50" font-family="sans-serif" font-size="28" fill="#e6eefc">greedy routing, 1M nodes</text>`);
const SHEAF = shot('#fff1d6', `<g fill="none" stroke="#7a4b2a" stroke-width="5"><ellipse cx="320" cy="250" rx="220" ry="60"/><path d="M180 240 L180 90 M320 250 L320 70 M460 240 L460 90"/></g><g fill="#e86a92"><circle cx="180" cy="90" r="14"/><circle cx="320" cy="70" r="14"/><circle cx="460" cy="90" r="14"/></g>`);
const DESK = shot('#2f5d7c', `<rect x="120" y="120" width="400" height="200" rx="14" fill="#26313f"/><rect x="150" y="145" width="340" height="150" fill="#9ec5e8"/><circle cx="560" cy="80" r="40" fill="#ffd36e"/>`);

/** Your posts, the ones the feed is about. */
function yourPosts(epoch: number) {
  const me = X.self;
  return {
    routing: post(epoch, 1, me, 300, 'Greedy routing in dither now holds stretch under 1.3 on a million-node graph. Write-up and the simulator are in the repo, numbers in the thread below.', {
      media: [{ kind: 'image', url: ROUTING, width: 640, height: 360, alt: 'A path hopping across five nodes' }],
      counts: { replies: 4, reposts: 3, likes: 41, quotes: 1, views: 3120 },
    }),
    sheaves: post(epoch, 2, me, 2 * 24 * 60, 'Sheafification is just "glue what agrees locally". Everything else is bookkeeping.', { counts: { replies: 2, reposts: 1, likes: 17, quotes: 1, views: 980 } }),
    desk: post(epoch, 3, me, 6 * 24 * 60, 'New desk, new monitor, same unfinished TODO list.', { media: [{ kind: 'image', url: DESK, width: 640, height: 360 }], counts: { likes: 9, views: 400 } }),
  };
}

interface Item {
  min: number;
  who: Who;
  item: P.FeedItem;
  body: string;
  nativeId: string;
}

/** The feed, oldest first. */
function feed(epoch: number): Item[] {
  const mine = yourPosts(epoch);
  const like = (who: Who, p: P.PostFact, min: number): Item => ({ min, who, nativeId: `like:${p.id}:${X[who].nativeId}`, body: 'liked your post', item: { type: 'like', post: p, url: p.url } });
  const theirs = (who: Who, n: number, min: number, text: string, x: Partial<P.PostFact> = {}) => post(epoch, n, X[who], min, text, x);
  const reply = theirs('ravi', 20, 40, 'Does it hold up under churn? Curious what happens when a fifth of the nodes leave at once.', { replyTo: { id: mine.routing.id, author: X.self.nativeId }, counts: { likes: 3 } });
  const quote = theirs('lee', 21, 26 * 60, 'This is the cleanest one-line summary of sheaves I have seen.', { quoteOf: mine.sheaves, counts: { likes: 12, reposts: 2 } });
  const mention = theirs('sam', 22, 10 * 60, `@${X.self.handle} you would like this paper on discrete Morse theory for routing tables`, { media: [{ kind: 'image', url: SHEAF, width: 640, height: 360, alt: 'A sheaf over a circle' }] });
  return [
    like('nora', mine.sheaves, 40 * 60),
    like('alice', mine.sheaves, 38 * 60),
    { min: 26 * 60, who: 'lee', nativeId: `quote:${quote.id}`, body: quote.text, item: { type: 'quote', post: mine.sheaves, theirs: quote, url: quote.url } },
    { min: 20 * 60, who: 'lee', nativeId: `follow:${X.lee.nativeId}`, body: 'followed you', item: { type: 'follow', url: `https://x.com/${X.lee.handle}` } },
    { min: 19 * 60, who: 'sam', nativeId: `follow:${X.sam.nativeId}`, body: 'followed you', item: { type: 'follow', url: `https://x.com/${X.sam.handle}` } },
    { min: 10 * 60, who: 'sam', nativeId: `mention:${mention.id}`, body: mention.text, item: { type: 'mention', theirs: mention, url: mention.url } },
    { min: 200, who: 'nora', nativeId: `repost:${mine.routing.id}:${X.nora.nativeId}`, body: 'reposted your post', item: { type: 'repost', post: mine.routing, url: mine.routing.url } },
    like('alice', mine.routing, 180),
    like('ravi', mine.routing, 150),
    like('quinn', mine.routing, 120),
    like('maya', mine.routing, 90),
    like('theo', mine.routing, 60),
    { min: 40, who: 'ravi', nativeId: `reply:${reply.id}`, body: reply.text, item: { type: 'reply', post: mine.routing, theirs: reply, url: reply.url } },
  ];
}
/** The newest this many arrive live on the first run. */
const LIVE = 4;

const BIO: Record<Who, { bio: string; followers: number; following: number; posts: number; followsYou?: boolean; location?: string }> = {
  self: { bio: 'Building dither: one inbox for every network. Routing, sheaves, sheep.', followers: 812, following: 301, posts: 2210 },
  alice: { bio: 'Distributed systems at a small company. Rust, coffee, long walks. https://alicechen.dev/notes', followers: 2310, following: 512, posts: 8120, followsYou: true },
  ravi: { bio: 'Routing protocols and the people who break them.', followers: 640, following: 220, posts: 1900, followsYou: true },
  quinn: { bio: 'Writer. Mostly about software, sometimes about birds. quinnwrites.blog, code at github.com/quinn-dev', followers: 15200, following: 870, posts: 22100 },
  maya: { bio: 'PhD student, networks and graphs.', followers: 410, following: 390, posts: 760, followsYou: true },
  theo: { bio: 'I make small tools for big repos.', followers: 980, following: 1020, posts: 5400 },
  nora: { bio: 'Networks researcher. Opinions are cached.', followers: 3300, following: 610, posts: 12000, followsYou: true },
  lee: { bio: 'Category theory for working programmers.', followers: 5100, following: 140, posts: 3100, followsYou: true },
  sam: { bio: 'Math, mostly discrete.', followers: 220, following: 180, posts: 640, followsYou: true },
  work: { bio: 'The work account: release notes, talks, hiring.', followers: 120, following: 80, posts: 210 },
};

/** Who the accounts follow from the start: Alice and Nora, who follow back, and Quinn, who does not. */
const FOLLOWED: readonly Who[] = ['alice', 'nora', 'quinn'];

/**
 * Someone's profile as the network shows it, without posts (what a `personAbout` event carries). `following`: whether
 * the account follows them now, when that changed here.
 */
function aboutOf(who: Who, following: boolean = FOLLOWED.includes(who)): P.PersonAbout {
  const b = BIO[who];
  const i = X[who];
  return {
    displayName: i.displayName,
    handle: i.handle,
    avatar: i.avatarUrl,
    bio: b.bio,
    createdAt: Date.UTC(2014 + (Number(i.nativeId.slice(-2)) % 9), Number(i.nativeId.slice(-3, -1)) % 12, 3),
    counts: { followers: b.followers, following: b.following, posts: b.posts },
    // You follow Alice and Nora, who follow you back (Friends, docs/profile.md "Connections"), and Quinn, who does not.
    ...(who === 'self' || who === 'work' ? {} : { followsYou: !!b.followsYou, relationship: following ? ('following' as const) : ('stranger' as const) }),
    links: [{ label: 'Website', value: `${i.handle}.example`, url: `https://${i.handle}.example` }],
  };
}

/** Their recent posts, newest first, a pinned one first. */
function postsOf(who: Who, epoch: number): P.PostFact[] {
  const i = X[who];
  const mine = yourPosts(epoch);
  const base = 100 + Object.keys(X).indexOf(who) * 10;
  if (who === 'self') return [{ ...mine.routing, pinned: true }, mine.sheaves, mine.desk];
  const own = (n: number, min: number, text: string, x: Partial<P.PostFact> = {}) => post(epoch, base + n, i, min, text, x);
  const pinned = own(0, 30 * 24 * 60, `${BIO[who].bio} Pinned: what I am working on this year.`, { pinned: true, counts: { likes: 120, reposts: 14, replies: 9, views: 20_400 } });
  const fresh = own(1, 75, who === 'ravi' ? 'Churn is the whole problem. Everything else is a routing table.' : `Notes from today: ${['less is more', 'measure twice', 'ship it', 'read the paper first'][base % 4]}.`, { counts: { likes: 8, replies: 1, views: 610 } });
  const repost: P.PostFact = { ...own(2, 170, ''), repostOf: mine.routing };
  const replied = own(3, 9 * 60, 'Agreed, and the second graph says it better than the first.', { replyTo: { id: pid(999), author: X.quinn.nativeId }, counts: { likes: 2 } });
  const quoted = own(4, 30 * 60, 'Worth reading twice.', { quoteOf: post(epoch, 998, X.quinn, 31 * 60, 'Every abstraction leaks; the good ones leak where you can see it.', { counts: { likes: 300 } }), media: [{ kind: 'image', url: DESK, width: 640, height: 360 }], counts: { likes: 15, quotes: 1 } });
  return [pinned, fresh, ...(who === 'nora' || who === 'alice' ? [repost] : []), replied, quoted];
}

/**
 * The home timelines (docs/feed.md "The Feed page"): who each account follows, newest first, and X's For you, ranked
 * with its reasons. A post both accounts follow (Alice's) is in both, so Home shows it once.
 */
function homePosts(epoch: number) {
  const p = (n: number, who: Who, min: number, text: string, x: Partial<P.PostFact> = {}) => post(epoch, 300 + n, X[who], min, text, x);
  const leeQ = p(1, 'lee', 70, 'Is there a name for a cover where any two open sets meet in at most one point?', { counts: { replies: 1, likes: 9, views: 800 } });
  const quinnLong = p(3, 'quinn', 9 * 60, 'Every draft I like started as a list. The essay is what you find out when you try to put the list in an order that a stranger could follow.', { counts: { replies: 6, reposts: 31, likes: 410, views: 22_000 } });
  return {
    gossip: p(0, 'alice', 12, 'Shipped the new gossip layer at work today. Fan-out of 6, and the time for a message to reach everyone fell from 900 ms to 210 ms at p99.', { counts: { replies: 3, reposts: 4, likes: 52, views: 4_100 }, media: [{ kind: 'image', url: ROUTING, width: 640, height: 360, alt: 'A latency plot falling off a cliff' }] }),
    leeQ,
    theoA: p(2, 'theo', 64, 'A linear space? Points and lines where two lines meet in at most one point. Same shape.', { replyTo: { id: leeQ.id, author: X.lee.nativeId }, root: leeQ.id, counts: { likes: 4 } }),
    quinnLong,
    noraRepost: { ...p(4, 'nora', 40, ''), repostOf: quinnLong } as P.PostFact,
    maya: p(5, 'maya', 120, 'Qualifying exam in two weeks. The whiteboard is now mostly graphs.', { media: [{ kind: 'image', url: SHEAF, width: 640, height: 360, alt: 'A whiteboard full of graphs' }], counts: { likes: 23, views: 1_200 } }),
    sam: p(6, 'sam', 5 * 60, 'A graph with no cycles walks into a bar. The bartender says "we do not serve trees here."', { counts: { replies: 2, likes: 77, reposts: 9, views: 5_300 } }),
    fan1: post(epoch, 340, FANS[0]!, 3 * 60, 'Ten graph papers from this year worth an evening each. A thread.', { counts: { replies: 40, reposts: 610, likes: 2_400, views: 210_000 } }),
    fan2: post(epoch, 341, FANS[3]!, 50, 'Most consensus bugs are clock bugs wearing a disguise. Ours was a leap second.', { counts: { replies: 12, reposts: 88, likes: 930, views: 61_000 } }),
    old1: p(10, 'alice', 26 * 60, 'Reading group this week: the Chord paper, then what broke when people deployed it.', { counts: { likes: 18, views: 900 } }),
    old2: p(11, 'nora', 30 * 60, 'Our testbed has 400 nodes and one of them is always on fire.', { counts: { likes: 61, reposts: 5, views: 3_000 } }),
    old3: p(12, 'lee', 40 * 60, 'A good abstraction is a promise the code keeps.', { counts: { likes: 140, reposts: 22, views: 9_800 } }),
    // The work account's own following.
    release: p(20, 'theo', 30, 'Release notes for repo-tools 2.0: faster blame, and a grep that knows about submodules.', { counts: { likes: 31, reposts: 6, views: 2_200 } }),
    talk: p(21, 'quinn', 3 * 60, 'Giving a talk on writing for engineers next month. Slides will be mostly lists, on purpose.', { counts: { likes: 44, views: 3_900 } }),
  };
}

/** The demo's clip (demo-clip.webm: a test pattern and a tone, 10 s, 480×270), asked for as a network's file is. */
const CLIP = 'demo:x-clip.webm';
const CLIP_FILE = { url: CLIP, mime: 'video/webm', width: 480, height: 270 };
/** The same file asked for as sound: a voice message. */
const VOICE = 'demo:x-voice.webm';
const CLIP_MS = 10_008;
const POSTER = shot('#16202c', `<rect x="60" y="45" width="360" height="180" rx="10" fill="#243447"/><g fill="#5cc8ff"><rect x="90" y="80" width="200" height="14" rx="4"/><rect x="90" y="110" width="260" height="14" rx="4"/><rect x="90" y="140" width="160" height="14" rx="4"/><rect x="90" y="170" width="230" height="14" rx="4"/></g>`, 480, 270);
const LOOP = shot('#3b2f63', `<g fill="none" stroke="#f7d154" stroke-width="10"><circle cx="240" cy="135" r="70"/><path d="M240 65 l22 -18 M240 65 l22 18"/></g>`, 480, 270);
const RACK = shot('#3a1d1d', `<g fill="#522"><rect x="120" y="40" width="400" height="280" rx="8"/></g><g fill="#e8590c">${[80, 130, 180, 230, 280].map((y) => `<rect x="150" y="${y - 20}" width="340" height="26" rx="4"/>`).join('')}</g><circle cx="470" cy="173" r="9" fill="#ffd43b"/>`);
const NOTES = shot('#0f3d3e', `<rect x="60" y="60" width="520" height="240" rx="12" fill="#e9f5f2"/><g fill="#0f3d3e"><rect x="100" y="100" width="300" height="20" rx="5"/><rect x="100" y="140" width="440" height="12" rx="4"/><rect x="100" y="165" width="400" height="12" rx="4"/><rect x="100" y="190" width="420" height="12" rx="4"/></g>`);
const THUMB = shot('#7c5cff', `<g fill="#fff"><rect x="60" y="60" width="80" height="16" rx="4"/><rect x="60" y="92" width="60" height="16" rx="4"/><rect x="60" y="124" width="72" height="16" rx="4"/></g>`, 200, 200);

/** The Markdown of the demo's X Article, as its thread gives it. */
const ARTICLE = `Every draft I like started as a list.

## Why a list

A list has no transitions to hide behind. Each line either says something or it does not, and a line that says nothing is easy to see and easy to cut.

## Putting it in order

The essay is what you find out when you try to put the list in an order a stranger could follow:

1. What the reader already believes.
2. The one thing you want them to believe after.
3. The shortest road between the two.

> If two lines can swap places and nothing breaks, one of them is not doing any work.

## When to stop

When the list reads aloud as sentences, it is a draft. Stop there and sleep on it.`;

const HOUR = 60;
const POLL_OPEN = 20 * HOUR;

/**
 * One of each thing a post on X can hold beyond words and pictures (docs/feed.md "What a post can hold"): a video, a
 * GIF, a picture under a warning, link cards large and small, a Space, polls open, voted in and closed, a Community
 * Note, an edited post, a quote that is gone, a bookmarked post, an Article, a Community's post, a reply gate, and an
 * answer to a post that cannot be shown. All older than the day's first posts, so they sit below them in Following.
 */
function kindPosts(epoch: number) {
  const p = (n: number, who: Who, min: number, text: string, x: Partial<P.PostFact> = {}) => post(epoch, 500 + n, X[who], min, text, x);
  const opt = (...texts: string[]) => texts.map((text, i) => ({ id: String(i + 1), text }));
  const goneId = pid(560);
  const gone: P.PostFact = { id: goneId, url: `https://x.com/i/web/status/${goneId}`, ts: 0, text: '', unavailable: 'This Post is from an account that no longer exists.' };
  const limitedId = pid(561);
  const limited: P.PostFact = { id: limitedId, url: `https://x.com/i/web/status/${limitedId}`, ts: epoch - 8 * HOUR * MIN, text: '', unavailable: "You're unable to view this Post because this account owner limits who can view their Posts." };
  return {
    video: p(0, 'quinn', 5 * HOUR + 10, 'Ten seconds from the rehearsal: the slide that is only a list.', {
      media: [{ kind: 'video', url: POSTER, width: 480, height: 270, alt: 'A slide with four lines on it', durationMs: CLIP_MS, play: CLIP_FILE }],
      counts: { replies: 2, reposts: 5, likes: 64, views: 4_800, bookmarks: 3 },
    }),
    gif: p(1, 'sam', 5 * HOUR + 25, 'When the proof finally type-checks.', { media: [{ kind: 'gif', url: LOOP, width: 480, height: 270, alt: 'An arrow going round in a circle', play: CLIP_FILE }], counts: { likes: 31, views: 1_900 } }),
    warned: p(2, 'nora', 5 * HOUR + 40, 'What the rack looked like after node 217 caught fire for real this time.', { media: [{ kind: 'image', url: RACK, width: 640, height: 360, alt: 'A server rack, scorched', warning: 'Graphic violence' }], counts: { replies: 7, likes: 88, views: 6_100 } }),
    cardLarge: p(3, 'alice', 6 * HOUR, 'Wrote up last month at work: what we measured, and the two things that did not work.', {
      card: { url: 'https://alicechen.example/notes/fan-out', title: 'Fan-out in six hops', description: 'Fan-out, anti-entropy and the bug that looked like a clock. Numbers from a 400-node testbed.', site: 'alicechen.example', image: NOTES, size: 'large' },
      counts: { replies: 4, reposts: 11, likes: 96, views: 7_200, bookmarks: 21 },
    }),
    cardSmall: p(4, 'theo', 6 * HOUR + 20, 'The changelog for repo-tools 2.0 is up.', {
      card: { url: 'https://repo-tools.example/changelog/2.0', title: 'repo-tools 2.0', description: 'Faster blame, submodule-aware grep, and a config file at last.', site: 'repo-tools.example', image: THUMB, size: 'small' },
      counts: { likes: 12, views: 900 },
    }),
    space: p(5, 'lee', 6 * HOUR + 40, 'Talking sheaves with people who route packets, in ten minutes.', {
      card: { url: 'https://x.com/i/spaces/1DemoSpaceSheaves', title: 'Sheaves for people who route packets', site: 'X Spaces', kind: 'audio', size: 'small' },
      counts: { likes: 19, views: 2_300 },
    }),
    pollOpen: p(6, 'maya', 7 * HOUR, 'Which paper should the reading group do next?', {
      poll: { question: '', options: opt('Chord', 'Kademlia', 'Pastry', 'Something newer'), expires: epoch + POLL_OPEN * MIN, counts: { 1: 14, 2: 22, 3: 5, 4: 9 }, voters: 50 },
      counts: { replies: 3, likes: 8, views: 1_400 },
    }),
    pollVoted: p(7, 'ravi', 7 * HOUR + 30, 'Refill the neighbour table by push or by pull?', {
      poll: { question: '', options: opt('Push', 'Pull', 'Both, badly'), expires: epoch + 3 * 24 * HOUR * MIN, counts: { 1: 31, 2: 58, 3: 11 }, voters: 100, mine: ['2'] },
      counts: { replies: 9, likes: 15, views: 3_300 },
    }),
    pollClosed: p(8, 'theo', 2 * 24 * HOUR, 'Tabs or spaces, for the last time.', {
      poll: { question: '', options: opt('Tabs', 'Spaces'), expires: epoch - 24 * HOUR * MIN, ended: true, counts: { 1: 412, 2: 588 }, voters: 1_000 },
      counts: { replies: 140, reposts: 30, likes: 210, views: 48_000 },
    }),
    noted: p(9, 'nora', 8 * HOUR, 'Leap seconds end next year, so this whole class of bug is about to go away.', {
      note: { text: 'The decision is to stop adding leap seconds by 2035, not next year. Clocks will still disagree until then.', url: `https://x.com/i/birdwatch/n/${pid(570)}` },
      counts: { replies: 22, reposts: 14, likes: 130, views: 19_000 },
    }),
    edited: p(10, 'quinn', 8 * HOUR + 20, 'The talk is on the 14th at 18:30, not 18:00. Doors half an hour before.', { edited: true, counts: { likes: 27, views: 2_000 } }),
    quotedGone: p(11, 'theo', 8 * HOUR + 40, 'This thread was the best explanation of blame I had read. A shame.', { quoteOf: gone, counts: { likes: 6, views: 700 } }),
    saved: p(12, 'lee', 9 * HOUR + 30, 'Reading list for the winter: three papers on covers, one on gluing, and a comic about a torus.', { viewer: { bookmarked: true }, counts: { replies: 1, reposts: 8, likes: 72, views: 5_000, bookmarks: 40 } }),
    article: p(13, 'quinn', 10 * HOUR, 'Every draft I like started as a list. The essay is what you find out when you try to put the list in an order that a stranger could follow.', {
      title: 'Lists first',
      media: [{ kind: 'image', url: NOTES, width: 640, height: 360, alt: 'A page of notes' }],
      counts: { replies: 12, reposts: 60, likes: 540, views: 41_000, bookmarks: 210 },
    }),
    community: p(14, 'maya', 11 * HOUR, 'Does anyone have the errata for the second edition of the graph theory notes?', { place: { id: pid(580), name: 'Graph Theory', url: `https://x.com/i/communities/${pid(580)}` }, counts: { replies: 4, likes: 11, views: 600 } }),
    gated: p(15, 'alice', 12 * HOUR, 'Looking for two people to review the gossip write-up before it goes out. People I follow can reply.', { replies: 'following', counts: { replies: 2, likes: 9, views: 800 } }),
    // An answer to a post X does not show: the thread draws a quiet line where that post would be.
    limited,
    underLimited: p(16, 'sam', 7 * HOUR + 50, 'Counterpoint: the lemma is fine, the notation is the crime.', { replyTo: { id: limitedId }, root: limitedId, counts: { likes: 5, views: 300 } }),
  };
}
/** The kinds as Following lists them, newest first. */
const kindList = (epoch: number) => {
  const k = kindPosts(epoch);
  return [k.video, k.gif, k.warned, k.cardLarge, k.cardSmall, k.space, k.pollOpen, k.pollVoted, k.underLimited, k.noted, k.edited, k.quotedGone, k.saved, k.article, k.community, k.gated, k.pollClosed];
};

/** One page of a home timeline, as the account's Home tab shows it. */
function homeTimeline(epoch: number, feed: P.HomeFeed, cursor: string | undefined, work: boolean): P.HomePage {
  const h = homePosts(epoch);
  const it = (post: P.PostFact, x: Partial<P.HomeItem> = {}): P.HomeItem => ({ post, ...x });
  if (work) {
    if (cursor) return { items: [], more: null, top: 'top-w' };
    return feed === 'following'
      ? { items: [it(h.gossip), it(h.release), it(h.talk), it(h.sam)], more: null, top: 'top-w' }
      : { items: [it(h.fan2, { reason: { text: 'Popular in Distributed systems', kind: 'topic' } }), it(h.release), it(h.gossip)], more: null, top: 'top-w' };
  }
  if (feed === 'following')
    return cursor === 'following-2'
      ? { items: [it(h.old1), it(h.old2), it(h.old3)], more: null, top: null }
      : { items: [it(h.gossip), it(h.noraRepost), it(h.theoA, { above: [h.leeQ] }), it(h.maya), it(h.sam), ...kindList(epoch).map((p) => it(p))], more: 'following-2', top: 'top-f' };
  return cursor === 'foryou-2'
    ? { items: [it(h.old3), it(h.quinnLong)], more: null, top: null }
    : {
        items: [it(h.fan1, { reason: { text: 'Alice Chen liked', kind: 'like', who: X.alice.nativeId } }), it(h.gossip), it(h.fan2, { reason: { text: 'Popular in Distributed systems', kind: 'topic' } }), it(h.maya), it(h.theoA, { above: [h.leeQ] })],
        more: 'foryou-2',
        top: 'top-y',
      };
}

/** The work account's notifications: a like and a reply on its post. */
function workFeed(epoch: number): Item[] {
  const mine = post(epoch, 400, X.work, 6 * 60, 'We are hiring two people to work on routing. Remote is fine.', { counts: { replies: 1, likes: 14, reposts: 3, views: 1_900 } });
  const reply = post(epoch, 401, X.maya, 90, 'Sent this to two friends from my lab.', { replyTo: { id: mine.id, author: X.work.nativeId }, counts: { likes: 1 } });
  return [
    { min: 5 * 60, who: 'theo', nativeId: `like:${mine.id}:${X.theo.nativeId}`, body: 'liked your post', item: { type: 'like', post: mine, url: mine.url } },
    { min: 90, who: 'maya', nativeId: `reply:${reply.id}`, body: reply.text, item: { type: 'reply', post: mine, theirs: reply, url: reply.url } },
  ];
}

/**
 * The threads (docs/feed.md "Threads"): your routing post continued by you and answered by five people (two on a
 * second page), with a tree under it eight deep in places: Ravi and you on churn, Alice's question opening a branch on
 * the tail and landmarks that Nora, Lee, Sam and Maya carry on, Theo's on the browser. Each post is read as X reads
 * it: its replies, each with the first answers under it as a chain of up to three, so the tree's other branches come
 * only by opening them. Any other post the demo knows answers with what it answers. `late`: replies that came after
 * (the newReply action, for following a post): the newest first on a post's first page, as X puts a fresh reply.
 */
function threads(epoch: number, made: readonly P.PostFact[] = [], late: readonly P.PostFact[] = []) {
  const me = X.self;
  const mine = yourPosts(epoch);
  const r = mine.routing;
  const under = (n: number, who: P.IdentityFact, min: number, text: string, to: P.PostFact, x: Partial<P.PostFact> = {}) =>
    post(epoch, n, who, min, text, { replyTo: { id: to.id, author: to.author }, root: r.id, ...x });
  const cont1 = under(30, me, 299, 'Setup: a random geometric graph, each node knowing only its 8 nearest neighbours. Stretch is the routed path over the shortest one.', r, { counts: { likes: 12 } });
  const cont2 = under(31, me, 298, 'Median stretch 1.08, p99 1.29. The simulator is in sim/ and runs in about a minute.', cont1, { counts: { likes: 9 } });
  const ravi = feed(epoch).find((x) => x.item.type === 'reply')!.item.theirs!;
  const raviIn = { ...ravi, root: r.id };
  const ans = under(32, me, 35, 'Under 20% churn stretch goes to about 1.6 until the neighbour tables refill, roughly ten seconds. Plot coming.', raviIn, { counts: { likes: 4 } });
  const ravi2 = under(33, X.ravi, 30, 'Ten seconds is better than I guessed. Is the refill pushed or pulled?', ans, { counts: { likes: 1 } });
  const pulled = under(38, me, 20, 'Pulled: a node with a short table asks its neighbours every 500 ms until it is full again.', ravi2, { counts: { likes: 2 } });
  const noraChurn = under(39, X.nora, 28, 'We saw the same on our testbed. The refill is the whole game.', ans, { counts: { likes: 3 } });
  const alice = under(34, X.alice, 160, 'The plot in the repo is lovely. What does the tail look like at 10M?', r, { counts: { likes: 6 } });
  const tail = under(40, me, 150, 'At 10M the p99 is 1.34. The tail grows with the diameter, slowly.', alice, { counts: { likes: 5 } });
  const alice2 = under(41, X.alice, 140, 'So the tail is the diameter, more or less. Makes sense.', tail, { counts: { likes: 1 } });
  const nora = under(42, X.nora, 145, 'Did you try landmarks? They usually fix exactly that tail.', tail, { counts: { likes: 4 } });
  const land = under(43, me, 120, 'Four landmarks bring p99 to 1.2, for four more entries per node.', nora, { counts: { likes: 7 } });
  const nora2 = under(44, X.nora, 100, 'That is a good trade.', land, { counts: { likes: 1 } });
  const lee = under(45, X.lee, 110, 'Landmarks are a cover, so this is a sheaf question in disguise.', land, { counts: { likes: 9 } });
  const sam = under(46, X.sam, 90, 'Everything is a sheaf question in disguise.', lee, { counts: { likes: 11 } });
  const maya2 = under(47, X.maya, 60, 'Can confirm, my advisor says this every week.', sam, { counts: { likes: 5 } });
  const lee2 = under(48, X.lee, 50, 'Your advisor is right.', maya2, { counts: { likes: 2 } });
  const maya = under(35, X.maya, 95, 'Citing this in my qualifying exam, thank you.', r, { counts: { likes: 2 } });
  const theo = under(36, X.theo, 70, 'Any chance the simulator runs in the browser?', r);
  const wasm = under(49, me, 55, 'It is about 400 lines of Rust with no threads, so wasm should be easy. Want to try?', theo, { counts: { likes: 3 } });
  const theo2 = under(50, X.theo, 50, 'On it this weekend.', wasm, { counts: { likes: 2 } });
  const quinn = under(37, X.quinn, 65, 'Saving this for the weekend.', r, { counts: { likes: 1 } });
  // Replies in other languages, as X tags them (legacy.lang): the demo's translate answers for them.
  const kenji = under(60, FANS[1]!, 62, '面白い結果ですね。ランドマークなしでこの数字は驚きです。', r, { counts: { likes: 3 }, lang: 'ja' });
  const paula = under(61, FANS[2]!, 58, '¿Funciona también con grafos dirigidos? Me interesa para redes de sensores.', r, { counts: { likes: 2 }, lang: 'es' });
  const toPaula = under(62, me, 52, 'Not yet: greedy routing needs the links both ways. Directed graphs are on the list.', paula, { counts: { likes: 1 }, lang: 'en' });
  // A long back-and-forth under Theo's: one answer each, ten deep (the tree draws it as one run).
  const bf: P.PostFact[] = [];
  const turns: [Who | 'me', number, string][] = [
    ['me', 48, 'Great. The one thing that needs care is the random seed: it comes from the clock.'],
    ['theo', 46, 'I will pass the seed in from JS then. Same numbers on every run?'],
    ['me', 44, 'Same numbers for the same seed, yes. CI checks that.'],
    ['theo', 40, 'First build is 180 KB of wasm. A million nodes takes 40 s in Firefox.'],
    ['me', 38, 'About twice the native time. Most of it is the neighbour search.'],
    ['theo', 30, 'A grid index brings it to 25 s. PR is up.'],
    ['me', 25, 'Merged, thank you! Linking it from the post.'],
  ];
  turns.forEach(([w, min, text], i) => bf.push(under(51 + i, w === 'me' ? me : X[w], min, text, bf[i - 1] ?? theo2, { counts: { likes: i % 3 } })));
  // What you posted here (a reply goes under what it answers).
  const tree = [cont1, cont2, raviIn, ans, ravi2, pulled, noraChurn, alice, tail, alice2, nora, land, nora2, lee, sam, maya2, lee2, maya, theo, wasm, theo2, ...bf, quinn, kenji, paula, toPaula, homePosts(epoch).theoA, ...made, ...late];
  const kids = (id: string) => tree.filter((p) => p.replyTo?.id === id);
  const lateUnder = (id: string) => late.filter((p) => p.replyTo?.id === id).reverse();
  // Each post's reply count is what is under it, as X counts it.
  for (const p of [r, ...tree]) p.counts = { ...p.counts, replies: kids(p.id).length };
  // X counts a reply under Maya's that it never shows (a reply it filters out): "1 more reply" there brings nothing.
  maya.counts = { ...maya.counts, replies: 1 };
  const all = [r, ...tree];
  // Every other post the demo knows: yours, the feeds', profiles', the home timelines' (a conversation's parent first).
  const others = () => {
    const h = homePosts(epoch);
    return [...Object.values(mine), ...[...feed(epoch), ...workFeed(epoch)].flatMap((x) => [x.item.post, x.item.theirs]), ...(Object.keys(X) as Who[]).flatMap((w) => postsOf(w, epoch)), ...Object.values(h).map((p) => p.repostOf ?? p), ...Object.values(kindPosts(epoch))];
  };
  // A reply and the first answers under it, as X shows one in a thread.
  const chain = (p: P.PostFact) => {
    const c = [p];
    for (let k = kids(p.id)[0]; k && c.length < 3; k = kids(k.id)[0]) c.push(k);
    return c;
  };
  const thread = (id: string, cursor?: string): P.PostThread | null => {
    if (id === r.id)
      return cursor === 'more-1'
        ? { focal: { ...r, root: r.id }, ancestors: [], replies: [chain(theo), chain(kenji), chain(paula), chain(quinn)], more: null }
        : { focal: { ...r, root: r.id }, ancestors: [], replies: [...lateUnder(r.id), cont1, raviIn, alice, maya].map(chain), more: 'more-1' };
    const at = all.find((p) => p.id === id);
    const found = at ?? others().find((p) => p?.id === id);
    if (!found) return null;
    // An Article's body comes only with its own thread, as X gives it.
    const known = found.id === kindPosts(epoch).article.id ? { ...found, article: ARTICLE } : found;
    const ancestors: P.PostFact[] = [];
    for (let p = known; p.replyTo; ) {
      const up = all.find((q) => q.id === p.replyTo!.id) ?? others().find((q) => q?.id === p.replyTo!.id);
      if (!up) break;
      ancestors.unshift(up);
      p = up;
    }
    // The author continuing first, as X shows it; then a late reply, newest first.
    const fresh = lateUnder(id);
    const replies = [...fresh, ...kids(id).filter((p) => !fresh.includes(p))].sort((a, b) => Number(b.author === known.author) - Number(a.author === known.author));
    return { focal: known, ancestors, replies: replies.map(chain), more: null };
  };
  return Object.assign(thread, { known: (id: string) => all.find((p) => p.id === id) ?? others().find((p) => p?.id === id) ?? null });
}

/** The group conversation's native id (X names a group by an id of its own). */
const GROUP = `g${pid(700)}`;

/**
 * A group conversation in X's messages, as the extractor reports one (docs/rich-messages.md "X"): who added whom and
 * the group's name as system lines naming people, a link with its card, a post sent with words and one sent alone,
 * calls as lines, a GIF, a voice message, a message that disappears, and yours read by Alice. Oldest first.
 */
function groupMessages(epoch: number): { fact: P.MessageFact; readBy?: Who }[] {
  const at = (who: Who) => `<@${X[who].nativeId}>`;
  const k = kindPosts(epoch);
  const D = 3 * 24 * HOUR;
  let n = 0;
  const m = (min: number, who: Who, body: string, x: Partial<P.MessageFact> = {}): { fact: P.MessageFact } => ({ fact: { nativeId: `${GROUP}-${++n}`, conversation: GROUP, author: X[who].nativeId, ts: epoch - min * MIN, kind: 'text', body, ...x } });
  const notice = (min: number, who: Who, body: string, what: string) => m(min, who, body, { kind: 'system', extra: { notice: what } });
  return [
    notice(D + 50, 'alice', `${at('alice')} added you, ${at('ravi')}.`, 'AddedGroupMembers'),
    notice(D + 49, 'self', 'You named the group “Allotment”.', 'ChangedGroupTitle'),
    notice(D + 48, 'self', `You added ${at('maya')}.`, 'AddedGroupMembers'),
    m(D + 40, 'alice', 'Plot 14 is ours from March. The committee sent the rules: https://allotments.example/plots/14', {
      extra: { embeds: [{ url: 'https://allotments.example/plots/14', title: 'Plot 14, north row', provider: 'allotments.example', image: NOTES }] },
    }),
    m(D + 30, 'ravi', 'This is how I feel about the water rota.', { extra: { shared: [k.pollVoted] } }),
    m(D + 28, 'maya', '', { extra: { shared: [k.video, k.quotedGone.quoteOf!] } }),
    m(D + 20, 'alice', '📞 Missed voice call', { kind: 'call', extra: { notice: 'AVCallMissed' } }),
    m(D + 12, 'ravi', '📹 Video call, 1:01', { kind: 'call', extra: { notice: 'AVCallEnded' } }),
    m(D + 10, 'maya', '', { kind: 'media', attachments: [{ kind: 'video', mime: 'video/webm', name: 'digging.webm', width: 480, height: 270, url: CLIP, gif: true }] }),
    m(D + 8, 'ravi', '', { kind: 'media', attachments: [{ kind: 'audio', mime: 'audio/webm', name: 'voice-message.webm', url: VOICE, voice: { seconds: 10 } }] }),
    notice(D + 6, 'alice', `${at('alice')} set messages to disappear after 1 week.`, 'DefaultTtlChanged'),
    m(D + 5, 'alice', 'The gate code is 4-1-7 until the lock is changed.', { extra: { expiresInSeconds: 7 * 24 * 3600 } }),
    { ...m(D + 2, 'self', 'I can do the Saturday watering.', { extra: { expiresInSeconds: 7 * 24 * 3600 } }), readBy: 'alice' },
  ];
}

/** What the demo's X says a post in another language means, as its "Translate post" would (by Grok). */
const TRANSLATED: Record<number, { text: string; from: string }> = {
  60: { text: 'Interesting result. That number without landmarks is surprising.', from: 'ja' },
  61: { text: 'Does it also work with directed graphs? I am interested in it for sensor networks.', from: 'es' },
};

/** People who liked or reposted your routing post beyond those in your notifications (X names them on asking). */
const FANS = [
  person(20, 'graphs_daily', 'Graphs Daily', '#3b5bdb'),
  person(21, 'kenji_net', 'Kenji', '#2f9e44'),
  person(22, 'p2p_paula', 'Paula', '#c2255c'),
  person(23, 'dist_sys_digest', 'Distributed Systems Digest', '#5f3dc4'),
  person(24, 'oscar_o', 'Oscar', '#e8590c'),
  person(25, 'mesh_mira', 'Mira', '#0c8599'),
  person(26, 'b_routing', 'Bea', '#862e9c'),
];
const FAN_FOLLOWERS = [184_000, 2_100, 640, 51_000, 90, 12_400, 310];

/**
 * X, played: the feed conversation and its messages, profiles of the people in it, their posts on asking. Nothing
 * here is ever sent anywhere; markRead and typing are logged for the verify script, which checks the hub sent none.
 */
export class DemoX implements InprocAdapter {
  private emit!: (ev: P.AdapterEvent) => void;
  private epoch = Date.now();
  private readLog: { conversation: string; upTo: string; at: number }[] = [];
  private typingLog: { conversation: string; at: number }[] = [];
  private refused: string[] = [];
  /** Every command that is not a read (action writeLog): what would have changed something on X, sent or not. */
  private writes: string[] = [];
  /** What you did here: posts liked and reposted, and posts written. */
  private liked = new Set<string>();
  private reposted = new Set<string>();
  /** Bookmarks: one post is saved from the start, until it is taken off here. */
  private bookmarked = new Set<string>();
  private unsaved = new Set<string>();
  /** The option chosen in each poll voted in here (X takes one, once). */
  private votes = new Map<string, string>();
  /** Who this account follows now, where that changed here (connect, disconnect). */
  private follows = new Map<Who, boolean>();
  private made: P.PostFact[] = [];
  /** Replies written by others after the start (action newReply): a post you follow has news. */
  private late: P.PostFact[] = [];
  /** The next like or repost is refused (action failNextAct): the verify script sees the page take it back. */
  private failNext = false;
  private postLog: { post: string; cursor?: string; at: number }[] = [];
  private translateLog: { post: string; to: string; at: number }[] = [];

  /** The second account (DEMO_X2_ACCOUNT): its own self, notifications and timelines. */
  private work: boolean;
  /** Posts deleted here (unpublish). */
  private deleted = new Set<string>();
  private homeLog: { feed: P.HomeFeed; cursor?: string; at: number }[] = [];

  constructor(
    private acc: AccountRow,
    private dir: string,
  ) {
    this.work = acc.id === DEMO_X2_ACCOUNT.id;
  }

  private get me(): P.IdentityFact {
    return this.work ? X.work : X.self;
  }

  start(emit: (ev: P.AdapterEvent) => void) {
    this.emit = emit;
    this.epoch = JSON.parse(this.acc.config || '{}').epoch ?? Date.now();
    const marker = join(this.dir, 'seeded');
    const firstRun = !existsSync(marker);
    const self = this.work ? 'work' : 'self';
    emit({ t: 'hello', network: 'x', version: 'demo', capabilities: ['send', 'history', 'markRead', 'typing', 'react', 'profile', 'posts', 'postActions', 'publish', 'postReactors', 'translate', 'openDirect', 'home', 'unpublish', 'postMedia', 'postBookmarks', 'postVote', 'postPoll', 'resolve', 'connect', 'disconnect'] });
    emit({ t: 'status', status: 'online', self: { ...this.me, isSelf: true } });
    // Identity facts first, then what X showed about each of them (their profile came with the notification).
    for (const [k, i] of Object.entries(X)) if (k !== self) emit({ t: 'identity', identity: i });
    for (const i of FANS) emit({ t: 'identity', identity: i });
    const items = this.work ? workFeed(this.epoch) : feed(this.epoch);
    // The real extractor names it by the account's own id; the first demo account's predates that.
    const feedConv = this.work ? `feed:${X.work.nativeId}` : 'feed';
    emit({ t: 'conversation', conversation: { nativeId: feedConv, shape: 'channel', variant: 'feed', name: 'Notifications', lastMessageAt: this.epoch - items[items.length - 1].min * MIN } });
    for (const who of new Set(items.map((x) => x.who))) emit({ t: 'personAbout', who: X[who].nativeId, about: aboutOf(who), ts: this.epoch - 60 * MIN });
    items.forEach((x, n) => {
      const text = x.item.type === 'reply' || x.item.type === 'mention' || x.item.type === 'quote';
      emit({
        t: 'message',
        live: !this.work && firstRun && n >= items.length - LIVE,
        message: {
          nativeId: x.nativeId,
          conversation: feedConv,
          author: X[x.who].nativeId,
          ts: this.epoch - x.min * MIN,
          kind: text ? 'text' : 'system',
          body: x.body,
          ...(x.item.type === 'mention' || x.item.type === 'reply' ? { mentionsSelf: true } : {}),
          extra: { feed: x.item },
        },
      });
    });
    // Read up to the ones that arrive live.
    if (!this.work) emit({ t: 'read', conversation: 'feed', upToTs: this.epoch - items[items.length - LIVE - 1].min * MIN });
    // The first account's messages: one group, all of it read.
    if (!this.work) {
      const msgs = groupMessages(this.epoch);
      const last = msgs[msgs.length - 1]!.fact;
      emit({ t: 'conversation', conversation: { nativeId: GROUP, shape: 'group', name: 'Allotment', participants: [X.self, X.alice, X.ravi, X.maya].map((i) => i.nativeId), lastMessageAt: last.ts } });
      for (const x of msgs) emit({ t: 'message', live: false, message: x.fact });
      for (const x of msgs) if (x.readBy) emit({ t: 'receipt', conversation: GROUP, messages: [x.fact.nativeId], who: X[x.readBy].nativeId, state: 'read', ts: x.fact.ts + MIN });
      emit({ t: 'read', conversation: GROUP, upToTs: last.ts });
    }
    if (firstRun) writeFileSync(marker, String(Date.now()));
  }

  private whoOf(nativeId: string): Who | null {
    return (Object.entries(X) as [Who, P.IdentityFact][]).find(([, i]) => i.nativeId === nativeId)?.[0] ?? null;
  }

  command(cmd: P.AdapterCommand) {
    const reply = (result?: unknown) => 'id' in cmd && this.emit({ t: 'reply', id: cmd.id, ok: true, result });
    const fail = (error: string) => 'id' in cmd && this.emit({ t: 'reply', id: cmd.id, ok: false, error });
    if (cmd.t !== 'profile' && cmd.t !== 'post' && cmd.t !== 'postReactors' && cmd.t !== 'translate' && cmd.t !== 'history' && cmd.t !== 'action' && cmd.t !== 'home' && cmd.t !== 'fetchMedia' && cmd.t !== 'resolve') this.writes.push(cmd.t === 'postAct' ? `postAct:${cmd.act}` : cmd.t);
    switch (cmd.t) {
      case 'home': {
        this.homeLog.push({ feed: cmd.feed, ...(cmd.cursor ? { cursor: cmd.cursor } : {}), at: Date.now() });
        const page = homeTimeline(this.epoch, cmd.feed, cmd.cursor, this.work);
        const v = (p: P.PostFact) => this.viewed(p);
        // What you posted since shows at the top of Following, as on X.
        const own = cmd.feed === 'following' && !cmd.cursor ? this.made.filter((p) => !p.replyTo && !this.deleted.has(p.id)).map((post) => ({ post })) : [];
        return reply({ ...page, items: [...own, ...page.items].filter((i) => !this.deleted.has(i.post.id)).map((i) => ({ ...i, post: v(i.post) })) } satisfies P.HomePage);
      }
      case 'unpublish': {
        const known = this.made.find((p) => p.id === cmd.post) ?? threads(this.epoch, this.made, this.late).known(cmd.post);
        if (!known || this.deleted.has(cmd.post)) return reply({ deleted: true });
        if (known.author !== this.me.nativeId) return fail('You can delete only your own posts');
        this.deleted.add(cmd.post);
        this.made = this.made.filter((p) => p.id !== cmd.post);
        return reply({ deleted: true });
      }
      case 'profile': {
        const who = this.whoOf(cmd.who);
        if (!who) return fail('no such user');
        // Your own profile: what you posted here first, as X shows it.
        if (who === (this.work ? 'work' : 'self')) return reply({ ...aboutOf(who), posts: [...this.made.filter((p) => !p.replyTo).reverse(), ...postsOf(who, this.epoch)].filter((p) => !this.deleted.has(p.id)) } satisfies P.PersonAbout);
        // A repost or a quote names its author: their facts come first, as the real extractor sends them.
        for (const k of ['quinn'] as Who[]) this.emit({ t: 'identity', identity: X[k] });
        return reply({ ...aboutOf(who, this.followsNow(who)), posts: postsOf(who, this.epoch) } satisfies P.PersonAbout);
      }
      case 'fetchMedia':
        // The clip a video, a GIF and a voice message here play from; everything else is inline (data:).
        if (cmd.url !== CLIP && cmd.url !== VOICE) return fail('demo media is inline');
        return reply({ mime: cmd.url === VOICE ? 'audio/webm' : 'video/webm', base64: readFileSync(join(import.meta.dir, 'demo-clip.webm')).toString('base64') });
      case 'resolve':
      case 'add': {
        const handle = cmd.ref.kind === 'person' ? cmd.ref.handle : cmd.ref.kind === 'name' ? cmd.ref.name : '';
        const who = (Object.keys(X) as Who[]).find((w) => X[w].handle === handle.replace(/^@/, '') || X[w].nativeId === handle);
        if (!who || who === (this.work ? 'work' : 'self')) return fail(`Nobody on X is called @${handle.replace(/^@/, '')}`);
        if (cmd.t === 'resolve') return reply({ what: 'person', name: X[who].displayName ?? handle, nativeId: X[who].nativeId, relationship: this.followsNow(who) ? 'following' : 'stranger', actions: this.followsNow(who) ? ['message'] : ['message', 'follow'] } satisfies P.AddPreview);
        if (cmd.action !== 'follow') return fail('On X you follow people');
        this.follows.set(who, true);
        return reply({ identity: X[who].nativeId, relationship: 'following' } satisfies P.AddResult);
      }
      case 'remove': {
        const who = this.whoOf(cmd.identity);
        if (!who) return fail('no such user');
        if (cmd.relationship !== 'following' || !this.followsNow(who)) return fail('That changed; look again');
        this.follows.set(who, false);
        return reply({ identity: X[who].nativeId, relationship: 'stranger' } satisfies P.AddResult);
      }
      case 'postVote': {
        if (this.failNext) {
          this.failNext = false;
          return fail('X said no (the demo was asked to refuse this one)');
        }
        const known = this.made.find((p) => p.id === cmd.post) ?? threads(this.epoch, this.made, this.late).known(cmd.post);
        if (!known?.poll) return fail('X did not give this poll');
        const now = this.viewed(known).poll!;
        if (now.ended || (now.expires && now.expires <= Date.now())) return fail('This poll has ended.');
        if (now.mine?.length) return fail('You have already voted in this poll.');
        const choice = cmd.options[0];
        if (cmd.options.length !== 1 || !now.options.some((o) => o.id === choice)) return fail('Choose one of the poll’s options');
        this.votes.set(known.id, choice!);
        return reply(this.viewed(known) satisfies P.PostFact);
      }
      case 'post': {
        this.postLog.push({ post: cmd.post, ...(cmd.cursor ? { cursor: cmd.cursor } : {}), at: Date.now() });
        const t = threads(this.epoch, this.made, this.late)(cmd.post, cmd.cursor);
        if (!t) return fail('X did not give this post');
        // Authors from outside the demo's people (the fans who answer in other languages): their facts first.
        for (const i of FANS) if ([...t.replies.flat(), ...t.ancestors, t.focal].some((p) => p?.author === i.nativeId)) this.emit({ t: 'identity', identity: i });
        const v = (p: P.PostFact) => this.viewed(p);
        return reply({ ...t, ...(t.focal ? { focal: v(t.focal) } : {}), ancestors: t.ancestors.map(v), replies: t.replies.map((c) => c.map(v)) } satisfies P.PostThread);
      }
      case 'postAct': {
        if (this.failNext) {
          this.failNext = false;
          return fail('X said no (the demo was asked to refuse this one)');
        }
        const on = !cmd.act.startsWith('un');
        const set = cmd.act.endsWith('bookmark') ? this.bookmarked : cmd.act.endsWith('like') ? this.liked : this.reposted;
        if (on) set.add(cmd.post);
        else set.delete(cmd.post);
        if (cmd.act === 'unbookmark') this.unsaved.add(cmd.post);
        else if (cmd.act === 'bookmark') this.unsaved.delete(cmd.post);
        return reply({ liked: this.liked.has(cmd.post), reposted: this.reposted.has(cmd.post), bookmarked: this.saved(cmd.post) } satisfies P.PostViewer);
      }
      case 'publish': {
        const known = threads(this.epoch, this.made, this.late).known;
        const to = cmd.replyTo ? known(cmd.replyTo) : null;
        if (cmd.replyTo && !to) return fail('That post is gone');
        const quoted = cmd.quote ? known(cmd.quote) : null;
        if (cmd.replies && cmd.replyTo) return fail('Who can reply is set on a new post only');
        if (cmd.poll && (cmd.media?.length || cmd.quote)) return fail('A poll goes with words only on X');
        const id = pid((this.work ? 3000 : 2000) + this.made.length + this.deleted.size);
        const p: P.PostFact = {
          id,
          url: url(this.me, id),
          ts: Date.now(),
          author: this.me.nativeId,
          text: cmd.text,
          ...(to ? { replyTo: { id: to.id, ...(to.author ? { author: to.author } : {}) }, root: to.root ?? to.id } : {}),
          ...(quoted ? { quoteOf: quoted } : {}),
          ...(cmd.replies && cmd.replies !== 'everyone' ? { replies: cmd.replies } : {}),
          ...(cmd.poll ? { poll: { question: '', options: cmd.poll.options.map((text, i) => ({ id: String(i + 1), text })), expires: Date.now() + cmd.poll.minutes * MIN, counts: Object.fromEntries(cmd.poll.options.map((_, i) => [String(i + 1), 0])), voters: 0 } } : {}),
          // A picture posted here is drawn as a card naming the file: the demo keeps no files.
          ...(cmd.media?.length ? { media: cmd.media.map((m) => ({ kind: m.kind === 'video' ? ('video' as const) : m.mime === 'image/gif' ? ('gif' as const) : ('image' as const), url: shot('#334155', `<text x="40" y="190" font-family="sans-serif" font-size="30" fill="#e2e8f0">${m.name.replace(/[<&>"]/g, '')}</text>`), width: 640, height: 360 })) } : {}),
          counts: { replies: 0, reposts: 0, likes: 0, views: 0 },
        };
        this.made.push(p);
        return reply(p satisfies P.PostFact);
      }
      case 'translate': {
        this.translateLog.push({ post: cmd.post, to: cmd.to, at: Date.now() });
        const n = Object.keys(TRANSLATED).map(Number).find((k) => pid(k) === cmd.post);
        if (n === undefined) return fail('X has no translation for this post');
        return reply({ text: TRANSLATED[n]!.text, from: TRANSLATED[n]!.from, by: 'Grok' } satisfies P.NetworkTranslation);
      }
      case 'postReactors': {
        const known = threads(this.epoch, this.made, this.late).known(cmd.post);
        if (!known) return fail('X did not give this post');
        // X names who liked a post only to its author.
        if (cmd.kind === 'like' && known.author !== X.self.nativeId) return reply({ who: [], more: null } satisfies P.ReactorsPage);
        const fromFeed = feed(this.epoch).filter((x) => x.item.type === cmd.kind && x.item.post?.id === cmd.post).map((x) => X[x.who]);
        const fans = known.id === yourPosts(this.epoch).routing.id ? (cmd.kind === 'like' ? FANS : FANS.slice(0, 2)) : [];
        const all = [...fans.slice(0, 2), ...fromFeed, ...fans.slice(2)];
        all.forEach((i) => this.emit({ t: 'identity', identity: i }));
        const page = cmd.cursor === 'r-1' ? all.slice(8) : all.slice(0, 8);
        const who = page.map((i) => {
          const fan = FANS.indexOf(i);
          const k = (Object.keys(X) as Who[]).find((w) => X[w] === i);
          return { id: i.nativeId, followers: fan >= 0 ? FAN_FOLLOWERS[fan] : k ? BIO[k].followers : undefined, followsYou: k ? !!BIO[k].followsYou : false };
        });
        return reply({ who, more: !cmd.cursor && all.length > 8 ? 'r-1' : null } satisfies P.ReactorsPage);
      }
      case 'history':
        return reply({ count: 0, done: true } satisfies P.HistoryResult);
      case 'markRead':
        this.readLog.push({ conversation: cmd.conversation, upTo: cmd.upTo, at: Date.now() });
        return reply();
      case 'typing':
        this.typingLog.push({ conversation: cmd.conversation, at: Date.now() });
        return reply();
      case 'send':
      case 'react':
      case 'edit':
      case 'redact':
        // The hub should never get here for the feed; if it did, the verify script sees it.
        this.refused.push(`${cmd.t}:${cmd.conversation}`);
        return fail('the demo X account sends nothing');
      case 'action':
        if (cmd.action === 'newReply') return this.newReply(cmd.args, reply, fail);
        return reply(cmd.action === 'readLog' ? { reads: this.readLog } : cmd.action === 'typingLog' ? { typing: this.typingLog } : cmd.action === 'sendLog' ? { sent: this.refused } : cmd.action === 'postLog' ? { posts: this.postLog } : cmd.action === 'translateLog' ? { translated: this.translateLog } : cmd.action === 'writeLog' ? { writes: this.writes } : cmd.action === 'homeLog' ? { home: this.homeLog } : cmd.action === 'failNextAct' ? ((this.failNext = true), { note: 'the next like or repost is refused' }) : { note: 'demo X has no such action' });
      default:
        if ('id' in cmd) fail('the demo X account cannot do that');
    }
  }

  /**
   * Someone answers a post now (action newReply, `{ post?, text? }`; your routing post when none is named): the next
   * read of its thread shows the reply first, as X shows a fresh one. For following a post (docs/feed.md).
   */
  private newReply(args: unknown, reply: (r?: unknown) => void, fail: (e: string) => void) {
    const a = (args ?? {}) as { post?: unknown; text?: unknown };
    const id = typeof a.post === 'string' && a.post ? a.post : yourPosts(this.epoch).routing.id;
    const to = threads(this.epoch, this.made, this.late).known(id);
    if (!to) return fail('X did not give this post');
    const n = this.late.length;
    const who = X[(['maya', 'quinn', 'theo', 'sam', 'nora'] as Who[])[n % 5]];
    const said = ['Coming back to this: it held up on our testbed too.', 'One more question: does it take the seed from the command line?', 'Bookmarked, and sent to two people who will argue about it.'];
    const rid = pid(5000 + n);
    const p: P.PostFact = { id: rid, url: url(who, rid), ts: Date.now(), author: who.nativeId, text: typeof a.text === 'string' && a.text ? a.text : said[n % said.length]!, replyTo: { id: to.id, ...(to.author ? { author: to.author } : {}) }, root: to.root ?? to.id, counts: { replies: 0, likes: 0 } };
    this.late.push(p);
    return reply({ id: rid, post: to.id });
  }

  /** Whether this account follows them now. */
  private followsNow(who: Who): boolean {
    return this.follows.get(who) ?? FOLLOWED.includes(who);
  }

  /** Whether a post is in this account's bookmarks: saved here, or saved from the start and not taken off. */
  private saved(id: string): boolean {
    return this.bookmarked.has(id) || (!this.work && id === kindPosts(this.epoch).saved.id && !this.unsaved.has(id));
  }

  /** A post as you see it: what you did to it, its counts with it, and your vote in its poll. */
  private viewed(p: P.PostFact): P.PostFact {
    const liked = this.liked.has(p.id);
    const reposted = this.reposted.has(p.id);
    const bookmarked = this.saved(p.id);
    const vote = this.votes.get(p.id);
    // The second account has voted in nothing and saved nothing.
    const base = this.work && (p.viewer?.bookmarked || p.poll?.mine) ? { ...p, viewer: undefined, ...(p.poll ? { poll: { ...p.poll, mine: undefined } } : {}) } : p;
    const was = !!base.viewer?.bookmarked;
    if (!liked && !reposted && bookmarked === was && !vote) return base;
    const c = base.counts ?? {};
    const poll = vote && base.poll ? { ...base.poll, mine: [vote], counts: { ...base.poll.counts, [vote]: (base.poll.counts?.[vote] ?? 0) + 1 }, voters: (base.poll.voters ?? 0) + 1 } : base.poll;
    return {
      ...base,
      ...(poll ? { poll } : {}),
      viewer: { liked, reposted, ...(bookmarked ? { bookmarked } : {}) },
      counts: { ...c, likes: (c.likes ?? 0) + Number(liked), reposts: (c.reposts ?? 0) + Number(reposted), ...(c.bookmarks !== undefined || bookmarked ? { bookmarks: Math.max(0, (c.bookmarks ?? 0) + Number(bookmarked) - Number(was)) } : {}) },
    };
  }

  stop() {}
}
