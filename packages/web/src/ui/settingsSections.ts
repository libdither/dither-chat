import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';

type SettingsSection = readonly [title: string, icon: string, id: string];

/**
 * Settings' sections, in the exact DOM order of Settings.tsx: listed beside them on a desktop, and in a sheet from
 * their header on a phone.
 */
export const SECTIONS: SettingsSection[] = [
  ['Notifications', 'bell', 'set-notifications'],
  ['Push', 'bell', 'push'],
  ['Each device', 'phone', 'set-devices'],
  ['Keywords', 'at', 'set-keywords'],
  ['Your rules', 'layers', 'set-overrides'],
  ['Sending', 'send', 'set-sending'],
  ['Privacy', 'lock', 'set-privacy'],
  ['Message history', 'clock', 'set-history'],
  ['Indexing', 'archive', 'set-indexing'],
  ['Catching up', 'refresh', 'set-catchup'],
  ['Adversarial features', 'eyeOff', 'set-adversarial'],
  ['Usage', 'activity', 'set-usage'],
  ['Appearance', 'eye', 'set-appearance'],
  ['Translation', 'globe', 'set-translate'],
  ['Desktop helper', 'monitor', 'set-desk'],
  ['Storage on this device', 'archive', 'set-storage'],
  ['Signed-in devices', 'lock', 'set-sessions'],
  ['Mail', 'mail', 'set-mail'],
  ['Calls', 'phone', 'set-calls'],
  ['About', 'info', 'set-about'],
];

/** The section currently at the top of `.settings-scroll`, or null when Settings is not mounted. */
export const activeSettingsSection = signal<string | null>(null);

/** Whether a device appears in Settings → Each device (DeviceRules.tsx). */
export function isShownDevice(d: P.DeviceView, me: string): boolean {
  return d.id === me || d.pushIds.length > 0 || d.rules.length > 0;
}

/** Whether Settings → Each device has any device to show. */
export function visibleDeviceRules(devices: readonly P.DeviceView[], me: string): boolean {
  return devices.some((d) => isShownDevice(d, me));
}

/** Sections currently present in Settings, omitting conditional blocks when absent. */
export function visibleSections(
  opts: { hasDevices: boolean; hasOverrides: boolean; hasDesk: boolean },
  sections: readonly SettingsSection[] = SECTIONS,
): SettingsSection[] {
  return sections.filter(([, , id]) => {
    if (id === 'set-devices') return opts.hasDevices;
    if (id === 'set-overrides') return opts.hasOverrides;
    if (id === 'set-desk') return opts.hasDesk;
    return true;
  });
}

/**
 * Picks the active section id from sections' vertical offsets relative to `.settings-scroll`'s top edge.
 * At the very top, picks the first section; at the very bottom, picks the last so short trailing sections
 * (`About`) can still be active; otherwise picks the last section whose top has crossed `offset`.
 */
export function pickActiveSection(
  items: readonly { id: string; top: number }[],
  scroll: { scrollTop: number; clientHeight: number; scrollHeight: number },
  offset = 80,
): string | null {
  if (!items.length) return null;
  if (scroll.scrollTop <= 1) return items[0].id;
  if (scroll.scrollHeight > scroll.clientHeight && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2) {
    return items[items.length - 1].id;
  }
  let active = items[0].id;
  for (const item of items) {
    if (item.top <= offset) active = item.id;
    else break;
  }
  return active;
}
