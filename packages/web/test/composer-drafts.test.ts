import { afterEach, describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import {
  allDraftFiles,
  clearAllDrafts,
  draftFilesRev,
  draftRepliesRev,
  getDraftFiles,
  getDraftReplyId,
  latestEditableMessage,
  migrateDraftFiles,
  refusedNotice,
  resolveDraftReply,
  revalidateDraftFiles,
  setDraftFiles,
  setDraftReply,
  type Attached,
} from '../src/composerDrafts.ts';
import type { UploadJob } from '../src/upload.ts';

const MB = 1024 * 1024;

function fakeFile(name: string, size: number, type = 'application/octet-stream'): File {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
}

function fakeJob() {
  let cancelled = 0;
  const job = {
    cancel: () => {
      cancelled++;
    },
  } as unknown as UploadJob;
  return { job, cancelled: () => cancelled };
}

function fakeMsg(overrides: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id: 'msg_1',
    conversationId: 'cnv_a',
    network: 'discord',
    nativeId: '1',
    authorId: 'id_me',
    ts: 1000,
    editedTs: null,
    kind: 'text',
    body: 'hello',
    attachments: [],
    embeds: [],
    reactions: [],
    replyToId: null,
    threadId: null,
    deleted: false,
    pinned: false,
    mentionsSelf: false,
    seenVia: ['acc_1'],
    ...overrides,
  };
}

afterEach(() => clearAllDrafts());

describe('draft attachments store and route migration', () => {
  test('persists attachments per place independently and bumps revision', () => {
    const rev0 = draftFilesRev.value;
    const j1 = fakeJob();
    const f1: Attached = { key: 1, file: fakeFile('pic.png', 100, 'image/png'), url: 'blob:1', job: j1.job };
    const f2: Attached = { key: 2, file: fakeFile('doc.pdf', 200, 'application/pdf'), url: null, job: fakeJob().job };

    setDraftFiles('cnv_a', [f1]);
    setDraftFiles('cnv_b', [f2]);

    expect(draftFilesRev.value).toBe(rev0 + 2);
    expect(getDraftFiles('cnv_a')).toEqual([f1]);
    expect(getDraftFiles('cnv_b')).toEqual([f2]);
    expect(allDraftFiles()).toHaveLength(2);
    expect(j1.cancelled()).toBe(0);
  });

  test('migrateDraftFiles moves files to target route unless target already has files', () => {
    const f1: Attached = { key: 1, file: fakeFile('a.png', 100), url: 'blob:a', job: fakeJob().job };
    const f2: Attached = { key: 2, file: fakeFile('b.png', 200), url: 'blob:b', job: fakeJob().job };

    setDraftFiles('cnv_signal', [f1]);
    expect(migrateDraftFiles('cnv_signal', 'cnv_signal')).toBe(false);
    expect(migrateDraftFiles('cnv_empty', 'cnv_discord')).toBe(false);

    expect(migrateDraftFiles('cnv_signal', 'cnv_discord')).toBe(true);
    expect(getDraftFiles('cnv_signal')).toEqual([]);
    expect(getDraftFiles('cnv_discord')).toEqual([f1]);

    // Does not clobber existing files on target route
    setDraftFiles('cnv_signal', [f2]);
    expect(migrateDraftFiles('cnv_signal', 'cnv_discord')).toBe(false);
    expect(getDraftFiles('cnv_signal')).toEqual([f2]);
    expect(getDraftFiles('cnv_discord')).toEqual([f1]);
  });

  test('revalidateDraftFiles keeps valid uploads, cancels oversized ones, and re-accepts on higher limit', async () => {
    const smallJob = fakeJob();
    const bigJob = fakeJob();
    const revoked: string[] = [];
    const started: string[] = [];
    const small: Attached = { key: 1, file: fakeFile('small.jpg', 2 * MB, 'image/jpeg'), url: 'blob:small', job: smallJob.job };
    const big: Attached = { key: 2, file: fakeFile('big.mp4', 15 * MB, 'video/mp4'), url: 'blob:big', job: bigJob.job };

    // Switch Signal -> Discord (10 MB limit)
    const down = await revalidateDraftFiles([small, big], {
      network: 'discord',
      netName: 'Discord',
      bytes: 10 * MB,
      files: 10,
      readable: async () => true,
      startUpload: (f) => {
        started.push(f.name);
        return fakeJob().job;
      },
      makeUrl: (f) => `blob:${f.name}`,
      revokeUrl: (u) => revoked.push(u),
    });

    expect(down).not.toBeNull();
    expect(down!.changed).toBe(true);
    expect(down!.newlyRefused).toHaveLength(1);
    expect(down!.newlyRefused[0].file.name).toBe('big.mp4');
    expect(down!.newlyRefused[0].refused).toContain('10 MB');
    expect(smallJob.cancelled()).toBe(0);
    expect(bigJob.cancelled()).toBe(1);
    expect(revoked).toEqual(['blob:big']);
    expect(down!.next[0]).toBe(small);
    expect(down!.next[1].job).toBeUndefined();
    expect(down!.next[1].url).toBeNull();

    // Re-visiting Discord again does not re-fire newlyRefused or change state
    const again = await revalidateDraftFiles(down!.next, {
      network: 'discord',
      netName: 'Discord',
      bytes: 10 * MB,
      files: 10,
      readable: async () => true,
      startUpload: () => fakeJob().job,
      makeUrl: () => null,
      revokeUrl: () => {},
    });
    expect(again!.changed).toBe(false);
    expect(again!.newlyRefused).toEqual([]);

    // Switching back Discord -> Signal (25 MB limit) re-accepts big.mp4 and starts upload
    const up = await revalidateDraftFiles(down!.next, {
      network: 'signal',
      netName: 'Signal',
      bytes: 25 * MB,
      files: 10,
      readable: async () => true,
      startUpload: (f) => {
        started.push(f.name);
        return fakeJob().job;
      },
      makeUrl: (f) => `blob:new:${f.name}`,
      revokeUrl: () => {},
    });
    expect(up!.changed).toBe(true);
    expect(up!.newlyRefused).toEqual([]);
    expect(started).toEqual(['big.mp4']);
    expect(up!.next[1].job).toBeDefined();
    expect(up!.next[1].refused).toBeUndefined();
    expect(up!.next[1].url).toBe('blob:new:big.mp4');
  });

  test('revalidateDraftFiles refuses accepted files on unsupported routes and restores when switching back', async () => {
    const j = fakeJob();
    const item: Attached = { key: 1, file: fakeFile('photo.png', 1 * MB, 'image/png'), url: 'blob:p', job: j.job };

    const res = await revalidateDraftFiles([item], {
      network: 'email',
      netName: 'Email',
      bytes: 25 * MB,
      files: 20,
      unsupported: 'Cannot send files on Email here',
      readable: async () => true,
      startUpload: () => fakeJob().job,
      makeUrl: () => null,
      revokeUrl: () => {},
    });
    expect(res!.changed).toBe(true);
    expect(res!.newlyRefused).toHaveLength(1);
    expect(res!.newlyRefused[0].refused).toBe('Cannot send files on Email here');
    expect(j.cancelled()).toBe(1);
  });

  test('refusedNotice formats single and multiple refused files clearly', () => {
    expect(refusedNotice([], 'Discord')).toBeNull();
    const one: Attached = { key: 1, file: fakeFile('clip.mp4', 15 * MB), url: null, refused: 'Over Discord’s 10 MB limit (this is 15 MB)' };
    expect(refusedNotice([one], 'Discord')).toEqual({
      title: 'Cannot send on Discord',
      body: 'clip.mp4: Over Discord’s 10 MB limit (this is 15 MB)',
    });
    const many = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'].map((name, i) => ({
      key: i,
      file: fakeFile(name, 15 * MB),
      url: null,
      refused: 'Over Discord’s 10 MB limit (this is 15 MB)',
    }));
    expect(refusedNotice(many, 'Discord')).toEqual({
      title: '4 files cannot be sent on Discord',
      body: 'a.mp4, b.mp4, c.mp4 and 1 more: Over Discord’s 10 MB limit (this is 15 MB)',
    });
  });
});

describe('draft reply persistence', () => {
  test('persists reply anchor per place, prefers live lookup, and falls back to snapshot', () => {
    const rev0 = draftRepliesRev.value;
    const m1 = fakeMsg({ id: 'msg_10', conversationId: 'cnv_a', body: 'original' });
    setDraftReply('cnv_a', m1);

    expect(draftRepliesRev.value).toBe(rev0 + 1);
    expect(getDraftReplyId('cnv_a')).toBe('msg_10');
    expect(getDraftReplyId('cnv_b')).toBeNull();

    // Live lookup wins when message was updated in timeline
    const edited = { ...m1, body: 'edited text' };
    expect(resolveDraftReply('cnv_a', (id) => (id === 'msg_10' ? edited : undefined))?.body).toBe('edited text');

    // Falls back to snapshot when message is no longer mounted in timeline
    expect(resolveDraftReply('cnv_a', () => undefined)?.body).toBe('original');

    // Clearing removes it
    setDraftReply('cnv_a', null);
    expect(getDraftReplyId('cnv_a')).toBeNull();
    expect(resolveDraftReply('cnv_a', () => edited)).toBeNull();
  });
});

describe('latestEditableMessage', () => {
  test('picks latest editable own message, skipping others, deleted, system, encrypted, and other convs', () => {
    const canEdit = (m: P.MessageView) => !m.deleted && m.kind !== 'system' && m.authorId === 'id_me';
    const msgs = [
      fakeMsg({ id: 'm1', conversationId: 'cnv_a', authorId: 'id_me', body: 'first mine' }),
      fakeMsg({ id: 'm2', conversationId: 'cnv_a', authorId: 'id_me', body: 'second mine' }),
      fakeMsg({ id: 'm3', conversationId: 'cnv_b', authorId: 'id_me', body: 'other conv' }),
      fakeMsg({ id: 'm4', conversationId: 'cnv_a', authorId: 'id_me', deleted: true, body: 'deleted' }),
      fakeMsg({ id: 'm5', conversationId: 'cnv_a', authorId: 'id_me', kind: 'system', body: 'sys' }),
      fakeMsg({ id: 'm6', conversationId: 'cnv_a', authorId: 'id_me', kind: 'encrypted', body: '' }),
      fakeMsg({ id: 'm7', conversationId: 'cnv_a', authorId: 'id_them', body: 'theirs' }),
    ];
    expect(latestEditableMessage(msgs, canEdit, new Set(['cnv_a']))?.id).toBe('m2');
    expect(latestEditableMessage(msgs, canEdit, new Set(['cnv_a', 'cnv_b']))?.id).toBe('m3');
    expect(latestEditableMessage(msgs, canEdit, new Set(['cnv_none']))).toBeNull();
  });
});
