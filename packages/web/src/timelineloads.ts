/**
 * Timeline loads under way (state.ts loadTimeline): opening a timeline that is still a glance (Catch up's, or one
 * fetched ahead) while it loads waits for that load, and then opens it. It waits on the load's own promise, whatever
 * kind of load it is: the glance itself, or an older page asked for by scrolling (Timeline.tsx). Waiting on anything
 * else, such as a promise already settled, asked again at once and again, in microtasks that never let the load's
 * answer in: the page froze (docs/perf.md, "Scrolling up").
 */

/** What a load reads of its timeline. */
interface Loading {
  loading: boolean;
  glance?: boolean;
}

export interface LoadOpts {
  glance?: boolean;
  prefetch?: boolean;
}

export class TimelineLoads {
  /** Each load under way that this started, by key, until it settles. */
  private under = new Map<string, Promise<void>>();

  constructor(
    private get: (key: string) => Loading | undefined,
    private fill: (key: string, older: boolean, o: LoadOpts) => Promise<void>,
  ) {}

  load(key: string, older = false, o: LoadOpts = {}): Promise<void> {
    const t = this.get(key);
    if (t?.loading && t.glance && !o.glance && !older) {
      const p = this.under.get(key);
      // Without a load of its own to wait for, `fill` drops the open as it does for any timeline still loading.
      if (p) return p.catch(() => {}).then(() => this.load(key));
    }
    const was = !!t?.loading;
    const p = this.fill(key, older, o);
    // `fill` marks the timeline loading before its first await when it starts a load; one that found it loading
    // already, or had nothing to load, is not a load to wait for.
    if (!was && this.get(key)?.loading) {
      this.under.set(key, p);
      const done = () => {
        if (this.under.get(key) === p) this.under.delete(key);
      };
      p.then(done, done);
    }
    return p;
  }

  /** Loads under way, for verify-memory.ts. */
  get size() {
    return this.under.size;
  }
}
