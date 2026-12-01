/** A locked post's words and a post's files (ui/feed/postfiles.ts, docs/feed.md "Locked posts and files"). */
import { expect, test } from 'bun:test';
import { fileKind, fileMeta, fileSize, lockHref, lockPrice, playTime } from '../src/ui/feed/postfiles.ts';

test('the least that unlocks a post, a month, in its currency', () => {
  expect(lockPrice({ minAmount: 500, currency: 'USD' })).toBe('$5 a month');
  expect(lockPrice({ minAmount: 450, currency: 'USD' })).toBe('$4.50 a month');
  expect(lockPrice({ minAmount: 300, currency: 'EUR' })).toBe('€3 a month');
  // The yen has no smaller unit: 500 is ¥500.
  expect(lockPrice({ minAmount: 500, currency: 'JPY' })).toBe('¥500 a month');
  expect(lockPrice({ minAmount: 500 })).toBeNull();
  expect(lockPrice({ currency: 'USD' })).toBeNull();
  expect(lockPrice({ minAmount: 0, currency: 'USD' })).toBeNull();
  expect(lockPrice({ minAmount: 500, currency: 'NOT-A-CURRENCY' })).toBeNull();
});

test('a lock opens only an http(s) address', () => {
  expect(lockHref({ reason: 'r', url: 'https://www.patreon.com/c/x/membership' })).toBe('https://www.patreon.com/c/x/membership');
  expect(lockHref({ reason: 'r', url: 'javascript:alert(1)' })).toBeNull();
  expect(lockHref({ reason: 'r' })).toBeNull();
});

test('sizes and lengths as people read them', () => {
  expect([fileSize(1), fileSize(812), fileSize(34 * 1024), fileSize(31_457_280), fileSize(1.25 * 1024 ** 3)]).toEqual(['1 byte', '812 bytes', '34 KB', '30.0 MB', '1.3 GB']);
  expect([playTime(42_000), playTime(32 * 60_000 + 14_000), playTime(3_723_000)]).toEqual(['0:42', '32:14', '1:02:03']);
});

test('what a file is, by its type and else by its name', () => {
  expect(fileKind({ name: 'ep.bin', mime: 'audio/mpeg' })).toBe('audio');
  expect(fileKind({ name: 'Episode 12.m4a' })).toBe('audio');
  expect(fileKind({ name: 'script.pdf' })).toBe('document');
  expect(fileKind({ name: 'notes', mime: 'text/plain; charset=utf-8' })).toBe('document');
  expect(fileKind({ name: 'brushes.zip' })).toBe('archive');
  expect(fileKind({ name: 'model.blend' })).toBe('file');
  expect(fileMeta({ name: 'Episode 12.mp3', url: 'u', mime: 'audio/mpeg', bytes: 31_457_280, durationMs: 32 * 60_000 + 14_000 })).toBe('Audio · 32:14 · 30.0 MB');
  expect(fileMeta({ name: 'script.pdf', url: 'u', bytes: 2_202_009 })).toBe('PDF · 2.1 MB');
  expect(fileMeta({ name: 'README', url: 'u' })).toBe('File');
});
