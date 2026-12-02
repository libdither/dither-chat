import { describe, expect, test } from 'bun:test';
import { newState, translateDispatch, translateSnapshot } from '../src/ingest.ts';
import { discordAccountUploadLimits, discordGuildUploadLimits, mapGuild } from '../src/map.ts';

const MB = 1024 * 1024;

describe('Discord dynamic upload limits', () => {
  test('maps Nitro tiers and server boost tiers accurately', () => {
    expect(discordAccountUploadLimits(0)).toBeNull();
    expect(discordAccountUploadLimits(undefined)).toBeNull();
    expect(discordAccountUploadLimits(1)).toEqual({ bytes: 50 * MB, source: 'Nitro Classic' });
    expect(discordAccountUploadLimits(3)).toEqual({ bytes: 50 * MB, source: 'Nitro Basic' });
    expect(discordAccountUploadLimits(2)).toEqual({ bytes: 500 * MB, source: 'Nitro' });

    expect(discordGuildUploadLimits(0)).toBeNull();
    expect(discordGuildUploadLimits(1)).toBeNull();
    expect(discordGuildUploadLimits(2)).toEqual({ bytes: 50 * MB, source: 'server boost level 2' });
    expect(discordGuildUploadLimits(3)).toEqual({ bytes: 100 * MB, source: 'server boost level 3' });
  });

  test('emits account and space uploadLimits in snapshot and updates on dispatch', () => {
    const st = newState();
    const snap = translateSnapshot(
      {
        self: { id: '700000000000000001', username: 'alice', premium_type: 2 },
        guilds: [
          { id: '700000000000000100', name: 'Boosted', premium_tier: 3 },
          { id: '700000000000000101', name: 'Plain', premium_tier: 0 },
        ],
      },
      st,
    );
    expect(snap.events.find((e) => e.t === 'uploadLimits')).toEqual({
      t: 'uploadLimits',
      limits: { bytes: 500 * MB, source: 'Nitro' },
    });
    const spaces = snap.events.filter((e) => e.t === 'space');
    expect(spaces[0]).toMatchObject({ space: { nativeId: '700000000000000100', uploadLimits: { bytes: 100 * MB, source: 'server boost level 3' } } });
    expect(spaces[1]).toMatchObject({ space: { nativeId: '700000000000000101', uploadLimits: null } });

    // Lapsed Nitro clears the account limit.
    const lapsed = translateDispatch('CURRENT_USER_UPDATE', { user: { id: '700000000000000001', premium_type: 0 } }, st);
    expect(lapsed).toEqual([{ t: 'uploadLimits', limits: null }]);

    // Guild boost downgrade clears the space limit.
    const downgraded = translateDispatch('GUILD_UPDATE', { guild: { id: '700000000000000100', name: 'Boosted', premium_tier: 1 } }, st);
    expect(downgraded).toEqual([{ t: 'space', space: mapGuild({ id: '700000000000000100', name: 'Boosted', premium_tier: 1 }) }]);
    expect((downgraded[0] as any).space.uploadLimits).toBeNull();
  });
});
