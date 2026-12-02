import { afterAll, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { MAX_UPLOAD } from '@dither-chat/protocol';
import { emptyDb } from '../src/syncmodel.ts';
import { changed, flush } from '../src/versions.ts';
import { db, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const M = await import('../src/model.ts');
afterAll(() => flush());

const MB = 1024 * 1024;

test('attachmentLimitFor walks thread -> channel -> category -> guild and respects chosen sender account', () => {
  Object.assign(db, emptyDb());
  const free = { id: 'acc_free', network: 'discord', label: 'free' } as P.AccountView;
  const nitro = { id: 'acc_nitro', network: 'discord', label: 'nitro', uploadLimits: { bytes: 500 * MB, source: 'Nitro' } } as P.AccountView;
  db.accounts.set(free.id, free);
  db.accounts.set(nitro.id, nitro);

  const guild = { id: 'spc_g', network: 'discord', nativeId: 'g', kind: 'community', name: 'Guild', topic: null, icon: null, accountIds: [free.id], nativeMute: null, uploadLimits: { bytes: 50 * MB, source: 'server boost level 2' } } as P.SpaceView;
  const cat = { id: 'spc_cat', network: 'discord', nativeId: 'cat', kind: 'section', name: 'Cat', topic: null, icon: null, accountIds: [free.id], nativeMute: null } as P.SpaceView;
  db.spaces.set(guild.id, guild);
  db.spaces.set(cat.id, cat);
  db.parents.set(cat.id, [{ parentId: guild.id, childKind: 'space', childId: cat.id, position: null }]);

  const chan = { id: 'cnv_ch', network: 'discord', nativeId: 'ch', shape: 'channel', variant: 'text', name: 'general', topic: null, avatar: null, encrypted: false, archived: false, parentId: null, spaceIds: [cat.id], participantIds: [], peerPersonId: null, vantages: [], lastMessage: null, lastMessageAt: null, nativeMute: null } as P.ConversationView;
  const thread = { ...chan, id: 'cnv_th', nativeId: 'th', shape: 'thread', parentId: chan.id, spaceIds: [] } as P.ConversationView;
  const dm = { ...chan, id: 'cnv_dm', nativeId: 'dm', shape: 'direct', spaceIds: [] } as P.ConversationView;
  db.conversations.set(chan.id, chan);
  db.conversations.set(thread.id, thread);
  db.conversations.set(dm.id, dm);
  changed('meta');

  expect(M.attachmentLimitFor(thread, free)).toEqual({ bytes: MAX_UPLOAD, platformBytes: 50 * MB, files: 10, source: 'server boost level 2' });
  expect(M.attachmentLimitFor(dm, free)).toEqual({ bytes: 10 * MB, files: 10 });
  expect(M.attachmentLimitFor(dm, nitro)).toEqual({ bytes: MAX_UPLOAD, platformBytes: 500 * MB, files: 10, source: 'Nitro' });
});
