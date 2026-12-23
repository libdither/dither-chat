import { batch, signal, type Signal } from '@preact/signals';

function bump(s: Signal<number>) {
  s.value = s.peek() + 1;
}

/** The Map holds the data. Signals only tell a reader when to look again. */
export class ObservableTable<K, V> implements Map<K, V> {
  readonly [Symbol.toStringTag] = 'Map';
  private data: Map<K, V>;
  private readonly structRev = signal(0);
  private readonly versionRev = signal(0);
  private readonly revisions = new Map<K, Signal<number>>();
  private readonly idle = new Set<K>();

  private scheduled = false;

  constructor(entries?: Iterable<readonly [K, V]>) {
    this.data = new Map(entries);
  }

  // Signals has no public "currently tracking" flag. A watched key stays until its last
  // subscriber leaves. Plain reads and dormant computeds share a small, short-lived pool.
  // Bump before eviction so a dormant computed rechecks even if it wakes much later.
  private track(key: K) {
    let rev = this.revisions.get(key);
    if (!rev) {
      if (this.idle.size >= 64) this.pruneSignals();
      rev = signal(0, {
        watched: () => {
          if (this.revisions.get(key) === rev) this.idle.delete(key);
        },
        unwatched: () => {
          if (this.revisions.get(key) === rev) this.evict(key);
        },
      });
      this.revisions.set(key, rev);
      this.idle.add(key);
    }
    rev.value;
    if (!this.scheduled && this.idle.size) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        this.pruneSignals();
      });
    }
  }

  private evict(key: K) {
    const rev = this.revisions.get(key);
    if (rev) {
      bump(rev);
      this.revisions.delete(key);
      this.idle.delete(key);
    }
  }

  pruneSignals() {
    for (const key of this.idle) this.evict(key);
  }

  signalCount() { return this.revisions.size; }

  peek(key: K) { return this.data.get(key); }
  peekHas(key: K) { return this.data.has(key); }
  peekValues() { return this.data.values(); }
  peekEntries() { return this.data.entries(); }
  get peekVersion() { return this.versionRev.peek(); }
  get peekSize() { return this.data.size; }

  get(key: K) { this.track(key); return this.peek(key); }
  has(key: K) { this.track(key); return this.peekHas(key); }
  get size() { this.structRev.value; return this.peekSize; }
  keys() { this.structRev.value; return this.data.keys(); }
  values() { this.versionRev.value; return this.peekValues(); }
  entries() { this.versionRev.value; return this.peekEntries(); }
  [Symbol.iterator]() { return this.entries(); }

  forEach(fn: (value: V, key: K, table: Map<K, V>) => void, thisArg?: unknown) {
    this.versionRev.value;
    this.data.forEach((value, key) => fn.call(thisArg, value, key, this));
  }

  set(key: K, value: V): this {
    const added = !this.data.has(key);
    if (!added && Object.is(this.data.get(key), value)) return this;
    this.data.set(key, value);
    batch(() => {
      const rev = this.revisions.get(key);
      if (rev) bump(rev);
      if (added) bump(this.structRev);
      bump(this.versionRev);
    });
    return this;
  }

  delete(key: K) {
    if (!this.data.delete(key)) return false;
    batch(() => {
      this.evict(key);
      bump(this.structRev);
      bump(this.versionRev);
    });
    return true;
  }

  clear() {
    batch(() => {
      this.pruneSignals();
      if (!this.data.size) return;
      for (const key of this.revisions.keys()) if (this.data.has(key)) this.evict(key);
      this.data.clear();
      bump(this.structRev);
      bump(this.versionRev);
    });
  }

  /** Replace in input order, including changes to order alone. Keep live watches on unchanged keys. */
  replace(entries: Iterable<readonly [K, V]>) {
    const next = new Map(entries);
    const prev = this.data;
    batch(() => {
      this.pruneSignals();
      let structure = prev.size !== next.size;
      let changed = false;
      const oldKeys = prev.keys();
      for (const [key, value] of next) {
        if (!structure && !Object.is(oldKeys.next().value, key)) structure = true;
        if (!Object.is(prev.get(key), value) || !prev.has(key)) {
          changed = true;
          const rev = this.revisions.get(key);
          if (rev) bump(rev);
        }
      }
      if (structure) {
        for (const key of this.revisions.keys()) if (prev.has(key) && !next.has(key)) this.evict(key);
        bump(this.structRev);
      }
      this.data = next;
      if (structure || changed) bump(this.versionRev);
    });
  }
}
