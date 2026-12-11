/** src/forward.ts: partial forward result reporting and keyboard navigation across Forward rows. */
import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { forwardSummary, nextForwardIndex, resolveForwardIndex } from '../src/forward.ts';

const names: Record<string, string> = { c1: 'General', c2: 'Design', c3: 'Ops', c4: 'Random' };
const nameOf = (id: string) => names[id] ?? id;

test('forwardSummary reports all-ok, partial failure with successes, and all-failed clearly', () => {
  const oneOk: P.ForwardResult[] = [{ conversationId: 'c1', ok: true }];
  expect(forwardSummary(oneOk, nameOf)).toEqual({
    kind: 'info',
    title: 'Forwarded to General',
    body: '',
    failedIds: [],
  });

  const manyOk: P.ForwardResult[] = [
    { conversationId: 'c1', ok: true },
    { conversationId: 'c2', ok: true, skipped: ['sticker'] },
  ];
  expect(forwardSummary(manyOk, nameOf)).toEqual({
    kind: 'info',
    title: 'Forwarded to 2 conversations',
    body: 'Left out: sticker',
    failedIds: [],
  });

  const partialOne: P.ForwardResult[] = [
    { conversationId: 'c1', ok: true },
    { conversationId: 'c2', ok: false, error: 'rate limited' },
  ];
  expect(forwardSummary(partialOne, nameOf)).toEqual({
    kind: 'error',
    title: 'Forwarded to 1 chat; could not forward to Design',
    body: 'rate limited',
    failedIds: ['c2'],
  });

  const partialMany: P.ForwardResult[] = [
    { conversationId: 'c1', ok: true },
    { conversationId: 'c2', ok: true },
    { conversationId: 'c3', ok: false, error: 'offline' },
    { conversationId: 'c4', ok: false, error: 'blocked' },
  ];
  expect(forwardSummary(partialMany, nameOf)).toEqual({
    kind: 'error',
    title: 'Forwarded to 2 chats; could not forward to Ops, Random',
    body: 'offline; blocked',
    failedIds: ['c3', 'c4'],
  });

  const allFail: P.ForwardResult[] = [{ conversationId: 'c3', ok: false, error: 'offline' }];
  expect(forwardSummary(allFail, nameOf)).toEqual({
    kind: 'error',
    title: 'Could not forward to Ops',
    body: 'offline',
    failedIds: ['c3'],
  });
});

test('resolveForwardIndex picks the first enabled row when initial, post-search, or pointing at a disabled row', () => {
  const leadingDisabled = [{ disabled: true }, { disabled: false }, { disabled: false }];
  // Initial / post-search (-1) skips disabled row 0.
  expect(resolveForwardIndex(leadingDisabled, -1)).toBe(1);
  // Pointing at a disabled row falls back to the first enabled row.
  expect(resolveForwardIndex(leadingDisabled, 0)).toBe(1);
  // Valid enabled row stays focused.
  expect(resolveForwardIndex(leadingDisabled, 2)).toBe(2);
  // Out-of-bounds falls back to first enabled row.
  expect(resolveForwardIndex(leadingDisabled, 9)).toBe(1);
  // Empty or all-disabled yields -1.
  expect(resolveForwardIndex([], 0)).toBe(-1);
  expect(resolveForwardIndex([{ disabled: true }, { disabled: true }], 0)).toBe(-1);
});

test('nextForwardIndex steps up and down, wrapping and skipping disabled rows', () => {
  const rows = [
    { disabled: false },
    { disabled: true },
    { disabled: false },
    { disabled: true },
    { disabled: false },
  ];
  expect(nextForwardIndex([], 0, 1)).toBe(-1);
  expect(nextForwardIndex(rows, 0, 1)).toBe(2);
  expect(nextForwardIndex(rows, 2, 1)).toBe(4);
  expect(nextForwardIndex(rows, 4, 1)).toBe(0);
  expect(nextForwardIndex(rows, 0, -1)).toBe(4);
  expect(nextForwardIndex(rows, 4, -1)).toBe(2);
  // All rows disabled: still moves without looping forever.
  expect(nextForwardIndex([{ disabled: true }, { disabled: true }], 0, 1)).toBe(1);
});
