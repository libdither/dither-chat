/**
 * Unit tests for confirm.ts dialog queue, deleteMessageOptions, messagePreview,
 * and plainBody formatting in state.ts deleteMessage.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom } from './fixtures/dom.ts';
import { activeDialog, askConfirm, askPrompt, deleteMessageOptions, messagePreview, plainMessageBody, settleDialog } from '../src/confirm.ts';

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

afterEach(() => {
  while (activeDialog.value) settleDialog(null);
});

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

  test('state.ts deleteMessage formats preview using plainBody instead of raw Markdown or mention tokens', async () => {
    const dom = createDom('http://localhost/#/inbox');
    // Load genuine state.ts and model.ts; when earlier tests mocked ../src/state.ts, model.ts reads the mocked db.
    const stateSpec = '../src/state.ts?real';
    const modelSpec = '../src/model.ts?real';
    const stateMod = (await import(stateSpec)) as typeof import('../src/state.ts');
    const modelStateMod = await import('../src/state.ts');
    const modelMod = (await import(modelSpec)) as typeof import('../src/model.ts');
    const dbs = modelStateMod.db === stateMod.db ? [stateMod.db] : [stateMod.db, modelStateMod.db];
    const prevFormatter = plainMessageBody.of;
    plainMessageBody.of = modelMod.plainBody;
    try {
      for (const d of dbs) {
        d.persons.set('per_ann', { id: 'per_ann', name: 'Ann Lee' } as P.PersonView);
        d.identities.set(
          'idn_ann',
          { id: 'idn_ann', network: 'discord', nativeId: '42', handle: 'ann', displayName: 'Ann', avatar: null, isBot: false, personId: 'per_ann' } as unknown as P.IdentityView,
        );
        d.identityByNative.set('discord:42', 'idn_ann');
      }

      const pending = stateMod.deleteMessage(
        msg({
          network: 'discord',
          body: '> **Hey** <@42>, check [the notes](https://example.com) <:wave:123456>',
        }),
      );
      expect(activeDialog.value?.kind).toBe('confirm');
      expect(activeDialog.value?.kind === 'confirm' ? activeDialog.value.quote?.text : '').toBe('Hey @Ann Lee, check the notes :wave:');
      // Cancel so deleteMessage never calls the network.
      settleDialog(false);
      await pending;
    } finally {
      for (const d of dbs) {
        d.persons.delete('per_ann');
        d.identities.delete('idn_ann');
        d.identityByNative.delete('discord:42');
      }
      plainMessageBody.of = prevFormatter;
      await dom.cleanup();
    }
  });
});
