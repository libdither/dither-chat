/**
 * Read anywhere, gone everywhere (clears.ts, docs/notifications.md "Read elsewhere, gone here"): who gets a push that
 * only closes a notification, what it carries, the caps of Chrome and Firefox, and the `cleared` event for open pages.
 * A fake push server keeps what was sent; payloads are decrypted as a browser would.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { worker } from '../../../scripts/push-worker-fixture.ts';
import { ActivityStore } from '../src/activity.ts';
import { CHROME_COSTLY_PER_DAY, CHROME_PER_DAY, CLEAR_TTL, clearLateShown, clearRead, clearRelay, DESKTOP_ALERT_TTL, firefoxAllowance, SHOWING_MS } from '../src/clears.ts';
import { Delivery, FORGET_MS } from '../src/delivery.ts';
import { Devices } from '../src/devices.ts';
import { LoudLearner } from '../src/loudlearn.ts';
import { realClock } from '../src/clock.ts';
import { NotifyQueue } from '../src/notify-queue.ts';
import { Notifier } from '../src/notify.ts';
import { PushService } from '../src/push.ts';
import { Store } from '../src/store.ts';
import { Triage } from '../src/triage.ts';
import { generateVapidKeys } from '../src/webpush.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The receiving half of RFC 8291, as webpush.test.ts has it. */
function decrypt(body: Uint8Array, ua: ReturnType<typeof createECDH>, auth: Buffer): any {
  const b = Buffer.from(body);
  const salt = b.subarray(0, 16);
  const idlen = b[20];
  const asPublic = b.subarray(21, 21 + idlen);
  const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const ct = b.subarray(21 + idlen);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.length - 1).toString());
}

const ENDPOINTS = {
  app: ['https://fcm.googleapis.com/fcm/send/app', 'Android app, Pixel', true],
  // Chrome's push servers now hand out endpoints on `jmt<N>.google.com`, as the app's are still on FCM's own host.
  chrome: ['https://jmt0.google.com/fcm/send/chrome', 'Linux, Chrome', false],
  firefox: ['https://updates.push.services.mozilla.com/wpush/v2/firefox', 'Linux, Firefox', false],
  phoneChrome: ['https://fcm.googleapis.com/fcm/send/phone', 'Android, Chrome', false],
  safari: ['https://web.push.apple.com/safari', 'Mac, Safari', false],
  edge: ['https://wns2-par02p.notify.windows.com/w/?token=edge', 'Windows, Edge', false],
} as const;
type Name = keyof typeof ENDPOINTS;

interface Sent {
  to: Name;
  headers: Record<string, string>;
  body: any;
}

let dir: string;
let store: Store;
let push: PushService;
let sent: Sent[];
let ids: Record<Name, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dither-clears-'));
  store = new Store(join(dir, 'hub.sqlite'), () => null);
  if (!(store.db.query('PRAGMA table_info(push_subscription)').all() as { name: string }[]).some((c) => c.name === 'device')) store.db.exec('ALTER TABLE push_subscription ADD COLUMN device TEXT');
  push = new PushService(store, generateVapidKeys(), 's');
  sent = [];
  const keys = new Map<string, { ua: ReturnType<typeof createECDH>; auth: Buffer; name: Name }>();
  ids = {} as Record<Name, string>;
  for (const [name, [endpoint, label, clears]] of Object.entries(ENDPOINTS) as [Name, (typeof ENDPOINTS)[Name]][]) {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
    keys.set(endpoint, { ua, auth, name });
    ids[name] = push.subscribe({ endpoint, p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') }, label, clears)!;
  }
  push.transport = (async (url: string, init: RequestInit) => {
    const k = keys.get(url)!;
    sent.push({ to: k.name, headers: init.headers as Record<string, string>, body: decrypt(init.body as Uint8Array, k.ua, k.auth) });
    return new Response('', { status: 201 });
  }) as unknown as typeof fetch;
  // A push reached this Firefox while its page was in use: until then it gets no clears (the Firefox caps below).
  store.db.query('UPDATE push_subscription SET refilled_at = ? WHERE id = ?').run(Date.now() - 1, ids.firefox);
});
afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = (name: Name) => store.db.query('SELECT * FROM push_subscription WHERE id = ?').get(ids[name]) as Record<string, any>;
/** An alert under this tag, shown on these registrations, up to `ts`. */
const alerted = (tag: string, ts: number, names: Name[], at = Date.now()) => names.forEach((n) => push.browsers.shown(row(n), tag, ts, at));
const clears = (to?: Name) => sent.filter((s) => s.body.clear && (!to || s.to === to));
const reset = () => void (sent.length = 0);
const shownRow = (name: Name, tag: string) => store.db.query('SELECT ts FROM active_notification WHERE target_id = ? AND tag = ?').get(ids[name], tag);
/** A stay of the app on this registration's device (activity.ts visits); `closed` 0 and a recent end: in use. */
const stay = (name: Name, device: string, id: string, start: number, end: number, closed: number) => {
  store.db.query('UPDATE push_subscription SET device = ? WHERE id = ?').run(device, ids[name]);
  store.db.query(`INSERT OR REPLACE INTO visit (id, device, device_label, view, start_at, end_at, source, closed, updated_at) VALUES (?, ?, 'Linux', 'inbox', ?, ?, 'rail', ?, ?)`).run(id, device, start, end, closed, end);
};

describe('who gets a clear', () => {
  test('the relay and the label decide: Chrome and Firefox on a computer; never Safari, Edge, a phone or another push server', () => {
    expect(clearRelay(ENDPOINTS.chrome[0], 'Linux, Chrome')).toBe('chrome');
    expect(clearRelay('https://fcm.googleapis.com/fcm/send/x', 'Mac, Chrome')).toBe('chrome');
    expect(clearRelay(ENDPOINTS.firefox[0], 'Windows, Firefox')).toBe('firefox');
    expect(clearRelay('https://push.services.mozilla.com/wpush/v1/x', 'Linux, Firefox')).toBe('firefox');
    expect(clearRelay(ENDPOINTS.safari[0], 'Mac, Safari')).toBeNull();
    // Safari by its label too, whatever its endpoint says.
    expect(clearRelay('https://fcm.googleapis.com/fcm/send/x', 'Mac, Safari')).toBeNull();
    expect(clearRelay(ENDPOINTS.edge[0], 'Windows, Edge')).toBeNull();
    expect(clearRelay(ENDPOINTS.phoneChrome[0], 'Android, Chrome')).toBeNull();
    expect(clearRelay('https://fcm.googleapis.com/fcm/send/x', 'iPhone or iPad, Chrome')).toBeNull();
    expect(clearRelay('https://ntfy.sh/up123', 'Linux, Firefox')).toBeNull();
    expect(clearRelay('https://evil.example/fcm.googleapis.com', 'Linux, Chrome')).toBeNull();
    // Chrome's own shards of google.com, on FCM's send path only: nothing else under google.com, nor a look-alike.
    expect(clearRelay('https://fcm.googleapis.com/wp/x', 'Windows, Chrome')).toBe('chrome');
    expect(clearRelay('https://xyz-2.google.com/fcm/send/x', 'Linux, Chromium')).toBe('chrome');
    expect(clearRelay('https://xyz-2.google.com/fcm/send/x', 'Android, Chrome')).toBeNull();
    expect(clearRelay('https://www.google.com/search?q=fcm', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://xyz.google.com/fcm/sendx/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://xyz.google.com/other/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://a.b.google.com/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://xyz.google.com.evil.example/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://xyzgoogle.com/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://xyz.google.com:8443/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('http://xyz.google.com/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('https://user@xyz.google.com/fcm/send/x', 'Linux, Chrome')).toBeNull();
    expect(clearRelay('not a url', 'Linux, Chrome')).toBeNull();
  });

  test('an alert is noted for the browsers that took it; a read goes to them and the app, with upTo, and nowhere else', async () => {
    await push.notify('Ann', 'are you coming', 'cnv_a', { lines: [{ author: 'Ann', key: 'k', body: 'are you coming', ts: 100 }], tier: 'push' });
    expect(sent.map((s) => s.to).sort()).toEqual(['app', 'chrome', 'edge', 'firefox', 'phoneChrome', 'safari']);
    reset();
    await push.clear('cnv_a', 100);
    await push.clearBrowsers([{ id: 'cnv_a', upTo: 100 }]);
    // The Android app: as before, one clear for the chat, now with upTo (which it does not read), a day's TTL, no topic.
    const [app] = clears('app');
    expect(app.body).toEqual({ clear: 'cnv_a', upTo: 100, device: ids.app });
    expect(app.headers.TTL).toBe('86400');
    expect(app.headers.Topic).toBeUndefined();
    // Chrome and Firefox on a computer: ten minutes, under the one topic.
    for (const to of ['chrome', 'firefox'] as const) {
      const [c] = clears(to);
      expect(c.body).toEqual({ clear: 'cnv_a', upTo: 100, device: ids[to] });
      expect(c.headers.TTL).toBe(String(CLEAR_TTL));
      expect(c.headers.Topic).toBe('clear');
      expect(c.headers.Topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    }
    expect(sent.map((s) => s.to).sort()).toEqual(['app', 'chrome', 'firefox']);
  });

  test('only what a browser was alerted about, up to what it showed, and not a calendar reminder or a ring', async () => {
    // Chrome was kept quiet (its device rules): Firefox alone shows it.
    await push.notify('Bo', 'later', 'cnv_b', { lines: [{ author: 'Bo', key: 'k', body: 'later', ts: 200 }] }, [ids.chrome]);
    await push.notify('Dentist', 'at 3', 'cnv_cal', { calendar: { eventKey: 'evt_1', open: 'day/2026-11-14' } });
    await push.notify('Ann', 'calling', 'cnv_call', { call: { id: 'call_1', tag: 'call:call_1' } });
    reset();
    await push.clearBrowsers([{ id: 'cnv_b', upTo: 200 }, { id: 'cnv_cal', upTo: Date.now() }, { id: 'cnv_call', upTo: Date.now() }, { id: 'cnv_never', upTo: 999 }]);
    expect(sent.map((s) => [s.to, s.body.clear, s.body.more])).toEqual([['firefox', 'cnv_b', undefined]]);
    // A newer alert came after the read point: nothing to close.
    alerted('cnv_c', 500, ['chrome']);
    reset();
    await push.clearBrowsers([{ id: 'cnv_c', upTo: 400 }]);
    expect(sent).toEqual([]);
  });

  test('stopping an incoming call clears only that invitation on alerted desktops and Android', async () => {
    const tag = 'call:incoming';
    await push.notify('Incoming call', '', 'cnv_call', { call: { id: 'incoming', tag } }, [ids.firefox]);
    reset();
    await Promise.all([push.clear(tag), push.clearBrowsers([{ id: tag, upTo: Date.now() }])]);
    expect(sent.map((s) => s.to).sort()).toEqual(['app', 'chrome']);
    expect(sent.every((s) => s.body.clear === tag)).toBe(true);
  });

  test('a tap, a swipe or a notification closed at once in sight: no clear for it later', async () => {
    alerted('cnv_d', 10, ['chrome', 'firefox']);
    store.db.query('UPDATE push_subscription SET device = ? WHERE id = ?').run('dev_ff', ids.firefox);
    push.browsers.noted({ event: 'dismissed', conversationId: 'cnv_d', device: ids.chrome });
    // Firefox's page tapped it: by its device id.
    push.browsers.noted({ event: 'tapped', conversationId: 'cnv_d', device: 'dev_ff' });
    // Words that say nothing about it showing do nothing.
    alerted('cnv_e', 10, ['chrome']);
    push.browsers.noted({ event: 'delivered', conversationId: 'cnv_e', device: ids.chrome });
    await push.clearBrowsers([{ id: 'cnv_d', upTo: 10 }, { id: 'cnv_e', upTo: 10 }]);
    expect(clears().map((s) => [s.to, s.body.clear])).toEqual([['chrome', 'cnv_e']]);
  });

  test('a browser whose page is open and in use gets none: the page closes it, and it no longer counts as showing', async () => {
    const t = Date.now();
    alerted('cnv_here', 10, ['chrome', 'firefox'], t);
    alerted('cnv_later', 20, ['chrome'], t);
    // In use a minute ago, the stay still going: read there (or `cleared` reaches it), so no push to it.
    stay('chrome', 'dev_ch', 'v1', t - 10 * 60_000, t - 60_000, 0);
    await push.clearBrowsers([{ id: 'cnv_here', upTo: 10 }], t);
    expect(clears().map((s) => [s.to, s.body.clear])).toEqual([['firefox', 'cnv_here']]);
    // Last used three minutes ago, or its stay over: the push goes again. cnv_here no longer counts as showing on
    // Chrome, so this clear closes its last notification and costs.
    store.db.query('UPDATE visit SET end_at = ? WHERE id = ?').run(t - 3 * 60_000, 'v1');
    reset();
    await push.clearBrowsers([{ id: 'cnv_later', upTo: 20 }], t);
    expect(clears().map((s) => [s.to, s.body.clear])).toEqual([['chrome', 'cnv_later']]);
    expect((store.db.query('SELECT free FROM push_clear WHERE sub_id = ?').get(ids.chrome) as { free: number }).free).toBe(0);
  });

  test('each browser notes what it shows as its own push is taken, not once every push server has answered', async () => {
    let answer!: () => void;
    const edgeWaits = new Promise<void>((done) => (answer = done));
    const real = push.transport!;
    push.transport = (async (url: string, init: RequestInit) => {
      if (url === ENDPOINTS.edge[0]) await edgeWaits;
      return real(url, init);
    }) as unknown as typeof fetch;
    const shown = push.browsers.shown.bind(push.browsers);
    const chromeNoted = new Promise<void>((done) => {
      push.browsers.shown = (r, tag, ts, now) => {
        shown(r, tag, ts, now);
        if (r.id === ids.chrome) done();
      };
    });
    const sending = push.notify('Ann', 'hi', 'cnv_slow', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 5 }] });
    await chromeNoted;
    // Edge's push server has not answered yet: Chrome's notification is known to show, and a swipe there ends it.
    expect(shownRow('chrome', 'cnv_slow')).toEqual({ ts: 5 });
    push.browsers.noted({ event: 'dismissed', conversationId: 'cnv_slow', device: ids.chrome });
    answer();
    await sending;
    expect(shownRow('chrome', 'cnv_slow')).toBeNull();
    reset();
    await push.clearBrowsers([{ id: 'cnv_slow', upTo: 5 }]);
    expect(clears().map((s) => s.to)).toEqual(['firefox']);
  });

  test('a held push (a reminder you set, the summary when quiet hours end) says keep, to pages and pushes; a message does not', async () => {
    const pages: P.ClientEvent[] = [];
    const notifier = new Notifier({
      store,
      push,
      activity: { notification: () => null, sent: () => {}, skipped: () => {} },
      devices: { addressed: () => false, quietOn: () => [] },
      delivery: { listDue: () => true, conversationDue: () => true, plan: () => null },
      server: { notify: (ev) => void pages.push(ev), warm: async () => {}, watched: () => false },
    });
    notifier.message('Reminder', 'about this', 'cnv_r', 'msg_r', ['A reminder you set on Discord'], {}, 'held', 'push');
    await notifier.last;
    notifier.message('Ann', 'hi', 'cnv_m', 'msg_m', ['why'], {}, 'message', 'push');
    await notifier.last;
    expect(pages.map((e) => [e.t === 'notify' && e.conversationId, e.t === 'notify' && e.keep])).toEqual([
      ['cnv_r', true],
      ['cnv_m', undefined],
    ]);
    const to = (cid: string) => [...new Set(sent.filter((x) => x.body.conversationId === cid).map((x) => x.body.keep))];
    expect(to('cnv_r')).toEqual([true]);
    expect(to('cnv_m')).toEqual([undefined]);
    // The reminder is noted as showing nowhere, so a read of its chat sends no browser a clear it would ignore.
    expect(shownRow('chrome', 'cnv_r')).toBeNull();
    expect(shownRow('chrome', 'cnv_m')).not.toBeNull();
  });

  test('a kept notification that takes the place of an alert under the same tag: no clear for that chat', async () => {
    await push.notify('Ann', 'hi', 'cnv_k', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 5 }] });
    expect(shownRow('chrome', 'cnv_k')).toEqual({ ts: 5 });
    await push.notify('Reminder', 'about this', 'cnv_k', { keep: true });
    expect(shownRow('chrome', 'cnv_k')).toBeNull();
    expect(shownRow('firefox', 'cnv_k')).toBeNull();
    reset();
    await push.clearBrowsers([{ id: 'cnv_k', upTo: Date.now() }]);
    expect(clears()).toEqual([]);
  });

  test('a failed push is not counted, and its notification is still known to show', async () => {
    alerted('cnv_f', 10, ['chrome']);
    const real = push.transport;
    push.transport = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch;
    await push.clearBrowsers([{ id: 'cnv_f', upTo: 10 }]);
    expect((store.db.query('SELECT COUNT(*) AS n FROM push_clear').get() as { n: number }).n).toBe(0);
    push.transport = real;
    await push.clearBrowsers([{ id: 'cnv_f', upTo: 10 }]);
    expect(clears('chrome').map((s) => s.body.clear)).toEqual(['cnv_f']);
  });

  test('liveDevice counts as inUse without visit rows (activity log off) and exited visits do not', async () => {
    const t = Date.now();
    store.db.query('UPDATE push_subscription SET device = ?, refilled_at = NULL WHERE id = ?').run('dev_ff_live', ids.firefox);
    store.db.query('UPDATE push_subscription SET device = ? WHERE id = ?').run('dev_ch_exit', ids.chrome);
    // Chrome has a recent visit with exit='hidden': NOT in use, so it still gets the clear push.
    store.db
      .query(`INSERT INTO visit (id, device, device_label, view, start_at, end_at, source, exit, closed, updated_at) VALUES ('v_exit', 'dev_ch_exit', 'Linux', 'inbox', ?, ?, 'rail', 'hidden', 0, ?)`)
      .run(t - 60_000, t - 5_000, t - 5_000);
    const live = new Set(['dev_ff_live']);
    push.browsers.liveDevice = (d) => live.has(d);
    // Firefox has no visit rows at all, yet liveDevice triggers refilled_at on push and suppresses clear pushes.
    await push.notify('Ann', 'hi', 'cnv_live', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 10 }] });
    expect(row('firefox').refilled_at).toBeGreaterThanOrEqual(t);
    reset();
    await push.clearBrowsers([{ id: 'cnv_live', upTo: 10 }], t + 1);
    expect(clears().map((s) => s.to)).toEqual(['chrome']);
    expect(shownRow('firefox', 'cnv_live')).toBeNull();
  });

  test('per-target alert routing: desktopAlert keeps desktops alerting while quietPhones silences phones', async () => {
    await push.notify('Ann', 'urgent', 'cnv_desk', { alert: false, tier: 'push' }, [], 'push', { desktopAlert: true });
    const byTarget = Object.fromEntries(sent.map((s) => [s.to, s.body.alert]));
    expect(byTarget.chrome).toBe(true);
    expect(byTarget.firefox).toBe(true);
    expect(byTarget.safari).toBe(true);
    expect(byTarget.edge).toBe(true);
    expect(byTarget.app).toBe(false);
    expect(byTarget.phoneChrome).toBe(false);
    reset();
    await push.notify('Reminder', 'dentist', 'cnv_rem', { keep: true }, [], 'push', { quietPhones: true });
    const held = Object.fromEntries(sent.map((s) => [s.to, s.body.alert]));
    expect(held.app).toBe(false);
    expect(held.phoneChrome).toBe(false);
    expect(held.chrome).toBeUndefined();
    expect(held.firefox).toBeUndefined();
  });

  test('Android clears only go to phones showing that tag up to upTo, and drop on dismiss, keep, or unsubscribe', async () => {
    // Quiet skips app: no active_notification row, so push.clear with upTo sends nothing to it.
    await push.notify('Ann', 'hi', 'cnv_skip', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 50 }] }, [ids.app]);
    expect(shownRow('app', 'cnv_skip')).toBeNull();
    reset();
    await push.clear('cnv_skip', 50);
    expect(clears('app')).toEqual([]);
    // Delivered to app with ts=100: clear with upTo=90 does not send; upTo=100 sends once and clears row.
    await push.notify('Ann', 'hi', 'cnv_ok', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 100 }] });
    expect(shownRow('app', 'cnv_ok')).toEqual({ ts: 100 });
    reset();
    await push.clear('cnv_ok', 90);
    expect(clears('app')).toEqual([]);
    await push.clear('cnv_ok', 100);
    expect(clears('app').map((s) => s.body)).toEqual([{ clear: 'cnv_ok', upTo: 100, device: ids.app }]);
    expect(shownRow('app', 'cnv_ok')).toBeNull();
    reset();
    await push.clear('cnv_ok', 100);
    expect(clears('app')).toEqual([]);
    // Dismissed on Android (noted): no clear later.
    await push.notify('Ann', 'hi', 'cnv_gone', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 200 }] });
    push.browsers.noted({ event: 'dismissed', conversationId: 'cnv_gone', device: ids.app });
    reset();
    await push.clear('cnv_gone', 200);
    expect(clears('app')).toEqual([]);
    // Replaced by a keep notification: no clear later.
    await push.notify('Ann', 'hi', 'cnv_keep', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 300 }] });
    await push.notify('Reminder', 'dentist', 'cnv_keep', { keep: true });
    expect(shownRow('app', 'cnv_keep')).toBeNull();
    reset();
    await push.clear('cnv_keep', 300);
    expect(clears('app')).toEqual([]);
    // Removing a subscription drops its active_notification rows.
    await push.notify('Ann', 'hi', 'cnv_rm', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 400 }] });
    expect(shownRow('chrome', 'cnv_rm')).toEqual({ ts: 400 });
    push.remove({ id: ids.chrome });
    expect(shownRow('chrome', 'cnv_rm')).toBeNull();
  });

  test('per-device sounds are recorded accurately in notification_device', async () => {
    const activity = new ActivityStore(store);
    const nid = activity.notification({ kind: 'message', messageId: 'm1', conversationId: 'cnv_s' })!;
    const res = await push.notify('Ann', 'urgent', 'cnv_s', { alert: false, tier: 'push' }, [], 'push', { desktopAlert: true });
    activity.sent(nid, res, false);
    const devs = store.db.query('SELECT device, sounds FROM notification_device WHERE notification_id = ?').all(nid) as { device: string; sounds: number }[];
    const byId = Object.fromEntries(devs.map((d) => [d.device, d.sounds]));
    expect(byId[ids.chrome]).toBe(1);
    expect(byId[ids.firefox]).toBe(1);
    expect(byId[ids.app]).toBe(0);
    expect(byId[ids.phoneChrome]).toBe(0);
    const nRow = store.db.query('SELECT alert FROM notification WHERE id = ?').get(nid) as { alert: number };
    expect(nRow.alert).toBe(1);
  });

  test('a late acknowledgement leaves the newer row intact and topics follow the per-device alert', async () => {
    await push.notify('Room', 'Update', 'protected', { tier: 'push', ts: 20 }, [], 'push', { desktopAlert: false });
    alerted('protected', 10, ['app']);
    expect(shownRow('app', 'protected')).toEqual({ ts: 20 });
    const phone = sent.find((s) => s.to === 'app')!;
    const desktop = sent.find((s) => s.to === 'chrome')!;
    expect(desktop.body.alert).toBe(false);
    expect(desktop.headers.Topic).not.toBe(phone.headers.Topic);
  });

  test('Sounds today counts successful sounding deliveries once, across sources and devices', () => {
    const activity = new ActivityStore(store);
    const loud = new LoudLearner(store);
    try {
      const now = new Date(2026, 4, 14, 12).getTime();
      const record = (id: string, ok: boolean, sounds: boolean, at = now) => {
        const nid = activity.notification({ kind: 'message', messageId: id }, at)!;
        activity.sent(nid, { devices: 2, accepted: ok ? 2 : 1, to: [
          { id: 'desk', android: false, label: 'Desktop', sounds, ok },
          { id: 'mobile', android: true, label: 'Phone', sounds: sounds && ok, ok: true },
        ] });
      };
      record('yesterday', true, true, now - DAY);
      record('ntc_one', true, true);
      record('mml_two', true, true);
      record('burst', true, false);
      record('failed', false, true);
      expect(loud.view(now).soundsToday).toBe(2);
    } finally {
      loud.stop();
    }
  });

  test('desktop alert pushes use short TTL and per-conversation Topic; phones keep 24h TTL; keep/test omit them', async () => {
    await push.notify('Ann', 'are you around', 'cnv_topic', { lines: [{ author: 'Ann', key: 'k', body: 'are you around', ts: 100 }], tier: 'push' });
    const byTo = Object.fromEntries(sent.map((s) => [s.to, s]));
    for (const desk of ['chrome', 'firefox', 'safari', 'edge'] as const) {
      expect(byTo[desk].headers.TTL).toBe(String(DESKTOP_ALERT_TTL));
      expect(byTo[desk].headers.Topic).toMatch(/^c_[A-Za-z0-9_-]{16}$/);
    }
    for (const phone of ['app', 'phoneChrome'] as const) {
      expect(byTo[phone].headers.TTL).toBe('86400');
      expect(byTo[phone].headers.Topic).toBe(byTo.chrome.headers.Topic);
    }
    expect(byTo.chrome.headers.Topic).not.toBe('clear');

    // Keep (reminder) and test pushes keep the default 24h TTL and no collapsing topic.
    reset();
    await push.notify('Reminder', 'dentist', 'cnv_topic', { keep: true });
    for (const s of sent) {
      expect(s.headers.TTL).toBe('86400');
      expect(s.headers.Topic).toBeUndefined();
    }
    reset();
    await push.notify('Test', 'ping', 'cnv_topic', { test: true });
    for (const s of sent) {
      expect(s.headers.TTL).toBe('86400');
      expect(s.headers.Topic).toBeUndefined();
    }
  });
});

describe('one clear carries what may still wait at the push server', () => {
  test('a second clear within ten minutes carries the first, each with its own upTo; after that, only its own', async () => {
    const t = Date.now();
    alerted('cnv_1', 10, ['chrome'], t);
    alerted('cnv_2', 20, ['chrome'], t);
    alerted('cnv_3', 30, ['chrome'], t);
    await push.clearBrowsers([{ id: 'cnv_1', upTo: 10 }], t);
    await push.clearBrowsers([{ id: 'cnv_2', upTo: 25 }], t + 60_000);
    expect(clears('chrome').map((s) => s.body)).toEqual([
      { clear: 'cnv_1', upTo: 10, device: ids.chrome },
      { clear: 'cnv_2', upTo: 25, more: [{ clear: 'cnv_1', upTo: 10 }], device: ids.chrome },
    ]);
    reset();
    await push.clearBrowsers([{ id: 'cnv_3', upTo: 30 }], t + 60_000 + CLEAR_TTL * 1000 + 1);
    expect(clears('chrome').map((s) => s.body)).toEqual([{ clear: 'cnv_3', upTo: 30, device: ids.chrome }]);
  });

  test('reads in one round go in one push', async () => {
    alerted('cnv_1', 10, ['firefox']);
    alerted('cnv_2', 20, ['firefox']);
    await push.clearBrowsers([{ id: 'cnv_1', upTo: 10 }, { id: 'cnv_2', upTo: 20 }]);
    expect(clears('firefox').map((s) => s.body)).toEqual([{ clear: 'cnv_1', upTo: 10, more: [{ clear: 'cnv_2', upTo: 20 }], device: ids.firefox }]);
  });
});

describe('the caps', () => {
  test('Firefox allows fewer as its last visit gets older, and always keeps a point of its quota', () => {
    expect([0, 0.5, 1, 2, 3, 7, 10, 30].map(firefoxAllowance)).toEqual([8, 8, 7, 4, 2, 1, 0, 0]);
  });

  test('Chrome: one that closes the last notification there, two a day; six a day in all, free ones too', async () => {
    const t = Date.now();
    expect([CHROME_COSTLY_PER_DAY, CHROME_PER_DAY]).toEqual([2, 6]);
    // Each read closes the last notification there: costly. The third is held, and its notification stays.
    for (let i = 0; i < 3; i++) {
      alerted(`cnv_${i}`, i, ['chrome'], t + i * HOUR);
      await push.clearBrowsers([{ id: `cnv_${i}`, upTo: i }], t + i * HOUR + 1);
    }
    expect(clears('chrome').map((s) => s.body.clear)).toEqual(['cnv_0', 'cnv_1']);
    // So the next ones leave cnv_2 showing: free, although the day's two are spent; four of them, then the day's six
    // are spent too, free or not.
    reset();
    for (let i = 0; i < 5; i++) {
      alerted(`cnv_f${i}`, 1, ['chrome'], t + 2 * HOUR + i);
      await push.clearBrowsers([{ id: `cnv_f${i}`, upTo: 1 }], t + 2 * HOUR + i + 1);
    }
    expect(clears('chrome').map((s) => s.body.clear)).toEqual(['cnv_f0', 'cnv_f1', 'cnv_f2', 'cnv_f3']);
    // A day after the first: one goes again.
    reset();
    alerted('cnv_z', 1, ['chrome'], t + DAY + 1);
    await push.clearBrowsers([{ id: 'cnv_z', upTo: 1 }], t + DAY + 2);
    expect(clears('chrome').map((s) => s.body.clear)).toEqual(['cnv_z']);
  });

  test('Chrome: a notification sent hours ago no longer counts as still showing, though a clear may still close it', async () => {
    const t = Date.now();
    // Sent five hours ago: the system may have let it go, or "clear all" closed it, without a word to the hub.
    alerted('cnv_old', 1, ['chrome'], t - SHOWING_MS - HOUR);
    alerted('cnv_new', 1, ['chrome'], t);
    await push.clearBrowsers([{ id: 'cnv_new', upTo: 1 }], t + 1);
    // Sent three hours ago: still counted.
    alerted('cnv_mid', 1, ['chrome'], t - SHOWING_MS + HOUR);
    alerted('cnv_new2', 1, ['chrome'], t + 2);
    await push.clearBrowsers([{ id: 'cnv_new2', upTo: 1 }], t + 3);
    expect((store.db.query('SELECT free FROM push_clear WHERE sub_id = ? ORDER BY at').all(ids.chrome) as { free: number }[]).map((r) => r.free)).toEqual([0, 1]);
    // And the old one is still closed by its own read, within three days.
    reset();
    await push.clearBrowsers([{ id: 'cnv_old', upTo: 1 }], t + 4);
    expect(clears('chrome').map((s) => s.body.clear)).toEqual(['cnv_old']);
  });

  test('Firefox: every clear counts, free or not, at most eight since a push reached it while its page was in use', async () => {
    const t = Date.now();
    store.db.query('UPDATE push_subscription SET created_at = ?, refilled_at = NULL WHERE id = ?').run(t - 30 * DAY, ids.firefox);
    const refilled = () => row('firefox').refilled_at as number | null;
    // Registered a month ago, and a push since only while no page of it was open: no allowance left.
    stay('firefox', 'dev_ff', 'v0', t - 2 * DAY, t - 2 * DAY + 60_000, 1);
    await push.notify('Ann', 'hi', 'cnv_old', { lines: [{ author: 'Ann', key: 'k', body: 'hi', ts: 1 }] });
    expect(refilled()).toBeNull();
    await push.clearBrowsers([{ id: 'cnv_old', upTo: 1 }], t + 1);
    expect(clears('firefox')).toEqual([]);
    // A push while its page is in use: a tab of the site is open, so Firefox sets the quota back to 16. Chrome's stays
    // as it was, whatever its page does.
    stay('firefox', 'dev_ff', 'v1', t - 60_000, Date.now(), 0);
    stay('chrome', 'dev_ch', 'v2', t - 60_000, Date.now(), 0);
    await push.notify('Ann', 'there?', 'cnv_keep', { lines: [{ author: 'Ann', key: 'k', body: 'there?', ts: 1 }] });
    expect(refilled()).toBeGreaterThanOrEqual(t);
    expect(row('chrome').refilled_at).toBeNull();
    // The stay ends; always another one showing: still at most eight.
    store.db.query('UPDATE visit SET closed = 1 WHERE id = ?').run('v1');
    const from = refilled()!;
    for (let i = 0; i < 10; i++) {
      alerted(`cnv_${i}`, 1, ['firefox'], from + i);
      await push.clearBrowsers([{ id: `cnv_${i}`, upTo: 1 }], from + 1000 + i);
    }
    expect(clears('firefox').length).toBe(8);
    // A stay with no push in it (a tab restored with the session, which Firefox's history does not hold) starts
    // nothing again.
    reset();
    stay('firefox', 'dev_ff', 'v3', from + HOUR, from + HOUR + 60_000, 1);
    for (let i = 10; i < 13; i++) {
      alerted(`cnv_${i}`, 1, ['firefox'], from + 2 * HOUR);
      await push.clearBrowsers([{ id: `cnv_${i}`, upTo: 1 }], from + 2 * HOUR + i);
    }
    expect(clears('firefox')).toEqual([]);
    // A refill three days old allows only two.
    store.db.query('UPDATE push_subscription SET refilled_at = ? WHERE id = ?').run(from + 3 * HOUR, ids.firefox);
    for (let i = 20; i < 30; i++) {
      alerted(`cnv_${i}`, 1, ['firefox'], from + 3 * DAY + 3 * HOUR);
      await push.clearBrowsers([{ id: `cnv_${i}`, upTo: 1 }], from + 3 * DAY + 3 * HOUR + i);
    }
    expect(clears('firefox').length).toBe(firefoxAllowance(3));
  });

  test('Firefox: none before the first refill, however new the registration', async () => {
    // Made a minute ago, perhaps in a tab restored with the session: the first push sets the quota by the last visit
    // in Firefox's history, which may be days old.
    const t = Date.now();
    store.db.query('UPDATE push_subscription SET created_at = ?, refilled_at = NULL WHERE id = ?').run(t - 60_000, ids.firefox);
    alerted('cnv_new', 1, ['firefox', 'chrome'], t);
    await push.clearBrowsers([{ id: 'cnv_new', upTo: 1 }], t + 1);
    expect(clears().map((s) => s.to)).toEqual(['chrome']);
    // A push while its page is in use: now it may.
    stay('firefox', 'dev_ff', 'v1', t - 60_000, Date.now(), 0);
    await push.notify('Ann', 'there?', 'cnv_new2', { lines: [{ author: 'Ann', key: 'k', body: 'there?', ts: 2 }] });
    store.db.query('UPDATE visit SET closed = 1 WHERE id = ?').run('v1');
    reset();
    await push.clearBrowsers([{ id: 'cnv_new2', upTo: 2 }], Date.now() + 1);
    expect(clears('firefox').map((s) => s.body.clear)).toEqual(['cnv_new2']);
  });

  test('pre-burst databases gain both clocks without treating a visible high tier as a sound', () => {
    store.db.exec(`ALTER TABLE active_notification DROP COLUMN phone_sound_at;
      ALTER TABLE active_notification DROP COLUMN desk_sound_at;
      INSERT INTO active_notification (target_id, tag, ts, at, top) VALUES ('', 'room', 1, 2, 'push')`);
    store.db.close();
    store = new Store(join(dir, 'hub.sqlite'), () => null);
    expect(store.one("SELECT phone_sound_at, desk_sound_at, top FROM active_notification WHERE tag = 'room'"))
      .toEqual({ phone_sound_at: null, desk_sound_at: null, top: 'push' });
  });

  test('an older database gets the refill column and the index that finds a device\'s latest stay', () => {
    // As it was before them.
    store.db.exec('DROP INDEX visit_device; ALTER TABLE push_subscription DROP COLUMN refilled_at');
    store.db.close();
    store = new Store(join(dir, 'hub.sqlite'), () => null);
    push = new PushService(store, generateVapidKeys(), 's');
    expect((store.db.query('PRAGMA table_info(push_subscription)').all() as { name: string }[]).map((c) => c.name)).toContain('refilled_at');
    expect((store.db.query('SELECT COUNT(*) AS n FROM push_subscription').get() as { n: number }).n).toBe(Object.keys(ENDPOINTS).length);
    const plan = store.db.query('EXPLAIN QUERY PLAN SELECT start_at AS start, end_at AS end, closed FROM visit WHERE device = ? ORDER BY start_at DESC LIMIT 1').all('dev_x') as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' ')).toContain('visit_device');
  });

  test('what was sent is forgotten after three days, and so is the notification it showed', async () => {
    const t = Date.now();
    alerted('cnv_1', 1, ['chrome'], t);
    await push.clearBrowsers([], t + FORGET_MS + 1);
    await push.clearBrowsers([{ id: 'cnv_1', upTo: 1 }], t + FORGET_MS + 2);
    expect(clears('chrome')).toEqual([]);
    expect((store.db.query(`SELECT COUNT(*) AS n FROM active_notification WHERE target_id != ''`).get() as { n: number }).n).toBe(0);
  });

  test('an older database migrates push_shown and recent Android deliveries into active_notification', () => {
    const t = Date.now();
    // Simulate a pre-migration database with push_shown and a recent Android notification_device row.
    const sg = store.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'mig_dm', shape: 'direct', participants: ['ann'] } });
    store.ingest(sg, { t: 'message', message: { nativeId: 'mig_m1', conversation: 'mig_dm', author: 'ann', ts: t - 5000, body: 'hey' }, live: true });
    const cid = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'mig_dm'`)!.id;
    const mid = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'mig_m1'`)!.id;
    store.db.query(`INSERT INTO notification (id, kind, message_id, conversation_id, sent_at) VALUES ('nid_mig', 'message', ?, ?, ?)`).run(mid, cid, t - 4000);
    store.db.query(`INSERT INTO notification_device (notification_id, device, label, android, sounds, ok) VALUES ('nid_mig', ?, 'Android app', 1, 1, 1)`).run(ids.app);
    store.db.exec(`
      DROP TABLE active_notification;
      CREATE TABLE push_shown (sub_id TEXT NOT NULL, tag TEXT NOT NULL, ts INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (sub_id, tag)) WITHOUT ROWID;
    `);
    store.db.query('INSERT INTO push_shown (sub_id, tag, ts, at) VALUES (?, ?, ?, ?)').run(ids.chrome, 'cnv_old_desk', 777, t - 3000);
    store.db.close();
    store = new Store(join(dir, 'hub.sqlite'), () => null);
    push = new PushService(store, generateVapidKeys(), 's');
    expect(store.db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'push_shown'`).get()).toBeNull();
    expect(shownRow('chrome', 'cnv_old_desk')).toEqual({ ts: 777 });
    expect(shownRow('app', cid)).toEqual({ ts: t - 5000 });
  });
});

test('a round: open pages hear `cleared` once, the app and the browsers get their clears', async () => {
  const delivery = new Delivery(store, new Triage(store));
  let sg = store.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
  store.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
  sg = store.accounts().find((a) => a.id === sg.id)!;
  store.ingest(sg, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
  store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['ann'] } });
  const ts = Date.now() - 1000;
  store.ingest(sg, { t: 'message', message: { nativeId: 'm1', conversation: 'dm', author: 'ann', ts, body: 'are you coming' }, live: true });
  const cid = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'dm'`)!.id;
  const mid = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm1'`)!.id;
  store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'rules', ?)`).run(mid, ts);
  const grouped = delivery.plan(cid, mid, 'push', false)!;
  await push.notify('Ann', 'are you coming', cid, { ...grouped, tier: 'push' });
  reset();

  const live: P.ClientEvent[] = [];
  const failed: unknown[] = [];
  const round = () => clearRead({ delivery, push, live: (ev) => void live.push(ev), failed: (e) => void failed.push(e) });
  await round();
  expect(live).toEqual([]);
  store.markRead(cid, Date.now());
  await round();
  expect(live).toEqual([{ t: 'cleared', reads: [{ id: cid, upTo: ts }] }]);
  expect(clears().map((s) => [s.to, s.body.clear, s.body.upTo]).sort()).toEqual([
    ['app', cid, ts],
    ['chrome', cid, ts],
    ['firefox', cid, ts],
  ]);
  expect(failed).toEqual([]);
  // Once: the next round has nothing.
  await round();
  expect(live.length).toBe(1);
});

describe('clear-vs-show races on the hub', () => {
  test('a muted unlinked registration stays excluded when it rotates during avatar warming', async () => {
    const triage = new Triage(store);
    const devices = new Devices(store, triage);
    const account = store.createAccount({ network: 'matrix', label: 'Test', color: '#000', adapter: 'matrix' });
    store.ingest(account, { t: 'conversation', conversation: { nativeId: 'muted', shape: 'group' } });
    const cid = store.one<{ id: string }>("SELECT id FROM conversation WHERE native_id = 'muted'")!.id;
    const old = row('app');
    store.db.query("INSERT INTO device_rule VALUES (?, 'conversation', ?, 'none')").run(old.id, cid);
    const warm = Promise.withResolvers<void>();
    const notifier = new Notifier({
      store, push, devices, activity: new ActivityStore(store), delivery: new Delivery(store, triage),
      server: { notify() {}, warm: () => warm.promise, watched: () => false },
    });
    const targets: string[] = [];
    push.transport = (async (url: string) => {
      targets.push(url);
      return new Response('', { status: 201 });
    }) as unknown as typeof fetch;
    expect(notifier.message('Room', 'Update', cid, 'trigger', [], {}, 'message', 'push')).toBe(true);
    const endpoint = old.endpoint + '-renewed';
    const id = push.subscribe({ endpoint, p256dh: old.p256dh, auth: old.auth }, 'Mobile', true, old.endpoint)!;
    expect(devices.quietOn(cid, false)).toEqual([id]);
    warm.resolve();
    await notifier.last;
    expect(targets).toContain(ENDPOINTS.chrome[0]);
    expect(targets).not.toContain(endpoint);
  });

  test('a relay acknowledgement follows rotations to the live clear target and cannot revive a removed registration', async () => {
    const old = row('app');
    const renew = (endpoint: string, previous: string, clears = false) =>
      push.subscribe({ endpoint, p256dh: old.p256dh, auth: old.auth }, 'Mobile', clears, previous)!;
    store.db.query('UPDATE push_subscription SET clears = 0 WHERE id = ?').run(old.id);
    const first = old.endpoint + '-first';
    const next = old.endpoint + '-next';
    const upgraded = renew(first, old.endpoint, true);
    expect(store.one('SELECT clears FROM push_subscription WHERE id = ?', upgraded)).toEqual({ clears: 1 });
    const transport = push.transport;
    const sentTo: string[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    push.transport = (async (url: string, init: RequestInit) => {
      sentTo.push(url);
      if (url === first) {
        started.resolve();
        await release.promise;
      }
      return transport(ENDPOINTS.app[0], init);
    }) as unknown as typeof fetch;
    const skip = Object.values(ids).filter((id) => id !== old.id);
    const pending = push.notify('Room', 'Update', 'room', { ts: 10 }, skip);
    await started.promise;
    const middle = renew(next, first);
    const live = renew(next + '-live', next);
    release.resolve();
    expect((await pending).accepted).toBe(1);
    const tracked = () => store.raw("SELECT target_id FROM active_notification WHERE tag = 'room'");
    expect(tracked()).toEqual([{ target_id: live }]);
    expect(store.one('SELECT id FROM push_subscription WHERE id = ?', middle)).toBeNull();
    await push.clear('room', 10);
    expect(sentTo).toEqual([first, next + '-live']);
    expect(clears('app').map((s) => s.body)).toEqual([{ clear: 'room', upTo: 10, device: live }]);
    expect(tracked()).toEqual([]);

    push.transport = (async () => {
      push.remove({ id: live });
      return new Response('', { status: 201 });
    }) as unknown as typeof fetch;
    expect((await push.notify('Room', 'Update', 'room', { ts: 20 }, skip)).accepted).toBe(1);
    expect(tracked()).toEqual([]);
  });

  test('a delayed dismissal of an earlier notification leaves the newer one tracked', () => {
    const activity = new ActivityStore(store);
    const older = activity.notification({ kind: 'message', conversationId: 'room', messageId: 'old' })!;
    activity.composed(older, { title: 'Room', body: 'First', computerInUse: false, look: { tier: 'quiet', lines: [{ author: 'Peer', body: 'First', ts: 10 }] } });
    alerted('room', 20, ['chrome']);
    push.browsers.noted({ event: 'dismissed', conversationId: 'room', device: ids.chrome, notificationId: older });
    expect(shownRow('chrome', 'room')).toEqual({ ts: 20 });

    // A delayed suppression for a silent Show sharing an equal display timestamp must not retire a later Sound.
    const showB = activity.notification({ kind: 'message', conversationId: 'room', messageId: 'msg-b' })!;
    activity.composed(showB, { title: 'Room', body: 'Second', computerInUse: false, look: { tier: 'quiet', lines: [{ author: 'Peer', body: 'Second', ts: 20 }] } });
    store.db.query('UPDATE notification SET alert = 0 WHERE id = ?').run(showB);
    const soundA = activity.notification({ kind: 'message', conversationId: 'room', messageId: 'msg-a' })!;
    activity.composed(soundA, { title: 'Room', body: 'First', computerInUse: false, look: { tier: 'push', lines: [{ author: 'Peer', body: 'First', ts: 10 }, { author: 'Peer', body: 'Second', ts: 20 }] } });
    store.db.query('UPDATE notification SET alert = 1 WHERE id = ?').run(soundA);
    push.browsers.noted({ event: 'suppressed', conversationId: 'room', device: ids.chrome, notificationId: showB });
    expect(shownRow('chrome', 'room')).toEqual({ ts: 20 });

    // A keep: true reminder must not retire a newer tracked message row either.
    const reminder = activity.notification({ kind: 'message', conversationId: 'room', messageId: 'rem' })!;
    activity.composed(reminder, { title: 'Room', body: 'Remind', computerInUse: false, look: { tier: 'push', keep: true, lines: [{ author: 'Peer', body: 'Remind', ts: 5 }] } });
    push.browsers.noted({ event: 'dismissed', conversationId: 'room', device: ids.chrome, notificationId: reminder });
    expect(shownRow('chrome', 'room')).toEqual({ ts: 20 });

    // A visit linked to an older notification passes its ids so a newer row stays tracked.
    activity.noted = (w) => push.browsers.noted(w);
    activity.visits([{ id: 'v-old', device: ids.chrome, at: 30, start: 25, end: 30, conversationId: 'room', pushId: older } as any]);
    expect(shownRow('chrome', 'room')).toEqual({ ts: 20 });
  });

  test('a rejected older push and its activity leave the visible row eligible for a read clear', async () => {
    const activity = new ActivityStore(store);
    activity.noted = (w) => push.browsers.noted(w);
    const tag = 'ordered';
    const showing: { tag: string; data: { ts: number } }[] = [];
    const client = worker({ showing, fetch: async (url, init) => {
      if (url === '/api/activity/notifications') activity.events(JSON.parse(init.body).events);
      return Response.json({ ok: true });
    } });
    const send = async (ts: number) => {
      const nid = activity.notification({ kind: 'message', conversationId: tag, messageId: 'line-' + ts })!;
      activity.composed(nid, { title: 'Room', body: 'Update', computerInUse: false, look: { tier: 'push', lines: [{ author: 'Peer', body: 'Update', ts }] } });
      await push.notify('Room', 'Update', tag, { tier: 'push', nid, ts });
      const payload = sent.find((s) => s.to === 'chrome' && s.body.nid === nid)!.body;
      await client.push(payload);
      return nid;
    };
    const newer = await send(200);
    showing.push({ tag, data: client.shown[0].o.data });
    const older = await send(100);
    expect(client.shown[1].o).toMatchObject({ tag: 'dither:suppressed:ordered', silent: true });
    expect(store.one('SELECT event FROM notification_event WHERE notification_id = ?', older)).toEqual({ event: 'delivered' });
    expect(shownRow('chrome', tag)).toEqual({ ts: 200 });
    // A legacy worker can still report suppression. The hub checks the timestamp of its composed lines.
    activity.events([{ id: older, device: ids.chrome, event: 'suppressed' }]);
    expect(shownRow('chrome', tag)).toEqual({ ts: 200 });
    await push.clearBrowsers([{ id: tag, upTo: 200 }]);
    expect(clears('chrome').map((s) => s.body.clear)).toEqual([tag]);
    activity.events([{ id: newer, device: ids.app, event: 'suppressed' }]);
    expect(shownRow('app', tag)).toBeNull();
  });

  test('a late `shown` report from an Android device for an already-read chat triggers a targeted catch-up clear once', async () => {
    const delivery = new Delivery(store, new Triage(store));
    const activity = new ActivityStore(store);
    const failed: unknown[] = [];
    const pendingClears: Promise<boolean>[] = [];
    activity.noted = (w) => {
      push.browsers.noted(w);
      pendingClears.push(clearLateShown({ store, delivery, push, failed: (e) => void failed.push(e) }, w));
    };

    let sg = store.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
    store.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
    sg = store.accounts().find((a) => a.id === sg.id)!;
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm_late', shape: 'direct', participants: ['ann'] } });
    const ts = Date.now() - 2000;
    store.ingest(sg, { t: 'message', message: { nativeId: 'm_late', conversation: 'dm_late', author: 'ann', ts, body: 'are you there' }, live: true });
    const cid = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'dm_late'`)!.id;
    const mid = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm_late'`)!.id;
    store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'quiet', '[]', 'rules', ?)`).run(mid, ts);
    const nid = activity.notification({ kind: 'message', messageId: mid, conversationId: cid })!;

    // Chat is read before the phone reports `shown` (e.g. earlier clear lost a race on a sleeping phone).
    store.markRead(cid, ts + 500);
    reset();
    activity.events([{ id: nid, device: ids.app, event: 'shown', at: Date.now() }]);
    await Promise.all(pendingClears);
    expect(clears('app').map((s) => s.body)).toEqual([{ clear: cid, upTo: ts, device: ids.app }]);
    expect(clears('chrome')).toEqual([]);
    expect(failed).toEqual([]);

    // A duplicate `shown` event is ignored by INSERT OR IGNORE and never re-sends.
    reset();
    pendingClears.length = 0;
    activity.events([{ id: nid, device: ids.app, event: 'shown', at: Date.now() }]);
    await Promise.all(pendingClears);
    expect(clears()).toEqual([]);

    // A held/keep notification never triggers a catch-up clear.
    const heldNid = activity.notification({ kind: 'held', messageId: mid, conversationId: cid })!;
    reset();
    pendingClears.length = 0;
    activity.events([{ id: heldNid, device: ids.app, event: 'shown', at: Date.now() }]);
    await Promise.all(pendingClears);
    expect(clears()).toEqual([]);

    // An unread conversation never triggers a catch-up clear on `shown`.
    store.ingest(sg, { t: 'message', message: { nativeId: 'm_unread', conversation: 'dm_late', author: 'ann', ts: ts + 1000, body: 'new one' }, live: true });
    const mid2 = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm_unread'`)!.id;
    const nid2 = activity.notification({ kind: 'message', messageId: mid2, conversationId: cid })!;
    reset();
    pendingClears.length = 0;
    activity.events([{ id: nid2, device: ids.app, event: 'shown', at: Date.now() }]);
    await Promise.all(pendingClears);
    expect(clears()).toEqual([]);

    // Mail/notice notifications whose message id is not in `message` fall back to `notification.look` lines.
    const mailTriage = new Triage(store);
    mailTriage.inbox.register({ id: 'mail', readTs: (id) => (id === 'mth_late' ? ts + 100 : null) });
    const mailDelivery = new Delivery(store, mailTriage);
    const mailNid = activity.notification({ kind: 'message', messageId: 'mml_late', conversationId: 'mth_late' })!;
    activity.composed(mailNid, { title: 'Subject', body: 'hi', look: { tier: 'quiet', lines: [{ author: 'Ann', body: 'hi', ts }] }, computerInUse: false });
    reset();
    const ok = await clearLateShown({ store, delivery: mailDelivery, push, failed: (e) => void failed.push(e) }, { event: 'shown', notificationId: mailNid, conversationId: 'mth_late', messageId: 'mml_late', kind: 'message', device: ids.app });
    expect(ok).toBe(true);
    expect(clears('app').map((s) => s.body)).toEqual([{ clear: 'mth_late', upTo: ts, device: ids.app }]);
  });

  test('Notifier skips push if the chat is read during warm(), and clears immediately if read while push.notify() is in flight', async () => {
    const delivery = new Delivery(store, new Triage(store));
    let sg = store.createAccount({ network: 'signal', label: 'phone', color: '#000', adapter: 'signal' });
    store.ingest(sg, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
    sg = store.accounts().find((a) => a.id === sg.id)!;
    store.ingest(sg, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann', contact: true } });
    store.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm_race', shape: 'direct', participants: ['ann'] } });
    const cid = store.one<{ id: string }>(`SELECT id FROM conversation WHERE native_id = 'dm_race'`)!.id;

    // 1. Read while server.warm() is awaiting -> push.notify() is skipped entirely.
    const ts1 = Date.now() - 1000;
    store.ingest(sg, { t: 'message', message: { nativeId: 'm_warm', conversation: 'dm_race', author: 'ann', ts: ts1, body: 'hello' }, live: true });
    const mid1 = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm_warm'`)!.id;
    store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'rules', ?)`).run(mid1, ts1);
    const warmGate = Promise.withResolvers<void>();
    const warmStarted = Promise.withResolvers<void>();
    const skips: { messageId: string; conversationId: string; why: string }[] = [];
    const notifier = new Notifier({
      store,
      push,
      delivery,
      activity: { notification: () => null, sent: () => {}, skipped: (s) => void skips.push(s) },
      devices: { addressed: () => false, quietOn: () => [] },
      server: { notify: () => {}, warm: async () => (warmStarted.resolve(), await warmGate.promise), watched: () => false },
    });
    reset();
    expect(notifier.message('Ann', 'hello', cid, mid1, ['why'], {}, 'message', 'push')).toBe(true);
    await warmStarted.promise;
    store.markRead(cid, ts1);
    warmGate.resolve();
    await notifier.last;
    expect(sent).toEqual([]);
    expect(skips).toEqual([{ messageId: mid1, conversationId: cid, why: 'read' }]);

    // 2. Read + clearRead() while push.notify() is awaiting the push relay -> post-notify check immediately sends clear.
    const ts2 = ts1 + 500;
    store.ingest(sg, { t: 'message', message: { nativeId: 'm_flight', conversation: 'dm_race', author: 'ann', ts: ts2, body: 'again' }, live: true });
    const mid2 = store.one<{ id: string }>(`SELECT id FROM message WHERE native_id = 'm_flight'`)!.id;
    store.db.query(`INSERT OR REPLACE INTO triage (message_id, decision, reasons, decided_by, created_at) VALUES (?, 'push', '[]', 'rules', ?)`).run(mid2, ts2);
    const realTransport = push.transport;
    const relayHit = Promise.withResolvers<void>();
    const relayRelease = Promise.withResolvers<void>();
    let holdOnce = true;
    push.transport = (async (url: string, init: RequestInit) => {
      if (holdOnce && url === ENDPOINTS.app[0]) {
        holdOnce = false;
        relayHit.resolve();
        await relayRelease.promise;
      }
      return realTransport(url, init);
    }) as unknown as typeof fetch;
    const notifier2 = new Notifier({
      store,
      push,
      delivery,
      activity: { notification: () => null, sent: () => {}, skipped: () => {} },
      devices: { addressed: () => false, quietOn: () => [] },
      server: { notify: () => {}, warm: async () => {}, watched: () => false },
    });
    reset();
    expect(notifier2.message('Ann', 'again', cid, mid2, ['why'], {}, 'message', 'push')).toBe(true);
    await relayHit.promise;
    // Mark read and run clearRead() BEFORE the app relay responds: delivery.showing is emptied while app has no row yet.
    store.markRead(cid, ts2);
    await clearRead({ delivery, push, live: () => {}, failed: () => {} });
    expect(clears('app')).toEqual([]);
    // Now the push relay answers: Notifier immediately clears the newly recorded active_notification row.
    relayRelease.resolve();
    await notifier2.last;
    expect(clears('app').map((s) => s.body)).toEqual([{ clear: cid, upTo: ts2, device: ids.app }]);
    expect(shownRow('app', cid)).toBeNull();
  });
});

test('refreshes reach only active, opted-in Android rows and never replace an outstanding alert', async () => {
  const tag = 'cnv_chat';
  const now = Date.now();
  const devices = new Devices(store, new Triage(store));
  const refresh = (quiet: string[] = [], read = 0) => push.refresh(tag, 11, { alert: false }, quiet, now, read);
  alerted(tag, 10, ['app', 'chrome', 'phoneChrome'], now);
  expect(await refresh()).toBe(false);
  devices.hello('phone', 'Android app', ENDPOINTS.app[0], now, true, true);
  expect(await refresh(['phone'])).toBe(false);
  expect(await refresh([], 10)).toBe(false);
  expect(await refresh()).toBe(true);
  expect(sent.map(s => s.to)).toEqual(['app']);
  expect(sent[0].headers).toMatchObject({ Urgency: 'normal', TTL: '60' });
  expect(sent[0].headers.Topic).toStartWith('r_');
  expect(sent[0].body).toEqual({ alert: false, refreshOf: 10 });
  push.browsers.noted({ device: 'phone', event: 'dismissed', conversationId: tag });
  expect(await refresh()).toBe(false);
  alerted(tag, 10, ['app'], now);
  devices.hello('phone', 'Android app', ENDPOINTS.app[0], now, true);
  expect(await refresh()).toBe(false);
});

test('durable reads batch eligible browser clears while Android retries only its own failed clear', async () => {
  const triage = new Triage(store);
  const delivery = new Delivery(store, triage);
  const devices = new Devices(store, triage);
  let now = Date.now();
  const server = { warm: async () => {}, watched: () => false, watchedOnPhone: () => false, replyFields: () => ({}) };
  const jobs = new NotifyQueue({ store, delivery, devices, push, activity: new ActivityStore(store), server, clock: { ...realClock, now: () => now }, onSound() {} });
  const acc = store.createAccount({ network: 'matrix', label: 'Test', color: '#000', adapter: 'matrix' });
  const read = (room: string) => {
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: room, shape: 'group' } });
    const [id] = store.ingest(acc, { t: 'message', live: true, message: { nativeId: room, conversation: room, author: 'peer', ts: now, body: 'Update' } });
    const tag = store.one<{ id: string }>('SELECT id FROM conversation WHERE native_id = ?', room)!.id;
    const plan = delivery.plan(tag, id, 'push', false, now)!;
    jobs.enqueue(tag, plan, [], null, null, {}, 'Room', 'Update');
    alerted(tag, now, ['app', 'chrome', 'firefox'], now);
    store.markRead(tag, now);
    jobs.read(tag);
    return tag;
  };
  const transport = push.transport;
  let refuse = true;
  push.transport = (async (url, init) => {
    if (String(url) === ENDPOINTS.app[0] && refuse) {
      refuse = false;
      return new Response('', { status: 502 });
    }
    return transport(url, init);
  }) as typeof fetch;
  try {
    const tags = [read('first'), read('second')];
    expect(store.raw('SELECT * FROM notify_job WHERE action = ?', 'send')).toBeEmpty();
    expect(store.raw('SELECT * FROM notify_job WHERE action = ?', 'clear')).toHaveLength(6);
    expect(store.dirty.extra.filter(e => e.t === 'cleared')).toHaveLength(2);
    // An older retry must not shorten the TTL of the new clear batched with it.
    store.db.query('UPDATE notify_job SET not_before = ?, expires_at = ? WHERE tag = ? AND device = ?')
      .run(now - 1, now + 1000, tags[0], ids.chrome);
    jobs.start();
    await jobs.wake();
    for (const browser of ['chrome', 'firefox'] as const) {
      expect(clears(browser)).toHaveLength(1);
      expect(clears(browser)[0].headers.TTL).toBe(String(CLEAR_TTL));
      const { clear, more, upTo } = clears(browser)[0].body;
      expect([clears(browser)[0].body.revision, more[0].revision]).toEqual([2, 2]);
      expect([clear, more[0].clear].sort()).toEqual([...tags].sort());
      expect(upTo).toBe(now);
    }
    expect(store.raw('SELECT * FROM push_clear')).toHaveLength(2);
    expect(store.raw('SELECT device, attempts FROM notify_job')).toEqual([{ device: ids.app, attempts: 1 }]);
    now += 1000;
    await jobs.wake();
    expect(clears('app')).toHaveLength(2);
    expect(clears('app').map(c => c.body.revision)).toEqual([2, 2]);
    expect(store.raw('SELECT * FROM notify_job')).toBeEmpty();
    // Exhaust Chrome's costly clears and remove the Firefox refill. Neither browser gets another clear.
    store.db.query("INSERT INTO push_clear VALUES (?, ?, 0, '[]')").run(ids.chrome, now);
    store.db.query('UPDATE push_subscription SET refilled_at = NULL WHERE id = ?').run(ids.firefox);
    read('last');
    await jobs.wake();
    expect(clears('chrome')).toHaveLength(1);
    expect(clears('firefox')).toHaveLength(1);
    expect(clears('app')).toHaveLength(3);
  } finally {
    jobs.stop();
  }
});

test('a carried browser clear cannot replace a newer read at an earlier timestamp', async () => {
  const now = Date.now();
  const r = store.one('SELECT * FROM push_subscription WHERE id = ?', ids.chrome)!;
  push.browsers.shown(r, 'thread', 12, now, 1);
  await push.clearBatch(r, [{ id: 'thread', upTo: 12, revision: 2 }], now, CLEAR_TTL);
  push.browsers.shown(r, 'thread', 11, now, 3);
  await push.clearBatch(r, [{ id: 'thread', upTo: 11, revision: 4 }], now, CLEAR_TTL);
  expect(clears('chrome')[1].body).toMatchObject({ clear: 'thread', upTo: 11, revision: 4 });
});

test('an uncertain browser send cannot make another clear free or undo a newer delivery', () => {
  const now = Date.now();
  const r = store.one('SELECT * FROM push_subscription WHERE id = ?', ids.chrome)!;
  push.browsers.shown(r, 'first', 10, now, 1);
  const undo = push.browsers.dispatch(r, 'next', 10, now, 1)!;
  expect(push.browsers.plan(r, [{ id: 'first', upTo: 10 }], now)?.free).toBe(false);
  push.browsers.shown(r, 'next', 10, now, 3);
  undo(ids.chrome);
  push.browsers.forget(ids.chrome, [{ id: 'next', upTo: 10, revision: 2 }]);
  expect(store.one('SELECT revision FROM active_notification WHERE tag = ?', 'next')).toEqual({ revision: 3 });
});
