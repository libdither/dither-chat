/**
 * DOM & menu tests for Composer edit-mode isolation, clickable edit snippet bar, ArrowUp quick-edit,
 * dirty-edit Undo checking live `route.value`, `.msg.editing` timeline highlight, and `onQuote` forwarding
 * in `attachmentMenu`, `imageMenu`, and `linkMenu`.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { signal } from '@preact/signals';
import { db as store } from '../src/store.ts';
import { ATTACHMENT_LIMITS } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { holdTimers } from './fixtures/pollTimers.ts';
import { phoneMock } from './fixtures/phone.ts';
import {
  answers,
  db,
  editDrafts,
  editing,
  navigated,
  quoted,
  resetStateMock,
  route,
  selfIds,
  stateMock,
  timelines,
  toasted,
} from './fixtures/state.ts';

const send = mock(async (_conv: string, _body: string, _opts: { accountId?: string }) => {});
const editMessage = mock(async (_m: P.MessageView, _body: string) => {});
mock.module('../src/state.ts', () => ({ ...stateMock(), send, editMessage }));
mock.module('../src/phone.ts', phoneMock);

const { changed, flush } = await import('../src/versions.ts');
const { clearAllDrafts, resetDraftRuntime, setDraftFiles } = await import('../src/composerDrafts.ts');
const { ConversationPane } = await import('../src/ui/timeline/panes.tsx');
const { Composer, Timeline } = await import('../src/ui/Timeline.tsx');
const { attachmentMenu, imageMenu, linkMenu, messageMenu } = await import('../src/ui/menus.tsx');
import type { MenuEntry } from '../src/ui/menuState.tsx';
import type { UploadJob } from '../src/upload.ts';

let dom: DomEnv;

function readyUpload() {
  return {
    cancel: () => {},
    status: { value: 'ready' },
    progress: { value: { status: 'ready', offline: false }, peek: () => ({ status: 'ready', offline: false }) },
  } as unknown as UploadJob;
}

function seedWorld() {
  db.accounts.set('acc_1', {
    id: 'acc_1',
    network: 'discord',
    label: 'Work',
    status: 'online',
    selfIdentityId: 'idn_self',
    capabilities: ['edit', 'redact', 'sendMedia'],
  } as unknown as P.AccountView);
  selfIds.add('idn_self');
  db.identities.set('idn_self', { id: 'idn_self', accountId: 'acc_1', network: 'discord', nativeId: 'u_self', displayName: 'Me', handle: 'me', avatar: null, personId: null } as unknown as P.IdentityView);
  db.identities.set('idn_alice', { id: 'idn_alice', accountId: 'acc_1', network: 'discord', nativeId: 'u_alice', displayName: 'Alice Rivera', handle: 'alice', avatar: null, personId: null } as unknown as P.IdentityView);
  db.conversations.set('cnv_1', {
    id: 'cnv_1',
    network: 'discord',
    nativeId: 'ch_1',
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
    vantages: [{ accountId: 'acc_1', unread: 0, mentions: 0, lastReadTs: null }],
    lastMessage: null,
    lastMessageAt: null,
    nativeMute: null,
  } as unknown as P.ConversationView);
  changed('meta');
  flush();
}

function makeMsg(id: string, authorId: string, body: string, extra: Partial<P.MessageView> = {}): P.MessageView {
  return {
    id,
    conversationId: 'cnv_1',
    network: 'discord',
    nativeId: id,
    authorId,
    ts: 1_700_000_000_000,
    body,
    kind: 'text',
    replyToId: null,
    editedTs: null,
    deleted: false,
    mentionsSelf: false,
    reactions: [],
    attachments: [],
    embeds: [],
    seenVia: ['acc_1'],
    ...extra,
  } as unknown as P.MessageView;
}

function fireKey(el: EventTarget, key: string, opts: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean } = {}) {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, shiftKey: opts.shiftKey ?? false });
  if (opts.isComposing) Object.defineProperty(ev, 'isComposing', { value: true });
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  el.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  dom = createDom('http://localhost/#/c/cnv_1');
  resetStateMock();
  clearAllDrafts();
  resetDraftRuntime();
  seedWorld();
  send.mockClear();
  editMessage.mockClear();
  route.value = { view: 'inbox', conv: 'cnv_1' };
});

afterEach(async () => {
  editing.value = null;
  clearAllDrafts();
  resetDraftRuntime();
  resetStateMock();
  changed('meta');
  flush();
  await dom.cleanup();
  store.conversations.delete('cnv_1');
});

describe('Composer sender', () => {
  test('a full editor that replaces the composer takes only the draft it prepared', async () => {
    const key = 'dither-chat:draft:cnv_1';
    const field = () => dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const open = () => dom.container.querySelector<HTMLButtonElement>('.composer-full')!.click();
    for (const outcome of ['move', 'new text', 'existing editor', 'left']) {
      localStorage.setItem(key, 'Original');
      const ready = Promise.withResolvers<{ moved: boolean; open: () => void }>();
      const opened = signal(false);
      function Box() {
        return opened.value ? null : <Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} full={() => ready.promise} />;
      }
      await dom.mount(<Box />);
      open();
      if (outcome === 'new text') {
        field().value = 'Updated';
        field().dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (outcome === 'left') await dom.rerender(null);
      ready.resolve({ moved: outcome !== 'existing editor', open: () => { opened.value = true; } });
      await dom.flush();
      expect(opened.value).toBe(outcome !== 'left');
      opened.value = false;
      await dom.rerender(<Box />);
      expect(field().value).toBe(outcome === 'move' ? '' : outcome === 'new text' ? 'Updated' : 'Original');
      await dom.rerender(null);
    }
  });

  test('a saved account that left the conversation does not block a new send', async () => {
    const c = db.conversations.get('cnv_1')!;
    c.shape = 'group';
    store.conversations.set(c.id, c);
    stateMock().setPrefs({ sendAs: { cnv_1: 'gone' } });
    localStorage.setItem('dither-chat:draft:cnv_1', 'hello');
    await dom.mount(<ConversationPane convId="cnv_1" />);
    dom.container.querySelector<HTMLButtonElement>('.composer .send-btn')!.click();
    await dom.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('cnv_1', 'hello', expect.objectContaining({ accountId: 'acc_1' }));
  });

  test('changing the sender cancels automatic submission while files are fitting and keeps the draft', async () => {
    db.accounts.set('second', { ...db.accounts.get('acc_1')!, id: 'second' });
    const c = db.conversations.get('cnv_1')!;
    c.vantages.push({ ...c.vantages[0], accountId: 'second' });
    setDraftFiles(c.id, [{
      key: 1, file: new File(['abc'], 'notes.txt'), url: null,
      transform: { kind: 'zip', phase: 'running', customBudget: 2, targetBytes: 2, limitBytes: ATTACHMENT_LIMITS.discord.bytes },
    }]);
    const box = (accountId: string) => <Composer targets={{ convId: c.id, accountId }} placeholder="Message" reply={null} clearReply={() => {}} />;
    localStorage.setItem('dither-chat:draft:cnv_1', 'hello');
    await dom.mount(box('acc_1'));
    dom.container.querySelector<HTMLButtonElement>('.composer .send-btn')!.click();
    await dom.flush();
    expect(dom.container.querySelector('.tx-queued-bar')).not.toBeNull();
    await dom.rerender(box('second'));
    expect(dom.container.querySelector('.tx-queued-bar')).toBeNull();
    setDraftFiles(c.id, [{ key: 1, file: new File(['ab'], 'notes.zip'), url: null, job: readyUpload() }]);
    await dom.flush();
    expect(dom.container.querySelector<HTMLButtonElement>('.composer .send-btn')!.disabled).toBe(false);
    expect(dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!.value).toBe('hello');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Draft link preview', () => {
  const path = '/api/conversations/cnv_1/link-preview';
  const url = 'https://example.com/mesa/hours';
  const field = () => dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const hide = () => dom.container.querySelector<HTMLButtonElement>('.composer-preview button[aria-label="Hide link preview"]');
  const show = () => dom.container.querySelector<HTMLButtonElement>('.composer-preview button[aria-label="Show link preview"]');
  const picture = () => dom.container.querySelector<HTMLButtonElement>('.preview-picture');
  const box = () => <Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} />;
  const type = async (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
  };

  const as = (network: P.Network, ...capabilities: P.Capability[]) => {
    const account = db.accounts.get('acc_1')!;
    account.network = db.conversations.get('cnv_1')!.network = network;
    account.capabilities = ['send', 'sendMedia', ...capabilities];
  };

  beforeEach(() => as('signal', 'linkPreviews', 'suppressEmbeds'));

  test('only the first URL goes to the hub, and hiding its card keeps the text through a remount and one send', async () => {
    using timers = holdTimers(350);
    const requests: unknown[] = [];
    answers.set(path, (o) => {
      requests.push(o?.body);
      return { url, title: 'Climbing hours', description: 'Open on Fridays', thumbnail: 'data:image/png;base64,AA==' };
    });
    await dom.mount(box());
    await type('hours');
    await type(`hours ${url} and https://example.org`);
    expect(hide()).not.toBeNull();
    timers.fire(350);
    await dom.flush();
    expect(requests).toEqual([{ accountId: 'acc_1', url }]);
    expect(dom.container.querySelector('.composer-preview')?.textContent).toContain('Climbing hours');
    expect(dom.container.querySelector('.composer-preview img')?.getAttribute('src')).toBe('data:image/png;base64,AA==');
    hide()!.click();
    await dom.flush();
    expect(dom.document.activeElement).toBe(field());
    expect(field().value).toBe(`hours ${url} and https://example.org`);
    const text = field().value + ' tonight';
    await type(text);
    await dom.rerender(null);
    await dom.mount(box());
    expect(field().value).toBe(text);
    expect(hide()).toBeNull();
    expect(show()?.textContent).toBe('Show');
    expect(picture()).toBeNull();
    expect(timers.pending()).toEqual([]);
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', text, expect.objectContaining({ noPreview: true }));

    await type(url);
    timers.fire(350);
    await dom.flush();
    expect(hide()).not.toBeNull();
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url, expect.not.objectContaining({ noPreview: true }));
  });

  test('the thumbnail expands independently of sending, and Show restores it without a second lookup', async () => {
    using timers = holdTimers(350);
    const read = mock(() => ({ url, title: 'Gym', thumbnail: 'data:image/png;base64,AA==' }));
    answers.set(path, read);
    await dom.mount(box());
    await type(url);
    timers.fire(350);
    await dom.flush();
    expect(hide()?.textContent).toBe('Hide');
    expect(picture()?.getAttribute('aria-expanded')).toBe('false');
    picture()!.click();
    await dom.flush();
    expect(picture()?.getAttribute('aria-expanded')).toBe('true');
    expect(phoneMock().closeTopLayer()).toBe(true);
    await dom.flush();
    expect(picture()?.getAttribute('aria-expanded')).toBe('false');
    picture()!.click();
    await dom.flush();
    hide()!.click();
    await dom.flush();
    expect(picture()).toBeNull();
    expect(show()?.textContent).toBe('Show');
    expect(phoneMock().layerCount()).toBe(0);
    show()!.click();
    await dom.flush();
    expect(picture()?.getAttribute('aria-expanded')).toBe('false');
    expect(dom.document.activeElement).toBe(field());
    expect(timers.pending()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    picture()!.click();
    await dom.flush();
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url, expect.not.objectContaining({ noPreview: true }));
    expect(dom.container.querySelector('.composer-preview')).toBeNull();
    expect(phoneMock().layerCount()).toBe(0);
  });

  test('a hidden Discord draft stays quiet until Show, which clears the saved choice and keeps the embed', async () => {
    using timers = holdTimers(350);
    as('discord', 'suppressEmbeds');
    const read = mock(() => ({ url, title: 'Gym' }));
    answers.set(path, read);
    await dom.mount(box());
    await type(url);
    hide()!.click();
    await dom.flush();
    await dom.rerender(null);
    await dom.mount(box());
    expect(timers.pending()).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    show()!.click();
    await dom.flush();
    expect(field().value).toBe(url);
    timers.fire(350);
    await dom.flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(dom.container.querySelector('.composer-preview b')?.textContent).toBe('Gym');
    await dom.rerender(null);
    await dom.mount(box());
    expect(hide()).not.toBeNull();
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url, expect.not.objectContaining({ noPreview: true }));
  });

  test('hiding a loading preview ignores its late result, and replacing the URL offers a new preview', async () => {
    using timers = holdTimers(350);
    const slow = Promise.withResolvers<{ title: string }>();
    answers.set(path, () => slow.promise);
    await dom.mount(box());
    await type(url);
    timers.fire(350);
    hide()!.click();
    await dom.flush();
    slow.resolve({ title: 'Old' });
    await dom.flush();
    expect(show()).not.toBeNull();
    expect(dom.container.querySelector('.composer-preview')?.textContent).not.toContain('Old');
    answers.set(path, () => ({ title: 'New' }));
    await type(url + '/new');
    timers.fire(350);
    await dom.flush();
    expect(dom.container.querySelector('.composer-preview')?.textContent).toContain('New');
    await type('no link');
    expect(dom.container.querySelector('.composer-preview')).toBeNull();
  });

  test('Signal skips files, code, edits and a disabled phone setting even with the removal capability', async () => {
    using timers = holdTimers(350);
    await dom.mount(box());
    await type('`' + url + '`');
    expect(hide()).toBeNull();
    setDraftFiles('cnv_1', [{ key: 1, file: new File(['abc'], 'notes.txt'), url: null, job: readyUpload() }]);
    await type(url);
    expect(hide()).toBeNull();
    editing.value = makeMsg('edit', 'idn_self', url);
    await dom.flush();
    setDraftFiles('cnv_1', []);
    await dom.flush();
    expect(hide()).toBeNull();
    as('signal', 'suppressEmbeds');
    editing.value = null;
    await dom.flush();
    expect(hide()).toBeNull();
    expect(timers.pending()).toEqual([]);
  });

  test('Discord previews a caption, skips bracketed links and removes all embeds only when asked', async () => {
    using timers = holdTimers(350);
    as('discord', 'suppressEmbeds');
    const body = `<https://example.org> meet at ${url}`;
    const requests: unknown[] = [];
    answers.set(path, (o) => {
      requests.push(o?.body);
      return { url, title: 'Hours' };
    });
    setDraftFiles('cnv_1', [{ key: 1, file: new File(['abc'], 'notes.txt'), url: null, job: readyUpload() }]);
    await dom.mount(box());
    await type('<https://example.org>');
    expect(hide()).toBeNull();
    await type(body);
    timers.fire(350);
    await dom.flush();
    expect(requests).toEqual([{ accountId: 'acc_1', url }]);
    expect(hide()?.title).toBe('Remove all embeds after sending');
    hide()!.click();
    await dom.flush();
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', body, expect.objectContaining({ noPreview: true, files: expect.any(Array) }));
  });

  test('the network can make its own card even if the hub found no metadata', async () => {
    using timers = holdTimers(350);
    as('telegram', 'suppressEmbeds');
    answers.set(path, () => null);
    await dom.mount(box());
    await type(url);
    timers.fire(350);
    await dom.flush();
    expect(hide()?.title).toContain('editing');
    expect(dom.container.querySelector('.composer-preview b')?.textContent).toBe('example.com');
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url, expect.not.objectContaining({ noPreview: true }));
    await type(url + '/new');
    hide()!.click();
    await dom.flush();
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url + '/new', expect.objectContaining({ noPreview: true }));
  });

  test('a reader-controlled preview is labeled as local and dismissal leaves the send alone', async () => {
    using timers = holdTimers(350);
    as('matrix');
    answers.set(path, () => ({ url, title: 'Gym' }));
    await dom.mount(box());
    await type(url);
    timers.fire(350);
    await dom.flush();
    expect(dom.container.querySelector('.composer-preview')?.textContent).toContain('Gym');
    expect(hide()?.title).toBe('Hide draft preview only');
    hide()!.click();
    await dom.flush();
    expect(show()?.textContent).toBe('Show');
    expect(dom.container.querySelector('.composer-preview')?.textContent).toContain('Hidden in draft only');
    fireKey(field(), 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledWith('cnv_1', url, expect.not.objectContaining({ noPreview: true }));
  });
});

describe('Clear text', () => {
  const clear = () => dom.container.querySelector<HTMLButtonElement>('button[aria-label="Clear text"]');
  const box = () => dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const key = 'dither-chat:draft:cnv_1';

  test('clears a restored draft, keeps the reply and file, and undoes with the original mention', async () => {
    const saved = 'First line\n<@identity:idn_self> ';
    localStorage.setItem(key, saved);
    const reply = makeMsg('m_1', 'idn_alice', 'Any notes?');
    setDraftFiles('cnv_1', [{ key: 1, file: new File(['abc'], 'notes.txt'), url: null, refused: 'Too large' }]);
    const clearReply = mock(() => {});
    await dom.mount(<Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={reply} clearReply={clearReply} />);
    const shown = box().value;
    expect(shown).toContain('First line');
    expect(shown).not.toContain('<@identity:');
    clear()!.click();
    await dom.flush();
    expect(box().value).toBe('');
    expect(dom.document.activeElement).toBe(box());
    expect(localStorage.getItem(key)).toBeNull();
    expect(clear()).toBeNull();
    expect(clearReply).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Replying to');
    expect(dom.container.textContent).toContain('notes.txt');
    expect(toasted).toHaveLength(1);
    expect(toasted[0].actionLabel).toBe('Undo');
    toasted[0].action!();
    await dom.flush();
    expect(box().value).toBe(shown);
    expect(localStorage.getItem(key)).toBe(saved);
  });

  test('clears pending input immediately and retires Undo on new input or a change of chat', async () => {
    const composer = (convId: string) => <Composer targets={{ convId }} placeholder="Message" reply={null} clearReply={() => {}} />;
    const input = (text: string) => {
      box().value = text;
      box().dispatchEvent(new Event('input', { bubbles: true }));
    };
    await dom.mount(composer('cnv_1'));
    expect(clear()).toBeNull();
    input('one');
    await dom.flush();
    input('one more word');
    clear()!.click();
    window.dispatchEvent(new Event('pagehide'));
    await dom.flush();
    expect(localStorage.getItem(key)).toBeNull();
    input('new');
    toasted[0].action!();
    expect(box().value).toBe('new');
    input('   ');
    await dom.flush();
    clear()!.click();
    await dom.rerender(composer('cnv_2'));
    toasted[1].action!();
    await dom.flush();
    expect(box().value).toBe('');
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem('dither-chat:draft:cnv_2')).toBeNull();
  });
});

describe('Composer edit-mode isolation, ArrowUp quick-edit, and route-aware Undo', () => {
  test('highlights edited message, isolates reply/files, switches primary button to Save edit, and supports ArrowUp', async () => {
    const mAlice = makeMsg('m_1', 'idn_alice', 'Can you send the notes?');
    const mMine = makeMsg('m_2', 'idn_self', 'Here is my original message to edit');
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [mAlice, mMine], hasMore: false, loading: false });

    // Attach a draft file so we can verify edit mode hides it and does not enable Save edit on empty text
    setDraftFiles('cnv_1', [{ key: 1, file: new File(['abc'], 'notes.txt', { type: 'text/plain' }), url: null, job: readyUpload() }]);

    await dom.mount(
      <div>
        <Timeline tkey="c:cnv_1" convIds={['cnv_1']} onReply={() => {}} />
        <Composer targets={{ convId: 'cnv_1' }} timeline="c:cnv_1" placeholder="Message #general" reply={mAlice} clearReply={() => {}} />
      </div>,
    );
    await dom.flush();

    // Before edit: reply bar and attached file are visible, primary button is Send
    expect(dom.container.querySelector('.composer-reply')?.textContent).toContain('Replying to');
    expect(dom.container.querySelector('.composer-files, .upload-row')).not.toBeNull();
    expect(dom.container.querySelector('button.send-btn')?.getAttribute('aria-label')).toBe('Send');
    expect(dom.container.querySelector('#m-m_2')?.classList.contains('editing')).toBe(false);

    // ArrowUp during IME composition must NOT enter edit mode
    const ta = dom.container.querySelector('.composer textarea') as HTMLTextAreaElement;
    ta.setSelectionRange(0, 0);
    fireKey(ta, 'ArrowUp', { isComposing: true });
    fireKey(ta, 'ArrowUp', { keyCode: 229 });
    await dom.flush();
    expect(editing.value).toBeNull();

    // Plain ArrowUp in empty composer edits latest editable own message (m_2)
    fireKey(ta, 'ArrowUp');
    await dom.flush();
    expect(editing.value?.id).toBe('m_2');

    // Timeline row gets .msg.editing; clickable edit snippet bar appears; reply bar & attachments hidden; button becomes Save edit
    expect(dom.container.querySelector('#m-m_2')?.classList.contains('editing')).toBe(true);
    const jumpBtn = dom.container.querySelector('.composer-reply.composer-edit .composer-edit-jump') as HTMLButtonElement | null;
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn!.textContent).toContain('Editing your message');
    expect(jumpBtn!.textContent).toContain('Here is my original message to edit');
    expect(dom.container.querySelector('button[aria-label="Clear text"]')).toBeNull();
    expect(dom.container.textContent).not.toContain('Replying to');
    expect(dom.container.querySelector('.composer-files, .upload-row')).toBeNull();

    const saveBtn = dom.container.querySelector('button.send-btn') as HTMLButtonElement;
    expect(saveBtn.classList.contains('editing')).toBe(true);
    expect(saveBtn.getAttribute('aria-label')).toBe('Save edit');
    expect(saveBtn.getAttribute('data-track')).toBe('save edit');
    expect(saveBtn.disabled).toBe(false);

    // Clearing edit text disables Save edit even though draft files exist
    ta.value = '   ';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();
    expect(saveBtn.disabled).toBe(true);

    // Escape cancels edit, restoring reply bar & attached files, and removes .msg.editing
    fireKey(ta, 'Escape');
    await dom.flush();
    expect(editing.value).toBeNull();
    expect(dom.container.querySelector('#m-m_2')?.classList.contains('editing')).toBe(false);
    expect(dom.container.querySelector('.composer-reply')?.textContent).toContain('Replying to');
    expect(dom.container.querySelector('button.send-btn')?.getAttribute('aria-label')).toBe('Send');
  });

  // Observe the committed composer before the next frame runs passive effects.
  const editBanner = (visible: boolean) => new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      if (!!dom.container.querySelector('.composer-edit') !== visible) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(dom.container, { childList: true, subtree: true });
  });

  test('selecting text as an edit opens keeps the selection through the next frame', async () => {
    await dom.mount(<Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} />);
    const ta = dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const opened = editBanner(true);
    const message = makeMsg('m_2', 'idn_self', 'Original body');
    editing.value = message;
    await opened;
    expect(ta.value).toBe(message.body);
    ta.select();
    await dom.flush();
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, message.body.length]);
    ta.setRangeText('Corrected body');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    fireKey(ta, 'Enter');
    expect(editMessage).toHaveBeenCalledWith(message, 'Corrected body');
    expect(send).not.toHaveBeenCalled();
  });

  test('an immediate save after opening an edit cannot replace the message with the draft', async () => {
    localStorage.setItem('dither-chat:draft:cnv_1', 'Unsent draft');
    await dom.mount(<Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} />);
    const ta = dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const opened = editBanner(true);
    editing.value = makeMsg('m_2', 'idn_self', 'Original body');
    await opened;
    expect(ta.value).toBe('Original body');
    fireKey(ta, 'Enter');
    await dom.flush();
    expect(ta.value).toBe('Unsent draft');
    expect(editMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  test('interrupting an edit restores the shared draft before Enter can send the edited words', async () => {
    localStorage.setItem('dither-chat:draft:stream:room', 'Shared draft');
    editing.value = makeMsg('m_2', 'idn_self', 'Original body');
    await dom.mount(<Composer targets={{ convId: 'cnv_1' }} draft="stream:room" placeholder="Message" reply={null} clearReply={() => {}} />);
    const ta = dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    expect(ta.value).toBe('Original body');
    const closed = editBanner(false);
    editing.value = null;
    await closed;
    expect(ta.value).toBe('Shared draft');
    fireKey(ta, 'Enter');
    await dom.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('cnv_1', 'Shared draft', expect.anything());
  });

  for (const key of ['Enter', 'Escape']) {
    test(`typing immediately after ${key} ends an edit keeps the new message`, async () => {
      const draft = key === 'Escape' ? 'Existing draft' : '';
      if (draft) localStorage.setItem('dither-chat:draft:cnv_1', draft);
      editing.value = makeMsg('m_2', 'idn_self', 'Original body');
      await dom.mount(<Composer targets={{ convId: 'cnv_1' }} placeholder="Message" reply={null} clearReply={() => {}} />);
      const ta = dom.container.querySelector<HTMLTextAreaElement>('.composer textarea')!;
      const input = (text: string) => {
        ta.value = text;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      };
      input('Corrected body');
      await dom.flush();

      const closed = editBanner(false);
      fireKey(ta, key);
      await closed;
      expect(ta.value).toBe(draft);
      expect(editMessage).toHaveBeenCalledTimes(key === 'Enter' ? 1 : 0);
      if (key === 'Enter') expect(editMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'm_2' }), 'Corrected body');
      input('Follow-up message');
      await dom.flush();
      expect(ta.value).toBe('Follow-up message');
      fireKey(ta, 'Enter');
      await dom.flush();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith('cnv_1', 'Follow-up message', expect.anything());
    });
  }

  test('dirty-edit Undo checks live route.value: restores in place on same route, navigates back after leaving/unmounting', async () => {
    const mMine = makeMsg('m_2', 'idn_self', 'Original body');
    timelines.set('c:cnv_1', { key: 'c:cnv_1', messages: [mMine], hasMore: false, loading: false });
    editing.value = mMine;

    await dom.mount(<Composer targets={{ convId: 'cnv_1' }} timeline="c:cnv_1" placeholder="Message #general" reply={null} clearReply={() => {}} />);
    await dom.flush();

    const ta = dom.container.querySelector('.composer textarea') as HTMLTextAreaElement;
    ta.value = 'Modified draft text';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();

    // Cancel dirty edit -> raises Undo toast
    const cancelBtn = dom.container.querySelector('button[data-track="cancel edit"]') as HTMLButtonElement;
    cancelBtn.click();
    await dom.flush();

    expect(editing.value).toBeNull();
    expect(toasted).toHaveLength(1);
    expect(toasted[0].title).toBe('Edit cancelled');
    expect(toasted[0].actionLabel).toBe('Undo');

    // Case 1: Undo while still on the same route restores editing in place without navigating
    toasted[0].action!();
    await dom.flush();
    expect(navigated).toEqual([]);
    expect(editing.value?.id).toBe('m_2');
    expect(editDrafts.get('m_2')).toBe('Modified draft text');

    // Cancel again, then unmount Composer and navigate away to Settings before clicking Undo!
    toasted.length = 0;
    const cancelBtn2 = dom.container.querySelector('button[data-track="cancel edit"]') as HTMLButtonElement;
    cancelBtn2.click();
    await dom.flush();
    expect(toasted).toHaveLength(1);

    await dom.mount(<div />); // unmount Composer completely
    route.value = { view: 'settings' };

    // Case 2: Undo checks live route.value (NOT stale ref) and navigates back via startEditing
    toasted[0].action!();
    expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_1' }]);
    expect(route.peek()).toEqual({ view: 'inbox', conv: 'cnv_1' });
    expect(editing.value?.id).toBe('m_2');
    expect(editDrafts.get('m_2')).toBe('Modified draft text');
  });
});

describe('onQuote forwarding in attachmentMenu, imageMenu, and linkMenu', () => {
  function findGoToReplied(items: MenuEntry[]) {
    const message = items.find((it) => 'sub' in it && it.label === 'Message actions');
    const actions = message && 'sub' in message ? message.sub! : items;
    return actions.find(
      (it): it is Extract<MenuEntry, { run?: () => void }> => 'label' in it && it.label === 'Go to Replied Message' && 'run' in it,
    );
  }

  test('a link keeps its own shortcuts separate from the message', () => {
    const m = makeMsg('m_link', 'idn_alice', 'https://discord.gg/example');
    const { items, link } = linkMenu(m.body, m);
    expect(link?.expanded).toBe(true);
    expect(link?.actions.map((it) => it.hint)).toEqual(['P', 'O', 'C']);
    expect(items).toContainEqual(expect.objectContaining({ label: 'Copy Text', hint: 'C' }));
    expect(linkMenu(m.body, null).items.some((it) => 'sub' in it)).toBe(false);
  });

  test('a folded address names the real host, excludes hidden spoilers and never guesses between links', () => {
    const m = makeMsg('m_link', 'idn_alice', 'See the guide');
    dom.container.innerHTML = '<div id="m-m_link"><div class="msg-body"><a href="https://example.org/path">example.net</a></div></div>';
    const body = dom.container.querySelector('.msg-body')!;
    expect(messageMenu(m).link).toMatchObject({ expanded: false, url: 'https://example.org/path', shown: 'example.net' });
    body.classList.add('spoiler');
    expect(messageMenu(m).link).toBeUndefined();
    body.classList.add('shown');
    body.append(body.firstChild!.cloneNode(true));
    expect(messageMenu(m).link).toBeUndefined();
    expect(linkMenu('https://example.org/path', m, undefined, undefined, 'example.net').link).toMatchObject({ expanded: true, shown: 'example.net' });
  });

  test('attachmentMenu, imageMenu, and linkMenu forward onQuote to Go to Replied Message', () => {
    const replyMsg = makeMsg('m_reply', 'idn_alice', 'Check this out', { replyToId: 'm_target' });
    const att: P.AttachmentView = {
      id: 'att_1',
      kind: 'image',
      url: 'https://example.com/pic.png',
      name: 'pic.png',
      mime: 'image/png',
      size: 1024,
      width: 100,
      height: 100,
    };

    const calls: string[] = [];
    const onQuote = (id: string) => calls.push(id);

    findGoToReplied(attachmentMenu(att, replyMsg, [], undefined, onQuote).items)!.run!();
    findGoToReplied(imageMenu('https://example.com/emb.png', 'emb.png', replyMsg, undefined, onQuote).items)!.run!();
    findGoToReplied(linkMenu('https://example.com', replyMsg, undefined, onQuote).items)!.run!();

    expect(calls).toEqual(['m_target', 'm_target', 'm_target']);
  });

  test('falls back to openMessage when onQuote is omitted', () => {
    const replyMsg = makeMsg('m_reply', 'idn_alice', 'See above', { replyToId: 'm_old' });
    quoted.set('m_old', makeMsg('m_old', 'idn_self', 'Original', { conversationId: 'cnv_other' }));

    findGoToReplied(linkMenu('https://example.com', replyMsg).items)!.run!();
    expect(navigated).toEqual([{ view: 'inbox', conv: 'cnv_other', msg: 'm_old' }]);
  });
});
