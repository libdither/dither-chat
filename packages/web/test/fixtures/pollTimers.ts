/** Hold only the poll delays under test. Preact and the DOM harness keep their own timers. */
export function holdTimers(...delays: number[]) {
  const start = globalThis.setTimeout;
  const stop = globalThis.clearTimeout;
  const held = new Map<number, { ms: number; run: () => void }>();
  let next = 0;
  globalThis.setTimeout = ((fn: () => void, ms: number, ...args: unknown[]) => {
    if (!delays.includes(ms)) return start(fn, ms, ...args);
    held.set(--next, { ms, run: fn });
    return next;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    if (!held.delete(id)) stop(id);
  }) as typeof clearTimeout;
  return {
    pending: () => [...held.values()].map((t) => t.ms),
    fire(ms: number) {
      const matches = [...held].filter(([, t]) => t.ms === ms);
      if (matches.length !== 1) throw new Error(`Expected one ${ms}ms timer, got ${matches.length}`);
      const [id, t] = matches[0]!;
      held.delete(id);
      t.run();
    },
    [Symbol.dispose]() {
      globalThis.setTimeout = start;
      globalThis.clearTimeout = stop;
    },
  };
}
