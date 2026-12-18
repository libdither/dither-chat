import { expect, test } from 'bun:test';
import type { MessageView, SearchHit } from '@dither-chat/protocol';
import { personInput } from '../src/searchInput.ts';
import { searchGroups } from '../src/searchResults.ts';

test('editing around selected people keeps their exact ids even when names repeat', () => {
  const raw = 'from:per_a map mentions:per_b';
  const { text, edit, selected } = personInput(raw, () => 'River Song');
  expect(text).toBe('from:"River Song" map mentions:"River Song"');
  expect(selected(text.length)).toBe(true);
  expect(selected(text.indexOf('map'))).toBe(false);
  expect(edit(text + ' now')).toBe(raw + ' now');
  expect(edit('old ' + text)).toBe('old ' + raw);
  expect(edit(text.replace('map', 'route'))).toBe(raw.replace('map', 'route'));
  expect(edit(text.replace('River', 'Brook'))).toBe('from:"Brook Song" map mentions:per_b');
  expect(personInput('from:per_a', () => 'Sky').edit('from:Skyler')).toBe('from:Skyler');
});

const line = (id: string, conversationId = 'one') => ({ id, conversationId }) as MessageView;
const hit = (message: MessageView, before: MessageView[] = [], after: MessageView[] = []): SearchHit => ({ message, before, after, snippet: '' });

test('only ranking groups nonconsecutive replies, and shared context is shown once across sections', () => {
  const a = line('a'), b = line('b'), c = line('c'), d = line('d', 'two');
  const hits = [hit(a, [], [b]), hit(d), hit(c, [b])];
  const dates = searchGroups([], hits, false).groups;
  expect(dates.map((g) => g.conversationId)).toEqual(['one', 'two', 'one']);
  const ranked = searchGroups([], hits, true).groups;
  expect(ranked.map((g) => g.hits.map((h) => h.message.id))).toEqual([['a', 'c'], ['d']]);
  expect(ranked[0].hits[0].after).toEqual([b]);
  expect(ranked[0].hits[1].before).toEqual([]);
  const { best, groups } = searchGroups([hit(b, [a], [c])], hits, false);
  expect(best[0].hits[0].before).toEqual([]);
  expect(best[0].hits[0].after).toEqual([]);
  expect(groups[0].hits[0].after).toEqual([]);
});
