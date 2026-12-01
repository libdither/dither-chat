/** Patreon in the shared lists (docs/feed.md "Patreon"): a chat network with a feed, after Partiful everywhere. */
import { expect, test } from 'bun:test';
import { ATTACHMENT_LIMITS, isEventNetwork, NETWORK_FEATURES, NETWORK_META, NETWORKS, POST_NETWORKS, POSTS_ONLY, REACTION_RULES } from '../src/index.ts';

test('Patreon comes after Partiful in the networks and the networks of posts; it has chats, so it is not posts only', () => {
  expect(NETWORKS.slice(NETWORKS.indexOf('partiful'))).toEqual(['partiful', 'patreon']);
  expect(POST_NETWORKS.slice(POST_NETWORKS.indexOf('partiful'))).toEqual(['partiful', 'patreon']);
  expect(POSTS_ONLY).not.toContain('patreon');
  expect(isEventNetwork('patreon')).toBe(false);
});

test("Patreon's name, colour and nouns; its reactions, files and features", () => {
  expect(NETWORK_META.patreon).toEqual({ name: 'Patreon', color: '#FF424D', spaceNoun: 'creator', sectionNoun: 'section' });
  expect(REACTION_RULES.patreon).toEqual({ exclusive: false, freeText: false });
  expect(ATTACHMENT_LIMITS.patreon).toEqual({ bytes: 0, files: 0 });
  expect(NETWORK_FEATURES.patreon).toEqual(['chat', 'spaces', 'feed']);
});
