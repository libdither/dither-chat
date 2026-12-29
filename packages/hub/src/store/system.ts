import type { Database } from 'bun:sqlite';
import { ABOUT_KEYS, type HubId, type MessageFact, type MessageView, type Network, type OriginalSources, type SystemRefs, type SystemItem } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import type { TableRow } from './rows.generated.ts';

type Observation = NonNullable<MessageView['system']>[number];
type Data = Omit<Observation, 'account'> & { total?: number; slots?: number[] };
const ref = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 1024 && !id.includes('\0');
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const oneOf = <T extends string>(x: unknown, ...values: T[]): x is T => values.some(v => x === v);

/** Copy only recognized facts. Never project unknown wire fields, even under a familiar kind. */
function item(network: Network, x: Record<string, unknown>): SystemItem<HubId> | undefined {
  const person = (id: string) => hubId('idn', network, id);
  const { kind, event, subjects, seconds, section, direction } = x;
  switch (kind) {
    case 'safety':
      if (network === 'signal' && ref(x.peer) && oneOf(event, 'changed', 'verified', 'cleared')) return { kind, event, peer: person(x.peer) };
      break;
    case 'session':
      if (oneOf(event, 'reset', 'unreadable')) return { kind, event };
      break;
    case 'setting': {
      const field = ABOUT_KEYS.find(k => k === x.field);
      if (field && seconds === undefined) return { kind, field };
      if (field === 'disappearing' && count(seconds)) return { kind, field, seconds };
      break;
    }
    case 'pin':
    case 'pollEnded': {
      if (x.message !== undefined && !ref(x.message)) break;
      const target = x.message ? { message: hubId('msg', network, x.message) } : {};
      if (kind === 'pollEnded') return { kind, ...target };
      if (oneOf(event, 'pinned', 'unpinned')) return { kind, event, ...target };
      break;
    }
    case 'membership':
      if (!oneOf(event, 'joined', 'left', 'added', 'removed', 'invited', 'promoted', 'demoted')) break;
      if (count(subjects) && subjects) return { kind, event, subjects };
      if (Array.isArray(subjects) && subjects.length && subjects.every(ref)) return { kind, event, subjects: subjects.map(person) };
      break;
    case 'thread':
      if (ref(x.thread)) return { kind, thread: hubId('cnv', network, x.thread) };
      break;
    case 'migration':
      if (ref(x.conversation) && oneOf(direction, 'to', 'from')) return { kind, direction, conversation: hubId('cnv', network, x.conversation) };
      break;
    case 'group':
      if (oneOf(section, 'info', 'members', 'invite', 'permissions')) return { kind, section };
      break;
    case 'serverNotice':
      if (network === 'matrix') return { kind };
      break;
    case 'contact':
      if (ref(x.person)) return { kind, person: person(x.person) };
  }
}

function decode(network: Network, fact: MessageFact): Data | undefined {
  const data = fact.system;
  if (data?.v !== 1 || !Array.isArray(data.items) || data.items.length > 24) return;
  try {
    if (Buffer.byteLength(JSON.stringify(data)) > 8192) return;
  } catch {
    return; // A malformed extension must never take the message down with it.
  }
  const items: SystemItem<HubId>[] = [];
  const slots: number[] = [];
  let named = 0;
  for (const [slot, x] of data.items.entries()) {
    if (!x || typeof x !== 'object') continue;
    const part = item(network, x);
    if (!part) continue;
    if (part.kind === 'membership' && Array.isArray(part.subjects)) named += part.subjects.length;
    if (named > 64) return;
    if (ref(x.actor)) part.actor = hubId('idn', network, x.actor);
    slots.push(slot);
    items.push(part);
  }
  if (items.length) return { event: { v: 1, items }, ...(items.length < data.items.length ? { partial: true, total: data.items.length, slots } : {}) };
}

// An incomplete replay may fill absent fields, never replace a known target. Conflicts stay
// inert across replays, including the legacy reply and thread shortcuts.
function covers(a: Data, b: Data) {
  // Preserve positions as well as the total. A decoder may fill gaps, but it must never
  // move an existing target into a gap and put a different one in the original slot.
  if ((a.total ?? a.event.items.length) !== (b.total ?? b.event.items.length)) return false;
  if ((a.partial && !a.slots) || (b.partial && !b.slots)) return false;
  return b.event.items.every((part, i) => {
    const slot = b.slots?.[i] ?? i;
    const other = a.event.items[a.slots?.indexOf(slot) ?? slot];
    return !!other && Object.entries(part).every(
      ([key, value]) => JSON.stringify(Reflect.get(other, key)) === JSON.stringify(value),
    );
  });
}

type Stored = Partial<Data> & { refs?: SystemRefs };

export function noticeEvent(network: string, value: unknown) {
  if ((network === 'luma' || network === 'partiful') && typeof value === 'string' && /^[A-Za-z0-9_.~:-]{1,120}$/.test(value)) return value;
}

// Scope a sole legacy observer's evidence before a replay can add another observer or overwrite
// the shared pointers. Multiple observers, backups, conflicts and already scoped rows stay untouched.
export function preserveNoticeRefs(db: Database, m: TableRow<'message'>, eventId?: string) {
  const system = m.kind === 'system';
  if (!eventId && !(system && (m.reply_to_id || m.thread_id))) return;
  const refs: SystemRefs = system ? { replyToId: m.reply_to_id ?? undefined, threadId: m.thread_id ?? undefined, eventId } : { eventId };
  db.query(`UPDATE message_seen SET system_json = ?
    WHERE message_id = ? AND mention IS NOT -1 AND system_json IS NULL
      AND (SELECT count(*) FROM message_seen WHERE message_id = ?) = 1`).run(JSON.stringify({ refs }), m.id, m.id);
}

// Each observer supplies its own references, including on a replay after an upgrade.
export function observeSystem(db: Database, id: string, account: string, network: Network, fact: MessageFact, first: boolean): boolean {
  const old = !first && db.query<{ system_json: string | null }, [string, string]>(
    'SELECT system_json FROM message_seen WHERE message_id = ? AND account_id = ?',
  ).get(id, account)?.system_json;
  if (old === 'null') return false;
  const prev: Stored = old ? JSON.parse(old) : {};
  const refs: SystemRefs = { ...prev.refs };
  let conflict = false;
  function record(key: keyof SystemRefs, value: string) {
    if (refs[key] && refs[key] !== value) conflict = true;
    refs[key] = value;
  }
  const system = fact.kind === 'system';
  if (system && ref(fact.replyTo)) record('replyToId', hubId('msg', network, fact.replyTo));
  if (system && ref(fact.threadRoot)) record('threadId', hubId('cnv', network, fact.threadRoot));
  const event = noticeEvent(network, fact.extra?.event);
  if (event) record('eventId', event);

  let next = system ? decode(network, fact) : undefined;
  if (prev.event) {
    const known = { ...prev, event: prev.event };
    if (!next || covers(known, next)) next = known;
    else if (!covers(next, known)) conflict = true;
  }
  const value = conflict ? 'null' : JSON.stringify({ ...next, refs });
  if (value === old) return false;
  db.query('UPDATE message_seen SET system_json = ? WHERE message_id = ? AND account_id = ?').run(value, id, account);
  return true;
}

export function systemView(observers: TableRow<'message_seen'>[], copies: number): Pick<MessageView, 'system' | 'systemConflicts' | 'systemRefs'> {
  const system: Observation[] = [];
  const conflicts: HubId[] = [];
  const refs: NonNullable<MessageView['systemRefs']> = [];
  let scoped = copies !== 1 || observers.length !== 1;
  for (const row of observers) {
    if (!row.system_json) continue;
    const data: Stored | null = JSON.parse(row.system_json);
    if (!data) { conflicts.push(row.account_id); continue; }
    if (data.event) system.push({ account: row.account_id, event: data.event, ...(data.partial ? { partial: true } : {}) });
    if (data.refs) {
      scoped = true;
      if (Object.keys(data.refs).length) refs.push({ account: row.account_id, ...data.refs });
    }
  }
  return {
    ...(scoped ? { systemRefs: refs.sort((a, b) => a.account.localeCompare(b.account)) } : {}),
    ...(system.length ? { system: system.sort((a, b) => a.account.localeCompare(b.account)) } : {}),
    ...(conflicts.length ? { systemConflicts: conflicts.sort() } : {}),
  };
}

/** One visibility check for a whole batch of notice targets or a pin list. A kept profile
 * can still show pins from its own frozen conversation after the live vantage is gone. */
export function visibleOriginals(db: Database, ids: string[], { archive, includeDeleted }: { archive?: string; includeDeleted?: boolean } = {}) {
  const via = new Map<string, Set<string>>();
  const missing = new Set<string>();
  if (ids.length) {
    // Keep missing rows separate from existing originals that this observer cannot see.
    const rows = db.query<{ message_id: string; account_id: string | null }, [string, number, string | null]>(`
      SELECT q.value AS message_id, ms.account_id FROM json_each(?) q
      LEFT JOIN message m ON m.id = q.value
      LEFT JOIN message_seen ms ON ms.message_id = m.id
      WHERE m.id IS NULL OR (ms.account_id IS NOT NULL AND ms.mention IS NOT -1 AND m.imported = 0 AND (m.deleted = 0 OR ?)
        AND (EXISTS (SELECT 1 FROM vantage v WHERE v.target_kind = 'conversation'
          AND v.target_id = m.conversation_id AND v.account_id = ms.account_id)
          OR (m.conversation_id = ? AND EXISTS (SELECT 1 FROM place_archive p
            WHERE p.kind = 'conversation' AND p.id = m.conversation_id))))`).all(JSON.stringify(ids), includeDeleted ? 1 : 0, archive ?? null);
    for (const row of rows) {
      if (row.account_id === null) {
        missing.add(row.message_id);
        continue;
      }
      const accounts = via.get(row.message_id) ?? new Set<string>();
      accounts.add(row.account_id);
      via.set(row.message_id, accounts);
    }
  }
  return { visible: (id: string, account: string) => !!via.get(id)?.has(account), missing };
}

/** Ordinary replies remain unscoped, even when another line links to the same message. */
export function resolveOriginals(db: Database, refs: OriginalSources, { refresh = false } = {}) {
  const scoped: string[] = [];
  for (const [id, accounts] of refs) if (accounts) scoped.push(id);
  // A live notice can be the first reference to a deleted original. Its
  // tombstone must precede any older saved quote the client opens later.
  const { visible, missing } = visibleOriginals(db, scoped, { includeDeleted: true });
  const allowed = (id: string, accounts: Set<string> | null) => !accounts || [...accounts].some(a => visible(id, a));
  // A page or reconnect replaces cached originals. quoteTargets will report physical
  // removals as well as observed tombstones for soft deletions.
  const ids = refresh ? missing : new Set<string>();
  let hiddenNoticeQuotes: Record<HubId, HubId[]> | undefined;
  for (const [id, accounts] of refs) {
    if (allowed(id, accounts)) ids.add(id);
    // When a full view travels, it already replaces any stale location and observers.
    else if (refresh && accounts && !missing.has(id)) (hiddenNoticeQuotes ??= {})[id] = [...accounts];
  }
  return { ids, allowed, hiddenNoticeQuotes };
}
