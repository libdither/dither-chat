import { describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { activeDialog, askConfirm, askPrompt, deleteMessageOptions, messagePreview, settleDialog } from '../src/confirm.ts';

function msg(over: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id: 'msg_1',
    conversationId: 'conv_1',
    network: 'discord',
    authorId: 'idn_1',
    ts: 1_700_000_000_000,
    kind: 'text',
    body: 'See you at seven!',
    attachments: [],
    embeds: [],
    reactions: [],
    seenVia: ['acc_1'],
    ...over,
  } as P.MessageView;
}

describe('confirm and prompt dialog queue', () => {
  test('resolves confirm dialogs true or false', async () => {
    const p1 = askConfirm({ title: 'Delete?', confirmLabel: 'Delete', danger: true });
    expect(activeDialog.value?.kind).toBe('confirm');
    expect(activeDialog.value?.title).toBe('Delete?');
    settleDialog(true);
    expect(await p1).toBe(true);
    expect(activeDialog.value).toBeNull();

    const p2 = askConfirm({ title: 'Cancel me?', confirmLabel: 'Go' });
    settleDialog(false);
    expect(await p2).toBe(false);
    expect(activeDialog.value).toBeNull();
  });

  test('resolves prompt dialogs with text or null on cancel', async () => {
    const p1 = askPrompt({ title: 'Rename folder', initial: 'Work', confirmLabel: 'Rename' });
    expect(activeDialog.value?.kind).toBe('prompt');
    settleDialog('Projects');
    expect(await p1).toBe('Projects');

    const p2 = askPrompt({ title: 'New folder', confirmLabel: 'Create' });
    settleDialog(null);
    expect(await p2).toBeNull();
    expect(activeDialog.value).toBeNull();
  });

  test('queues concurrent dialogs FIFO without dropping any', async () => {
    const first = askConfirm({ title: 'First', confirmLabel: 'OK' });
    const second = askPrompt({ title: 'Second', confirmLabel: 'Save' });
    const third = askConfirm({ title: 'Third', confirmLabel: 'Yes' });

    expect(activeDialog.value?.title).toBe('First');
    settleDialog(true);
    expect(await first).toBe(true);

    expect(activeDialog.value?.title).toBe('Second');
    settleDialog('typed');
    expect(await second).toBe('typed');

    expect(activeDialog.value?.title).toBe('Third');
    settleDialog(false);
    expect(await third).toBe(false);
    expect(activeDialog.value).toBeNull();
  });
});

describe('deleteMessageOptions and messagePreview', () => {
  test('standard networks explain deleting for everyone with a preview snippet', () => {
    const opts = deleteMessageOptions(msg({ network: 'discord', body: 'Hello\n\nworld   from chat' }));
    expect(opts.title).toBe('Delete message?');
    expect(opts.body).toContain('for everyone');
    expect(opts.confirmLabel).toBe('Delete message');
    expect(opts.danger).toBe(true);
    expect(opts.quote).toEqual({ text: 'Hello world from chat' });
  });

  test('Google Messages accurately explains local-only deletion instead of for everyone', () => {
    const opts = deleteMessageOptions(msg({ network: 'gmessages', body: 'Running late' }));
    expect(opts.title).toBe('Delete from your phone?');
    expect(opts.body).not.toContain('for everyone');
    expect(opts.body).toContain('phone');
    expect(opts.confirmLabel).toBe('Delete from phone');
    expect(opts.danger).toBe(true);
    expect(opts.quote).toEqual({ text: 'Running late' });
  });

  test('truncates long bodies and falls back to attachments or polls', () => {
    const long = 'a'.repeat(300);
    const preview = messagePreview(msg({ body: long }), 'Ann Lee');
    expect(preview?.author).toBe('Ann Lee');
    expect(preview?.text.length).toBeLessThanOrEqual(220);
    expect(preview?.text.endsWith('…')).toBe(true);

    const filePreview = messagePreview(msg({ body: '', attachments: [{ id: 'a1', kind: 'file', name: 'notes.pdf', url: '/f' } as P.AttachmentView] }));
    expect(filePreview).toEqual({ text: 'notes.pdf' });

    const multiPreview = messagePreview(msg({ body: '', attachments: [{ id: 'a1', kind: 'image', url: '/1' } as P.AttachmentView, { id: 'a2', kind: 'image', url: '/2' } as P.AttachmentView] }));
    expect(multiPreview).toEqual({ text: '2 attachments' });

    const pollPreview = messagePreview(msg({ body: '', poll: { question: 'Dinner tonight?', answers: [], multi: false, ended: false } as unknown as P.PollView }));
    expect(pollPreview).toEqual({ text: 'Poll: Dinner tonight?' });
  });
});
