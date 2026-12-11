/** Directory network filter chip selection (directory.ts). */
import { describe, expect, test } from 'bun:test';
import { NETWORKS } from '@dither-chat/protocol';
import { directoryNetworks } from '../src/directory.ts';

describe('directoryNetworks', () => {
  test('returns only networks with places in canonical order, deduplicated, skipping folders', () => {
    const places = [
      { network: 'signal' as const },
      { network: null },
      { network: 'discord' as const },
      { network: 'signal' as const },
      { network: 'telegram' as const },
      { network: 'discord' as const },
    ];
    const result = directoryNetworks(places, null);
    expect(result).toEqual(NETWORKS.filter((n) => n === 'discord' || n === 'signal' || n === 'telegram'));
    expect(result.length).toBe(3);
  });

  test('keeps a selected network visible in canonical order even if no places currently match it', () => {
    const places = [{ network: 'discord' as const }];
    const result = directoryNetworks(places, 'matrix');
    expect(result).toEqual(NETWORKS.filter((n) => n === 'discord' || n === 'matrix'));
  });

  test('does not duplicate a selected network that already has places', () => {
    const places = [{ network: 'discord' as const }, { network: 'signal' as const }];
    const result = directoryNetworks(places, 'discord');
    expect(result).toEqual(NETWORKS.filter((n) => n === 'discord' || n === 'signal'));
  });

  test('returns empty when no places exist and no network is selected', () => {
    expect(directoryNetworks([], null)).toEqual([]);
    expect(directoryNetworks([{ network: null }], null)).toEqual([]);
  });

  test('returns just the selected network when places list is empty', () => {
    expect(directoryNetworks([], 'matrix')).toEqual(['matrix']);
    expect(directoryNetworks([{ network: null }], 'signal')).toEqual(['signal']);
  });
});
