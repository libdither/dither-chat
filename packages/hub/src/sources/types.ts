import type { TriageMarks } from '@dither-chat/protocol';
import type { AttentionSource, Tally } from '../attention.ts';
import type { Grouped } from '../delivery.ts';
import type { Example } from '../learn.ts';

/** A non-chat participant in the inbox. Lookups decline with null, marks with undefined. */
export interface InboxSource {
  readonly id: string;
  resolveChain?(id: string): string[] | null;
  readTs?(id: string): number | null;
  gatherDelivery?(id: string, messageId: string): Omit<Grouped, 'alert'> | null;
  attention?: AttentionSource;
  changed?(): void;
  tallies?(author: string): Tally[];
  voteExamples?(now: number): Example[];
  mark?(id: string, marks: TriageMarks, now: number): TriageMarks | undefined;
  names?: { conversation?(id: string): string | null; space?(id: string): string | null };
}
