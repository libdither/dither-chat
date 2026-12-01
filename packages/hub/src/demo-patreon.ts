/**
 * The demo world's Patreon account (docs/feed.md "Patreon"), as dither-accounts' `patreon` kind sends it, from a
 * patron's side: two creators, each a space (`campaign:<id>`) with a community chat whose replies are a thread, a
 * direct message with one of them, a read-only `feed` of notifications, and the Following timeline of their posts with
 * comment threads. Everyone and everything here is made up.
 *
 * What it exercises: a post locked to your tier (PostFact.locked: its teaser, the tier's words, the price, Unlock on
 * Patreon); a post with an audio file that plays in place and a PDF (PostFact.files); a creator's poll you can vote in
 * once; a post with a picture; comments and replies to comments, written from here (replies only: no new post); likes
 * on posts and comments; reactions and words in the chats.
 */
import type * as P from '@dither-chat/protocol';
import type { AccountRow } from './store.ts';
import type { InprocAdapter } from './supervisor.ts';

export const DEMO_PATREON_ACCOUNT = { id: 'acc_demo-patreon', network: 'patreon' as const, label: 'patron', color: '#FF424D' };

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;

const pic = (bg: string, fg: string, letter: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${bg}"/><text x="32" y="42" font-family="sans-serif" font-size="30" font-weight="700" text-anchor="middle" fill="${fg}">${letter}</text></svg>`)}`;
const COAST = `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400"><rect width="640" height="400" fill="#f3ead7"/><path d="M0 120 C120 80 160 200 260 170 S420 60 520 140 S600 260 640 230 L640 400 L0 400 Z" fill="#8fb8c9"/><path d="M0 120 C120 80 160 200 260 170 S420 60 520 140 S600 260 640 230" stroke="#6b4f2a" stroke-width="4" fill="none"/><g fill="#6b4f2a"><circle cx="210" cy="120" r="6"/><circle cx="470" cy="95" r="6"/></g><text x="420" y="330" font-family="serif" font-size="28" fill="#2f4858">The Glass Sea</text></svg>`)}`;

/** Half a second of a soft tone, as a WAV: an audio file the page can really play. */
function tone(): string {
  const rate = 8000;
  const n = rate / 2;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write('data', 36);
  b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(24 * Math.sin((2 * Math.PI * 440 * i) / rate) * Math.min(1, (n - i) / 800));
  return `data:audio/wav;base64,${b.toString('base64')}`;
}
/** A one-page PDF that says what it is. */
const PDF = `data:application/pdf;base64,${Buffer.from(
  '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj 4 0 obj<</Length 52>>stream\nBT /F1 14 Tf 20 60 Td (Episode 12: the script) Tj ET\nendstream endobj 5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
).toString('base64')}`;

interface Person {
  id: string;
  name: string;
  vanity?: string;
  bg: string;
  about?: string;
}

const ME: Person = { id: 'user:90001', name: 'Juniper Hale', bg: '#F7D154' };
const WREN: Person = { id: 'user:90101', name: 'Wren Hollis', vanity: 'hollowpine', bg: '#2f4858', about: 'Hollow Pine Audio: a fortnightly audio drama about a lighthouse that keeps more than ships off the rocks. Tiers: Listener ($3), Lantern Bearer ($5: bonus episodes and commentary), Keeper ($12: scripts early and your name in the credits).' };
const TAMSIN: Person = { id: 'user:90102', name: 'Tamsin Okafor', vanity: 'tamsinmaps', bg: '#7a5c2e', about: 'Hand-drawn fantasy maps, a region a month. Tiers: Free (sketches), Cartographer ($4: full-size maps), Guildmaster ($10: commissions queue).' };
const OTTO: Person = { id: 'user:90201', name: 'Otto Brandt', bg: '#5c7cfa' };
const LENA: Person = { id: 'user:90202', name: 'Lena Q.', bg: '#0ca678' };
const DARIO: Person = { id: 'user:90203', name: 'Dario M.', bg: '#c2255c' };
const PEOPLE = [WREN, TAMSIN, OTTO, LENA, DARIO];

const HOLLOW = { id: 'campaign:70101', name: 'Hollow Pine Audio', url: 'https://www.patreon.com/hollowpine' };
const MAPS = { id: 'campaign:70102', name: 'Tamsin Draws Maps', url: 'https://www.patreon.com/tamsinmaps' };

const ident = (p: Person): P.IdentityFact => ({ nativeId: p.id, displayName: p.name, ...(p.vanity ? { handle: p.vanity } : {}), avatarUrl: pic(p.bg, '#fff', p.name[0]!) });

/** Stream Chat channel ids, as the extractor names them (`<type>:<id>`); a thread is its channel and its first message. */
const LOUNGE = 'community_chat_lounge:hp-lounge-70101';
const MAP_ROOM = 'community_chat_lounge:tm-room-70102';
const DM = 'dm_creator_to_fan:70102-90001';
const THREAD = `${LOUNGE}|msg-hp-3`;

const postUrl = (slug: string, id: string) => `https://www.patreon.com/posts/${slug}-${id}`;

function world(epoch: number) {
  const ago = (ms: number) => epoch - ms;
  const posts: P.PostFact[] = [
    {
      id: '880001',
      url: postUrl('episode-12-lantern', '880001'),
      ts: ago(2 * H),
      author: WREN.id,
      place: HOLLOW,
      title: 'Episode 12: The Lantern Keeper',
      text: 'The lamp goes out for the first time in forty years, and Maren has to climb the stairs in the dark. Episode 12 is up, with the script for anyone who likes to read along.',
      files: [
        { name: 'Episode 12 - The Lantern Keeper.mp3', url: tone(), mime: 'audio/wav', bytes: 31_457_280, durationMs: 32 * 60_000 + 14_000 },
        { name: 'Episode 12 script.pdf', url: PDF, mime: 'application/pdf', bytes: 2_202_009 },
      ],
      counts: { replies: 4, likes: 61 },
    },
    {
      id: '880002',
      url: postUrl('bonus-commentary-season-two', '880002'),
      ts: ago(26 * H),
      author: WREN.id,
      place: HOLLOW,
      title: "Bonus: director's commentary for season two",
      text: 'Two hours of me talking over every episode of season two: what we cut, the storm we recorded in a real storm, and why the gull has a name.',
      locked: { reason: 'Join Lantern Bearer to unlock', minAmount: 500, currency: 'USD', url: 'https://www.patreon.com/hollowpine/membership' },
      counts: { replies: 9, likes: 33 },
    },
    {
      id: '880003',
      url: postUrl('which-region-next', '880003'),
      ts: ago(5 * H),
      author: TAMSIN.id,
      place: MAPS,
      title: 'Which region should I map next?',
      text: 'December is open. Vote for where the pen goes next, and tell me in the comments what you want hidden in the margins.',
      poll: {
        question: '',
        options: [
          { id: 'c1', text: 'The Saltmarsh Reaches' },
          { id: 'c2', text: 'Under-Kettle (the cave city)' },
          { id: 'c3', text: 'The Glass Sea, finished' },
        ],
        counts: { c1: 41, c2: 58, c3: 23 },
        voters: 122,
        expires: epoch + 3 * DAY,
      },
      counts: { replies: 2, likes: 48 },
    },
    {
      id: '880004',
      url: postUrl('coastline-study-wip', '880004'),
      ts: ago(3 * DAY),
      author: TAMSIN.id,
      place: MAPS,
      title: 'Coastline study, work in progress',
      text: 'Inking the Glass Sea coast. The towns are placeholders until I hear back from the poll.',
      media: [{ kind: 'image', url: COAST, width: 640, height: 400, alt: 'A hand-drawn coastline with two towns' }],
      counts: { replies: 0, likes: 27 },
    },
  ];
  // A comment, on the post `root`, answering `to` (the post, or another comment).
  const c = (n: number, root: string, who: Person, text: string, to: string, min: number, likes = 0): P.PostFact => ({ id: `c-${n}`, url: `${posts.find((p) => p.id === root)!.url}#comment-${n}`, ts: ago(min * MIN), author: who.id, text, replyTo: { id: to }, root, counts: { likes } });
  const comments: P.PostFact[] = [
    c(5501, '880001', OTTO, 'The stairs scene! I had to pause it and turn the lights on.', '880001', 100, 12),
    c(5502, '880001', ME, 'Is the gull going to be back in episode 13?', '880001', 90, 3),
    c(5503, '880001', WREN, 'The gull is always back. The gull is eternal.', 'c-5502', 60, 20),
    c(5504, '880001', LENA, 'Read the script first this time. Still got me.', '880001', 30, 2),
    c(5601, '880003', DARIO, 'Under-Kettle, and hide a dragon in the river delta please.', '880003', 120, 6),
    c(5602, '880003', ME, 'Saltmarsh! I want to see the bridges.', '880003', 70, 1),
  ];
  return { posts, comments };
}

/** One demo Patreon account, played: nothing is sent anywhere; what it does is logged (action writeLog). */
export class DemoPatreon implements InprocAdapter {
  private emit!: (ev: P.AdapterEvent) => void;
  private epoch = 0;
  private posts: P.PostFact[] = [];
  private comments: P.PostFact[] = [];
  private liked = new Set<string>();
  private votes = new Map<string, string>();
  private writes: string[] = [];
  private sent = 0;

  constructor(
    private acc: AccountRow,
    _dir: string,
  ) {}

  start(emit: (ev: P.AdapterEvent) => void) {
    this.emit = emit;
    this.epoch = JSON.parse(this.acc.config || '{}').epoch ?? Date.now();
    const w = world(this.epoch);
    this.posts = w.posts;
    this.comments = w.comments;
    const at = (min: number) => this.epoch - min * MIN;
    emit({ t: 'hello', network: 'patreon', version: 'demo', capabilities: ['send', 'history', 'markRead', 'react', 'profile', 'home', 'posts', 'postActions', 'publish', 'unpublish', 'postVote'] });
    emit({ t: 'status', status: 'online', self: { ...ident(ME), isSelf: true } });
    for (const p of PEOPLE) emit({ t: 'identity', identity: ident(p) });
    for (const p of [WREN, TAMSIN]) emit({ t: 'personAbout', who: p.id, about: { displayName: p.name, handle: p.vanity, avatar: ident(p).avatarUrl, bio: p.about, links: [{ label: 'Patreon', value: `patreon.com/${p.vanity}`, url: `https://www.patreon.com/${p.vanity}` }] }, ts: at(120) });
    // Each creator you support or follow is a space; its community chats are channels in it.
    for (const [camp, who] of [[HOLLOW, WREN], [MAPS, TAMSIN]] as const) emit({ t: 'space', space: { nativeId: camp.id, kind: 'community', name: camp.name, iconUrl: ident(who).avatarUrl } });
    const conv = (c: P.ConversationFact, msgs: { id: string; who: Person; min: number; body: string; reactions?: P.ReactionFact[] }[]) => {
      emit({ t: 'conversation', conversation: { ...c, lastMessageAt: at(msgs[msgs.length - 1]!.min) } });
      for (const m of msgs) emit({ t: 'message', live: false, message: { nativeId: m.id, conversation: c.nativeId, author: m.who.id, ts: at(m.min), body: m.body, ...(m.reactions ? { reactions: m.reactions } : {}) } });
    };
    conv({ nativeId: LOUNGE, shape: 'channel', variant: 'text', name: 'Lantern Bearers lounge', spaces: [{ nativeId: HOLLOW.id, position: '0001' }], participants: [ME.id, WREN.id, OTTO.id, LENA.id] }, [
      { id: 'msg-hp-1', who: WREN, min: 300, body: 'Recording episode 13 this weekend. Any sound you want hidden in the background?' },
      { id: 'msg-hp-2', who: OTTO, min: 280, body: 'A kettle that never quite boils.', reactions: [{ key: '😂', authors: [WREN.id, LENA.id] }] },
      { id: 'msg-hp-3', who: LENA, min: 200, body: 'Who else thinks the keeper knew about the second lamp all along?' },
      { id: 'msg-hp-4', who: WREN, min: 45, body: 'Episode 12 is up. Thank you all for the patience on this one.', reactions: [{ key: '❤️', authors: [OTTO.id, LENA.id, ME.id] }] },
    ]);
    conv({ nativeId: THREAD, shape: 'thread', variant: 'text', name: 'Who else thinks the keeper knew about the second lamp all along?', parentConversation: LOUNGE, thread: { joined: true } }, [
      { id: 'msg-hp-3a', who: OTTO, min: 190, body: 'The logbook page that was torn out. Has to be.' },
      { id: 'msg-hp-3b', who: ME, min: 150, body: 'And she never once looks surprised.' },
      { id: 'msg-hp-3c', who: WREN, min: 140, body: 'No comment 🤐' },
    ]);
    conv({ nativeId: MAP_ROOM, shape: 'channel', variant: 'text', name: 'Map room', spaces: [{ nativeId: MAPS.id, position: '0001' }], participants: [ME.id, TAMSIN.id, DARIO.id] }, [
      { id: 'msg-tm-1', who: TAMSIN, min: 600, body: 'New brushes came. Expect very dramatic coastlines.' },
      { id: 'msg-tm-2', who: DARIO, min: 560, body: 'Dramatic coastlines are the best coastlines.' },
    ]);
    conv({ nativeId: DM, shape: 'direct', participants: [ME.id, TAMSIN.id] }, [
      { id: 'msg-dm-1', who: ME, min: 400, body: 'Hi! Is a print of the Glass Sea map going to be possible once it is done?' },
      { id: 'msg-dm-2', who: TAMSIN, min: 180, body: 'Yes, Guildmasters get first pick of the prints. I will post sizes next week.' },
    ]);
    // Notifications, read-only (docs/feed.md): Patreon's own sentence for each.
    emit({ t: 'conversation', conversation: { nativeId: 'feed', shape: 'channel', variant: 'feed', name: 'Notifications', lastMessageAt: at(60) } });
    const post = (id: string) => [...this.posts, ...this.comments].find((p) => p.id === id);
    const notes: { id: string; who: Person; min: number; body: string; item: P.FeedItem }[] = [
      { id: 'notif:n-7001', who: WREN, min: 120, body: 'Hollow Pine Audio posted Episode 12: The Lantern Keeper', item: { type: 'other', text: 'Hollow Pine Audio posted Episode 12: The Lantern Keeper', post: post('880001') } },
      { id: 'notif:n-7002', who: WREN, min: 61, body: 'Wren Hollis liked your comment', item: { type: 'like', post: post('c-5502') } },
      { id: 'notif:n-7003', who: WREN, min: 60, body: 'The gull is always back. The gull is eternal.', item: { type: 'reply', post: post('c-5503'), theirs: post('c-5502') } },
    ];
    for (const n of notes) emit({ t: 'message', live: false, message: { nativeId: n.id, conversation: 'feed', author: n.who.id, ts: at(n.min), kind: n.item.type === 'reply' ? 'text' : 'system', body: n.body, ...(n.item.type === 'reply' ? { mentionsSelf: true } : {}), extra: { feed: n.item } } });
  }

  private all(): P.PostFact[] {
    return [...this.posts, ...this.comments];
  }

  private viewed(p: P.PostFact): P.PostFact {
    const liked = this.liked.has(p.id);
    const vote = this.votes.get(p.id);
    const under = this.comments.filter((c) => c.replyTo?.id === p.id && c.author === ME.id && c.id.startsWith('c-new')).length;
    const counts = p.counts ? { ...p.counts, likes: (p.counts.likes ?? 0) + Number(liked), replies: (p.counts.replies ?? 0) + under } : undefined;
    const poll = p.poll && vote ? { ...p.poll, mine: [vote], counts: { ...p.poll.counts, [vote]: (p.poll.counts?.[vote] ?? 0) + 1 }, voters: (p.poll.voters ?? 0) + 1 } : p.poll;
    return { ...p, ...(counts ? { counts } : {}), ...(poll ? { poll } : {}), viewer: { liked } };
  }

  private thread(id: string): P.PostThread | null {
    const focal = this.all().find((p) => p.id === id);
    if (!focal) return null;
    const ancestors: P.PostFact[] = [];
    for (let up = focal.replyTo?.id; up; ) {
      const p = this.all().find((x) => x.id === up);
      if (!p) break;
      ancestors.unshift(p);
      up = p.replyTo?.id;
    }
    const chains: P.PostFact[][] = [];
    const walk = (p: P.PostFact, path: P.PostFact[]) => {
      const kids = this.comments.filter((c) => c.replyTo?.id === p.id);
      if (!kids.length) return void (path.length && chains.push(path));
      for (const k of kids) walk(k, [...path, k]);
    };
    walk(focal, []);
    const v = (p: P.PostFact) => this.viewed(p);
    return { focal: v(focal), ancestors: ancestors.map(v), replies: chains.map((c) => c.map(v)), more: null };
  }

  command(cmd: P.AdapterCommand) {
    const reply = (result?: unknown) => 'id' in cmd && this.emit({ t: 'reply', id: cmd.id, ok: true, result });
    const fail = (error: string) => 'id' in cmd && this.emit({ t: 'reply', id: cmd.id, ok: false, error });
    switch (cmd.t) {
      case 'home':
        if (cmd.feed !== 'following') return fail(`Patreon has no ${cmd.feed === 'foryou' ? 'For you' : 'Explore'}`);
        if (cmd.cursor) return reply({ items: [], more: null, top: null } satisfies P.HomePage);
        return reply({ items: [...this.posts].sort((a, b) => b.ts - a.ts).map((post) => ({ post: this.viewed(post) })), more: null, top: null } satisfies P.HomePage);
      case 'post': {
        if (cmd.cursor) return reply({ ancestors: [], replies: [], more: null } satisfies P.PostThread);
        const t = this.thread(cmd.post);
        return t ? reply(t) : fail('Patreon did not give this post');
      }
      case 'profile': {
        const p = [ME, ...PEOPLE].find((x) => x.id === cmd.who);
        if (!p) return fail('no such user');
        const posts = this.posts.filter((x) => x.author === p.id).map((x) => this.viewed(x));
        return reply({ displayName: p.name, ...(p.vanity ? { handle: p.vanity } : {}), avatar: ident(p).avatarUrl, ...(p.about ? { bio: p.about } : {}), posts } satisfies P.PersonAbout);
      }
      case 'postAct': {
        if (!this.all().some((p) => p.id === cmd.post)) return fail('Patreon did not give this post');
        if (cmd.act.endsWith('repost') || cmd.act.endsWith('bookmark')) return fail('Patreon has no reposts or bookmarks');
        this.writes.push(`postAct:${cmd.act}`);
        if (cmd.act === 'like') this.liked.add(cmd.post);
        else this.liked.delete(cmd.post);
        return reply({ liked: this.liked.has(cmd.post) } satisfies P.PostViewer);
      }
      case 'postVote': {
        const p = this.posts.find((x) => x.id === cmd.post);
        if (!p?.poll) return fail('Patreon did not give this poll');
        if (this.votes.has(p.id)) return fail('You have already voted in this poll.');
        const choice = cmd.options[0];
        if (cmd.options.length !== 1 || !p.poll.options.some((o) => o.id === choice)) return fail('Choose one of the poll’s options');
        this.writes.push(`postVote:${p.id}`);
        this.votes.set(p.id, choice!);
        return reply(this.viewed(p));
      }
      case 'publish': {
        const to = cmd.replyTo ? this.all().find((p) => p.id === cmd.replyTo) : null;
        if (!to) return fail('Patreon takes only comments from here');
        this.writes.push('publish');
        const id = `c-new${++this.sent}`;
        const p: P.PostFact = { id, url: `${to.url.split('#')[0]}#comment-${id}`, ts: Date.now(), author: ME.id, text: cmd.text, replyTo: { id: to.id, ...(to.author ? { author: to.author } : {}) }, root: to.root ?? to.id, counts: { likes: 0 } };
        this.comments.push(p);
        return reply(p);
      }
      case 'unpublish': {
        const i = this.comments.findIndex((p) => p.id === cmd.post);
        if (i < 0) return reply({ deleted: true });
        if (this.comments[i]!.author !== ME.id) return fail('You can delete only your own comments');
        this.writes.push('unpublish');
        this.comments.splice(i, 1);
        return reply({ deleted: true });
      }
      case 'send': {
        this.writes.push(`send:${cmd.conversation}`);
        const nativeId = `sent-demo-${++this.sent}`;
        this.emit({ t: 'message', live: true, message: { nativeId, conversation: cmd.conversation, author: ME.id, ts: Date.now(), body: cmd.body } });
        return reply({ nativeId });
      }
      case 'react':
        this.writes.push('react');
        return reply({});
      case 'history':
        return reply({ count: 0, done: true } satisfies P.HistoryResult);
      case 'markRead':
        return reply({});
      case 'action':
        return reply(cmd.action === 'writeLog' ? { writes: this.writes } : { note: 'demo Patreon has no such action' });
      default:
        if ('id' in cmd) fail('the demo Patreon account cannot do that');
    }
  }

  stop() {}
}
