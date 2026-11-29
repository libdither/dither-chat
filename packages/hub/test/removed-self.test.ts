/**
 * An account of yours removed lets go of its own identity (store.ts deleteAccount, releaseGoneSelf): it is no longer
 * you, and another account of yours that still sees it (a member list, a group, a message) sees someone of its own.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-removedself-'));
const path = join(dir, 'hub.sqlite');
const sign = (raw: string | null | undefined) => raw ?? null;
let store = new Store(path, sign);
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const identity = (nativeId: string) => store.one<{ id: string; person_id: string | null }>('SELECT id, person_id FROM identity WHERE native_id = ?', nativeId)!;
const selfPerson = () => store.one<{ id: string }>('SELECT id FROM person WHERE is_self = 1')!.id;
const isPersonSelf = (pid: string | null) => !!pid && !!store.one('SELECT 1 FROM person WHERE id = ? AND is_self = 1', pid);

function own(label: string, nativeId: string) {
  const a = store.createAccount({ network: 'discord', label, color: '#000', adapter: 'discord' });
  store.ingest(a, { t: 'identity', identity: { nativeId, displayName: label, isSelf: true } });
  return a;
}

test('a removed account of yours is not you any more, and is someone of its own where another account sees it', () => {
  const kept = own('Kept', '1001');
  const gone = own('Gone', '1002');
  // The kept account shares a group with the other one, so it still sees it once that account is removed.
  store.ingest(kept, { t: 'conversation', conversation: { nativeId: 'g1', shape: 'group', name: 'Raid', participants: ['1001', '1002', '2001'] } });
  const g = identity('1002');
  expect(g.person_id).toBe(selfPerson());
  expect(store.isSelf(g.id)).toBe(true);
  store.flush();

  store.deleteAccount(gone.id);
  const after = identity('1002');
  expect(store.isSelf(after.id)).toBe(false);
  expect(after.person_id).not.toBeNull();
  expect(isPersonSelf(after.person_id)).toBe(false);
  // The kept account's own identity is still you.
  expect(identity('1001').person_id).toBe(selfPerson());
  // Pages connected now hear of both.
  const out = store.flush();
  const sent = out.find((e) => e.t === 'identity' && e.identity.id === after.id);
  expect(sent && sent.t === 'identity' && sent.identity.personId).toBe(after.person_id);
  expect(out.some((e) => e.t === 'person' && e.person.id === after.person_id)).toBe(true);
  expect(out.some((e) => e.t === 'person' && e.person.id === selfPerson())).toBe(true);
});

test('a removed account seen by none of yours leaves you and is no one', () => {
  own('Stays', '1101');
  const gone = own('Alone', '1102');
  store.deleteAccount(gone.id);
  const after = identity('1102');
  expect(store.isSelf(after.id)).toBe(false);
  expect(after.person_id).toBeNull();
});

test('an identity two of your accounts share stays you when one of them goes', () => {
  const a = own('Twin A', '1201');
  const b = store.createAccount({ network: 'discord', label: 'Twin B', color: '#000', adapter: 'discord' });
  store.ingest(b, { t: 'identity', identity: { nativeId: '1201', displayName: 'Twin B', isSelf: true } });
  store.deleteAccount(a.id);
  const after = identity('1201');
  expect(store.isSelf(after.id)).toBe(true);
  expect(after.person_id).toBe(selfPerson());
});

test('a database from before: an identity left on you by a removed account leaves you when the hub starts', () => {
  const kept = store.one<{ id: string }>(`SELECT id FROM account WHERE label = 'Kept'`)!;
  store.ingest(store.account(kept.id)!, {
    t: 'conversation',
    conversation: { nativeId: 'g2', shape: 'group', name: 'Old', participants: ['1001', '1301'] },
  });
  // What deleteAccount left before: the identity of an account long gone, still on your person.
  const old = identity('1301');
  store.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(selfPerson(), old.id);
  store.db.query(`INSERT INTO identity (id, network, native_id, person_id, updated_at) VALUES ('idn_email_me', 'email', 'me@example.org', ?, 0)`).run(selfPerson());
  // From before the step: it runs once.
  store.db.query(`DELETE FROM meta WHERE key = 'gone_self_released'`).run();
  store.db.close();
  store = new Store(path, sign);
  const after = identity('1301');
  expect(after.person_id).not.toBeNull();
  expect(isPersonSelf(after.person_id)).toBe(false);
  // Your accounts' own identities and your own mail address stay you.
  expect(identity('1001').person_id).toBe(selfPerson());
  expect(identity('1201').person_id).toBe(selfPerson());
  expect(identity('me@example.org').person_id).toBe(selfPerson());
  // Once: put back by hand, it stays.
  store.db.query('UPDATE identity SET person_id = ? WHERE id = ?').run(selfPerson(), after.id);
  store.db.close();
  store = new Store(path, sign);
  expect(identity('1301').person_id).toBe(selfPerson());
});
