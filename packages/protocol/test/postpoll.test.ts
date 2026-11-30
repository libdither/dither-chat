/** A poll on a post being written (postpoll.ts, docs/feed.md "A poll on a post"): what stops it, in the words the page and the hub both say. */
import { expect, test } from 'bun:test';
import { MASTODON_RULES, POST_RULES } from '../src/compose.ts';
import { pollLengthLabel, postPollProblem } from '../src/postpoll.ts';

const X = POST_RULES.x;
const ok = { options: ['Saturday', 'Sunday'], minutes: 60 };

test('X takes two to four choices of 25 characters, 5 minutes to 7 days', () => {
  expect(postPollProblem(ok, X, 'X')).toBeNull();
  expect(postPollProblem({ ...ok, options: ['a', 'b', 'c', 'd'] }, X, 'X')).toBeNull();
  expect(postPollProblem({ ...ok, options: ['Only one'] }, X, 'X')).toBe('A poll needs at least 2 choices.');
  expect(postPollProblem({ ...ok, options: ['a', 'b', 'c', 'd', 'e'] }, X, 'X')).toBe('A poll on X has at most 4 choices.');
  expect(postPollProblem({ ...ok, options: ['a', '  '] }, X, 'X')).toBe('A choice is empty.');
  expect(postPollProblem({ ...ok, options: ['x'.repeat(25), 'b'] }, X, 'X')).toBeNull();
  expect(postPollProblem({ ...ok, options: ['x'.repeat(26), 'b'] }, X, 'X')).toBe('A choice is at most 25 characters on X.');
  expect(postPollProblem({ ...ok, minutes: 5 }, X, 'X')).toBeNull();
  expect(postPollProblem({ ...ok, minutes: 7 * 24 * 60 }, X, 'X')).toBeNull();
  expect(postPollProblem({ ...ok, minutes: 4 }, X, 'X')).toBe('A poll on X runs from 5 minutes to 7 days.');
  expect(postPollProblem({ ...ok, minutes: 7 * 24 * 60 + 1 }, X, 'X')).toBe('A poll on X runs from 5 minutes to 7 days.');
  expect(postPollProblem({ ...ok, minutes: 1.5 }, X, 'X')).toBe('How long does the poll run?');
});

test('a choice counts as the reader sees it: an emoji family is one character', () => {
  expect(postPollProblem({ ...ok, options: [`${'x'.repeat(24)}👨‍👩‍👧`, 'b'] }, X, 'X')).toBeNull();
});

test('the same choice twice is refused, whatever its case or the space around it', () => {
  expect(postPollProblem({ ...ok, options: ['Tabs', ' tabs '] }, X, 'X')).toBe('Two choices say the same.');
});

test('never with pictures or a quote, and not on a network without polls', () => {
  expect(postPollProblem(ok, X, 'X', { media: true })).toBe('A poll on X goes without pictures or a video.');
  expect(postPollProblem(ok, X, 'X', { quote: true })).toBe('A poll on X goes without a quoted post.');
  expect(postPollProblem(ok, MASTODON_RULES, 'Mastodon')).toBe('Mastodon posts take no poll.');
});

test('something that is not a poll is refused', () => {
  for (const bad of [null, 'poll', {}, { options: 'a,b', minutes: 60 }, { options: ['a', 2], minutes: 60 }]) expect(postPollProblem(bad, X, 'X')).toBe('A poll needs its choices.');
});

test('a length in words, as the composer offers them', () => {
  expect(X.poll!.lengths.map(pollLengthLabel)).toEqual(['5 minutes', '30 minutes', '1 hour', '6 hours', '1 day', '3 days', '7 days']);
  expect(pollLengthLabel(90)).toBe('90 minutes');
});
