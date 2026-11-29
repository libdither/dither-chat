/**
 * Timeline loads under way (state.ts fillTimeline), each with a promise that settles once its load is over, so that a
 * call that has to wait for one (opening a chat while a glance or an older page of it is still loading) waits on that
 * load itself. `whenDone` gives nothing when no load is under way: the caller goes on at once and never retries in a
 * loop, since a retry in a microtask would find the same state again and never let the load's own answer in.
 */
export class LoadsUnderWay {
  private loads = new Map<string, { done: Promise<void>; end: () => void }>();

  /** A load of `key` begins. Returns what ends it: call it once, when the load is over, however it went. */
  begin(key: string): () => void {
    let end!: () => void;
    const done = new Promise<void>((res) => (end = res));
    const entry = { done, end };
    this.loads.set(key, entry);
    return () => {
      // A later load of the same key may have begun meanwhile: only this one's entry goes.
      if (this.loads.get(key) === entry) this.loads.delete(key);
      end();
    };
  }

  /** Settles once the load of `key` now under way is over; undefined when none is. */
  whenDone(key: string): Promise<void> | undefined {
    return this.loads.get(key)?.done;
  }

  get size(): number {
    return this.loads.size;
  }
}
