/** src/buildhistory.ts: the versions this device ran, newest first. */
import { expect, test } from 'bun:test';
import { type Version, withBuild } from '../src/buildhistory.ts';

const build = (sha: string) => ({ sha, subject: `title ${sha}`, committed: 1 });

test('a new build goes at the head, with when this device started it', () => {
  const list = withBuild([], build('aaaa'), 10);
  expect(list).toEqual([{ ...build('aaaa'), at: 10 }]);
  const next = withBuild(list, build('bbbb'), 20);
  expect(next.map((v) => [v.sha, v.at])).toEqual([
    ['bbbb', 20],
    ['aaaa', 10],
  ]);
});

test('the same build again changes nothing', () => {
  const list = withBuild([], build('aaaa'), 10);
  expect(withBuild(list, build('aaaa'), 99)).toBe(list);
});

test('going back to an older build moves it to the head, once', () => {
  let list: Version[] = [];
  for (const [sha, at] of [['aaaa', 1], ['bbbb', 2], ['aaaa', 3]] as const) list = withBuild(list, build(sha), at);
  expect(list.map((v) => [v.sha, v.at])).toEqual([
    ['aaaa', 3],
    ['bbbb', 2],
  ]);
});

test('it keeps the last 50', () => {
  let list: Version[] = [];
  for (let i = 0; i < 60; i++) list = withBuild(list, build(`s${i}`), i);
  expect(list).toHaveLength(50);
  expect(list[0].sha).toBe('s59');
});
