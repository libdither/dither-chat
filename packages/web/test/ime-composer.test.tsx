/**
 * Unit tests verifying IME composition (`isComposing` and Safari `keyCode === 229`) guards in
 * Feed and Mail composers so pressing Enter/Ctrl+Enter or shortcuts during CJK composition
 * never submits prematurely or commits incomplete chips.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, asked, db, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { PostComposer } = await import('../src/ui/feed/Composer.tsx');
const { FeedPane } = await import('../src/ui/feed/FeedPage.tsx');
const { sources } = await import('../src/ui/feed/feedstate.ts');
const { mailCompose } = await import('../src/ui/mail/lazy.tsx');
await import('../src/ui/mail/Composer.tsx');
const { Composer: MailComposerCard } = await import('../src/ui/mail/ComposerCard.tsx');

let dom: DomEnv;

function fireKey(
  el: EventTarget,
  key: string,
  opts: { ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
  });
  if (opts.isComposing) Object.defineProperty(ev, 'isComposing', { value: true });
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  el.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  dom = createDom('http://localhost/#/inbox');
  resetStateMock();
  sources.value = null;
  mailCompose.value = null;
});

afterEach(async () => {
  mailCompose.value = null;
  sources.value = null;
  await dom.cleanup();
});

describe('IME composition guards in Feed composers', () => {
  test('PostComposer ignores Ctrl+Enter and Escape during IME composition (isComposing and keyCode 229)', async () => {
    let posted = 0;
    let cancelled = 0;
    answers.set('/api/posts/x/publish', () => ({ id: 'pst_new', text: 'nihongo', ts: 1_700_000_000_000 }));

    await dom.mount(
      <PostComposer
        network="x"
        target={{}}
        onPosted={() => posted++}
        onCancel={() => cancelled++}
      />,
    );

    const textarea = dom.container.querySelector('textarea.compose-text') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    textarea.value = '日本語';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();

    // IME Ctrl+Enter (isComposing: true) must NOT submit.
    const ev1 = fireKey(textarea, 'Enter', { ctrlKey: true, isComposing: true });
    expect(ev1.defaultPrevented).toBe(false);
    // Safari IME keyCode === 229 must NOT submit or cancel.
    const ev2 = fireKey(textarea, 'Enter', { metaKey: true, keyCode: 229 });
    expect(ev2.defaultPrevented).toBe(false);
    const evEsc = fireKey(textarea, 'Escape', { keyCode: 229 });
    expect(evEsc.defaultPrevented).toBe(false);
    await dom.flush();

    expect(asked.filter((p) => p.includes('/publish'))).toEqual([]);
    expect(posted).toBe(0);
    expect(cancelled).toBe(0);

    // Non-composing Ctrl+Enter submits normally.
    const evOk = fireKey(textarea, 'Enter', { ctrlKey: true });
    expect(evOk.defaultPrevented).toBe(true);
    await dom.flush();
    expect(asked.filter((p) => p.includes('/publish'))).toHaveLength(1);
    expect(posted).toBe(1);
  });

  test('FeedPage FeedComposer ignores Ctrl+Enter during IME composition', async () => {
    sources.value = {
      accounts: [{ accountId: 'acc_x', network: 'x', label: 'Demo', identityId: 'idn_1', home: true, online: true, publish: true, unpublish: true, media: true, poll: false, feedConvId: null }],
      mixes: [{ id: 'following', name: 'Following', order: 'newest', custom: false, sources: [{ accountId: 'acc_x', feed: 'following', share: 2 }] }],
      drafts: 0,
    };
    answers.set('/api/feed/sources', () => sources.value);
    answers.set('/api/feed/line?source=following', () => ({ entries: [], before: null, older: false, notes: [] }));
    answers.set('/api/feed/publish', () => ({ results: [{ accountId: 'acc_x', ok: true, post: { id: 'p1', text: 'ok', ts: 1 } }] }));

    await dom.mount(<FeedPane source="following" />);
    await dom.flush();

    const closed = dom.container.querySelector('.feed-compose-closed') as HTMLButtonElement | null;
    if (closed) {
      closed.click();
      await dom.flush();
    }
    const textarea = dom.container.querySelector('.feed-composer textarea.compose-text') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    textarea!.value = '漢字テスト';
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();

    // IME composition must not publish.
    fireKey(textarea!, 'Enter', { ctrlKey: true, isComposing: true });
    fireKey(textarea!, 'Enter', { ctrlKey: true, keyCode: 229 });
    await dom.flush();
    expect(asked.filter((p) => p === '/api/feed/publish')).toEqual([]);

    // Non-composing Ctrl+Enter publishes normally.
    const evOk = fireKey(textarea!, 'Enter', { ctrlKey: true });
    expect(evOk.defaultPrevented).toBe(true);
    await dom.flush();
    expect(asked.filter((p) => p === '/api/feed/publish')).toHaveLength(1);
  });
});

describe('IME composition guards in Mail composer', () => {
  test('Mail AddressField ignores Enter during IME composition (isComposing and keyCode 229)', async () => {
    const mailAcc: P.MailAccountView = {
      id: 'macc_1',
      kind: 'gmail',
      label: 'Demo Mail',
      address: 'demo@example.test',
      name: 'Demo',
      status: 'online',
      send: { can: true },
    } as unknown as P.MailAccountView;
    db.mail.accounts.set(mailAcc.id, mailAcc);
    const draft: P.MailDraft = {
      kind: 'new',
      accountId: 'macc_1',
      replyTo: null,
      from: 'demo@example.test',
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      text: '',
      html: '',
      quote: false,
      files: [],
      forwardParts: [],
    };
    await dom.mount(<MailComposerCard open={{ seq: 1, kind: 'new', accountId: 'macc_1', draftKey: 'd_ime_test', draft }} />);
    await dom.flush();

    const toInput = dom.container.querySelector('.mc-addr-input') as HTMLInputElement | null;
    expect(toInput).not.toBeNull();
    toInput!.value = 'alice@example.test';
    toInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await dom.flush();

    // IME Enter must NOT prematurely commit chip.
    const ime1 = fireKey(toInput!, 'Enter', { isComposing: true });
    expect(ime1.defaultPrevented).toBe(false);
    const ime2 = fireKey(toInput!, 'Enter', { keyCode: 229 });
    expect(ime2.defaultPrevented).toBe(false);
    await dom.flush();
    expect(dom.container.querySelectorAll('.mc-chip')).toHaveLength(0);

    // Non-composing Enter commits the address into a chip.
    const ok = fireKey(toInput!, 'Enter');
    expect(ok.defaultPrevented).toBe(true);
    await dom.flush();
    expect(dom.container.querySelectorAll('.mc-chip')).toHaveLength(1);
  });

  test('Mail Composer window shortcut (c) ignores IME composition events', async () => {
    const mailAcc: P.MailAccountView = {
      id: 'macc_1',
      kind: 'gmail',
      label: 'Demo Mail',
      address: 'demo@example.test',
      name: 'Demo',
      status: 'online',
      send: { can: true },
    } as unknown as P.MailAccountView;
    db.mail.accounts.set(mailAcc.id, mailAcc);
    const { route } = await import('../src/state.ts');
    route.value = { view: 'inbox', mail: 'v:updates:*' };

    fireKey(window, 'c', { isComposing: true });
    fireKey(window, 'c', { keyCode: 229 });
    expect(mailCompose.value).toBeNull();
  });
});
