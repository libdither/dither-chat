import { afterEach, expect, mock, test } from 'bun:test';
import { effect } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { changed, flush, presenceRev } from '../src/versions.ts';
import { createDom } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, resetDb, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);
const { AccountDots, Avatar, dotsLook } = await import('../src/ui/bits.tsx');
const { PresenceDot } = await import('../src/ui/PresenceDot.tsx');

afterEach(resetDb);

test('account dots follow the displayed accounts, labels and colours, ignoring status changes', () => {
  const a = { id: 'a', network: 'discord', label: 'Main', color: 'red' } as P.AccountView;
  const b = { ...a, id: 'b', label: 'Other', color: 'blue' };
  db.accounts.set(a.id, a);
  changed('meta');
  flush();
  const seen: string[] = [];
  const stop = effect(() => {
    const props = { network: a.network, accountIds: [b.id] };
    seen.push(AccountDots(props) ? dotsLook(props.network, props.accountIds) : '');
  });
  try {
    db.accounts.set(b.id, b);
    changed('meta');
    flush();
    expect(seen).toEqual(['', 'blue Other']);
    db.accounts.set(b.id, { ...b, status: 'online' });
    changed('shown', undefined, { accounts: true });
    flush();
    expect(seen).toHaveLength(2);
    db.accounts.set(b.id, { ...b, label: 'Work', color: 'green' });
    changed('shown', undefined, { accounts: true });
    flush();
    db.accounts.delete(a.id);
    changed('meta');
    flush();
    expect(seen).toEqual(['', 'blue Other', 'green Work', '']);
  } finally {
    stop();
  }
});

test('a mounted presence dot follows successive frames with the same props', async () => {
  const dom = createDom();
  try {
    db.persons.set('p', { id: 'p', identityIds: ['i'] } as P.PersonView);
    db.identities.set('i', { id: 'i', network: 'discord', personId: 'p' } as P.IdentityView);
    await dom.mount(<PresenceDot of={{ person: 'p' }} size={36} />);
    for (const state of ['online', 'offline', 'idle'] as const) {
      db.presence.set('i', { identityId: 'i', state, at: 1 });
      presenceRev.value++;
      await dom.flush();
      expect(dom.container.querySelector('.avatar-presence')?.getAttribute('data-presence')).toBe(state);
    }
  } finally {
    await dom.cleanup();
  }
});

test('avatar puts the presence dot at the top corner only when a network badge is shown', async () => {
  const dom = createDom();
  try {
    db.persons.set('p', { id: 'p', identityIds: ['i'] } as P.PersonView);
    db.identities.set('i', { id: 'i', network: 'signal', personId: 'p' } as P.IdentityView);
    db.presence.set('i', { identityId: 'i', state: 'online', at: 1 });
    presenceRev.value++;

    await dom.mount(<Avatar id="p" name="Ann Lee" network="signal" presence={{ person: 'p' }} />);
    expect(dom.container.querySelector('.avatar-net')).not.toBeNull();
    expect(dom.container.querySelector('.avatar-presence')?.classList.contains('at-top')).toBe(true);

    await dom.mount(<Avatar id="p" name="Ann Lee" presence={{ person: 'p' }} />);
    expect(dom.container.querySelector('.avatar-net')).toBeNull();
    expect(dom.container.querySelector('.avatar-presence')?.classList.contains('at-top')).toBe(false);
  } finally {
    await dom.cleanup();
  }
});
