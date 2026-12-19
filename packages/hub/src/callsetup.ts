import { type Clock, realClock, unref } from './clock.ts';

/**
 * A socket upgrade and its first join frame arrive on separate turns of the hub thread. Keep
 * background message decisions off that thread while someone can answer or audio is starting.
 * Each invitation and each socket owns its own hold, bounded even if its last event never comes.
 */
export class CallSetup {
  private holds = new Map<string | object, unknown>();
  private free?: ReturnType<typeof Promise.withResolvers<void>>;

  constructor(private clock: Clock = realClock) {}

  hold(key: string | object, ms: number) {
    if (this.holds.has(key)) this.clock.clearTimeout(this.holds.get(key));
    this.free ??= Promise.withResolvers<void>();
    const timer = this.clock.setTimeout(() => this.release(key), ms);
    unref(timer);
    this.holds.set(key, timer);
  }

  release(key: string | object) {
    if (!this.holds.has(key)) return;
    this.clock.clearTimeout(this.holds.get(key));
    this.holds.delete(key);
    if (!this.holds.size) {
      this.free?.resolve();
      this.free = undefined;
    }
  }

  async wait() {
    // A new call may have started by the time the waiting job gets its turn.
    while (this.free) await this.free.promise;
  }
}
