import { afterEach, describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import {
  allDraftFiles,
  bumpFileGen,
  clearAllDrafts,
  commitDraftFiles,
  configureDraftRuntime,
  draftFilePlaceCount,
  draftFilesRev,
  draftRepliesRev,
  draftReplyCount,
  draftReplySnapshotCount,
  fileGenCount,
  getDraftBatch,
  getDraftFiles,
  getDraftPlaceRev,
  getDraftReply,
  getDraftReplyId,
  isFileGen,
  latestEditableMessage,
  migrateDraftFiles,
  pruneExpiredDrafts,
  refusedNotice,
  resetDraftRuntime,
  resolveDraftReply,
  revalidateDraftFiles,
  routeShowsConversation,
  setDraftBatch,
  setDraftFiles,
  setDraftReply,
  touchDraftFiles,
  touchDraftReply,
  updateDraftFile,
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
    triage: null,
    seenVia: ['acc_1'],
    ...overrides,
  };
}

function fakeConv(overrides: Partial<P.ConversationView> = {}): P.ConversationView {
  return {
    id: 'cnv_a',
    network: 'discord',
    nativeId: 'ch_a',
    shape: 'channel',
    variant: 'text',
    name: 'general',
    topic: null,
    avatar: null,
    encrypted: false,
    archived: false,
    parentId: null,
    spaceIds: [],
    participantIds: [],
    peerPersonId: null,
    vantages: [],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
    ...overrides,
  } as unknown as P.ConversationView;
}

afterEach(() => {
  clearAllDrafts();
  resetDraftRuntime();
});

describe('draft attachments store, LRU/TTL bounds, and route migration', () => {
  test('persists attachments per place independently and bumps revision', () => {
    const rev0 = draftFilesRev.value;
    const j1 = fakeJob();
    const f1: Attached = { key: 1, file: fakeFile('pic.png', 100, 'image/png'), url: 'blob:1', localUrl: 'blob:1', job: j1.job };
    const f2: Attached = { key: 2, file: fakeFile('doc.pdf', 200, 'application/pdf'), url: null, job: fakeJob().job };

    setDraftFiles('cnv_a', [f1]);
    setDraftFiles('cnv_b', [f2]);

    expect(draftFilesRev.value).toBe(rev0 + 2);
    expect(getDraftFiles('cnv_a')).toEqual([f1]);
    expect(getDraftFiles('cnv_b')).toEqual([f2]);
    expect(allDraftFiles()).toHaveLength(2);
    expect(j1.cancelled()).toBe(0);
  });

  test('migrateDraftFiles moves files and batch settings to target route unless target already has files', () => {
    const f1: Attached = { key: 1, file: fakeFile('a.png', 100), url: 'blob:a', localUrl: 'blob:a', job: fakeJob().job };
    const f2: Attached = { key: 2, file: fakeFile('b.png', 200), url: 'blob:b', localUrl: 'blob:b', job: fakeJob().job };

    setDraftFiles('cnv_signal', [f1]);
    setDraftBatch('cnv_signal', 3, 0.7);
    expect(migrateDraftFiles('cnv_signal', 'cnv_signal')).toBe(false);
    expect(migrateDraftFiles('cnv_empty', 'cnv_discord')).toBe(false);

    expect(migrateDraftFiles('cnv_signal', 'cnv_discord')).toBe(true);
    expect(getDraftFiles('cnv_signal')).toEqual([]);
    expect(getDraftFiles('cnv_discord')).toEqual([f1]);
    expect(getDraftBatch('cnv_discord')).toEqual({ bunches: 3, batchScale: 0.7 });
    expect(getDraftBatch('cnv_signal')).toEqual({ bunches: 1, batchScale: 1 });

    // Does not clobber existing files on target route
    setDraftFiles('cnv_signal', [f2]);
    expect(migrateDraftFiles('cnv_signal', 'cnv_discord')).toBe(false);
    expect(getDraftFiles('cnv_signal')).toEqual([f2]);
    expect(getDraftFiles('cnv_discord')).toEqual([f1]);
  });

  test('LRU cap evicts oldest abandoned place, revokes blob URLs once, cancels uploads/transforms, and cleans fileGens', () => {
    let clock = 10_000;
    const revoked: string[] = [];
    const cancelledTransforms: string[] = [];
    configureDraftRuntime({
      maxFilePlaces: 2,
      fileTtlMs: 60_000,
      now: () => clock,
      revokeUrl: (u) => revoked.push(u),
      cancelTransform: (id) => cancelledTransforms.push(id),
    });

    const j1 = fakeJob();
    const j1Orig = fakeJob();
    const g1 = bumpFileGen(1);
    const f1: Attached = {
      key: 1,
      file: fakeFile('a.jpg', 100, 'image/jpeg'),
      url: '/api/uploads/derived',
      localUrl: 'blob:a',
      job: j1.job,
      transform: { targetBytes: 100, limitBytes: 100, kind: 'image', phase: 'running', jobId: 'tx_1', origJob: j1Orig.job },
    };
    const j2 = fakeJob();
    const g2 = bumpFileGen(2);
    const f2: Attached = { key: 2, file: fakeFile('b.png', 100, 'image/png'), url: 'blob:b', localUrl: 'blob:b', job: j2.job };
    const j3 = fakeJob();
    const f3: Attached = { key: 3, file: fakeFile('c.png', 100, 'image/png'), url: 'blob:c', localUrl: 'blob:c', job: j3.job };

    setDraftFiles('p1', [f1]);
    setDraftBatch('p1', 2, 0.5);
    clock += 100;
    setDraftFiles('p2', [f2]);
    // Touch p1 so p2 becomes the LRU victim instead of p1
    clock += 100;
    touchDraftFiles('p1');
    clock += 100;
    setDraftFiles('p3', [f3]);

    expect(draftFilePlaceCount()).toBe(2);
    expect(getDraftFiles('p2')).toEqual([]);
    expect(getDraftFiles('p1')).toEqual([f1]);
    expect(getDraftFiles('p3')).toEqual([f3]);
    expect(j2.cancelled()).toBe(1);
    expect(revoked).toEqual(['blob:b']);
    expect(isFileGen(2, g2)).toBe(false);
    expect(isFileGen(1, g1)).toBe(true);

    // Adding p4 now evicts p1 (now the oldest), cancelling both jobs, running transform, revoking blob:a, clearing fileGen(1) & batch
    const f4: Attached = { key: 4, file: fakeFile('d.png', 100, 'image/png'), url: 'blob:d', localUrl: 'blob:d', job: fakeJob().job };
    clock += 100;
    setDraftFiles('p4', [f4]);
    expect(getDraftFiles('p1')).toEqual([]);
    expect(getDraftBatch('p1')).toEqual({ bunches: 1, batchScale: 1 });
    expect(j1.cancelled()).toBe(1);
    expect(j1Orig.cancelled()).toBe(1);
    expect(cancelledTransforms).toEqual(['tx_1']);
    expect(revoked).toEqual(['blob:b', 'blob:a']);
    expect(isFileGen(1, g1)).toBe(false);
    expect(fileGenCount()).toBe(0);
  });

  test('TTL expires abandoned file drafts and disposes blob URLs, jobs, and fileGens on prune', () => {
    let clock = 1_000;
    const revoked: string[] = [];
    configureDraftRuntime({
      maxFilePlaces: 10,
      fileTtlMs: 5_000,
      now: () => clock,
      revokeUrl: (u) => revoked.push(u),
    });

    const j1 = fakeJob();
    const g1 = bumpFileGen(10);
    setDraftFiles('stale', [{ key: 10, file: fakeFile('old.png', 100), url: 'blob:old', localUrl: 'blob:old', job: j1.job }]);
    clock = 4_000;
    const j2 = fakeJob();
    setDraftFiles('fresh', [{ key: 11, file: fakeFile('new.png', 100), url: 'blob:new', localUrl: 'blob:new', job: j2.job }]);

    // Advance past stale's TTL (1_000 + 5_000 = 6_000) while fresh (4_000 + 5_000 = 9_000) is still valid
    clock = 7_000;
    expect(getDraftFiles('stale')).toEqual([]);
    expect(getDraftFiles('fresh')).toHaveLength(1);

    const pruned = pruneExpiredDrafts();
    expect(pruned.filesEvicted).toBe(true);
    expect(j1.cancelled()).toBe(1);
    expect(j2.cancelled()).toBe(0);
    expect(revoked).toEqual(['blob:old']);
    expect(isFileGen(10, g1)).toBe(false);
    expect(fileGenCount()).toBe(0);
  });

  test('clearAllDrafts revokes blob URLs, cancels jobs, and clears fileGens', () => {
    const revoked: string[] = [];
    configureDraftRuntime({ revokeUrl: (u) => revoked.push(u) });
    const j = fakeJob();
    bumpFileGen(42);
    setDraftFiles('cnv_x', [{ key: 42, file: fakeFile('x.png', 100), url: 'blob:x', localUrl: 'blob:x', job: j.job }]);
    expect(fileGenCount()).toBe(1);

    clearAllDrafts();
    expect(j.cancelled()).toBe(1);
    expect(revoked).toEqual(['blob:x']);
    expect(fileGenCount()).toBe(0);
    expect(draftFilePlaceCount()).toBe(0);
  });
});

describe('revalidateDraftFiles: purity, stripExif preservation, and stale-overwrite guard', () => {
  test('keeps valid uploads, cancels oversized ones, re-accepts on higher limit, and preserves stripExif', async () => {
    const smallJob = fakeJob();
    const bigJob = fakeJob();
    const revoked: string[] = [];
    const started: { name: string; stripExif?: boolean }[] = [];
    const small: Attached = { key: 1, file: fakeFile('small.jpg', 2 * MB, 'image/jpeg'), url: 'blob:small', localUrl: 'blob:small', stripExif: true, job: smallJob.job };
    const big: Attached = { key: 2, file: fakeFile('big.jpg', 15 * MB, 'image/jpeg'), url: 'blob:big', localUrl: 'blob:big', stripExif: false, job: bigJob.job };

    // Switch Signal -> Discord (10 MB limit)
    const down = await revalidateDraftFiles([small, big], {
      network: 'discord',
      netName: 'Discord',
      bytes: 10 * MB,
      files: 10,
      readable: async () => true,
      resolveStripExif: (f) => f.stripExif ?? true,
      startUpload: (f, stripExif) => {
        started.push({ name: f.name, stripExif });
        return fakeJob().job;
      },
      makeUrl: (f) => `blob:${f.name}`,
      revokeUrl: (u) => revoked.push(u),
    });

    expect(down).not.toBeNull();
    expect(down!.changed).toBe(true);
    expect(down!.newlyRefused).toHaveLength(1);
    expect(down!.newlyRefused[0].file.name).toBe('big.jpg');
    expect(down!.newlyRefused[0].stripExif).toBe(false);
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

    // Switching back Discord -> Signal (25 MB limit) re-accepts big.jpg and preserves its stripExif: false preference
    const up = await revalidateDraftFiles(down!.next, {
      network: 'signal',
      netName: 'Signal',
      bytes: 25 * MB,
      files: 10,
      readable: async () => true,
      resolveStripExif: (f) => f.stripExif ?? true,
      startUpload: (f, stripExif) => {
        started.push({ name: f.name, stripExif });
        return fakeJob().job;
      },
      makeUrl: (f) => `blob:new:${f.name}`,
      revokeUrl: () => {},
    });
    expect(up!.changed).toBe(true);
    expect(up!.newlyRefused).toEqual([]);
    expect(started).toEqual([{ name: 'big.jpg', stripExif: false }]);
    expect(up!.next[1].job).toBeDefined();
    expect(up!.next[1].stripExif).toBe(false);
    expect(up!.next[1].refused).toBeUndefined();
    expect(up!.next[1].url).toBe('blob:new:big.jpg');
  });

  test('is pure until commit: cancelling during async readable() never cancels earlier jobs, revokes blob URLs, or starts uploads', async () => {
    const activeJob = fakeJob();
    const revoked: string[] = [];
    const madeUrls: string[] = [];
    const startedUploads: string[] = [];
    let cancelled = false;
    let resolveReadable!: (ok: boolean) => void;
    const readablePromise = new Promise<boolean>((r) => {
      resolveReadable = r;
    });

    // Item 1 would be refused on Discord (15 MB > 10 MB); Item 2 triggers async readable() check.
    const item1: Attached = { key: 1, file: fakeFile('big.mp4', 15 * MB, 'video/mp4'), url: 'blob:big', localUrl: 'blob:big', job: activeJob.job };
    const item2: Attached = { key: 2, file: fakeFile('small.png', 1 * MB, 'image/png'), url: null, refused: 'Previously refused' };

    const pending = revalidateDraftFiles([item1, item2], {
      network: 'discord',
      netName: 'Discord',
      bytes: 10 * MB,
      files: 10,
      readable: () => readablePromise,
      startUpload: (f) => {
        startedUploads.push(f.name);
        return fakeJob().job;
      },
      makeUrl: (f) => {
        const u = `blob:made:${f.name}`;
        madeUrls.push(u);
        return u;
      },
      revokeUrl: (u) => revoked.push(u),
      isCancelled: () => cancelled,
    });

    // While awaiting readable(), zero side effects have occurred!
    expect(activeJob.cancelled()).toBe(0);
    expect(revoked).toEqual([]);
    expect(madeUrls).toEqual([]);
    expect(startedUploads).toEqual([]);

    // User switches routes before readable() resolves
    cancelled = true;
    resolveReadable(true);
    const res = await pending;

    expect(res).toBeNull();
    expect(activeJob.cancelled()).toBe(0);
    expect(revoked).toEqual([]);
    expect(madeUrls).toEqual([]);
    expect(startedUploads).toEqual([]);
  });

  test('stale-overwrite guard rejects commit if draft mutated while revalidation was awaiting', async () => {
    const j1 = fakeJob();
    const orig: Attached = { key: 1, file: fakeFile('photo.jpg', 1 * MB, 'image/jpeg'), url: 'blob:1', localUrl: 'blob:1', stripExif: true, job: j1.job };
    setDraftFiles('cnv_a', [orig]);
    const startRev = getDraftPlaceRev('cnv_a');

    let resolveReadable!: (ok: boolean) => void;
    const p = new Promise<boolean>((r) => {
      resolveReadable = r;
    });
    const refusedItem: Attached = { key: 2, file: fakeFile('clip.png', 2 * MB, 'image/png'), url: null, refused: 'Old limit' };
    setDraftFiles('cnv_a', [orig, refusedItem]);
    const revBeforeReval = getDraftPlaceRev('cnv_a');
    expect(revBeforeReval).toBeGreaterThan(startRev);

    const revalPromise = revalidateDraftFiles(getDraftFiles('cnv_a'), {
      network: 'signal',
      netName: 'Signal',
      bytes: 25 * MB,
      files: 10,
      readable: () => p,
      startUpload: () => fakeJob().job,
      makeUrl: (f) => `blob:${f.name}`,
      revokeUrl: () => {},
      isCancelled: () => getDraftPlaceRev('cnv_a') !== revBeforeReval,
    });

    // Concurrent edit to the same draft while awaiting (e.g. user toggles stripExif on item 1)
    updateDraftFile(1, (item) => ({ ...item, stripExif: false }));
    resolveReadable(true);
    const res = await revalPromise;

    // Aborted cleanly without mutating or overwriting the stripExif: false update
    expect(res).toBeNull();
    expect(getDraftFiles('cnv_a')[0].stripExif).toBe(false);

    // Direct commitDraftFiles guard also refuses stale revision
    expect(commitDraftFiles('cnv_a', revBeforeReval, [orig])).toBe(false);
    expect(getDraftFiles('cnv_a')[0].stripExif).toBe(false);

    // Current revision commits cleanly
    const curRev = getDraftPlaceRev('cnv_a');
    expect(commitDraftFiles('cnv_a', curRev, [getDraftFiles('cnv_a')[0]])).toBe(true);
    expect(getDraftFiles('cnv_a')).toHaveLength(1);
  });

  test('refuses accepted files on unsupported routes and formats refusedNotice', async () => {
    const j = fakeJob();
    const item: Attached = { key: 1, file: fakeFile('photo.png', 1 * MB, 'image/png'), url: 'blob:p', localUrl: 'blob:p', job: j.job };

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

describe('draft reply persistence and LRU/TTL bounds', () => {
  test('persists reply anchor per place, prefers live lookup, and falls back to snapshot', () => {
    const rev0 = draftRepliesRev.value;
    const m1 = fakeMsg({ id: 'msg_10', conversationId: 'cnv_a', body: 'original' });
    setDraftReply('cnv_a', m1);

    expect(draftRepliesRev.value).toBe(rev0 + 1);
    expect(getDraftReplyId('cnv_a')).toBe('msg_10');
    expect(getDraftReply('cnv_a')?.body).toBe('original');
    expect(getDraftReplyId('cnv_b')).toBeNull();

    // Live lookup wins when message was updated in timeline
    const edited = { ...m1, body: 'edited text' };
    expect(resolveDraftReply('cnv_a', (id) => (id === 'msg_10' ? edited : undefined))?.body).toBe('edited text');

    // Falls back to snapshot when message is no longer mounted in timeline
    expect(resolveDraftReply('cnv_a', () => undefined)?.body).toBe('original');

    // Clearing removes it and GCs snapshot
    setDraftReply('cnv_a', null);
    expect(getDraftReplyId('cnv_a')).toBeNull();
    expect(draftReplySnapshotCount()).toBe(0);
  });

  test('enforces LRU cap and TTL expiration on draft replies and GCs unused snapshots', () => {
    let clock = 1_000;
    configureDraftRuntime({ maxReplies: 2, replyTtlMs: 10_000, now: () => clock });
    const m1 = fakeMsg({ id: 'm1', body: 'one' });
    const m2 = fakeMsg({ id: 'm2', body: 'two' });
    const m3 = fakeMsg({ id: 'm3', body: 'three' });

    setDraftReply('p1', m1);
    clock += 100;
    setDraftReply('p2', m2);
    clock += 100;
    touchDraftReply('p1');
    clock += 100;
    setDraftReply('p3', m3);

    expect(draftReplyCount()).toBe(2);
    expect(draftReplySnapshotCount()).toBe(2);
    expect(getDraftReplyId('p2')).toBeNull();
    expect(getDraftReplyId('p1')).toBe('m1');
    expect(getDraftReplyId('p3')).toBe('m3');

    // Advance past TTL for both p1 and p3
    clock += 20_000;
    expect(getDraftReply('p1')).toBeNull();
    const pruned = pruneExpiredDrafts();
    expect(pruned.repliesEvicted).toBe(true);
    expect(draftReplyCount()).toBe(0);
    expect(draftReplySnapshotCount()).toBe(0);
  });
});

describe('edit helpers', () => {
  test('latestEditableMessage picks latest editable own message', () => {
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

  test('routeShowsConversation accurately checks live routes without relying on unmounted refs', () => {
    const dmSignal = fakeConv({ id: 'dm_sig', shape: 'direct', peerPersonId: 'per_1' });
    const dmDiscord = fakeConv({ id: 'dm_dis', shape: 'direct', peerPersonId: 'per_1' });
    const chan = fakeConv({ id: 'ch_1', shape: 'channel' });
    const thread = fakeConv({ id: 'th_1', shape: 'thread', parentId: 'ch_1' });
    const convs = new Map([
      [dmSignal.id, dmSignal],
      [dmDiscord.id, dmDiscord],
      [chan.id, chan],
      [thread.id, thread],
    ]);
    let streamOpen = true;
    const lookup = {
      convById: (id: string) => convs.get(id),
      directsOfPerson: (pid: string) => (pid === 'per_1' ? [dmSignal, dmDiscord] : []),
      personOfConv: (c: P.ConversationView) => c.peerPersonId ?? undefined,
      isStream: (c: P.ConversationView) => c.id === 'ch_1' && streamOpen,
    };

    expect(routeShowsConversation({ view: 'inbox', conv: 'dm_sig' }, 'dm_sig', lookup)).toBe(true);
    expect(routeShowsConversation({ view: 'inbox', conv: 'dm_sig' }, 'dm_dis', lookup)).toBe(true);
    expect(routeShowsConversation({ view: 'space', space: 'sp_1', conv: 'ch_1' }, 'th_1', lookup)).toBe(true);
    streamOpen = false;
    expect(routeShowsConversation({ view: 'space', space: 'sp_1', conv: 'ch_1' }, 'th_1', lookup)).toBe(false);
    expect(routeShowsConversation({ view: 'people', person: 'per_1' }, 'dm_dis', lookup)).toBe(true);
    expect(routeShowsConversation({ view: 'people', person: 'per_1', graph: true }, 'dm_dis', lookup)).toBe(false);
    expect(routeShowsConversation({ view: 'folder', folder: 'f_1', person: 'per_1' }, 'dm_sig', lookup)).toBe(true);
    expect(routeShowsConversation({ view: 'search', q: 'hi', conv: 'ch_1' }, 'ch_1', lookup)).toBe(true);

    // Non-composer views must return false even if they carry conv/person fields
    expect(routeShowsConversation({ view: 'profile', conv: 'dm_sig' }, 'dm_sig', lookup)).toBe(false);
    expect(routeShowsConversation({ view: 'profile', person: 'per_1' }, 'dm_sig', lookup)).toBe(false);
    expect(routeShowsConversation({ view: 'settings' }, 'dm_sig', lookup)).toBe(false);
    expect(routeShowsConversation({ view: 'inbox', conv: 'ch_1' }, 'dm_sig', lookup)).toBe(false);
  });
});
