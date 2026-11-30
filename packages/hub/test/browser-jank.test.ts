/**
 * $DITHER_JANK as scripts/browser.ts reads it, and what scripts/jank.ts shows of a failed run
 * (docs/testing.md "A race in the page").
 */
import { expect, test } from 'bun:test';
import { jankOf, jankSpec } from '../../../scripts/browser.ts';
import { failureLines } from '../../../scripts/jank.ts';

test('unset, empty and 0 mean no jank', () => {
  expect(jankOf(undefined)).toBeNull();
  expect(jankOf('')).toBeNull();
  expect(jankOf('0')).toBeNull();
});

test('1 is the usual holds, with a seed picked when none is named', () => {
  expect(jankOf('1', () => 42)).toEqual({ min: 50, max: 400, gap: 400, seed: 42 });
  expect(jankOf('1@7', () => 42)).toEqual({ min: 50, max: 400, gap: 400, seed: 7 });
});

test('the holds and the gap can be set, and written back as they were read', () => {
  const j = jankOf('20-150/100@9')!;
  expect(j).toEqual({ min: 20, max: 150, gap: 100, seed: 9 });
  expect(jankSpec(j)).toBe('20-150/100@9');
  expect(jankOf(jankSpec(jankOf('1', () => 3)!))).toEqual({ min: 50, max: 400, gap: 400, seed: 3 });
});

test('anything else is refused, with what was given', () => {
  expect(() => jankOf('yes')).toThrow('"yes"');
  expect(() => jankOf('20-150')).toThrow('"20-150"');
  expect(() => jankOf('1@x')).toThrow('"1@x"');
  expect(() => jankOf('400-50/100')).toThrow('ends before it starts');
});

test('a failed run shows what it said failed', () => {
  const out = ['PASS  one', 'FAIL  two  {"n":420}', 'PASS  three', 'error: the page never got there', '', '1 failed'].join('\n');
  expect(failureLines(out)).toEqual(['FAIL  two  {"n":420}', 'error: the page never got there']);
});

test('a run that failed without saying so shows how it ended', () => {
  const out = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  expect(failureLines(out, 3)).toEqual(['line 28', 'line 29', 'line 30']);
});
