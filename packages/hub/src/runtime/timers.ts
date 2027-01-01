// Timers owned by one runtime. Subsystems with their own lifecycle cancel theirs in stop().
export class HubTimers {
  private readonly pending = new Set<Timer>();

  track(timer: Timer) {
    this.pending.add(timer);
    return timer;
  }

  every(fn: () => void, ms: number) {
    return this.track(setInterval(fn, ms));
  }

  after(fn: () => void, ms = 0) {
    const timer = setTimeout(() => {
      this.pending.delete(timer);
      fn();
    }, ms);
    this.pending.add(timer);
    return timer;
  }

  cancel(timer: Timer) {
    clearTimeout(timer);
    this.pending.delete(timer);
  }

  stop() {
    for (const timer of this.pending) clearTimeout(timer);
    this.pending.clear();
  }
}
