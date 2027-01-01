/**
 * Approvals (docs/approvals.md): a service asks you something, you answer on a paired device (signed) or on the page,
 * and the asker gets the answer back. This hub queues and shows them; it is not trusted for the decision: a signed
 * answer is checked here, and again by any asker that acts on it, against the device's own key.
 *
 *  - Askers: tokens in <data>/askers.json (0600, only their SHA-256), each limited to some kinds and its own requests.
 *  - Kept in <data>/approvals.sqlite, apart from the chat database (no migration of the big one for this).
 *  - The devices: dither-accounts' approver devices through the `approvals` interface on its built-in account
 *    `approver` (ApprovalLink, remote.ts); answers come back as `approvals.answer` events.
 *  - Each request is also a notice (account `approvals`, notices/index.ts `local`), so it notifies phones and browsers;
 *    an answer, a cancel or an expiry reads it.
 */
import { Database } from 'bun:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readSecretFile, writeSecretFile } from '@dither-chat/protocol/secret-file';
import { Router } from './router.ts';
import {
  type Ask,
  askText,
  checkSigned,
  cleanTitle,
  displayHash,
  fingerprint,
  ID_RE,
  type Kind,
  KINDS,
  keysLine,
  MAX_BODY,
  MAX_MESSAGE,
  messageHash,
  NAME_RE,
  newId,
  parsePayload,
  readCard,
  readMerge,
  readPolicy,
  sha256hex,
  statementText,
} from '@dither-chat/approvals';

type Urgency = 'high' | 'normal' | 'low';
type Needs = 'signed' | 'any';
interface ActionDef {
  id: string;
  label: string;
  needs: Needs;
}
type ApprovalState = 'waiting' | 'answered' | 'expired' | 'cancelled' | 'sent';

/** What a device is shown (the manager's `approvals.ask` display). */
export interface Display {
  kind: Kind;
  asker: string;
  title: string;
  body: string;
  payload: string;
  urgency: Urgency;
  actions: ActionDef[];
  image?: { mime: 'image/png'; base64: string };
}

/** An approval request mirrored from dither-accounts (`approvals.asked` / `approvals.waiting`). */
export interface MirroredAsk {
  id: string;
  ask: string;
  display: {
    kind: string;
    asker: string;
    title: string;
    body: string;
    payload: string;
    urgency?: Urgency;
    actions: { id: string; label?: string; needs: Needs }[];
    image?: { mime: string; base64: string };
  };
  expiresAt: number;
  requirePhone?: boolean;
}

export interface ApprovalProgress {
  id: string;
  revision: number;
  summary: string;
  final: boolean;
}

export interface MirroredEnded {
  id: string;
  outcome: 'expired' | 'cancelled' | 'denied';
  message?: string | null;
}

export interface ApprovalDevice {
  accountsOnly?: boolean;
  id: string;
  name: string;
  kind: string;
  approvalKey: string | null;
  fingerprint?: string | null;
  online: boolean;
}

export type DeviceAnswer =
  | { id: string; ok: true; action: string; message: string | null; signed: number; signature?: string; statement?: string; device: string; deviceName?: string; deviceKind?: string }
  | { id: string; ok: false; reason: string; message?: string; device?: string; deviceName?: string };

/** The manager's side (remote.ts), or a test's. */
export interface ApprovalLink {
  devices(): Promise<ApprovalDevice[]>;
  ask(i: { ask: string; display: Display; expiresAt: number; requirePhone?: boolean }): Promise<{ devices: number }>;
  cancel(id: string, reason?: string): Promise<void>;
  deny?(id: string, message: string | null): Promise<{ denied: boolean }>;
  intent(id: string, action: string, message: string | null): Promise<{ sent: number }>;
  answers(ids: string[]): Promise<{ answers: DeviceAnswer[]; ended?: MirroredEnded[]; progress?: ApprovalProgress[] }>;
  waiting?(): Promise<{ items: MirroredAsk[] }>;
}

const phoneOnly = (kind: string) => kind === 'card' || kind === 'fillcard' || kind === 'purchase';

function validPreview(payload: string, mime: unknown, base64: unknown): base64 is string {
  if (mime !== 'image/png' || typeof base64 !== 'string' || !base64 || base64.length > 700_000) return false;
  const digest = /^shot-sha256 ([0-9a-f]{64})$/m.exec(payload)?.[1];
  const bytes = Buffer.from(base64, 'base64');
  return bytes.toString('base64') === base64 && sha256hex(bytes) === digest;
}

const APPROVAL_CHAT_PREFIX = 'apv_chat:';

const CHAT_NAMES: Record<string, string> = {
  alerts: 'Alerts',
  accounts: 'Accounts',
  review: 'Code review',
  'nrb-request': 'System rebuilds',
  'nixos-deploy': 'Deploys',
};

/** Maps a request's kind + asker to its own approval chat ("place") in the inbox. Alerts are their own person/chat. */
function approvalChatOf(kind: string, asker: string): { id: string; slug: string; name: string } {
  const slug = kind === 'alert' ? 'alerts' : asker.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'approvals';
  const name =
    CHAT_NAMES[slug] ??
    slug
      .split('-')
      .filter(Boolean)
      .map((w) => w[0]!.toUpperCase() + w.slice(1))
      .join(' ');
  return { id: `${APPROVAL_CHAT_PREFIX}${slug}`, slug, name };
}

/** One approval chat row in the inbox (one per source/place). */
interface ApprovalChatSummary {
  id: string;
  slug: string;
  name: string;
  waiting: number;
  unread: number;
  lastAt: number;
  lastTitle: string;
  lastPreview: string;
  lastKind: string;
  lastState: ApprovalState;
  lastAction: string | null;
  lastFromMe: boolean;
  hasPhoneOnly: boolean;
}

/** What notices are told (notices/index.ts), so a request notifies through dither-chat's filtering. */
interface ApprovalNotices {
  raise(n: { id: string; title: string; body: string; asker: string; kind: string; urgency: Urgency; at: number; chatSlug: string; chatId: string; chatName: string }): void;
  read(id: string): void;
}

interface ApprovalView {
  id: string;
  kind: Kind;
  asker: string;
  chatId: string;
  chatSlug: string;
  chatName: string;
  title: string;
  body: string;
  payload: string;
  actions: ActionDef[];
  urgency: Urgency;
  topic: string | null;
  created: number;
  expires: number;
  state: ApprovalState;
  /** The answer, once there is one. */
  action: string | null;
  message: string | null;
  signed: boolean;
  device: { id: string; name: string; kind: string } | null;
  via: 'device' | 'page' | null;
  statement: string | null;
  signature: string | null;
  answeredAt: number | null;
  cancelReason: string | null;
  progress: ApprovalProgress | null;
  /** The page asked the laptop signer to sign this action; it waits for your finger. */
  signing: string | null;
  /** The asker's part of the statement: what a device signs, before its answer. */
  ask: string;
  /** Optional redacted PNG preview attached by the manager (e.g. guarded button press). */
  image: { mime: string; base64: string } | null;
  /** When true, only a phone device may sign this request (laptop signing is disabled). */
  requirePhone: boolean;
  /** True when mirrored from dither-accounts rather than created via POST /api/approvals. */
  external: boolean;
  /** When an alert/resolved item was read in the chat. */
  readAt: number | null;
}

/** Who is asking: an asker's token, or you (your session, or the service token). */
type Caller = { asker: string; kinds: Kind[] } | { admin: true; page: boolean };

interface AskerEntry {
  name: string;
  hash: string;
  kinds: Kind[];
  createdAt: number;
}

const ASKERS_FILE = 'askers.json';
/** Maximum JSON body size accepted by /api/approvals routes (256 KiB). */
const APPROVALS_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_KINDS: Kind[] = KINDS.filter((k) => k !== 'policy');
/** Waiting requests one asker may have at once. */
const MAX_WAITING = 50;
const MAX_WAIT_S = 60;
const DAY = 86_400_000;
/** Answered, expired and cancelled requests are kept this long. */
const KEEP_MS = 30 * DAY;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS request (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, asker TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, payload TEXT NOT NULL,
  actions TEXT NOT NULL, urgency TEXT NOT NULL, topic TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL, ask TEXT NOT NULL,
  state TEXT NOT NULL, action TEXT, message TEXT, signed INTEGER NOT NULL DEFAULT 0, device TEXT, device_name TEXT, device_kind TEXT,
  via TEXT, statement TEXT, signature TEXT, answered_at INTEGER, cancel_reason TEXT, signing TEXT,
  image_mime TEXT, image_base64 TEXT, require_phone INTEGER NOT NULL DEFAULT 0, external INTEGER NOT NULL DEFAULT 0, read_at INTEGER
);
CREATE INDEX IF NOT EXISTS request_state ON request (state, expires);
CREATE INDEX IF NOT EXISTS request_topic ON request (topic, created);
`;

const EXTRA_COLS: [string, string][] = [
  ['image_mime', 'TEXT'],
  ['image_base64', 'TEXT'],
  ['require_phone', 'INTEGER NOT NULL DEFAULT 0'],
  ['external', 'INTEGER NOT NULL DEFAULT 0'],
  ['read_at', 'INTEGER'],
  ['progress', 'TEXT'],
  ['progress_revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['progress_final', 'INTEGER NOT NULL DEFAULT 0'],
];

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** The askers' file: add, list, remove (the CLI), and checking a token (the hub, read again when the file changes). */
export class Askers {
  private file: string;
  private cache: { mtime: number; list: AskerEntry[] } | null = null;
  constructor(dataDir: string) {
    this.file = join(dataDir, ASKERS_FILE);
  }
  list(): AskerEntry[] {
    const mtime = existsSync(this.file) ? statSync(this.file).mtimeMs : 0;
    if (this.cache?.mtime === mtime) return this.cache.list;
    const raw = mtime ? readSecretFile<{ askers?: AskerEntry[] }>(this.file, (m) => console.error(`[approvals] ${m}`)) : {};
    const list = Array.isArray(raw.askers) ? raw.askers.filter((a) => a && NAME_RE.test(a.name) && /^[0-9a-f]{64}$/.test(a.hash)) : [];
    this.cache = { mtime, list };
    return list;
  }
  /** A new token for `name` (replacing its old one); only its hash is kept. */
  add(name: string, kinds: Kind[] = DEFAULT_KINDS): string {
    if (!NAME_RE.test(name)) throw new Error('an asker name is a-z, 0-9 and -, at most 32');
    const token = `dask_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url')}`;
    const list = this.list().filter((a) => a.name !== name);
    list.push({ name, hash: hashToken(token), kinds, createdAt: Date.now() });
    writeSecretFile(this.file, { askers: list });
    this.cache = null;
    return token;
  }
  remove(name: string): boolean {
    const list = this.list();
    const rest = list.filter((a) => a.name !== name);
    if (rest.length === list.length) return false;
    writeSecretFile(this.file, { askers: rest });
    this.cache = null;
    return true;
  }
  /** The asker a bearer token is, or null. Every entry is compared, each in constant time. */
  of(token: string | null | undefined): { asker: string; kinds: Kind[] } | null {
    if (!token || !token.startsWith('dask_') || token.length > 100) return null;
    const h = Buffer.from(hashToken(token), 'hex');
    let hit: AskerEntry | null = null;
    for (const a of this.list()) if (timingSafeEqual(Buffer.from(a.hash, 'hex'), h)) hit = a;
    return hit ? { asker: hit.name, kinds: hit.kinds.filter((k) => KINDS.includes(k)) } : null;
  }
}

type Row = Record<string, any>;
const json = <T>(s: string | null, fb: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fb;
  } catch {
    return fb;
  }
};

class ApprovalError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

interface Opts {
  dataDir: string;
  /** null: no manager (a hub without dither-accounts): the page can still deny and answer `any` actions. */
  link?: ApprovalLink | null;
  notices?: ApprovalNotices | null;
  /** Broadcasts live approval changes to open web clients. */
  onChange?: (id: string, chatId: string) => void;
  now?: () => number;
  /** Tests: the expiry sweep's period. */
  sweepMs?: number;
}

export class Approvals {
  readonly db: Database;
  readonly askers: Askers;
  link: ApprovalLink | null;
  notices: ApprovalNotices | null;
  onChange: ((id: string, chatId: string) => void) | null;
  private now: () => number;
  private waiters = new Map<string, Set<() => void>>();
  private sweeper: Timer;
  private closed = false;
  private deviceCache: { at: number; list: ApprovalDevice[] } | null = null;
  private readonly router: Router<{ caller: Caller }>;

  constructor(o: Opts) {
    this.db = new Database(join(o.dataDir, 'approvals.sqlite'), { create: true });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const cols = new Set((this.db.query('PRAGMA table_info(request)').all() as { name: string }[]).map((c) => c.name));
    for (const [col, def] of EXTRA_COLS) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE request ADD COLUMN ${col} ${def}`);
    }
    this.db.exec(`UPDATE request SET require_phone = 1 WHERE state = 'waiting' AND kind IN ('card','fillcard','purchase');
      UPDATE request SET image_mime = NULL, image_base64 = NULL WHERE state != 'waiting' AND image_base64 IS NOT NULL;
      UPDATE request SET signing = NULL WHERE signing IS NOT NULL`);
    this.askers = new Askers(o.dataDir);
    this.link = o.link ?? null;
    this.notices = o.notices ?? null;
    this.onChange = o.onChange ?? null;
    this.now = o.now ?? Date.now;
    this.sweeper = setInterval(() => this.sweep(), o.sweepMs ?? 15_000);
    this.router = this.buildRouter();
  }

  stopSweeper() {
    clearInterval(this.sweeper);
  }

  stop() {
    if (this.closed) return;
    this.stopSweeper();
    this.closed = true;
    for (const w of this.waiters.values()) for (const f of w) f();
    this.db.close();
  }

  private row(id: string): Row | null {
    return (this.db.query('SELECT * FROM request WHERE id = ?').get(id) as Row | null) ?? null;
  }

  view(r: Row): ApprovalView {
    const chat = approvalChatOf(r.kind, r.asker);
    return {
      id: r.id,
      kind: r.kind,
      asker: r.asker,
      chatId: chat.id,
      chatSlug: chat.slug,
      chatName: chat.name,
      title: r.title,
      body: r.body,
      payload: r.payload,
      actions: json<ActionDef[]>(r.actions, []),
      urgency: r.urgency,
      topic: r.topic ?? null,
      created: r.created,
      expires: r.expires,
      state: r.state,
      action: r.action ?? null,
      message: r.message ?? null,
      signed: !!r.signed,
      device: r.device ? { id: r.device, name: r.device_name ?? r.device, kind: r.device_kind ?? 'phone' } : null,
      via: r.via ?? null,
      statement: r.statement ?? null,
      signature: r.signature ?? null,
      answeredAt: r.answered_at ?? null,
      cancelReason: r.cancel_reason ?? null,
      progress: json(r.progress, null),
      signing: r.signing ?? null,
      ask: r.ask,
      image: r.image_mime && r.image_base64 ? { mime: r.image_mime, base64: r.image_base64 } : null,
      requirePhone: !!r.require_phone,
      external: !!r.external,
      readAt: r.read_at ?? null,
    };
  }

  private emitChange(id: string, kind: string, asker: string) {
    this.onChange?.(id, approvalChatOf(kind, asker).id);
  }

  get(id: string): ApprovalView | null {
    this.sweep();
    const r = this.row(id);
    return r ? this.view(r) : null;
  }

  list(o: { state?: string; asker?: string; topic?: string; limit?: number } = {}): ApprovalView[] {
    this.sweep();
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.state) where.push('state = ?'), args.push(o.state);
    if (o.asker) where.push('asker = ?'), args.push(o.asker);
    if (o.topic) where.push('topic = ?'), args.push(o.topic);
    const sql = `SELECT * FROM request ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created DESC LIMIT ?`;
    return (this.db.query(sql).all(...args, Math.min(o.limit ?? 100, 500)) as Row[]).map((r) => this.view(r));
  }

  // ---------------------------------------------------------------- asking

  /** A new request (POST /api/approvals), checked, kept, shown and sent to the devices. */
  create(caller: Caller, b: Record<string, unknown>): ApprovalView {
    const kind = b.kind as Kind;
    if (kind === 'purchase' || kind === 'deskcheck' || kind === 'bitwarden') throw new ApprovalError('these requests originate in the accounts manager');
    if (!KINDS.includes(kind)) throw new ApprovalError(`kind is one of ${KINDS.join(', ')}`);
    let asker: string;
    if ('asker' in caller) {
      if (!caller.kinds.includes(kind)) throw new ApprovalError(`this token may not ask a ${kind}`, 403);
      asker = caller.asker;
    } else asker = typeof b.asker === 'string' && NAME_RE.test(b.asker) ? b.asker : 'you';
    const title = cleanTitle(typeof b.title === 'string' ? b.title : '');
    if (!title) throw new ApprovalError('a title, one line');
    const body = typeof b.body === 'string' ? b.body.replace(/\r\n/g, '\n') : '';
    if (Buffer.byteLength(body) > MAX_BODY) throw new ApprovalError('the body is at most 32 KiB');
    const payload = typeof b.payload === 'string' ? b.payload : '';
    if (payload) {
      const p = parsePayload(payload);
      if (typeof p === 'string') throw new ApprovalError(p);
      if (kind === 'merge' && typeof readMerge(p) === 'string') throw new ApprovalError(readMerge(p) as string);
      if (kind === 'policy' && typeof readPolicy(p) === 'string') throw new ApprovalError(readPolicy(p) as string);
      if (kind === 'card' && typeof readCard(p) === 'string') throw new ApprovalError(readCard(p) as string);
    } else if (kind === 'merge' || kind === 'policy' || kind === 'card') throw new ApprovalError(`a ${kind} needs its payload`);
    const actions = kind === 'alert' ? [] : actionsOf(b.actions);
    if (phoneOnly(kind) && actions.some((a) => a.id !== 'deny' && a.needs !== 'signed')) throw new ApprovalError('phone approvals require signed actions');
    const urgency: Urgency = b.urgency === 'high' || b.urgency === 'normal' || b.urgency === 'low' ? b.urgency : kind === 'alert' ? 'normal' : 'high';
    const maxExpiresIn = kind === 'policy' ? 365 * 86_400 : 7 * 86_400;
    const expiresIn = typeof b.expiresIn === 'number' && Number.isFinite(b.expiresIn) ? Math.min(Math.max(b.expiresIn, 60), maxExpiresIn) : 3600;
    const topic = typeof b.topic === 'string' && b.topic.trim() ? b.topic.trim().slice(0, 200) : null;
    const waiting = (this.db.query(`SELECT COUNT(*) AS n FROM request WHERE asker = ? AND state = 'waiting'`).get(asker) as Row).n as number;
    if (kind !== 'alert' && waiting >= MAX_WAITING) throw new ApprovalError(`${asker} has ${MAX_WAITING} requests waiting already`, 429);
    const now = this.now();
    const ask: Ask = { id: newId(), kind, asker, created: now, expires: now + expiresIn * 1000, payloadSha256: sha256hex(payload), displaySha256: displayHash(title, body) };
    const state: ApprovalState = kind === 'alert' ? 'sent' : 'waiting';
    this.db
      .query(`INSERT INTO request (id, kind, asker, title, body, payload, actions, urgency, topic, created, expires, ask, state, require_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ask.id, kind, asker, title, body, payload, JSON.stringify(actions), urgency, topic, ask.created, ask.expires, askText(ask), state, phoneOnly(kind) ? 1 : 0);
    const chat = approvalChatOf(kind, asker);
    this.notices?.raise({ id: ask.id, title, body, asker, kind, urgency, at: now, chatSlug: chat.slug, chatId: chat.id, chatName: chat.name });
    if (state === 'waiting') this.send(ask.id);
    this.emitChange(ask.id, kind, asker);
    return this.get(ask.id)!;
  }

  /**
   * Mirrors an approval ask originated by dither-accounts (e.g. temporary lease, guarded button press, card fill)
   * into the hub's approval chats so it notifies through dither-chat's filtering and can be answered from the laptop.
   */
  mirrored(w: MirroredAsk): ApprovalView | null {
    if (!w || typeof w.id !== 'string' || typeof w.ask !== 'string' || !w.display) return null;
    if (this.row(w.id)) return this.get(w.id);
    const lines = w.ask.trim().split('\n');
    if (lines[0] !== 'dither-approval-v1' || lines.length !== 8) return null;
    const fields = Object.fromEntries(lines.slice(1).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]));
    const kind = String(fields.kind ?? w.display.kind ?? '') as Kind;
    const asker = String(fields.asker ?? w.display.asker ?? '');
    const created = Number(fields.created);
    const expires = Number(fields.expires);
    if (!NAME_RE.test(kind) || !NAME_RE.test(asker) || !Number.isFinite(created) || !Number.isFinite(expires)) return null;
    if (!ID_RE.test(w.id) || expires <= this.now() || w.expiresAt !== expires || kind !== w.display.kind || asker !== w.display.asker) return null;
    const title = cleanTitle(w.display.title ?? '');
    if (!title) return null;
    const body = typeof w.display.body === 'string' ? w.display.body : '';
    const payload = typeof w.display.payload === 'string' ? w.display.payload : '';
    if (w.ask !== askText({ id: w.id, kind, asker, created, expires, payloadSha256: sha256hex(payload), displaySha256: displayHash(title, body) })) return null;
    const actions = actionsOf(w.display.actions);
    const urgency: Urgency = w.display.urgency === 'high' || w.display.urgency === 'normal' || w.display.urgency === 'low' ? w.display.urgency : 'high';
    const imageMime = kind === 'press' && validPreview(payload, w.display.image?.mime, w.display.image?.base64) ? 'image/png' : null;
    const imageBase64 = imageMime ? w.display.image!.base64 : null;
    this.db
      .query(
        `INSERT OR IGNORE INTO request (id, kind, asker, title, body, payload, actions, urgency, topic, created, expires, ask, state, image_mime, image_base64, require_phone, external)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'waiting', ?, ?, ?, 1)`,
      )
      .run(w.id, kind, asker, title, body, payload, JSON.stringify(actions), urgency, created, expires, w.ask, imageMime, imageBase64, w.requirePhone || phoneOnly(kind) || (kind === 'press' && !imageMime) ? 1 : 0);
    const chat = approvalChatOf(kind, asker);
    this.notices?.raise({ id: w.id, title, body, asker, kind, urgency, at: created, chatSlug: chat.slug, chatId: chat.id, chatName: chat.name });
    this.emitChange(w.id, kind, asker);
    return this.get(w.id);
  }

  /** A mirrored (or hub-originated) request ended on dither-accounts without a device answer (expired, cancelled, denied). */
  ended(e: MirroredEnded): boolean {
    const r = this.row(e.id);
    if (!r || r.state !== 'waiting') return false;
    if (e.outcome === 'denied') {
      return this.close(e.id, { state: 'answered', action: 'deny', message: e.message ?? null, signed: 0, via: 'page', answered_at: this.now() }, null);
    }
    return this.close(e.id, { state: e.outcome === 'expired' ? 'expired' : 'cancelled', cancel_reason: e.message ?? null }, null);
  }

  /** The same rows feed the inbox scores, without a device lookup or loading images and payloads. */
  chatSummaries(): ApprovalChatSummary[] {
    if (this.closed) return [];
    this.sweep();
    const rows = this.db.query(`SELECT kind, asker, state, read_at, require_phone, created, answered_at,
      progress, action, message, device_name, title FROM request ORDER BY created DESC LIMIT 1000`).all() as Row[];
    const bySlug = new Map<string, { meta: { id: string; slug: string; name: string }; rows: Row[] }>();
    for (const r of rows) {
      const meta = approvalChatOf(r.kind, r.asker);
      const entry = bySlug.get(meta.slug) ?? { meta, rows: [] };
      entry.rows.push(r);
      bySlug.set(meta.slug, entry);
    }
    const out: ApprovalChatSummary[] = [];
    for (const { meta, rows: list } of bySlug.values()) {
      let waiting = 0;
      let unread = 0;
      let hasPhoneOnly = false;
      for (const r of list) {
        if (r.state === 'waiting') {
          waiting++;
          unread++;
          if (r.require_phone) hasPhoneOnly = true;
        } else if (r.state === 'sent' && !r.read_at) {
          unread++;
        }
      }
      // Latest activity timestamp across created & answered_at.
      let newest = list[0]!;
      let lastAt = Math.max(newest.created, newest.answered_at ?? 0);
      for (const r of list) {
        const t = Math.max(r.created, r.answered_at ?? 0);
        if (t > lastAt) {
          lastAt = t;
          newest = r;
        }
      }
      const status = json<ApprovalProgress | null>(newest.progress, null);
      const lastFromMe = !status && newest.state === 'answered' && !!newest.answered_at && newest.answered_at >= newest.created;
      const lastPreview = lastFromMe
        ? `${newest.action === 'deny' ? 'Denied' : 'Approved'}${newest.message ? `: ${newest.message}` : newest.device_name ? ` on ${newest.device_name}` : ''}`
        : status?.summary ?? newest.title;
      out.push({
        id: meta.id,
        slug: meta.slug,
        name: meta.name,
        waiting,
        unread,
        lastAt,
        lastTitle: newest.title,
        lastPreview,
        lastKind: newest.kind,
        lastState: newest.state,
        lastAction: newest.action ?? null,
        lastFromMe,
        hasPhoneOnly,
      });
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  async chats(): Promise<{ chats: ApprovalChatSummary[]; deskOnline: boolean }> {
    const out = this.chatSummaries();
    const devs = await this.devices().catch(() => []);
    const deskOnline = devs.some((d) => d.kind === 'desk' && d.online);
    return { chats: out, deskOnline };
  }

  /** Chronological messages (oldest → newest) for one approval chat. */
  async chatItems(slug: string, limit = 100): Promise<{ chat: { id: string; slug: string; name: string }; items: ApprovalView[]; deskOnline: boolean; deskPaired: boolean }> {
    this.sweep();
    const clean = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
    const meta = approvalChatOf(clean === 'alerts' ? 'alert' : 'merge', clean);
    const rows = this.db.query('SELECT * FROM request ORDER BY created DESC LIMIT 1000').all() as Row[];
    const matching = rows.filter((r) => approvalChatOf(r.kind, r.asker).slug === clean).slice(0, Math.min(limit, 250)).reverse();
    const devs = await this.devices(matching.some((r) => r.state === 'waiting')).catch(() => null);
    const desks = devs?.filter((d) => d.kind === 'desk' && d.approvalKey && (!d.accountsOnly || clean === 'accounts'));
    if (desks && !desks.some((d) => d.online)) {
      for (const r of matching) if (r.signing) {
        this.db.query('UPDATE request SET signing = NULL WHERE id = ?').run(r.id);
        r.signing = null;
      }
    }
    return { chat: meta, items: matching.map((r) => this.view(r)), deskOnline: !!desks?.some((d) => d.online), deskPaired: desks ? !!desks.length : true };
  }

  /** Marks unread alerts/resolved items in one approval chat as read and clears their notifications. */
  markChatRead(slug: string): number {
    const clean = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
    const now = this.now();
    const rows = this.db.query(`SELECT id, kind, asker FROM request WHERE state != 'waiting' AND read_at IS NULL`).all() as Row[];
    let n = 0;
    for (const r of rows) {
      if (approvalChatOf(r.kind, r.asker).slug !== clean) continue;
      this.db.query('UPDATE request SET read_at = ? WHERE id = ?').run(now, r.id);
      this.notices?.read(r.id);
      n++;
    }
    if (n > 0) this.onChange?.('', `${APPROVAL_CHAT_PREFIX}${clean}`);
    return n;
  }

  /** To the devices, through the manager (again after the manager came back). */
  private send(id: string) {
    const r = this.row(id);
    if (!r || r.state !== 'waiting' || r.external || !this.link) return;
    const display: Display = { kind: r.kind, asker: r.asker, title: r.title, body: r.body, payload: r.payload, urgency: r.urgency, actions: json(r.actions, []) };
    this.link.ask({ ask: r.ask, display, expiresAt: r.expires, requirePhone: !!r.require_phone }).catch((e) => console.warn(`[approvals] sending ${id} to the devices failed: ${(e as Error)?.message ?? e}`));
  }

  /** A signed decision and a merchant confirmation can arrive in either order. */
  progress(p: ApprovalProgress) {
    if (!Number.isSafeInteger(p.revision) || typeof p.final !== 'boolean' || typeof p.summary !== 'string' || p.summary.length > 500) return;
    const updated = this.db.query(
      `UPDATE request SET progress = ?, progress_revision = ?, progress_final = ?
       WHERE id = ? AND external = 1 AND kind = 'purchase' AND progress_revision < ? AND progress_final = 0`,
    ).run(JSON.stringify(p), p.revision, Number(p.final), p.id, p.revision);
    const row = updated.changes && this.row(p.id);
    if (row) this.emitChange(p.id, row.kind, row.asker);
  }

  private async catchUp(ids: string[]) {
    const { answers, ended, progress } = await this.link!.answers(ids);
    for (const p of progress ?? []) this.progress(p);
    for (const a of answers) await this.answered(a);
    // A hub-owned ask interrupted by a manager restart is still ours to resend.
    for (const e of ended ?? []) if (this.row(e.id)?.external) this.ended(e);
  }

  /** The manager is reachable again: catch up answers, resend hub-originated asks, and mirror manager-originated asks. */
  async connected() {
    if (!this.link) return;
    this.deviceCache = null;
    const ids = (this.db.query(`SELECT id FROM request WHERE state = 'waiting' OR (external = 1 AND kind = 'purchase' AND progress_final = 0)`).all() as Row[]).map((r) => r.id as string);
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      try {
        await this.catchUp(batch);
      } catch (e) {
        console.warn(`[approvals] catching up answers failed: ${(e as Error)?.message ?? e}`);
      }
      for (const id of batch) {
        const row = this.row(id);
        if (row?.signing) {
          this.db.query('UPDATE request SET signing = NULL WHERE id = ?').run(id);
          this.emitChange(id, row.kind, row.asker);
        }
        this.send(id);
      }
    }
    if (this.link.waiting) {
      try {
        const { items } = await this.link.waiting();
        for (const w of items) this.mirrored(w);
      } catch (e) {
        console.warn(`[approvals] catching up waiting asks failed: ${(e as Error)?.message ?? e}`);
      }
    }
  }

  cancel(caller: Caller, id: string, reason: string | null): ApprovalView {
    const r = this.mine(caller, id);
    if (r.state === 'waiting') this.close(id, { state: 'cancelled', cancel_reason: reason?.slice(0, 200) ?? null }, 'cancelled');
    return this.get(id)!;
  }

  private mine(caller: Caller, id: string): Row {
    const r = this.row(id);
    if (!r || ('asker' in caller && r.asker !== caller.asker)) throw new ApprovalError('no such request', 404);
    return r;
  }

  /** Ends a waiting request: kept, its notice read, the devices told, its waiters woken. */
  private close(id: string, set: Record<string, string | number | null>, tell: string | null) {
    const prev = this.row(id);
    const cols = Object.keys(set);
    const res = this.db.query(`UPDATE request SET ${cols.map((c) => `${c} = ?`).join(', ')}, signing = NULL, image_mime = NULL, image_base64 = NULL WHERE id = ? AND state = 'waiting'`).run(...cols.map((c) => set[c]!), id);
    if (!res.changes) return false;
    this.notices?.read(id);
    if (tell && this.link) this.link.cancel(id, tell).catch(() => {});
    this.wake(id);
    if (prev) this.emitChange(id, prev.kind, prev.asker);
    return true;
  }

  private sweep() {
    const now = this.now();
    for (const r of this.db.query(`SELECT id FROM request WHERE state = 'waiting' AND expires <= ?`).all(now) as Row[]) this.close(r.id, { state: 'expired' }, null);
    this.db.query('DELETE FROM request WHERE created < ? AND state != ?').run(now - KEEP_MS, 'waiting');
  }

  // ---------------------------------------------------------------- answers

  /** The devices' approval keys, fresh within a minute (the fingerprint is computed here, not taken from the manager). */
  async devices(fresh = false): Promise<ApprovalDevice[]> {
    if (!this.link) return [];
    if (!fresh && this.deviceCache && this.now() - this.deviceCache.at < 60_000) return this.deviceCache.list;
    const list = (await this.link.devices()).map((d) => ({ ...d, fingerprint: d.approvalKey ? fingerprint(d.approvalKey) : null }));
    this.deviceCache = { at: this.now(), list };
    return list;
  }

  async keysFile(): Promise<string> {
    const list = await this.devices(true);
    const lines = list.filter((d) => d.approvalKey && !d.accountsOnly).map((d) => keysLine({ id: d.id, kind: d.kind, key: d.approvalKey!, fingerprint: fingerprint(d.approvalKey!), name: d.name.replace(/\s+/g, ' ') }));
    return `# device-id  kind  approval-key (SPKI, base64)  fingerprint  name\n# Compare each fingerprint with the one the device shows before trusting a line.\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
  }

  /** A device's answer (the manager's approvals.answer event): checked, then the request's, if it still waits. */
  async answered(a: DeviceAnswer): Promise<boolean> {
    const r = this.row(a.id);
    if (!r || r.state !== 'waiting') return false;
    if (!a.ok) {
      console.log(`[approvals] ${a.id}: ${a.deviceName ?? a.device ?? 'a device'} answered ${a.reason}`);
      if (r.signing && a.device) {
        this.db.query('UPDATE request SET signing = NULL WHERE id = ?').run(a.id);
        this.wake(a.id);
        this.emitChange(a.id, r.kind, r.asker);
      }
      return false;
    }
    const actions = json<ActionDef[]>(r.actions, []);
    const def = actions.find((x) => x.id === a.action);
    if (!def) return void console.warn(`[approvals] ${a.id}: ${a.device} answered an action it was not offered`), false;
    const message = typeof a.message === 'string' && a.message ? a.message.slice(0, MAX_MESSAGE) : null;
    let statement: string | null = null;
    let signature: string | null = null;
    let deviceKind = a.deviceKind ?? 'unknown';
    if ((r.require_phone || r.kind === 'bitwarden') && a.action !== 'deny' && !a.signature) return false;
    if (a.signature) {
      const dev = (await this.devices(true)).find((d) => d.id === a.device);
      if (r.require_phone && a.action !== 'deny' && dev?.kind !== 'phone') return false;
      if (dev?.accountsOnly && !r.external) return false;
      if ((r.kind === 'deskcheck' || r.kind === 'bitwarden') && a.action !== 'deny' && dev?.kind !== 'desk') return false;
      deviceKind = dev?.kind ?? 'unknown';
      statement = statementText({ ...askOf(r), action: a.action, messageSha256: messageHash(message), device: a.device, signed: a.signed });
      const c = dev?.approvalKey ? await checkSigned(statement, a.signature, [{ id: dev.id, kind: dev.kind, key: dev.approvalKey, fingerprint: '', name: dev.name }], { ask: askOf(r) }) : { ok: false, reason: 'the device has no approval key here' };
      if (!c.ok) return void console.warn(`[approvals] ${a.id}: a signature from ${a.device} does not check out (${c.reason}): ignored`), false;
      signature = a.signature;
    } else if (def.needs === 'signed') return void console.warn(`[approvals] ${a.id}: ${a.device} answered ${a.action} without a signature: ignored`), false;
    return this.close(
      a.id,
      { state: 'answered', action: a.action, message, signed: signature ? 1 : 0, device: a.device, device_name: a.deviceName ?? a.device, device_kind: deviceKind, via: 'device', statement, signature, answered_at: this.now() },
      'answered',
    );
  }

  /**
   * The page's answer (your session). An action that needs no signature is answered here; one that does goes to the
   * laptop signer as an intent, when one holds it, and waits for your finger.
   */
  async pageAnswer(id: string, action: string, message: string | null): Promise<{ answered: boolean; signing: boolean }> {
    const r = this.row(id);
    if (!r) throw new ApprovalError('no such request', 404);
    if (r.state !== 'waiting') throw new ApprovalError(`it is ${r.state} already`, 409);
    if (r.expires <= this.now()) {
      this.sweep();
      throw new ApprovalError('this request expired', 409);
    }
    const def = json<ActionDef[]>(r.actions, []).find((x) => x.id === action);
    if (!def) throw new ApprovalError('not one of its actions');
    const msg = message?.trim() ? message.trim().slice(0, MAX_MESSAGE) : null;
    if (r.require_phone && action !== 'deny') throw new ApprovalError(`${def.label} requires your phone`, 409);
    if (def.needs === 'any') {
      if (r.external) {
        if (action !== 'deny') throw new ApprovalError('this action needs a device', 409);
        const receipt = await this.link?.deny?.(id, msg).catch(() => null);
        if (!receipt?.denied) {
          if (this.link) await this.catchUp([id]).catch(() => {});
          const current = this.row(id);
          if (current?.state === 'waiting') throw new ApprovalError('Denial not confirmed. This request may still be active. Try Deny again.', 503);
          if (current?.action !== 'deny') throw new ApprovalError('The request ended before the denial was confirmed.', 409);
          return { answered: true, signing: false };
        }
      }
      this.close(id, { state: 'answered', action, message: msg, signed: 0, via: 'page', answered_at: this.now() }, r.external ? null : 'answered');
      return { answered: true, signing: false };
    }
    if (r.signing) throw new ApprovalError('The reader is already waiting for a fingerprint.', 409);
    if (this.db.query("SELECT 1 FROM request WHERE state = 'waiting' AND signing IS NOT NULL LIMIT 1").get())
      throw new ApprovalError('The fingerprint reader is busy with another request. Finish that one first.', 409);
    if (r.external && r.kind === 'press' && !validPreview(r.payload, r.image_mime, r.image_base64)) throw new ApprovalError('No verified preview is available.', 409);
    // Set this before sending. A quick reply (including a busy reader) can arrive before intent() resolves.
    this.db.query('UPDATE request SET signing = ? WHERE id = ?').run(action, id);
    const sent = this.link ? await this.link.intent(id, action, msg).catch(() => ({ sent: 0 })) : { sent: 0 };
    const current = this.row(id);
    if (current?.state !== 'waiting') return { answered: current?.state === 'answered', signing: false };
    if (!sent.sent) {
      this.db.query('UPDATE request SET signing = NULL WHERE id = ?').run(id);
      throw new ApprovalError(`${def.label} needs a signature. No laptop signer is online. Answer on your phone.`, 409);
    }
    if (!current.signing) throw new ApprovalError('The laptop could not sign. Try again or use your phone.', 409);
    this.wake(id);
    this.emitChange(id, r.kind, r.asker);
    return { answered: false, signing: true };
  }

  // ---------------------------------------------------------------- waiting for an answer

  private wake(id: string) {
    const w = this.waiters.get(id);
    if (!w) return;
    this.waiters.delete(id);
    for (const f of w) f();
  }

  /** Resolves when the request changes, or after `ms`. */
  waitFor(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? this.waiters.set(id, new Set()).get(id)!;
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      set.add(done);
    });
  }

  // ---------------------------------------------------------------- routes

  private buildRouter(): Router<{ caller: Caller }> {
    const r = new Router<{ caller: Caller }>(APPROVALS_MAX_BODY_BYTES);
    const readObj = (json: <T = Record<string, unknown>>(maxBytes?: number, opts?: { allowEmpty?: boolean; requireObject?: boolean }) => Promise<T>) =>
      json<Record<string, unknown>>(APPROVALS_MAX_BODY_BYTES, { requireObject: true });

    r.post('/api/approvals', async ({ ctx, json }) => Response.json(this.create(ctx.caller, await readObj(json)), { status: 201 }));
    r.get('/api/approvals', ({ url, ctx }) => {
      const state = url.searchParams.get('state') ?? undefined;
      const topic = url.searchParams.get('topic') ?? undefined;
      // By topic (a review branch's latest request), any asker may read: an agent reads the answer the bot's request got.
      return Response.json({ items: this.list({ state, topic, asker: 'asker' in ctx.caller && !topic ? ctx.caller.asker : undefined }) });
    });
    r.get('/api/approvals/keys', async () => {
      if (!this.link) throw new ApprovalError('no devices: this hub has no manager', 503);
      return new Response(await this.keysFile(), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    });
    r.get('/api/approvals/devices', async ({ ctx }) => {
      if ('asker' in ctx.caller) throw new ApprovalError('no such approvals route', 404);
      return Response.json({ devices: await this.devices(true) });
    });
    r.get('/api/approvals/chats', async ({ ctx }) => {
      if ('asker' in ctx.caller) throw new ApprovalError('no such approvals route', 404);
      return Response.json(await this.chats());
    });
    r.get(/^\/api\/approvals\/chats\/([a-z0-9-]{1,64})$/, async ({ url, ctx, match }) => {
      if ('asker' in ctx.caller) throw new ApprovalError('no such approvals route', 404);
      const limit = Number(url.searchParams.get('limit') ?? 100) || 100;
      return Response.json(await this.chatItems(match[1]!, limit));
    });
    r.post(/^\/api\/approvals\/chats\/([a-z0-9-]{1,64})\/read$/, async ({ ctx, match }) => {
      if ('asker' in ctx.caller) throw new ApprovalError('no such approvals route', 404);
      return Response.json({ read: this.markChatRead(match[1]!) });
    });
    r.get(/^\/api\/approvals\/(apv_[A-Za-z0-9_-]{22})$/, async ({ url, ctx, match }) => {
      const id = match[1]!;
      this.mine(ctx.caller, id);
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), MAX_WAIT_S);
      if (wait > 0 && this.get(id)?.state === 'waiting') await this.waitFor(id, wait * 1000);
      return Response.json(this.get(id));
    });
    r.post(/^\/api\/approvals\/(apv_[A-Za-z0-9_-]{22})\/cancel$/, async ({ ctx, match, json }) => {
      const b = await readObj(json);
      return Response.json(this.cancel(ctx.caller, match[1]!, typeof b.reason === 'string' ? b.reason : null));
    });
    r.post(/^\/api\/approvals\/(apv_[A-Za-z0-9_-]{22})\/answer$/, async ({ ctx, match, json }) => {
      if ('asker' in ctx.caller || !ctx.caller.page) throw new ApprovalError('answers come from a device or from the page', 403);
      const b = await readObj(json);
      const res = await this.pageAnswer(match[1]!, typeof b.action === 'string' ? b.action : '', typeof b.message === 'string' ? b.message : null);
      return Response.json({ ...res, request: this.get(match[1]!) });
    });
    return r;
  }

  /** /api/approvals… for a caller already known (an asker's token, your session or the service token). */
  async route(req: Request, url: URL, caller: Caller): Promise<Response> {
    try {
      const res = await this.router.dispatch(req, url, { caller });
      return res ?? Response.json({ error: 'no such approvals route' }, { status: 404 });
    } catch (e) {
      if (e instanceof ApprovalError) return Response.json({ error: e.message }, { status: e.status });
      throw e;
    }
  }
}

function askOf(r: Row): Ask {
  return { id: r.id, kind: r.kind, asker: r.asker, created: r.created, expires: r.expires, payloadSha256: sha256hex(r.payload), displaySha256: displayHash(r.title, r.body) };
}

/** The asker's actions, checked; `deny` always among them, needing no signature. Default: approve (signed) and deny. */
function actionsOf(raw: unknown): ActionDef[] {
  const label = (id: string) => id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
  let list: ActionDef[] = [];
  if (Array.isArray(raw) && raw.length) {
    if (raw.length > 8) throw new ApprovalError('at most 8 actions');
    for (const a of raw as Record<string, unknown>[]) {
      if (!a || typeof a.id !== 'string' || !NAME_RE.test(a.id)) throw new ApprovalError('an action id is a-z, 0-9 and -, at most 32');
      if (list.some((x) => x.id === a.id)) throw new ApprovalError(`action ${a.id} twice`);
      const needs: Needs = a.needs === 'any' ? 'any' : 'signed';
      list.push({ id: a.id, label: typeof a.label === 'string' && a.label.trim() ? cleanTitle(a.label).slice(0, 40) : label(a.id), needs: a.id === 'deny' ? 'any' : needs });
    }
  } else list = [{ id: 'approve', label: 'Approve', needs: 'signed' }];
  if (!list.some((a) => a.id === 'deny')) list.push({ id: 'deny', label: 'Deny', needs: 'any' });
  return list;
}
