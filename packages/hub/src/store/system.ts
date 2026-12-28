import type { Database } from 'bun:sqlite';
import { ABOUT_KEYS, type HubId, type MessageFact, type MessageView, type Network, type SystemItem } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import type { TableRow } from './rows.generated.ts';

type Observation = NonNullable<MessageView['system']>[number];
type Data = Omit<Observation, 'account'> & { total?: number };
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
  let named = 0;
  for (const x of data.items) {
    if (!x || typeof x !== 'object') continue;
    const part = item(network, x);
    if (!part) continue;
    if (part.kind === 'membership' && Array.isArray(part.subjects)) named += part.subjects.length;
    if (named > 64) return;
    if (ref(x.actor)) part.actor = hubId('idn', network, x.actor);
    items.push(part);
  }
  if (items.length) return { event: { v: 1, items }, ...(items.length < data.items.length ? { partial: true, total: data.items.length } : {}) };
}

// An incomplete replay may fill absent fields, never replace a known target. Conflicts stay
// inert across replays, including the legacy reply and thread shortcuts.
function covers(a: Data, b: Data) {
  // A newer decoder can recognize items in gaps of a partial observation.
  // Keep the relative order and require every previously known field to agree.
  if (!b.partial && (a.partial || a.event.items.length !== b.event.items.length)) return false;
  // A shorter replay cannot prove that all unknown items were recovered.
  if (b.partial && !a.partial && a.event.items.length < (b.total ?? b.event.items.length + 1)) return false;
  let i = 0;
  for (const part of b.event.items) {
    const matches = (other: SystemItem<HubId>) => Object.entries(part).every(
      ([key, value]) => JSON.stringify(Reflect.get(other, key)) === JSON.stringify(value),
    );
    while (i < a.event.items.length && !matches(a.event.items[i]!)) i++;
    if (i === a.event.items.length) return false;
    i++;
  }
  return true;
}

export function observeSystem(db: Database, id: string, account: string, network: Network, fact: MessageFact, first: boolean): boolean {
  const next = decode(network, fact);
  if (!next) return false;
  let value = JSON.stringify(next);
  const old = !first && db.query<{ system_json: string | null }, [string, string]>(
    'SELECT system_json FROM message_seen WHERE message_id = ? AND account_id = ?',
  ).get(id, account)?.system_json;
  if (old) {
    if (old === value || old === 'null') return false;
    const prev: Data = JSON.parse(old);
    if (covers(prev, next)) return false;
    if (!covers(next, prev)) value = 'null';
  }
  db.query('UPDATE message_seen SET system_json = ? WHERE message_id = ? AND account_id = ?').run(value, id, account);
  return true;
}

export function systemView(seen: TableRow<'message_seen'>[] | undefined): Pick<MessageView, 'system' | 'systemConflicts'> {
  const system: Observation[] = [];
  const conflicts: HubId[] = [];
  for (const row of seen ?? []) {
    if (!row.system_json) continue;
    const data: Data | null = JSON.parse(row.system_json);
    if (data) system.push({ account: row.account_id, event: data.event, ...(data.partial ? { partial: true } : {}) });
    else conflicts.push(row.account_id);
  }
  return {
    ...(system.length ? { system: system.sort((a, b) => a.account.localeCompare(b.account)) } : {}),
    ...(conflicts.length ? { systemConflicts: conflicts.sort() } : {}),
  };
}
