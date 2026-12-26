/**
 * What scripts/pr-shots.ts writes for a pull request's description, and how it reads the repository's address
 * (docs/testing.md "Screenshots for a pull request").
 */
import { expect, test } from 'bun:test';
import { repoOf, tableOf } from '../../../scripts/pr-shots.ts';

const url = (f: string) => `https://example.test/pr-7/${f}`;

test('a name with both sides is a row, before then after', () => {
  expect(tableOf(['inbox-after.png', 'inbox-before.png', 'chat-before.png', 'chat-after.png'], url)).toBe(
    [
      '| | Before | After |',
      '|---|---|---|',
      '| chat | ![chat-before](https://example.test/pr-7/chat-before.png) | ![chat-after](https://example.test/pr-7/chat-after.png) |',
      '| inbox | ![inbox-before](https://example.test/pr-7/inbox-before.png) | ![inbox-after](https://example.test/pr-7/inbox-after.png) |',
      '',
    ].join('\n'),
  );
});

test('a picture with one side, or with neither in its name, stands alone under the table', () => {
  const t = tableOf(['editor-after.png', 'inbox-after.png', 'inbox-before.png', 'overview.png', 'shots.md'], url);
  expect(t).toBe(
    [
      '| | Before | After |',
      '|---|---|---|',
      '| inbox | ![inbox-before](https://example.test/pr-7/inbox-before.png) | ![inbox-after](https://example.test/pr-7/inbox-after.png) |',
      '',
      '**editor-after**',
      '',
      '![editor-after](https://example.test/pr-7/editor-after.png)',
      '',
      '**overview**',
      '',
      '![overview](https://example.test/pr-7/overview.png)',
      '',
    ].join('\n'),
  );
});

test('no pair, no table', () => {
  expect(tableOf(['editor-after.png'], url)).toBe('**editor-after**\n\n![editor-after](https://example.test/pr-7/editor-after.png)\n');
});

test('videos pair with an inline gif preview when present and link the mp4', () => {
  expect(tableOf(['demo-after.gif', 'demo-after.mp4', 'clip.webm'], url)).toBe(
    [
      '**clip**',
      '',
      '[Watch full video (clip.webm)](https://example.test/pr-7/clip.webm)',
      '',
      '**demo-after**',
      '',
      '![demo-after](https://example.test/pr-7/demo-after.gif)',
      '',
      '[Watch full video (demo-after.mp4)](https://example.test/pr-7/demo-after.mp4)',
      '',
    ].join('\n'),
  );
});

test('the repository of a GitHub remote, however it is written', () => {
  expect(repoOf('https://github.com/acme/chat.git')).toBe('acme/chat');
  expect(repoOf('https://github.com/acme/chat')).toBe('acme/chat');
  expect(repoOf('git@github.com:acme/chat.git\n')).toBe('acme/chat');
  expect(repoOf('ssh://git@github.com/acme/chat.git')).toBe('acme/chat');
  expect(repoOf('https://git.example.test/acme/chat.git')).toBeNull();
});
