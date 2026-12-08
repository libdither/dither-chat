import { describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { contextParentsOf, messageInterest } from '../src/interest.ts';

function msg(over: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id: over.id ?? 'm1',
    conversationId: 'c1',
    network: 'discord',
    ts: 1_700_000_000_000,
    authorId: 'u1',
    body: 'hello',
    kind: 'text',
    attachments: [],
    embeds: [],
    reactions: [],
    seenVia: ['a1'],
    ...over,
  } as P.MessageView;
}

describe('interest.ts message interest and context parents', () => {
  test('keeps self, mentions, replies to self, pins, Sound/Show, and high reactions interesting', () => {
    expect(messageInterest(msg(), { self: true }).interesting).toBe(true);
    expect(messageInterest(msg({ mentionsSelf: true })).interesting).toBe(true);
    expect(messageInterest(msg(), { repliedToSelf: true }).interesting).toBe(true);
    expect(messageInterest(msg({ pinned: true })).interesting).toBe(true);
    expect(
      messageInterest(msg({ triage: { decision: 'push', score: 0.9, loudness: 91, reasons: ['Urgent'], decidedBy: 'model', feedback: null } })),
    ).toMatchObject({ interesting: true, tone: 'high', label: 'Sound · 91' });
    expect(
      messageInterest(msg({ triage: { decision: 'quiet', score: 0.5, loudness: 52, reasons: ['Show'], decidedBy: 'model', feedback: null } })),
    ).toMatchObject({ interesting: true, tone: 'mid', label: 'Show · 52' });
    expect(
      messageInterest(msg({ reactions: [{ key: '🔥', style: 'unicode', count: 3, identityIds: ['u2', 'u3', 'u4'] }] })),
    ).toMatchObject({ interesting: true, label: '3 reactions' });
  });

  test('marks drop / low-digest / bot / untriaged chatter as quieter and preserves 1-hop reply context', () => {
    const m1 = msg({ id: 'm1', triage: { decision: 'drop', score: 0.04, loudness: 4, reasons: ['Low'], decidedBy: 'model', feedback: null } });
    const m2 = msg({ id: 'm2', replyToId: 'm1', mentionsSelf: true });
    const m3 = msg({ id: 'm3', body: 'bot build ok' });

    expect(messageInterest(m1)).toMatchObject({ interesting: false, tone: 'low', label: 'Quiet · 4' });
    expect(messageInterest(m3, { bot: true })).toMatchObject({ interesting: false, tone: 'low', label: 'Bot' });

    const base = new Set(['m2']);
    const parents = contextParentsOf([m1, m2, m3], base);
    expect(parents.has('m1')).toBe(true);
    expect(parents.has('m3')).toBe(false);
    expect(messageInterest(m1, { keptForContext: true }).interesting).toBe(true);
  });
});
