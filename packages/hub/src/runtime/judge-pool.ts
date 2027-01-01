import type { Decision } from '../triage.ts';
import type { HubTimers } from './timers.ts';

const CAPACITY = 64;
const WORKERS = 2;
const FIRST_RETRY = 20_000;

export interface Judgment {
  id: string;
  expires: number;
  toasted: boolean;
}

interface Task extends Judgment {
  key: string;
  priority: number;
  delay: number;
  timer?: Timer;
  waiting: boolean;
}

/** One pending slot per group, including during backoff. Direct messages retain their own turns. */
export class JudgePool {
  private readonly pending = new Map<string, Task>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly stopSignal = new AbortController();

  constructor(private timers: HubTimers, private judge: (task: Judgment, signal: AbortSignal) => Promise<boolean>) {}

  add(id: string, chat: string, expires: number, d: Decision, toasted = !!d.deskToast) {
    if (expires <= Date.now() || this.stopSignal.signal.aborted) return;
    const direct = d.facts?.shape === 'direct';
    const key = direct ? 'message:' + id : 'chat:' + chat;
    const targeted = d.value?.addressed || d.facts?.mention || d.facts?.reply || d.facts?.followed || d.facts?.urgent || d.facts?.keyword;
    const priority = (direct ? 8 : targeted ? 4 : 0) + (d.value?.worth ?? 0);
    this.admit({ key, id, expires, priority, toasted, delay: FIRST_RETRY, waiting: false });
  }

  /** A retry competes for the same slots as arrivals. At equal priority the newer message wins. */
  private admit(task: Task): boolean {
    const now = Date.now();
    for (const queued of this.pending.values()) if (queued.expires <= now) this.remove(queued);
    const prev = this.pending.get(task.key);
    if (prev) {
      if (task.waiting ? prev.priority >= task.priority : prev.priority >= 4 && task.priority < 4) return false;
      this.remove(prev);
    } else if (this.pending.size >= CAPACITY) {
      let lowest: Task | undefined;
      for (const item of this.pending.values()) if (!lowest || item.priority < lowest.priority) lowest = item;
      if (!lowest || lowest.priority > task.priority || (task.waiting && lowest.priority === task.priority)) return false;
      this.remove(lowest);
    }
    this.pending.set(task.key, task);
    return true;
  }

  private remove(task: Task) {
    if (task.timer) this.timers.cancel(task.timer);
    this.pending.delete(task.key);
  }

  /** Start after the batch's fast passes, so an entire incoming group burst can share one judgment. */
  run() {
    const { signal } = this.stopSignal;
    while (!signal.aborted && this.active.size < WORKERS) {
      let next: Task | undefined;
      for (const item of this.pending.values()) {
        if (item.waiting || this.active.has(item.key)) continue;
        if (!next || item.priority > next.priority) next = item;
      }
      if (!next) break;
      const task = next;
      this.pending.delete(task.key);
      if (task.expires <= Date.now()) continue;
      const work = this.judge(task, signal).then((retry) => {
        if (!retry || signal.aborted || Date.now() + task.delay >= task.expires) return;
        task.waiting = true;
        if (!this.admit(task)) return;
        const delay = task.delay;
        task.timer = this.timers.after(() => {
          if (this.pending.get(task.key) !== task || !task.waiting || task.delay !== delay) return;
          task.waiting = false;
          task.timer = undefined;
          task.delay = Math.min(5 * 60_000, task.delay * 2);
          this.run();
        }, task.delay);
      }).finally(() => {
        this.active.delete(task.key);
        this.run();
      });
      this.active.set(task.key, work);
    }
  }

  /** Drain runnable judgments. A scheduled retry is future work. */
  async settled() {
    while (this.active.size) await Promise.all(this.active.values());
  }

  stop() {
    this.stopSignal.abort();
    for (const item of this.pending.values()) this.remove(item);
    return this.settled();
  }
}
