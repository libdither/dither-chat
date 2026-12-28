/**
 * Settings sidebar sections, active-section scroll tracking, and desktop TitleBar route titles
 * (ui/settingsSections.ts, routes.ts, ui/Settings.tsx).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type * as P from '@dither-chat/protocol';
import { routeTitle, type Route } from '../src/routes.ts';
import { pickActiveSection, SECTIONS, visibleDeviceRules, visibleSections } from '../src/ui/settingsSections.ts';

const device = (id: string, pushIds: string[] = [], rules: P.DeviceRuleView[] = []): P.DeviceView =>
  ({ id, label: 'Device', pushIds, rules, lastSeenAt: null }) as unknown as P.DeviceView;

describe('SECTIONS parity with Settings.tsx', () => {
  test('matches exact DOM order of Settings.tsx without duplicates', () => {
    const ids = SECTIONS.map(([, , id]) => id);
    expect(new Set(ids).size).toBe(ids.length);

    // Map each section id to the marker that renders it inside SettingsPane's `.settings-scroll`.
    const marker: Record<string, string> = {
      'set-notifications': 'id="set-notifications"',
      push: '<PushSettings />',
      'set-devices': 'of={DeviceRules}',
      'set-keywords': 'id="set-keywords"',
      'set-overrides': 'id="set-overrides"',
      'set-sending': 'of={SendingSettings}',
      'set-privacy': 'of={PrivacySettings}',
      'set-history': 'of={HistorySettings}',
      'set-indexing': '<IndexingSettings />',
      'set-catchup': '<CatchUpLazy />',
      'set-adversarial': '<AdversarialSettings />',
      'set-usage': '<UsageSettings />',
      'set-appearance': 'id="set-appearance"',
      'set-translate': '<TranslateSettings />',
      'set-desk': '<DeskSettings />',
      'set-storage': '<StorageSettingsLazy />',
      'set-sessions': '<SessionSettings />',
      'set-mail': '<MailSettings />',
      'set-calls': 'id="set-calls"',
      'set-about': 'id="set-about"',
    };

    const src = readFileSync(new URL('../src/ui/Settings.tsx', import.meta.url), 'utf8');
    const scrollStart = src.indexOf('<div class="settings-scroll"');
    expect(scrollStart).toBeGreaterThan(-1);
    const body = src.slice(scrollStart);

    let prevPos = -1;
    for (const id of ids) {
      const m = marker[id];
      expect(m).toBeDefined();
      const pos = body.indexOf(m);
      expect(pos).toBeGreaterThan(prevPos);
      prevPos = pos;
    }
    expect(ids).toEqual(Object.keys(marker));
  });
});

describe('conditional section visibility', () => {
  test('visibleDeviceRules matches DeviceRules rendering rules', () => {
    expect(visibleDeviceRules([], 'dev-me')).toBe(false);
    expect(visibleDeviceRules([device('dev-other')], 'dev-me')).toBe(false);
    expect(visibleDeviceRules([device('dev-me')], 'dev-me')).toBe(true);
    expect(visibleDeviceRules([device('dev-other', ['push-1'])], 'dev-me')).toBe(true);
    expect(
      visibleDeviceRules([device('dev-other', [], [{ scope: 'network', target: 'signal', level: 'none' } as P.DeviceRuleView])], 'dev-me'),
    ).toBe(true);
  });

  test('visibleSections hides absent conditional sections and preserves order', () => {
    const none = visibleSections({ hasDevices: false, hasOverrides: false, hasDesk: false }).map(([, , id]) => id);
    expect(none).not.toContain('set-devices');
    expect(none).not.toContain('set-overrides');
    expect(none).not.toContain('set-desk');
    expect(none.indexOf('set-sessions')).toBeLessThan(none.indexOf('set-mail'));
    expect(none.indexOf('set-mail')).toBeLessThan(none.indexOf('set-calls'));
    expect(none.indexOf('set-calls')).toBeLessThan(none.indexOf('set-about'));

    const all = visibleSections({ hasDevices: true, hasOverrides: true, hasDesk: true }).map(([, , id]) => id);
    expect(all).toEqual(SECTIONS.map(([, , id]) => id));
  });
});

describe('pickActiveSection', () => {
  const layout = [
    { id: 'set-notifications', top: 18 },
    { id: 'push', top: 420 },
    { id: 'set-keywords', top: 900 },
    { id: 'set-calls', top: 1400 },
    { id: 'set-about', top: 1900 },
  ];

  test('returns null when no sections are mounted', () => {
    expect(pickActiveSection([], { scrollTop: 0, clientHeight: 800, scrollHeight: 800 })).toBeNull();
  });

  test('picks first section at scrollTop 0 even when container does not overflow', () => {
    expect(pickActiveSection(layout, { scrollTop: 0, clientHeight: 800, scrollHeight: 2200 })).toBe('set-notifications');
    expect(pickActiveSection(layout.slice(0, 2), { scrollTop: 0, clientHeight: 800, scrollHeight: 600 })).toBe('set-notifications');
  });

  test('picks the last section whose top crossed the offset, including non-set-* ids like push', () => {
    const atPush = layout.map((s) => ({ id: s.id, top: s.top - 406 })); // push lands at 14px (scroll-margin-top)
    expect(pickActiveSection(atPush, { scrollTop: 406, clientHeight: 800, scrollHeight: 2200 })).toBe('push');

    const atKeywords = layout.map((s) => ({ id: s.id, top: s.top - 886 }));
    expect(pickActiveSection(atKeywords, { scrollTop: 886, clientHeight: 800, scrollHeight: 2200 })).toBe('set-keywords');
  });

  test('picks the last section when scrolled to the bottom', () => {
    const atBottom = layout.map((s) => ({ id: s.id, top: s.top - 1400 }));
    expect(pickActiveSection(atBottom, { scrollTop: 1400, clientHeight: 800, scrollHeight: 2200 })).toBe('set-about');
  });
});

describe('routeTitle', () => {
  test('labels non-inbox routes explicitly instead of falling back to Inbox', () => {
    const cases: [Route, { title: string; icon: string }][] = [
      [{ view: 'foryou' }, { title: 'For you', icon: 'sparkles' }],
      [{ view: 'model' }, { title: 'How it sorts', icon: 'sparkles' }],
      [{ view: 'attention' }, { title: 'Your attention', icon: 'activity' }],
      [{ view: 'requests' }, { title: 'Requests', icon: 'userPlus' }],
      [{ view: 'requests', request: 'req_1' }, { title: 'Requests', icon: 'userPlus' }],
      [{ view: 'notices' }, { title: 'Notices', icon: 'bell' }],
      [{ view: 'notices', notice: 'ntc_1' }, { title: 'Notices', icon: 'bell' }],
      [{ view: 'calibration' }, { title: 'Notification calibration', icon: 'bell' }],
      [{ view: 'inbox' }, { title: 'Inbox', icon: 'inbox' }],
      [{ view: 'settings' }, { title: 'Settings', icon: 'settings' }],
      [{ view: 'accounts' }, { title: 'Accounts', icon: 'power' }],
      [{ view: 'people' }, { title: 'People', icon: 'users' }],
      [{ view: 'spaces' }, { title: 'All communities', icon: 'grid' }],
      [{ view: 'directory' }, { title: 'All communities', icon: 'grid' }],
      [{ view: 'search', q: 'hi' }, { title: 'Search', icon: 'search' }],
      [{ view: 'calendar' }, { title: 'Calendar', icon: 'calendar' }],
      [{ view: 'feed' }, { title: 'Feed', icon: 'rss' }],
    ];
    for (const [r, want] of cases) expect(routeTitle(r)).toEqual(want);
  });

  test('uses lookup for conversations, people, spaces, and folders', () => {
    const lookup = {
      conv: (id: string) => (id === 'c1' ? { title: 'General', icon: 'hash' } : undefined),
      person: (id: string) => (id === 'p1' ? 'Ann Lee' : undefined),
      space: (id: string) => (id === 's1' ? 'Acme Lab' : undefined),
      folder: (id: string) => (id === 'f1' ? 'Projects' : undefined),
    };
    expect(routeTitle({ view: 'inbox', conv: 'c1' }, lookup)).toEqual({ title: 'General', icon: 'hash' });
    expect(routeTitle({ view: 'people', person: 'p1' }, lookup)).toEqual({ title: 'Ann Lee', icon: 'user' });
    expect(routeTitle({ view: 'space', space: 's1' }, lookup)).toEqual({ title: 'Acme Lab', icon: 'layers' });
    expect(routeTitle({ view: 'folder', folder: 'f1' }, lookup)).toEqual({ title: 'Projects', icon: 'folder' });
    expect(routeTitle({ view: 'space', space: 'missing' }, lookup)).toEqual({ title: 'Server', icon: 'layers' });
    expect(routeTitle({ view: 'folder', folder: 'missing' }, lookup)).toEqual({ title: 'Folder', icon: 'folder' });
  });
});
