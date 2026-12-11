/**
 * Multi-step DB transaction atomicity tests for `Store`:
 * injects a deterministic SQLite fault mid-operation via temporary triggers (`RAISE(ABORT, ...)`)
 * and verifies that earlier steps roll back cleanly without leaving partial state.
 */
import { describe, expect, test } from 'bun:test';
import { hubId } from '@dither-chat/protocol/ids';
import { Store } from '../src/store.ts';

function makeStore() {
  const store = new Store(':memory:', (u) => u ?? null);
  const acc = store.createAccount({ id: 'acc_a', network: 'discord', label: 'A', color: '#5CC8FF', adapter: 'demo' });
  store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'self1', displayName: 'Me', handle: 'me' } });
  return { store, acc };
}

describe('Store multi-step transaction atomicity', () => {
  test('splitIdentity rolls back if creating the new person row fails', () => {
    const { store, acc } = makeStore();
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', displayName: 'One' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u2', displayName: 'Two' } });
    const id1 = hubId('idn', 'discord', 'u1');
    const id2 = hubId('idn', 'discord', 'u2');
    const p1 = store.ensurePerson(id1);
    const p2 = store.ensurePerson(id2);
    store.mergePersons(p1, p2);
    store.setPersonPicture(p1, id2);

    store.db.exec(`CREATE TEMP TRIGGER fail_split_person BEFORE INSERT ON person BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.splitIdentity(id2)).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_split_person`);

    // id2 must still belong to p1 and p1's picture_identity_id must still point to id2 (not nulled by earlier step).
    expect(store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id2)?.person_id).toBe(p1);
    expect(store.one<{ picture_identity_id: string | null }>('SELECT picture_identity_id FROM person WHERE id = ?', p1)?.picture_identity_id).toBe(id2);
    store.db.close();
  });

  test('mergePersons rolls back all rewrites if deleting the source person fails', () => {
    const { store, acc } = makeStore();
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', displayName: 'One' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u2', displayName: 'Two' } });
    const id1 = hubId('idn', 'discord', 'u1');
    const id2 = hubId('idn', 'discord', 'u2');
    const p1 = store.ensurePerson(id1);
    const p2 = store.ensurePerson(id2);
    store.setRule('person', p2, 'all');

    store.db.exec(`CREATE TEMP TRIGGER fail_merge_del BEFORE DELETE ON person BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.mergePersons(p1, p2)).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_merge_del`);

    // Source identity, source person, and notify_rule must all remain intact.
    expect(store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id2)?.person_id).toBe(p2);
    expect(store.one<{ id: string }>('SELECT id FROM person WHERE id = ?', p2)?.id).toBe(p2);
    expect(store.rules().some((r) => r.scope === 'person' && r.target === p2 && r.level === 'all')).toBe(true);
    store.db.close();
  });

  test('setRule rolls back deleting the old rule if inserting the replacement fails', () => {
    const { store, acc } = makeStore();
    store.setRule('account', acc.id, 'all');
    expect(store.rules().filter((r) => r.scope === 'account' && r.target === acc.id)).toHaveLength(1);

    store.db.exec(`CREATE TEMP TRIGGER fail_rule_ins BEFORE INSERT ON notify_rule BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.setRule('account', acc.id, 'none')).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_rule_ins`);

    const rules = store.rules().filter((r) => r.scope === 'account' && r.target === acc.id);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.level).toBe('all');
    store.db.close();
  });

  test('deleteAccount rolls back DB rows and restores selfIdentities if orphan conversation deletion fails', () => {
    const { store, acc } = makeStore();
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c1', shape: 'channel', name: 'general' } });
    store.ingest(acc, { t: 'message', message: { nativeId: 'm1', conversation: 'c1', author: 'u1', ts: 1_760_000_000_000, kind: 'text', body: 'hi' } });
    const selfId = hubId('idn', 'discord', 'self1');
    const convId = hubId('cnv', 'discord', 'c1');
    expect(store.isSelf(selfId)).toBe(true);

    store.db.exec(`CREATE TEMP TRIGGER fail_conv_del BEFORE DELETE ON conversation BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.deleteAccount(acc.id)).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_conv_del`);

    // Account, vantage, conversation, message, and in-memory selfIdentities must ALL remain intact.
    expect(store.account(acc.id)).not.toBeNull();
    expect(store.one('SELECT id FROM conversation WHERE id = ?', convId)).not.toBeNull();
    expect(store.one('SELECT COUNT(*) AS n FROM message WHERE conversation_id = ?', convId)).toEqual({ n: 1 });
    expect(store.one('SELECT COUNT(*) AS n FROM vantage WHERE account_id = ?', acc.id)).toEqual({ n: 1 });
    expect(store.isSelf(selfId)).toBe(true);
    store.db.close();
  });

  test('eraseKept(changes) rolls back identity status and pin deletions if change_log delete fails', () => {
    const { store, acc } = makeStore();
    store.setRetention({ ...store.retention(), adversarial: true, changes: true, statuses: true });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c1', shape: 'channel', name: 'general' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', displayName: 'One' } });
    store.ingest(acc, { t: 'message', message: { nativeId: 'm1', conversation: 'c1', author: 'u1', ts: 1_760_000_000_000, kind: 'text', body: 'hi' } });
    const iid = hubId('idn', 'discord', 'u1');
    const mid = hubId('msg', 'discord', 'm1');
    store.setStatus(iid, { text: 'busy' }, acc.id, 1000);
    store.setStatus(iid, { text: 'away' }, acc.id, 2000);
    store.messageEvent(mid, 'pin', null, iid, acc.id, 2500);

    store.db.exec(`CREATE TEMP TRIGGER fail_changelog_del BEFORE DELETE ON change_log BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.eraseKept('changes')).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_changelog_del`);

    // Neither identity.status nor pin message_event nor change_log should be erased.
    expect(store.one<{ status: string | null }>('SELECT status FROM identity WHERE id = ?', iid)?.status).toContain('away');
    expect(store.one('SELECT COUNT(*) AS n FROM message_event WHERE message_id = ? AND kind = ?', mid, 'pin')).toEqual({ n: 1 });
    expect((store.one<{ n: number }>('SELECT COUNT(*) AS n FROM change_log')?.n ?? 0)).toBeGreaterThanOrEqual(1);
    store.db.close();
  });

  test('setRetention rolls back retention value and revision counters if writing retention_log fails', () => {
    const { store } = makeStore();
    const before = store.retention();
    const revBefore = store.personMergeRev;

    store.db.exec(
      `CREATE TEMP TRIGGER fail_ret_log BEFORE INSERT ON meta WHEN NEW.key = 'retention_log' BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`,
    );
    expect(() => store.setRetention({ ...before, adversarial: !before.adversarial }, 'test')).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_ret_log`);

    expect(store.retention().adversarial).toBe(before.adversarial);
    expect(store.personMergeRev).toBe(revBefore);
    store.db.close();
  });

  test('setRetention compares against stored JSON so undefined keys do not override defaults or log false changes', () => {
    const { store } = makeStore();
    const before = store.retention();
    store.setRetention({ ...before, voice: undefined, profiles: undefined } as unknown as typeof before, 'test');
    expect(store.retention().voice).toBe(before.voice);
    expect(store.retention().profiles).toBe(before.profiles);
    expect(store.retentionLog()).toEqual([]);
    store.db.close();
  });

  test('restoreMergeSnapshot rolls back recreated persons if updating identities fails', () => {
    const { store, acc } = makeStore();
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u1', displayName: 'One' } });
    store.ingest(acc, { t: 'identity', identity: { nativeId: 'u2', displayName: 'Two' } });
    const id1 = hubId('idn', 'discord', 'u1');
    const id2 = hubId('idn', 'discord', 'u2');
    const p1 = store.ensurePerson(id1);
    const p2 = store.ensurePerson(id2);
    const snap = store.snapshotPersonsForMerge([p1, p2]);
    store.mergePersons(p1, p2);
    expect(store.one('SELECT id FROM person WHERE id = ?', p2)).toBeNull();

    store.db.exec(`CREATE TEMP TRIGGER fail_restore_id BEFORE UPDATE ON identity BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`);
    expect(() => store.restoreMergeSnapshot(snap, [], [p1])).toThrow('injected fault');
    store.db.exec(`DROP TRIGGER temp.fail_restore_id`);

    // Recreating p2 must have been rolled back.
    expect(store.one('SELECT id FROM person WHERE id = ?', p2)).toBeNull();
    expect(store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id2)?.person_id).toBe(p1);
    store.db.close();
  });
});
