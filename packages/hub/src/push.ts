/** Which devices get Web Push, which push servers the hub may send to, and keeping both honest. */
import { createHash } from 'node:crypto';
import type { SentTo } from './activity.ts';
import type * as P from '@dither-chat/protocol';
import { BrowserClears, CLEAR_TOPIC, CLEAR_TTL, DESKTOP_ALERT_TTL } from './clears.ts';
import { CONVERSATION_EVERY, FORGET_MS, PHONE, type Read } from './delivery.ts';
import { sendToAddress } from './fetchsafe.ts';
import type { Store } from './store.ts';
import { DEFAULT_SERVERS, extraRelays, fingerprint, isBrowserRelay, pushPayload, resolvesPrivate, sendPush, serverOrigin, type PushTarget, type VapidKeys } from './webpush.ts';

type Row = Record<string, any>;

/**
 * A device that keeps failing this many times in a row, with nothing delivered for STALE_MS, is forgotten even if
 * its server never says "gone". A single day of retries cannot retire a registration.
 */
const MAX_FAILURES = 20;
const FAILURE_SPAN = 24 * 3_600_000;
const STALE_MS = 7 * 86_400_000;
/** A refused registration waits this long for the owner to allow its server. */
const PENDING_MS = 60 * 60_000;
const MAX_PENDING = 20;

interface Approved {
  origin: string;
  addedAt: number;
  /** The owner confirmed it is on a private address (a tailnet ntfy, say). Without this, one is refused at send time. */
  private?: boolean;
}

/** Kept in meta as `push_servers`. `off` holds defaults the owner turned off. */
interface ServerState {
  approved: Approved[];
  off: string[];
}

type Source = 'browser' | 'default' | 'environment' | 'approved';

interface Pending {
  target: PushTarget;
  label: string;
  origin: string;
  at: number;
  clears: boolean;
  oldEndpoint?: string;
}

function relayName(endpoint: string): string {
  const h = new URL(endpoint).hostname;
  if (!isBrowserRelay(endpoint)) return h;
  if (h.includes('google')) return 'Google';
  if (h.includes('apple')) return 'Apple';
  if (h.includes('mozilla')) return 'Mozilla';
  if (h.includes('windows')) return 'Microsoft';
  return h;
}

const originOf = (endpoint: string) => {
  try {
    const u = new URL(endpoint);
    return u.username || u.password ? null : u.origin;
  } catch {
    return null;
  }
};

/**
 * ntfy refuses UnifiedPush messages for a topic no phone has listened on lately (507, code 50701). It happens right
 * after registering, before the ntfy app has connected, and whenever the app cannot run: never opened since install,
 * or stopped by battery optimisation.
 */
/** Separate RFC 8030 topics keep a delayed silent update from replacing an offline Sound in either send order. */
const convTopic = (tag: string, sounds: boolean) => `${sounds ? 'c' : 'q'}_${createHash('sha256').update(tag).digest('base64url').slice(0, 16)}`;

export function phone(r: Row): boolean {
  return r.clears === 1 || PHONE.test(r.label ?? '');
}

export interface RelayResult {
  ok: boolean;
  error?: string;
  code?: string;
  permanent?: boolean;
  replaced?: boolean;
  uncertain?: boolean;
}

/** Where a tap on an ntfy topic message opens, as a hash: a request under Requests, a notice under Notices, a reminder in the calendar. */
function clickHash(extra: Record<string, unknown>): string | undefined {
  if (typeof extra.requestId === 'string') return `#/requests/${extra.requestId}`;
  if (typeof extra.noticeId === 'string') return `#/notices/${extra.noticeId}`;
  const cal = extra.calendar as { open?: unknown } | undefined;
  if (cal && typeof cal.open === 'string') return `#/calendar/${cal.open.replace(/^#\/?/, '')}`;
  return undefined;
}

const NO_SUBSCRIBER = /\b50701\b|without previously active subscriber/;

/** What a push server said, short enough for Settings. */
function explain(status: number, detail: string): string {
  if (status === 507 && NO_SUBSCRIBER.test(detail)) return 'ntfy has no phone listening on this topic yet. Open the ntfy app once and let it run in the background (App info → App battery usage → Unrestricted); ntfy only takes pushes while the phone is connected.';
  const why = status === 401 || status === 403 ? 'it refused the hub' : status === 413 ? 'the message was too large' : status === 429 ? 'too many pushes, it is rate limiting' : status >= 500 ? 'it had an error' : '';
  const said = detail.replace(/\s+/g, ' ').trim().slice(0, 160);
  return `The push server answered ${status}${why ? `: ${why}` : ''}${said ? ` (${said})` : ''}`;
}

export class PushService {
  private relays: string[];
  private pending = new Map<string, Pending>();
  // Track only outstanding requests. Each successful renewal moves their clear bookkeeping to the new id.
  private readonly inFlight = new Set<{ id: string }>();
  /** Tests swap these for a local endpoint; real use never does. */
  allow: (endpoint: string) => boolean = (e) => this.source(e) !== null;
  transport: typeof fetch = fetch;
  lookup?: (host: string) => Promise<string[]>;
  /** The old plain-text ntfy topic (DITHER_NTFY_URL), still sent to when set. */
  topic: { url: string; token?: string; click?: string; lastOkAt: number | null; lastError: string | null } | null;
  /** What each desktop browser was sent, and the clears it may still take (clears.ts). */
  readonly browsers: BrowserClears;

  constructor(private store: Store, private keys: VapidKeys, private subject: string, env = process.env) {
    this.browsers = new BrowserClears(store.db);
    this.relays = extraRelays(env.DITHER_PUSH_RELAYS);
    this.topic = env.DITHER_NTFY_URL ? { url: env.DITHER_NTFY_URL, token: env.DITHER_NTFY_TOKEN, click: env.DITHER_PUBLIC_URL, lastOkAt: null, lastError: null } : null;
  }

  get publicKey() {
    return this.keys.publicKey;
  }

  // ---------------------------------------------------------------- servers

  private state(): ServerState {
    const r = this.store.db.query(`SELECT value FROM meta WHERE key = 'push_servers'`).get() as Row | null;
    const s = r ? (JSON.parse(r.value) as Partial<ServerState>) : {};
    return { approved: s.approved ?? [], off: s.off ?? [] };
  }

  private save(s: ServerState) {
    this.store.db.query(`INSERT INTO meta (key, value) VALUES ('push_servers', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(s));
  }

  /** Why the hub may send to this endpoint, or null if it may not. */
  source(endpoint: string): Source | null {
    if (isBrowserRelay(endpoint)) return 'browser';
    const origin = originOf(endpoint);
    if (!origin) return null;
    if (this.relays.includes(origin)) return 'environment';
    const s = this.state();
    if (s.approved.some((a) => a.origin === origin)) return 'approved';
    if (DEFAULT_SERVERS.includes(origin) && !s.off.includes(origin)) return 'default';
    return null;
  }

  servers(): P.PushServerView[] {
    const s = this.state();
    const count = new Map<string, number>();
    for (const r of this.store.db.query('SELECT endpoint FROM push_subscription').all() as Row[]) {
      const o = originOf(r.endpoint);
      if (o) count.set(o, (count.get(o) ?? 0) + 1);
    }
    const view = (origin: string, source: P.PushServerView['source'], extra: Partial<P.PushServerView> = {}): P.PushServerView => ({ origin, source, private: false, addedAt: null, off: false, devices: count.get(origin) ?? 0, ...extra });
    return [
      ...DEFAULT_SERVERS.map((o) => view(o, 'default', { off: s.off.includes(o) })),
      ...this.relays.filter((o) => !DEFAULT_SERVERS.includes(o)).map((o) => view(o, 'environment')),
      ...s.approved.filter((a) => !DEFAULT_SERVERS.includes(a.origin) && !this.relays.includes(a.origin)).map((a) => view(a.origin, 'approved', { private: !!a.private, addedAt: a.addedAt })),
    ];
  }

  /**
   * The owner allows a push server, from the app. `typed` says the address was typed out in Settings, which is the
   * only way to allow plain http. An address that is not on the public internet needs `allowPrivate`, so the first
   * answer for one is a question.
   */
  async approve(input: string, opts: { typed?: boolean; allowPrivate?: boolean } = {}): Promise<{ ok: true; origin: string; registered: number } | { ok: false; error: string; confirm?: 'private'; origin?: string; addresses?: string[] }> {
    const parsed = serverOrigin(input, opts.typed);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const { origin } = parsed;
    const u = new URL(origin);
    if (u.protocol === 'http:' && !opts.typed) return { ok: false, origin, error: `${origin} is plain http. If it is on your own network, type it under Push servers to allow it.` };
    if (isBrowserRelay(`${origin}/`)) return { ok: true, origin, registered: this.finish(origin) };
    const where = await resolvesPrivate(u.hostname, this.lookup);
    if (where.private && !opts.allowPrivate) {
      const at = where.addresses.length ? `is at ${where.addresses.join(', ')}, a private address` : 'does not resolve from the hub';
      return { ok: false, confirm: 'private', origin, addresses: where.addresses, error: `${u.host} ${at}. Allow it only if it is your own push server.` };
    }
    const s = this.state();
    s.off = s.off.filter((o) => o !== origin);
    if (!DEFAULT_SERVERS.includes(origin) || where.private) {
      s.approved = s.approved.filter((a) => a.origin !== origin);
      s.approved.push({ origin, addedAt: Date.now(), ...(where.private ? { private: true } : {}) });
    }
    this.save(s);
    return { ok: true, origin, registered: this.finish(origin) };
  }

  /** Stops sending to a server, and forgets the devices on it. Servers from the environment stay. */
  revoke(input: string): { ok: boolean; removed: number; error?: string } {
    const origin = originOf(input);
    if (!origin) return { ok: false, removed: 0, error: 'not a push server address' };
    if (this.relays.includes(origin)) return { ok: false, removed: 0, error: `${origin} is listed in DITHER_PUSH_RELAYS on the hub; remove it there` };
    const s = this.state();
    s.approved = s.approved.filter((a) => a.origin !== origin);
    if (DEFAULT_SERVERS.includes(origin) && !s.off.includes(origin)) s.off.push(origin);
    this.save(s);
    this.dismiss(origin);
    let removed = 0;
    for (const r of this.store.db.query('SELECT id, endpoint FROM push_subscription').all() as Row[]) {
      if (originOf(r.endpoint) === origin) {
        this.store.db.query('DELETE FROM push_subscription WHERE id = ?').run(r.id);
        this.browsers.forgetSub(r.id);
        removed++;
      }
    }
    return { ok: true, removed };
  }

  // ---------------------------------------------------------------- registrations waiting for a server

  private prune() {
    const now = Date.now();
    for (const [k, p] of this.pending) if (now - p.at > PENDING_MS) this.pending.delete(k);
  }

  /** Registers what was waiting on this origin. */
  private finish(origin: string): number {
    let n = 0;
    for (const [k, p] of this.pending) {
      if (p.origin !== origin) continue;
      this.pending.delete(k);
      if (this.subscribe(p.target, p.label, p.clears, p.oldEndpoint)) n++;
    }
    return n;
  }

  dismiss(origin: string) {
    for (const [k, p] of this.pending) if (p.origin === origin) this.pending.delete(k);
  }

  pendingList(): P.PushPendingView[] {
    this.prune();
    const by = new Map<string, P.PushPendingView>();
    for (const p of this.pending.values()) {
      const v = by.get(p.origin);
      if (v) v.labels.push(p.label), (v.at = Math.max(v.at, p.at));
      else by.set(p.origin, { origin: p.origin, labels: [p.label], at: p.at, http: p.origin.startsWith('http:') });
    }
    return [...by.values()];
  }

  pendingFor(endpoint: string): P.PushPendingView | null {
    const o = originOf(endpoint);
    return (o && this.pendingList().find((p) => p.origin === o)) || null;
  }

  // ---------------------------------------------------------------- devices

  /** `clears`: the device closes a notification on a `{ clear }` push and shows nothing (the Android app since 0.7). */
  subscribe(t: PushTarget, label?: string, clears = false, oldEndpoint?: string): string | null {
    const name = label?.trim().slice(0, 80) ?? '';
    if (!this.allow(t.endpoint)) {
      const origin = originOf(t.endpoint);
      if (origin && /^https?:$/.test(new URL(origin).protocol)) {
        this.prune();
        this.pending.delete(t.endpoint);
        this.pending.set(t.endpoint, { target: t, label: name || 'A device', origin, at: Date.now(), clears, oldEndpoint });
        while (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
      }
      return null;
    }
    this.pending.delete(t.endpoint);
    const id = fingerprint(t.endpoint);
    if (oldEndpoint) {
      // A worker renewal has no device settings. Move the registration and its rules to the new fingerprint.
      const db = this.store.db;
      const old = db.query('SELECT id, device, label, clears, refreshes FROM push_subscription WHERE endpoint = ?').get(oldEndpoint) as Row | null;
      if (old) {
        db.transaction(() => {
          this.register(t, id, old.label, clears || old.clears === 1);
          if (old.id !== id) {
            db.query('UPDATE push_subscription SET device = COALESCE(?, device), refreshes = ? WHERE id = ?').run(old.device, old.refreshes, id);
            const dest = (db.query('SELECT device FROM push_subscription WHERE id = ?').get(id) as Row | null)?.device || id;
            if (dest !== old.id) {
              db.query('UPDATE OR IGNORE device_rule SET device = ? WHERE device = ?').run(dest, old.id);
              db.query('DELETE FROM device_rule WHERE device = ?').run(old.id);
            }
            db.query('UPDATE OR IGNORE active_notification SET target_id = ? WHERE target_id = ?').run(id, old.id);
            db.query('UPDATE push_clear SET sub_id = ? WHERE sub_id = ?').run(id, old.id);
            // Both endpoints may already be registered. Resolve collisions before retiring the old one.
            db.query(`DELETE FROM notify_job AS dest WHERE device = ? AND EXISTS (
              SELECT 1 FROM notify_job src WHERE src.device = ? AND src.tag = dest.tag AND src.revision > dest.revision)`).run(id, old.id);
            db.query('UPDATE OR IGNORE notify_job SET device = ? WHERE device = ?').run(id, old.id);
            this.remove({ id: old.id });
          }
        })();
        for (const target of this.inFlight) if (target.id === old.id) target.id = id;
        return id;
      }
      // A duplicate change event can arrive after the old endpoint was retired.
      const existing = db.query('SELECT clears FROM push_subscription WHERE id = ?').get(id) as Row | null;
      if (existing) clears ||= existing.clears === 1;
    }
    return this.register(t, id, name, clears);
  }

  private register(t: PushTarget, id: string, name: string, clears: boolean) {
    this.store.db
      .query(
        `INSERT INTO push_subscription (id, endpoint, p256dh, auth, label, created_at, clears) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = COALESCE(NULLIF(excluded.label, ''), label), clears = excluded.clears, failures = 0, first_failed_at = NULL, last_error = NULL, last_error_at = NULL`,
      )
      .run(id, t.endpoint, t.p256dh, t.auth, name, Date.now(), clears ? 1 : 0);
    this.store.db.query(`UPDATE push_subscription SET label = 'A device' WHERE id = ? AND label = ''`).run(id);
    return id;
  }

  remove(ref: { id?: string; endpoint?: string }) {
    this.store.db.query('DELETE FROM push_subscription WHERE id = ? OR endpoint = ?').run(ref.id ?? '', ref.endpoint ?? '');
    this.store.db.query(`DELETE FROM active_notification WHERE target_id != '' AND target_id NOT IN (SELECT id FROM push_subscription)`).run();
  }

  devices(): P.PushDeviceView[] {
    return (this.store.db.query('SELECT * FROM push_subscription ORDER BY created_at').all() as Row[]).map((r) => ({
      id: r.id,
      label: r.label,
      relay: relayName(r.endpoint),
      server: isBrowserRelay(r.endpoint) ? null : originOf(r.endpoint),
      createdAt: r.created_at,
      lastOkAt: r.last_ok_at,
      lastError: r.last_error,
      lastErrorAt: r.last_error_at ?? null,
      lastTestAt: r.last_test_at ?? null,
      lastArrivedAt: r.last_arrived_at ?? null,
    }));
  }

  /** The device says a test push reached it. Only tests ask for this, so the hub learns nothing about reading. */
  arrived(id: string) {
    this.store.db.query('UPDATE push_subscription SET last_arrived_at = ? WHERE id = ?').run(Date.now(), id);
  }

  /** A relay can acknowledge a retired endpoint. Only update the live registration, if it still exists. */
  private async trackedDelivery(r: Row, payload: unknown, opts: { ttl?: number; topic?: string; urgency?: 'normal' }, finish: (target: Row, ok: boolean) => void) {
    const target = { id: r.id };
    this.inFlight.add(target);
    try {
      const res = await this.deliver(r, payload, opts);
      const live = this.store.one<Row>('SELECT id, endpoint, label, clears, p256dh, auth FROM push_subscription WHERE id = ?', target.id);
      // The same endpoint can be registered with new keys before the old request finishes.
      if (live && target.id === r.id && (live.p256dh !== r.p256dh || live.auth !== r.auth))
        return { ok: false, replaced: true, device: target.id };
      if (live) finish(live, res.ok);
      return { ...res, device: target.id };
    } finally {
      this.inFlight.delete(target);
    }
  }

  private async deliver(r: Row, payload: unknown, opts: { ttl?: number; topic?: string; urgency?: 'normal' } = {}): Promise<RelayResult> {
    const db = this.store.db;
    try {
      const g = await this.guard(r.endpoint);
      if ('error' in g) return this.failed(r, g.error);
      const transport: typeof fetch = g.address
        ? (((input, init) => sendToAddress(new URL(typeof input === 'string' || input instanceof URL ? input : input.url), g.address!, this.transport, init)) as typeof fetch)
        : this.transport;
      const { outcome, status, detail } = await sendPush({ endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }, payload, this.keys, this.subject, { ...opts, fetch: transport });
      if (outcome === 'ok') {
        const updated = db.query(`UPDATE push_subscription SET last_ok_at = ?, last_error = NULL, last_error_at = NULL,
          first_failed_at = NULL, failures = 0 WHERE id = ? AND p256dh = ? AND auth = ?`).run(Date.now(), r.id, r.p256dh, r.auth);
        if (updated.changes) this.browsers.reached(r);
        return { ok: true };
      }
      if (outcome === 'gone') {
        if (db.query('DELETE FROM push_subscription WHERE id = ? AND p256dh = ? AND auth = ?')
          .run(r.id, r.p256dh, r.auth).changes) this.browsers.forgetSub(r.id);
        return { ok: false, permanent: true, error: 'The push server says this device unsubscribed, so it was removed. Turn push on again on that device.' };
      }
      const failure = this.failed(r, explain(status, detail ?? ''));
      if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) return { ...failure, permanent: true };
      return status === 507 && NO_SUBSCRIBER.test(detail ?? '') ? { ...failure, code: 'no-subscriber' } : failure;
    } catch (e: any) {
      const host = originOf(r.endpoint) ?? 'the push server';
      return { ...this.failed(r, e?.name === 'TimeoutError' ? `${host} did not answer in time` : `Could not reach ${host}: ${String(e?.message ?? e)}`), uncertain: true };
    }
  }

  /**
   * Sending is where a name could point somewhere new. An allowed server that now resolves to a private address is
   * refused unless the owner allowed it as one; otherwise the checked IP is returned so the request pins directly to
   * it (no DNS-rebinding TOCTOU). Browser relays and DITHER_PUSH_RELAYS are trusted as they are.
   */
  private async guard(endpoint: string): Promise<{ address?: string } | { error: string }> {
    const src = this.source(endpoint);
    if (src !== 'approved' && src !== 'default') return {};
    const u = new URL(endpoint);
    if (this.state().approved.find((a) => a.origin === u.origin)?.private) return {};
    const where = await resolvesPrivate(u.hostname, this.lookup);
    if (where.private || !where.addresses.length) {
      return {
        error: `${u.host} now ${where.addresses.length ? `resolves to ${where.addresses.join(', ')}, a private address` : 'does not resolve'}. Allow it again in Settings → Notifications if that is expected.`,
      };
    }
    return { address: where.addresses[0] };
  }

  private failed(r: Row, error: string) {
    const now = Date.now();
    this.store.db.query(`UPDATE push_subscription SET last_error = ?, last_error_at = ?, failures = failures + 1,
      first_failed_at = COALESCE(first_failed_at, ?) WHERE id = ? AND p256dh = ? AND auth = ?`)
      .run(error, now, now, r.id, r.p256dh, r.auth);
    if (this.store.db.query(`DELETE FROM push_subscription WHERE id = ? AND p256dh = ? AND auth = ?
      AND failures >= ? AND first_failed_at <= ? AND COALESCE(last_ok_at, created_at) < ?`)
      .run(r.id, r.p256dh, r.auth, MAX_FAILURES, now - FAILURE_SPAN, now - STALE_MS).changes) this.browsers.forgetSub(r.id);
    return { ok: false, error };
  }

  /**
   * Each device's payload names the device, so what it reports back about the push (activity.ts) says where it happened.
   * `quiet`: devices whose own rules keep this off them (devices.ts), by device id or, unlinked, by push id.
   * `opts.desktopAlert`: override the phone's alert flag when the desktop burst differs.
   * `opts.quietPhones`: silence phone registrations (e.g. a held reminder while a computer is in use).
   */
  async notify(
    title: string,
    body: string,
    conversationId: string | undefined,
    extra: Record<string, unknown>,
    quiet: string[] = [],
    level: 'push' | 'quiet' = 'push',
    opts?: { desktopAlert?: boolean; quietPhones?: boolean },
  ): Promise<{ devices: number; accepted: number; to?: SentTo[] }> {
    const skip = new Set(quiet);
    const rows = (this.store.db.query('SELECT * FROM push_subscription').all() as Row[]).filter((r) => !skip.has(r.device || r.id));
    // What a browser now shows under the conversation's tag, so reading it can take that away (clears.ts), noted as
    // each push is taken: a tap or a swipe reported while a slow push server holds up another finds it. A calendar
    // reminder or a ring has a tag of its own, which no read closes. One that is kept (a reminder, the quiet hours'
    // summary) takes the place of what showed under its tag, and no read closes it: nothing there for a clear.
    const lines = extra.lines as { ts?: number }[] | undefined;
    const ts = typeof extra.ts === 'number' ? extra.ts : (lines?.at(-1)?.ts ?? Date.now());
    const ring = (extra.call as { tag?: string } | undefined)?.tag;
    const one = async (r: Row) => {
      const isPhone = phone(r);
      const rowExtra = !isPhone && opts?.desktopAlert !== undefined ? { ...extra, alert: opts.desktopAlert } : isPhone && opts?.quietPhones && extra.alert !== false ? { ...extra, alert: false } : extra;
      const ttl = !isPhone && !extra.keep && !extra.test ? DESKTOP_ALERT_TTL : undefined;
      const sounds = level === 'push' && (rowExtra.tier ?? 'push') === 'push' && rowExtra.alert !== false;

      // A ring can stop while the push service is still acknowledging it. Track its own tag immediately.
      if (ring) this.browsers.shown(r, ring, ts);
      const res = await this.sendOne(r, title, body, conversationId, rowExtra, ts, sounds, ttl);
      if (ring && !res.ok) this.browsers.replaced({ id: res.device }, ring);
      return { ...res, sounds };
    };
    const [results] = await Promise.all([Promise.all(rows.map(one)), this.toTopic(title, body, conversationId, level, clickHash(extra))]);
    // Each registration it went to, for where you saw it (activity.ts notification_device).
    const to = rows.map((r, i) => ({ id: r.id as string, label: (r.label as string) ?? '', android: r.clears === 1, sounds: !!results[i]?.sounds, ok: !!results[i]?.ok }));
    return { devices: rows.length, accepted: results.filter((r) => r.ok).length, to };
  }

  /** Also used by the durable worker, once per attempt. Keep sound and silent relay topics independent. */
  sendOne(r: Row, title: string, body: string, conversationId: string | undefined, extra: Record<string, unknown>, ts: number, sounds: boolean, ttl?: number) {
    const tag = conversationId && !extra.calendar && !extra.call ? conversationId : null;
    const topic = tag && !extra.keep && !extra.test ? convTopic(tag, sounds) : undefined;
    const payload = pushPayload(title, body, conversationId, { ...extra, device: r.id });
    return this.trackedDelivery(r, payload, { ttl, topic }, (live, ok) => {
      if (!ok || !tag) return;
      if (extra.keep) this.browsers.replaced(live, tag);
      else this.browsers.shown(live, tag, ts, Date.now(), typeof extra.revision === 'number' ? extra.revision : undefined);
    });
  }

  /** Android takes individual clears. Desktop clears reserve one budget entry for the whole allowed batch. */
  async clearBatch(r: Row, reads: Read[], now: number, ttl: number) {
    const android = r.clears === 1;
    const plan = android ? null : this.browsers.plan(r, reads, now);
    if (!android && !plan) return null;
    const tags = plan?.tags ?? reads.slice(0, 1);
    const [first, ...more] = tags;
    const sending = plan && this.browsers.sending(r.id, plan, now);
    const clear = ({ id, upTo, revision }: Read) => ({ clear: id, upTo, ...(revision ? { revision } : {}) });
    const payload = { ...clear(first), ...(more.length ? { more: more.map(clear) } : {}), device: r.id };
    const result = await this.trackedDelivery(r, payload, android ? { ttl } : { ttl, topic: CLEAR_TOPIC }, (live, ok) => {
      if (ok && android) this.browsers.forget(live.id, tags);
    });
    if (result.ok) sending?.done();
    else if (!result.uncertain) sending?.undo();
    return { tags, result };
  }

  /** Only update a row this registration already received. Its original timestamp identifies
   * the row even if an intermediate refresh was lost. Never replace a queued alert at the relay. */
  async refresh(tag: string, ts: number, payload: object, quiet: string[], now: number, read: number, accepted?: (device: string) => void): Promise<boolean> {
    const rows = this.store.db.query(
      `SELECT p.*, a.ts AS base FROM push_subscription p JOIN active_notification a ON a.target_id = p.id
       WHERE p.clears = 1 AND p.refreshes = 1 AND a.tag = ? AND a.ts < ? AND a.at > ? AND a.ts > ?`,
    ).all(tag, ts, now - CONVERSATION_EVERY, read) as Row[];
    const results = await Promise.all(rows.filter(r => !quiet.includes(r.device || r.id)).map(r =>
      this.trackedDelivery(r, { ...payload, refreshOf: r.base }, { ttl: 60, urgency: 'normal', topic: 'r_' + convTopic(tag, false) },
        (live, ok) => { if (ok) accepted?.(live.id); })));
    return results.some(r => r.ok);
  }

  /**
   * A conversation was read, or a list row or a ring is over: its notification goes from the devices that said they
   * can take a push that shows nothing (docs/notifications.md): the Android app. Not older apps, which would show it.
   * With `upTo` (a read): only registrations whose `active_notification` row for `tag` is at or before `upTo`.
   * Without `upTo` (a ring stopping, or an explicit clear): every clear-capable Android registration.
   */
  async clear(tag: string, upTo?: number, now = Date.now()): Promise<void> {
    const rows = (
      upTo === undefined
        ? this.store.db.query('SELECT * FROM push_subscription WHERE clears = 1').all()
        : this.store.db
            .query(
              `SELECT p.* FROM push_subscription p
               JOIN active_notification a ON a.target_id = p.id
               WHERE p.clears = 1 AND a.tag = ? AND a.ts <= ? AND a.at > ?`,
            )
            .all(tag, upTo, now - FORGET_MS)
    ) as Row[];
    await Promise.all(
      rows.map(async (r) => {
        await this.trackedDelivery(r, { clear: tag, ...(upTo !== undefined ? { upTo } : {}), device: r.id }, {}, (live, ok) => {
          if (!ok) return;
          if (upTo !== undefined) this.browsers.forget(live.id, [{ id: tag, upTo }]);
          else this.browsers.replaced(live, tag);
        });
      }),
    );
  }

  /**
   * Re-sends a clear to one clear-capable Android registration (matched by push subscription id or linked device id)
   * when it reports `shown` for a notification whose message is already read (e.g. an earlier clear lost a delivery race).
   */
  async clearDevice(device: string, tag: string, upTo: number): Promise<boolean> {
    if (!device) return false;
    const rows = this.store.db.query('SELECT * FROM push_subscription WHERE clears = 1 AND (id = ? OR device = ?)').all(device, device) as Row[];
    if (!rows.length) return false;
    const results = await Promise.all(
      rows.map(async (r) => {
        const res = await this.trackedDelivery(r, { clear: tag, upTo, device: r.id }, {}, (live, ok) => {
          if (ok) this.browsers.forget(live.id, [{ id: tag, upTo }]);
        });
        return res.ok;
      }),
    );
    return results.some(Boolean);
  }

  /**
   * Conversations read anywhere, closed on the desktop browsers that were alerted about them: one push to each, for
   * everything it shows that was read, while its browser's cap allows (clears.ts). It lives ten minutes at the push
   * server, under one topic, so the next one takes its place.
   */
  async clearBrowsers(reads: Read[], now = Date.now()): Promise<void> {
    this.browsers.prune(now);
    const rows = this.store.db.query('SELECT * FROM push_subscription WHERE clears IS NOT 1').all() as Row[];
    await Promise.all(
      rows.map(async (r) => {
        await this.clearBatch(r, reads, now, CLEAR_TTL);
      }),
    );
  }

  /** Registrations that are not phones (by the label the page gave): only an alert reaches them. */
  desktops(): string[] {
    return (this.store.db.query('SELECT id, device, label, clears FROM push_subscription').all() as Row[]).filter((r) => r.clears !== 1 && !PHONE.test(r.label ?? '')).map((r) => r.device || r.id);
  }

  async test(ref: { id?: string; endpoint?: string }) {
    if (ref.id === 'ntfy-topic') return this.topic ? this.toTopic('dither-chat test', 'Push works through the ntfy topic.') : { ok: false, error: 'No ntfy topic is set on the hub.' };
    const r = this.store.db.query('SELECT * FROM push_subscription WHERE id = ? OR endpoint = ?').get(ref.id ?? '', ref.endpoint ?? '') as Row | null;
    if (!r) return { ok: false, error: 'This device is not registered with the hub. Turn push off and on again on it.' };
    this.store.db.query('UPDATE push_subscription SET last_test_at = ? WHERE id = ?').run(Date.now(), r.id);
    return this.deliver(r, pushPayload('dither-chat test', `Push works on ${r.label}.`, undefined, { test: true, device: r.id }));
  }

  /** The older route: plain ntfy messages to one topic, readable by that server. Off unless DITHER_NTFY_URL is set. */
  /** `click`: where a tap opens, as a hash (a request, a calendar reminder); else the conversation, else the inbox. */
  async toTopic(title: string, body: string, conversationId?: string, level: 'push' | 'quiet' = 'push', click?: string): Promise<{ ok: boolean; error?: string }> {
    const t = this.topic;
    if (!t) return { ok: true };
    const headers: Record<string, string> = { Title: title, Tags: 'speech_balloon', ...(level === 'quiet' ? { Priority: 'low' } : {}) };
    if (t.token) headers.Authorization = `Bearer ${t.token}`;
    if (t.click) headers.Click = click ? `${t.click}/${click}` : `${t.click}/#/inbox${conversationId ? `/c/${conversationId}` : ''}`;
    try {
      const res = await this.transport(t.url, { method: 'POST', body, headers, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(explain(res.status, await res.text().catch(() => '')));
      t.lastOkAt = Date.now();
      t.lastError = null;
      return { ok: true };
    } catch (e: any) {
      t.lastError = String(e?.message ?? e);
      return { ok: false, error: t.lastError };
    }
  }

  topicView(): P.PushTopicView | null {
    if (!this.topic) return null;
    return { server: originOf(this.topic.url) ?? this.topic.url, lastOkAt: this.topic.lastOkAt, lastError: this.topic.lastError };
  }
}
