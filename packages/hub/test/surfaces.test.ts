/**
 * The account's own client as something you look at (surfaces.ts, docs/surfaces.md): which apps run where, as each
 * connected account said; who is in them only with the adversarial `voice` setting; the app a client has open and the
 * part of its screen it is drawn in; joining, leaving, and showing a conversation or a message in the client.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { cropLayout, DEFAULT_RETENTION, screenRect } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Store, type AccountRow } from '../src/store.ts';
import { activitiesView, activityChannel, activitySurface, handlesSurfaces, surfaceRoute, type SurfaceRouteDeps } from '../src/surfaces.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-surfaces-'));
let store: Store;
let one: AccountRow;
let two: AccountRow;
let mail: AccountRow;
const CHAN = '300000000000000200';
const OTHER = '300000000000000300';
const THREAD = '300000000000000400';
const CHESS = '800000000000000001';
const GOLF = '800000000000000002';
const MSG = '900000000000000123';
const THREAD_MSG = '900000000000000456';
const cid = hubId('cnv', 'discord', CHAN);
const other = hubId('cnv', 'discord', OTHER);
const thread = hubId('cnv', 'discord', THREAD);
const ann = hubId('idn', 'discord', 'ann');
const bob = hubId('idn', 'discord', 'bob');
const ICON = `https://cdn.discordapp.com/app-icons/${CHESS}/abc.png?size=64`;
const acc = (a: AccountRow) => store.account(a.id)!;
const said = () => store.flush().filter((e): e is Extract<P.ClientEvent, { t: 'activities' }> => e.t === 'activities');
const activities = (a: AccountRow, channels: { conversation: string; activities: P.ActivityFact[] }[], whole?: true) => store.ingest(acc(a), { t: 'activities', channels, ...(whole ? { whole } : {}) });
const surface = (a: AccountRow, s: P.ActivitySurface | null) => store.ingest(acc(a), { t: 'activitySurface', surface: s });
const chess = (participants: string[] = []): P.ActivityFact => ({ app: CHESS, name: 'Chess', icon: ICON, participants });
const RECT = { x: 312, y: 135, width: 960, height: 600 };
const SCREEN = { width: 1280, height: 800 };

/** Every account's rows gone, so each test starts from nothing. */
function clear() {
  for (const a of [one, two]) {
    activities(a, [], true);
    surface(a, null);
    store.updateAccount(a.id, { status: 'online' });
  }
  store.setRetention({ ...DEFAULT_RETENTION });
  store.flush();
}

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), (raw) => (raw ? `/media?u=${encodeURIComponent(raw)}` : null));
  const discord = (label: string, self: string) => {
    const a = store.createAccount({ network: 'discord', label, color: '#111', adapter: 'discord' });
    store.updateAccount(a.id, { capabilities: JSON.stringify(['reveal', 'activities', 'liveView']) });
    store.ingest(store.account(a.id)!, { t: 'status', status: 'online', self: { nativeId: self, displayName: label, isSelf: true } });
    for (const c of [CHAN, OTHER, THREAD]) store.ingest(store.account(a.id)!, { t: 'conversation', conversation: { nativeId: c, shape: 'channel', name: c } });
    return a;
  };
  one = discord('One', 'self1');
  two = discord('Two', 'self2');
  store.ingest(acc(one), { t: 'message', live: false, message: { nativeId: MSG, conversation: CHAN, author: 'ann', ts: 1_700_000_000_000, body: 'hello' } });
  store.ingest(acc(one), { t: 'message', live: false, message: { nativeId: THREAD_MSG, conversation: THREAD, author: 'ann', ts: 1_700_000_001_000, body: 'in the thread' } });
  mail = store.createAccount({ network: 'email', label: 'Mail', color: '#222', adapter: 'email' });
  store.updateAccount(mail.id, { capabilities: JSON.stringify([]) });
  store.ingest(acc(mail), { t: 'status', status: 'online', self: { nativeId: 'me@example.com', displayName: 'Me', isSelf: true } });
  store.ingest(acc(mail), { t: 'conversation', conversation: { nativeId: 'letters', shape: 'direct', participants: ['me@example.com', 'ann@example.com'] } });
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(clear);

describe('which apps run where', () => {
  test('a conversation with its apps, names and icons through the hub; the page is told', () => {
    activities(one, [{ conversation: CHAN, activities: [chess(['ann'])] }]);
    const view = activityChannel(store, cid);
    expect(view).toEqual({ conversationId: cid, activities: [{ app: CHESS, name: 'Chess', icon: `/media?u=${encodeURIComponent(ICON)}`, participants: [] }], at: expect.any(Number) });
    expect(said()).toEqual([{ t: 'activities', channels: [view], surfaces: [] }]);
    expect(activitiesView(store)).toEqual({ channels: [view], surfaces: [] });
  });

  test('the same list again says nothing; none says an empty list', () => {
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    said();
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    expect(said()).toEqual([]);
    activities(one, [{ conversation: CHAN, activities: [] }]);
    expect(said()).toEqual([{ t: 'activities', channels: [{ conversationId: cid, activities: [], at: 0 }], surfaces: [] }]);
    expect(activitiesView(store).channels).toEqual([]);
  });

  test('who is in an app only with the adversarial voice setting, and forgotten with it', () => {
    activities(one, [{ conversation: CHAN, activities: [chess(['ann', 'bob'])] }]);
    expect(activityChannel(store, cid).activities[0].participants).toEqual([]);
    expect(store.db.query('SELECT participants FROM activity_now').all()).toEqual([{ participants: '[]' }]);
    expect(store.keptKinds().voice).toBe(false);

    store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, voice: true });
    activities(one, [{ conversation: CHAN, activities: [chess(['ann', 'bob', 'ann'])] }]);
    expect(activityChannel(store, cid).activities[0].participants.sort()).toEqual([ann, bob].sort());
    expect(store.keptKinds().voice).toBe(true);
    said();
    store.eraseKept('voice');
    expect(activityChannel(store, cid).activities[0].participants).toEqual([]);
    expect(said().at(-1)?.channels[0].activities[0].participants).toEqual([]);
    expect(store.keptKinds().voice).toBe(false);
    // Kept but not shown once the setting is off again.
    activities(one, [{ conversation: CHAN, activities: [chess(['ann'])] }]);
    store.setRetention({ ...DEFAULT_RETENTION });
    expect(activityChannel(store, cid).activities[0].participants).toEqual([]);
  });

  test('two accounts that see the channel: one list, and it lasts until both say it ended', () => {
    store.setRetention({ ...DEFAULT_RETENTION, adversarial: true, voice: true });
    activities(one, [{ conversation: CHAN, activities: [chess(['ann'])] }]);
    activities(two, [{ conversation: CHAN, activities: [{ app: CHESS, participants: ['ann', 'bob'] }, { app: GOLF, name: 'Golf', participants: [] }] }]);
    const v = activityChannel(store, cid);
    expect(v.activities.map((a) => [a.app, a.name, [...a.participants].sort()])).toEqual([
      [CHESS, 'Chess', [ann, bob].sort()],
      [GOLF, 'Golf', []],
    ]);
    activities(one, [{ conversation: CHAN, activities: [] }]);
    expect(activityChannel(store, cid).activities.map((a) => [a.app, a.name])).toEqual([
      [CHESS, null],
      [GOLF, 'Golf'],
    ]);
    activities(two, [{ conversation: CHAN, activities: [] }]);
    expect(activityChannel(store, cid).activities).toEqual([]);
  });

  test('said as all there are: what ended while nobody listened goes, for that account only', () => {
    activities(one, [
      { conversation: CHAN, activities: [chess()] },
      { conversation: OTHER, activities: [chess()] },
    ]);
    activities(two, [{ conversation: OTHER, activities: [{ app: GOLF, participants: [] }] }]);
    said();
    activities(one, [{ conversation: CHAN, activities: [chess()] }], true);
    expect(activityChannel(store, cid).activities.map((a) => a.app)).toEqual([CHESS]);
    expect(activityChannel(store, other).activities.map((a) => a.app)).toEqual([GOLF]);
    expect(said().map((e) => e.channels.map((c) => c.conversationId))).toEqual([[other]]);
    activities(one, [], true);
    expect(activitiesView(store).channels.map((c) => c.conversationId)).toEqual([other]);
  });

  test('an account that is down: what it said stops showing, and shows again when it is back', () => {
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    surface(one, { conversation: CHAN, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN });
    said();
    store.updateAccount(one.id, { status: 'offline' });
    expect(activitiesView(store)).toEqual({ channels: [], surfaces: [] });
    expect(said()).toEqual([{ t: 'activities', channels: [{ conversationId: cid, activities: [], at: 0 }], surfaces: [{ accountId: one.id, gone: true }] }]);
    store.updateAccount(one.id, { status: 'online' });
    const back = said();
    expect(back[0].channels[0].activities.map((a) => a.app)).toEqual([CHESS]);
    expect(back[0].surfaces).toEqual([{ accountId: one.id, conversationId: cid, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN, covered: false }]);
  });

  test('an account with nothing said changes nothing when it goes up or down', () => {
    store.updateAccount(two.id, { status: 'offline' });
    store.updateAccount(two.id, { status: 'online' });
    expect(said()).toEqual([]);
  });

  test('what is no app is not kept: a bad id, a missing list, more than a channel could hold', () => {
    activities(one, [
      { conversation: CHAN, activities: [{ app: '../x', participants: [] }, { app: 'a b', participants: [] }, null as unknown as P.ActivityFact, { app: CHESS, name: 'x'.repeat(300), icon: 'javascript:alert(1)', participants: [] }] },
      { conversation: '', activities: [chess()] },
      { conversation: OTHER } as unknown as { conversation: string; activities: P.ActivityFact[] },
    ]);
    expect(activitiesView(store).channels).toEqual([{ conversationId: cid, activities: [{ app: CHESS, name: 'x'.repeat(100), icon: null, participants: [] }], at: expect.any(Number) }]);
    activities(one, [{ conversation: CHAN, activities: Array.from({ length: 80 }, (_, i) => ({ app: `app${i}`, participants: [] })) }]);
    expect(activityChannel(store, cid).activities.length).toBe(50);
    store.ingest(acc(one), { t: 'activities' } as unknown as P.AdapterEvent);
  });
});

describe('the app a client has open', () => {
  test('kept with its rect and screen, told to the page, gone with null', () => {
    surface(one, { conversation: CHAN, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN });
    const v = { accountId: one.id, conversationId: cid, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN, covered: false };
    expect(activitySurface(store, one.id)).toEqual(v);
    expect(said()).toEqual([{ t: 'activities', channels: [], surfaces: [v] }]);
    surface(one, { conversation: CHAN, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN });
    expect(said()).toEqual([]);
    surface(one, { conversation: CHAN, app: CHESS, name: 'Chess', rect: { ...RECT, x: 72 }, screen: SCREEN });
    expect(said()[0].surfaces).toEqual([{ ...v, rect: { ...RECT, x: 72 } }]);
    surface(one, null);
    expect(activitySurface(store, one.id)).toBeNull();
    expect(said()).toEqual([{ t: 'activities', channels: [], surfaces: [{ accountId: one.id, gone: true }] }]);
    surface(one, null);
    expect(said()).toEqual([]);
  });

  test('still opening: no rect; a rect outside its screen, or with no screen, is left out', () => {
    surface(one, { conversation: CHAN, app: CHESS });
    expect(activitySurface(store, one.id)).toEqual({ accountId: one.id, conversationId: cid, app: CHESS, name: null, rect: null, screen: null, covered: false });
    surface(one, { conversation: CHAN, app: CHESS, rect: { x: 400, y: 0, width: 960, height: 600 }, screen: SCREEN });
    expect(activitySurface(store, one.id)?.rect).toBeNull();
    surface(one, { conversation: CHAN, app: CHESS, rect: RECT });
    expect(activitySurface(store, one.id)?.rect).toBeNull();
    surface(one, { conversation: CHAN, app: CHESS, rect: { x: -1, y: 0, width: 100, height: 100 }, screen: SCREEN });
    expect(activitySurface(store, one.id)?.rect).toBeNull();
    surface(one, { conversation: CHAN, app: CHESS, rect: RECT, screen: SCREEN });
    expect(activitySurface(store, one.id)?.rect).toEqual(RECT);
  });

  test('covered by something of the client\'s own: said when it starts and when it ends, and only of an app that is drawn', () => {
    const fact = { conversation: CHAN, app: CHESS, name: 'Chess', rect: RECT, screen: SCREEN };
    surface(one, fact);
    said();
    surface(one, { ...fact, covered: true });
    expect(activitySurface(store, one.id)?.covered).toBe(true);
    expect(said().map((e) => e.surfaces.map((s) => 'covered' in s && s.covered))).toEqual([[true]]);
    surface(one, { ...fact, covered: true });
    expect(said()).toEqual([]);
    surface(one, fact);
    expect(activitySurface(store, one.id)?.covered).toBe(false);
    expect(said().map((e) => e.surfaces.map((s) => 'covered' in s && s.covered))).toEqual([[false]]);
    // Anything but `true` is not covered, and an app with no rect yet has nothing to cover.
    surface(one, { ...fact, covered: 1 } as unknown as P.ActivitySurface);
    expect(activitySurface(store, one.id)?.covered).toBe(false);
    surface(one, { conversation: CHAN, app: CHESS, covered: true });
    expect(activitySurface(store, one.id)?.covered).toBe(false);
  });

  test('each account has its own; an app id that is none is not kept', () => {
    surface(one, { conversation: CHAN, app: CHESS });
    surface(two, { conversation: OTHER, app: GOLF });
    surface(two, { conversation: OTHER, app: '../x' });
    expect(activitiesView(store).surfaces.map((s) => [s.accountId, s.conversationId, s.app]).sort()).toEqual(
      [
        [one.id, cid, CHESS],
        [two.id, other, GOLF],
      ].sort(),
    );
  });
});

describe('the part of the live view the page shows', () => {
  test('a rect is finite, a real size, inside any screen', () => {
    expect(screenRect(RECT)).toEqual(RECT);
    expect(screenRect({ x: 1.4, y: 2.6, width: 99.5, height: 100.2 })).toEqual({ x: 1, y: 3, width: 100, height: 100 });
    for (const bad of [null, 'x', {}, { x: 0, y: 0, width: 8, height: 100 }, { x: 0, y: 0, width: 100, height: Infinity }, { x: -3, y: 0, width: 100, height: 100 }, { x: 0, y: 0, width: 20000, height: 100 }]) expect(screenRect(bad)).toBeNull();
  });

  test('the screen is scaled and moved so only the rect shows, never stretched', () => {
    // A box twice the rect: the screen drawn twice its size and moved up and left by the rect's corner at that scale.
    expect(cropLayout(RECT, SCREEN, { width: 1920, height: 1200 })).toEqual({ scale: 2, left: -624, top: -270, width: 1920, height: 1200, screenWidth: 2560, screenHeight: 1600 });
    // A wide box: the height decides, and the width is the rect's at that scale.
    const wide = cropLayout(RECT, SCREEN, { width: 2000, height: 300 });
    expect(wide.scale).toBe(0.5);
    expect([wide.width, wide.height, wide.left, wide.top]).toEqual([480, 300, -156, -67.5]);
    // A point of the app lands where it should: the rect's far corner at the box's far corner.
    const l = cropLayout(RECT, SCREEN, { width: 480, height: 300 });
    expect([(RECT.x + RECT.width) * l.scale + l.left, (RECT.y + RECT.height) * l.scale + l.top]).toEqual([480, 300]);
  });
});

describe('the routes', () => {
  let sent: { accountId: string; cmd: any }[] = [];
  let reply: (accountId: string, cmd: any) => unknown = () => ({});
  let offline = new Set<string>();
  let noView = new Set<string>();
  const deps = (): SurfaceRouteDeps => ({
    store,
    online: (a) => !offline.has(a),
    command: async <T>(accountId: string, cmd: any) => {
      sent.push({ accountId, cmd });
      return reply(accountId, cmd) as T;
    },
    pickAccount: (c) => store.vantageAccounts('conversation', c).find((a) => !offline.has(a)) ?? null,
    liveView: (a) => !noView.has(a),
    flush: () => {},
  });
  const post = async (path: string, body?: unknown) => {
    const r = await surfaceRoute(deps(), new Request(`http://hub${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }), path);
    return { status: r?.status, body: (await r?.json()) as any };
  };
  beforeEach(() => {
    sent = [];
    reply = () => ({});
    offline = new Set();
    noView = new Set();
  });

  test('the paths this module takes', () => {
    for (const p of ['/api/surfaces', `/api/conversations/${cid}/reveal`, `/api/conversations/${cid}/activities/${CHESS}/join`, `/api/accounts/${one.id}/activity/leave`]) expect(handlesSurfaces(p)).toBe(true);
    for (const p of ['/api/activity', `/api/conversations/${cid}`, `/api/conversations/${cid}/activities`, `/api/accounts/${one.id}`]) expect(handlesSurfaces(p)).toBe(false);
  });

  test('GET /api/surfaces', async () => {
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    const r = await surfaceRoute(deps(), new Request('http://hub/api/surfaces'), '/api/surfaces');
    expect(((await r!.json()) as P.ActivitiesView).channels.map((c) => c.conversationId)).toEqual([cid]);
  });

  test('join: the account that said it runs there is told, with native ids', async () => {
    activities(two, [{ conversation: CHAN, activities: [chess()] }]);
    const r = await post(`/api/conversations/${cid}/activities/${CHESS}/join`);
    expect(r).toEqual({ status: 200, body: { accountId: two.id } });
    expect(sent).toEqual([{ accountId: two.id, cmd: { t: 'activity', op: 'join', conversation: CHAN, app: CHESS } }]);
  });

  test('join: with two accounts there, the one asked for, else the one you write from', async () => {
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    activities(two, [{ conversation: CHAN, activities: [chess()] }]);
    expect((await post(`/api/conversations/${cid}/activities/${CHESS}/join`, { accountId: two.id })).body).toEqual({ accountId: two.id });
    expect((await post(`/api/conversations/${cid}/activities/${CHESS}/join`)).body).toEqual({ accountId: one.id });
    expect((await post(`/api/conversations/${cid}/activities/${CHESS}/join`, { accountId: 'acc_nobody' })).body).toEqual({ accountId: one.id });
    offline.add(one.id);
    expect((await post(`/api/conversations/${cid}/activities/${CHESS}/join`, { accountId: one.id })).body).toEqual({ accountId: two.id });
  });

  test('join: refused with why, and nothing sent, when it is not running, nobody is connected, or there is no screen', async () => {
    expect(await post(`/api/conversations/${cid}/activities/${CHESS}/join`)).toEqual({ status: 409, body: { error: 'That is not running there any more.' } });
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    expect((await post(`/api/conversations/${cid}/activities/${GOLF}/join`)).status).toBe(409);
    expect((await post(`/api/conversations/cnv_nowhere/activities/${CHESS}/join`)).status).toBe(404);
    expect((await post(`/api/conversations/${cid}/activities/a%20b/join`)).status).toBe(400);
    offline.add(one.id);
    expect(await post(`/api/conversations/${cid}/activities/${CHESS}/join`)).toEqual({ status: 409, body: { error: 'The account that sees it is not connected.' } });
    offline.clear();
    noView.add(one.id);
    expect(await post(`/api/conversations/${cid}/activities/${CHESS}/join`)).toEqual({ status: 409, body: { error: 'One has no live view to show it in.' } });
    expect(sent).toEqual([]);
  });

  test("join: the client's own refusal is passed on", async () => {
    activities(one, [{ conversation: CHAN, activities: [chess()] }]);
    reply = () => {
      throw new Error('join the call there first');
    };
    expect(await post(`/api/conversations/${cid}/activities/${CHESS}/join`)).toEqual({ status: 409, body: { error: 'Join the call there first' } });
  });

  test('leave: that account only, and only one that has apps', async () => {
    expect(await post(`/api/accounts/${one.id}/activity/leave`)).toEqual({ status: 200, body: { ok: true } });
    expect(sent).toEqual([{ accountId: one.id, cmd: { t: 'activity', op: 'leave' } }]);
    expect((await post(`/api/accounts/${mail.id}/activity/leave`)).status).toBe(409);
    expect((await post('/api/accounts/acc_nobody/activity/leave')).status).toBe(404);
    offline.add(one.id);
    expect((await post(`/api/accounts/${one.id}/activity/leave`)).status).toBe(503);
    expect(sent.length).toBe(1);
  });

  test('reveal: a conversation, in the client of an account that sees it', async () => {
    expect(await post(`/api/conversations/${cid}/reveal`)).toEqual({ status: 200, body: { accountId: one.id } });
    expect(sent).toEqual([{ accountId: one.id, cmd: { t: 'reveal', conversation: CHAN } }]);
    expect((await post(`/api/conversations/${cid}/reveal`, { accountId: two.id })).body).toEqual({ accountId: two.id });
  });

  test('reveal: a message, in its own conversation even when asked from another', async () => {
    const mid = hubId('msg', 'discord', MSG);
    expect((await post(`/api/conversations/${cid}/reveal`, { messageId: mid })).status).toBe(200);
    expect(sent.at(-1)?.cmd).toEqual({ t: 'reveal', conversation: CHAN, message: MSG });
    // A thread's message shown from the channel its thread is folded into.
    expect((await post(`/api/conversations/${cid}/reveal`, { messageId: hubId('msg', 'discord', THREAD_MSG) })).status).toBe(200);
    expect(sent.at(-1)?.cmd).toEqual({ t: 'reveal', conversation: THREAD, message: THREAD_MSG });
    expect((await post(`/api/conversations/${cid}/reveal`, { messageId: 'msg_nothing' })).status).toBe(404);
    expect((await post(`/api/conversations/${cid}/reveal`, { messageId: 7 })).status).toBe(400);
    expect(sent.length).toBe(2);
  });

  test('reveal: what the client would do besides is asked first, and sent again once agreed', async () => {
    reply = (_a, cmd) => (cmd.confirm ? { note: 'They can see you read it.' } : { confirm: 'This tells them you have seen their messages.' });
    expect(await post(`/api/conversations/${cid}/reveal`)).toEqual({ status: 200, body: { accountId: one.id, confirm: 'This tells them you have seen their messages.' } });
    expect(await post(`/api/conversations/${cid}/reveal`, { confirm: true })).toEqual({ status: 200, body: { accountId: one.id, note: 'They can see you read it.' } });
    expect(sent.map((x) => x.cmd)).toEqual([
      { t: 'reveal', conversation: CHAN },
      { t: 'reveal', conversation: CHAN, confirm: true },
    ]);
    // Only a real yes counts.
    await post(`/api/conversations/${cid}/reveal`, { confirm: 'true' });
    expect(sent.at(-1)?.cmd).toEqual({ t: 'reveal', conversation: CHAN });
  });

  test('reveal: refused with why where it cannot be shown', async () => {
    const letters = hubId('cnv', 'email', 'letters');
    expect(await post(`/api/conversations/${letters}/reveal`)).toEqual({ status: 409, body: { error: expect.stringContaining('is not built for') } });
    expect((await post('/api/conversations/cnv_nowhere/reveal')).status).toBe(404);
    noView.add(one.id);
    noView.add(two.id);
    expect((await post(`/api/conversations/${cid}/reveal`)).body.error).toContain('has no live view');
    offline.add(one.id);
    offline.add(two.id);
    expect((await post(`/api/conversations/${cid}/reveal`)).body.error).toContain('is not connected');
    noView.clear();
    offline.clear();
    reply = () => {
      throw new Error('the channel did not open');
    };
    expect(await post(`/api/conversations/${cid}/reveal`)).toEqual({ status: 409, body: { error: 'The channel did not open' } });
    expect(sent.length).toBe(1);
  });

  test('reveal: an account without a screen is passed over for one with', async () => {
    noView.add(one.id);
    expect((await post(`/api/conversations/${cid}/reveal`)).body).toEqual({ accountId: two.id });
  });
});
