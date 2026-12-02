import { describe, expect, test } from 'bun:test';
import { ATTACHMENT_LIMITS, effectiveAttachmentLimit, formatLimitMb, MAX_UPLOAD, normalizeUploadLimits } from '../src/ontology.ts';

const MB = 1024 * 1024;

describe('effectiveAttachmentLimit', () => {
  test('falls back to network default when no dynamic limits are reported', () => {
    expect(effectiveAttachmentLimit('discord')).toEqual({ bytes: 10 * MB, files: 10 });
    expect(effectiveAttachmentLimit('matrix')).toEqual({ bytes: 24 * MB, files: 10 });
    expect(effectiveAttachmentLimit('calendar')).toEqual({ bytes: 0, files: 0 });
  });

  test('applies account-level limits, both higher (clamped to transportCap) and lower', () => {
    const nitro = effectiveAttachmentLimit('discord', { account: { bytes: 500 * MB, source: 'Nitro' } });
    expect(nitro).toEqual({ bytes: MAX_UPLOAD, platformBytes: 500 * MB, files: 10, source: 'Nitro' });

    const matrixSmall = effectiveAttachmentLimit('matrix', { account: { bytes: 8 * MB, source: 'homeserver' } });
    expect(matrixSmall).toEqual({ bytes: 8 * MB, files: 10, source: 'homeserver' });
  });

  test('takes the higher of account and enclosing space limits', () => {
    const boosted = effectiveAttachmentLimit('discord', {
      spaces: [{ bytes: 50 * MB, source: 'server boost level 2' }],
    });
    expect(boosted).toEqual({ bytes: MAX_UPLOAD, platformBytes: 50 * MB, files: 10, source: 'server boost level 2' });

    const nitroInBoosted = effectiveAttachmentLimit('discord', {
      account: { bytes: 500 * MB, source: 'Nitro' },
      spaces: [{ bytes: 100 * MB, source: 'server boost level 3' }],
      transportCap: 100 * MB,
    });
    expect(nitroInBoosted).toEqual({ bytes: 100 * MB, platformBytes: 500 * MB, files: 10, source: 'Nitro' });

    const basicInTier3 = effectiveAttachmentLimit('discord', {
      account: { bytes: 50 * MB, source: 'Nitro Basic' },
      spaces: [{ bytes: 100 * MB, source: 'server boost level 3' }],
      transportCap: 200 * MB,
    });
    expect(basicInTier3).toEqual({ bytes: 100 * MB, files: 10, source: 'server boost level 3' });
  });

  test('ignores space limits below the network default when account has no override', () => {
    const lim = effectiveAttachmentLimit('discord', {
      spaces: [{ bytes: 5 * MB, source: 'low' }],
    });
    expect(lim).toEqual({ bytes: ATTACHMENT_LIMITS.discord.bytes, files: 10 });
  });

  test('normalizes untrusted UploadLimits payloads and formats MB cleanly', () => {
    expect(normalizeUploadLimits(null)).toBeNull();
    expect(normalizeUploadLimits({ bytes: 0 })).toBeNull();
    expect(normalizeUploadLimits({ bytes: -10 })).toBeNull();
    expect(normalizeUploadLimits({ bytes: NaN })).toBeNull();
    expect(normalizeUploadLimits({ bytes: 12.9, source: '  Nitro  ' })).toEqual({ bytes: 12, source: 'Nitro' });
    expect(formatLimitMb(10 * MB)).toBe('10 MB');
    expect(formatLimitMb(24.5 * MB)).toBe('24.5 MB');
  });
});
