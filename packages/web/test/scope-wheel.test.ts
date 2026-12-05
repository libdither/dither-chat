/**
 * Mail ScopeWheel interaction and tooltip behaviour (ui/mail/ScopeWheel.tsx) and collapsed Feed composer
 * "Posting as" summary (ui/feed/FeedPage.tsx).
 */
import { expect, mock, test } from 'bun:test';
import { signal } from '@preact/signals';
import { stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', () => ({ phone: signal(false), useLayer: () => {} }));
mock.module('../src/ui/longpress.ts', () => ({ useLongPress: () => ({}) }));
mock.module('../src/ui/Sheet.tsx', () => ({ Sheet: () => null }));
mock.module('../src/clicklog.ts', () => ({ countKey: () => {} }));

const { scopeWheelClickAction, scopeWheelTip } = await import('../src/ui/mail/ScopeWheel.tsx');
const { postingAsSummary } = await import('../src/ui/feed/look.ts');

test('ScopeWheel normal click/tap opens the picker menu instead of blindly cycling', () => {
  expect(scopeWheelClickAction({ hasMenu: true, turned: false, shiftKey: false })).toBe('menu');
  expect(scopeWheelClickAction({ hasMenu: true, turned: false, shiftKey: true })).toBe('menu');
});

test('ScopeWheel suppresses click after a vertical drag turns it', () => {
  expect(scopeWheelClickAction({ hasMenu: true, turned: true, shiftKey: false })).toBe('none');
  expect(scopeWheelClickAction({ hasMenu: false, turned: true, shiftKey: false })).toBe('none');
});

test('ScopeWheel without a menu falls back to stepping next/prev on click', () => {
  expect(scopeWheelClickAction({ hasMenu: false, turned: false, shiftKey: false })).toBe('next');
  expect(scopeWheelClickAction({ hasMenu: false, turned: false, shiftKey: true })).toBe('prev');
});

test('ScopeWheel tooltip surfaces broken-account warnings directly on the trigger', () => {
  expect(scopeWheelTip('Account', { key: 'acc_1', label: 'alice@example.com', warn: 'Sign in again' }, true)).toBe('Account: alice@example.com — Sign in again');
  expect(scopeWheelTip('Platform', { key: '*', label: 'All mail', warn: null }, true)).toBe('Platform: All mail. Click to choose, scroll or drag to switch');
});

test('postingAsSummary formats zero, one, and multiple posting accounts cleanly', () => {
  expect(postingAsSummary([])).toBeNull();
  expect(postingAsSummary(['', ''])).toBeNull();
  expect(postingAsSummary(['@alice'])).toEqual({ short: '@alice', full: '@alice' });
  expect(postingAsSummary(['@alice', '@work'])).toEqual({ short: '@alice +1', full: '@alice, @work' });
  expect(postingAsSummary(['@alice', '@work', '@news'])).toEqual({ short: '@alice +2', full: '@alice, @work, @news' });
});
