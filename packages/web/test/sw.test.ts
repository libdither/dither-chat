/** src/worker/sw.ts against a stand-in for its worker scope: what it shows, sends and closes. Chromium itself: scripts/manual/verify-reply.ts. */
import { expect, setSystemTime, test } from 'bun:test';
import type { FromWorker, ToWorker } from '../src/worker/messages.ts';
import { answerDesktopRing } from '../../../scripts/android-testpush.ts';
import { src, worker } from '../../../scripts/push-worker-fixture.ts';

const actions = (w: ReturnType<typeof worker>) => w.shown.at(-1)!.o.actions.map((a: any) => a.action);

test('a text action only where the browser can read the text and the hub said it may go out', async () => {
  const yes = worker();
  await yes.push({ title: 't', conversationId: 'cnv_1', canReply: true, replyTo: 'msg_1' });
  expect(yes.shown[0].o.actions[0]).toMatchObject({ action: 'reply', type: 'text' });
  expect(actions(yes)).toEqual(['reply', 'open']);
  expect(yes.shown[0].o.data.replyTo).toBe('msg_1');

  const firefox = worker({ canReply: false });
  await firefox.push({ title: 't', conversationId: 'cnv_1', canReply: true });
  expect(actions(firefox)).toEqual(['open']);

  const encrypted = worker();
  await encrypted.push({ title: 't', conversationId: 'cnv_1' });
  expect(actions(encrypted)).toEqual(['open']);

  const inbox = worker();
  await inbox.push({ title: 't', inbox: true });
  expect(actions(inbox)).toEqual([]);
  expect(inbox.shown[0].o.tag).toBe('dither-inbox');
});

test('a reply goes through the normal send, and clears the notification', async () => {
  const w = worker();
  await w.click({ conversationId: 'cnv_1', replyTo: 'msg_1' }, 'reply', '  on my way ');
  expect(w.fetched).toEqual([{ url: '/api/conversations/cnv_1/send', method: 'POST', body: { body: 'on my way', replyTo: 'msg_1' } }]);
  expect(w.closed).toEqual(['it', 'other:cnv_1']);
  expect(w.shown).toEqual([]);
  expect(w.opened).toEqual([]);
});

test('a reply names the message it answers, and one the hub holds says so and keeps the text', async () => {
  const row = { clientId: 'hub-1', state: 'held', hold: { count: 2, ids: ['msg_2', 'msg_3'] } };
  const w = worker({ fetch: async () => Response.json({ ok: true, queued: true, row }, { status: 202 }) });
  await w.click({ conversationId: 'cnv_1', replyTo: 'msg_1', messageId: 'msg_1' }, 'reply', 'on my way');
  expect(w.fetched[0].body).toEqual({ body: 'on my way', replyTo: 'msg_1', seenUpTo: { id: 'msg_1' } });
  expect(w.shown[0].title).toBe('Reply waiting');
  expect(w.shown[0].o.body).toBe('2 new messages came in. Open the chat to send it, edit it or cancel it. You wrote: on my way');
  expect(w.shown[0].o.data).toEqual({ conversationId: 'cnv_1', keep: true });
  expect(w.closed).toEqual([]);
});

test('a refusal shows what the hub said, and keeps what was typed', async () => {
  const w = worker({ fetch: async () => Response.json({ error: 'Sending to encrypted Matrix rooms is not supported yet' }, { status: 409 }) });
  await w.click({ conversationId: 'cnv_1' }, 'reply', 'hello');
  expect(w.shown[0].title).toBe('Reply not sent');
  expect(w.shown[0].o.body).toBe('Sending to encrypted Matrix rooms is not supported yet. You wrote: hello');
  expect(w.shown[0].o.tag).toBe('cnv_1');
  expect(w.shown[0].o.data.conversationId).toBe('cnv_1');
  // The only copy of what was typed: no read of the chat closes it (a clear below, shade.ts).
  expect(w.shown[0].o.data.keep).toBe(true);
  expect(w.closed).toEqual([]);
});

test('no answer at all is a failure too, and an answer without JSON is not a crash', async () => {
  const down = worker({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  await down.click({ conversationId: 'cnv_1' }, 'reply', 'hello');
  expect(down.shown[0].o.body).toStartWith('Could not reach the hub.');
  const gate = worker({ fetch: async () => new Response('cross-site request refused', { status: 403 }) });
  await gate.click({ conversationId: 'cnv_1' }, 'reply', 'hello');
  expect(gate.shown[0].o.body).toStartWith('The hub answered 403.');
});

test('a button with no text, or an empty reply, just opens the conversation', async () => {
  for (const reply of [null, undefined, '   ']) {
    const w = worker();
    await w.click({ conversationId: 'cnv_1' }, 'reply', reply);
    expect(w.fetched).toEqual([]);
    expect(w.opened).toEqual(['/#/inbox/c/cnv_1']);
    expect(w.closed).toEqual(['it']);
  }
});

test('a click elsewhere never sends', async () => {
  const w = worker();
  await w.click({ conversationId: 'cnv_1' }, 'open', 'stale');
  expect(w.fetched).toEqual([]);
  expect(w.opened).toEqual(['/#/inbox/c/cnv_1']);
});

/** The fetch handler alone, against a cache that holds one build's shell. */
function shell(cached: Record<string, string>, net: (url: string) => Promise<Response> = async () => new Response('network')) {
  let onFetch: (e: any) => void = () => {};
  const self: any = { addEventListener: (t: string, fn: (e: any) => void) => t === 'fetch' && (onFetch = fn), location: { origin: 'https://hub.example' } };
  const fetched: string[] = [];
  const cache = { match: async (r: any) => (cached[typeof r === 'string' ? r : new URL(r.url).pathname] !== undefined ? new Response(cached[typeof r === 'string' ? r : new URL(r.url).pathname]) : undefined), put: async () => {} };
  const fetchStub = async (r: any) => (fetched.push(typeof r === 'string' ? r : r.url), net(typeof r === 'string' ? r : r.url));
  new Function('self', 'fetch', 'NotificationEvent', 'caches', 'location', src)(self, fetchStub, function () {}, { open: async () => cache }, self.location);
  return {
    fetched,
    async get(path: string, mode = 'navigate'): Promise<string | null> {
      let res: Promise<Response> | null = null;
      onFetch({ request: { method: 'GET', url: 'https://hub.example' + path, mode }, respondWith: (p: Promise<Response>) => (res = p) });
      return res ? (await res as Response).text() : null;
    },
  };
}

test('opening the app never waits on the network: navigations get the cached shell', async () => {
  const s = shell({ '/index.html': 'cached shell' });
  expect(await s.get('/')).toBe('cached shell');
  expect(await s.get('/?source=pwa')).toBe('cached shell');
  expect(s.fetched).toEqual([]);
});

test('without a cached shell, the network', async () => {
  const s = shell({});
  expect(await s.get('/')).toBe('network');
});

test("the hub's own pages are never the app", async () => {
  const s = shell({ '/index.html': 'cached shell' });
  for (const p of ['/api/bootstrap', '/media/x/y', '/ca.crt', '/voice/dave/0123456789abcdef/libdave.mjs', '/calendar', '/calendar/', '/calendar/index.html']) expect(await s.get(p)).toBeNull();
  // The calendar's files (docs/calendar.md) are its own, not this build's.
  for (const p of ['/calendar/assets/index-abc.js', '/calendar/api/stream', '/calendar/sw.js']) expect(await s.get(p, 'cors')).toBeNull();
  expect(await s.get('/api/live', 'cors')).toBeNull();
});

test('what became of a push goes to the activity log, by its id and the device, and only when it has an id', async () => {
  const w = worker();
  await w.push({ title: 't', conversationId: 'cnv_1', nid: 'n1', device: 'sub1' });
  const events = () => w.fetched.filter((f) => f.url === '/api/activity/notifications').map((f) => f.body.events[0]);
  expect(events().map((e) => [e.id, e.device, e.event])).toEqual([
    ['n1', 'sub1', 'delivered'],
    ['n1', 'sub1', 'shown'],
  ]);
  expect(w.shown[0].o.data).toMatchObject({ nid: 'n1', device: 'sub1' });
  // The tap opens the conversation with the push's id in the hash, so the page can link the visit.
  await w.click(w.shown[0].o.data);
  expect(w.opened).toEqual(['/#/inbox/c/cnv_1?n=n1']);
  expect(events().at(-1)).toMatchObject({ id: 'n1', event: 'tapped' });
  await w.dismiss(w.shown[0].o.data);
  expect(events().at(-1)).toMatchObject({ id: 'n1', event: 'dismissed' });

  // A reply from the notification is an outcome too.
  await w.click(w.shown[0].o.data, 'reply', 'ok');
  expect(events().at(-1)).toMatchObject({ id: 'n1', event: 'replied' });

  const quiet = worker();
  await quiet.push({ title: 't', conversationId: 'cnv_1' });
  await quiet.click({ conversationId: 'cnv_1' });
  expect(quiet.fetched).toEqual([]);
  expect(quiet.opened).toEqual(['/#/inbox/c/cnv_1']);
});

test('the network badges in sw.js are the app’s own glyphs and colours', async () => {
  const { GLYPH } = await import('../src/brand.ts');
  const { NETWORK_META } = await import('@dither-chat/protocol');
  const nets = new Function(`${src.match(/(?:var|const) NETWORKS = \{[\s\S]*?\n\s*\};/)![0]}; return NETWORKS;`)();
  for (const [n, glyph] of Object.entries(GLYPH)) expect(nets[n]).toEqual({ color: (NETWORK_META as any)[n].color, glyph });
});

test('a page without push hands its notification to the worker; without a canvas it keeps the app icon', async () => {
  const w = worker();
  await w.notify({ title: 'Ana · Signal', body: 'hi', conversationId: 'cnv_1', network: 'signal', icon: '/media/x/y', nid: 'n1', tapMessageId: 'msg_1' });
  expect(w.shown[0].title).toBe('Ana · Signal');
  expect(w.shown[0].o).toMatchObject({ tag: 'cnv_1', icon: '/icon-192.png', badge: '/icon-192.png', data: { nid: 'n1', messageId: 'msg_1' } });
  expect(actions(w)).toEqual(['open']);
});

test("a group's or channel's own picture over the sender's; a DM, or a group without one, the sender's", async () => {
  // Just enough canvas for looks() to draw; what it fetches is the picture it chose.
  const g: any = globalThis;
  const saved = { OffscreenCanvas: g.OffscreenCanvas, Path2D: g.Path2D, createImageBitmap: g.createImageBitmap };
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  g.OffscreenCanvas = class {
    getContext() {
      return ctx;
    }
    async convertToBlob() {
      return new Blob([new Uint8Array([1])]);
    }
  };
  g.Path2D = class {};
  g.createImageBitmap = async () => ({ width: 1, height: 1 });
  try {
    const pictures: string[] = [];
    const w = worker({ fetch: async (url) => (pictures.push(url), new Response('x')) });
    const base = { title: 't', conversationId: 'cnv_1', network: 'discord', icon: '/media/sender' };
    await w.push({ ...base, conv: { title: 'Trip', shape: 'group', icon: '/media/group' } });
    await w.push({ ...base, conv: { title: 'general', shape: 'channel', icon: '/media/server' } });
    await w.push({ ...base, icon: '/media/ann', conv: { title: 'Ann', shape: 'direct', icon: '/media/ann-dm' } });
    await w.push({ ...base, icon: '/media/bo', conv: { title: 'Trip', shape: 'group' } });
    await w.push({ ...base, icon: '/media/cy' });
    expect(pictures).toEqual(['/media/group', '/media/server', '/media/ann', '/media/bo', '/media/cy']);
    // No picture at all: still drawn (the letter on a disc), with nothing fetched.
    await w.push({ title: 'Zed', conversationId: 'cnv_2', network: 'discord', conv: { title: 'Zed', shape: 'group' } });
    expect(pictures).toHaveLength(5);
    expect(w.shown.at(-1)!.o.icon).toStartWith('data:image/png;base64,');
  } finally {
    Object.assign(g, saved);
  }
});

const titles = (w: ReturnType<typeof worker>) => w.shown.at(-1)!.o.actions.map((a: any) => a.title);
const base = { title: 't', conversationId: 'cnv_1', messageId: 'msg_1' };

test('the actions go by how it reached you: a sound "Worth it" and "Could have waited", a silent Show or list row "Quieter" and "Louder"', async () => {
  const w = worker();
  await w.push({ ...base, canReply: true, tier: 'push', level: 'push' });
  // A browser shows two: both answers.
  expect(titles(w)).toEqual(['Worth it', 'Could have waited']);
  expect(actions(w)).toEqual(['worth', 'could_wait']);
  await w.push({ ...base, canReply: true, tier: 'quiet', level: 'quiet' });
  expect(titles(w)).toEqual(['Quieter', 'Louder']);
  expect(actions(w)).toEqual(['quieter', 'louder']);
  await w.push({ ...base, canReply: true, tier: 'digest', level: 'quiet' });
  expect(titles(w)).toEqual(['Quieter', 'Louder']);
  expect(actions(w)).toEqual(['quieter', 'louder']);
  // Where no reply can be typed, or the hub said it may not go out: the answers alone.
  const firefox = worker({ canReply: false });
  await firefox.push({ ...base, canReply: true, tier: 'push' });
  expect(titles(firefox)).toEqual(['Worth it', 'Could have waited']);
  await firefox.push({ ...base, tier: 'quiet' });
  expect(titles(firefox)).toEqual(['Quieter', 'Louder']);
  await firefox.push({ ...base, tier: 'digest' });
  expect(titles(firefox)).toEqual(['Quieter', 'Louder']);
  // Without the message's id there is nothing to answer: it opens, as before.
  await w.push({ title: 't', conversationId: 'cnv_1', tier: 'quiet' });
  expect(actions(w)).toEqual(['open']);
  // Mail takes only "Less like this", and nothing on an alert.
  await w.push({ ...base, messageId: 'mml_1', mailThreadId: 'cnv_1', tier: 'digest', level: 'quiet' });
  expect(titles(w)).toEqual(['Less like this']);
  await w.push({ ...base, messageId: 'mml_1', mailThreadId: 'cnv_1', tier: 'push', level: 'push' });
  expect(actions(w)).toEqual(['open']);
});

test('an answer from a notification goes to the loudness answers; mail\'s "Less like this" and the old marks to the feedback route', async () => {
  const w = worker();
  await w.click({ ...base }, 'could_wait');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/loudness/answers', method: 'POST', body: { messageId: 'msg_1', answer: 'could_wait', source: 'notification' } });
  await w.click({ ...base }, 'louder');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/loudness/answers', body: { answer: 'louder' } });
  await w.click({ ...base }, 'quieter');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/loudness/answers', body: { messageId: 'msg_1', answer: 'quieter', source: 'notification' } });
  await w.click({ ...base, messageId: 'mml_1' }, 'less');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/messages/mml_1/feedback', body: { less: true } });
  // A notification shown before the scale still carries the old marks.
  await w.click({ ...base }, 'wrong');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/messages/msg_1/feedback', body: { alert: false } });
  expect(w.closed).toHaveLength(5);
});

test('only an alert may sound: a Conversation and a list row are silent, whatever else the push says', async () => {
  const w = worker();
  const said = () => {
    const o = w.shown.at(-1)!.o;
    return { silent: o.silent, renotify: o.renotify };
  };
  await w.push({ ...base, tier: 'push', level: 'push' });
  expect(said()).toEqual({ silent: false, renotify: true });
  await w.push({ ...base, tier: 'quiet', level: 'quiet' });
  expect(said()).toEqual({ silent: true, renotify: false });
  await w.push({ ...base, tier: 'digest', level: 'quiet' });
  expect(said()).toEqual({ silent: true, renotify: false });
  await w.push({ ...base, tier: 'quiet', level: 'quiet', alert: true });
  expect(said()).toEqual({ silent: true, renotify: false });
  await w.push({ ...base, tier: 'digest', level: 'quiet', alert: true });
  expect(said()).toEqual({ silent: true, renotify: false });
  // An alert the hub sends as an update to one already showing: no second sound.
  await w.push({ ...base, tier: 'push', level: 'push', alert: false });
  expect(said()).toEqual({ silent: true, renotify: false });
  // The tier wins over the level beside it.
  await w.push({ ...base, tier: 'digest', level: 'push' });
  expect(said()).toEqual({ silent: true, renotify: false });
  expect(titles(w)).toEqual(['Quieter', 'Louder']);
});

test('a hub from before the tiers says only the level: quiet is a silent Conversation, anything else an alert', async () => {
  const w = worker();
  await w.push({ ...base, canReply: true, level: 'quiet' });
  expect(w.shown.at(-1)!.o).toMatchObject({ silent: true, renotify: false });
  expect(titles(w)).toEqual(['Quieter', 'Louder']);
  await w.push({ ...base, canReply: true, level: 'push' });
  expect(w.shown.at(-1)!.o).toMatchObject({ silent: false, renotify: true });
  expect(titles(w)).toEqual(['Worth it', 'Could have waited']);
  await w.push({ ...base, canReply: true });
  expect(w.shown.at(-1)!.o).toMatchObject({ silent: false, renotify: true });
  expect(titles(w)).toEqual(['Worth it', 'Could have waited']);
});

test('a mark from the notification tells the hub what it says, closes it, and opens nothing', async () => {
  for (const [action, body] of [
    ['wrong', { alert: false }],
    ['alert', { alert: true }],
    ['less', { less: true }],
  ] as const) {
    const w = worker();
    await w.click({ conversationId: 'cnv_1', messageId: 'msg_1' }, action);
    expect(w.fetched).toEqual([{ url: '/api/messages/msg_1/feedback', method: 'POST', body }]);
    expect(w.closed).toEqual(['it']);
    expect(w.opened).toEqual([]);
  }
  // In its place a silent "Noted", which closes itself, and only itself: a push since then stays.
  const w = worker({ showing: [{ tag: 'cnv_1', data: { noted: true } }, { tag: 'cnv_1', data: { messageId: 'msg_2' } }] });
  await w.click({ conversationId: 'cnv_1', messageId: 'msg_1' }, 'could_wait');
  expect(w.shown).toHaveLength(1);
  expect(w.shown[0]).toMatchObject({ title: 'Noted: Could have waited', o: { body: 'More like this will wait.', tag: 'cnv_1', silent: true, data: { conversationId: 'cnv_1', noted: true } } });
  expect(w.closed).toEqual(['it', 'other:cnv_1']);
  // A refusal, or no hub: "Answer not saved" says why, and stays.
  const refused = worker({ fetch: async () => Response.json({ error: 'No such message' }, { status: 409 }) });
  await refused.click({ conversationId: 'cnv_1', messageId: 'msg_1' }, 'worth');
  expect(refused.shown[0]).toMatchObject({ title: 'Answer not saved', o: { body: 'Worth it: No such message.', tag: 'cnv_1', silent: true } });
  expect(refused.shown[0].o.data.noted).toBeUndefined();
  expect(refused.closed).toEqual(['it']);
  const down = worker({ fetch: async () => Promise.reject(new TypeError('Failed to fetch')) });
  await down.click({ conversationId: 'cnv_1', messageId: 'msg_1' }, 'louder');
  expect(down.shown[0].o.body).toBe('Louder: Could not reach the hub.');
  // Without a message, or with an action from a notification shown before the tiers, it opens the conversation.
  const none = worker();
  await none.click({ conversationId: 'cnv_1' }, 'less');
  expect(none.fetched).toEqual([]);
  expect(none.opened).toEqual(['/#/inbox/c/cnv_1']);
  const old = worker();
  await old.click({ conversationId: 'cnv_1', messageId: 'msg_1' }, 'up');
  expect(old.fetched).toEqual([]);
  expect(old.opened).toEqual(['/#/inbox/c/cnv_1?nm=msg_1']);
});

test('opening a notification identifies its exact chat or mail message with or without activity logging', async () => {
  const w = worker();
  await w.push({ title: 'Chat', conversationId: 'cnv_1', nid: 'n1', messageId: 'msg_1' });
  await w.click(w.shown[0].o.data);
  await w.click({ conversationId: 'cnv_1', messageId: 'msg_2' });
  await w.click({ conversationId: 'mth_1', messageId: 'mml_1' });
  await w.click({ conversationId: 'cnv_1', nid: 'n3', messageId: 'msg_3', keep: true });
  await w.click({ conversationId: 'cnv_1', messageId: 'ntc_1' });
  expect(w.opened).toEqual(['/#/inbox/c/cnv_1?n=n1&nm=msg_1', '/#/inbox/c/cnv_1?nm=msg_2', '/#/inbox/c/mth_1?nm=mml_1', '/#/inbox/c/cnv_1?n=n3', '/#/inbox/c/cnv_1']);
});

test('a conversation shows its unread lines, and sounds only when the hub says so', async () => {
  const w = worker();
  const lines = [
    { author: 'Ann', key: 'p1', body: 'are you coming', ts: 1 },
    { author: 'Bo', key: 'p2', body: 'leaving at 6', ts: 2 },
  ];
  await w.push({ title: 'Family', body: 'Bo: leaving at 6', conversationId: 'cnv_1', tier: 'push', level: 'push', alert: false, count: 3, conv: { title: 'Family', shape: 'group' }, lines });
  expect(w.shown.at(-1)!.title).toBe('Family (3)');
  expect(w.shown.at(-1)!.o.body).toBe('Ann: are you coming\nBo: leaving at 6');
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'cnv_1', renotify: false, silent: true });
  await w.push({ title: 'Ann · Signal', conversationId: 'cnv_2', tier: 'push', level: 'push', alert: true, conv: { title: 'Ann', shape: 'direct' }, lines: lines.slice(0, 1).concat({ ...lines[0], body: 'hello?' }) });
  expect(w.shown.at(-1)!.title).toBe('Ann · Signal');
  expect(w.shown.at(-1)!.o.body).toBe('are you coming\nhello?');
  expect(w.shown.at(-1)!.o).toMatchObject({ renotify: true, silent: false });
  // An older hub: no lines, and an alert always sounds.
  await w.push({ title: 'Old', body: 'hi', conversationId: 'cnv_3', level: 'push' });
  expect(w.shown.at(-1)!.o).toMatchObject({ body: 'hi', renotify: true, silent: false });
  // A list row's lines are grouped the same way, silently.
  await w.push({ title: 'Family', conversationId: 'cnv_1', tier: 'digest', level: 'quiet', count: 2, conv: { title: 'Family', shape: 'group' }, lines });
  expect(w.shown.at(-1)!.title).toBe('Family (2)');
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'cnv_1', body: 'Ann: are you coming\nBo: leaving at 6', renotify: false, silent: true });
});

test('a request (docs/add.md): silent, a notification of its own, and a tap opens it under Requests', async () => {
  const w = worker();
  await w.push({ title: 'Jules invited you to Nix Hackathon 2026', body: 'On Matrix matrix.org. It waits under Requests.', requestId: 'req_abc', level: 'quiet', tier: 'digest', importance: 0.7, nid: 'n7', device: 'd' });
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'request:req_abc', silent: true, renotify: false, actions: [] });
  // From a hub before the tiers, the same.
  await w.push({ title: 'Jules invited you', requestId: 'req_old', level: 'quiet' });
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'request:req_old', silent: true, renotify: false, actions: [] });
  w.shown.pop();
  await w.click(w.shown.at(-1)!.o.data);
  expect(w.opened).toEqual(['/#/requests/req_abc?n=n7']);
});

test('a notice (docs/notices.md): one notification per group, its marks, and a tap opens it under Notices', async () => {
  const w = worker();
  await w.push({ title: 'GitHub · o/r', body: 'Secret leaked', conversationId: 'ntg_g', noticeId: 'ntc_a', messageId: 'ntc_a', network: 'notice', tier: 'push', level: 'push', alert: true, nid: 'n9', device: 'd' });
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'ntg_g', renotify: true, silent: false });
  expect(w.shown.at(-1)!.o.actions.map((a: { action: string }) => a.action)).toEqual(['wrong']);
  await w.click(w.shown.at(-1)!.o.data);
  expect(w.opened).toEqual(['/#/notices/ntc_a?n=n9']);
  // A group's id without its notice (quiet hours' summary): Notices.
  await w.click({ conversationId: 'ntg_g' });
  expect(w.opened.at(-1)).toBe('/#/notices');
});

test('a calendar reminder (docs/calendar.md): one per event, Join opens the meeting, a tap opens the calendar there', async () => {
  const w = worker();
  const calendar = { open: '#/day/2026-11-14', eventKey: 'evt_1', reminderId: 'evt_1|1|10', meetingUrl: 'https://meet.example/abc' };
  await w.push({ title: 'Standup', body: 'in 10 min · 10:00–10:15', calendar, tier: 'push', level: 'push', nid: 'n9', device: 'd' });
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'calendar:evt_1', silent: false, renotify: true });
  expect(actions(w)).toEqual(['join']);
  await w.click(w.shown.at(-1)!.o.data, 'join');
  expect(w.opened).toEqual(['https://meet.example/abc']);
  await w.click(w.shown.at(-1)!.o.data);
  expect(w.opened.at(-1)).toBe('/#/calendar/day/2026-11-14');
  // Without a meeting, no action; held by quiet hours, silent.
  await w.push({ title: 'Dentist', calendar: { ...calendar, eventKey: 'evt_2', meetingUrl: null }, tier: 'quiet', level: 'quiet' });
  expect(w.shown.at(-1)!.o).toMatchObject({ tag: 'calendar:evt_2', silent: true, actions: [] });
  // Join with a link that is not a web page opens the calendar instead.
  await w.click({ calendar: { ...calendar, meetingUrl: 'javascript:alert(1)' } }, 'join');
  expect(w.opened.at(-1)).toBe('/#/calendar/day/2026-11-14');
});

test('a clear push closes the conversation and shows nothing', async () => {
  const w = worker();
  await w.push({ clear: 'cnv_9', device: 'd' });
  expect(w.shown.length).toBe(0);
  expect(w.closed).toEqual(['other:cnv_9']);
});

test('a clear closes each of its notifications only up to where it was read, so a newer alert stays', async () => {
  const w = worker({ showing: [{ tag: 'cnv_1', data: { ts: 100 } }, { tag: 'cnv_2', data: { ts: 300 } }, { tag: 'cnv_3', data: {} }, { tag: 'cnv_4', data: { ts: 50 } }] });
  // One push carries what the hub still owes this browser (hub clears.ts): its own, then `more`.
  await w.push({ clear: 'cnv_1', upTo: 150, more: [{ clear: 'cnv_2', upTo: 200 }, { clear: 'cnv_3', upTo: 1 }, { nonsense: true }], device: 'd' });
  // cnv_2 shows a message from after the read: it stays. cnv_3 says nothing of its time (a page's own): it goes.
  expect(w.closed).toEqual(['other:cnv_1', 'other:cnv_3']);
  expect(w.shown).toEqual([]);
  // Without upTo (an older hub, the Android app's form), it closes whatever shows.
  await w.push({ clear: 'cnv_2' });
  expect(w.closed).toEqual(['other:cnv_1', 'other:cnv_3', 'other:cnv_2']);
});

test('a notification keeps the newest message it shows, for those clears', async () => {
  const w = worker();
  const line = (ts: number) => ({ author: 'Ann', key: 'k', body: 'hi', ts });
  await w.push({ title: 'Ann', conversationId: 'cnv_1', lines: [line(100), line(200)] });
  expect(w.shown.at(-1)!.o.data.ts).toBe(200);
  await w.push({ title: 'Ann', conversationId: 'cnv_1', ts: 250, lines: [line(100)] });
  expect(w.shown.at(-1)!.o.data.ts).toBe(250);
  await w.push({ title: 'Quiet hours', conversationId: 'cnv_1' });
  expect(w.shown.at(-1)!.o.data.ts).toBeUndefined();
  expect(w.shown.at(-1)!.o.data.keep).toBeUndefined();
  // A reminder you set, or the summary when quiet hours end (hub notify.ts): kept until tapped or swiped.
  await w.push({ title: 'A reminder', conversationId: 'cnv_1', keep: true });
  expect(w.shown.at(-1)!.o.data.keep).toBe(true);
  await w.push({ title: 'Ann', conversationId: 'cnv_1', keep: 'yes' });
  expect(w.shown.at(-1)!.o.data.keep).toBeUndefined();
});

test('a clear never closes a reminder, a held summary or "Reply not sent", with upTo or without', async () => {
  const w = worker({ showing: [{ tag: 'cnv_1', data: { keep: true } }, { tag: 'cnv_2', data: { conversationId: 'cnv_2', keep: true } }, { tag: 'cnv_3', data: { ts: 10 } }] });
  await w.push({ clear: 'cnv_1', upTo: 900, more: [{ clear: 'cnv_2', upTo: 900 }, { clear: 'cnv_3', upTo: 900 }], device: 'd' });
  await w.push({ clear: 'cnv_1' });
  expect(w.closed).toEqual(['other:cnv_3']);
  expect(w.shown).toEqual([]);
});

test('a page out of sight lets a new build in only while no window of the app is in sight; the bar always does', async () => {
  const run = async (data: unknown, windows: { visibilityState: string }[]) => {
    const listeners: Record<string, (e: any) => void> = {};
    let skipped = 0;
    const self: any = {
      registration: {},
      addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] = fn),
      skipWaiting: () => void skipped++,
      clients: { matchAll: async (o: any) => (o?.includeUncontrolled ? windows : []) },
    };
    new Function('self', 'fetch', 'NotificationEvent', 'caches', src)(self, async () => Response.json({}), function () {}, {});
    let done: Promise<unknown> = Promise.resolve();
    listeners.message({ data, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    return skipped;
  };
  const hidden = { visibilityState: 'hidden' };
  const visible = { visibilityState: 'visible' };
  expect(await run({ t: 'skipWaiting', unlessSeen: true }, [hidden, hidden])).toBe(1);
  expect(await run({ t: 'skipWaiting', unlessSeen: true }, [hidden, visible])).toBe(0);
  expect(await run('skipWaiting' satisfies ToWorker, [visible])).toBe(1);
  expect(await run({ t: 'skipWaiting', unlessSeen: true, extra: 1 }, [hidden])).toBe(1);
  expect(await run({ t: 'skipWaiting' }, [hidden])).toBe(0);
  expect(await run({ t: 'future' }, [hidden])).toBe(0);
  expect(await run(null, [hidden])).toBe(0);
});

/** A cache as the Cache API keeps one: entries in the order they went in, a put of the same URL going last. */
function fakeCache(opts: { failPut?: boolean } = {}) {
  const m = new Map<string, any>();
  const stats = { matches: 0, puts: 0, deletes: 0, keys: 0 };
  return {
    m,
    stats,
    match: async (r: any) => {
      stats.matches++;
      return m.get(typeof r === 'string' ? r : r.url);
    },
    put: async (r: any, res: any) => {
      stats.puts++;
      if (opts.failPut) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      const key = typeof r === 'string' ? r : r.url;
      m.delete(key);
      m.set(key, res);
    },
    delete: async (r: any) => {
      stats.deletes++;
      return m.delete(typeof r === 'string' ? r : r.url);
    },
    keys: async () => {
      stats.keys++;
      return [...m.keys()].map((url) => ({ url }));
    },
  };
}

/** A response from this origin ('basic'), as the browser hands the worker one. */
function served(type: string, size: number, status = 200) {
  const r = new Response('x'.repeat(Math.min(size, 16)), { status, headers: { 'content-type': type, 'content-length': String(size) } });
  Object.defineProperty(r, 'type', { value: 'basic' });
  return r;
}

/** The fetch and message handlers, with pictures served from `net` and kept in a cache of their own. */
function pictures(
  net: (url: string) => Response = () => served('image/png', 2000),
  opts: { media?: ReturnType<typeof fakeCache>; meta?: ReturnType<typeof fakeCache> } = {},
) {
  const on: Record<string, (e: any) => void> = {};
  const self: any = { addEventListener: (t: string, fn: (e: any) => void) => (on[t] = fn), location: { origin: 'https://hub.example' } };
  const fetched: string[] = [];
  const media = opts.media ?? fakeCache();
  const meta = opts.meta ?? fakeCache();
  const present = new Set<string>();
  if (media.m.size > 0) present.add('dither-media-v1');
  if (meta.m.size > 0) present.add('dither-media-meta-v1');
  const extra = new Map<string, ReturnType<typeof fakeCache>>();
  const caches = {
    has: async (name: string) =>
      present.has(name) ||
      (name === 'dither-media-v1' && media.m.size > 0) ||
      (name === 'dither-media-meta-v1' && meta.m.size > 0),
    delete: async (name: string) => {
      present.delete(name);
      if (name === 'dither-media-v1') media.m.clear();
      else if (name === 'dither-media-meta-v1') meta.m.clear();
      else extra.delete(name);
      return true;
    },
    open: async (name: string) => {
      present.add(name);
      if (name === 'dither-media-v1') return media;
      if (name === 'dither-media-meta-v1') return meta;
      if (!extra.has(name)) extra.set(name, fakeCache());
      return extra.get(name)!;
    },
  };
  let nextTimer = 1;
  const timers = new Map<number, () => void>();
  const fakeSetTimeout = (fn: () => void) => {
    const id = nextTimer++;
    timers.set(id, fn);
    return id;
  };
  const fakeClearTimeout = (id: number) => void timers.delete(id);
  new Function('self', 'fetch', 'NotificationEvent', 'caches', 'location', 'setTimeout', 'clearTimeout', src)(
    self,
    async (r: any) => (fetched.push(r.url), net(r.url)),
    function () {},
    caches,
    self.location,
    fakeSetTimeout,
    fakeClearTimeout,
  );
  return {
    fetched,
    media,
    meta,
    caches,
    deleteCache: (name: string) => caches.delete(name),
    pendingTimers: () => timers.size,
    async flushTimers() {
      for (const [id, fn] of [...timers.entries()]) {
        timers.delete(id);
        fn();
      }
      // Let queued microtasks / withMediaLock settle.
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
    /** null: the worker left it to the network. */
    async get(path: string, o: { destination?: string; range?: boolean } = {}): Promise<Response | null> {
      let res: Promise<Response> | null = null;
      const later: Promise<unknown>[] = [];
      on.fetch({
        request: { method: 'GET', url: 'https://hub.example' + path, mode: 'no-cors', destination: o.destination ?? 'image', headers: new Headers(o.range ? { range: 'bytes=0-' } : {}) },
        respondWith: (p: Promise<Response>) => (res = p),
        waitUntil: (p: Promise<unknown>) => void later.push(p),
      });
      const out = res ? await res : null;
      await Promise.all(later);
      return out;
    },
    async message(data: ToWorker) {
      let done: Promise<unknown> = Promise.resolve();
      on.message({ data, waitUntil: (p: Promise<unknown>) => (done = p) });
      await done;
    },
  };
}

test('a picture is fetched once, then comes from the cache, a page’s own fetch of it too', async () => {
  const w = pictures();
  expect((await w.get('/media/sig/abc?a=acc_1'))?.status).toBe(200);
  expect((await w.get('/media/sig/abc?a=acc_1'))?.status).toBe(200);
  expect((await w.get('/media/sig/abc?a=acc_1', { destination: '' }))?.status).toBe(200);
  expect((await w.get('/emoji/discord/123'))?.status).toBe(200);
  await w.get('/emoji/discord/123');
  expect(w.fetched).toEqual(['https://hub.example/media/sig/abc?a=acc_1', 'https://hub.example/emoji/discord/123']);
});

test('only whole, small images are kept: not a range, a video, a refusal, or something too big or of no stated size', async () => {
  const types: Record<string, Response> = {};
  const w = pictures((url) => types[new URL(url).pathname]!);
  // A range request (a video seeking) and a video element's request go straight to the network.
  expect(await w.get('/media/sig/vid', { range: true })).toBeNull();
  expect(await w.get('/media/sig/vid', { destination: 'video' })).toBeNull();
  const kinds: [string, () => Response][] = [
    ['/media/sig/mp4', () => served('video/mp4', 2000)],
    ['/media/sig/gone', () => served('image/png', 9, 404)],
    ['/media/sig/huge', () => served('image/jpeg', 600 * 1024)],
    ['/media/sig/pdf', () => served('application/pdf', 2000)],
    ['/media/sig/unsized', () => {
      const r = new Response('x', { headers: { 'content-type': 'image/png' } });
      r.headers.delete('content-length');
      Object.defineProperty(r, 'type', { value: 'basic' });
      return r;
    }],
  ];
  for (const [p, make] of kinds) {
    types[p] = make();
    await w.get(p, { destination: '' });
    types[p] = make();
    await w.get(p, { destination: '' });
  }
  expect(w.media.m.size).toBe(0);
  expect(w.fetched.length).toBe(kinds.length * 2);
});

test('past its bounds the oldest pictures go first', async () => {
  const w = pictures();
  // Already full to the count, every entry small: the next 25 new ones push out the 25 oldest.
  for (let i = 0; i < 4000; i++) w.media.m.set(`https://hub.example/media/s/old${i}`, served('image/png', 100));
  for (let i = 0; i < 25; i++) await w.get(`/media/s/new${i}`);
  expect(w.media.m.size).toBe(4000);
  expect(w.media.m.has('https://hub.example/media/s/old24')).toBe(false);
  expect(w.media.m.has('https://hub.example/media/s/old25')).toBe(true);
  expect(w.media.m.has('https://hub.example/media/s/new24')).toBe(true);
  // By bytes: 127 kept and 25 new of 512 KB are 76 MB; the 24 oldest go, leaving 64 MB.
  const big = pictures(() => served('image/png', 512 * 1024));
  for (let i = 0; i < 127; i++) big.media.m.set(`https://hub.example/media/s/big${i}`, served('image/png', 512 * 1024));
  for (let i = 0; i < 25; i++) await big.get(`/media/s/more${i}`);
  expect(big.media.m.size).toBe(128);
  expect(big.media.m.has('https://hub.example/media/s/big23')).toBe(false);
  expect(big.media.m.has('https://hub.example/media/s/big24')).toBe(true);
});

test('pictures fetched through an account that left go; the rest, and emoji, stay', async () => {
  const w = pictures();
  for (const p of ['/media/s/a?a=acc_1', '/media/s/b?a=acc_2', '/media/s/c?a=acc_2', '/media/s/d', '/emoji/discord/1']) await w.get(p);
  await w.message({ t: 'keepAccounts', ids: ['acc_1'] });
  expect([...w.media.m.keys()].map((u) => u.slice('https://hub.example'.length))).toEqual(['/media/s/a?a=acc_1', '/media/s/d', '/emoji/discord/1']);
});

test('a clear arriving during the ring check wins over its late response', async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const w = worker({ fetch: () => { started.resolve(); return response.promise; } });
  const ringing = w.push({ conversationId: 'cnv_1', call: { id: 'cll_1', canAnswer: true } });
  await started.promise;
  await w.push({ clear: 'call:cll_1' });
  response.resolve(Response.json({ calls: [{ id: 'cll_1', ringing: true }] }));
  await ringing;
  expect(w.shown[0].o.silent).toBe(true);
  expect(w.closed).toEqual(['other:call:cll_1', 'other:call:cll_1']);
});

test('the Android call check waits for the bundled desktop worker to show the exact ring before answering', async () => {
  const posted: unknown[] = [];
  const showing = Promise.withResolvers<void>();
  const displayed = Promise.withResolvers<void>();
  const findingWindow = Promise.withResolvers<void>();
  const windowReady = Promise.withResolvers<void>();
  const notifications: any[] = [];
  const self = Object.assign(new EventTarget(), {
    clients: {
      async matchAll() {
        findingWindow.resolve();
        await windowReady.promise;
        return [{ focus: async () => {}, postMessage: (m: unknown) => posted.push(m) }];
      },
    },
    registration: {
      async showNotification(_title: string, o: any) {
        showing.resolve();
        await displayed.promise;
        notifications.push({ ...o, close() {} });
      },
      async getNotifications({ tag }: { tag: string }) {
        if (!notifications.length) throw new Error('Read the ring before display finished');
        return notifications.filter((n) => n.tag === tag);
      },
    },
  });
  class WorkerEvent extends Event {
    constructor(type: string, init: object) {
      super(type);
      Object.assign(this, init);
    }
  }
  const install = new Function('self', 'ExtendableMessageEvent', 'NotificationEvent', `${src}\nreturn {
    exposed: typeof showRing !== 'undefined',
    answer: () => ${answerDesktopRing('cnv_1', 'cll_1')}
  }`);
  const { exposed, answer } = install(self, WorkerEvent, WorkerEvent);
  expect(exposed).toBe(false);
  // The worker must finish both showing the notification and handing the Answer to the page.
  const done = answer().then(() => expect(posted).toHaveLength(1));
  await Promise.race([showing.promise, done]);
  expect(posted).toEqual([]);
  displayed.resolve();
  await Promise.race([findingWindow.promise, done]);
  windowReady.resolve();
  await done;
  expect(notifications[0]).toMatchObject({ tag: 'call:cll_1', data: { call: 'cll_1' }, actions: [{ action: 'answer' }] });
  expect(posted).toEqual([{ t: 'open', hash: '#/inbox/c/cnv_1', conversationId: 'cnv_1', call: 'cll_1' }]);

  // Neither a stale ring nor this call without an Answer action can join a call.
  self.registration.getNotifications = async () => [
    { ...notifications[0], data: { call: 'cll_other' } },
    { ...notifications[0], actions: [] },
  ];
  await expect(answer()).rejects.toThrow('No Answer action for call:cll_1');
  expect(posted).toHaveLength(1);
});

test('a call ringing you (docs/calls.md): only Answer sends a one-shot invitation to the page', async () => {
  const w = worker();
  await w.push({ title: 'Ann is calling', body: 'Discord call. Answer or decline.', conversationId: 'cnv_1', call: { id: 'cll_1', tag: 'call:cll_1', canAnswer: true, canDecline: true } });
  expect(w.shown[0].o).toMatchObject({ tag: 'call:cll_1', requireInteraction: true, renotify: true });
  expect(actions(w)).toEqual(['answer', 'decline']);
  await w.click(w.shown[0].o.data, 'decline');
  expect(w.fetched.at(-1)).toMatchObject({ url: '/api/calls/cll_1/decline', method: 'POST' });
  expect(w.opened).toEqual([]);
  await w.click(w.shown[0].o.data, 'answer');
  expect(w.opened.at(-1)).toBe('/#/inbox/c/cnv_1');
  const answer = { t: 'open', hash: '#/inbox/c/cnv_1', conversationId: 'cnv_1', call: 'cll_1' };
  expect(w.posted).toEqual([answer]);
  const posted: unknown[] = [];
  const warm = worker({ windows: [{ focus: async () => {}, postMessage: (m: unknown) => posted.push(m) }] });
  await warm.click(w.shown[0].o.data);
  await warm.click(w.shown[0].o.data, 'answer');
  expect(posted).toEqual([{ t: 'open', hash: answer.hash }, answer]);
  expect(warm.opened).toEqual([]);
  const late = worker({ fetch: async () => Response.json({ calls: [{ id: 'cll_1', ringing: false }, { id: 'cll_2', ringing: true }] }) });
  await late.push({ conversationId: 'cnv_1', call: { id: 'cll_1', canAnswer: true } });
  expect(late.shown[0].o.silent).toBe(true);
  expect(late.closed).toEqual(['other:call:cll_1']);
  // Signal from here: no Answer, and Decline only where the account can.
  const sig = worker();
  await sig.push({ title: 'Ann is calling', conversationId: 'cnv_2', call: { id: 'cll_2', canAnswer: false, canDecline: false } });
  expect(actions(sig)).toEqual([]);
  expect(sig.shown[0].o.tag).toBe('call:cll_2');
  await warm.notify({ conversationId: 'cnv_2', call: { id: 'cll_2', canAnswer: false } });
  expect(actions(warm)).toEqual([]);
  await warm.click(warm.shown[0].o.data);
  expect(posted.at(-1)).toEqual({ t: 'open', hash: '#/inbox/c/cnv_2' });
});

/**
 * install and activate, with Cache Storage holding `stored` (cache name → path → body) and the network answering `net`.
 * The worker is stamped as the build stamps it (vite.config.ts): build `new`, shell `precache`.
 */
function lifecycle(
  precache: string[],
  stored: Record<string, Record<string, string>>,
  net: (path: string) => Response | Promise<Response> = (p) => new Response(`net ${p}`),
  lazy: string[] = [],
) {
  const on: Record<string, (e: any) => void> = {};
  const self: any = { addEventListener: (t: string, fn: (e: any) => void) => (on[t] = fn), clients: { claim: async () => {} }, location: { origin: 'https://hub.example' } };
  const store = new Map(Object.entries(stored).map(([k, v]) => [k, new Map(Object.entries(v))]));
  const path = (r: any) => {
    const u = typeof r === 'string' ? r : r.url;
    return u.startsWith('http') ? new URL(u).pathname : u;
  };
  const caches = {
    keys: async () => [...store.keys()],
    has: async (name: string) => store.has(name),
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const m = store.get(name)!;
      return {
        match: async (r: any) => (m.has(path(r)) ? new Response(m.get(path(r))) : undefined),
        put: async (r: any, res: Response) => void m.set(path(r), await res.text()),
        delete: async (r: any) => m.delete(path(r)),
        keys: async () => [...m.keys()].map((url) => ({ url })),
      };
    },
  };
  const fetched: { path: string; cache: string }[] = [];
  // Paths as the worker names them; a worker resolves them against its own address.
  class Req {
    constructor(
      public url: string,
      public init: { cache?: string } = {},
    ) {}
  }
  const fetchStub = async (r: any) => {
    const p = path(r);
    fetched.push({ path: p, cache: r.init?.cache ?? 'default' });
    return net(p);
  };
  const stamped = src
    .replace("'__BUILD__'", "'new'")
    .replace("'__PRECACHE__'", `'${JSON.stringify(precache)}'`)
    .replace("'__LAZY__'", `'${JSON.stringify(lazy)}'`);
  new Function('self', 'fetch', 'NotificationEvent', 'caches', 'Request', 'location', stamped)(self, fetchStub, function () {}, caches, Req, self.location);
  const run = async (type: string) => {
    let done: Promise<unknown> = Promise.resolve();
    on[type]({ waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  const get = async (p: string, mode = 'cors'): Promise<Response | null> => {
    let res: Promise<Response> | null = null;
    const later: Promise<unknown>[] = [];
    on.fetch({
      request: { method: 'GET', url: 'https://hub.example' + p, mode, destination: '', headers: new Headers() },
      respondWith: (r: Promise<Response>) => (res = r),
      waitUntil: (w: Promise<unknown>) => void later.push(w),
    });
    const out = res ? await (res as Promise<Response>) : null;
    await Promise.all(later);
    return out;
  };
  const message = async (data: ToWorker): Promise<FromWorker[]> => {
    const replies: FromWorker[] = [];
    let done: Promise<unknown> = Promise.resolve();
    on.message({
      data,
      source: { postMessage: (m: FromWorker) => void replies.push(m) },
      ports: [],
      waitUntil: (p: Promise<unknown>) => (done = p),
    });
    await done;
    return replies;
  };
  const contents = (name: string) => Object.fromEntries(store.get(name) ?? []);
  return { fetched, store, contents, install: () => run('install'), activate: () => run('activate'), get, message };
}

const SHELL = ['/assets/entry-new1.js', '/assets/runtime-same.js', '/assets/emoji-same.js', '/assets/lazy-new2.js', '/assets/style-same.css', '/icon.svg', '/index.html', '/manifest.webmanifest'];

test('a deploy downloads only what changed: hashed files an older build kept are copied, the rest fetched; index.html, the manifest and icons always fresh', async () => {
  const w = lifecycle(SHELL, {
    'dither-shell-old': { '/index.html': 'old page', '/manifest.webmanifest': 'old manifest', '/assets/entry-old1.js': 'old entry', '/assets/runtime-same.js': 'runtime', '/assets/style-same.css': 'style' },
    // A cache from an install that never finished (a build skipped over) counts too.
    'dither-shell-skipped': { '/assets/emoji-same.js': 'emoji' },
    'dither-media-v1': { '/media/s/a': 'picture' },
  });
  await w.install();
  expect(w.contents('dither-shell-new')).toEqual({
    '/assets/entry-new1.js': 'net /assets/entry-new1.js',
    '/assets/runtime-same.js': 'runtime',
    '/assets/emoji-same.js': 'emoji',
    '/assets/lazy-new2.js': 'net /assets/lazy-new2.js',
    '/assets/style-same.css': 'style',
    '/icon.svg': 'net /icon.svg',
    '/index.html': 'net /index.html',
    '/manifest.webmanifest': 'net /manifest.webmanifest',
  });
  // A hashed file may come from the HTTP cache; the others past it.
  expect(w.fetched.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { path: '/assets/entry-new1.js', cache: 'default' },
    { path: '/assets/lazy-new2.js', cache: 'default' },
    { path: '/icon.svg', cache: 'reload' },
    { path: '/index.html', cache: 'reload' },
    { path: '/manifest.webmanifest', cache: 'reload' },
  ]);
  // The older builds' caches go only now, once the new one is whole; the pictures stay.
  expect([...w.store.keys()].sort()).toEqual(['dither-media-v1', 'dither-shell-new', 'dither-shell-old', 'dither-shell-skipped']);
  await w.activate();
  expect([...w.store.keys()].sort()).toEqual(['dither-media-v1', 'dither-shell-new']);
});

test('a file it cannot have fails the install, and the build in use keeps its cache; trying again fetches only what is missing', async () => {
  let down = true;
  const w = lifecycle(SHELL, { 'dither-shell-old': { '/index.html': 'old page', '/assets/runtime-same.js': 'runtime' } }, (p) => {
    if (down && p === '/assets/lazy-new2.js') return new Response('not found', { status: 404 });
    if (down && p === '/assets/emoji-same.js') throw new TypeError('Failed to fetch');
    return new Response(`net ${p}`);
  });
  await expect(w.install()).rejects.toThrow();
  expect(w.contents('dither-shell-old')).toEqual({ '/index.html': 'old page', '/assets/runtime-same.js': 'runtime' });
  expect(w.contents('dither-shell-new')['/assets/lazy-new2.js']).toBeUndefined();
  down = false;
  w.fetched.length = 0;
  await w.install();
  expect(w.fetched.map((f) => f.path).sort()).toEqual(['/assets/emoji-same.js', '/assets/lazy-new2.js', '/icon.svg', '/index.html', '/manifest.webmanifest']);
  expect(Object.keys(w.contents('dither-shell-new')).sort()).toEqual([...SHELL].sort());
});

test('an unstamped worker (a dev server) still keeps index.html and the manifest', async () => {
  const on: Record<string, (e: any) => void> = {};
  const kept: string[] = [];
  const caches = { keys: async () => [], open: async () => ({ match: async () => undefined, put: async (u: string) => void kept.push(u) }) };
  const Req = class {
    constructor(public url: string) {}
  };
  new Function('self', 'fetch', 'NotificationEvent', 'caches', 'Request', src)({ addEventListener: (t: string, fn: (e: any) => void) => (on[t] = fn) }, async () => new Response('x'), function () {}, caches, Req);
  let done: Promise<unknown> = Promise.resolve();
  on.install({ waitUntil: (p: Promise<unknown>) => (done = p) });
  await done;
  expect(kept.sort()).toEqual(['/index.html', '/manifest.webmanifest']);
});


/** An IndexedDB of one store, enough for keepArrived: put, get, getAll, delete, and a transaction that completes. */
function fakeIdb() {
  const rows = new Map<string, any>();
  const later = (fn: () => void) => queueMicrotask(fn);
  const idb = {
    rows,
    open: () => {
      const q: any = {};
      later(() => {
        q.result = {
          close: () => {},
          transaction: () => {
            const t: any = {};
            let open = 0;
            const done = () => --open === 0 && later(() => t.oncomplete?.());
            const req = (fn: () => any) => {
              const r: any = {};
              open++;
              later(() => {
                r.result = fn();
                r.onsuccess?.();
                done();
              });
              return r;
            };
            t.objectStore = () => ({
              put: (v: any, k: string) => req(() => rows.set(k, v)),
              get: (k: string) => req(() => rows.get(k)),
              delete: (k: string) => req(() => rows.delete(k)),
              getAll: () => req(() => [...rows.values()]),
            });
            return t;
          },
        };
        q.onsuccess?.();
      });
      return q;
    },
  };
  return idb;
}

test("a push's copy of its message, and each read it carries, are kept for the page's next start (arrived.ts)", async () => {
  const idb = fakeIdb();
  const w = worker({ indexedDB: idb });
  const copy = { message: { id: 'msg_1', conversationId: 'cnv_1', ts: 5 }, lastMessage: null, lastMessageAt: 5, vantages: [] };
  await w.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_1', arrived: copy });
  expect([...idb.rows.keys()]).toEqual(['m:msg_1']);
  expect(idb.rows.get('m:msg_1')).toMatchObject({ kind: 'message', conv: 'cnv_1', arrived: copy });
  // A copy for another conversation than the push's is not kept.
  await w.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_2', arrived: { ...copy, message: { ...copy.message, id: 'msg_2' } } });
  expect(idb.rows.has('m:msg_2')).toBe(false);
  // Reads: one per conversation, keeping the furthest; a clear without upTo (a phone-list row taken back) is no read.
  await w.push({ clear: 'cnv_1', upTo: 5, more: [{ clear: 'cnv_3' }, { clear: 'cnv_4', upTo: 2 }] });
  await w.push({ clear: 'cnv_1', upTo: 3 });
  await w.push({ clear: 'cnv_4', upTo: 7 });
  const reads = [...idb.rows.entries()].filter(([, r]) => r.kind === 'clear');
  expect(reads.map(([k, r]) => [k, r.upTo])).toEqual([
    ['c:cnv_1', 5],
    ['c:cnv_4', 7],
  ]);
  // Without IndexedDB (an old browser, this test's other workers), nothing breaks.
  await worker().push({ title: 'Ann', body: 'hi', conversationId: 'cnv_1', arrived: copy });
});

test("the copy is kept before the hub is asked anything, and an open page hears of it", async () => {
  const idb = fakeIdb();
  let told!: (m: unknown) => void;
  const heard = new Promise((r) => (told = r));
  // A hub that never answers (a phone off its network): the push's work never ends, and the copy is kept anyway.
  const w = worker({ indexedDB: idb, fetch: () => new Promise(() => {}), windows: [{ focused: false, visibilityState: 'hidden', postMessage: (m: unknown) => told(m) }] });
  const copy = { message: { id: 'msg_1', conversationId: 'cnv_1', ts: 5 }, lastMessage: null, lastMessageAt: 5, vantages: [] };
  void w.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_1', arrived: copy, nid: 'nid_1', device: 'dev' });
  expect(await heard).toEqual({ t: 'arrived', records: [expect.objectContaining({ key: 'm:msg_1' })] });
  expect(idb.rows.has('m:msg_1')).toBe(true);
});

test('a push arriving while a window is focused shows silently before closing, including rings', async () => {
  const focused = [{ focused: true, visibilityState: 'visible' }];
  const w = worker({ windows: focused, showing: [{ tag: 'cnv_1' }, { tag: 'call:c1' }] });
  await w.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_1', tier: 'push', alert: true });
  expect(w.shown[0].o).toMatchObject({ silent: true, renotify: false });
  expect(w.closed).toContain('other:cnv_1');
  await w.push({ title: 'Ann is calling', body: 'Audio call', conversationId: 'cnv_1', call: { id: 'c1', canAnswer: true, canDecline: true } });
  expect(w.shown[1].o).toMatchObject({ silent: true, renotify: false, tag: 'call:c1' });
  expect(w.closed).toContain('other:call:c1');
});

test('a stale delayed push checks /api/push/still-unread and suppresses chats already read elsewhere', async () => {
  const staleTs = Date.now() - 60_000;
  const freshTs = Date.now() - 5_000;
  const line = (ts: number) => [{ author: 'Ann', key: 'k', body: 'hi', ts }];

  // Stale & already read: shows silently and closes immediately.
  const read = worker({
    showing: [{ tag: 'cnv_1' }],
    fetch: async (url) => (url.startsWith('/api/push/still-unread?') ? Response.json({ unread: false }) : Response.json({ ok: true })),
  });
  await read.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_1', tier: 'push', alert: true, lines: line(staleTs), nid: 'n1', device: 'd1' });
  expect(read.fetched.some((f) => f.url === `/api/push/still-unread?tag=cnv_1&ts=${staleTs}`)).toBe(true);
  expect(read.shown[0].o).toMatchObject({ silent: true, renotify: false });
  expect(read.closed).toContain('other:cnv_1');
  expect(read.fetched.find((f) => f.url === '/api/activity/notifications' && f.body.events[0].event === 'suppressed')?.body.events[0]).toMatchObject({ event: 'suppressed', seen: { pageOpen: false } });

  // Stale & still unread: shows normally with sound and stays up.
  const unread = worker({
    fetch: async (url) => (url.startsWith('/api/push/still-unread?') ? Response.json({ unread: true }) : Response.json({ ok: true })),
  });
  await unread.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_2', tier: 'push', alert: true, lines: line(staleTs) });
  expect(unread.shown[0].o).toMatchObject({ silent: false, renotify: true });
  expect(unread.closed).toEqual([]);

  // Offline / hub unreachable: fails open so the alert still shows.
  const offline = worker({ fetch: async () => Promise.reject(new TypeError('offline')) });
  await offline.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_3', tier: 'push', alert: true, lines: line(staleTs) });
  expect(offline.shown[0].o).toMatchObject({ silent: false, renotify: true });
  expect(offline.closed).toEqual([]);

  // Fresh push (< 30s), keep reminder, and synthetic small ts skip the hub check completely.
  const fresh = worker();
  await fresh.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_4', tier: 'push', alert: true, lines: line(freshTs) });
  await fresh.push({ title: 'Reminder', body: 'dentist', conversationId: 'cnv_5', tier: 'push', alert: true, keep: true, lines: line(staleTs) });
  await fresh.push({ title: 'Synthetic', body: 'hi', conversationId: 'cnv_6', tier: 'push', alert: true, lines: line(5) });
  expect(fresh.fetched.some((f) => f.url.startsWith('/api/push/still-unread'))).toBe(false);
});

test('tiered precache: install keeps only the critical shell, carries forward unchanged cached lazy assets locally, populates dither-assets on demand cache-first, and activate cleans old caches', async () => {
  const critical = ['/assets/entry-1.js', '/assets/startup-1.js', '/assets/Timeline-1.js', '/icon.svg', '/index.html', '/manifest.webmanifest'];
  const lazyManifest = ['/assets/Poll-same.js', '/assets/pdf.worker.min-abc.mjs'];
  let lazyFails = true;
  const w = lifecycle(
    critical,
    {
      'dither-shell-old': { '/index.html': 'old', '/assets/entry-0.js': 'old' },
      'dither-assets-old': {
        '/assets/Timeline-1.js': 'timeline-from-old-assets',
        '/assets/Poll-same.js': 'poll-kept-from-old',
        '/assets/PdfView-obsolete.js': 'obsolete-pdf',
      },
      'dither-media-v1': { '/media/s/pic': 'pic' },
      'dither-media-meta-v1': { '/__media_index__': '{"v":1,"entries":[]}' },
    },
    (p) => {
      if (p.includes('pdf.worker') && lazyFails) return new Response('unavailable', { status: 503 });
      if (p === '/assets/broken-404.js') return new Response('missing', { status: 404 });
      return new Response(`net ${p}`);
    },
    lazyManifest,
  );
  // Install succeeds even when heavy lazy chunks are unavailable, copies unchanged shell files from old caches, and
  // carries forward ONLY already-cached unchanged lazy assets locally (zero network fetches for lazy chunks!).
  await w.install();
  expect(Object.keys(w.contents('dither-shell-new')).sort()).toEqual([...critical].sort());
  expect(w.contents('dither-shell-new')['/assets/Timeline-1.js']).toBe('timeline-from-old-assets');
  expect(w.fetched.some((f) => lazyManifest.includes(f.path))).toBe(false);
  expect(w.contents('dither-assets-new')).toEqual({ '/assets/Poll-same.js': 'poll-kept-from-old' });
  // Old caches stay untouched until activation.
  expect([...w.store.keys()].sort()).toEqual(['dither-assets-new', 'dither-assets-old', 'dither-media-meta-v1', 'dither-media-v1', 'dither-shell-new', 'dither-shell-old']);

  // On-demand lazy hashed asset: first fetch misses, populates dither-assets-new; second fetch comes from cache without hitting network.
  lazyFails = false;
  w.fetched.length = 0;
  expect(await (await w.get('/assets/pdf.worker.min-abc.mjs'))?.text()).toBe('net /assets/pdf.worker.min-abc.mjs');
  expect(await (await w.get('/assets/pdf.worker.min-abc.mjs'))?.text()).toBe('net /assets/pdf.worker.min-abc.mjs');
  expect(await (await w.get('/assets/Poll-same.js'))?.text()).toBe('poll-kept-from-old');
  expect(w.fetched.map((f) => f.path)).toEqual(['/assets/pdf.worker.min-abc.mjs']);
  expect(w.contents('dither-assets-new')).toEqual({
    '/assets/Poll-same.js': 'poll-kept-from-old',
    '/assets/pdf.worker.min-abc.mjs': 'net /assets/pdf.worker.min-abc.mjs',
  });
  expect(w.contents('dither-shell-new')['/assets/pdf.worker.min-abc.mjs']).toBeUndefined();

  // Error responses for lazy assets are not cached.
  expect((await w.get('/assets/broken-404.js'))?.status).toBe(404);
  expect(w.contents('dither-assets-new')['/assets/broken-404.js']).toBeUndefined();

  // Evicted critical shell asset self-heals back into dither-shell-new, not dither-assets-new.
  w.store.get('dither-shell-new')!.delete('/assets/startup-1.js');
  expect(await (await w.get('/assets/startup-1.js'))?.text()).toBe('net /assets/startup-1.js');
  expect(w.contents('dither-shell-new')['/assets/startup-1.js']).toBe('net /assets/startup-1.js');
  expect(w.contents('dither-assets-new')['/assets/startup-1.js']).toBeUndefined();

  // Activate deletes old shell & asset caches (dropping obsolete lazy chunks) while keeping the new build's caches and media + media-meta caches.
  await w.activate();
  expect([...w.store.keys()].sort()).toEqual(['dither-assets-new', 'dither-media-meta-v1', 'dither-media-v1', 'dither-shell-new']);
  expect(w.contents('dither-assets-new')['/assets/PdfView-obsolete.js']).toBeUndefined();
});

test('bounded trimMedia evicts O(excess) using the persisted index without cache.match()ing untouched entries, and promotes LRU hits', async () => {
  const media = fakeCache();
  const meta = fakeCache();
  const entries: [string, number][] = [];
  for (let i = 0; i < 4000; i++) {
    const u = `https://hub.example/media/s/old${i}`;
    media.m.set(u, served('image/png', 100));
    entries.push([u, 100]);
  }
  meta.m.set('https://hub.example/__media_index__', new Response(JSON.stringify({ v: 1, entries }), { headers: { 'content-type': 'application/json' } }));

  const w = pictures(() => served('image/png', 100), { media, meta });
  // Hit old0 first: LRU promotion moves old0 to the newest end so it survives eviction while old1..old25 go.
  expect((await w.get('/media/s/old0'))?.status).toBe(200);
  expect(w.fetched).toEqual([]);
  media.stats.matches = 0;

  // Insert 25 new images: only 25 cache-miss lookups on the incoming requests, ZERO matches on the 4000 existing entries.
  for (let i = 0; i < 25; i++) await w.get(`/media/s/new${i}`);
  expect(media.m.size).toBe(4000);
  expect(media.stats.matches).toBe(25);
  expect(media.m.has('https://hub.example/media/s/old0')).toBe(true);
  expect(media.m.has('https://hub.example/media/s/old1')).toBe(false);
  expect(media.m.has('https://hub.example/media/s/old25')).toBe(false);
  expect(media.m.has('https://hub.example/media/s/old26')).toBe(true);
  expect(media.m.has('https://hub.example/media/s/new24')).toBe(true);

  // Subsequent batch while warm also matches zero existing entries.
  media.stats.matches = 0;
  for (let i = 0; i < 25; i++) await w.get(`/media/s/more${i}`);
  expect(media.m.size).toBe(4000);
  expect(media.stats.matches).toBe(25);
  expect(media.m.has('https://hub.example/media/s/old50')).toBe(false);
  expect(media.m.has('https://hub.example/media/s/old51')).toBe(true);
});

test('media index degrades gracefully on corrupt metadata, cold-start drift, concurrent writes, quota errors, and account removal', async () => {
  // 1. Corrupt JSON in metadata cache: rebuilds cleanly and evicts oldest without failing serving.
  const corruptMedia = fakeCache();
  const corruptMeta = fakeCache();
  for (let i = 0; i < 4000; i++) corruptMedia.m.set(`https://hub.example/media/s/c${i}`, served('image/png', 100));
  corruptMeta.m.set('https://hub.example/__media_index__', new Response('{not valid json', { headers: { 'content-type': 'application/json' } }));
  const wCorrupt = pictures(() => served('image/png', 100), { media: corruptMedia, meta: corruptMeta });
  expect((await wCorrupt.get('/media/s/fresh0'))?.status).toBe(200);
  expect(corruptMedia.m.size).toBe(4000);
  expect(corruptMedia.m.has('https://hub.example/media/s/c0')).toBe(false);
  expect(corruptMedia.m.has('https://hub.example/media/s/fresh0')).toBe(true);
  // Persisted index is now valid JSON again; next insert does not rebuild.
  const repaired = await (corruptMeta.m.get('https://hub.example/__media_index__') as Response).clone().json();
  expect(repaired.v).toBe(1);
  expect(repaired.entries.length).toBe(4000);
  corruptMedia.stats.matches = 0;
  expect((await wCorrupt.get('/media/s/fresh1'))?.status).toBe(200);
  expect(corruptMedia.stats.matches).toBe(1);

  // 2. Partial cold-start drift: only entries missing from persisted index are matched, not the whole cache.
  const driftMedia = fakeCache();
  const driftMeta = fakeCache();
  const indexed: [string, number][] = [];
  for (let i = 0; i < 100; i++) {
    const u = `https://hub.example/media/s/k${i}`;
    if (i !== 0) driftMedia.m.set(u, served('image/png', 100)); // k0 externally evicted
    indexed.push([u, 100]);
  }
  // Two unindexed entries left over from before an abrupt worker kill.
  driftMedia.m.set('https://hub.example/media/s/unflushed1', served('image/png', 100));
  driftMedia.m.set('https://hub.example/media/s/unflushed2', served('image/png', 100));
  driftMeta.m.set('https://hub.example/__media_index__', new Response(JSON.stringify({ v: 1, entries: indexed }), { headers: { 'content-type': 'application/json' } }));
  const wDrift = pictures(() => served('image/png', 100), { media: driftMedia, meta: driftMeta });
  expect((await wDrift.get('/media/s/after-restart'))?.status).toBe(200);
  // 1 miss match for /after-restart + 2 matches for unflushed1 & unflushed2 = 3 (NOT 102).
  expect(driftMedia.stats.matches).toBe(3);

  // 3. Concurrent writes serialized cleanly under the single-flight lock.
  const concMedia = fakeCache();
  const concMeta = fakeCache();
  const concEntries: [string, number][] = [];
  for (let i = 0; i < 3995; i++) {
    const u = `https://hub.example/media/s/p${i}`;
    concMedia.m.set(u, served('image/png', 100));
    concEntries.push([u, 100]);
  }
  concMeta.m.set('https://hub.example/__media_index__', new Response(JSON.stringify({ v: 1, entries: concEntries }), { headers: { 'content-type': 'application/json' } }));
  const wConc = pictures(() => served('image/png', 100), { media: concMedia, meta: concMeta });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => wConc.get(`/media/s/par${i}`)));
  expect(results.every((r) => r?.status === 200)).toBe(true);
  expect(concMedia.m.size).toBe(4000);
  expect(concMedia.m.has('https://hub.example/media/s/p14')).toBe(false);
  expect(concMedia.m.has('https://hub.example/media/s/p15')).toBe(true);

  // 4. Quota errors on meta cache or media cache never break serving.
  const quotaMedia = fakeCache();
  const quotaMeta = fakeCache({ failPut: true });
  for (let i = 0; i < 4000; i++) quotaMedia.m.set(`https://hub.example/media/s/q${i}`, served('image/png', 100));
  const wQuotaMeta = pictures(() => served('image/png', 100), { media: quotaMedia, meta: quotaMeta });
  expect((await wQuotaMeta.get('/media/s/qnew0'))?.status).toBe(200);
  expect(quotaMedia.m.size).toBe(4000);

  const fullMedia = fakeCache({ failPut: true });
  const wFull = pictures(() => served('image/png', 100), { media: fullMedia });
  expect((await wFull.get('/media/s/still-serves'))?.status).toBe(200);

  // 5. keepAccounts removes deleted accounts from both media cache and persisted index.
  const accW = pictures(() => served('image/png', 100));
  for (const p of ['/media/s/a?a=acc_1', '/media/s/b?a=acc_2', '/media/s/c']) await accW.get(p);
  await accW.message({ t: 'keepAccounts', ids: ['acc_1'] });
  const savedIdx = await (accW.meta.m.get('https://hub.example/__media_index__') as Response).clone().json();
  expect(savedIdx.entries.map(([u]: [string]) => u)).toEqual(['https://hub.example/media/s/a?a=acc_1', 'https://hub.example/media/s/c']);
});

test('background lazy fill populates __LAZY__ after activate without blocking install or activate, tolerates partial failures, and retries missing entries', async () => {
  const critical = ['/assets/entry-1.js', '/index.html', '/manifest.webmanifest'];
  const lazyManifest = Array.from({ length: 8 }, (_, i) => `/assets/Lazy${i}-1.js`);
  let failSecond = true;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  let inFlight = 0;
  let maxInFlight = 0;

  const w = lifecycle(
    critical,
    {},
    async (p) => {
      if (p === '/assets/Lazy0-1.js') {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await slowGate;
        inFlight--;
        return new Response(`net ${p}`);
      }
      if (p.startsWith('/assets/Lazy')) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight--;
      }
      if (failSecond && p === '/assets/Lazy1-1.js') return new Response('unavailable', { status: 503 });
      if (failSecond && p === '/assets/Lazy2-1.js') throw new TypeError('offline');
      return new Response(`net ${p}`);
    },
    lazyManifest,
  );

  // Install stays strictly atomic on critical shell only: zero lazy fetches, succeeds even with failing/hanging lazy chunks.
  await w.install();
  expect(Object.keys(w.contents('dither-shell-new')).sort()).toEqual([...critical].sort());
  expect(w.fetched.some((f) => lazyManifest.includes(f.path))).toBe(false);

  // Activate resolves immediately even while Lazy0 is still hanging in background warmLazy().
  await w.activate();
  expect(w.contents('dither-assets-new')['/assets/Lazy0-1.js']).toBeUndefined();

  // Release the hanging fetch and wait for the background fill via waitOnly warmLazy query.
  releaseSlow();
  const [firstPass] = await w.message({ t: 'warmLazy', waitOnly: true });
  expect(firstPass).toEqual({ t: 'warmLazyDone', ok: false, cached: 6, total: 8, failed: 2 });
  expect(maxInFlight).toBeLessThanOrEqual(4);
  expect(w.contents('dither-assets-new')['/assets/Lazy0-1.js']).toBe('net /assets/Lazy0-1.js');
  expect(w.contents('dither-assets-new')['/assets/Lazy1-1.js']).toBeUndefined();
  expect(w.contents('dither-assets-new')['/assets/Lazy2-1.js']).toBeUndefined();

  // Once the network recovers, a retry (or keepAccounts) fetches ONLY the 2 missing lazy chunks and skips the 6 already cached.
  failSecond = false;
  w.fetched.length = 0;
  const [secondPass] = await w.message({ t: 'warmLazy' });
  expect(secondPass).toEqual({ t: 'warmLazyDone', ok: true, cached: 8, total: 8, failed: 0 });
  expect(w.fetched.map((f) => f.path).sort()).toEqual(['/assets/Lazy1-1.js', '/assets/Lazy2-1.js']);
  expect(Object.keys(w.contents('dither-assets-new')).sort()).toEqual([...lazyManifest].sort());
});

test('carryLazy pulls unchanged lazy assets from both old dither-shell-* and dither-assets-* caches and carries late-fetched chunks on activate', async () => {
  const critical = ['/assets/entry-2.js', '/index.html', '/manifest.webmanifest'];
  const lazyManifest = ['/assets/FromOldShell-same.js', '/assets/FromOldAssets-same.js', '/assets/FetchedWhileWaiting-same.js'];
  const w = lifecycle(
    critical,
    {
      // Upgrading from an older pre-tiered build where lazy chunks lived inside dither-shell-old:
      'dither-shell-old': {
        '/index.html': 'old',
        '/assets/FromOldShell-same.js': 'from-old-shell',
        '/assets/ObsoleteShell-old.js': 'drop-me',
      },
      'dither-assets-old': {
        '/assets/FromOldAssets-same.js': 'from-old-assets',
        '/assets/ObsoleteLazy-old.js': 'drop-me-too',
      },
    },
    (p) => new Response(`net ${p}`),
    lazyManifest,
  );

  await w.install();
  expect(w.contents('dither-assets-new')).toEqual({
    '/assets/FromOldShell-same.js': 'from-old-shell',
    '/assets/FromOldAssets-same.js': 'from-old-assets',
  });

  // Simulate an old tab fetching a lazy chunk into dither-assets-old while the new worker was waiting.
  w.store.get('dither-assets-old')!.set('/assets/FetchedWhileWaiting-same.js', 'late-tab-fetch');
  w.fetched.length = 0;

  // Activate carries FetchedWhileWaiting-same.js BEFORE deleting older caches, so zero network fetch is needed!
  await w.activate();
  const [status] = await w.message({ t: 'warmLazy', waitOnly: true });
  expect(status).toEqual({ t: 'warmLazyDone', ok: true, cached: 3, total: 3, failed: 0 });
  expect(w.fetched).toEqual([]);
  expect(w.contents('dither-assets-new')).toEqual({
    '/assets/FromOldShell-same.js': 'from-old-shell',
    '/assets/FromOldAssets-same.js': 'from-old-assets',
    '/assets/FetchedWhileWaiting-same.js': 'late-tab-fetch',
  });
  expect([...w.store.keys()].sort()).toEqual(['dither-assets-new', 'dither-shell-new']);
});

test('sign-out clears in-memory mediaIndex via mediaCleared and external cache deletion without ever resurrecting stale signed URLs', async () => {
  // 1. mediaCleared message cancels pending debounced flush and wipes in-memory mediaIndex.
  const w1 = pictures(() => served('image/png', 1000));
  await w1.get('/media/s/secret1?a=acc_old');
  await w1.get('/media/s/secret2?a=acc_old');
  // Read hit schedules a debounced flush.
  await w1.get('/media/s/secret1?a=acc_old');
  expect(w1.pendingTimers()).toBe(1);

  await w1.deleteCache('dither-media-v1');
  await w1.deleteCache('dither-media-meta-v1');
  await w1.message({ t: 'mediaCleared' });
  expect(w1.pendingTimers()).toBe(0);
  await w1.flushTimers();
  expect(await w1.caches.has('dither-media-meta-v1')).toBe(false);

  // New session caches a fresh image: persisted index holds ONLY the new session's URL, never acc_old.
  await w1.get('/media/s/fresh?a=acc_new');
  const idx1 = await (w1.meta.m.get('https://hub.example/__media_index__') as Response).clone().json();
  expect(idx1.entries.map(([u]: [string]) => u)).toEqual(['https://hub.example/media/s/fresh?a=acc_new']);

  // 2. External cache deletion WITHOUT mediaCleared (e.g. Clear-Site-Data or another tab signing out):
  const w2 = pictures(() => served('image/png', 1000));
  await w2.get('/media/s/old-session?a=acc_secret');
  // Trigger a read hit so a debounced flush timer is pending in memory.
  await w2.get('/media/s/old-session?a=acc_secret');
  expect(w2.pendingTimers()).toBe(1);

  await w2.deleteCache('dither-media-v1');
  await w2.deleteCache('dither-media-meta-v1');

  // Pending debounced flush fires after caches were deleted: must NOT recreate MEDIA_META or write stale URLs.
  await w2.flushTimers();
  expect(await w2.caches.has('dither-media-meta-v1')).toBe(false);
  expect(w2.meta.m.size).toBe(0);

  // Even if MEDIA was reopened externally before ensureMediaIndex runs, deleted MEDIA_META invalidates in-memory index.
  const w3 = pictures(() => served('image/png', 1000));
  await w3.get('/media/s/stale?a=acc_prev');
  await w3.deleteCache('dither-media-v1');
  await w3.deleteCache('dither-media-meta-v1');
  // Simulate MEDIA being recreated before the next request reaches ensureMediaIndex.
  await w3.caches.open('dither-media-v1');
  await w3.get('/media/s/next?a=acc_curr');
  const idx3 = await (w3.meta.m.get('https://hub.example/__media_index__') as Response).clone().json();
  expect(idx3.entries.map(([u]: [string]) => u)).toEqual(['https://hub.example/media/s/next?a=acc_curr']);
});

test('touchMedia avoids write amplification on read hits, debounces order-only flushes, and trims when an unindexed entry pushes total over limit', async () => {
  const media = fakeCache();
  const meta = fakeCache();
  const entries: [string, number][] = [];
  for (let i = 0; i < 10; i++) {
    const u = `https://hub.example/media/s/img${i}`;
    media.m.set(u, served('image/png', 1000));
    entries.push([u, 1000]);
  }
  meta.m.set('https://hub.example/__media_index__', new Response(JSON.stringify({ v: 1, entries }), { headers: { 'content-type': 'application/json' } }));

  const w = pictures(() => served('image/png', 1000), { media, meta });
  meta.stats.puts = 0;

  // 60 cached read hits (well past old TRIM_EVERY=25): ZERO full-index rewrites during scrolling!
  for (let i = 0; i < 60; i++) {
    expect((await w.get(`/media/s/img${i % 10}`))?.status).toBe(200);
  }
  expect(meta.stats.puts).toBe(0);
  expect(w.pendingTimers()).toBe(1);

  // Once the debounce fires, it writes the updated LRU order ONCE.
  await w.flushTimers();
  expect(meta.stats.puts).toBe(1);
  const flushed = await (meta.m.get('https://hub.example/__media_index__') as Response).clone().json();
  expect(flushed.entries.at(-1)[0]).toBe('https://hub.example/media/s/img9');

  // Unindexed entry discovered by touchMedia pushes total bytes past 64 MB -> trims immediately!
  const bigMedia = fakeCache();
  const bigMeta = fakeCache();
  const bigEntries: [string, number][] = [];
  // 128 * 512 KB = exactly 64 MB (MEDIA_BYTES).
  for (let i = 0; i < 128; i++) {
    const u = `https://hub.example/media/s/b${i}`;
    bigMedia.m.set(u, served('image/png', 512 * 1024));
    bigEntries.push([u, 512 * 1024]);
  }
  bigMeta.m.set('https://hub.example/__media_index__', new Response(JSON.stringify({ v: 1, entries: bigEntries }), { headers: { 'content-type': 'application/json' } }));
  const wBig = pictures(() => served('image/png', 512 * 1024), { media: bigMedia, meta: bigMeta });
  // Load index into memory first via a normal hit on b1.
  await wBig.get('/media/s/b1');
  // Inject an unindexed 512 KB image directly into MEDIA, then hit it via touchMedia.
  bigMedia.m.set('https://hub.example/media/s/unindexed', served('image/png', 512 * 1024));
  expect((await wBig.get('/media/s/unindexed'))?.status).toBe(200);
  // Total exceeded 64 MB, so oldest (b0) must have been evicted immediately!
  expect(bigMedia.m.size).toBe(128);
  expect(bigMedia.m.has('https://hub.example/media/s/b0')).toBe(false);
  expect(bigMedia.m.has('https://hub.example/media/s/unindexed')).toBe(true);
});

test('precached manifest and icons serve cache-first while /build.json stays network-first', async () => {
  const critical = ['/assets/entry-1.js', '/index.html', '/manifest.webmanifest', '/icon.svg', '/build.json'];
  let buildRev = 1;
  const w = lifecycle(
    critical,
    {},
    (p) => new Response(p === '/build.json' ? `build-${buildRev++}` : `net ${p}`),
    [],
  );
  await w.install();
  await w.activate();
  w.fetched.length = 0;

  // Manifest and icon serve straight from CACHE with zero network requests.
  expect(await (await w.get('/manifest.webmanifest'))!.text()).toBe('net /manifest.webmanifest');
  expect(await (await w.get('/icon.svg'))!.text()).toBe('net /icon.svg');
  expect(w.fetched).toEqual([]);

  // /build.json stays network-first so deploy checks always observe new builds.
  expect(await (await w.get('/build.json'))!.text()).toBe('build-2');
  expect(w.fetched.map((f) => f.path)).toEqual(['/build.json']);
});

test('notificationclick posts open before focus or tapped outcome settle, and picks the best app window', async () => {
  // 1. Existing open window: postMessage runs immediately before focus() or POST /api/activity/notifications resolve.
  const order: string[] = [];
  const outcomeGate = Promise.withResolvers<Response>();
  const focusGate = Promise.withResolvers<void>();
  const postedHit = Promise.withResolvers<void>();
  const focusedHit = Promise.withResolvers<void>();
  const posted: unknown[] = [];

  const w = worker({
    fetch: (url) => {
      order.push(`fetch:${url}`);
      return outcomeGate.promise;
    },
    windows: [
      {
        url: 'https://hub.example/calendar/day/2026-12-16',
        focused: true,
        visibilityState: 'visible',
        focus: async () => void order.push('focus:calendar'),
        postMessage: () => void order.push('post:calendar'),
      },
      {
        url: 'https://hub.example/#/inbox',
        focused: false,
        visibilityState: 'hidden',
        focus: async () => void order.push('focus:hidden'),
        postMessage: () => void order.push('post:hidden'),
      },
      {
        url: 'https://hub.example/#/inbox/c/cnv_other',
        focused: false,
        visibilityState: 'visible',
        focus: async () => {
          order.push('focus:visible');
          focusedHit.resolve();
          await focusGate.promise;
        },
        postMessage: (m: unknown) => {
          order.push('post:visible');
          posted.push(m);
          postedHit.resolve();
        },
      },
    ],
  });

  const pendingClick = w.click({ conversationId: 'cnv_fast', nid: 'nid_1', device: 'dev_1' });
  await postedHit.promise;
  await focusedHit.promise;
  // Both postMessage and focus fired on the visible app window BEFORE either focus() or outcome() resolved.
  expect(posted).toEqual([{ t: 'open', hash: '#/inbox/c/cnv_fast?n=nid_1' }]);
  expect(order.indexOf('post:visible')).toBeLessThan(order.indexOf('focus:visible'));
  expect(order).not.toContain('post:calendar');
  expect(order).not.toContain('post:hidden');

  focusGate.resolve();
  outcomeGate.resolve(Response.json({ ok: true }));
  await pendingClick;
  expect(w.opened).toEqual([]);

  // 2. When only /calendar/ is open, notificationclick opens a new app window instead of focusing /calendar/.
  const calOnly = worker({
    windows: [
      {
        url: 'https://hub.example/calendar/',
        focused: true,
        visibilityState: 'visible',
        focus: async () => {
          throw new Error('must not focus calendar');
        },
        postMessage: () => {
          throw new Error('must not message calendar');
        },
      },
    ],
  });
  await calOnly.click({ conversationId: 'cnv_2' });
  expect(calOnly.opened).toEqual(['/#/inbox/c/cnv_2']);

  // 3. Calendar join opens the meeting window without waiting on the tapped outcome fetch.
  const joinOutcome = Promise.withResolvers<Response>();
  const joinOpenHit = Promise.withResolvers<void>();
  const joinWorker = worker({
    fetch: () => joinOutcome.promise,
  });
  const origClick = joinWorker.click;
  // Trigger join click; verify openWindow ran while outcome fetch is still unresolved.
  const joinPromise = origClick({ calendar: { eventKey: 'ev_1', open: 'day/2026-12-16', meetingUrl: 'https://meet.example/room' }, nid: 'nid_cal', device: 'dev_1' }, 'join');
  queueMicrotask(() => {
    if (joinWorker.opened.length) joinOpenHit.resolve();
  });
  await joinOpenHit.promise;
  expect(joinWorker.opened).toEqual(['https://meet.example/room']);
  joinOutcome.resolve(Response.json({ ok: true }));
  await joinPromise;
});

test('a focused /calendar/ tab does not suppress a chat push notification', async () => {
  const w = worker({
    windows: [
      { url: 'https://hub.example/calendar/', focused: true, visibilityState: 'visible' },
      { url: 'https://hub.example/#/inbox', focused: false, visibilityState: 'hidden' },
    ],
  });
  await w.push({ title: 'Ann', body: 'hi', conversationId: 'cnv_cal_tab', tier: 'push', alert: true, nid: 'n_cal', device: 'd1' });
  expect(w.shown).toHaveLength(1);
  expect(w.shown[0]!.o.silent).toBe(false);
  expect(w.closed).toEqual([]);
  const outcomes = w.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events);
  expect(outcomes.map((e: any) => e.event)).toEqual(['delivered', 'shown']);
  expect(outcomes[1].seen).toMatchObject({ surface: 'browser', sound: 'sound', pageOpen: true });
});

test('a clear push arriving before or during a message push suppresses it silently, while newer messages and keep stay', async () => {
  // 1. Out-of-order: clear arrives BEFORE message push for ts <= upTo.
  const w = worker();
  await w.push({ clear: 'cnv_ooo', upTo: 500, device: 'sub_1' });
  await w.push({ title: 'Ann', body: 'late', conversationId: 'cnv_ooo', tier: 'push', alert: true, nid: 'n_ooo', device: 'sub_1', lines: [{ author: 'Ann', key: 'k', body: 'late', ts: 500 }] });
  expect(w.shown.at(-1)!.o.silent).toBe(true);
  expect(w.closed).toContain('other:dither:suppressed:cnv_ooo');
  expect(w.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).map((e: any) => e.event)).toEqual(['delivered', 'suppressed']);

  // A newer message (ts > upTo) and a keep reminder still show normally, and a delayed older push does not clobber them.
  await w.push({ title: 'Ann', body: 'fresh', conversationId: 'cnv_ooo', tier: 'push', alert: true, nid: 'n_fresh', device: 'sub_1', lines: [{ author: 'Ann', key: 'k', body: 'fresh', ts: 600 }] });
  expect(w.shown.at(-1)!.o.silent).toBe(false);
  expect(w.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).slice(-1)[0].event).toBe('shown');
  w.closed.length = 0;
  await w.push({ title: 'Ann', body: 'delayed-old', conversationId: 'cnv_ooo', tier: 'push', alert: true, nid: 'n_old', device: 'sub_1', lines: [{ author: 'Ann', key: 'k', body: 'delayed-old', ts: 400 }] });
  expect(w.closed).toEqual(['other:dither:suppressed:cnv_ooo']);
  expect(w.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).slice(-1)[0].event).toBe('suppressed');
  await w.push({ title: 'Reminder', body: 'keep me', conversationId: 'cnv_ooo', tier: 'push', alert: true, keep: true, nid: 'n_keep', device: 'sub_1', lines: [{ author: 'Ann', key: 'k', body: 'keep me', ts: 100 }] });
  expect(w.shown.at(-1)!.o.silent).toBe(false);
  expect(w.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).slice(-1)[0].event).toBe('shown');

  // 2. Clear arrives WHILE looks() is fetching an avatar -> silent + suppressed + closed.
  const g: any = globalThis;
  const saved = { OffscreenCanvas: g.OffscreenCanvas, Path2D: g.Path2D, createImageBitmap: g.createImageBitmap };
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  g.OffscreenCanvas = class {
    getContext() {
      return ctx;
    }
    async convertToBlob() {
      return new Blob([new Uint8Array([1])]);
    }
  };
  g.Path2D = class {};
  g.createImageBitmap = async () => ({ width: 1, height: 1 });
  try {
    const picStarted = Promise.withResolvers<void>();
    const picRelease = Promise.withResolvers<Response>();
    const w2 = worker({
      fetch: async (url) => {
        if (url === '/media/slow-pic') {
          picStarted.resolve();
          return picRelease.promise;
        }
        return Response.json({ ok: true });
      },
    });
    const showing = w2.push({ title: 'Bo', body: 'hi', conversationId: 'cnv_mid', network: 'discord', icon: '/media/slow-pic', tier: 'push', alert: true, nid: 'n_mid', device: 'sub_1', lines: [{ author: 'Bo', key: 'k', body: 'hi', ts: 800 }] });
    await picStarted.promise;
    // Unconditional clear during avatar fetch suppresses the in-flight push without blocking later pushes.
    await w2.push({ clear: 'cnv_mid', device: 'sub_1' });
    picRelease.resolve(new Response('img'));
    await showing;
    expect(w2.shown[0]!.o.silent).toBe(true);
    expect(w2.closed).toContain('other:dither:suppressed:cnv_mid');
    expect(w2.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).map((e: any) => e.event)).toEqual(['delivered', 'suppressed']);

    // A later message arriving after the unconditional clear still shows with sound.
    await w2.push({ title: 'Bo', body: 'after', conversationId: 'cnv_mid', tier: 'push', alert: true, nid: 'n_after', device: 'sub_1', lines: [{ author: 'Bo', key: 'k', body: 'after', ts: 900 }] });
    expect(w2.shown.at(-1)!.o.silent).toBe(false);
    expect(w2.fetched.filter((f) => f.url === '/api/activity/notifications').flatMap((f) => f.body.events).slice(-1)[0].event).toBe('shown');
  } finally {
    Object.assign(g, saved);
  }
});

test('a late push uses a silent throwaway without closing or replacing the newer notification', async () => {
  const w = worker({ showing: [{ tag: 'room', data: { ts: 200 } }, { tag: 'dither:suppressed:room' }] });
  await w.notify({ title: 'Page', conversationId: 'room', ts: 100 });
  expect(w.shown).toEqual([]);
  await w.push({ title: 'Late', nid: 'old', conversationId: 'room', lines: [{ author: 'Peer', body: 'Old', ts: 100 }] });
  expect(w.shown.map((s) => s.o)).toMatchObject([{ tag: 'dither:suppressed:room', silent: true }]);
  expect(w.closed).toEqual(['other:dither:suppressed:room']);
  expect(w.fetched.flatMap((f) => f.body.events).map((e) => e.event)).toEqual(['delivered']);
  await w.push({ title: 'Escalation', conversationId: 'room', ts: 200 });
  expect(w.shown[1].o).toMatchObject({ tag: 'room', silent: false });
});

test('at the same display time a Sound upgrades a Show and a late silent update cannot take its actions', async () => {
  const visible: { tag: string; data: any }[] = [];
  const w = worker({ showing: visible });
  const show = { conversationId: 'room', ts: 200, messageId: 'later', tier: 'quiet', alert: false };
  const sound = { ...show, tier: 'push', alert: true, messageId: 'trigger', seenMessageId: 'later', replyTo: 'trigger' };
  await w.push(show);
  visible.push({ tag: 'room', data: w.shown[0].o.data });
  await w.push(sound);
  expect(w.shown[1].o).toMatchObject({ tag: 'room', silent: false, data: { alert: true, messageId: 'trigger' } });
  visible[0].data = w.shown[1].o.data;
  await w.push(show);
  await w.push({ ...show, tier: 'push' });
  expect(w.shown.slice(2).map((s) => s.o.tag)).toEqual(['dither:suppressed:room', 'dither:suppressed:room']);
  await w.push(sound);
  expect(w.shown[4].o).toMatchObject({ tag: 'room', silent: false });
  await w.push({ ...show, ts: 201 });
  expect(w.shown[5].o).toMatchObject({ tag: 'room', silent: true });
});

test('a paused focused-page Show cleanup does not close an equal-timestamp Sound escalation', async () => {
  const closed: any[] = [];
  const visible: { tag: string; data: any; close: () => void }[] = [];
  const windows = [{ focused: true, visibilityState: 'visible', url: 'https://chat.example/' }];
  const pauseShow = Promise.withResolvers<void>();
  const showStarted = Promise.withResolvers<void>();
  const w = worker({ showing: visible, windows });
  const baseShow = w.registration.showNotification;
  w.registration.showNotification = async (title: string, o: any) => {
    if (o.data?.nid === 'n-show') {
      showStarted.resolve();
      await pauseShow.promise;
    }
    await baseShow(title, o);
    const idx = visible.findIndex((n) => n.tag === o.tag);
    const entry = { tag: o.tag, data: o.data, close() { closed.push(o.data); const i = visible.indexOf(entry); if (i >= 0) visible.splice(i, 1); } };
    if (idx >= 0) visible[idx] = entry;
    else visible.push(entry);
  };
  const showTask = w.push({ nid: 'n-show', conversationId: 'room', ts: 200, messageId: 'b', tier: 'quiet', alert: false });
  await showStarted.promise;
  windows[0].focused = false;
  windows[0].visibilityState = 'hidden';
  const soundTask = w.push({ nid: 'n-sound', conversationId: 'room', ts: 200, messageId: 'a', seenMessageId: 'b', tier: 'push', alert: true });
  pauseShow.resolve();
  await Promise.all([showTask, soundTask]);
  expect(visible).toHaveLength(1);
  expect(visible[0].data).toMatchObject({ nid: 'n-sound', alert: true });
  expect(closed.some((d) => d?.nid === 'n-sound')).toBe(false);
});

test('pictures load together but each tag finishes posting before another reads the registration', async () => {
  const g: any = globalThis;
  const saved = { OffscreenCanvas: g.OffscreenCanvas, Path2D: g.Path2D, createImageBitmap: g.createImageBitmap };
  // Use the fallback icon after both picture requests reach the worker's fetch.
  g.OffscreenCanvas = g.Path2D = class {};
  g.createImageBitmap = async () => null;
  try {
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const w = worker({ fetch: async (url) => {
      events.push(url);
      await release.promise;
      return new Response(null, { status: 404 });
    } });
    w.registration.getNotifications = async ({ tag }) => {
      events.push('read ' + tag);
      return [];
    };
    w.registration.showNotification = async (_, options) => {
      events.push('show ' + options.tag);
      await Promise.resolve();
      events.push('done ' + options.tag);
    };
    const notify = (tag: string) => w.notify({ conversationId: tag, ts: 10, icon: '/media/' + tag, network: 'matrix' });
    const both = Promise.all([notify('first'), notify('second')]);
    expect(events).toEqual(['/media/first', '/media/second']);
    release.resolve();
    await both;
    expect(events.slice(2)).toEqual(['read first', 'show first', 'done first', 'read second', 'show second', 'done second']);
  } finally {
    Object.assign(g, saved);
  }
});

test('subscription rotation tells the hub which device to renew', async () => {
  const w = worker();
  await w.run('pushsubscriptionchange', { oldSubscription: { endpoint: 'old' }, newSubscription: { toJSON: () => ({ endpoint: 'new' }) } });
  expect(w.fetched).toMatchObject([{ url: '/api/push/subscribe', body: { oldEndpoint: 'old', subscription: { endpoint: 'new' } } }]);
});

test('a retry cannot sound twice, a carried Sound updates silently, and a new handoff can still sound', async () => {
  const visible: { tag: string; data: unknown }[] = [];
  const w = worker({ showing: visible });
  const sound = { conversationId: 'room', tier: 'push', ts: 12, alert: true, revision: 1, soundRevision: 1 };
  await w.push(sound);
  expect(w.shown[0].o.silent).toBe(false);
  visible.push({ tag: 'room', data: w.shown[0].o.data });
  await w.push(sound);
  expect(w.shown[1].o.silent).toBe(true);
  await w.push({ ...sound, ts: 14, revision: 2 });
  expect(w.shown[2].o).toMatchObject({ tag: 'room', silent: true, data: { ts: 14 } });
  visible[0].data = w.shown[2].o.data;
  await w.push({ ...sound, ts: 14, revision: 3, soundRevision: 3 });
  expect(w.shown[3].o).toMatchObject({ tag: 'room', silent: false });
  await w.push({ ...sound, ts: 16, revision: 4, soundRevision: 4, soundUntil: 1 });
  expect(w.shown[4].o.silent).toBe(true);
  await w.push({ ...sound, ts: 17, revision: 5, alert: false, soundRevision: undefined });
  expect(w.shown[5].o.data.soundRevision).toBe(3);
  visible[0].data = w.shown[5].o.data;
  await w.push({ ...sound, ts: 17, revision: 6 });
  expect(w.shown[6].o.silent).toBe(true);
});

test('a dismissed Sound stays silent across worker restarts and reports the effective sound', async () => {
  let saved: Response | undefined;
  const caches = { open: async () => ({
    match: async () => saved?.clone(),
    put: async (_key: string, data: Response) => { saved = data; },
  }) };
  const first = worker({ caches, showing: [] });
  const sound = { conversationId: 'room', tier: 'push', revision: 5, ts: 10, alert: true, nid: 'example' };
  await first.push(sound);
  expect(first.shown[0].o.silent).toBe(false);
  await first.dismiss(first.shown[0].o.data);
  const next = worker({ caches, showing: [] });
  await next.push(sound);
  expect(next.shown[0].o.silent).toBe(true);
  const shown = next.fetched.find(f => f.body?.events?.[0].event === 'shown');
  expect(shown?.body.events[0].seen.sound).toBe('silent');
  await next.push({ ...sound, revision: 6, soundUntil: 1 });
  expect(next.shown[1].o.silent).toBe(true);
  await next.push({ ...sound, revision: 7 });
  expect(next.shown[2].o.silent).toBe(false);
});

test('an already read push closes a visible row with the same revision', async () => {
  const data = { ts: Date.now() - 60_000, alert: true, revision: 4 };
  const w = worker({ showing: [{ tag: 'room', data }], fetch: async () => Response.json({ unread: false }) });
  await w.push({ ...data, conversationId: 'room', tier: 'push' });
  expect(w.closed).toContain('other:room');
});

test('clear revisions protect a newly unread item at the same timestamp in either delivery order', async () => {
  const visible: { tag: string; data: { ts: number; revision: number } }[] = [];
  const w = worker({ showing: visible });
  const clear = { clear: 'mail', revision: 2, upTo: 10, more: [{ clear: 'notice', revision: 2, upTo: 10 }] };
  await w.push(clear);
  for (const tag of ['mail', 'notice']) {
    await w.push({ conversationId: tag, ts: 10, revision: 3, tier: 'push' });
    visible.push({ tag, data: { ts: 10, revision: 3 } });
  }
  expect(w.shown.map(n => n.o.tag)).toEqual(['mail', 'notice']);
  await w.push(clear);
  expect(w.closed).toBeEmpty();
  await w.push({ clear: 'mail', upTo: 10, revision: 4 });
  await w.push({ clear: 'notice', upTo: 10 });
  expect(w.closed).toEqual(['other:mail', 'other:notice']);
});

test('the sound deadline can pass while the worker reads visible notifications', async () => {
  const w = worker({ showing: [] });
  const deadline = Date.UTC(2026, 2, 1);
  try {
    setSystemTime(new Date(deadline - 1));
    w.registration.getNotifications = async () => { setSystemTime(new Date(deadline)); return []; };
    await w.push({ conversationId: 'room', ts: 10, revision: 1, alert: true, soundUntil: deadline });
    expect(w.shown[0].o.silent).toBe(true);
    expect(w.shown[0].o.data.soundRevision).toBeUndefined();
  } finally { setSystemTime(); }
});

for (const duringShow of [false, true]) test('a delayed read response spares a newer matching-time Sound, replaced during show=' + duringShow, async () => {
  const ts = Date.now() - 60_000;
  const visible = [{ tag: 'room', data: { ts, revision: duringShow ? 1 : 2, alert: true } }];
  const w = worker({ showing: visible, fetch: async () => Response.json({ unread: false }) });
  const show = w.registration.showNotification;
  w.registration.showNotification = async (title, options) => {
    await show(title, options);
    visible[0].data.revision = 2;
  };
  await w.push({ conversationId: 'room', ts, revision: 1, tier: 'push' });
  expect(w.closed).not.toContain('other:room');
  if (!duringShow) expect(w.shown[0].o.tag).toBe('dither:suppressed:room');
});

test('sign-out forgets both persisted and in-memory sounded revisions', async () => {
  let data: Response | undefined;
  const w = worker({ showing: [], caches: {
    open: async () => ({ match: async () => data?.clone(), put: async (_key: string, value: Response) => { data = value; } }),
    delete: async (key: string) => { if (key === 'dither-sounds') data = undefined; },
  } });
  const payload = { conversationId: 'room', ts: 10, revision: 4, alert: true };
  await w.push(payload);
  expect(data).toBeDefined();
  await w.run('message', { data: { t: 'mediaCleared' } });
  expect(data).toBeUndefined();
  await w.push(payload);
  expect(w.shown[1].o.silent).toBe(false);
});
