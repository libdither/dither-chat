import type { TriageMarks } from '@dither-chat/protocol';
import type { AttentionSource } from '../attention.ts';
import type { Delivery } from '../delivery.ts';
import type { InboxSource } from './types.ts';

/** One per hub. First claim wins, including zero and empty arrays. Aggregates keep registration order. */
export class InboxSourceRegistry {
  private readonly sources = new Map<string, InboxSource>();
  private readonly rows: AttentionSource[] = [];

  register(source: InboxSource) {
    if (this.sources.has(source.id)) throw new Error(`Duplicate inbox source: ${source.id}`);
    this.sources.set(source.id, source);
    if (source.attention) this.rows.push(source.attention);
  }

  /** Restoring legacy rows consults the sources' read markers. */
  start(sources: readonly InboxSource[], delivery: Pick<Delivery, 'restore'>) {
    for (const source of sources) this.register(source);
    delivery.restore();
  }

  changed(id: string) {
    this.sources.get(id)?.changed?.();
  }

  get attention(): readonly AttentionSource[] {
    return this.rows;
  }

  private first<T>(lookup: (s: InboxSource) => T | null | undefined): T | null {
    for (const source of this.sources.values()) {
      const result = lookup(source);
      if (result != null) return result;
    }
    return null;
  }

  resolveChain(id: string) {
    return this.first((s) => s.resolveChain?.(id));
  }

  readTs(id: string) {
    return this.first((s) => s.readTs?.(id));
  }

  gatherDelivery(id: string, messageId: string) {
    return this.first((s) => s.gatherDelivery?.(id, messageId));
  }

  tallies(author: string) {
    return [...this.sources.values()].flatMap((s) => s.tallies?.(author) ?? []);
  }

  voteExamples(now: number) {
    return [...this.sources.values()].flatMap((s) => s.voteExamples?.(now) ?? []);
  }

  mark(id: string, marks: TriageMarks, now: number) {
    return this.first((s) => s.mark?.(id, marks, now)) ?? undefined;
  }

  name(kind: 'conversation' | 'space', id: string) {
    return this.first((s) => s.names?.[kind]?.(id) || null);
  }
}
