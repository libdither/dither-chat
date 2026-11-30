/** A person's row in the People list: one badge for each network, counted (docs/chats.md "A person's row"). */
import { expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { ROW_NETS, rowNets, rowNetTitle } from '../src/rownets.ts';

const chat = (network: P.Network, ...accounts: string[]) => ({ network, vantages: accounts.map((accountId) => ({ accountId })) });

test('twenty mail addresses are one envelope with a count, after the network last talked on', () => {
  const directs = [chat('discord', 'd1'), ...Array.from({ length: 20 }, () => chat('email', 'm1')), chat('signal', 's1')];
  const { shown, more } = rowNets(directs);
  expect(shown).toEqual([
    { network: 'discord', chats: 1, accountIds: ['d1'] },
    { network: 'email', chats: 20, accountIds: ['m1'] },
    { network: 'signal', chats: 1, accountIds: ['s1'] },
  ]);
  expect(more).toEqual([]);
});

test('a network keeps the place of its latest chat, and names each account of yours once', () => {
  const { shown } = rowNets([chat('email', 'm1'), chat('discord', 'd1'), chat('email', 'm2', 'm1'), chat('discord', 'd2'), chat('email')]);
  expect(shown).toEqual([
    { network: 'email', chats: 3, accountIds: ['m1', 'm2'] },
    { network: 'discord', chats: 2, accountIds: ['d1', 'd2'] },
  ]);
});

test(`past ${ROW_NETS} networks the others are the +N`, () => {
  const nets: P.Network[] = ['telegram', 'discord', 'signal', 'whatsapp', 'matrix', 'x', 'instagram'];
  const { shown, more } = rowNets(nets.map((n) => chat(n)));
  expect(shown.map((n) => n.network)).toEqual(['telegram', 'discord', 'signal', 'whatsapp']);
  expect(more.map((n) => n.network)).toEqual(['matrix', 'x', 'instagram']);
  const four = rowNets(nets.slice(0, ROW_NETS).map((n) => chat(n)));
  expect(four.shown).toHaveLength(ROW_NETS);
  expect(four.more).toEqual([]);
  expect(rowNets([])).toEqual({ shown: [], more: [] });
});

test('a badge’s tooltip: the network, the chats where several, the accounts where named', () => {
  expect(rowNetTitle({ network: 'signal', chats: 1, accountIds: [] }, 'Signal', [])).toBe('Signal');
  expect(rowNetTitle({ network: 'email', chats: 20, accountIds: ['m1'] }, 'Email', ['Work'])).toBe('Email · 20 chats · Work');
  expect(rowNetTitle({ network: 'discord', chats: 1, accountIds: ['d1', 'd2'] }, 'Discord', ['Main', 'Alt'])).toBe('Discord · Main, Alt');
});
