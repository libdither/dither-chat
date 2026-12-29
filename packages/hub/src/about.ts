/**
 * About and settings (docs/group-settings.md): asks the adapter for a conversation's or space's About, keeps the
 * answer, turns it into hub ids, and passes a change on only when the network's rules and a fresh About say this
 * account may make it.
 */
import type * as P from '@dither-chat/protocol';
import { ABOUT_LABEL, aboutChangeProblem, ADD_MEMBERS_MAX, addMembersNotBuilt, NETWORK_META, normalizePlaceInvite } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { givePace, takePace } from './add.ts';
import type { Attempt } from './attempts.ts';
import { lockedModeration, moderationView } from './moderation.ts';
import { feedRefusalFor, isFeed } from './feed.ts';
import type { Store } from './store.ts';
import { latestPins, pinReports } from './store/pins.ts';
import { visibleOriginals } from './store/system.ts';

interface AboutDeps {
  store: Store;
  online: (accountId: string) => boolean;
  command: <T>(
    accountId: string,
    cmd: { t: 'about'; target: P.AboutTarget } | { t: 'configure'; target: P.AboutTarget; change: P.AboutChange } | { t: 'addMembers'; target: P.AboutTarget; people: string[] },
    timeoutMs?: number,
  ) => Promise<T>;
  /** Which account speaks for a conversation (the one that would send), honouring a request. */
  pickAccount: (conversationId: string, requested?: string) => string | null;
  /** A line in the account's log on the hub. */
  note?: (accountId: string, line: string) => void;
  /** Flush newly kept abouts to connected clients after background SWR completes. */
  changed?: () => void;
  now?: () => number;
}

/** How long the hub waits for people to be added: each is its own request on some networks. */
const ADD_MEMBERS_TIMEOUT = 90_000;
/** At most this many people offered to pick from. */
const CANDIDATES_MAX = 400;
/** A kept About this recent is returned without re-asking the network unless `?fresh=1`. */
const ABOUT_FRESH_MS = 5 * 60_000;

type Kind = P.AboutTarget['kind'];

export class AboutError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export const caps = (store: Store, accountId: string): P.Capability[] => JSON.parse(store.account(accountId)?.capabilities ?? '[]');

// Use the same account for the profile validator, settings and pins. Only a
// read-only archive without a live vantage can use the last account's answer.
export function keptAboutRow(store: Store, id: string, accountId: string | null) {
  type Row = { data: string; fetched_at: number; account_id: string };
  return accountId
    ? store.one<Row>('SELECT data, fetched_at, account_id FROM about WHERE target_id = ? AND account_id = ?', id, accountId)
    : store.one<Row>('SELECT data, fetched_at, account_id FROM about WHERE target_id = ? ORDER BY fetched_at DESC LIMIT 1', id);
}

export class Abouts {
  /** In-flight live About fetches, keyed by target+account so concurrent or background SWR asks deduplicate. */
  private asking = new Map<string, Promise<P.AboutView>>();

  constructor(private d: AboutDeps) {}

  private get now() {
    return this.d.now?.() ?? Date.now();
  }

  private target(kind: Kind, id: string): { network: P.Network; nativeId: string } | null {
    return this.d.store.nativeOf(kind, id);
  }

  private account(kind: Kind, id: string, requested?: string): string | null {
    if (kind === 'conversation') return this.d.pickAccount(id, requested);
    const vs = this.d.store.vantageAccounts('space', id);
    if (requested && vs.includes(requested)) return requested;
    return vs.find((a) => this.d.online(a)) ?? vs[0] ?? null;
  }

  private fetchLive(kind: Kind, id: string, network: P.Network, accountId: string, nativeId: string): Promise<P.AboutView> {
    const key = `${kind}:${id}:${accountId}`;
    const live = this.asking.get(key);
    if (live) return live;
    const p = (async () => {
      const started = this.now;
      const about = await this.d.command<P.About>(accountId, { t: 'about', target: { kind, nativeId } }, 30_000);
      return this.keepView(kind, id, network, accountId, about, started, 'read');
    })().finally(() => this.asking.delete(key));
    this.asking.set(key, p);
    return p;
  }

  /** The About as the network has it now, or (with `swr`) the last one kept while refreshing in the background when stale. */
  async get(kind: Kind, id: string, requested?: string, opts?: { swr?: boolean }): Promise<P.AboutView> {
    const t = this.target(kind, id);
    if (!t) throw new AboutError(`no such ${kind}`, 404);
    const accountId = this.account(kind, id, requested);
    if (requested && accountId !== requested) throw new AboutError(`That account is no longer in this ${kind}.`, 409);
    const name = accountId ? this.d.store.account(accountId)?.label : null;
    // A conversation the hub made (a feed, logged posts, a followed post): the network has no settings for it to ask.
    if (kind === 'conversation' && isFeed(this.d.store.db, id)) return this.fallback(kind, id, t.network, accountId, feedRefusalFor(this.d.store.db, id)!);
    if (accountId && this.d.online(accountId) && caps(this.d.store, accountId).includes('about')) {
      const k = opts?.swr ? this.kept(id, accountId) : null;
      if (k) {
        if (this.now - k.at >= ABOUT_FRESH_MS)
          void this.fetchLive(kind, id, t.network, accountId, t.nativeId)
            .then(() => this.d.changed?.())
            .catch(() => {});
        return this.view(kind, id, t.network, accountId, k.about, k.at, undefined, caps(this.d.store, accountId).includes('configure'));
      }
      // Only the live request is shared. A scoped caller must never inherit another account's cache.
      return this.fetchLive(kind, id, t.network, accountId, t.nativeId).catch((e: Error) =>
        this.fallback(kind, id, t.network, accountId, `Could not ask ${NETWORK_META[t.network].name}: ${e.message}`));
    }
    const why = !accountId
      ? this.d.store.placeArchive(kind, id)
        ? `You left this ${kind}; showing what was kept.`
        : `None of your accounts is in this ${kind}.`
      : !this.d.online(accountId)
        ? `${NETWORK_META[t.network].name} · ${name} is not connected; this is what it said last.`
        : `This account's adapter cannot read settings yet.`;
    return this.fallback(kind, id, t.network, accountId, why);
  }

  /** Resolve which of your accounts sees a conversation or space (pure, read-only). */
  resolveAccount(kind: Kind, id: string, requested?: string): string | null {
    return this.account(kind, id, requested);
  }

  /**
   * The About this hub kept from the last time it asked, without asking the network again: cheap enough for the message
   * box's disappearing-messages button (docs/group-settings.md). null: none kept yet.
   */
  keptView(kind: Kind, id: string, requested?: string, opts?: { strictAccount?: boolean; readOnly?: boolean }): P.AboutView | null {
    const t = this.target(kind, id);
    if (!t) throw new AboutError(`no such ${kind}`, 404);
    const strict = opts?.strictAccount === true && !!requested;
    const accId = this.account(kind, id, requested);
    if (strict && accId !== requested) return null;
    const k = this.kept(id, accId);
    if (!k) return null;
    if (!accId) {
      const reason = `You left this ${kind}; showing what was kept.`;
      return this.view(kind, id, t.network, k.accountId, readOnly(k.about, reason), k.at, reason, false, true);
    }
    const live = this.d.online(k.accountId) && caps(this.d.store, k.accountId).includes('configure');
    return this.view(kind, id, t.network, k.accountId, k.about, k.at, undefined, live, opts?.readOnly === true);
  }

  /** Change one thing, through the account whose view this is. Answers with the About as it now stands. */
  async configure(kind: Kind, id: string, change: P.AboutChange, requested?: string): Promise<P.AboutView> {
    const t = this.target(kind, id);
    if (!t) throw new AboutError(`no such ${kind}`, 404);
    if (kind === 'conversation' && isFeed(this.d.store.db, id)) throw new AboutError(feedRefusalFor(this.d.store.db, id)!, 409);
    if (!change || typeof change !== 'object' || typeof (change as { key?: unknown }).key !== 'string') throw new AboutError('what should change?', 400);
    const problem = aboutChangeProblem(t.network, kind, change);
    if (problem) throw new AboutError(problem, 400);
    const accountId = this.account(kind, id, requested);
    if (requested && accountId !== requested) throw new AboutError(`That account is no longer in this ${kind}.`, 409);
    if (!accountId) throw new AboutError(`None of your accounts is in this ${kind}.`, 409);
    const acc = this.d.store.account(accountId)!;
    if (!this.d.online(accountId)) throw new AboutError(`${NETWORK_META[t.network].name} · ${acc.label} is not connected`, 409);
    if (!caps(this.d.store, accountId).includes('configure')) throw new AboutError(`${acc.label} cannot change settings on ${NETWORK_META[t.network].name}`, 409);
    // A new picture goes to adapters that take one (the hub gave it a file:// URL in its upload spool).
    if (change.key === 'avatar' && !caps(this.d.store, accountId).includes('setPicture')) throw new AboutError(`Changing the picture isn't built for ${acc.label} on ${NETWORK_META[t.network].name} yet.`, 409);
    const target = { kind, nativeId: t.nativeId };
    // Never on a stale answer: what this account may do can have changed since the panel opened.
    const readAt = this.now;
    const fresh = await this.d.command<P.About>(accountId, { t: 'about', target }, 30_000).catch((e: Error) => {
      throw new AboutError(`Could not ask ${NETWORK_META[t.network].name}: ${e.message}`, 502);
    });
    const refusal = refusalOf(fresh, change);
    if (refusal) throw new AboutError(refusal, 403);
    const writeAt = this.now;
    const after = await this.d.command<P.About>(accountId, { t: 'configure', target, change }, 60_000).catch((e: Error) => {
      throw new AboutError(e.message, 502);
    });
    const about = after && typeof after === 'object' && 'fields' in after ? after : fresh;
    return this.keepView(kind, id, t.network, accountId, about, about === fresh ? readAt : writeAt);
  }

  /**
   * GET /api/conversations/:id/members/candidates: whom this account could add here, by the About it last gave (asked
   * again only when none is kept): its friends where the network adds only friends, else its contacts and the people
   * it has a direct conversation with, else also everyone in its other groups. People it talked with lately first;
   * nobody in it already, nobody whose request still waits on you, and never the account itself or a bot.
   */
  async candidates(id: string, requested?: string): Promise<P.MemberCandidatesView> {
    const t = this.target('conversation', id);
    if (!t) throw new AboutError('no such conversation', 404);
    const accountId = this.account('conversation', id, requested);
    if (!accountId) throw new AboutError('None of your accounts is in this conversation.', 409);
    let about = this.kept(id, accountId)?.about ?? null;
    if (!about && this.d.online(accountId) && caps(this.d.store, accountId).includes('about')) {
      const started = this.now;
      about = await this.d.command<P.About>(accountId, { t: 'about', target: { kind: 'conversation', nativeId: t.nativeId } }, 30_000).catch(() => null);
      if (about) about = this.keep(id, accountId, about, started).about;
    }
    const adding = about?.adding;
    const who: P.AddWho = adding?.who ?? 'known';
    const inIt = new Set((this.d.store.db.query('SELECT identity_id FROM participant WHERE conversation_id = ?').all(id) as { identity_id: string }[]).map((r) => r.identity_id));
    for (const m of about?.members?.list ?? []) inIt.add(hubId('idn', t.network, m.id));
    return {
      accountId,
      who,
      mode: adding?.mode ?? 'add',
      ...(adding?.room !== undefined ? { room: adding.room } : {}),
      ...candidatePool(this.d.store, accountId, t.network, who, inIt),
    };
  }

  /**
   * POST /api/conversations/:id/members { identities, accountId? }: add these people through the account whose view
   * this is, when a fresh About says it may and there is room. Each person counts once against the account's day.
   */
  async addMembers(id: string, b: { identities?: unknown; accountId?: unknown }, a?: Attempt): Promise<P.AddMembersView> {
    const t = this.target('conversation', id);
    if (!t) throw new AboutError('no such conversation', 404);
    if (isFeed(this.d.store.db, id)) throw new AboutError(feedRefusalFor(this.d.store.db, id)!, 409);
    // For the hub's log (attempts.ts), filled in as it becomes known.
    if (a) a.network = t.network;
    const wanted = Array.isArray(b.identities) ? [...new Set(b.identities)] : [];
    if (!wanted.length || wanted.length > ADD_MEMBERS_MAX || !wanted.every((x) => typeof x === 'string' && x)) throw new AboutError(`Pick 1 to ${ADD_MEMBERS_MAX} people`, 400);
    const accountId = this.account('conversation', id, typeof b.accountId === 'string' ? b.accountId : undefined);
    if (!accountId) throw new AboutError('None of your accounts is in this conversation.', 409);
    const acc = this.d.store.account(accountId)!;
    const net = NETWORK_META[t.network].name;
    const group = this.d.store.one<{ name: string | null }>('SELECT name FROM conversation WHERE id = ?', id)?.name ?? 'a group';
    if (a) Object.assign(a, { accountId, what: group });
    const people: { identityId: string; nativeId: string }[] = [];
    for (const identityId of wanted as string[]) {
      const n = this.d.store.nativeOf('identity', identityId);
      if (!n) throw new AboutError('Nobody by that id', 404);
      if (n.network !== t.network) throw new AboutError(`Only ${net} people can be added to a ${net} group`, 400);
      if (identityId === acc.self_identity) throw new AboutError('That is this account', 400);
      // Left out of the candidates on purpose.
      if (this.d.store.isSelf(identityId)) throw new AboutError('That is one of your own accounts', 400);
      people.push({ identityId, nativeId: n.nativeId });
    }
    if (!caps(this.d.store, accountId).includes('addMembers')) throw new AboutError(addMembersNotBuilt(t.network), 409);
    if (!this.d.online(accountId)) throw new AboutError(`${net} · ${acc.label} is not connected`, 409);
    const target = { kind: 'conversation' as const, nativeId: t.nativeId };
    // Never on a stale answer: who may add, and how many fit, can have changed since the panel opened.
    const readAt = this.now;
    const fresh = await this.d.command<P.About>(accountId, { t: 'about', target }, 30_000).catch((e: Error) => {
      throw new AboutError(`Could not ask ${net}: ${e.message}`, 502);
    });
    this.keep(id, accountId, fresh, readAt);
    const adding = fresh.adding;
    if (!adding?.can) throw new AboutError(adding?.reason ?? 'You cannot add people here.', 403);
    const inIt = new Set((fresh.members?.list ?? []).map((m) => m.id));
    const todo = people.filter((p) => !inIt.has(p.nativeId));
    if (!todo.length) throw new AboutError(people.length === 1 ? 'They are in it already' : 'They are all in it already', 409);
    if (adding.room !== undefined && todo.length > adding.room) throw new AboutError(adding.room ? `Only ${adding.room} more fit here` : 'There is no room for anyone else', 409);
    // One slot each, all or none.
    const db = this.d.store.db;
    const at = this.now;
    let taken = 0;
    for (; taken < todo.length; taken++) {
      const p = takePace(db, acc, 'members', at);
      if (!p.ok) {
        for (let i = 0; i < taken; i++) givePace(db, acc.id, 'members', at);
        throw new AboutError(taken ? `${p.error} (${taken} of the ${todo.length} would fit)` : p.error, 429);
      }
    }
    let r: P.AddMembersResult;
    try {
      r = (await this.d.command<P.AddMembersResult>(accountId, { t: 'addMembers', target, people: todo.map((p) => p.nativeId) }, ADD_MEMBERS_TIMEOUT)) ?? { added: [] };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/timed out/i.test(msg)) throw new AboutError(`${net} did not answer in ${ADD_MEMBERS_TIMEOUT / 1000} seconds. It may still have gone through: look again in a minute.`, 504);
      // Refused before anything went out (the adapter's own check): the slots are given back.
      if (!/disconnected|not connected/i.test(msg)) for (let i = 0; i < taken; i++) givePace(db, acc.id, 'members', at);
      throw new AboutError(msg, 502);
    }
    const byNative = new Map(todo.map((p) => [p.nativeId, p.identityId]));
    const ids = (xs: unknown) => (Array.isArray(xs) ? xs : []).map((x) => byNative.get(String(x))).filter((x): x is string => !!x);
    const added = ids(r.added);
    const invited = ids(r.invited);
    const failed = (Array.isArray(r.failed) ? r.failed : [])
      .map((f) => ({ identityId: byNative.get(String(f?.id)) ?? '', reason: typeof f?.reason === 'string' && f.reason ? f.reason.slice(0, 300) : `${net} refused` }))
      .filter((f) => f.identityId);
    const names = (xs: string[]) => this.d.store.identitiesByIds(xs).map((i) => i.handle ?? i.displayName ?? i.nativeId).join(', ');
    this.d.note?.(
      accountId,
      `[add] ${[added.length && `added ${names(added)}`, invited.length && `invited ${names(invited)}`, failed.length && `could not add ${names(failed.map((f) => f.identityId))}`].filter(Boolean).join('; ') || 'added nobody'} (${group})`,
    );
    let about: P.AboutView | null = null;
    if (r.about && typeof r.about === 'object' && 'fields' in r.about) {
      about = this.keepView('conversation', id, t.network, accountId, r.about, at);
    }
    return { accountId, added, invited, failed, about };
  }

  /** A completed edit can supersede a background read started during that edit.
   * Keep the original pin read time, even for unpins delivered after the edit. */
  keepView(kind: Kind, id: string, network: P.Network, accountId: string, about: P.About, started: number, source: 'read' | 'edit' = 'edit') {
    const k = this.keep(id, accountId, about, source === 'read' ? started : this.now, started);
    return this.view(kind, id, network, accountId, k.about, k.at, undefined, caps(this.d.store, accountId).includes('configure'));
  }

  /** Use the start of a read for the live reply, cache and validator. A late
   * network read cannot replace a newer answer or undo an intervening unpin. */
  keep(targetId: string, accountId: string, about: P.About, at = this.now, started = at) {
    // Member lookups also keep an About. No adapter clock can advance the
    // pin list past the start of the request that returned it.
    if (about.pinned && (started < at || about.pinned.observedAt !== undefined)) {
      const observedAt = Math.min(started, about.pinned.observedAt ?? started);
      about = { ...about, pinned: { ...about.pinned, observedAt } };
    }
    // Settings that changed since this account last said (docs/history.md). Name, description and picture come with
    // the conversation itself and are logged there.
    const kind = this.d.store.one<{ n: number }>('SELECT 1 AS n FROM space WHERE id = ?', targetId) ? 'space' : 'conversation';
    const prev = this.kept(targetId, accountId);
    if (prev && prev.at > at) return prev;
    if (prev) {
      for (const [k, f] of Object.entries(about.fields) as [P.AboutKey, P.AboutSetting][]) {
        if (k === 'name' || k === 'topic' || k === 'avatar' || f.value === null) continue;
        const was = prev.about.fields[k]?.value;
        if (was === undefined || was === null || JSON.stringify(was) === JSON.stringify(f.value)) continue;
        this.d.store.logChange(kind, targetId, k, String(was), String(f.value), accountId);
      }
    }
    this.d.store.db
      .query('INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT (target_id, account_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at')
      .run(targetId, accountId, JSON.stringify(about), at);
    this.d.store.dirty.extra = this.d.store.dirty.extra.filter((e) => !(e.t === 'about' && e.targetKind === kind && e.targetId === targetId));
    this.d.store.dirty.extra.push({ t: 'about', targetKind: kind, targetId, at });
    const native = this.d.store.nativeOf(kind, targetId);
    if (native) recordAboutInvite(this.d.store, kind, targetId, native.network, about);
    this.d.store.ingestAboutMembers(kind, targetId, accountId, about);
    return { about, at, accountId };
  }

  private kept(targetId: string, accountId: string | null): { about: P.About; at: number; accountId: string } | null {
    const r = keptAboutRow(this.d.store, targetId, accountId);
    if (!r) return null;
    try {
      return { about: JSON.parse(r.data), at: r.fetched_at, accountId: r.account_id };
    } catch {
      return null;
    }
  }

  /** Nothing editable: the last answer kept, else the name, topic, picture and members the hub stores. */
  private fallback(kind: Kind, id: string, network: P.Network, accountId: string | null, stale: string): P.AboutView {
    const k = this.kept(id, accountId);
    if (k) return this.view(kind, id, network, k.accountId, readOnly(k.about, stale), k.at, stale, false);
    const s = this.d.store;
    const row =
      kind === 'conversation'
        ? s.one<{ name: string | null; topic: string | null; avatar_url: string | null; encrypted: number }>('SELECT name, topic, avatar_url, encrypted FROM conversation WHERE id = ?', id)
        : s.one<{ name: string | null; topic: string | null; avatar_url: string | null; encrypted: number }>('SELECT name, topic, icon_url AS avatar_url, 0 AS encrypted FROM space WHERE id = ?', id);
    const fields: P.AboutFields = {};
    const no = { canEdit: false, reason: stale };
    if (row?.name) fields.name = { value: row.name, ...no };
    if (row?.topic) fields.topic = { value: row.topic, ...no };
    if (row?.avatar_url) fields.avatar = { value: row.avatar_url, ...no };
    if (row?.encrypted) fields.encrypted = { value: true, ...no };
    const parts = kind === 'conversation' ? (s.db.query('SELECT i.native_id FROM participant p JOIN identity i ON i.id = p.identity_id WHERE p.conversation_id = ?').all(id) as { native_id: string }[]) : [];
    const about: P.About = { fields, ...(parts.length ? { members: { list: parts.map((p) => ({ id: p.native_id })), complete: true } } : {}) };
    return this.view(kind, id, network, accountId, about, Date.now(), stale, false);
  }

  /** Native ids to hub ids, media to signed paths, pins to the messages the hub has. */
  view(kind: Kind, id: string, network: P.Network, accountId: string | null, about: P.About, fetchedAt: number, stale: string | undefined, configurable: boolean, readOnlyMode = false): P.AboutView {
    const s = this.d.store;
    const acc = accountId ? s.account(accountId) : null;
    const fields: P.AboutFields = { ...about.fields };
    if (fields.avatar?.value) fields.avatar = { ...fields.avatar, value: s.mediaUrl(fields.avatar.value, accountId) ?? '' };
    const members = about.members && {
      list: about.members.list.map((m) => ({
        identityId: acc && !readOnlyMode ? s.ensureIdentity(acc, m.id) : hubId('idn', network, m.id),
        ...(m.role ? { role: m.role } : {}),
        ...(m.rank !== undefined ? { rank: m.rank } : {}),
        ...(m.color ? { color: m.color } : {}),
        ...(m.label && typeof m.label === 'object' ? { label: m.label } : {}),
        ...(m.mod && typeof m.mod === 'object' ? { mod: m.mod } : {}),
      })),
      total: about.members.total,
      complete: about.members.complete,
    };
    let pinned: P.AboutView['pinned'];
    if (about.pinned) {
      const { ids, missing } = visiblePins(s, kind, id, network, accountId, about.pinned, fetchedAt);
      const found = ids.map((m) => s.messageView(m)).filter((m): m is P.MessageView => !!m && !m.deleted);
      pinned = { observedAt: about.pinned.observedAt, messages: found, missing: missing + ids.length - found.length, canEdit: about.pinned.canEdit, ...(about.pinned.reason ? { reason: about.pinned.reason } : {}) };
    }
    const coverage = kind === 'space' && s.one<{ n: number }>(`SELECT 1 AS n FROM space WHERE id = ? AND kind = 'community'`, id) ? s.memberCoverage(id) : undefined;
    const adding = addingOf(s, kind, id, network, accountId, about.adding, stale);
    const canConfigure =
      configurable && !stale && (Object.values(fields).some((f) => f?.canEdit) || !!about.invite?.canCreate || !!about.invite?.canRevoke || !!about.pinned?.canEdit || !!about.nick?.canEdit);
    const moderation = moderationView(s, acc, network, about.moderation, readOnlyMode);
    const named = [...(members?.list.map((m) => m.identityId) ?? []), ...(moderation?.banned ?? []), ...(moderation?.requesting ?? [])];
    return {
      ...about,
      fields,
      members,
      moderation,
      identities: s.identitiesByIds([...new Set(named)]),
      pinned,
      // A group's owner in hub ids, as the members are (threads.ts AboutOwnership).
      ...(about.ownership ? { ownership: { ...about.ownership, ...(about.ownership.owner ? { owner: acc && !readOnlyMode ? s.ensureIdentity(acc, about.ownership.owner) : hubId('idn', network, about.ownership.owner) } : {}) } } : {}),
      ...(adding ? { adding } : { adding: undefined }),
      ...(coverage ? { coverage } : {}),
      target: { kind, id },
      network,
      accountId,
      fetchedAt,
      ...(stale ? { stale } : {}),
      canConfigure,
    };
  }
}

/**
 * Whom this account could put in a group on its network (adding people, making a group): its friends where the network
 * takes only friends, else its contacts and the people it has a direct conversation with, else also everyone in its
 * other groups. People it talked with lately first, at most CANDIDATES_MAX; nobody in `inIt`, nobody whose request
 * still waits on you (adding them would answer it), and never the account itself or a bot.
 */
export function candidatePool(store: Store, accountId: string, network: P.Network, who: P.AddWho, inIt: ReadonlySet<string> = new Set()): Pick<P.MemberCandidatesView, 'candidates' | 'identities'> {
  const db = store.db;
  const acc = store.account(accountId)!;
  const links = new Map((db.query(`SELECT identity_id, relationship FROM person_link WHERE account_id = ? AND relationship IN ('friend', 'contact')`).all(accountId) as { identity_id: string; relationship: P.PersonRelationship }[]).map((r) => [r.identity_id, r.relationship]));
  // When this account last had a message with each person in a direct conversation.
  const talked = new Map(
    (
      db
        .query(
          `SELECT p.identity_id AS id, MAX(c.last_message_at) AS at FROM vantage v JOIN conversation c ON c.id = v.target_id AND c.shape = 'direct'
           JOIN participant p ON p.conversation_id = c.id WHERE v.account_id = ? AND v.target_kind = 'conversation' GROUP BY p.identity_id`,
        )
        .all(accountId) as { id: string; at: number | null }[]
    ).map((r) => [r.id, r.at ?? 0]),
  );
  const pool = new Set<string>(who === 'friends' ? [...links].filter(([, r]) => r === 'friend').map(([i]) => i) : [...links.keys(), ...talked.keys()]);
  if (who === 'known')
    for (const r of db
      .query(`SELECT DISTINCT p.identity_id AS id FROM vantage v JOIN conversation c ON c.id = v.target_id AND c.shape = 'group' JOIN participant p ON p.conversation_id = c.id WHERE v.account_id = ? AND v.target_kind = 'conversation'`)
      .all(accountId) as { id: string }[])
      pool.add(r.id);
  const asking = new Set((db.query('SELECT from_id FROM add_request WHERE account_id = ? AND from_id IS NOT NULL AND for_others = 0 AND resolved_at IS NULL').all(accountId) as { from_id: string }[]).map((r) => r.from_id));
  const ids = [...pool].filter((i) => !inIt.has(i) && !asking.has(i) && i !== acc.self_identity && !store.isSelf(i));
  const rows = store.identitiesByIds(ids).filter((i) => i.network === network && !i.isBot);
  const name = (i: P.IdentityView) => (i.personId ? store.one<{ name: string }>('SELECT name FROM person WHERE id = ?', i.personId)?.name : null) ?? i.nickname ?? i.displayName ?? i.handle ?? i.nativeId;
  const named = rows.map((i) => ({ i, at: talked.get(i.id) ?? 0, name: name(i).toLocaleLowerCase() }));
  named.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  const shown = named.slice(0, CANDIDATES_MAX);
  return {
    candidates: shown.map(({ i, at }) => ({ identityId: i.id, ...(links.get(i.id) ? { relationship: links.get(i.id) } : {}), ...(at ? { lastTalked: at } : {}) })),
    identities: shown.map((x) => x.i),
  };
}

/** Why this account may not make this change, by the About it just gave; null if it may. */
export function refusalOf(about: P.About, change: P.AboutChange): string | null {
  if (change.key === 'invite') {
    const inv = about.invite;
    const may = change.op === 'create' ? inv?.canCreate : inv?.canRevoke;
    return may ? null : (inv?.reason ?? 'You cannot change the invite link here.');
  }
  if (change.key === 'pin') return about.pinned?.canEdit ? null : (about.pinned?.reason ?? 'You cannot pin messages here.');
  const f = about.fields[change.key];
  if (!f) return `${ABOUT_LABEL[change.key]} is not a setting here.`;
  return f.canEdit ? null : (f.reason ?? `You cannot change ${ABOUT_LABEL[change.key].toLowerCase()} here.`);
}

/** The same About with nothing editable, saying why. */
export function readOnly(about: P.About, reason: string): P.About {
  const fields: P.AboutFields = {};
  for (const [k, f] of Object.entries(about.fields) as [P.AboutKey, P.AboutSetting][]) (fields as Record<string, P.AboutSetting>)[k] = { ...f, canEdit: false, reason };
  return {
    ...about,
    fields,
    ...(about.invite ? { invite: { ...about.invite, canCreate: false, canRevoke: false, reason } } : {}),
    ...(about.pinned ? { pinned: { ...about.pinned, canEdit: false, reason } } : {}),
    ...(about.adding ? { adding: { ...about.adding, can: false, reason } } : {}),
    ...(about.leaving ? { leaving: { ...about.leaving, can: false, reason } } : {}),
    ...(about.nick ? { nick: { ...about.nick, canEdit: false, reason } } : {}),
    ...(about.moderation ? { moderation: lockedModeration(about.moderation, reason) } : {}),
    ...(about.label ? { label: { ...about.label, canEdit: false, reason } } : {}),
  };
}

/**
 * Adding people, as this view may offer it: what the adapter said, locked while stale or when the account cannot
 * (an adapter without 'addMembers'); for a group whose adapter says nothing, why not, so the panel never offers a
 * button nothing is behind and never leaves the reader guessing.
 */
function addingOf(s: Store, kind: Kind, id: string, network: P.Network, accountId: string | null, adding: P.AboutAdding | undefined, stale: string | undefined): P.AboutAdding | undefined {
  const able = !!accountId && caps(s, accountId).includes('addMembers');
  if (adding && typeof adding === 'object') {
    const a: P.AboutAdding = { can: !!adding.can, who: adding.who ?? 'known', mode: adding.mode === 'invite' ? 'invite' : 'add', ...(typeof adding.reason === 'string' ? { reason: adding.reason } : {}), ...(typeof adding.room === 'number' ? { room: adding.room } : {}) };
    if (stale) return { ...a, can: false, reason: stale };
    if (!able) return { ...a, can: false, reason: addMembersNotBuilt(network) };
    return a;
  }
  if (able || kind !== 'conversation') return undefined;
  const group = s.one<{ shape: string }>('SELECT shape FROM conversation WHERE id = ?', id)?.shape === 'group';
  return group ? { can: false, reason: addMembersNotBuilt(network), who: 'known', mode: 'add' } : undefined;
}

/** Passively remember the best invite link seen in an About (vanity > permanent existing link > longest-lived link). */
export function recordAboutInvite(store: Store, kind: 'space' | 'conversation', id: string, network: P.Network, about: P.About): P.PlaceInviteView | null {
  const inv = about.invite;
  if (!inv) return null;
  if (inv.vanity) {
    const n = normalizePlaceInvite(network, inv.vanity);
    if (n) return store.maybeRecordInvite(kind, id, { url: n.url, source: 'vanity', expiresAt: null });
  }
  const now = Date.now();
  const links = (inv.links ?? []).filter((l) => !l.temporary && (!l.expiresAt || l.expiresAt > now) && (!l.maxUses || (l.uses ?? 0) < l.maxUses));
  const permanent = links.find((l) => !l.expiresAt && !l.maxUses);
  if (permanent) {
    const n = normalizePlaceInvite(network, permanent.url);
    if (n) return store.maybeRecordInvite(kind, id, { url: n.url, source: 'existing', expiresAt: null });
  }
  const best = [...links].sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity))[0];
  if (best) {
    const n = normalizePlaceInvite(network, best.url);
    if (n) return store.maybeRecordInvite(kind, id, { url: n.url, source: 'existing', expiresAt: best.expiresAt ?? null });
  }
  if (inv.link) {
    const n = normalizePlaceInvite(network, inv.link);
    if (n) return store.maybeRecordInvite(kind, id, { url: n.url, source: 'existing', expiresAt: null });
  }
  return null;
}

// A network list can predate our first pin event. A later unpin removes
// the entry altogether. It is not a missing or inaccessible original.
function reportedPins(s: Store, network: P.Network, messages: string[], started: number) {
  const ids = messages.map(n => hubId('msg', network, n));
  const changes = latestPins(s.db, ids);
  return messages.filter((_, i) => {
    const change = changes.get(ids[i]!);
    return change?.kind !== 'unpin' || change.at < started;
  });
}

// Use the same set for the list and its cache validator. Only the network's own list can
// report missing pins. A pin inferred from local history requires a visible original.
export function visiblePins(s: Store, kind: Kind, id: string, network: P.Network, accountId: string | null, pinned: P.AboutPinned, fetchedAt: number) {
  const reported = reportedPins(s, network, pinned.messages, pinned.observedAt ?? fetchedAt).map(n => hubId('msg', network, n));
  const ids = [...reported];
  if (!pinned.complete && kind === 'conversation') for (const m of pinnedSeen(s, id)) if (!ids.includes(m)) ids.push(m);
  if (!accountId || !ids.length) return { ids, missing: 0 };
  const { visible } = visibleOriginals(s.db, ids, { archive: kind === 'conversation' ? id : undefined });
  return { ids: ids.filter(m => visible(m, accountId)), missing: reported.filter(m => !visible(m, accountId)).length };
}

/** Messages of a conversation the hub last saw pinned (their latest pin or unpin event is a pin), newest pin first. */
export function pinnedSeen(s: { db: { query(sql: string): { all(...a: unknown[]): unknown[] } } }, conversationId: string): string[] {
  const rows = s.db
    .query(
      `SELECT e.message_id, MAX(e.at) AS at, (SELECT e2.kind FROM ${pinReports} e2
         WHERE e2.message_id = e.message_id ORDER BY e2.at DESC, e2.id DESC LIMIT 1) AS last
       FROM ${pinReports} e JOIN message m ON m.id = e.message_id
       WHERE m.conversation_id = ? GROUP BY e.message_id ORDER BY at DESC LIMIT 50`,
    )
    .all(conversationId) as { message_id: string; last: string }[];
  return rows.filter((r) => r.last === 'pin').map((r) => r.message_id);
}
