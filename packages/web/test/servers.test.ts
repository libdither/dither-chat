/** A server's page beyond its settings (servers.ts, docs/servers.md): how a repeat reads, and when an answer may go. */
import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { calledOff, gateReady, leaveAccounts, repeatText, routeShowsPlace } from '../src/servers.ts';

test('repeats in words', () => {
  expect(repeatText(null)).toBeNull();
  expect(repeatText('FREQ=WEEKLY;INTERVAL=1;BYDAY=TU')).toBe('Every week');
  expect(repeatText('FREQ=WEEKLY;INTERVAL=2;BYDAY=SA,SU')).toBe('Every 2 weeks');
  expect(repeatText('FREQ=MONTHLY;INTERVAL=1;BYDAY=2FR')).toBe('Every month');
  expect(repeatText('FREQ=HOURLY')).toBe('Repeats');
});

test('rules wait for the tick; questions for the required answers; onboarding for a required pick', () => {
  const rules: P.SpaceGate = { space: 's', kind: 'rules', rules: ['Be kind'] };
  expect(gateReady(rules, false, {}, new Set())).toBe(false);
  expect(gateReady(rules, true, {}, new Set())).toBe(true);
  const apply: P.SpaceGate = { space: 's', kind: 'apply', rules: ['Be kind'], questions: [{ id: '1', kind: 'text', label: 'Why?', required: true }] };
  expect(gateReady(apply, true, { '1': '  ' }, new Set())).toBe(false);
  expect(gateReady(apply, true, { '1': 'art' }, new Set())).toBe(true);
  const onboarding: P.SpaceGate = { space: 's', kind: 'onboarding', prompts: [{ id: 'p', title: 'Pick', single: false, required: true, options: [{ id: 'o', title: 'Art' }] }] };
  expect(gateReady(onboarding, false, {}, new Set())).toBe(false);
  expect(gateReady(onboarding, false, {}, new Set(['o']))).toBe(true);
});

test('only called-off occurrences still to come are counted', () => {
  expect(calledOff({ exceptions: [{ nativeId: 'a', original: 10, cancelled: true }, { nativeId: 'b', original: 30, cancelled: true }, { nativeId: 'c', original: 40 }] }, 20)).toBe(1);
});

test('leaveAccounts offers only online accounts with leave, and never sections', () => {
  const accs = new Map<string, Pick<P.AccountView, 'id' | 'status' | 'capabilities'>>([
    ['a1', { id: 'a1', status: 'online', capabilities: ['leave', 'about'] }],
    ['a2', { id: 'a2', status: 'offline', capabilities: ['leave'] }],
    ['a3', { id: 'a3', status: 'online', capabilities: ['about'] }],
    ['a4', { id: 'a4', status: 'online', capabilities: ['leave'] }],
  ]);
  expect(leaveAccounts({ kind: 'community', accountIds: ['a1', 'a2', 'a3', 'a4'] }, accs).map((a) => a.id)).toEqual(['a1', 'a4']);
  expect(leaveAccounts({ kind: 'section', accountIds: ['a1'] }, accs)).toEqual([]);
  expect(leaveAccounts({ kind: 'community', accountIds: ['a2', 'a3'] }, accs)).toEqual([]);
});

test('routeShowsPlace matches only routes showing the left space or conversation', () => {
  const chans = new Set(['c1', 'c2']);
  expect(routeShowsPlace({ view: 'space', space: 's1' }, 'space', 's1', chans)).toBe(true);
  expect(routeShowsPlace({ view: 'space', space: 's1', conv: 'c1' }, 'space', 's1', chans)).toBe(true);
  expect(routeShowsPlace({ view: 'profile', space: 's1' }, 'space', 's1', chans)).toBe(true);
  expect(routeShowsPlace({ view: 'inbox', conv: 'c2' }, 'space', 's1', chans)).toBe(true);
  expect(routeShowsPlace({ view: 'profile', conv: 'c1' }, 'space', 's1', chans)).toBe(true);
  expect(routeShowsPlace({ view: 'space', space: 's2' }, 'space', 's1', chans)).toBe(false);
  expect(routeShowsPlace({ view: 'inbox', conv: 'c9' }, 'space', 's1', chans)).toBe(false);
  expect(routeShowsPlace({ view: 'inbox' }, 'space', 's1', chans)).toBe(false);
  expect(routeShowsPlace({ view: 'inbox', conv: 'c1' }, 'conversation', 'c1')).toBe(true);
  expect(routeShowsPlace({ view: 'profile', conv: 'c1' }, 'conversation', 'c1')).toBe(true);
  expect(routeShowsPlace({ view: 'inbox', conv: 'c2' }, 'conversation', 'c1')).toBe(false);
});
