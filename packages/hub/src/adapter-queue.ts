import type { AdapterEvent } from '@dither-chat/protocol';
import { ROSTER_STEP, type RosterProgress } from './store/members.ts';

/** Maximum events in one transaction. A large roster takes a turn per chunk. */
export const EVENTS_STEP = 32;
export type Batch = { account: string; events: AdapterEvent[]; roster?: RosterProgress };

// A full list or an admins-only list can have an arbitrarily large old roster to visit.
// Reserve its own turn and keep the whole event at the head until reconciliation finishes.
function cost(e: AdapterEvent): number {
  if (e?.t !== 'members') return 1;
  const size = (e.members?.length ?? 0) + (e.removed?.length ?? 0);
  if (size > ROSTER_STEP || (e.source === 'roster' && (e.complete === true || e.adminsComplete === true))) return Infinity;
  return Math.max(1, Math.ceil(size / 8));
}

export function fitsTurn(events: AdapterEvent[]): boolean {
  if (events.length > EVENTS_STEP) return false;
  if (events.length === 1) return cost(events[0]) !== Infinity;
  return events.reduce((n, e) => n + cost(e), 0) <= EVENTS_STEP;
}

/** A batch is one handoff. Collapse adjacent refreshes only, keeping stops, device changes,
 * distinct observation times, and every intervening event (including commit markers). */
export function queuedCopy(events: AdapterEvent[]): AdapterEvent[] {
  return events.filter((e, i) => {
    const prev = events[i - 1];
    if (e?.t === 'typing' && prev?.t === 'typing')
      return e.conversation !== prev.conversation || e.author !== prev.author || e.stop !== prev.stop || e.ttl !== prev.ttl || e.name !== prev.name;
    if (e?.t === 'presence' && prev?.t === 'presence') {
      if (e.who !== prev.who || e.state !== prev.state || e.ts !== prev.ts) return true;
      const a = e.devices;
      const b = prev.devices;
      return a !== b && !(Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((d, i) => d === b[i]));
    }
    return true;
  });
}

// Another account can see the same network object. In particular, a delete or reaction that
// passes the original message would be discarded, and a later roster could erase earlier chunks.
const NONE: string[] = [];
const typing = (conversation: string, author: string) => 'typing:' + JSON.stringify([conversation, author]);
function targets(e: AdapterEvent, waiting = false): string[] {
  switch (e?.t) {
    case 'typing': return [typing(e.conversation, e.author)];
    case 'message': {
      const key = 'message:' + e.message?.nativeId;
      // Live messages also end the author's typing indication.
      const keys = e.live ? [key, typing(e.message?.conversation, e.message?.author)] : [key];
      if (e.message?.replyTo) keys.push('message:' + e.message.replyTo);
      // A read is lost if it passes the message that creates the chat. Independent messages
      // in that same chat can still take turns, so only a read waits on the history key.
      if (!waiting) keys.push('history:' + e.message?.conversation);
      return keys;
    }
    case 'delete': return ['message:' + e.nativeId];
    case 'reaction':
    case 'reactionsCleared':
    case 'pin':
    case 'pollUpdate': return ['message:' + e.message];
    case 'receipt': return Array.isArray(e.messages) ? e.messages.map((id) => 'message:' + id) : [];
    case 'read': return ['conversation:' + e.conversation, 'history:' + e.conversation];
    case 'conversation': return ['conversation:' + e.conversation?.nativeId];
    case 'voiceStatus': return ['voice:' + e.conversation];
    case 'voice': {
      // Joining one channel also removes the member from their previous channel.
      const keys = ['voice:' + e.conversation];
      if (Array.isArray(e.members)) for (const m of e.members) if (m?.who) keys.push('voiceMember:' + m.who);
      return keys;
    }
    case 'space': return ['space:' + e.space?.nativeId];
    case 'leave': return [e.kind + ':' + e.nativeId];
    case 'members': return [e.target ? e.target.kind + ':' + e.target.nativeId : 'space:' + e.space];
    case 'roles': return [e.target?.kind + ':' + e.target?.nativeId];
    case 'identity': return ['identity:' + e.identity?.nativeId];
    case 'presence':
    case 'customStatus':
    case 'personAbout': return ['identity:' + e.who];
    default: return NONE;
  }
}

/** One FIFO per account. Keep the batches in arrival order too, for shutdown and replay. */
export class AdapterQueue {
  private ready = new Map<string, Batch[]>();
  private last?: string;
  private networks = new Map<string, string>();
  // Insertion order gives each target the same order as the input. Count repeated uses in a
  // batch so another account can proceed as soon as the final use commits.
  // Most targets are unique history messages. Only allocate a second map for repeated keys.
  private owners = new Map<string, Batch | Map<Batch, number>>();
  readonly batches = new Set<Batch>();

  constructor(private lookup: (id: string) => string | undefined, private held: (id: string) => boolean = () => false) {}

  private network(id: string) {
    let network = this.networks.get(id);
    if (!network) {
      network = this.lookup(id);
      if (network) this.networks.set(id, network);
    }
    return network;
  }

  push(b: Batch) {
    if (!b.events.length) return;
    this.batches.add(b);
    for (const e of b.events) for (const key of targets(e)) {
      const owner = this.owners.get(key);
      if (!owner) {
        this.owners.set(key, b);
        continue;
      }
      const q = owner instanceof Map ? owner : new Map([[owner, 1]]);
      q.set(b, (q.get(b) ?? 0) + 1);
      if (q !== owner) this.owners.set(key, q);
    }
    const queue = this.ready.get(b.account);
    if (queue) queue.push(b);
    else this.ready.set(b.account, [b]);
  }

  prepend(first: Batch[]) {
    const rest = [...this.batches];
    this.ready.clear();
    this.batches.clear();
    this.owners.clear();
    this.last = undefined;
    for (const b of first) this.push(b);
    // Earlier snapshots can undo any chunks already committed. Replay each whole event.
    for (const b of rest) {
      b.roster = undefined;
      this.push(b);
    }
  }

  waiting(account: string) {
    return this.ready.get(account) ?? [];
  }

  /** Remove only the committed prefix. A held suffix keeps its owners and its place in the replay file. */
  commit(account: string, left: number) {
    const queue = this.ready.get(account)!;
    while (left) {
      const b = queue[0];
      const done = b.events.splice(0, left);
      this.release(b, done);
      left -= done.length;
      if (b.events.length) break;
      this.batches.delete(b);
      queue.shift();
    }
    if (!queue.length) {
      this.ready.delete(account);
      this.networks.delete(account);
    }
  }

  /** An earlier roster coming off hold may undo another account's partial snapshot of the same place. */
  restartBlockedRosters() {
    for (const [b] of this.ready.values()) if (b.roster && this.blocked(b, b.events[0])) b.roster = undefined;
  }

  private release(b: Batch, events: AdapterEvent[]) {
    for (const e of events) for (const key of targets(e)) {
      const q = this.owners.get(key)!;
      if (!(q instanceof Map)) {
        this.owners.delete(key);
        continue;
      }
      const left = q.get(b)! - 1;
      if (left) q.set(b, left);
      else q.delete(b);
      if (!q.size) this.owners.delete(key);
    }
  }

  private blocked(b: Batch, e: AdapterEvent) {
    if (this.ready.size < 2) return false;
    for (const key of targets(e, true)) {
      const q = this.owners.get(key)!;
      if (!(q instanceof Map) || q.size === 1) continue;
      for (const earlier of q.keys()) {
        if (earlier === b) break;
        if (earlier.account === b.account) continue;
        // A held roster can yield the place to another snapshot. Message changes and
        // reads must still wait for their originals, even across a failed commit.
        if (this.held(earlier.account) && e.t !== 'read' && !key.startsWith('message:')) continue;
        // If network lookup also fails, conservatively preserve arrival order.
        try {
          if (this.network(earlier.account) === this.network(b.account)) return true;
        } catch {
          return true;
        }
      }
    }
    return false;
  }

  /** No runnable batch means the worker can sleep until an arrival or a retry. */
  get runnable(): Batch | undefined {
    for (const [id, [b]] of this.ready) if (!this.held(id) && !this.blocked(b, b.events[0])) return b;
  }

  private next(): Batch | undefined {
    // Rotate here so accounts arriving during the yield also get a turn before the last one repeats.
    if (this.last && this.ready.size > 1) {
      const previous = this.ready.get(this.last);
      if (previous) {
        this.ready.delete(this.last);
        this.ready.set(this.last, previous);
      }
    }
    const first = this.runnable;
    if (first) this.last = first.account;
    return first;
  }

  /** Fill a turn across batch boundaries. Only remove work after apply returns, so an
   * interrupted worker leaves the original events available for shutdown or a later run. */
  step(apply: (account: string, events: AdapterEvent[], roster?: RosterProgress) => boolean | void): number {
    const first = this.next();
    if (!first) return 0;
    const queue = this.ready.get(first.account)!;
    const part: AdapterEvent[] = [];
    let weight = 0;
    let roster: RosterProgress | undefined;
    turn: for (const b of queue) {
      for (const e of b.events) {
        const units = cost(e);
        if (part.length && (weight + units > EVENTS_STEP || this.blocked(b, e))) break turn;
        part.push(e);
        if (units === Infinity) {
          if (b.roster) b.roster.work = 0; // A failed or skipped continuation may never reach the store.
          roster = b.roster ?? { offset: 0, work: 0, at: Date.now(), present: new Set() };
          b.roster = undefined;
          break turn;
        }
        weight += units;
        if (weight >= EVENTS_STEP) break turn;
      }
    }
    if (apply(first.account, part, roster)) {
      // Keep the original event for replay, including any chunks already committed.
      first.roster = roster;
    } else if (!this.held(first.account)) this.commit(first.account, part.length);
    return roster?.work || part.length;
  }
}
