/**
 * The account's own client as something you look at (docs/surfaces.md, protocol surface.ts):
 *
 * - **Activities**: which apps run in a conversation now (`activities` events), and the app an account's own client
 *   has open with where on its screen it is drawn (`activitySurface`). Kept as last heard, each account's own rows,
 *   and shown only while that account is connected: an adapter tells changes, so what it told is still the truth when
 *   it is back, and says all of it again when it reconnects (`whole`).
 * - **Reveal**: a conversation, or one message in it, shown in the account's own client (`reveal`), for its live view.
 *
 * Who is in an app is what other people do: kept only with the adversarial `voice` setting, like who is in a voice
 * channel (callstate.ts). That an app runs in a channel is the channel's, and kept either way.
 */
import type { Database } from 'bun:sqlite';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, screenRect } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import type { AccountRow, Store } from './store.ts';

type Row = Record<string, any>;

const made = new WeakSet<Database>();

function surfaceTables(db: Database) {
  if (made.has(db)) return;
  // The apps running in a conversation, as each account that sees it last said.
  db.exec(`CREATE TABLE IF NOT EXISTS activity_now (
    conversation_id TEXT NOT NULL,
    account_id      TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    app             TEXT NOT NULL,
    name            TEXT,
    icon            TEXT,
    participants    TEXT NOT NULL DEFAULT '[]',
    at              INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, account_id, app)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS activity_now_account ON activity_now(account_id)');
  // The app each account's own client has open, and where on its screen.
  db.exec(`CREATE TABLE IF NOT EXISTS activity_surface (
    account_id      TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    app             TEXT NOT NULL,
    name            TEXT,
    rect            TEXT,
    screen          TEXT,
    covered         INTEGER NOT NULL DEFAULT 0,
    at              INTEGER NOT NULL
  )`);
  made.add(db);
}

/** An app's id on its network: a short token, never anything a path or a query could be made of. */
const APP_ID = /^[\w.:-]{1,64}$/;
const MAX_APPS = 50;
const MAX_PEOPLE = 200;

function caps(acc: Pick<AccountRow, 'capabilities'> | null | undefined): P.Capability[] {
  try {
    return acc ? (JSON.parse(acc.capabilities) as P.Capability[]) : [];
  } catch {
    return [];
  }
}

/** Who is in an app is kept only with the adversarial `voice` setting (the same people a voice channel's are). */
function logsPeople(store: Store): boolean {
  const r = store.retention();
  return r.adversarial && !!r.voice;
}

const nameOf = (x: unknown): string | null => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 100) : null);

function screenOf(x: unknown): { width: number; height: number } | null {
  const s = x as { width?: unknown; height?: unknown } | null;
  if (!s || typeof s.width !== 'number' || typeof s.height !== 'number' || !Number.isFinite(s.width) || !Number.isFinite(s.height)) return null;
  const [width, height] = [Math.round(s.width), Math.round(s.height)];
  return width >= 16 && height >= 16 && width <= 16384 && height <= 16384 ? { width, height } : null;
}

const json = <T>(s: string | null | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};

// ------------------------------------------------------------------ views

/** Only what a connected account said: one that is down hears nothing, so what it said is not known to still hold. */
const UP = `acc.status = 'online' AND acc.enabled = 1`;

/** The apps running in one conversation, from every connected account that sees it. */
export function activityChannel(store: Store, conversationId: string): P.ActivityChannelView {
  const db = store.db;
  surfaceTables(db);
  const rows = db.query(`SELECT a.* FROM activity_now a JOIN account acc ON acc.id = a.account_id WHERE a.conversation_id = ? AND ${UP} ORDER BY a.app, a.account_id`).all(conversationId) as Row[];
  const people = logsPeople(store);
  const by = new Map<string, P.RunningActivityView>();
  let at = 0;
  for (const r of rows) {
    at = Math.max(at, r.at);
    const v = by.get(r.app) ?? { app: r.app, name: null, icon: null, participants: [] };
    v.name ??= r.name ?? null;
    v.icon ??= r.icon ? store.mediaUrl(r.icon, r.account_id) : null;
    if (people) v.participants = [...new Set([...v.participants, ...json<string[]>(r.participants, [])])];
    by.set(r.app, v);
  }
  return { conversationId, activities: [...by.values()], at };
}

function surfaceOf(r: Row): P.ActivitySurfaceView {
  return { accountId: r.account_id, conversationId: r.conversation_id, app: r.app, name: r.name ?? null, rect: screenRect(json(r.rect, null)), screen: screenOf(json(r.screen, null)), covered: !!r.covered };
}

/** The app a connected account's own client has open, or null. */
export function activitySurface(store: Store, accountId: string): P.ActivitySurfaceView | null {
  surfaceTables(store.db);
  const r = store.db.query(`SELECT s.* FROM activity_surface s JOIN account acc ON acc.id = s.account_id WHERE s.account_id = ? AND ${UP}`).get(accountId) as Row | null;
  return r ? surfaceOf(r) : null;
}

/** GET /api/surfaces: every conversation with an app running, and every app a client of yours is in. */
export function activitiesView(store: Store): P.ActivitiesView {
  const db = store.db;
  surfaceTables(db);
  const ids = (db.query(`SELECT DISTINCT a.conversation_id FROM activity_now a JOIN account acc ON acc.id = a.account_id WHERE ${UP}`).all() as Row[]).map((r) => r.conversation_id as string);
  const surfaces = (db.query(`SELECT s.* FROM activity_surface s JOIN account acc ON acc.id = s.account_id WHERE ${UP}`).all() as Row[]).map(surfaceOf);
  return { channels: ids.map((c) => activityChannel(store, c)), surfaces };
}

function say(store: Store, conversations: Iterable<string>, accounts: Iterable<string> = []) {
  const channels = [...new Set(conversations)].map((c) => activityChannel(store, c));
  const surfaces = [...new Set(accounts)].map((a) => activitySurface(store, a) ?? { accountId: a, gone: true as const });
  if (channels.length || surfaces.length) store.dirty.extra.push({ t: 'activities', channels, surfaces });
}

// ------------------------------------------------------------------ ingest

function ingestActivities(store: Store, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'activities' }>, now = Date.now()) {
  if (!Array.isArray(ev.channels)) return;
  const db = store.db;
  surfaceTables(db);
  const people = logsPeople(store);
  const changed = new Set<string>();
  const named = new Set<string>();
  for (const ch of ev.channels) {
    if (!ch || typeof ch.conversation !== 'string' || !ch.conversation || !Array.isArray(ch.activities)) continue;
    const cid = hubId('cnv', acc.network, ch.conversation);
    named.add(cid);
    const next = new Map<string, { name: string | null; icon: string | null; participants: string }>();
    for (const a of ch.activities.slice(0, MAX_APPS)) {
      if (!a || typeof a.app !== 'string' || !APP_ID.test(a.app)) continue;
      const who = people && Array.isArray(a.participants) ? a.participants.filter((w): w is string => typeof w === 'string' && !!w).slice(0, MAX_PEOPLE) : [];
      next.set(a.app, {
        name: nameOf(a.name),
        icon: typeof a.icon === 'string' && /^https:\/\//.test(a.icon) ? a.icon : null,
        participants: JSON.stringify([...new Set(who.map((w) => store.ensureIdentity(acc, w)))].sort()),
      });
    }
    const was = db.query('SELECT app, name, icon, participants FROM activity_now WHERE conversation_id = ? AND account_id = ? ORDER BY app').all(cid, acc.id) as Row[];
    const before = JSON.stringify(was.map((r) => [r.app, r.name, r.icon, r.participants]));
    const after = JSON.stringify([...next].sort(([x], [y]) => (x < y ? -1 : 1)).map(([app, a]) => [app, a.name, a.icon, a.participants]));
    if (before === after) continue;
    db.query('DELETE FROM activity_now WHERE conversation_id = ? AND account_id = ?').run(cid, acc.id);
    for (const [app, a] of next) db.query('INSERT INTO activity_now (conversation_id, account_id, app, name, icon, participants, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(cid, acc.id, app, a.name, a.icon, a.participants, now);
    changed.add(cid);
  }
  if (ev.whole === true) {
    // All there are: what this account said of any other conversation ended while nobody listened.
    for (const r of db.query('SELECT DISTINCT conversation_id FROM activity_now WHERE account_id = ?').all(acc.id) as Row[]) {
      if (named.has(r.conversation_id)) continue;
      db.query('DELETE FROM activity_now WHERE conversation_id = ? AND account_id = ?').run(r.conversation_id, acc.id);
      changed.add(r.conversation_id);
    }
  }
  say(store, changed);
}

function ingestSurface(store: Store, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'activitySurface' }>, now = Date.now()) {
  const db = store.db;
  surfaceTables(db);
  const was = db.query('SELECT conversation_id, app, name, rect, screen, covered FROM activity_surface WHERE account_id = ?').get(acc.id) as Row | null;
  const s = ev.surface;
  if (!s) {
    if (!was) return;
    db.query('DELETE FROM activity_surface WHERE account_id = ?').run(acc.id);
    say(store, [], [acc.id]);
    return;
  }
  if (typeof s !== 'object' || typeof s.conversation !== 'string' || !s.conversation || typeof s.app !== 'string' || !APP_ID.test(s.app)) return;
  const screen = screenOf(s.screen);
  let rect = screenRect(s.rect);
  // A rect is a part of a screen: without the screen's size, or outside it, it is not one to cut a live view to.
  if (rect && (!screen || rect.x + rect.width > screen.width || rect.y + rect.height > screen.height)) rect = null;
  const next = { conversation_id: hubId('cnv', acc.network, s.conversation), app: s.app, name: nameOf(s.name), rect: rect ? JSON.stringify(rect) : null, screen: screen ? JSON.stringify(screen) : null, covered: rect && screen && s.covered === true ? 1 : 0 };
  if (was && JSON.stringify(was) === JSON.stringify(next)) return;
  db.query(
    `INSERT INTO activity_surface (account_id, conversation_id, app, name, rect, screen, covered, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET conversation_id = excluded.conversation_id, app = excluded.app, name = excluded.name, rect = excluded.rect, screen = excluded.screen, covered = excluded.covered, at = excluded.at`,
  ).run(acc.id, next.conversation_id, next.app, next.name, next.rect, next.screen, next.covered, now);
  say(store, [], [acc.id]);
}

/** The adapter events this module takes (store.ts ingest). */
export function ingestSurfaceEvent(store: Store, acc: AccountRow, ev: Extract<P.AdapterEvent, { t: 'activities' | 'activitySurface' }>) {
  if (ev.t === 'activities') ingestActivities(store, acc, ev);
  else ingestSurface(store, acc, ev);
}

/** An account went up or down (store.ts updateAccount): what it said shows again, or stops showing. */
export function surfaceAccountChanged(store: Store, accountId: string) {
  const db = store.db;
  surfaceTables(db);
  const convs = (db.query('SELECT DISTINCT conversation_id FROM activity_now WHERE account_id = ?').all(accountId) as Row[]).map((r) => r.conversation_id as string);
  const has = !!db.query('SELECT 1 FROM activity_surface WHERE account_id = ?').get(accountId);
  say(store, convs, has ? [accountId] : []);
}

/** Whether anyone in an app is kept (Forget, store.ts keptKinds: part of `voice`). */
export function activityPeopleKept(store: Store): boolean {
  surfaceTables(store.db);
  return !!store.db.query(`SELECT 1 FROM activity_now WHERE participants != '[]' LIMIT 1`).get();
}

/** Forget who is in the apps running now. */
export function eraseActivityPeople(store: Store): number {
  surfaceTables(store.db);
  const convs = (store.db.query(`SELECT DISTINCT conversation_id FROM activity_now WHERE participants != '[]'`).all() as Row[]).map((r) => r.conversation_id as string);
  const n = store.db.query(`UPDATE activity_now SET participants = '[]' WHERE participants != '[]'`).run().changes;
  say(store, convs);
  return n;
}

// ------------------------------------------------------------------ routes

export interface SurfaceRouteDeps {
  store: Store;
  online: (accountId: string) => boolean;
  command: <T>(accountId: string, cmd: any, timeoutMs?: number) => Promise<T>;
  /** Which account you would write from in a conversation (server.ts pickAccount). */
  pickAccount: (conversationId: string, requested?: string) => string | null;
  /** Whether the account's own client has a screen to look at. */
  liveView: (accountId: string) => boolean;
  flush: () => void;
}

export const handlesSurfaces = (path: string) => path === '/api/surfaces' || /^\/api\/conversations\/[\w-]+\/(reveal|activities\/[^/]+\/join)$/.test(path) || /^\/api\/accounts\/[\w-]+\/activity\/leave$/.test(path);

/** Of `candidates`: the one asked for, else the one you write from there, else the first. */
function choose(d: SurfaceRouteDeps, conversationId: string, candidates: string[], requested?: string): string | null {
  if (requested && candidates.includes(requested)) return requested;
  const usual = d.pickAccount(conversationId);
  return usual && candidates.includes(usual) ? usual : (candidates[0] ?? null);
}

/** Why the account's client would not: its own words, as a sentence. A refusal of its, not a fault of the hub's: 409. */
const reason = (e: unknown) => {
  const why = String((e as Error)?.message ?? e).trim() || 'It gave no reason';
  return why[0].toUpperCase() + why.slice(1);
};

/**
 * GET /api/surfaces; POST /api/conversations/<id>/activities/<app>/join `{ accountId? }`;
 * POST /api/accounts/<id>/activity/leave; POST /api/conversations/<id>/reveal `{ accountId?, messageId?, confirm? }`.
 * Null when the path is not one of these.
 */
export async function surfaceRoute(d: SurfaceRouteDeps, req: Request, path: string): Promise<Response | null> {
  const ok = (v: unknown) => Response.json(v);
  const bad = (error: string, status = 400) => Response.json({ error }, { status });
  const s = d.store;
  if (path === '/api/surfaces' && req.method === 'GET') return ok(activitiesView(s));
  if (req.method !== 'POST') return null;
  const body = async () => ((await req.json().catch(() => ({}))) ?? {}) as { accountId?: unknown; messageId?: unknown; confirm?: unknown };

  const join = path.match(/^\/api\/conversations\/([\w-]+)\/activities\/([^/]+)\/join$/);
  if (join) {
    const [, conversationId, app] = join;
    if (!APP_ID.test(app)) return bad('Not an app.');
    const conv = s.nativeOf('conversation', conversationId);
    if (!conv) return bad('No such conversation.', 404);
    const b = await body();
    surfaceTables(s.db);
    const said = (s.db.query('SELECT account_id FROM activity_now WHERE conversation_id = ? AND app = ?').all(conversationId, app) as Row[]).map((r) => r.account_id as string);
    const able = said.filter((a) => d.online(a) && caps(s.account(a)).includes('activities'));
    if (!able.length) return bad(said.length ? 'The account that sees it is not connected.' : 'That is not running there any more.', 409);
    const accountId = choose(d, conversationId, able, typeof b.accountId === 'string' ? b.accountId : undefined)!;
    if (!d.liveView(accountId)) return bad(`${s.account(accountId)?.label ?? 'This account'} has no live view to show it in.`, 409);
    try {
      await d.command(accountId, { t: 'activity', op: 'join', conversation: conv.nativeId, app }, 60_000);
    } catch (e) {
      return bad(reason(e), 409);
    }
    d.flush();
    return ok({ accountId });
  }

  const leave = path.match(/^\/api\/accounts\/([\w-]+)\/activity\/leave$/);
  if (leave) {
    const acc = s.account(leave[1]);
    if (!acc) return bad('No such account.', 404);
    if (!caps(acc).includes('activities')) return bad(`${acc.label} has no apps to leave.`, 409);
    if (!d.online(acc.id)) return bad(`${acc.label} is not connected.`, 503);
    try {
      await d.command(acc.id, { t: 'activity', op: 'leave' }, 30_000);
    } catch (e) {
      return bad(reason(e), 409);
    }
    d.flush();
    return ok({ ok: true });
  }

  const reveal = path.match(/^\/api\/conversations\/([\w-]+)\/reveal$/);
  if (reveal) {
    const b = await body();
    let conversationId = reveal[1];
    let message: string | undefined;
    if (b.messageId !== undefined) {
      if (typeof b.messageId !== 'string') return bad('Not a message.');
      // The message's own conversation: a thread folded into this chat is another place in the network's client.
      const row = s.db.query('SELECT conversation_id FROM message WHERE id = ?').get(b.messageId) as Row | null;
      const native = row && s.nativeOf('message', b.messageId);
      if (!row || !native) return bad('No such message.', 404);
      conversationId = row.conversation_id;
      message = native.nativeId;
    }
    const conv = s.nativeOf('conversation', conversationId);
    if (!conv) return bad('No such conversation.', 404);
    const name = NETWORK_META[conv.network]?.name ?? 'this network';
    const sees = s.vantageAccounts('conversation', conversationId);
    const can = sees.filter((a) => caps(s.account(a)).includes('reveal'));
    if (!can.length) return bad(`Showing it in the network's own app is not built for ${name}.`, 409);
    const able = can.filter((a) => d.online(a) && d.liveView(a));
    if (!able.length) return bad(can.some((a) => d.online(a)) ? `This ${name} account has no live view to show it in.` : `The ${name} account is not connected.`, 409);
    const accountId = choose(d, conversationId, able, typeof b.accountId === 'string' ? b.accountId : undefined)!;
    let r: P.RevealResult | null;
    try {
      r = await d.command<P.RevealResult | null>(accountId, { t: 'reveal', conversation: conv.nativeId, ...(message ? { message } : {}), ...(b.confirm === true ? { confirm: true } : {}) }, 60_000);
    } catch (e) {
      return bad(reason(e), 409);
    }
    const view: P.RevealView = { accountId };
    if (typeof r?.confirm === 'string' && r.confirm) view.confirm = r.confirm.slice(0, 500);
    if (typeof r?.note === 'string' && r.note) view.note = r.note.slice(0, 500);
    return ok(view);
  }
  return null;
}
