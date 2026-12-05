// Hover shortcuts and the ` menu trigger (hoverkeys.ts, docs/menus.md "Hover shortcuts").
import { describe, expect, test } from 'bun:test';
import { isBackquote, menuKeyName, readHoverKey, type HoverKeyIn } from '../src/hoverkeys.ts';

const k = (key: string, more: Partial<HoverKeyIn> = {}): HoverKeyIn => ({
  key,
  code: key === '`' ? 'Backquote' : '',
  alt: false,
  ctrl: false,
  meta: false,
  shift: false,
  repeat: false,
  composing: false,
  typing: false,
  covered: false,
  hasSelection: false,
  ...more,
});

describe('` and Ctrl+` menu trigger', () => {
  test('bare ` opens the menu when not typing, and is ignored while typing', () => {
    expect(readHoverKey(k('`'))).toEqual({ kind: 'menu', how: 'bare' });
    expect(readHoverKey(k('`', { typing: true }))).toBeNull();
  });

  test('Ctrl+` opens the menu even while typing in the message box', () => {
    expect(readHoverKey(k('`', { ctrl: true, typing: true }))).toEqual({ kind: 'menu', how: 'ctrl' });
    expect(readHoverKey(k('`', { ctrl: true }))).toEqual({ kind: 'menu', how: 'ctrl' });
  });

  test('reads Backquote from physical code too, and ignores Shift/Alt/Meta/repeat/covered', () => {
    expect(isBackquote('~', 'Backquote')).toBe(true);
    expect(readHoverKey(k('~', { code: 'Backquote', shift: true }))).toBeNull();
    expect(readHoverKey(k('`', { alt: true }))).toBeNull();
    expect(readHoverKey(k('`', { meta: true }))).toBeNull();
    expect(readHoverKey(k('`', { repeat: true }))).toBeNull();
    expect(readHoverKey(k('`', { covered: true }))).toBeNull();
    expect(readHoverKey(k('`', { ctrl: true, covered: true }))).toBeNull();
  });
});

describe('1-key hover shortcuts in Browse mode', () => {
  test('digits 1-9 map to quick reactions and quick-jump slots', () => {
    for (let d = 1; d <= 9; d++) expect(readHoverKey(k(String(d)))).toEqual({ kind: 'digit', digit: d });
    expect(readHoverKey(k('0'))).toBeNull();
    expect(readHoverKey(k('1', { typing: true }))).toBeNull();
    expect(readHoverKey(k('1', { ctrl: true }))).toBeNull();
  });

  test('action letters, Delete and Shift+D map to hover hints', () => {
    expect(readHoverKey(k('r'))).toEqual({ kind: 'action', hint: 'r' });
    expect(readHoverKey(k('e'))).toEqual({ kind: 'action', hint: 'e' });
    expect(readHoverKey(k('f'))).toEqual({ kind: 'action', hint: 'f' });
    expect(readHoverKey(k('d'))).toEqual({ kind: 'action', hint: 'd' });
    expect(readHoverKey(k('m'))).toEqual({ kind: 'action', hint: 'm' });
    expect(readHoverKey(k('Delete'))).toEqual({ kind: 'action', hint: 'del' });
    expect(readHoverKey(k('D', { shift: true }))).toEqual({ kind: 'action', hint: 'd', force: true });
    expect(readHoverKey(k('D', { shift: true, typing: true }))).toBeNull();
    expect(readHoverKey(k('D', { shift: true, ctrl: true }))).toBeNull();
  });

  test('I returns focus to the composer', () => {
    expect(readHoverKey(k('i'))).toEqual({ kind: 'compose' });
    expect(readHoverKey(k('i', { typing: true }))).toBeNull();
  });

  test('reserved global, pane and mail bare keys are left alone', () => {
    for (const key of ['g', 'n', 'j', 'k', 'x']) expect(readHoverKey(k(key))).toBeNull();
    for (const key of ['c', 'e', 's', 'u']) expect(readHoverKey(k(key, { mail: 'list' }))).toBeNull();
    expect(readHoverKey(k('r', { mail: 'list' }))).toEqual({ kind: 'action', hint: 'r' });
    for (const key of ['c', 'e', 's', 'u', 'r', 'a', 'f']) expect(readHoverKey(k(key, { mail: 'thread' }))).toBeNull();
    expect(readHoverKey(k('`', { mail: 'thread' }))).toEqual({ kind: 'menu', how: 'bare' });
    expect(readHoverKey(k('`', { ctrl: true, typing: true, mail: 'thread' }))).toEqual({ kind: 'menu', how: 'ctrl' });
  });

  test('bare C does not fire when text is selected', () => {
    expect(readHoverKey(k('c'))).toEqual({ kind: 'action', hint: 'c' });
    expect(readHoverKey(k('c', { hasSelection: true }))).toBeNull();
  });

  test('ignored while typing, composing, covered, or with modifiers', () => {
    expect(readHoverKey(k('r', { typing: true }))).toBeNull();
    expect(readHoverKey(k('r', { composing: true }))).toBeNull();
    expect(readHoverKey(k('r', { covered: true }))).toBeNull();
    expect(readHoverKey(k('r', { ctrl: true }))).toBeNull();
    expect(readHoverKey(k('r', { shift: true }))).toBeNull();
    expect(readHoverKey(k('r', { alt: true }))).toBeNull();
    expect(readHoverKey(k('r', { meta: true }))).toBeNull();
  });
});

describe('menuKeyName', () => {
  test('normalizes Delete, Backspace and single characters', () => {
    expect(menuKeyName('Delete')).toBe('del');
    expect(menuKeyName('Backspace')).toBe('del');
    expect(menuKeyName('R')).toBe('r');
    expect(menuKeyName('1')).toBe('1');
    expect(menuKeyName('ArrowDown')).toBeNull();
  });
});
