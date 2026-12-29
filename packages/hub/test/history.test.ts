/**
 * What the hub keeps of what changes and what the networks take back (docs/history.md): names, descriptions and
 * members as they change; earlier versions of edited messages; deleted and disappeared messages kept or emptied, by
 * source; and forgetting what was kept.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DEFAULT_RETENTION } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { previewText, Store, type AccountRow } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-history-'));
let store: Store;
let sig: AccountRow;
let dc: AccountRow;
let n = 0;

const conv = (acc: AccountRow, f: Partial<P.ConversationFact> & { nativeId: string }) => store.ingest(acc, { t: 'conversation', conversation: { shape: 'group', ...f } });
const say = (acc: AccountRow, conversation: string, body: string, author = 'ann', nativeId = `m${++n}`) => {
  store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, ts: 1_000_000 + n, body }, live: true });
  return hubId('msg', acc.network, nativeId);
};
const changes = (kind: P.ChangeView['target']['kind'], acc: AccountRow, native: string) => store.changes([{ kind, id: hubId(kind === 'conversation' ? 'cnv' : kind === 'space' ? 'spc' : 'idn', acc.network, native) }]);
/** Everything on, adversarial features too; the tests at the end check what the defaults leave out. */
const ADV: P.RetentionSettings = { ...DEFAULT_RETENTION, adversarial: true, deleted: true, disappearing: true, statuses: true };
const msg = (id: string) => store.messageViews([store.one<Record<string, any>>('SELECT * FROM message WHERE id = ?', id)!])[0];

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
  sig = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
  dc = store.createAccount({ network: 'discord', label: 'd', color: '#111', adapter: 'discord' });
  store.ingest(sig, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me', isSelf: true } });
  store.ingest(dc, { t: 'status', status: 'online', self: { nativeId: 'dme', displayName: 'Me', isSelf: true } });
  for (const a of ['ann', 'bob', 'cy']) store.ingest(sig, { t: 'identity', identity: { nativeId: a, displayName: a.toUpperCase() } });
  store.ingest(dc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann' } });
  store.setRetention(ADV);
});
afterAll(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('changes', () => {
  test('a group renamed, its description set and changed; filling in a conversation first seen from a message is not a change', () => {
    say(sig, 'g1', 'hi');
    conv(sig, { nativeId: 'g1', name: 'Climbing', participants: ['me', 'ann', 'bob'] });
    expect(changes('conversation', sig, 'g1')).toEqual([]);
    conv(sig, { nativeId: 'g1', name: 'Climbing crew', topic: 'Tuesdays', participants: ['me', 'ann', 'bob'] });
    conv(sig, { nativeId: 'g1', name: 'Climbing crew', topic: 'Tuesdays and Thursdays', participants: ['me', 'ann', 'bob'] });
    const c = changes('conversation', sig, 'g1');
    expect(c.map((x) => [x.field, x.old, x.new])).toEqual([
      ['topic', 'Tuesdays', 'Tuesdays and Thursdays'],
      ['topic', null, 'Tuesdays'],
      ['name', 'Climbing', 'Climbing crew'],
    ]);
  });

  test('who joined and who left a group', () => {
    conv(sig, { nativeId: 'g1', name: 'Climbing crew', participants: ['me', 'ann', 'cy'] });
    const m = changes('conversation', sig, 'g1').filter((x) => x.field === 'member');
    const id = (x: string) => hubId('idn', 'signal', x);
    expect(m.map((x) => [x.old, x.new, x.identityId])).toEqual(expect.arrayContaining([[null, id('cy'), id('cy')], [id('bob'), null, id('bob')]]));
  });

  test('a name that flips back within a day cancels out', () => {
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Annie' } });
    expect(changes('identity', dc, 'ann').map((x) => [x.field, x.old, x.new])).toEqual([['displayName', 'Ann', 'Annie']]);
    store.ingest(dc, { t: 'identity', identity: { nativeId: 'ann', displayName: 'Ann' } });
    expect(changes('identity', dc, 'ann')).toEqual([]);
  });

  test('nothing when changes are not kept', () => {
    store.setRetention({ ...ADV, changes: false });
    conv(sig, { nativeId: 'g1', name: 'Crew' });
    expect(changes('conversation', sig, 'g1')[0].new).not.toBe('Crew');
    store.setRetention(ADV);
  });
});

describe('edits', () => {
  test('each earlier version, oldest first, then how it reads now', () => {
    say(sig, 'g1', 'see you at 6', 'ann', 'e1');
    store.ingest(sig, { t: 'message', message: { nativeId: 'e1', conversation: 'g1', author: 'ann', ts: 1, editedTs: 2000, body: 'see you at 7' } });
    store.ingest(sig, { t: 'message', message: { nativeId: 'e1', conversation: 'g1', author: 'ann', ts: 1, editedTs: 3000, body: 'see you at 7:30' } });
    const id = hubId('msg', 'signal', 'e1');
    expect(store.messageHistory(id)!.versions.map((v) => v.body)).toEqual(['see you at 6', 'see you at 7', 'see you at 7:30']);
    expect(msg(id).edits).toBe(2);
    // The version before, and up to the last four replaced bodies oldest first, for marking multi-edits in the chat.
    expect(msg(id).prevBody).toBe('see you at 7');
    expect(msg(id).prevBodies).toEqual(['see you at 6', 'see you at 7']);
  });

  test('not kept where edits are off for the source', () => {
    store.setRetention({ ...ADV, sources: { signal: { edits: false } } });
    say(sig, 'g1', 'one', 'ann', 'e2');
    store.ingest(sig, { t: 'message', message: { nativeId: 'e2', conversation: 'g1', author: 'ann', ts: 1, editedTs: 2, body: 'two' } });
    expect(msg(hubId('msg', 'signal', 'e2')).edits).toBeUndefined();
    expect(msg(hubId('msg', 'signal', 'e2')).prevBody).toBeUndefined();
    store.setRetention(ADV);
  });

  test('a system line or a sticker worded anew by its extractor is not an edit', () => {
    const put = (nativeId: string, kind: P.MessageKind, body: string, attachments?: P.AttachmentFact[]) =>
      store.ingest(dc, { t: 'message', message: { nativeId, conversation: 'c1', author: 'ann', ts: 5, kind, body, attachments } });
    put('s1', 'system', '(unsupported message type 67)');
    put('s1', 'system', 'Ann accepted your friend request.');
    expect(msg(hubId('msg', 'discord', 's1')).edits).toBeUndefined();
    expect(msg(hubId('msg', 'discord', 's1')).body).toBe('Ann accepted your friend request.');
    // A sticker named in words by an older extractor, then shown as itself.
    put('s2', 'text', '[sticker: Wave]');
    put('s2', 'sticker', '', [{ nativeId: 'sticker:7', kind: 'image', mime: 'image/png', name: 'Wave', width: 160, height: 160, url: 'https://cdn.discordapp.com/stickers/7.png' }]);
    const m = msg(hubId('msg', 'discord', 's2'));
    expect(m.edits).toBeUndefined();
    expect([m.kind, m.body, m.attachments.map((a) => a.name)]).toEqual(['sticker', '', ['Wave']]);
    expect(previewText(m.body, m.kind)).toBe('Sticker');
  });
});

describe('deleted and disappeared messages', () => {
  test('a deleted message keeps its words, and says how it went', () => {
    const prev = say(sig, 'g1', 'still here');
    const id = say(sig, 'g1', 'oops, wrong chat');
    const cid = hubId('cnv', 'signal', 'g1');
    expect(store.conversationView(cid)?.lastMessage?.id).toBe(id);
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}` });
    const m = msg(id);
    expect(m.deleted).toBe(true);
    expect(m.body).toBe('oops, wrong chat');
    expect(m.gone).toMatchObject({ how: 'deleted', kept: true });
    // Deleting the newest message rewinds the conversation's latest message to the previous non-deleted one.
    expect(store.conversationView(cid)?.lastMessage?.id).toBe(prev);
    // The network sending it again, emptied, keeps what was kept and does not advance last_message_at back.
    store.ingest(sig, { t: 'message', message: { nativeId: `m${n}`, conversation: 'g1', author: 'ann', ts: 9_999_999, body: '' } });
    expect(msg(id).body).toBe('oops, wrong chat');
    expect(store.conversationView(cid)?.lastMessage?.id).toBe(prev);
  });

  test('a message whose timer ran out is kept as disappeared', () => {
    const id = say(sig, 'g1', 'this disappears');
    const cid = hubId('cnv', 'signal', 'g1');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}`, reason: 'expired' });
    expect(msg(id).gone).toMatchObject({ how: 'disappeared', kept: true });
    expect(msg(id).body).toBe('this disappears');
    expect(store.conversationView(cid)?.lastMessage).toMatchObject({ id, text: 'Message disappeared' });
  });

  test('importing a deleted message does not leave it as the conversation’s latest message', () => {
    const cid = hubId('cnv', 'signal', 'g-imp-del');
    store.importBatch(
      sig,
      {
        conversation: { nativeId: 'g-imp-del', shape: 'direct', participants: ['me', 'ann'] },
        identities: [],
        messages: [
          { nativeId: 'imp-1', conversation: 'g-imp-del', author: 'ann', ts: 5000, body: 'real message' },
          { nativeId: 'imp-2', conversation: 'g-imp-del', author: 'ann', ts: 9000, body: 'deleted later', gone: { how: 'deleted', at: 9500 } },
        ],
      },
      { sourceSha: 'sha-del', runId: 'run-del', dryRun: false, archiveNew: false, first: true },
    );
    expect(store.conversationView(cid)).toMatchObject({
      lastMessageAt: 5000,
      lastMessage: { id: hubId('msg', 'signal', 'imp-1'), text: 'real message' },
    });
  });

  test('what you delete yourself is not kept', () => {
    const id = say(sig, 'g1', 'mine', 'me');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}` });
    expect(msg(id).body).toBe('');
    expect(msg(id).gone).toMatchObject({ how: 'deleted', kept: false });
  });

  test('a source set not to keep them empties them, as before; an account overrides its network', () => {
    store.setRetention({ ...ADV, sources: { discord: { deleted: false }, [sig.id]: { disappearing: false } } });
    const a = say(dc, 'c1', 'gone for good');
    store.ingest(dc, { t: 'delete', conversation: 'c1', nativeId: `m${n}` });
    expect(msg(a).body).toBe('');
    const b = say(sig, 'g1', 'timer');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}`, reason: 'expired' });
    expect(msg(b).body).toBe('');
    const c = say(sig, 'g1', 'still kept');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}` });
    expect(msg(c).body).toBe('still kept');
    store.setRetention(ADV);
  });

  test('forgetting what was kept, and what is left to forget', () => {
    expect(store.keptKinds()).toMatchObject({ deleted: true, disappeared: true, edits: true, presence: false, members: false });
    // Hidden, what was kept from before is still there to forget.
    store.setRetention({ ...ADV, adversarial: false });
    expect(store.keptKinds()).toMatchObject({ deleted: true, disappeared: true });
    store.setRetention(ADV);
    expect(store.eraseKept('deleted')).toBeGreaterThan(0);
    expect(store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM message WHERE gone_how = 'deleted' AND body != ''`)!.n).toBe(0);
    expect(store.one<{ n: number }>(`SELECT COUNT(*) AS n FROM message WHERE gone_how = 'disappeared' AND body != ''`)!.n).toBe(1);
    expect(store.keptKinds()).toMatchObject({ deleted: false, disappeared: true });
    expect(store.eraseKept('edits')).toBe(2);
    expect(store.keptKinds().edits).toBe(false);
    expect(store.messageHistory(hubId('msg', 'signal', 'e1'))!.versions.length).toBe(1);
  });
});

describe('pins, roles, statuses, receipts, reactions taken back', () => {
  test('a pin and an unpin, by whom; the message says whether it is pinned now', () => {
    const id = say(sig, 'g1', 'gym opens at 7');
    store.ingest(sig, { t: 'pin', conversation: 'g1', message: `m${n}`, pinned: true, by: 'bob', ts: 5000 });
    expect(msg(id).pinned).toBe(true);
    expect(msg(id).events).toBe(1);
    store.ingest(sig, { t: 'pin', conversation: 'g1', message: `m${n}`, pinned: false, by: 'ann', ts: 6000 });
    expect(msg(id).pinned).toBeUndefined();
    expect(msg(id).unpinnedAt).toBe(6000);
    const h = store.messageHistory(id)!;
    expect(h.events.map((e) => [e.kind, e.actorId])).toEqual([
      ['pin', hubId('idn', 'signal', 'bob')],
      ['unpin', hubId('idn', 'signal', 'ann')],
    ]);
    expect(h.identities.map((i) => i.displayName).sort()).toEqual(['ANN', 'BOB']);
  });

  test('a quick re-pin and unpin are ordered even in the same millisecond', () => {
    const id = say(sig, 'g1', 'Check the list');
    for (const pinned of [true, false, true, false]) {
      store.ingest(sig, { t: 'pin', conversation: 'g1', message: `m${n}`, pinned, ts: 7000 });
      expect(!!msg(id).pinned).toBe(pinned);
      expect(msg(id).unpinnedAt).toBe(pinned ? undefined : 7000);
    }
  });

  test('pin echoes and out-of-order replays do not duplicate history or hide a real re-pin', () => {
    const id = say(sig, 'g1', 'Agenda');
    const pin = (ts: number, pinned: boolean) => store.ingest(sig, { t: 'pin', conversation: 'g1', message: `m${n}`, pinned, ts });
    pin(1000, true);
    pin(1002, true);
    pin(2000, false);
    pin(2003, false);
    pin(1000, true);
    expect(msg(id).events).toBe(2);
    expect(store.messageHistory(id)!.events.map(e => e.at)).toEqual([1000, 2000]);
    expect(msg(id).unpinnedAt).toBe(2003);
    // A delayed state between the original report and its echo is older
    // than the latest observation, even when the echo shares a history row.
    pin(2001, true);
    expect(msg(id).unpinnedAt).toBe(2003);
    expect(msg(id).pinned).toBeUndefined();
    pin(3000, true);
    pin(2000, false);
    expect(msg(id).pinned).toBe(true);
    expect(msg(id).events).toBe(4);
  });

  test('history sent again (a phone re-syncing) counts once', () => {
    const id = say(sig, 'g1', 'repeat me');
    const pin = () => store.ingest(sig, { t: 'pin', conversation: 'g1', message: `m${n}`, pinned: true, by: 'bob', ts: 777_000 });
    pin();
    pin();
    expect(store.messageHistory(id)!.events.length).toBe(1);
    const role = () => store.ingest(sig, { t: 'role', target: { kind: 'conversation', nativeId: 'g7' }, member: 'cy', role: 'Admin', given: true, ts: 888_000 });
    conv(sig, { nativeId: 'g7', name: 'Seven' });
    role();
    role();
    expect(changes('conversation', sig, 'g7').filter((c) => c.field === 'role').length).toBe(1);
  });

  test('a role given and taken, with whose it is', () => {
    store.ingest(sig, { t: 'role', target: { kind: 'conversation', nativeId: 'g1' }, member: 'cy', role: 'Admin', given: true, by: 'ann' });
    store.ingest(sig, { t: 'role', target: { kind: 'conversation', nativeId: 'g1' }, member: 'cy', role: 'Admin', given: false });
    const r = changes('conversation', sig, 'g1').filter((c) => c.field === 'role');
    const cy = hubId('idn', 'signal', 'cy');
    expect(r.map((c) => [c.old, c.new, c.identityId])).toEqual([
      [{ identityId: cy, role: 'Admin' }, null, cy],
      [null, { identityId: cy, role: 'Admin' }, cy],
    ]);
    expect(r[1].actorId).toBe(hubId('idn', 'signal', 'ann'));
  });

  test('a status: the first is where history starts; each change after, typed', () => {
    store.ingest(dc, { t: 'customStatus', who: 'ann', text: 'at the crag', emoji: '🧗' });
    expect(changes('identity', dc, 'ann').filter((c) => c.field === 'status')).toEqual([]);
    store.ingest(dc, { t: 'customStatus', who: 'ann', text: 'at the crag', emoji: '🧗' });
    store.ingest(dc, { t: 'customStatus', who: 'ann' });
    store.ingest(dc, { t: 'customStatus', who: 'ann', text: 'back' });
    const s = changes('identity', dc, 'ann').filter((c) => c.field === 'status');
    expect(s.map((c) => [c.old, c.new])).toEqual([
      [null, { text: 'back' }],
      [{ text: 'at the crag', emoji: '🧗' }, null],
    ]);
    expect(store.identitiesByIds([hubId('idn', 'discord', 'ann')])[0].status).toMatchObject({ text: 'back' });
  });

  test('receipts on your own messages; Matrix read up to counts the earlier ones', () => {
    const mine = say(sig, 'g1', 'leaving now', 'me');
    store.ingest(sig, { t: 'receipt', conversation: 'g1', messages: [`m${n}`], who: 'ann', state: 'delivered', ts: 100 });
    store.ingest(sig, { t: 'receipt', conversation: 'g1', messages: [`m${n}`], who: 'ann', state: 'read', ts: 200 });
    store.ingest(sig, { t: 'receipt', conversation: 'g1', messages: [`m${n}`], who: 'bob', state: 'read', ts: 300 });
    expect(msg(mine).receipts).toEqual({ delivered: 1, read: 2, played: 0, latest: { identityId: hubId('idn', 'signal', 'bob'), state: 'read', at: 300 } });
    // Theirs are not kept.
    const theirs = say(sig, 'g1', 'ok');
    store.ingest(sig, { t: 'receipt', conversation: 'g1', messages: [`m${n}`], who: 'bob', state: 'read', ts: 400 });
    expect(msg(theirs).receipts).toBeUndefined();

    const mx = store.createAccount({ network: 'matrix', label: 'm', color: '#222', adapter: 'matrix' });
    store.ingest(mx, { t: 'status', status: 'online', self: { nativeId: '@me:x', displayName: 'Me', isSelf: true } });
    const a = say(mx, '!r:x', 'one', '@me:x');
    const b = say(mx, '!r:x', 'two', '@me:x');
    store.ingest(mx, { t: 'receipt', conversation: '!r:x', messages: [`m${n}`], who: '@kai:x', state: 'read', ts: 900 });
    expect([msg(a).receipts?.read, msg(b).receipts?.read]).toEqual([1, 1]);
  });

  test('a reaction taken back is kept, a moderator clearing them too; your own are not', () => {
    const id = say(dc, 'c1', 'nice');
    const react = (author: string, remove = false) => store.ingest(dc, { t: 'reaction', conversation: 'c1', message: `m${n}`, author, key: '👍', remove });
    react('ann');
    react('ann', true);
    react('dme');
    react('dme', true);
    react('ann');
    store.ingest(dc, { t: 'reactionsCleared', conversation: 'c1', message: `m${n}` });
    const ev = store.messageHistory(id)!.events;
    // Discord gives no times: each is when the hub heard, and says when the reaction had been added.
    expect(ev.map((e) => [e.kind, e.data, e.seen])).toEqual([
      ['unreact', { key: '👍', style: 'normal', added: expect.any(Number), addedSeen: true }, true],
      ['unreact', { key: '👍', style: 'normal', cleared: true, added: expect.any(Number), addedSeen: true }, true],
    ]);
  });

  test('a message gone from the hub takes its history with it', () => {
    const id = say(sig, 'g9', 'x', 'me');
    const cid = hubId('cnv', 'signal', 'g9');
    store.ingest(sig, { t: 'receipt', conversation: 'g9', messages: [`m${n}`], who: 'ann', state: 'read', ts: 1 });
    store.ingest(sig, { t: 'pin', conversation: 'g9', message: `m${n}`, pinned: true });
    // Passive leave freezes a conversation that has stored messages so history stays readable.
    store.ingest(sig, { t: 'leave', kind: 'conversation', nativeId: 'g9' });
    expect(store.placeArchive('conversation', cid)).not.toBeNull();
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM receipt WHERE message_id = ?', id)!.n).toBe(1);
    // Purging the frozen archive removes the conversation, its messages and their receipts/events.
    expect(store.purgeArchive('conversation', cid)).toBe(true);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM receipt WHERE message_id = ?', id)!.n).toBe(0);
    expect(store.one<{ n: number }>('SELECT COUNT(*) AS n FROM message_event WHERE message_id = ?', id)!.n).toBe(0);
  });
});

test('the first change log comes across: values as JSON, edits into message events', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-log-v1-'));
  try {
    const path = join(d2, 'hub.sqlite');
    const s1 = new Store(path, (raw) => raw ?? null);
    const acc = s1.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
    s1.ingest(acc, { t: 'message', message: { nativeId: 'x', conversation: 'g', author: 'a', ts: 1, body: 'now' } });
    const mid = hubId('msg', 'signal', 'x');
    s1.db.exec(`DROP TABLE change_log; DROP TABLE message_event; CREATE TABLE change_log (id INTEGER PRIMARY KEY,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('conversation', 'space', 'identity', 'message')), target_id TEXT NOT NULL,
      field TEXT NOT NULL, old TEXT, new TEXT, at INTEGER NOT NULL, account_id TEXT);
      CREATE INDEX change_log_target ON change_log(target_kind, target_id, at);`);
    s1.db.query(`INSERT INTO change_log (target_kind, target_id, field, old, new, at) VALUES ('conversation', 'cnv_g', 'disappearing', '0', '604800', 5), ('message', ?, 'body', 'before', 'now', 6)`).run(mid);
    s1.db.close();
    const s2 = new Store(path, (raw) => raw ?? null);
    expect(s2.changes([{ kind: 'conversation', id: 'cnv_g' }]).map((c) => [c.old, c.new])).toEqual([['0', '604800']]);
    expect(s2.messageHistory(mid)!.versions.map((v) => v.body)).toEqual(['before', 'now']);
    expect(s2.one(`SELECT name FROM sqlite_master WHERE name = 'change_log_v1'`)).toBeNull();
    s2.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

describe('adversarial features', () => {
  test('off by default: deleted and disappeared messages are emptied, statuses not logged', () => {
    store.setRetention({ ...DEFAULT_RETENTION, statuses: true });
    const a = say(sig, 'g1', 'deleted, not kept');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}` });
    expect(store.one<{ body: string }>('SELECT body FROM message WHERE id = ?', a)!.body).toBe('');
    const b = say(sig, 'g1', 'disappeared, not kept');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}`, reason: 'expired' });
    expect(msg(b).gone).toMatchObject({ how: 'disappeared', kept: false });
    store.ingest(dc, { t: 'customStatus', who: 'ann', text: 'unlogged' });
    expect(changes('identity', dc, 'ann').filter((c) => c.field === 'status')).toEqual([]);
    // The current status is still known.
    expect(store.identitiesByIds([hubId('idn', 'discord', 'ann')])[0].status).toMatchObject({ text: 'unlogged' });
    store.setRetention(ADV);
  });

  test('hidden with their switches on, deleted and disappeared messages go on being kept, out of sight', () => {
    store.setRetention({ ...ADV, adversarial: false });
    const a = say(sig, 'g1', 'kept while hidden');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}`, reason: 'expired' });
    expect(store.one<{ body: string }>('SELECT body FROM message WHERE id = ?', a)!.body).toBe('kept while hidden');
    expect(msg(a)).toMatchObject({ body: '', gone: { how: 'disappeared', kept: false } });
    store.setRetention(ADV);
    expect(msg(a)).toMatchObject({ body: 'kept while hidden', gone: { how: 'disappeared', kept: true } });
  });

  test('settings from before: a collapsed line is shown now; every change is logged with who made it', () => {
    store.setRetention({ ...ADV, show: 'collapsed' as any }, 'a phone');
    expect(store.retention()).toMatchObject({ show: 'shown', showIn: {} });
    store.setRetention({ ...ADV, show: 'hidden' }, 'a laptop');
    const last = store.retentionLog().at(-1)!;
    expect(last).toMatchObject({ by: 'a laptop', changed: { show: ['shown', 'hidden'] } });
    store.setRetention(ADV);
  });

  test('hidden again, what was kept is out of sight until they are shown', () => {
    const id = say(sig, 'g1', 'kept while shown');
    store.ingest(sig, { t: 'delete', conversation: 'g1', nativeId: `m${n}` });
    store.ingest(dc, { t: 'customStatus', who: 'ann', text: 'logged' });
    expect(changes('identity', dc, 'ann').some((c) => c.field === 'status')).toBe(true);
    store.setRetention({ ...ADV, adversarial: false });
    expect(msg(id)).toMatchObject({ body: '', gone: { kept: false } });
    expect(changes('identity', dc, 'ann').some((c) => c.field === 'status')).toBe(false);
    store.setRetention(ADV);
    expect(msg(id).body).toBe('kept while shown');
    expect(store.eraseKept('statuses')).toBeGreaterThan(0);
    expect(changes('identity', dc, 'ann').some((c) => c.field === 'status')).toBe(false);
  });

  const presence = () => changes('identity', dc, 'bob').filter((c) => c.field === 'presence');
  const heard = (state: P.PresenceView['state'], ts: number, devices?: P.PresenceView['devices'], acc = dc) => store.ingest(acc, { t: 'presence', who: 'bob', state, devices, ts });

  test('presence is kept only with adversarial features shown and presence on', () => {
    store.setRetention({ ...DEFAULT_RETENTION, presence: true });
    heard('online', 1000);
    store.setRetention({ ...ADV, presence: false });
    heard('idle', 2000);
    expect(store.one('SELECT COUNT(*) AS n FROM change_log WHERE field = ?', 'presence')).toEqual({ n: 0 });
  });

  test('what a system message brought: the chat changes around it, each with the nearest line, on any network', () => {
    conv(sig, { nativeId: 'g9', name: 'Board games', participants: ['me', 'ann'] });
    const id = hubId('cnv', 'signal', 'g9');
    const line = (nativeId: string, ts: number, kind: P.MessageFact['kind'] = 'system') => {
      store.ingest(sig, { t: 'message', message: { nativeId, conversation: 'g9', author: 'ann', ts, kind, body: 'ANN updated the group.' }, live: true });
      return hubId('msg', 'signal', nativeId);
    };
    const T = 50_000_000;
    const first = line('sys1', T);
    line('chat1', T + 10_000, 'text');
    const second = line('sys2', T + 60_000);
    const ann = hubId('idn', 'signal', 'ann');
    store.logChange('conversation', id, 'name', 'Board games', 'Board game night', sig.id, T - 2_000); // the change came first
    store.logChange('conversation', id, 'avatar', null, 'file:///pic-1', sig.id, T + 500); // Signal reads the group again
    store.logChange('conversation', id, 'member', null, ann, sig.id, T + 56_000); // just before the second line: the second's
    const third = line('sys3', T + 63_000);
    store.logChange('conversation', id, 'name', 'Board game night', 'Games', sig.id, T + 62_900); // the third's, not the second's
    store.logChange('conversation', id, 'topic', null, 'Fridays', sig.id, T + 61_000);
    store.logChange('conversation', id, 'topic', 'Fridays', 'Fridays at 7', sig.id, T + 200_000); // long after: no line's
    store.logChange('conversation', id, 'name', 'x', 'y', sig.id, T - 60_000); // long before
    expect(store.messageChanges(first)!.map((c) => c.field)).toEqual(['avatar', 'name']);
    expect(store.messageChanges(second)!.map((c) => [c.field, c.new])).toEqual([
      ['topic', 'Fridays'],
      ['member', ann],
    ]);
    expect(store.messageChanges(third)!.map((c) => [c.field, c.new])).toEqual([['name', 'Games']]);
    expect(store.messageChanges(hubId('msg', 'signal', 'chat1'))).toEqual([]);
    expect(store.messageChanges('msg_nope')).toBeNull();
  });

  test('presence over time: the first heard, then each change; the same again, or from another account, is nothing new', () => {
    store.setRetention({ ...ADV, presence: true });
    const dc2 = store.createAccount({ network: 'discord', label: 'd2', color: '#222', adapter: 'discord' });
    heard('online', 1000, ['web', 'desktop', 'desktop']);
    heard('online', 1100, ['desktop', 'web'], dc2);
    heard('idle', 2000, ['desktop']);
    heard('idle', 2100, ['desktop'], dc2);
    heard('offline', 3000, ['mobile']);
    expect(presence().map((c) => [c.old, c.new, c.at])).toEqual([
      [{ state: 'idle', devices: ['desktop'] }, { state: 'offline' }, 3000],
      [{ state: 'online', devices: ['desktop', 'web'] }, { state: 'idle', devices: ['desktop'] }, 2000],
      [null, { state: 'online', devices: ['desktop', 'web'] }, 1000],
    ]);
    // Only some fields, or all but some.
    const bob = [{ kind: 'identity' as const, id: hubId('idn', 'discord', 'bob') }];
    expect(store.changes(bob, 100, { fields: ['presence'] }).length).toBe(3);
    expect(store.changes(bob, 100, { except: ['presence'] }).some((c) => c.field === 'presence')).toBe(false);
    // Only a span of time, both ends kept: what a system message brought.
    expect(store.changes(bob, 100, { from: 2000, to: 3000 }).map((c) => c.at)).toEqual([3000, 2000]);
    expect(store.changes(bob, 100, { from: 2001 }).map((c) => c.at)).toEqual([3000]);
    expect(store.changes(bob, 100, { to: 1999 }).map((c) => c.at)).toEqual([1000]);
    // Hidden, then forgotten.
    store.setRetention({ ...ADV, presence: true, adversarial: false });
    expect(presence()).toEqual([]);
    store.setRetention({ ...ADV, presence: true });
    expect(store.keptKinds().presence).toBe(true);
    expect(store.eraseKept('presence')).toBe(3);
    expect(presence()).toEqual([]);
    expect(store.keptKinds().presence).toBe(false);
    store.setRetention(ADV);
  });

  test('prevBody returns the newest replaced body even when edits share a timestamp', () => {
    say(dc, 'g1', 'v0', 'ann', 'e-tie');
    store.ingest(dc, { t: 'message', message: { nativeId: 'e-tie', conversation: 'g1', author: 'ann', ts: 1, editedTs: 5000, body: 'v1' } });
    store.ingest(dc, { t: 'message', message: { nativeId: 'e-tie', conversation: 'g1', author: 'ann', ts: 1, editedTs: 5000, body: 'v2' } });
    const id = hubId('msg', 'discord', 'e-tie');
    expect(msg(id).edits).toBe(2);
    expect(msg(id).prevBody).toBe('v1');
    expect(msg(id).prevBodies).toEqual(['v0', 'v1']);
  });

  test('prevBodies is omitted for a single edit and capped to the last four replaced bodies oldest first', () => {
    say(sig, 'g1', 'v0', 'ann', 'e-cap');
    store.ingest(sig, { t: 'message', message: { nativeId: 'e-cap', conversation: 'g1', author: 'ann', ts: 1, editedTs: 1000, body: 'v1' } });
    const id = hubId('msg', 'signal', 'e-cap');
    expect(msg(id).prevBody).toBe('v0');
    expect(msg(id).prevBodies).toBeUndefined();
    for (let i = 2; i <= 5; i++) {
      store.ingest(sig, { t: 'message', message: { nativeId: 'e-cap', conversation: 'g1', author: 'ann', ts: 1, editedTs: i * 1000, body: `v${i}` } });
    }
    expect(msg(id).edits).toBe(5);
    expect(msg(id).prevBody).toBe('v4');
    expect(msg(id).prevBodies).toEqual(['v1', 'v2', 'v3', 'v4']);
  });
});
