import { expect, test } from 'bun:test';
import * as P from '../src/index.ts';
import { descriptors } from '../src/networks/index.ts';

test('the ordered chat list excludes email, which still has a descriptor', () => {
  expect(Object.keys(descriptors).filter((n) => n !== 'email')).toEqual([...P.NETWORKS]);
  expect(descriptors.email.features).toEqual(['mail']);
  expect(P.NETWORKS).not.toContain('email');
});

test('each public table projects its descriptor field, including intentional omissions', () => {
  const tables = {
    meta: P.NETWORK_META, features: P.NETWORK_FEATURES, about: P.ABOUT_RULES, reactions: P.REACTION_RULES,
    attachments: P.ATTACHMENT_LIMITS, group: P.GROUP_RULES, poll: P.POLL_RULES, pinDurations: P.PIN_DURATIONS,
    bioLimit: P.BIO_LIMIT, self: P.SELF_LIMITS, editWindow: P.PREVIEW_EDIT_WINDOW_MS, spaceCap: P.NETWORK_SPACE_CAP,
    posts: P.POST_RULES,
  };
  for (const n of [...P.NETWORKS, 'email'] as const) {
    const d = descriptors[n];
    expect(d.meta.name).toBeTruthy();
    expect(d.meta.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(d.features.length).toBeGreaterThan(0);
    expect(d.attachments.bytes).toBeGreaterThanOrEqual(0);
    for (const field of Object.keys(tables) as (keyof typeof tables)[]) {
      expect(Object.hasOwn(tables[field], n)).toBe(Object.hasOwn(d, field));
      expect(tables[field][n]).toEqual(d[field]);
    }
    for (const [field, list] of [['mentions', P.MENTION_NETWORKS], ['presence', P.PRESENCE_NETWORKS], ['postsOnly', P.POSTS_ONLY], ['event', P.EVENT_NETWORKS]] as const) {
      expect(!!d[field]).toBe(list.includes(n));
    }
  }
  expect(Object.keys(P.POST_RULES)).toEqual([...P.POST_NETWORKS]);
});
