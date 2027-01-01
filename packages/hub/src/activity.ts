/**
 * The activity log (docs/activity.md): every stay on a screen or place, as the devices measure it, and what each
 * notification led to. Labelled data for triage and the planned local decision model, kept on the hub only and
 * never sent to other clients. Ids, times and counts: never what was said or searched.
 *
 * Devices send visits with an id of their own and send them again while they last; the hub keeps the latest of
 * each (counts and times only grow), so a resent batch changes nothing. Notifications get an id here that rides
 * in the push payload; devices report what happened to it, and a visit that started from a tap names it.
 */
import type * as P from '@dither-chat/protocol';
import { DEFAULT_ACTIVITY, NOTIFICATION_EVENTS, RETENTION_CHOICES, VISIT_EXITS, VISIT_SOURCES, VISIT_VIEWS } from '@dither-chat/protocol';
import { preferences } from './preferences.ts';
import { attemptSql, messageOutcome } from './notification-attempts.ts';
import type { Store } from './store.ts';
import type { NumericFeatures } from './interact.ts';
import { sliced, whole, type SliceOptions } from './slices.ts';

/** What the activity log heard from a device about a notification (`noted`). */
export interface DeviceWord {
  event: string;
  notificationId?: string;
  conversationId: string | null;
  messageId?: string | null;
  kind?: string;
  device: string;
  at: number;
}

type Row = Record<string, any>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Opened within this long of a push (or of the last message of a burst nobody was pushed for) counts as opened. */
export const OPEN_WINDOW = HOUR;
/** A message from you within this long of opening counts as a reply. */
const REPLY_AFTER = 10 * MIN;
/** Unpushed messages closer together than this are one burst: one chance to open the chat anyway. */
const BURST_GAP = 30 * MIN;
/** Features look back this far. */
const FEATURE_WINDOW = 90 * DAY;
/** Features are worked out again after this long (the lookback window is 90 days). */
const FEATURE_TTL = 30 * MIN;
/** Hard caps, whatever the retention: the oldest rows go first. */
const MAX_VISITS = 200_000;
const MAX_NOTIFICATIONS = 100_000;
const MAX_FORYOU = 200_000;
const PRUNE_EVERY = 10 * MIN;
const PRUNE_BATCH = 500;
/**
 * How long a notification's words (its title, body and lines) are kept beside it, for the Notification calibration
 * page to draw it again: a little longer than a question waits there (checkin.ts EXPIRE_AFTER). Then they are cleared.
 */
export const WORDS_KEPT = 15 * DAY;
const SURFACES: readonly P.SeenSurface[] = ['heads_up', 'shade', 'lock', 'list_row', 'browser', 'toast'];
const SOUNDS: readonly P.SeenSound[] = ['sound', 'vibrate', 'silent'];

/** A device's word on where it showed a notification, codes only; null when it said nothing usable. */
function cleanSeen(v: unknown): P.NotificationSeen | null {
  if (!v || typeof v !== 'object') return null;
  const x = v as Record<string, unknown>;
  const out: P.NotificationSeen = {};
  if (SURFACES.includes(x.surface as P.SeenSurface)) out.surface = x.surface as P.SeenSurface;
  if (SOUNDS.includes(x.sound as P.SeenSound)) out.sound = x.sound as P.SeenSound;
  for (const k of ['locked', 'screenOn', 'pageOpen'] as const) if (typeof x[k] === 'boolean') out[k] = x[k] as boolean;
  if (Array.isArray(x.beside)) out.beside = x.beside.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 128).slice(0, 12);
  return Object.keys(out).length ? out : null;
}

const EVENT_COLUMN: Partial<Record<P.NotificationEventKind, string>> = {
  delivered: 'delivered_at',
  shown: 'shown_at',
  suppressed: 'suppressed_at',
  tapped: 'tapped_at',
  dismissed: 'dismissed_at',
  replied: 'replied_at',
};

/** Identities that are you: the accounts' own, and the identities of the person marked as you. */
const SELF = `(SELECT self_identity FROM account WHERE self_identity IS NOT NULL UNION SELECT i.id FROM person p CROSS JOIN identity i ON i.person_id = p.id WHERE p.is_self = 1)`;

/** A registration a push went to (push.ts `notify`). */
export interface SentTo {
  id: string;
  label: string;
  android: boolean;
  sounds?: boolean;
  ok: boolean;
}

/** What a notification looked like beyond its title and body (the payload's grouped lines, its chat, its tier). */
export interface ComposedLook {
  network?: string;
  icon?: string;
  tier: 'push' | 'quiet' | 'digest';
  count?: number;
  conv?: { title: string; shape: 'direct' | 'group' | 'channel' };
  lines?: { author: string; body: string; ts?: number }[];
  keep?: boolean;
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v && v.length <= max ? v : null);
const int = (v: unknown, lo: number, hi: number): number => Math.min(Math.max(Math.floor(Number(v) || 0), lo), hi);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

type Observations = NonNullable<P.VisitRecord['observations']>;

/** Rebuild from the allowed numeric fields and opaque keys. Never persist client-provided search strings. */
function cleanObservations(input: Observations, duration: number): Observations {
  const out: Observations = {};
  const offset = (x: unknown) => int(x, 0, duration);
  const id = (x: unknown): x is string => typeof x === 'string' && /^[\w:.@/-]{1,150}$/.test(x);
  const search = input.search;
  if (search && (search.kind === 'chat' || search.kind === 'message')) {
    out.search = { kind: search.kind, originalRank: search.originalRank == null ? null : int(search.originalRank, 0, 1_000_000) };
  }
  if (Array.isArray(input.rows)) {
    out.rows = [];
    for (const r of input.rows.slice(0, 80)) if (Array.isArray(r) && id(r[0])) out.rows.push([r[0], offset(r[1]), offset(r[2]), int(r[3], 1, 65535), int(r[4], 0, 1_000_000)]);
  }
  if (Array.isArray(input.messages)) {
    out.messages = [];
    for (const m of input.messages.slice(0, 100)) if (Array.isArray(m) && id(m[0])) out.messages.push([m[0], offset(m[1]), offset(m[2]), int(m[3], 1, 65535)]);
  }
  if (Array.isArray(input.away)) {
    out.away = [];
    for (const a of input.away.slice(-16)) if (Array.isArray(a)) out.away.push([offset(a[0]), a[1] == null ? null : offset(a[1])]);
  }
  if (input.firstSent != null) out.firstSent = offset(input.firstSent);
  return out;
}

/** Hub-side sanity for one visit from a device, or null to drop it. */
export function cleanVisit(v: Partial<P.VisitRecord>, now: number): P.VisitRecord | null {
  const id = str(v?.id, 64);
  const device = str(v?.device, 64);
  if (!id || !device || !VISIT_VIEWS.includes(v.view as P.VisitView)) return null;
  const clamp = (t: unknown) => Math.min(Math.max(Number(t) || now, now - 30 * DAY), now + MIN);
  const start = clamp(v.start);
  const end = Math.max(start, clamp(v.end));
  // Never more in use than the stay was long (plus a tick of slack), nor more than a day.
  const active = Math.min(Math.max(Number(v.active) || 0, 0), (end - start) / 1000 + 60, 86_400);
  return {
    id,
    device,
    deviceLabel: str(v.deviceLabel, 80),
    view: v.view as P.VisitView,
    conversationId: str(v.conversationId, 200),
    spaceId: str(v.spaceId, 200),
    personId: str(v.personId, 200),
    start,
    end,
    active: Math.round(active * 10) / 10,
    source: VISIT_SOURCES.includes(v.source as P.VisitSource) ? (v.source as P.VisitSource) : 'other',
    pushId: str(v.pushId, 64),
    rank: v.rank == null ? null : int(v.rank, 0, 100_000),
    score: num(v.score),
    needs: typeof v.needs === 'boolean' ? v.needs : null,
    shadowRank: v.shadowRank == null ? null : int(v.shadowRank, 0, 100_000),
    depth: v.depth == null ? null : int(v.depth, 0, 100_000),
    readToId: str(v.readToId, 200),
    readToTs: num(v.readToTs),
    sent: int(v.sent, 0, 10_000),
    reactions: int(v.reactions, 0, 10_000),
    history: int(v.history, 0, 10_000),
    threads: int(v.threads, 0, 10_000),
    attachments: int(v.attachments, 0, 10_000),
    next: VISIT_VIEWS.includes(v.next as P.VisitView) ? (v.next as P.VisitView) : null,
    closed: !!v.closed,
    seenToTs: num(v.seenToTs),
    owedSince: num(v.owedSince),
    owedShown: typeof v.owedShown === 'boolean' ? v.owedShown : null,
    typed: int(v.typed, 0, 100_000),
    draftLeft: typeof v.draftLeft === 'boolean' ? v.draftLeft : null,
    ...(v.observations ? { observations: cleanObservations(v.observations, end - start) } : {}),
    exit: VISIT_EXITS.includes(v.exit as P.VisitExit) ? (v.exit as P.VisitExit) : null,
  };
}

/** Hub-side sanity for one inbox action from a device, or null to drop it. */
function cleanAction(a: Partial<P.InboxAction>, now: number): P.InboxAction | null {
  const id = str(a?.id, 64);
  const device = str(a?.device, 64);
  const targetId = str(a?.targetId, 200);
  if (!id || !device || !targetId || a.action !== 'read' || (a.targetKind !== 'conversation' && a.targetKind !== 'mail')) return null;
  const at = Math.min(Math.max(Number(a.at) || now, now - 30 * DAY), now + MIN);
  return { id, device, action: a.action, targetKind: a.targetKind, targetId, at, owedSince: num(a.owedSince) };
}

// ------------------------------------------------------------------ derivation, pure

export interface FeatureInput {
  pushes: { id: string; sentAt: number; tappedAt: number | null; visitId: string | null }[];
  /** Live messages from others, and whether triage pushed them. */
  incoming: { ts: number; pushed: boolean }[];
  visits: { id: string; start: number; end: number; active: number }[];
  /** When you wrote here. */
  own: number[];
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const rate = (k: number, n: number) => (n ? k / n : null);

/** Visits spanning `t`: you were already there. */
const present = (visits: FeatureInput['visits'], t: number) => visits.some((v) => v.start <= t && t <= v.end);

/** What one push led to: opened (tap or any visit within OPEN_WINDOW), after how long, the dwell, a reply. Null while you were already there. */
export function pushOutcome(p: FeatureInput['pushes'][number], x: Pick<FeatureInput, 'visits' | 'own'>) {
  if (present(x.visits, p.sentAt) && !p.tappedAt) return null;
  const linked = p.visitId ? x.visits.find((v) => v.id === p.visitId) : undefined;
  const after = x.visits.find((v) => v.start >= p.sentAt && v.start <= p.sentAt + OPEN_WINDOW);
  const visit = linked ?? after ?? null;
  const openAt = Math.min(p.tappedAt ?? Infinity, visit?.start ?? Infinity);
  if (!Number.isFinite(openAt)) return { opened: false, tapped: false, timeToOpen: null, dwell: null, replied: false };
  return {
    opened: true,
    tapped: !!p.tappedAt,
    timeToOpen: Math.max(0, openAt - p.sentAt),
    dwell: visit?.active ?? null,
    replied: x.own.some((t) => t >= openAt && t <= openAt + REPLY_AFTER),
  };
}

/** Runs of unpushed messages, split where they pause for BURST_GAP or a push comes between. */
export function bursts(incoming: FeatureInput['incoming']): { first: number; last: number }[] {
  const out: { first: number; last: number }[] = [];
  let cur: { first: number; last: number } | null = null;
  for (const m of [...incoming].sort((a, b) => a.ts - b.ts)) {
    if (m.pushed) {
      cur = null;
      continue;
    }
    if (cur && m.ts - cur.last <= BURST_GAP) cur.last = m.ts;
    else out.push((cur = { first: m.ts, last: m.ts }));
  }
  return out;
}

/** Binary search: first index i in sorted array `xs` with `key(xs[i]) >= target`. */
function lowerBound<T>(xs: T[], target: number, key: (x: T) => number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(xs[mid]!) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The features of one place from its log (docs/activity.md). */
export function placeFeatures(kind: P.PlaceActivity['kind'], id: string, x: FeatureInput): P.PlaceActivity {
  const visits = [...x.visits].sort((a, b) => a.start - b.start);
  const own = [...x.own].sort((a, b) => a - b);
  // Precompute prefix max of visit end times + id map so present/open/reply lookups are O(log N) instead of O(N).
  const visitMaxEnd = new Array<number>(visits.length);
  const visitsById = new Map<string, FeatureInput['visits'][number]>();
  let maxEnd = -Infinity;
  for (let i = 0; i < visits.length; i++) {
    const v = visits[i]!;
    if (v.end > maxEnd) maxEnd = v.end;
    visitMaxEnd[i] = maxEnd;
    if (!visitsById.has(v.id)) visitsById.set(v.id, v);
  }
  const wasPresent = (t: number): boolean => {
    const hi = lowerBound(visits, t + 1, (v) => v.start);
    return hi > 0 && visitMaxEnd[hi - 1]! >= t;
  };
  let pushes = 0;
  let tapped = 0;
  let opened = 0;
  let replied = 0;
  const times: number[] = [];
  const dwells: number[] = [];
  for (const p of x.pushes) {
    if (wasPresent(p.sentAt) && !p.tappedAt) continue;
    pushes++;
    if (p.tappedAt) tapped++;
    const linked = p.visitId ? visitsById.get(p.visitId) : undefined;
    const vi = lowerBound(visits, p.sentAt, (v) => v.start);
    const after = vi < visits.length && visits[vi]!.start <= p.sentAt + OPEN_WINDOW ? visits[vi] : undefined;
    const visit = linked ?? after ?? null;
    const openAt = Math.min(p.tappedAt ?? Infinity, visit?.start ?? Infinity);
    if (!Number.isFinite(openAt)) continue;
    opened++;
    times.push(Math.max(0, openAt - p.sentAt));
    if (visit?.active != null) dwells.push(visit.active);
    const oi = lowerBound(own, openAt, (t) => t);
    if (oi < own.length && own[oi]! <= openAt + REPLY_AFTER) replied++;
  }
  const pushTimes = x.pushes.map((p) => p.sentAt).sort((a, b) => a - b);
  let unpushed = 0;
  let openedAnyway = 0;
  for (const b of bursts(x.incoming)) {
    if (wasPresent(b.first)) continue;
    const vi = lowerBound(visits, b.first, (v) => v.start);
    const open = vi < visits.length && visits[vi]!.start <= b.last + OPEN_WINDOW ? visits[vi]! : undefined;
    // A push that came before the open had a hand in it: not a clean example either way.
    if (open) {
      const pi = lowerBound(pushTimes, b.first, (t) => t);
      if (pi < pushTimes.length && pushTimes[pi]! <= open.start) continue;
    }
    unpushed++;
    if (open) openedAnyway++;
  }
  return {
    kind,
    id,
    pushes,
    tapped,
    opened,
    tapRate: rate(tapped, pushes),
    openRate: rate(opened, pushes),
    medianTimeToOpen: median(times),
    medianDwell: median(dwells),
    repliedAfterOpen: replied,
    replyAfterOpenRate: rate(replied, opened),
    unpushedBursts: unpushed,
    openedWithoutPush: openedAnyway,
    openedWithoutPushRate: rate(openedAnyway, unpushed),
    visits: visits.length,
    activeSeconds: Math.round(visits.reduce((n, v) => n + v.active, 0)),
  };
}

const ago = (ms: number) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 90 * MIN ? `${Math.round(ms / MIN)} min` : `${Math.round(ms / HOUR)} h`);

/** One sentence for triage's reasons, or null with too little to say. */
export function describeActivity(f: P.PlaceActivity): string | null {
  const parts: string[] = [];
  if (f.pushes >= 3) parts.push(`you opened ${f.opened} of ${f.pushes} pushes${f.medianTimeToOpen != null ? `, usually within ${ago(f.medianTimeToOpen)}` : ''}`);
  if (f.opened >= 3 && f.replyAfterOpenRate != null) parts.push(`replied after ${Math.round(f.replyAfterOpenRate * 100)}% of them`);
  if (f.unpushedBursts >= 3) parts.push(`opened it unprompted ${f.openedWithoutPush} of ${f.unpushedBursts} times`);
  return parts.length ? `Activity: ${parts.join('; ')}` : null;
}

// ------------------------------------------------------------------ the store

/** `reminder`: a calendar reminder from before calendar accounts, with no message or conversation (old rows; now a reminder is a message). */
type NotificationKind = 'message' | 'held' | 'digest' | 'request' | 'reminder' | 'ring';
/** Why a push was not sent (`push_skip`). */
type PushSkip = 'watched' | 'capped' | 'read' | 'stale';

export interface Features {
  conversation: P.PlaceActivity;
  /** A DM: everything with that person, over all their networks. */
  person: P.PlaceActivity | null;
  /** Interaction features as of the message (interact.ts), for the candidate model's training. */
  x?: NumericFeatures;
}

export class ActivityStore {
  usingChat?: (now: number) => boolean;
  private lastPrune = 0;
  private pruning: Promise<number> | null = null;
  private sweptOrphans = false;
  /** How `pruneSliced` shares the hub's thread (slices.ts); a test's clock and pauses. */
  pruneSlices: SliceOptions = {};
  private cache = new Map<string, { at: number; v: Features | null }>();
  private inflight = new Map<string, Promise<Features | null>>();
  /** DITHER_ACTIVITY_FEATURES: triage adds the features to its reasons and keeps them with each decision. */
  featuresInTriage: boolean;
  /** Told each new word from a device about a notification: a tap or a swipe ends a phone list row (phonelist.ts). */
  noted: ((w: DeviceWord) => void) | null = null;

  constructor(
    private store: Store,
    opts: { featuresInTriage?: boolean } = {},
  ) {
    this.featuresInTriage = !!opts.featuresInTriage;
  }

  private get db() {
    return this.store.db;
  }

  // ---------------------------------------------------------------- settings

  settings(): P.ActivitySettings {
    const r = this.db.query(`SELECT value FROM meta WHERE key = 'activity_settings'`).get() as Row | null;
    try {
      return { ...DEFAULT_ACTIVITY, ...(r ? JSON.parse(r.value) : {}) };
    } catch {
      return { ...DEFAULT_ACTIVITY };
    }
  }

  setSettings(p: Partial<P.ActivitySettings>, now = Date.now()): P.ActivitySettings {
    const cur = this.settings();
    const next: P.ActivitySettings = {
      enabled: typeof p.enabled === 'boolean' ? p.enabled : cur.enabled,
      retentionDays: RETENTION_CHOICES.includes(Number(p.retentionDays) as any) ? Number(p.retentionDays) : cur.retentionDays,
    };
    this.db.query(`INSERT OR REPLACE INTO meta (key, value) VALUES ('activity_settings', ?)`).run(JSON.stringify(next));
    if (next.retentionDays < cur.retentionDays) this.prune(now, true);
    return next;
  }

  get enabled() {
    return this.settings().enabled;
  }

  info(): P.ActivityInfo {
    const count = (t: string) => (this.db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as Row).n as number;
    const oldest = this.db.query('SELECT MIN(t) AS t FROM (SELECT MIN(start_at) AS t FROM visit UNION ALL SELECT MIN(sent_at) FROM notification)').get() as Row;
    return { settings: this.settings(), visits: count('visit'), notifications: count('notification'), oldest: oldest?.t ?? null, featuresInTriage: this.featuresInTriage };
  }

  // ---------------------------------------------------------------- notifications

  /** A new notification's id, for the payload; null when the log is off (then nothing is recorded). */
  notification(n: { kind: NotificationKind; tier?: ComposedLook['tier']; messageId?: string | null; conversationId?: string | null }, now = Date.now()): string | null {
    if (!this.enabled) return null;
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(9))).toString('base64url');
    const active = this.usingChat?.(now);
    this.db.query('INSERT INTO notification (id, kind, message_id, conversation_id, sent_at, app_active, tier) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, n.kind, n.messageId ?? null, n.conversationId ?? null, now, active == null ? null : +active, n.tier ?? null);
    this.changed(n.conversationId);
    this.maybePrune(now);
    return id;
  }

  /** A push not sent (`push_skip`): the chat was watched on a computer, or a silent Conversation within its ten minutes. */
  skipped(s: { messageId: string; conversationId: string; why: PushSkip }, now = Date.now()) {
    if (!this.enabled) return;
    this.db.query('INSERT INTO push_skip (message_id, conversation_id, why, at) VALUES (?, ?, ?, ?)').run(s.messageId, s.conversationId, s.why, now);
  }

  /**
   * How many push registrations it went to, how many push servers took it, and whether it sounded there (`alert`: an
   * alert's first push of a burst, a ring; the scorecard's sounds a day, docs/scorecard.md). `to`: each registration,
   * kept for where you saw it (notification_device).
   */
  sent(id: string, r: { devices: number; accepted: number; to?: SentTo[] }, alert?: boolean) {
    const anySound = r.to?.some((t) => t.sounds !== undefined) ? r.to.some((t) => t.ok && t.sounds) : alert;
    this.db.query('UPDATE notification SET devices = ?, accepted = ?, alert = ? WHERE id = ?').run(r.devices, r.accepted, anySound === undefined ? null : +anySound, id);
    if (!r.to?.length) return;
    const put = this.db.query('INSERT OR REPLACE INTO notification_device (notification_id, device, label, android, sounds, ok) VALUES (?, ?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const t of r.to!.slice(0, 50)) put.run(id, t.id, t.label.slice(0, 80), +t.android, +(t.sounds ?? !!alert), +t.ok);
    })();
  }

  /** A durable delivery can finish one device at a time. A retry replaces that device's result. */
  sentOne(id: string, t: SentTo) {
    // The activity log can be cleared while a job is in flight.
    this.db.query(`INSERT OR REPLACE INTO notification_device (notification_id, device, label, android, sounds, ok)
      SELECT id, ?, ?, ?, ?, ? FROM notification WHERE id = ?`).run(t.id, t.label.slice(0, 80), +t.android, +!!t.sounds, +t.ok, id);
    this.db.query(`UPDATE notification SET (devices, accepted, alert) =
      (SELECT COUNT(*), SUM(ok), MAX(ok AND sounds) FROM notification_device WHERE notification_id = ?)
      WHERE id = ?`).run(id, id);
  }

  /**
   * The words a notification went out with, and the moment (docs/notifications.md, "Where you saw it"): what the
   * devices drew, so the Notification calibration page can draw it again. Kept WORDS_KEPT, then cleared.
   */
  composed(id: string, c: { title: string; body: string; look: ComposedLook; computerInUse: boolean | null }) {
    this.db
      .query(`UPDATE notification SET title = ?, body = ?, look = ?, computer_in_use = ? WHERE id = ?
              AND NOT EXISTS (SELECT 1 FROM message WHERE id = notification.message_id AND deleted = 1)
              AND NOT EXISTS (SELECT 1 FROM message_forget WHERE message_id = notification.message_id)`)
      .run(c.title.slice(0, 200), c.body.slice(0, 1000), JSON.stringify(c.look), c.computerInUse === null ? null : +c.computerInUse, id);
  }

  /** What devices say happened. Each device's first word on each event counts; repeats change nothing. */
  events(events: Partial<P.NotificationEvent>[], now = Date.now()): number {
    if (!this.enabled) return 0;
    let n = 0;
    this.db.transaction(() => {
      for (const e of events.slice(0, 200)) {
        const id = str(e?.id, 64);
        if (!id || !NOTIFICATION_EVENTS.includes(e.event as P.NotificationEventKind)) continue;
        const row = this.db.query('SELECT sent_at, conversation_id, message_id, kind FROM notification WHERE id = ?').get(id) as Row | null;
        if (!row) continue;
        const at = Math.min(Math.max(Number(e.at) || now, row.sent_at), now);
        const seen = cleanSeen(e.seen);
        const r = this.db.query('INSERT OR IGNORE INTO notification_event (notification_id, device, event, at, seen) VALUES (?, ?, ?, ?, ?)').run(id, str(e.device, 64) ?? '', e.event!, at, seen ? JSON.stringify(seen) : null);
        if (!r.changes) continue;
        n++;
        const col = EVENT_COLUMN[e.event as P.NotificationEventKind];
        if (col) this.db.query(`UPDATE notification SET ${col} = MIN(COALESCE(${col}, ?), ?) WHERE id = ?`).run(at, at, id);
        this.changed(row.conversation_id);
        this.noted?.({
          event: e.event!,
          notificationId: id,
          conversationId: row.conversation_id,
          messageId: row.message_id ?? null,
          kind: row.kind,
          device: str(e.device, 64) ?? '',
          at,
        });
      }
    })();
    if (n) preferences(this.db).sync(now);
    return n;
  }

  // ---------------------------------------------------------------- visits

  /** A device's batch of visits. The same visit again keeps the latest of everything, so a resent batch changes nothing. */
  visits(raw: Partial<P.VisitRecord>[], now = Date.now()): number {
    if (!this.enabled) return 0;
    let n = 0;
    this.db.transaction(() => {
      for (const r of raw.slice(0, 500)) {
        const v = cleanVisit(r, now);
        if (!v) continue;
        this.db
          .query(
            `INSERT INTO visit (id, device, device_label, view, conversation_id, space_id, person_id, start_at, end_at, active, source, push_id, rank, score, needs,
               depth, read_to_id, read_to_ts, sent, reactions, history, threads, attachments, next_view, closed, updated_at,
               seen_to_ts, owed_since, owed_shown, typed, draft_left, exit, shadow_rank, observations)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
               device_label = COALESCE(excluded.device_label, device_label),
               start_at = MIN(start_at, excluded.start_at), end_at = MAX(end_at, excluded.end_at), active = MAX(active, excluded.active),
               depth = CASE WHEN excluded.depth IS NULL THEN depth ELSE MAX(COALESCE(depth, 0), excluded.depth) END,
               read_to_id = CASE WHEN COALESCE(excluded.read_to_ts, 0) > COALESCE(read_to_ts, 0) THEN excluded.read_to_id ELSE read_to_id END,
               read_to_ts = MAX(COALESCE(read_to_ts, 0), COALESCE(excluded.read_to_ts, 0)),
               sent = MAX(sent, excluded.sent), reactions = MAX(reactions, excluded.reactions), history = MAX(history, excluded.history),
               threads = MAX(threads, excluded.threads), attachments = MAX(attachments, excluded.attachments),
               next_view = COALESCE(next_view, excluded.next_view),
               seen_to_ts = CASE WHEN excluded.seen_to_ts IS NULL THEN seen_to_ts ELSE MAX(COALESCE(seen_to_ts, 0), excluded.seen_to_ts) END,
               owed_since = COALESCE(owed_since, excluded.owed_since), owed_shown = COALESCE(owed_shown, excluded.owed_shown),
               typed = MAX(typed, excluded.typed), shadow_rank = COALESCE(shadow_rank, excluded.shadow_rank),
               -- What the stay ended as: a closed stay's word stands against a late copy from before it closed.
               draft_left = CASE WHEN closed = 1 AND excluded.closed = 0 THEN draft_left ELSE COALESCE(excluded.draft_left, draft_left) END,
               observations = CASE WHEN excluded.end_at < end_at OR (closed = 1 AND excluded.closed = 0) THEN observations ELSE COALESCE(excluded.observations, observations) END,
               exit = CASE WHEN closed = 1 AND excluded.closed = 0 THEN exit ELSE excluded.exit END,
               closed = MAX(closed, excluded.closed), updated_at = excluded.updated_at`,
          )
          .run(
            v.id, v.device, v.deviceLabel ?? null, v.view, v.conversationId ?? null, v.spaceId ?? null, v.personId ?? null, v.start, v.end, v.active, v.source,
            v.pushId ?? null, v.rank ?? null, v.score ?? null, v.needs == null ? null : +v.needs, v.depth ?? null, v.readToId ?? null, v.readToTs || null,
            v.sent, v.reactions, v.history, v.threads, v.attachments, v.next ?? null, +v.closed, now,
            v.seenToTs ?? null, v.owedSince ?? null, v.owedShown == null ? null : +v.owedShown, v.typed ?? 0, v.draftLeft == null ? null : +v.draftLeft, v.exit ?? null,
            v.shadowRank ?? null, v.observations ? JSON.stringify(v.observations) : null,
          );
        // read_to_ts of 0 means none: MAX above turns a missing one into 0.
        this.db.query('UPDATE visit SET read_to_ts = NULL WHERE id = ? AND read_to_ts = 0').run(v.id);
        if (v.pushId && (v.source === 'notification' || v.source === 'toast')) this.link(v);
        // A tap isn't proof of reading. Count only the exact message after a second on screen, even on another device.
        if (v.observations?.messages?.length) {
          const visible = this.db.query(`UPDATE notification SET visible_at = ? WHERE message_id = ? AND sent_at <= ? AND (visible_at IS NULL OR visible_at > ?)`);
          for (const [id, first, dwell] of v.observations.messages) {
            const at = v.start + first;
            if (dwell >= 1000) visible.run(at, id, at, at);
          }
        }
        // A person's stay counts for each of their DMs.
        if (v.conversationId) this.changed(v.conversationId);
        else if (v.personId) this.changedPerson(v.personId);
        n++;
      }
    })();
    if (n) preferences(this.db).sync(now);
    this.maybePrune(now);
    return n;
  }

  /** A visit that started from a tap: the notification's first visit, and its tap if no device said so. */
  private link(v: P.VisitRecord) {
    const n = this.db.query('SELECT id, sent_at, conversation_id, message_id FROM notification WHERE id = ?').get(v.pushId!) as Row | null;
    if (!n) return;
    this.db.query('UPDATE notification SET visit_id = COALESCE(visit_id, ?) WHERE id = ?').run(v.id, n.id);
    const at = Math.max(v.start, n.sent_at);
    const fresh = this.db.query('INSERT OR IGNORE INTO notification_event (notification_id, device, event, at) VALUES (?, ?, ?, ?)').run(n.id, v.device, 'tapped', at).changes;
    this.db.query('UPDATE notification SET tapped_at = MIN(COALESCE(tapped_at, ?), ?) WHERE id = ?').run(at, at, n.id);
    if (fresh) this.noted?.({ event: 'tapped', conversationId: n.conversation_id ?? null, device: v.device, notificationId: n.id, messageId: n.message_id ?? null, at });
  }

  /** The conversations these notifications were about. */
  conversationsOf(ids: (string | undefined)[]): string[] {
    const out = new Set<string>();
    const q = this.db.query('SELECT conversation_id FROM notification WHERE id = ?');
    for (const id of ids.slice(0, 200)) {
      const cid = typeof id === 'string' ? (q.get(id) as Row | null)?.conversation_id : null;
      if (cid) out.add(cid);
    }
    return [...out];
  }

  /** Features worked out before this change are stale. */
  private changed(cid: string | null | undefined) {
    if (!cid) return;
    this.cache.delete(cid);
    this.inflight.delete(cid);
  }

  /** Evict only a person's direct conversations instead of wiping the whole feature cache. */
  private changedPerson(personId: string) {
    const rows = this.db
      .query(`SELECT DISTINCT c.id FROM conversation c JOIN participant pa ON pa.conversation_id = c.id JOIN identity i ON i.id = pa.identity_id WHERE c.shape = 'direct' AND i.person_id = ?`)
      .all(personId) as Row[];
    for (const r of rows) this.changed(r.id as string);
  }

  private clearCache() {
    this.cache.clear();
    this.inflight.clear();
  }

  // ---------------------------------------------------------------- keeping it bounded

  private maybePrune(now: number) {
    if (now - this.lastPrune < PRUNE_EVERY || this.pruning) return;
    this.lastPrune = now;
    const t = setImmediate(() => {
      this.pruning = this.pruneSliced(now, true)
        .catch(() => 0)
        .finally(() => {
          this.pruning = null;
        });
    });
    t.unref?.();
  }

  /** Drops what is past retention and row caps in bounded batches, yielding between slices so visits never stall. */
  pruneSliced(now = Date.now(), force = false, caps: { visits: number; notifications: number; foryou?: number } = { visits: MAX_VISITS, notifications: MAX_NOTIFICATIONS }, o: SliceOptions = this.pruneSlices): Promise<number> {
    return sliced('activity: prune', this.pruneSteps(now, force, caps), o);
  }

  /** Generator behind `prune` and `pruneSliced`: deletes at most `PRUNE_BATCH` rows per slice. */
  *pruneSteps(now = Date.now(), force = false, caps: { visits: number; notifications: number; foryou?: number } = { visits: MAX_VISITS, notifications: MAX_NOTIFICATIONS }): Generator<number, number> {
    if (!force && now - this.lastPrune < PRUNE_EVERY) return 0;
    this.lastPrune = now;
    const cutoff = now - this.settings().retentionDays * DAY;
    let n = 0;
    let deletedNotifications = 0;

    const drainIds = (selectSql: string, delSql: string, args: unknown[], countAsTotal = true, onDeleted?: (ids: string[]) => void): Generator<number, void> => {
      const db = this.db;
      return (function* () {
        while (true) {
          const batch = (db.query(selectSql).all(...(args as any[])) as Row[]).map((r) => r.id as string);
          if (!batch.length) break;
          const batchJson = JSON.stringify(batch);
          const c = db.transaction(() => {
            onDeleted?.(batch);
            return db.query(delSql).run(batchJson).changes;
          })();
          if (countAsTotal) n += c;
          yield batch.length;
          if (batch.length < PRUNE_BATCH) break;
        }
      })();
    };

    const dropNotifChildren = (ids: string[]) => {
      const idsJson = JSON.stringify(ids);
      this.db.query(`DELETE FROM notification_event WHERE notification_id IN (SELECT value FROM json_each(?))`).run(idsJson);
      this.db.query(`DELETE FROM notification_device WHERE notification_id IN (SELECT value FROM json_each(?))`).run(idsJson);
      deletedNotifications += ids.length;
    };

    // 1. Expired visits (uses visit_end index) and expired notifications (with their child rows).
    yield* drainIds('SELECT id FROM visit WHERE end_at < ? LIMIT ?', 'DELETE FROM visit WHERE id IN (SELECT value FROM json_each(?))', [cutoff, PRUNE_BATCH]);
    yield* drainIds('SELECT id FROM notification WHERE sent_at < ? LIMIT ?', 'DELETE FROM notification WHERE id IN (SELECT value FROM json_each(?))', [cutoff, PRUNE_BATCH], true, dropNotifChildren);

    // 2. Hard row caps, oldest first.
    const over = (t: string, cap: number) => Math.max(0, ((this.db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as Row).n as number) - cap);
    let vOver = over('visit', caps.visits);
    while (vOver > 0) {
      const take = Math.min(vOver, PRUNE_BATCH);
      const c = this.db.query('DELETE FROM visit WHERE id IN (SELECT id FROM visit ORDER BY start_at LIMIT ?)').run(take).changes;
      n += c;
      vOver -= c;
      yield Math.max(1, c);
      if (c < take) break;
    }
    let kOver = over('notification', caps.notifications);
    while (kOver > 0) {
      const take = Math.min(kOver, PRUNE_BATCH);
      const batch = (this.db.query('SELECT id FROM notification ORDER BY sent_at LIMIT ?').all(take) as Row[]).map((r) => r.id as string);
      if (!batch.length) break;
      const c = this.db.transaction(() => {
        dropNotifChildren(batch);
        return this.db.query(`DELETE FROM notification WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(batch)).changes;
      })();
      n += c;
      kOver -= c;
      yield Math.max(1, batch.length);
      if (batch.length < take) break;
    }

    // 3. One-time orphan cleanup on boot (or after a notification deletion), bounded per batch.
    if (!this.sweptOrphans || deletedNotifications > 0) {
      this.sweptOrphans = true;
      yield* drainIds(
        'SELECT DISTINCT e.notification_id AS id FROM notification_event e WHERE NOT EXISTS (SELECT 1 FROM notification n WHERE n.id = e.notification_id) LIMIT ?',
        'DELETE FROM notification_event WHERE notification_id IN (SELECT value FROM json_each(?))',
        [PRUNE_BATCH],
        false,
      );
      yield* drainIds(
        'SELECT DISTINCT d.notification_id AS id FROM notification_device d WHERE NOT EXISTS (SELECT 1 FROM notification n WHERE n.id = d.notification_id) LIMIT ?',
        'DELETE FROM notification_device WHERE notification_id IN (SELECT value FROM json_each(?))',
        [PRUNE_BATCH],
        false,
      );
    }

    // 4. Scrub notification words past WORDS_KEPT (uses partial index notification_look_sent).
    while (true) {
      const batch = (this.db.query('SELECT id FROM notification WHERE sent_at < ? AND look IS NOT NULL LIMIT ?').all(now - WORDS_KEPT, PRUNE_BATCH) as Row[]).map((r) => r.id as string);
      if (!batch.length) break;
      this.db.query(`UPDATE notification SET title = NULL, body = NULL, look = NULL WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(batch));
      yield batch.length;
      if (batch.length < PRUNE_BATCH) break;
    }

    // 5. Remaining log tables, bounded per batch.
    while (true) {
      const c = this.db.query('DELETE FROM triage_input WHERE rowid IN (SELECT rowid FROM triage_input WHERE at < ? LIMIT ?)').run(cutoff, PRUNE_BATCH).changes;
      if (!c) break;
      yield c;
      if (c < PRUNE_BATCH) break;
    }
    yield* drainIds('SELECT id FROM inbox_action WHERE at < ? LIMIT ?', 'DELETE FROM inbox_action WHERE id IN (SELECT value FROM json_each(?))', [cutoff, PRUNE_BATCH]);
    while (true) {
      const c = this.db.query('DELETE FROM push_skip WHERE rowid IN (SELECT rowid FROM push_skip WHERE at < ? LIMIT ?)').run(cutoff, PRUNE_BATCH).changes;
      n += c;
      if (!c) break;
      yield c;
      if (c < PRUNE_BATCH) break;
    }
    yield* drainIds('SELECT id FROM foryou_item WHERE created_at < ? LIMIT ?', 'DELETE FROM foryou_item WHERE id IN (SELECT value FROM json_each(?))', [cutoff, PRUNE_BATCH]);
    let fOver = over('foryou_item', caps.foryou ?? MAX_FORYOU);
    while (fOver > 0) {
      const take = Math.min(fOver, PRUNE_BATCH);
      const c = this.db.query('DELETE FROM foryou_item WHERE id IN (SELECT id FROM foryou_item ORDER BY created_at LIMIT ?)').run(take).changes;
      n += c;
      fOver -= c;
      yield Math.max(1, c);
      if (c < take) break;
    }
    const delForyouEv = this.db.query('DELETE FROM foryou_event WHERE item_id = ? AND device = ? AND kind = ?');
    while (true) {
      const batch = this.db.query('SELECT item_id, device, kind FROM foryou_event WHERE at < ? LIMIT ?').all(cutoff, PRUNE_BATCH) as Row[];
      if (!batch.length) break;
      const c = this.db.transaction(() => {
        let ch = 0;
        for (const r of batch) ch += delForyouEv.run(r.item_id, r.device, r.kind).changes;
        return ch;
      })();
      n += c;
      yield batch.length;
      if (batch.length < PRUNE_BATCH) break;
    }

    if (n) this.clearCache();
    return n;
  }

  /** Drops what is past retention, then the oldest past the row caps. Returns how many rows went. */
  prune(now = Date.now(), force = false, caps: { visits: number; notifications: number; foryou?: number } = { visits: MAX_VISITS, notifications: MAX_NOTIFICATIONS }): number {
    return whole(this.pruneSteps(now, force, caps));
  }

  /** Inbox actions from a device (Mark As Read on a row you owed a reply on); a resent one is kept once. */
  actions(list: Partial<P.InboxAction>[], now = Date.now()): number {
    if (!this.enabled) return 0;
    let n = 0;
    const put = this.db.query('INSERT OR IGNORE INTO inbox_action (id, device, action, target_kind, target_id, at, owed_since) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const r of list.slice(0, 500)) {
        const a = cleanAction(r, now);
        if (a) n += put.run(a.id, a.device, a.action, a.targetKind, a.targetId, a.at, a.owedSince ?? null).changes;
      }
    })();
    this.maybePrune(now);
    return n;
  }

  /** Everything in the log. Usage totals (place_usage) are separate and stay. */
  clear() {
    this.db.exec('DELETE FROM visit; DELETE FROM notification; DELETE FROM notification_event; DELETE FROM notification_device; DELETE FROM triage_input; DELETE FROM inbox_action; DELETE FROM push_skip; DELETE FROM foryou_item; DELETE FROM foryou_event;');
    preferences(this.db).clearOutcomes();
    this.clearCache();
  }

  // ---------------------------------------------------------------- features

  /** The peer of a DM, as a person. */
  private peerOf(cid: string): string | null {
    const r = this.db
      .query(
        `SELECT i.person_id FROM participant pa JOIN identity i ON i.id = pa.identity_id LEFT JOIN person p ON p.id = i.person_id
         WHERE pa.conversation_id = ? AND i.person_id IS NOT NULL AND COALESCE(p.is_self, 0) = 0 AND i.id NOT IN ${SELF} LIMIT 1`,
      )
      .get(cid) as Row | null;
    return r?.person_id ?? null;
  }

  /**
   * What the features are made of. The messages are a busy channel's whole 90 days (80k rows on the live hub, most of
   * a second), so they come a page at a time, conversation by conversation in the order one read over the list gave
   * them (an IN list is taken sorted), then by time and row: a generator, which triage runs in slices.
   */
  private *gatherSteps(convs: string[], personId: string | null, since: number): Generator<number, FeatureInput> {
    const convsJson = JSON.stringify(convs);
    const pushes = (this.db.query(`SELECT id, sent_at, tapped_at, visit_id FROM notification WHERE kind = 'message' AND conversation_id IN (SELECT value FROM json_each(?)) AND sent_at >= ?`).all(convsJson, since) as Row[]).map((r) => ({
      id: r.id,
      sentAt: r.sent_at,
      tappedAt: r.tapped_at,
      visitId: r.visit_id,
    }));
    yield pushes.length + 1;
    // One walk over the conversation's window gives both what others wrote that triage decided on and what you wrote.
    const incoming: FeatureInput['incoming'] = [];
    const own: number[] = [];
    const page = this.featurePage;
    const q = this.db.query(
      `SELECT m.rowid AS rid, m.ts, t.decision, t.message_id IS NOT NULL AS triaged, m.author_id IN ${SELF} AS mine
       FROM message m LEFT JOIN triage t ON t.message_id = m.id
       WHERE m.conversation_id = ?1 AND m.ts >= ?2 AND (m.ts > ?2 OR m.rowid > ?3) ORDER BY m.ts, m.rowid LIMIT ?4`,
    );
    for (const c of [...convs].sort()) {
      // A page starts where the last ended: (ts, row) after its last one.
      for (let after: [number, number] = [since, -1]; ; ) {
        const rows = q.all(c, after[0], after[1], page) as Row[];
        for (const r of rows) {
          if (r.mine) own.push(r.ts);
          else if (r.triaged) incoming.push({ ts: r.ts, pushed: r.decision === 'push' || r.decision === 'quiet' || r.decision === 'digest' });
        }
        yield rows.length + 1;
        if (rows.length < page) break;
        after = [rows[rows.length - 1].ts, rows[rows.length - 1].rid];
      }
    }
    const visits = (
      this.db
        .query(`SELECT id, start_at, end_at, active FROM visit WHERE (conversation_id IN (SELECT value FROM json_each(?)) OR (? IS NOT NULL AND person_id = ?)) AND view IN ('conversation', 'person') AND start_at >= ? ORDER BY start_at`)
        .all(convsJson, personId, personId, since) as Row[]
    ).map((r) => ({ id: r.id, start: r.start_at, end: r.end_at, active: r.active }));
    yield visits.length + 1;
    return { pushes, incoming, visits, own };
  }

  /**
   * Messages read a page at a time by `gatherSteps` (a test's smaller one shows the pages). A page is one statement:
   * with its rows not in memory, 2,048 of them took 2.85 s on a copy of the live hub, a minute after a new device's
   * first load; 512 is a quarter of that at worst.
   */
  featurePage = 512;
  /** How `featuresSliced` shares the hub's thread (slices.ts); a test's clock and pauses. */
  slices: SliceOptions = {};

  /** What the log says about a conversation (and, for a DM, the person), cached for a few minutes. */
  features(cid: string, now = Date.now()): Features | null {
    const hit = this.cache.get(cid);
    if (hit && now - hit.at < FEATURE_TTL) return hit.v;
    return this.keepFeatures(cid, now, whole(this.featuresSteps(cid, now)));
  }

  /** The same, worked out a slice at a time when it is not cached (slices.ts): triage's way, so the hub answers meanwhile. */
  async featuresSliced(cid: string, now = Date.now(), o: SliceOptions = this.slices): Promise<Features | null> {
    const hit = this.cache.get(cid);
    if (hit && now - hit.at < FEATURE_TTL) return hit.v;
    const pending = this.inflight.get(cid);
    if (pending) return pending;
    const p = sliced('activity features', this.featuresSteps(cid, now), o).then(
      (v) => {
        if (this.inflight.get(cid) === p) {
          this.inflight.delete(cid);
          return this.keepFeatures(cid, now, v);
        }
        return v;
      },
      (err) => {
        if (this.inflight.get(cid) === p) this.inflight.delete(cid);
        throw err;
      },
    );
    this.inflight.set(cid, p);
    return p;
  }

  /**
   * Like `featuresSliced`, but caps how long triage waits on a cold cache: if `cid` is already warming in the
   * background, returns null immediately so bursts don't stall behind it; otherwise waits up to `timeoutMs` while
   * letting the warm finish into the cache for subsequent messages.
   */
  async featuresInBudget(cid: string, now = Date.now(), timeoutMs?: number | null, o: SliceOptions = this.slices): Promise<Features | null> {
    const hit = this.cache.get(cid);
    if (hit && now - hit.at < FEATURE_TTL) return hit.v;
    // Even the first slice can be expensive. Live triage starts it after committing delivery.
    if (timeoutMs === 0) return null;
    const alreadyWarming = this.inflight.has(cid);
    const p = this.featuresSliced(cid, now, o);
    if (timeoutMs == null) return p;
    if (alreadyWarming) {
      p.catch(() => {});
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const res = await Promise.race([p, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (res === 'timeout') {
      p.catch(() => {});
      return null;
    }
    return res;
  }

  private keepFeatures(cid: string, now: number, v: Features | null): Features | null {
    // Refresh LRU order and evict only the oldest entry when full instead of clearing all 2,000 cached places.
    this.cache.delete(cid);
    if (this.cache.size >= 2000) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cid, { at: now, v });
    return v;
  }

  private *featuresSteps(cid: string, now: number): Generator<number, Features | null> {
    const c = this.db.query('SELECT id, shape FROM conversation WHERE id = ?').get(cid) as Row | null;
    if (!c) return null;
    const since = now - FEATURE_WINDOW;
    const peer = c.shape === 'direct' ? this.peerOf(cid) : null;
    const conversation = placeFeatures('conversation', cid, yield* this.gatherSteps([cid], null, since));
    let person: P.PlaceActivity | null = null;
    if (peer) {
      const convs = (
        this.db
          .query(`SELECT DISTINCT c.id FROM conversation c JOIN participant pa ON pa.conversation_id = c.id JOIN identity i ON i.id = pa.identity_id WHERE c.shape = 'direct' AND i.person_id = ?`)
          .all(peer) as Row[]
      ).map((r) => r.id as string);
      person = placeFeatures('person', peer, yield* this.gatherSteps(convs.length ? convs : [cid], peer, since));
    }
    return { conversation, person };
  }

  /** The features triage saw, kept with its decision. */
  keepInputs(messageId: string, f: Features, now = Date.now()) {
    if (!this.enabled) return;
    this.db.query('INSERT OR REPLACE INTO triage_input (message_id, features, at) VALUES (?, ?, ?)').run(messageId, JSON.stringify(f), now);
  }

  /** The places with the most going on lately, for Settings' small summary. */
  top(limit = 10, now = Date.now()): (P.PlaceActivity & { conversationId: string })[] {
    const since = now - FEATURE_WINDOW;
    const ids = this.db
      .query(
        `SELECT a.cid, SUM(a.n) AS n FROM (
           SELECT conversation_id AS cid, COUNT(*) AS n FROM notification WHERE kind = 'message' AND sent_at >= ? AND conversation_id IS NOT NULL GROUP BY conversation_id
           UNION ALL SELECT conversation_id, COUNT(*) FROM visit WHERE start_at >= ? AND conversation_id IS NOT NULL GROUP BY conversation_id) a
         JOIN conversation c ON c.id = a.cid
         GROUP BY a.cid ORDER BY n DESC LIMIT ?`,
      )
      .all(since, since, limit) as Row[];
    const out: (P.PlaceActivity & { conversationId: string })[] = [];
    for (const r of ids) {
      const f = this.features(r.cid, now);
      if (f?.conversation.id) out.push({ ...f.conversation, conversationId: r.cid });
    }
    return out;
  }

  // ---------------------------------------------------------------- export

  /** The log as JSON lines: the settings, every visit, every notification with each device's events. */
  *exportLog(): Generator<string> {
    yield JSON.stringify({ type: 'activity-log', version: 1, exportedAt: Date.now(), settings: this.settings() });
    for (const r of this.db.query('SELECT * FROM visit ORDER BY start_at').iterate() as Iterable<Row>) yield JSON.stringify({ type: 'visit', ...visitOut(r) });
    const events = this.db.query('SELECT device, event, at FROM notification_event WHERE notification_id = ? ORDER BY at');
    for (const r of this.db.query('SELECT * FROM notification ORDER BY sent_at').iterate() as Iterable<Row>) {
      yield JSON.stringify({ type: 'notification', ...notificationOut(r), events: events.all(r.id) });
    }
    for (const r of this.db.query('SELECT * FROM inbox_action ORDER BY at').iterate() as Iterable<Row>)
      yield JSON.stringify({ type: 'inbox-action', id: r.id, device: r.device, action: r.action, targetKind: r.target_kind, targetId: r.target_id, at: r.at, owedSince: r.owed_since });
  }

  /**
   * Labelled examples for the local model, one per triaged message: its metadata (never its text), triage's
   * decision, what triage knew from the log then (when kept), and what happened after (docs/activity.md).
   */
  *examples(now = Date.now(), since = now - this.settings().retentionDays * DAY): Generator<string> {
    const db = this.db;
    const notif = db.query(`SELECT n.*, n.rowid AS rid, ${attemptSql(db).tier} AS attempt FROM notification n WHERE message_id = ?`);
    const input = db.query('SELECT features FROM triage_input WHERE message_id = ?');
    const rating = db.query(`SELECT vote, band, answer, at, effect FROM attn_answer WHERE id = 'vote_' || ?`);
    const visitAfter = db.query(
      `SELECT * FROM visit WHERE (conversation_id = ? OR (? IS NOT NULL AND person_id = ?)) AND view IN ('conversation', 'person') AND end_at >= ? AND start_at <= ? ORDER BY start_at`,
    );
    const ownAfter = db.query(`SELECT MIN(ts) AS ts FROM message WHERE conversation_id = ? AND ts > ? AND ts <= ? AND author_id IN ${SELF}`);
    const members = db.query('SELECT COUNT(*) AS n FROM participant WHERE conversation_id = ?');
    const peers = new Map<string, string | null>();
    const rows = db
      .query(
        `SELECT t.message_id, t.decision, t.score, t.reasons, t.decided_by, t.feedback, t.alert_mark, t.less_mark, t.created_at,
                m.conversation_id, m.ts, m.kind, m.mentions_self, m.reply_to_id, m.thread_id, m.deleted, m.network,
                c.shape, c.variant, i.is_bot, i.person_id, p.starred,
                r.author_id IN ${SELF} AS reply_to_self
         FROM triage t JOIN message m ON m.id = t.message_id JOIN conversation c ON c.id = m.conversation_id
         LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN person p ON p.id = i.person_id
         LEFT JOIN message r ON r.id = m.reply_to_id
         WHERE t.created_at >= ? ORDER BY m.ts`,
      )
      .iterate(since) as Iterable<Row>;
    for (const r of rows) {
      const cid = r.conversation_id as string;
      if (!peers.has(cid)) peers.set(cid, r.shape === 'direct' ? this.peerOf(cid) : null);
      const peer = peers.get(cid)!;
      const attempts = notif.all(r.message_id) as Row[];
      const n = attempts.length ? attempts.reduce(messageOutcome) : null;
      const horizon = Math.min(now, r.ts + DAY);
      const vs = visitAfter.all(cid, peer, peer, r.ts, horizon) as Row[];
      const seenLive = vs.some((v) => v.start_at <= r.ts && v.end_at >= r.ts);
      const next = vs.find((v) => v.start_at >= r.ts) ?? null;
      const tapVisit = n?.visit_id ? (db.query('SELECT * FROM visit WHERE id = ?').get(n.visit_id) as Row | null) : null;
      const openAt = Math.min(n?.tapped_at ?? Infinity, next?.start_at ?? Infinity);
      const opened = Number.isFinite(openAt) ? openAt : null;
      const reply = (ownAfter.get(cid, r.ts, horizon) as Row | null)?.ts ?? null;
      const vote = rating.get(r.message_id) as Row | null;
      const fromDisplay = (at: number | null) => n?.shown_at != null && at != null && at >= n.shown_at ? at - n.shown_at : null;
      const outcome = {
        notified: !!n,
        notificationId: n?.id ?? null,
        devices: n?.devices ?? null,
        accepted: n?.accepted ?? null,
        delivered: n?.delivered_at != null,
        shown: n?.shown_at != null,
        suppressed: n?.suppressed_at != null,
        inApp: !!n && !!db.query(`SELECT 1 FROM notification n2 JOIN notification_event e ON e.notification_id = n2.id WHERE n2.message_id = ? AND e.event = 'inapp' LIMIT 1`).get(r.message_id),
        dismissed: n?.dismissed_at != null,
        tapped: n?.tapped_at != null,
        displayToOpen: fromDisplay(opened),
        displayToVisible: fromDisplay(n?.visible_at),
        displayToReply: fromDisplay(reply),
        timeToTap: n?.tapped_at != null ? n.tapped_at - (n.tapSentAt ?? n.sent_at) : null,
        repliedFromNotification: n?.replied_at != null,
        seenLive,
        openedAfter: opened != null ? opened - r.ts : null,
        dwell: (tapVisit ?? next)?.active ?? null,
        repliedAfter: reply != null ? reply - r.ts : null,
        observedFor: horizon - r.ts,
      };
      yield JSON.stringify({
        messageId: r.message_id,
        conversationId: cid,
        ts: r.ts,
        network: r.network,
        shape: r.shape,
        variant: r.variant,
        members: (members.get(cid) as Row).n,
        kind: r.kind,
        deleted: !!r.deleted,
        mentionsSelf: !!r.mentions_self,
        replyToSelf: !!r.reply_to_self,
        inThread: !!r.thread_id,
        authorIsBot: !!r.is_bot,
        authorStarred: !!r.starred,
        authorPersonId: r.person_id ?? null,
        triage: {
          decision: r.decision,
          score: r.score,
          decidedBy: r.decided_by,
          // A model's reason may paraphrase the message: its words stay out.
          reasons: (JSON.parse(r.reasons) as string[]).map((s) => (s.startsWith('Model:') ? 'Model' : s)),
          // Your marks (docs/notifications.md); `feedback` is a vote from before the tiers.
          marks: { ...(r.alert_mark != null ? { alert: !!r.alert_mark } : {}), ...(r.less_mark ? { less: true } : {}) },
          feedback: r.feedback ?? null,
          ...(vote ? { rating: { ...vote, effect: JSON.parse(vote.effect) } } : {}),
          at: r.created_at,
        },
        inputs: (() => {
          const i = input.get(r.message_id) as Row | null;
          return i ? JSON.parse(i.features) : null;
        })(),
        outcome,
        label: weakLabel(r.feedback, outcome),
      });
    }
  }
}

/**
 * A label for training when you gave none: your own vote first; then opened within 15 minutes and replied or
 * stayed 20 s → should_push; seen nothing for a day, or tapped and left within 5 s → should_not_push. Else null.
 */
export function weakLabel(
  feedback: string | null,
  o: { seenLive: boolean; openedAfter: number | null; dwell: number | null; repliedAfter: number | null; observedFor: number; tapped: boolean },
): 'should_push' | 'should_not_push' | null {
  // A vote: Important or Active say it was worth a notification, Digest that it was not.
  if (feedback === 'push' || feedback === 'quiet') return 'should_push';
  if (feedback === 'digest' || feedback === 'drop') return 'should_not_push';
  if (feedback === 'should_push' || feedback === 'should_not_push') return feedback;
  if (o.seenLive) return null;
  if (o.openedAfter != null && o.openedAfter <= 15 * MIN && ((o.repliedAfter != null && o.repliedAfter <= o.openedAfter + REPLY_AFTER) || (o.dwell ?? 0) >= 20)) return 'should_push';
  if (o.tapped && o.dwell != null && o.dwell < 5) return 'should_not_push';
  if (o.openedAfter == null && o.observedFor >= DAY) return 'should_not_push';
  return null;
}

function visitOut(r: Row) {
  return {
    id: r.id,
    device: r.device,
    deviceLabel: r.device_label,
    view: r.view,
    conversationId: r.conversation_id,
    spaceId: r.space_id,
    personId: r.person_id,
    start: r.start_at,
    end: r.end_at,
    active: r.active,
    source: r.source,
    pushId: r.push_id,
    rank: r.rank,
    score: r.score,
    needs: r.needs == null ? null : !!r.needs,
    shadowRank: r.shadow_rank ?? null,
    depth: r.depth,
    readToId: r.read_to_id,
    readToTs: r.read_to_ts,
    sent: r.sent,
    reactions: r.reactions,
    history: r.history,
    threads: r.threads,
    attachments: r.attachments,
    next: r.next_view,
    closed: !!r.closed,
    ...(r.observations ? { observations: JSON.parse(r.observations) } : {}),
    seenToTs: r.seen_to_ts,
    owedSince: r.owed_since,
    owedShown: r.owed_shown == null ? null : !!r.owed_shown,
    typed: r.typed,
    draftLeft: r.draft_left == null ? null : !!r.draft_left,
    exit: r.exit,
  };
}

function notificationOut(r: Row) {
  return {
    id: r.id,
    kind: r.kind,
    messageId: r.message_id,
    conversationId: r.conversation_id,
    sentAt: r.sent_at,
    devices: r.devices,
    accepted: r.accepted,
    deliveredAt: r.delivered_at,
    shownAt: r.shown_at,
    visibleAt: r.visible_at,
    appActive: r.app_active == null ? null : !!r.app_active,
    suppressedAt: r.suppressed_at,
    tappedAt: r.tapped_at,
    dismissedAt: r.dismissed_at,
    repliedAt: r.replied_at,
    visitId: r.visit_id,
  };
}
