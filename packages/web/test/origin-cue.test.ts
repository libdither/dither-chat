import { describe, expect, test } from 'bun:test';
import { createOriginTracker, nextOriginCue, resetOriginTracker } from '../src/originCue.ts';

const msg = (over: Partial<{ network: 'signal' | 'discord'; kind: 'text' | 'system' | 'call'; sentFrom?: 'platform'; mail?: any }> = {}) => ({
  network: over.network ?? ('signal' as const),
  kind: over.kind ?? ('text' as const),
  sentFrom: over.sentFrom,
  mail: over.mail,
});

describe('originCue (switch-only + whisper + inline burst)', () => {
  test('shows full switch label on first official-app turn and whisper on consecutive turns', () => {
    const tr = createOriginTracker();
    // First official-app turn -> head-switch
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
    // Other person replies -> does not reset your stretch
    expect(nextOriginCue(tr, msg(), { self: false, grouped: false })).toBeUndefined();
    // Consecutive official-app turns -> head-whisper
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-whisper');
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-whisper');
    // Switch back to dither-chat -> unmarked, resets tracker
    expect(nextOriginCue(tr, msg(), { self: true, grouped: false })).toBeUndefined();
    // Next official-app turn -> head-switch again
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
  });

  test('resets on day boundary and when switching networks in a merged chat', () => {
    const tr = createOriginTracker();
    expect(nextOriginCue(tr, msg({ network: 'signal', sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
    // Switching to Discord official app names Discord instead of whispering
    expect(nextOriginCue(tr, msg({ network: 'discord', sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
    // Same network whispers
    expect(nextOriginCue(tr, msg({ network: 'discord', sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-whisper');
    // Day boundary resets
    resetOriginTracker(tr);
    expect(nextOriginCue(tr, msg({ network: 'discord', sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
  });

  test('marks mid-burst switches inline without breaking a single-avatar group', () => {
    const tr = createOriginTracker();
    const d1 = msg();
    const d2 = msg();
    const p1 = msg({ sentFrom: 'platform' });
    const p2 = msg({ sentFrom: 'platform' });
    const d3 = msg();

    expect(nextOriginCue(tr, d1, { self: true, grouped: false })).toBeUndefined();
    expect(nextOriginCue(tr, d2, { self: true, grouped: true, prevInGroup: d1 })).toBeUndefined();
    expect(nextOriginCue(tr, p1, { self: true, grouped: true, prevInGroup: d2 })).toBe('inline-platform');
    expect(nextOriginCue(tr, p2, { self: true, grouped: true, prevInGroup: p1 })).toBeUndefined();
    expect(nextOriginCue(tr, d3, { self: true, grouped: true, prevInGroup: p2 })).toBe('inline-dither');

    // Because d3 switched back to dither-chat, the next standalone official-app turn shows head-switch again.
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: true, grouped: false })).toBe('head-switch');
  });

  test('ignores system, call, mail, and non-self messages', () => {
    const tr = createOriginTracker();
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform', kind: 'system' }), { self: true, grouped: false })).toBeUndefined();
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform', kind: 'call' }), { self: true, grouped: false })).toBeUndefined();
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform', mail: { threadId: 't1' } }), { self: true, grouped: false })).toBeUndefined();
    expect(nextOriginCue(tr, msg({ sentFrom: 'platform' }), { self: false, grouped: false })).toBeUndefined();
  });
});
