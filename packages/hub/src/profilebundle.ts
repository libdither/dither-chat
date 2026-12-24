/**
 * Unified hub-local profile bundles (GET /api/profiles/:key, POST /api/profiles/batch, docs/profile.md).
 *
 * Assembles everything the hub already holds in SQLite for a person, identity, conversation or space into one
 * versioned payload with a cheap ETag, so the web client caches profiles locally and revalidates with 304s instead of
 * firing 8–11 separate requests on every open. Never invokes external network adapters.
 */
import { createHash } from 'node:crypto';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { pinnedSeen } from './about.ts';
import { ignoredOf } from './accountself.ts';
import { clampDays, parseZone, type Zone } from './activitychart.ts';
import { profileLinksOf } from './add.ts';
import { closeTo, type Closeness, type ClosenessRun } from './closeness.ts';
import { eventsOf } from './eventseen.ts';
import { graphTuning } from './graph.ts';
import { mailPeople } from './mail/people.ts';
import type { People } from './people.ts';
import type { RouteHelpers, ServerOpts } from './routes/core.ts';
import { personVoice, type VoiceStretch } from './voicetime.ts';

export interface ProfileContext extends Pick<RouteHelpers, 'store' | 'kinds' | 'matches' | 'abouts'> {
  readonly opts: Pick<ServerOpts, 'mail'>;
  readonly people: People;
  readonly closeness: Closeness;
}

type Row = Record<string, any>;

type ParsedProfileKey =
  | { kind: 'person'; id: string; key: P.ProfileBundleKey }
  | { kind: 'identity'; id: string; key: P.ProfileBundleKey }
  | { kind: 'conversation'; id: string; key: P.ProfileBundleKey }
  | { kind: 'space'; id: string; key: P.ProfileBundleKey };

const KEY_RE = /^([pics]):([\w-]{1,120})$/;

export function parseProfileKey(raw: string): ParsedProfileKey | null {
  const m = KEY_RE.exec(raw);
  if (!m) return null;
  const [, prefix, id] = m;
  if (prefix === 'p') return { kind: 'person', id: id!, key: `p:${id!}` };
  if (prefix === 'i') return { kind: 'identity', id: id!, key: `i:${id!}` };
  if (prefix === 'c') return { kind: 'conversation', id: id!, key: `c:${id!}` };
  return { kind: 'space', id: id!, key: `s:${id!}` };
}

interface BundleOptions {
  tz?: string | null;
  offset?: number | string | null;
  days?: number | string | null;
  coreOnly?: boolean;
  accountId?: string | null;
  ifNoneMatch?: string | null;
  /** Pre-resolved closeness run shared across a batch request. */
  preloadedClose?: ClosenessRun | null;
  /** Pre-loaded 90-day voice stretches shared across a batch request. */
  sharedVoice90d?: VoiceStretch[] | null;
  /** Cooperative yield between heavy SQLite sections so profile builds do not block interactive requests. */
  yieldTurn?: () => Promise<void>;
  /** Client abort signal checked across yields so cancelled prefetches stop promptly. */
  signal?: AbortSignal;
}

type BundleResult =
  | { status: 'notFound' }
  | { status: 'notModified'; etag: string }
  | { status: 'aborted' }
  | { status: 'ok'; bundle: P.ProfileBundle };

/** Maximum profiles accepted in one POST /api/profiles/batch call. */
export const MAX_PROFILE_BATCH = 40;

function makeEtag(parts: unknown[]): string {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 18);
  return `W/"pb1-${h}"`;
}

function sameEtag(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  const clean = (s: string) => s.trim().replace(/^W\//, '');
  const want = clean(etag);
  return header.split(',').some((part) => clean(part) === want || part.trim() === '*');
}

function resolveZone(opts: BundleOptions): Zone | null {
  if (!opts.tz && (opts.offset === undefined || opts.offset === null || opts.offset === '')) return null;
  return parseZone(opts.tz ?? null, opts.offset !== undefined && opts.offset !== null ? String(opts.offset) : null);
}

function zoneKey(zone: Zone | null): string {
  if (!zone) return '';
  return 'tz' in zone ? zone.tz : `off:${zone.offset}`;
}

/** Cheap fingerprint for a person or identity bundle from indexed SQLite metadata. */
function personEtag(
  ctx: ProfileContext,
  parsed: Extract<ParsedProfileKey, { kind: 'person' | 'identity' }>,
  ids: string[],
  personRow: Row | null,
  isSelf: boolean,
  coreOnly: boolean,
  days: number,
  zone: Zone | null,
): string {
  const s = ctx.store;
  const db = s.db;
  const ph = ids.map(() => '?').join(',') || "''";
  const aboutRows = db
    .query(`SELECT target_id, account_id, fetched_at, data FROM about WHERE target_id IN (${ph}) ORDER BY target_id, account_id`)
    .all(...ids) as Row[];
  // Message bodies/extras shown in the bundle (`profile.recent`) are fingerprinted verbatim in `recentMeta` below;
  // omit SUM(LENGTH(body/extra)) across full history so ETag checks avoid reading overflow pages for every past message.
  const msgAgg = db
    .query(
      `SELECT COUNT(*) AS n, COALESCE(MAX(ts), 0) AS last, COALESCE(MIN(ts), 0) AS first,
              COALESCE(MAX(edited_ts), 0) AS ed
       FROM message WHERE author_id IN (${ph}) AND deleted = 0`,
    )
    .get(...ids) as Row;
  // Fingerprint every message returned by store/people.ts `profile.recent` (up to 15 direct + 15 non-direct + 15 calls)
  // via per-identity indexed seeks (zero sorts), covering edits, bodies, extra, reactions, and attachments.
  const newestCat = (direct: boolean) => {
    const q = db.query(
      `SELECT m.id, m.ts, m.edited_ts, m.body, m.extra FROM message m CROSS JOIN conversation c ON c.id = m.conversation_id
       WHERE m.author_id = ? AND m.deleted = 0 AND m.kind != 'call' AND c.shape ${direct ? '=' : '!='} 'direct' ORDER BY m.ts DESC, m.id DESC LIMIT 15`,
    );
    const out: Row[] = [];
    for (const id of ids) out.push(...(q.all(id) as Row[]));
    out.sort((a, b) => (b.ts as number) - (a.ts as number));
    return out.slice(0, 15);
  };
  const callByAuthor = db.query("SELECT id, ts, edited_ts, body, extra FROM message WHERE author_id = ? AND kind = 'call' AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT 15");
  const callByChat = db.query("SELECT id, ts, edited_ts, body, extra FROM message WHERE conversation_id = ? AND kind = 'call' AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT 15");
  const directConvIds = (
    db
      .query(
        `SELECT DISTINCT p.conversation_id AS id FROM participant p JOIN conversation c ON c.id = p.conversation_id
         WHERE p.identity_id IN (${ph}) AND c.shape = 'direct'`,
      )
      .all(...ids) as { id: string }[]
  ).map((r) => r.id);
  const callRows: Row[] = [];
  for (const id of ids) callRows.push(...(callByAuthor.all(id) as Row[]));
  for (const cid of directConvIds) callRows.push(...(callByChat.all(cid) as Row[]));
  const callMap = new Map<string, Row>();
  for (const r of callRows) callMap.set(r.id as string, r);
  const latestCalls = [...callMap.values()].sort((a, b) => (b.ts as number) - (a.ts as number)).slice(0, 15);
  const recentMap = new Map<string, Row>();
  for (const r of [...newestCat(true), ...newestCat(false), ...latestCalls]) {
    recentMap.set(r.id as string, r);
  }
  const topRecent = [...recentMap.values()].sort((a, b) => (b.ts as number) - (a.ts as number));
  const recentIds = topRecent.map((r) => r.id as string);
  let recentMeta: unknown = null;
  if (recentIds.length) {
    const rph = recentIds.map(() => '?').join(',');
    const reactRows = db
      .query(`SELECT message_id, identity_id, key, style FROM reaction WHERE message_id IN (${rph}) ORDER BY message_id, identity_id, key, style`)
      .all(...recentIds);
    const attRows = db
      .query(`SELECT id, message_id, url, name, alt, extra FROM attachment WHERE message_id IN (${rph}) ORDER BY message_id, position, id`)
      .all(...recentIds);
    recentMeta = [topRecent.map((r) => [r.id, r.edited_ts ?? 0, r.body, r.extra ?? '']), reactRows, attRows];
  }
  const convAgg = db
    .query(
      `SELECT COUNT(DISTINCT p.conversation_id) AS n, COALESCE(MAX(c.last_message_at), 0) AS last,
              COALESCE(SUM(LENGTH(COALESCE(c.name, '')) + LENGTH(COALESCE(c.topic, ''))), 0) AS nlen
       FROM participant p JOIN conversation c ON c.id = p.conversation_id
       WHERE p.identity_id IN (${ph})`,
    )
    .get(...ids) as Row;
  const identRows = db
    .query(`SELECT id, display_name, handle, avatar_url, nickname, status, person_id, updated_at FROM identity WHERE id IN (${ph}) ORDER BY id`)
    .all(...ids) as Row[];
  const links = profileLinksOf(db, ids);
  const ignored = ignoredOf(db, ids);
  const eventsAgg = db.query(`SELECT COUNT(*) AS n, COALESCE(MAX(seen_at), 0) AS at FROM event_seen WHERE identity_id IN (${ph})`).get(...ids) as Row;
  const ret = s.retention();
  const memberAgg = s.recordsMembers() ? (db.query(`SELECT COUNT(*) AS n, COALESCE(MAX(last_seen), 0) AS at FROM membership WHERE identity_id IN (${ph})`).get(...ids) as Row) : null;
  const mail = mailPeople(ctx.opts.mail)?.profile(ids, 5);

  const parts: unknown[] = [
    parsed.key,
    coreOnly ? 1 : 0,
    s.personMergeRev,
    personRow ? [personRow.id, personRow.name, personRow.note, personRow.face_id, personRow.face_pinned, personRow.picture_identity_id, personRow.name_identity_id, personRow.name_field, personRow.nickname] : null,
    identRows,
    aboutRows,
    msgAgg,
    recentMeta,
    convAgg,
    links.length,
    links.map((l) => `${l.accountId}:${l.identityId}:${l.relationship}:${l.since ?? 0}:${l.followsYou ? 1 : 0}`),
    ignored,
    eventsAgg,
    memberAgg,
    mail ? [mail.total, mail.threads.map((t) => [t.id, t.lastAt, t.unread ? 1 : 0, t.subject])] : null,
    ret.adversarial ? 1 : 0,
    ret.members ? 1 : 0,
  ];

  if (!coreOnly) {
    const changeAgg = db
      .query(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS maxId FROM change_log WHERE target_kind = 'identity' AND target_id IN (${ph})`)
      .get(...ids) as Row;
    const roleChangeAgg = ret.changes
      ? (db
          .query(
            `SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS maxId FROM change_log
             WHERE field = 'role' AND target_kind IN ('space', 'conversation')
               AND json_extract(coalesce(new, old), '$.identityId') IN (${ph})`,
          )
          .get(...ids) as Row)
      : null;
    const tuning = graphTuning(db);
    const signalIds = isSelf ? [] : identRows.filter((r) => r.id && s.nativeOf('identity', r.id)?.network === 'signal').map((r) => r.id as string);
    const storySig = signalIds.map((id) => ctx.kinds.stories({ identityId: id, readOnly: true }).map((st) => `${st.id}:${st.viewed ? 1 : 0}`));
    parts.push(
      days,
      zoneKey(zone),
      // Activity chart window rolls over at local day boundaries; include the current day bucket so stale charts refresh.
      zone ? Math.floor(Date.now() / 3_600_000) : 0,
      changeAgg,
      roleChangeAgg,
      ctx.closeness.lastAt,
      tuning,
      ret.changes ? 1 : 0,
      ret.statuses ? 1 : 0,
      ret.presence ? 1 : 0,
      ret.voice ? 1 : 0,
      !isSelf ? ctx.matches.stamp : null,
      storySig,
    );
  }
  return makeEtag(parts);
}

/** Cheap fingerprint for a conversation or space place profile bundle. */
function placeEtag(
  ctx: ProfileContext,
  parsed: Extract<ParsedProfileKey, { kind: 'conversation' | 'space' }>,
  row: Row,
  coreOnly: boolean,
  requestedAccount: string | null,
  resolvedAccount: string | null,
): string {
  const s = ctx.store;
  const db = s.db;
  const aboutRow =
    requestedAccount
      ? (db
          .query('SELECT account_id, fetched_at, data FROM about WHERE target_id = ? AND account_id = ? LIMIT 1')
          .get(parsed.id, requestedAccount) as Row | null)
      : (db
          .query('SELECT account_id, fetched_at, data FROM about WHERE target_id = ? ORDER BY (account_id = ?) DESC, fetched_at DESC LIMIT 1')
          .get(parsed.id, resolvedAccount ?? '') as Row | null);
  // Fingerprint resolved pinned messages so an edited, deleted, or newly pinned message invalidates the place ETag.
  let pinnedSig: unknown = null;
  if (aboutRow?.data) {
    try {
      const parsedAbout = JSON.parse(aboutRow.data as string) as P.About;
      if (parsedAbout.pinned) {
        const pinIds = parsedAbout.pinned.messages.map((n) => hubId('msg', row.network as P.Network, n));
        if (!parsedAbout.pinned.complete && parsed.kind === 'conversation') {
          for (const m of pinnedSeen(s, parsed.id)) if (!pinIds.includes(m)) pinIds.push(m);
        }
        if (pinIds.length) {
          const pph = pinIds.map(() => '?').join(',');
          const pinMsgs = db
            .query(`SELECT id, deleted, edited_ts, body, extra FROM message WHERE id IN (${pph}) ORDER BY id`)
            .all(...pinIds);
          const pinReacts = db
            .query(`SELECT message_id, identity_id, key, style FROM reaction WHERE message_id IN (${pph}) ORDER BY message_id, identity_id, key, style`)
            .all(...pinIds);
          const pinAtts = db
            .query(`SELECT id, message_id, url, name, alt, extra FROM attachment WHERE message_id IN (${pph}) ORDER BY message_id, position, id`)
            .all(...pinIds);
          pinnedSig = [pinMsgs, pinReacts, pinAtts];
        }
      }
    } catch {}
  }
  const parts: unknown[] = [
    parsed.key,
    coreOnly ? 1 : 0,
    requestedAccount ?? '',
    resolvedAccount ?? '',
    row,
    aboutRow,
    pinnedSig,
    s.retention().adversarial ? 1 : 0,
  ];
  if (!coreOnly) {
    const changeAgg = db
      .query('SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS maxId FROM change_log WHERE target_kind = ? AND target_id = ?')
      .get(parsed.kind, parsed.id) as Row;
    const stories = parsed.kind === 'conversation' && row.shape === 'group' ? ctx.kinds.stories({ conversationId: parsed.id, readOnly: true }).map((st) => `${st.id}:${st.viewed ? 1 : 0}`) : null;
    parts.push(changeAgg, stories);
  }
  return makeEtag(parts);
}

/** Build a single hub-local profile bundle, short-circuiting on matching ETag. */
export async function buildProfileBundle(ctx: ProfileContext, parsed: ParsedProfileKey, opts: BundleOptions = {}): Promise<BundleResult> {
  const s = ctx.store;
  const coreOnly = opts.coreOnly === true;

  if (parsed.kind === 'person' || parsed.kind === 'identity') {
    const personRow =
      parsed.kind === 'person'
        ? s.one<Row>('SELECT * FROM person WHERE id = ?', parsed.id)
        : s.one<Row>('SELECT p.* FROM person p JOIN identity i ON i.person_id = p.id WHERE i.id = ?', parsed.id);
    const ids =
      parsed.kind === 'person'
        ? personRow
          ? (s.db.query('SELECT id FROM identity WHERE person_id = ?').all(parsed.id) as Row[]).map((r) => r.id as string)
          : []
        : s.one('SELECT 1 FROM identity WHERE id = ?', parsed.id)
          ? [parsed.id]
          : [];
    if (!ids.length && !personRow) return { status: 'notFound' };

    const isSelf = !!personRow?.is_self || ids.some((id) => s.isSelf(id));
    const days = clampDays(opts.days !== undefined && opts.days !== null ? String(opts.days) : null);
    const zone = resolveZone(opts);

    let sliceStart = performance.now();
    const checkYield = async (): Promise<boolean> => {
      if (opts.signal?.aborted) return true;
      if (opts.yieldTurn && performance.now() - sliceStart >= 50) {
        await opts.yieldTurn();
        sliceStart = performance.now();
      }
      return !!opts.signal?.aborted;
    };

    // Fast path: when closeness is already warm (or not needed), validate If-None-Match before doing any work.
    let fastEtag: string | null = null;
    if (opts.ifNoneMatch && (coreOnly || isSelf || ctx.closeness.lastAt > 0)) {
      fastEtag = personEtag(ctx, parsed, ids, personRow, isSelf, coreOnly, days, zone);
      if (sameEtag(opts.ifNoneMatch, fastEtag)) return { status: 'notModified', etag: fastEtag };
    }

    // Resolve async dependencies BEFORE reading the synchronous SQLite snapshot so ETag and payload always match.
    const needsCloseAwait = !coreOnly && !isSelf && opts.preloadedClose === undefined;
    const closeRun = !coreOnly && !isSelf
      ? (needsCloseAwait ? await ctx.closeness.get().catch(() => null) : opts.preloadedClose ?? null)
      : null;
    if (opts.signal?.aborted) return { status: 'aborted' };

    // Only re-read person/identity rows and recompute ETag when an await happened above.
    const freshPerson = needsCloseAwait
      ? parsed.kind === 'person'
        ? s.one<Row>('SELECT * FROM person WHERE id = ?', parsed.id)
        : s.one<Row>('SELECT p.* FROM person p JOIN identity i ON i.person_id = p.id WHERE i.id = ?', parsed.id)
      : personRow;
    const freshIds = needsCloseAwait
      ? parsed.kind === 'person'
        ? freshPerson
          ? (s.db.query('SELECT id FROM identity WHERE person_id = ?').all(parsed.id) as Row[]).map((r) => r.id as string)
          : []
        : s.one('SELECT 1 FROM identity WHERE id = ?', parsed.id)
          ? [parsed.id]
          : []
      : ids;
    if (!freshIds.length && !freshPerson) return { status: 'notFound' };
    const freshSelf = needsCloseAwait ? !!freshPerson?.is_self || freshIds.some((id) => s.isSelf(id)) : isSelf;

    const ref = parsed.kind === 'person' ? { personId: parsed.id } : { identityId: parsed.id };
    const base = s.profile(ref);
    if (!base) return { status: 'notFound' };
    const key = parsed.kind === 'person' ? parsed.id : (freshPerson?.id ?? parsed.id);
    const matchView = !coreOnly && !freshSelf ? ctx.matches.view({ side: key }) : undefined;
    const etag = !needsCloseAwait && fastEtag ? fastEtag : personEtag(ctx, parsed, freshIds, freshPerson, freshSelf, coreOnly, days, zone);
    if (needsCloseAwait && sameEtag(opts.ifNoneMatch, etag)) return { status: 'notModified', etag };

    const mail = mailPeople(ctx.opts.mail)?.profile(base.identityIds);
    const ev = eventsOf(s, base.identityIds);
    const ign = ignoredOf(s.db, base.identityIds);
    const profile: P.ProfileView = {
      ...base,
      abouts: ctx.people.kept(base.identityIds),
      links: profileLinksOf(s.db, base.identityIds),
      ...(ev.length ? { events: ev } : {}),
      ...(ign.length ? { ignored: ign } : {}),
      ...(mail ? { mail } : {}),
    };

    const bundle: P.PersonProfileBundle = {
      kind: 'person',
      key: parsed.key,
      etag,
      fetchedAt: Date.now(),
      syncSeq: s.journal.position().seq,
      ...(coreOnly ? { coreOnly: true as const } : {}),
      profile,
    };

    if (!coreOnly) {
      if (await checkYield()) return { status: 'aborted' };
      const act = s.messageActivity(ref);
      if (act) bundle.counts = Object.fromEntries(act.spaces.map((e) => [e.spaceId, e]));

      if (zone && (profile.totalMessages > 0 || profile.conversations.length > 0)) {
        if (await checkYield()) return { status: 'aborted' };
        const chart = s.activityChart(ref, days, zone);
        if (chart) {
          bundle.chart = chart;
          bundle.chartKey = `${days}:${chart.zone}`;
        }
      }

      if (await checkYield()) return { status: 'aborted' };
      const keyOf = s.db.query('SELECT person_id FROM identity WHERE id = ?');
      const voice = personVoice(
        s.db,
        freshIds,
        (i) => ((keyOf.get(i) as { person_id: string | null } | null)?.person_id ?? i) as string,
        Date.now(),
        opts.sharedVoice90d,
      );
      bundle.voice = { voice, identities: s.identitiesByIds(voice?.with.map((w) => w.identityId) ?? []) };

      if (!freshSelf) {
        if (closeRun) {
          const close = closeTo(s, closeRun, key, graphTuning(s.db), 200);
          bundle.close = { close, identities: s.identitiesByIds(close.map((c) => c.identityId)) };
        }
        bundle.matches = matchView;
      }

      if (await checkYield()) return { status: 'aborted' };
      const targets = freshIds.map((id) => ({ kind: 'identity' as const, id }));
      const readChanges = (limit: number, filter: { fields?: string[]; except?: string[]; rolesOf?: string[] }): P.ProfileChangesBundle => {
        const changes = s.changes(targets, limit, filter);
        const named = new Set(changes.flatMap((c) => [c.identityId, c.actorId, c.target.kind === 'identity' ? c.target.id : undefined].filter((x): x is string => !!x)));
        return { changes, identities: s.identitiesByIds(named) };
      };
      bundle.changes = readChanges(100, { except: ['status', 'presence', 'voice'], rolesOf: freshIds });
      if (s.retention().adversarial) {
        bundle.statusChanges = readChanges(200, { fields: ['status'], rolesOf: freshIds });
        bundle.presenceChanges = readChanges(500, { fields: ['presence'], rolesOf: freshIds });
      }

      if (!freshSelf) {
        const signalIds = profile.identities.filter((i) => i.network === 'signal' && !s.isSelf(i.id)).map((i) => i.id);
        if (signalIds.length) {
          const stories: Record<string, P.StoryView[]> = {};
          for (const sid of signalIds) stories[sid] = ctx.kinds.stories({ identityId: sid, readOnly: true });
          bundle.stories = stories;
        }
      }
    }

    return { status: 'ok', bundle };
  }

  // Place profile (conversation or space)
  const row =
    parsed.kind === 'conversation'
      ? s.one<Row>('SELECT id, network, shape, name, topic, avatar_url, encrypted, archived, updated_at FROM conversation WHERE id = ?', parsed.id)
      : s.one<Row>('SELECT id, network, kind, name, topic, icon_url, updated_at FROM space WHERE id = ?', parsed.id);
  if (!row) return { status: 'notFound' };

  const requestedAccount = opts.accountId || undefined;
  const resolvedAccount = ctx.abouts.resolveAccount(parsed.kind, parsed.id, requestedAccount);
  const etag = placeEtag(ctx, parsed, row, coreOnly, requestedAccount ?? null, resolvedAccount);
  if (sameEtag(opts.ifNoneMatch, etag)) return { status: 'notModified', etag };

  const about = ctx.abouts.keptView(parsed.kind, parsed.id, requestedAccount, {
    strictAccount: !!requestedAccount,
    readOnly: true,
  });
  const bundle: P.PlaceProfileBundle = {
    kind: 'place',
    key: parsed.key,
    etag,
    fetchedAt: Date.now(),
    syncSeq: s.journal.position().seq,
    ...(coreOnly ? { coreOnly: true as const } : {}),
    accountId: about?.accountId ?? requestedAccount ?? resolvedAccount ?? null,
    about,
  };

  if (!coreOnly) {
    const changes = s.changes([{ kind: parsed.kind, id: parsed.id }], 100);
    const named = new Set(changes.flatMap((c) => [c.identityId, c.actorId].filter((x): x is string => !!x)));
    bundle.changes = { changes, identities: s.identitiesByIds(named) };
    if (parsed.kind === 'conversation' && row.shape === 'group') {
      bundle.stories = ctx.kinds.stories({ conversationId: parsed.id, readOnly: true });
    }
  }

  return { status: 'ok', bundle };
}
