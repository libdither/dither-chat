/** Same person? in the page: picture hashes from drawn cells, and ticked pairs grouped into merges. */
import { describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { hashOf } from '../src/same/hash.ts';
import { compareRanked, components, nextCardAfterRemoval, pairCloseness } from '../src/same/merge.ts';
import { rankMergeSuggestions } from '../src/same/suggestions.ts';

/** A 9×8 RGBA image from a brightness per cell. */
const img = (f: (x: number, y: number) => number) => {
  const d: number[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) d.push(f(x, y), f(x, y), f(x, y), 255);
  return d;
};

describe('picture hashes', () => {
  test('a cell brighter than the next sets its bit; scaling brightness changes nothing', () => {
    expect(hashOf(img((x) => 255 - x * 20))).toBe('ffffffffffffffff');
    expect(hashOf(img((x) => x * 20))).toBe('0000000000000000');
    const a = hashOf(img((x, y) => ((x * 7 + y * 13) % 17) * 10));
    const b = hashOf(img((x, y) => ((x * 7 + y * 13) % 17) * 12 + 3));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('merging several pairs', () => {
  const side = (id: string): P.MatchSide => ({ id, name: id, identities: [] });
  const pair = (a: string, b: string): P.MatchSuggestion => ({ key: `${a}+${b}`, a: side(a), b: side(b), p: 0.95, evidence: [] });
  test('pairs that share someone become one merge; others stay apart', () => {
    const c = components([pair('per_a', 'idn_b'), pair('idn_b', 'idn_c'), pair('per_d', 'idn_e')]);
    expect(c.map((x) => x.sides.sort())).toEqual([['idn_b', 'idn_c', 'per_a'], ['idn_e', 'per_d']]);
    expect(c[0].keys).toHaveLength(2);
  });

  test('sort modes rank by relevance, closeness, or match probability', () => {
    const items = [
      { id: 'stranger-sure', p: 0.99, closeness: 0 },
      { id: 'friend-likely', p: 0.85, closeness: 120 },
      { id: 'bestie-maybe', p: 0.4, closeness: 400 },
      { id: 'acquaintance-sure', p: 0.95, closeness: 12 },
    ];
    expect(items.slice().sort((a, b) => compareRanked('odds', a, b)).map((x) => x.id)).toEqual([
      'stranger-sure',
      'acquaintance-sure',
      'friend-likely',
      'bestie-maybe',
    ]);
    expect(items.slice().sort((a, b) => compareRanked('closest', a, b)).map((x) => x.id)).toEqual([
      'bestie-maybe',
      'friend-likely',
      'acquaintance-sure',
      'stranger-sure',
    ]);
    expect(items.slice().sort((a, b) => compareRanked('relevance', a, b)).map((x) => x.id)).toEqual([
      'friend-likely',
      'acquaintance-sure',
      'bestie-maybe',
      'stranger-sure',
    ]);
    const p: P.MatchSuggestion = {
      key: 'a+b',
      a: { id: 'a', name: 'A', identities: [], closeness: 14.5 },
      b: { id: 'b', name: 'B', identities: [], closeness: 3.5 },
      p: 0.9,
      evidence: [],
    };
    expect(pairCloseness(p)).toBe(18);
  });

  test('nextCardAfterRemoval picks the next remaining card or falls back to previous', () => {
    const order = ['c1', 'c2', 'c3', 'c4'];
    expect(nextCardAfterRemoval(order, 'c1', new Set(['c1']))).toBe('c2');
    expect(nextCardAfterRemoval(order, 'c1', new Set(['c1', 'c2']))).toBe('c3');
    expect(nextCardAfterRemoval(order, 'c4', new Set(['c4']))).toBe('c3');
    expect(nextCardAfterRemoval(order, 'c1', new Set(order))).toBeNull();
  });
});

describe('profile Accounts merge suggestions', () => {
  test('ranks hub strong and faint matches first, dedupes, then adds local exact and close name fallbacks', () => {
    const hub: P.MatchSuggestion[] = [
      {
        key: 'per_1+per_2',
        a: { id: 'per_1', name: 'Sam', identities: [{ id: 'idn_1', network: 'signal', handle: 'sam.r' }] },
        b: { id: 'per_2', name: 'Sam Rivera', identities: [{ id: 'idn_2', network: 'discord', handle: 'samrivera' }] },
        p: 0.72,
        evidence: [{ kind: 'picture', text: 'The same profile picture', weight: 3.2 }],
      },
      {
        key: 'idn_3+per_1',
        a: { id: 'idn_3', name: 'Sam R', identities: [{ id: 'idn_3', network: 'x', handle: 'samr_9' }] },
        b: { id: 'per_1', name: 'Sam', identities: [{ id: 'idn_1', network: 'signal', handle: 'sam.r' }] },
        p: 0.22,
        evidence: [{ kind: 'name', text: 'Names alike: samr and samr9', weight: 1.6 }],
      },
    ];
    const local = [
      // Already in hub suggestions: must be deduped.
      { id: 'per_2', name: 'Sam Rivera', identities: [{ id: 'idn_2', network: 'discord' as const, displayName: 'Sam Rivera', handle: 'samrivera', nativeId: '2' }] },
      // Exact name fallback (email person).
      { id: 'per_3', name: 'Sam', identities: [{ id: 'idn_4', network: 'email' as const, displayName: 'Sam', nativeId: 'sam@rivera.example' }] },
      // Close word fallback.
      { id: 'per_4', name: 'Rivera Studio', identities: [{ id: 'idn_5', network: 'telegram' as const, displayName: 'Rivera Studio', handle: 'riverastudio', nativeId: '5' }] },
      // Unrelated person on same Matrix server: server domain must not trigger Similar name.
      { id: 'per_5', name: 'Jordan Lee', identities: [{ id: 'idn_6', network: 'matrix' as const, displayName: 'Jordan Lee', handle: '@jlee:matrix.example', nativeId: '@jlee:matrix.example' }] },
    ];
    const out = rankMergeSuggestions({
      side: 'per_1',
      myNames: ['Sam', 'Sam Rivera'],
      myIdentities: [{ id: 'idn_1', network: 'matrix', displayName: 'Sam', handle: '@sam.r:matrix.example' }],
      myIdentityIds: new Set(['idn_1']),
      hub,
      local,
    });
    expect(out.map((x) => x.targetId)).toEqual(['per_2', 'idn_3', 'per_3', 'per_4']);
    expect(out[0]).toMatchObject({ p: 0.72, reason: 'The same profile picture' });
    expect(out[1]).toMatchObject({ p: 0.22, targetId: 'idn_3' });
    expect(out[2]).toMatchObject({ sub: '<sam@rivera.example>', reason: 'Same name' });
    expect(out[3]).toMatchObject({ reason: 'Similar name' });
  });
});
