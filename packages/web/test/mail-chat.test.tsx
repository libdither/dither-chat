/**
 * DOM rendering tests for src/ui/MailChat.tsx.
 * Covers MailWords (plain, formatted blocks, empty, long/show-all, deferred loading),
 * SubjectTag, MailThreadHeader, MailThreadLead, SubjectChip, MailSends, and BackBar.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { answers, db, resetStateMock, selfIds, stateMock, timelines, toasted } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
mock.module('../src/phone.ts', phoneMock);

const { db: storeDb, timelines: storeTimelines } = await import('../src/store.ts');
const { personTimelineKey } = await import('../src/model/conversation.ts');
const { emptyDb } = await import('../src/syncmodel.ts');
const { changed, flush, mailChanged } = await import('../src/versions.ts');
const { chatSends, countdownsShown } = await import('../src/mail/chats.ts');
const { editFromChat, sendFromChat } = await import('../src/mail/chatsend.ts');
const { focusPair, focusedPair } = await import('../src/ui/Pairs.tsx');
const { useComposerDraft } = await import('../src/ui/composer/draft.ts');
const { mailPost } = await import('../src/ui/composer/mail.tsx');
const { chooseThread, needsRecipients, openSubject, packDraft, readBox, replyOf, restoreMailReply, setTarget, subjectOf } = await import('../src/mail/threadReply.ts');
const { bodies, details } = await import('../src/mail/held.ts');
const { fileViewer } = await import('../src/files.ts');
const { viewer } = await import('../src/viewer.ts');
const { mailLinkMenu } = await import('../src/ui/mail/linkOut.tsx');
const { setDesk } = await import('../src/desk.ts');
const { TextBody } = await import('../src/ui/mail/TextBody.tsx');
const { mergePage } = await import('../src/mail/model.ts');
const { tierHeading, TriageWhy } = await import('../src/ui/Marks.tsx');
const { ThreadList } = await import('../src/ui/mail/ThreadList.tsx');
const { MailFiles } = await import('../src/ui/mail/MailFiles.tsx');
const { closeMenu, contextMenu } = await import('../src/ui/menuState.tsx');
const {
  BackBar,
  MailSends,
  MailThreadHeader,
  MailThreadLead,
  MailWords,
  SubjectChip,
  SubjectTag,
  answerEveryone,
  clearJumpHighlights,
  follow,
  mailMessageMenu,
  onlyOf,
  threadPlaceholder,
} = await import('../src/ui/MailChat.tsx');

let dom: DomEnv;
let realFetch: typeof fetch;

function seedMailWorld() {
  const acc1 = { id: 'macc_1', label: 'Personal', address: 'me@example.com', name: 'Me' } as unknown as P.MailAccountView;
  const acc2 = { id: 'macc_2', label: 'Work', address: 'work@example.com', name: 'Work Me' } as unknown as P.MailAccountView;
  db.mail.accounts.set('macc_1', acc1);
  storeDb.mail.accounts.set('macc_1', acc1);
  db.mail.accounts.set('macc_2', acc2);
  storeDb.mail.accounts.set('macc_2', acc2);

  const thread1: P.MailThreadView = {
    id: 'mth_1',
    accountId: 'macc_1',
    subject: 'Re: Quarterly Plan',
    snippet: 'Looks good to me',
    from: [
      { name: 'Alice Rivera', email: 'alice@example.com' },
      { name: 'Bob Chen', email: 'bob@example.com' },
      { name: 'Cara Diaz', email: 'cara@example.com' },
    ],
    count: 3,
    participants: 4,
    unread: false,
    starred: false,
    roles: ['inbox'],
    mailboxIds: ['mb_inbox'],
    lastAt: 1_700_000_000_000,
    hasAttachments: false,
    personIds: [],
  } as unknown as P.MailThreadView;

  const threadArchived: P.MailThreadView = {
    ...thread1,
    id: 'mth_arch',
    subject: 'Old Receipt',
    roles: ['archive'],
  } as unknown as P.MailThreadView;

  db.mail.threads.set(thread1.id, thread1);
  storeDb.mail.threads.set(thread1.id, thread1);
  db.mail.threads.set(threadArchived.id, threadArchived);
  storeDb.mail.threads.set(threadArchived.id, threadArchived);

  changed('meta');
  mailChanged();
  flush();
}

function makeMailMsg(id: string, body: string, mailExtra: Partial<NonNullable<P.MessageView['mail']>> = {}): P.MessageView {
  return {
    id,
    conversationId: 'mth_1',
    network: 'email',
    nativeId: id,
    authorId: null,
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
    mail: {
      accountId: 'macc_1',
      threadId: 'mth_1',
      messageId: `<${id}@example.com>`,
      place: 'mth_1',
      subject: 'Re: Quarterly Plan',
      from: { name: 'Alice Rivera', email: 'alice@example.com' },
      to: [
        { name: 'Me', email: 'me@example.com' },
        { name: 'Bob Chen', email: 'bob@example.com' },
      ],
      cc: [{ name: 'Cara Diaz', email: 'cara@example.com' }],
      quoted: false,
      rich: false,
      bodyState: 'cached',
      hasAttachments: false,
      ...mailExtra,
    },
  } as unknown as P.MessageView;
}

beforeEach(() => {
  dom = createDom();
  realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  resetStateMock();
  Object.assign(storeDb, emptyDb());
  storeTimelines.clear();
  chatSends.clear();
  closeMenu();
  clearJumpHighlights();
  answerEveryone('mth_1');
  setTarget('email:macc_1:alice@example.com');
  seedMailWorld();
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  bodies.clear();
  details.clear();
  fileViewer.value = null;
  viewer.value = null;
  resetStateMock();
  Object.assign(storeDb, emptyDb());
  storeTimelines.clear();
  chatSends.clear();
  closeMenu();
  clearJumpHighlights();
  answerEveryone('mth_1');
  setTarget('email:macc_1:alice@example.com');
  changed('meta');
  mailChanged();
  flush();
  await dom.cleanup();
});

test('warming a person with only email uses the same timeline as opening their chat', () => {
  const id = 'email:macc_1:peer@example.com';
  storeDb.mail.chats.set(id, { id, personId: 'one', accountId: 'macc_1' } as P.MailChatView);
  mailChanged();
  flush();
  expect(personTimelineKey('one')).toBe('p:one');
  expect(personTimelineKey('other')).toBeNull();
});

test('mail notification details distinguish the rating from what the hub sent', () => {
  for (const decision of ['push', 'quiet', 'digest'] as const) {
    expect(tierHeading({ decision, delivered: false, loudness: 100 })).toBe('No notification sent');
  }
  expect(tierHeading({ decision: 'push', delivered: true, loudness: 100 })).toBe('Alert sent');
  expect(tierHeading({ decision: 'quiet', delivered: true, loudness: 60 })).toBe('Silent notification sent');
  expect(tierHeading({ decision: 'push' })).not.toContain('notified you');
});

test('the bell shows the delivery result and the original rating, even before loudness was stored', async () => {
  const triage: P.TriageView = { decision: 'push', delivered: false, score: 1, decidedBy: 'rules', feedback: null, reasons: ['Came in late'] };
  await import('../src/ui/Loudness.tsx');
  answers.set('/api/messages/mml_late/loudness', () => ({ band: 'sound', loudness: 100, live: true, reasons: [] }));
  await dom.mount(<TriageWhy m={{ id: 'mml_late', triage: { ...triage, loudness: 100 } }} />);
  expect(dom.container.querySelector('.menu-title')?.textContent).toBe('No notification sent');
  expect(dom.container.querySelector('li')?.textContent).toBe('Came in late');
  expect(dom.container.querySelector('.loud-head b')?.textContent).toBe('Rating · Sound');
  answers.set('/api/messages/mml_legacy/loudness', () => null);
  await dom.rerender(<TriageWhy m={{ id: 'mml_legacy', triage }} />);
  expect(dom.container.querySelector('.menu-title')?.textContent).toContain('Rating · Sound');
  expect(dom.container.querySelector('.loud-head')).toBeNull();
});

test('a rated email has one Notification action even before its thread loads, and the mark goes to that message', async () => {
  const m = makeMailMsg('mml_selected', 'Plans', { threadId: 'mth_outside' });
  const notification = () => mailMessageMenu(m, () => {}).items.filter((e) => 'track' in e && e.track === 'mail: triage');
  expect(notification()).toHaveLength(0);
  m.triage = { decision: 'silent', score: null, decidedBy: 'rules', feedback: null, reasons: ['Selected email'] };
  expect(notification()).toHaveLength(0);
  for (const decision of ['drop', 'digest', 'quiet', 'push'] as const) {
    m.triage = { ...m.triage, decision };
    expect(notification()).toHaveLength(1);
  }

  const key = 'p:peer';
  const held = [m, ...Array.from({ length: 60 }, (_, i) => makeMailMsg('other_' + i, 'Later'))];
  timelines.set(key, { key, messages: held, hasMore: true, loading: false });
  const entry = notification()[0];
  if (!('run' in entry) || !entry.run) throw new Error('Missing notification action');
  expect(entry.label).toBe('Notification');
  entry.run();
  const row = contextMenu.value?.items[0];
  if (row?.kind !== 'row') throw new Error('Missing notification details');
  const sent: unknown[] = [];
  answers.set('/api/messages/mml_selected/loudness', () => null);
  answers.set('/api/loudness/answers', (o) => sent.push(o?.body));
  await dom.mount(<>{row.render(closeMenu, true)}</>);
  expect(dom.container.querySelector('.triage-pop li')?.textContent).toBe('Selected email');
  expect(dom.container.querySelector('[data-mark="louder"]')).not.toBeNull();
  dom.container.querySelector<HTMLButtonElement>('[data-mark="quieter"]')!.click();
  expect(held[0].triage?.marks).toEqual({ alert: false, less: true });
  expect(held[1].triage).toBeUndefined();
  await dom.flush();
  expect(sent).toEqual([expect.objectContaining({ messageId: m.id, answer: 'quieter' })]);
  expect(contextMenu.value).toBeNull();

  selfIds.add('own');
  m.authorId = 'own';
  expect(notification()).toHaveLength(0);
});

test('once mail loads, feedback appears once alongside filing and can switch in both directions', async () => {
  const { preloadMail } = await import('../src/ui/mail/lazy.tsx');
  await preloadMail();
  const account = db.mail.accounts.get('macc_1')!;
  account.level = 'write';
  for (const role of ['archive', 'trash'] as const)
    db.mail.mailboxes.set(role, { id: role, accountId: account.id, role } as P.MailboxView);
  const m = makeMailMsg('mml_loaded', 'Plans');
  m.triage = { decision: 'quiet', score: null, decidedBy: 'rules', feedback: null, reasons: [] };
  const key = 'c:mth_1';
  const held = [m];
  timelines.set(key, { key, messages: held, hasMore: false, loading: false });
  const entries = mailMessageMenu(m, () => {}).items.flatMap((e) => 'track' in e ? [e.track] : []);
  for (const name of ['mail: triage', 'mail thread: archive', 'mail thread: star', 'mail thread: trash'])
    expect(entries.filter((x) => x === name)).toHaveLength(1);

  const { answer } = await import('../src/loudness.ts');
  answers.set('/api/loudness/answers', () => ({ ok: true }));
  await answer(held[0], 'louder');
  expect(held[0].triage?.marks).toEqual({ alert: true });
  await answer(held[0], 'quieter');
  expect(held[0].triage?.marks).toEqual({ less: true });
  await answer(held[0], 'louder');
  expect(held[0].triage?.marks).toEqual({ alert: true });
  await answer(held[0], 'quieter', 'person');
  expect(held[0].triage?.marks).toEqual({ alert: true });
  answers.set('/api/loudness/answers', () => { throw new Error('Offline'); });
  await answer(held[0], 'quieter');
  expect(held[0].triage?.marks).toEqual({ alert: true });
});

test('overlapping mail choices roll back to the last saved mark if both requests fail', async () => {
  const { answer } = await import('../src/loudness.ts');
  const { withMailMarks } = await import('../src/mail/feedback.ts');
  const m = makeMailMsg('mml_pending', 'Plans');
  m.triage = { decision: 'push', score: null, decidedBy: 'rules', feedback: null, reasons: [] };
  const key = 'c:mth_1';
  const messages = [m];
  timelines.set(key, { key, messages, hasMore: false, loading: false });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  answers.set('/api/loudness/answers', () => first.promise);
  const louder = answer(m, 'louder');
  const page = await withMailMarks(Promise.resolve({ messages: [structuredClone(m)], identities: [], hasMore: false }));
  expect(page.messages[0].triage?.marks).toEqual({ alert: true });
  answers.set('/api/loudness/answers', () => {
    started.resolve();
    return second.promise;
  });
  const quieter = answer(messages[0], 'quieter');
  first.reject(new Error('Offline'));
  await started.promise;
  expect(messages[0].triage?.marks).toEqual({ alert: false, less: true });
  second.reject(new Error('Offline'));
  await Promise.all([louder, quieter]);
  expect(messages[0].triage?.marks).toEqual({});
});

test('reopening a cached mail list mounts the threads at the new scroll position', async () => {
  for (const account of db.mail.accounts.values()) account.sync = { phase: 'idle', synced: 0, oldest: null };
  const list = 'v:all:*';
  const base = db.mail.threads.get('mth_1')!;
  const threads = Array.from({ length: 120 }, (_, i) => ({ ...base, id: `mth_row_${i}`, lastAt: base.lastAt - i }));
  mergePage(db.mail, list, { threads, next: null, complete: true, pending: false }, false);
  const view = () => (
    <div class="side-scroll">
      <ThreadList list={list} />
    </div>
  );
  await dom.mount(view());
  await dom.rerender(null);
  await dom.rerender(view());
  const scroller = dom.container.querySelector<HTMLElement>('.side-scroll')!;
  const row = (i: number) => scroller.querySelector(`[data-thread="mth_row_${i}"]`);
  expect(row(0)).not.toBeNull();
  expect(row(80)).toBeNull();
  scroller.scrollTop = 80 * 68;
  scroller.dispatchEvent(new Event('scroll'));
  await dom.flush();
  expect(row(80)).not.toBeNull();
  expect(row(0)).toBeNull();
});

test('MailWords renders formatted blocks, empty state, signature fold, long Show all toggle, and deferred preview', async () => {
  const formatted = makeMailMsg('mml_blocks', 'Summary', {
    blocks: [
      { t: 'h', level: 2, c: ['Invoice Summary'] },
      { t: 'p', c: ['Please review ', { t: 'b', c: ['item #1'] }, ' at ', { t: 'a', href: 'https://example.com/inv', c: ['Portal'] }] },
      { t: 'grid', head: true, rows: [[['Item'], ['Total']], [['Hosting'], ['$42.00']]] },
      { t: 'list', ordered: false, items: [[{ t: 'p', c: ['Paid in full'] }]] },
      { t: 'img', alt: 'Company logo', w: 200, h: 80 },
    ],
    blocksFoot: 4,
  });

  await dom.mount(<MailWords m={formatted} />);
  expect(dom.container.querySelector('.mail-h2')?.textContent).toBe('Invoice Summary');
  expect(dom.container.querySelector('b')?.textContent).toBe('item #1');
  expect(dom.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/inv');
  expect(dom.container.querySelector('td.end')?.textContent).toBe('$42.00');
  expect(dom.container.querySelector('ul.mail-wlist')?.textContent).toContain('Paid in full');

  // Footer block is folded behind the … button and revealed on click.
  const dots = dom.container.querySelector('button.mail-quote-dots') as HTMLButtonElement | null;
  expect(dots).not.toBeNull();
  expect(dom.container.querySelector('.mail-rest')).toBeNull();
  dots!.click();
  await dom.flush();
  expect(dom.container.querySelector('.mail-rest')?.textContent).toContain('Company logo');

  // Empty text mail without attachments renders "No text".
  const emptyMsg = makeMailMsg('mml_empty', '', { bodyState: 'cached', hasAttachments: false });
  await dom.rerender(<MailWords m={emptyMsg} />);
  expect(dom.container.querySelector('.mail-words-empty')?.textContent).toBe('No text');

  // Deferred long mail shows .mail-later slice before intersection.
  const laterMsg = makeMailMsg('mml_later', 'A'.repeat(500), { blocksLater: true });
  await dom.rerender(<MailWords m={laterMsg} />);
  const laterEl = dom.container.querySelector('.mail-later');
  expect(laterEl).not.toBeNull();
  expect(laterEl?.textContent?.length).toBe(400);

  // Long formatted mail renders Show all / Show less toggle and remembers per-message expansion.
  const longMsg = makeMailMsg(`mml_long_${crypto.randomUUID().slice(0, 8)}`, 'Long text', {
    blocks: [{ t: 'p', c: ['Word '.repeat(600)] }],
  });
  await dom.rerender(<MailWords m={longMsg} />);
  const toggleBtn = dom.container.querySelector('button[data-track="mail show all"]') as HTMLButtonElement | null;
  expect(toggleBtn?.textContent).toBe('Show all');
  toggleBtn!.click();
  await dom.flush();
  const lessBtn = dom.container.querySelector('button[data-track="mail show all"]') as HTMLButtonElement | null;
  expect(lessBtn?.textContent).toBe('Show less');
  lessBtn!.click();
  await dom.flush();
  expect(dom.container.querySelector('button[data-track="mail show all"]')?.textContent).toBe('Show all');
});

test('plain and quoted mail links wait for a choice and Shift-click reaches the desktop helper exactly once', async () => {
  const url = 'https://events.example/plan';
  const m = makeMailMsg('letter', `See ${url}.`);
  const body = { messageId: m.id, text: m.body, quoteAt: null } as P.MailBodyView;
  await dom.mount(<><MailWords m={m} /><TextBody body={body} message={{} as P.MailMessageView} account={undefined} /></>);
  const links = dom.container.querySelectorAll<HTMLAnchorElement>('a');
  expect(links).toHaveLength(2);
  const opens: string[] = [];
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/open')) opens.push(JSON.parse(String(init?.body)).url);
    return Response.json({});
  }) as typeof fetch;
  window.open = mock(() => null);
  setDesk({ port: 0, token: 'demo', links: true, files: false });
  try {
    for (const link of links) {
      expect(link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false);
      expect(contextMenu.value?.items).toContainEqual(expect.objectContaining({ label: 'Copy Link' }));
      closeMenu();
      expect(opens).toEqual([]);
      expect(link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))).toBe(false);
      expect(contextMenu.value).toBeNull();
      expect(opens.splice(0)).toEqual([url]);
    }
    await dom.flush();
    expect(window.open).not.toHaveBeenCalled();
  } finally {
    setDesk(null);
  }
});

test('inline pictures open at the selected image, with only loaded pictures from that email', async () => {
  const first = '/api/mail/messages/letter/cid/plan';
  const second = '/api/mail/img/letter.photo.signature';
  const m = makeMailMsg('letter', 'Pictures', {
    blocks: [
      { t: 'img', src: first, alt: 'Floor plan' },
      { t: 'img', alt: 'Held' },
      { t: 'img', src: '/api/mail/img/letter.pending.signature' },
      { t: 'img', src: second, alt: 'Front', href: 'https://house.example/front' },
    ],
  });
  await dom.mount(<><div class="msg"><MailWords m={m} /></div><div class="msg"><img class="mail-pic" src={first} /></div></>);
  const [plan, , front, other] = dom.container.querySelectorAll<HTMLImageElement>('img.mail-pic');
  for (const img of [plan, front, other]) {
    for (const key of ['naturalWidth', 'naturalHeight', 'offsetWidth', 'offsetHeight']) Object.defineProperty(img, key, { value: 300 });
  }
  expect(dom.container.querySelector('.mail-pic.held')?.textContent).toContain('Held');
  plan.closest('button')!.click();
  expect(viewer.peek()?.images.map((img) => img.url)).toEqual([first, second]);
  expect(viewer.peek()?.index).toBe(0);
  viewer.value = null;
  const link = front.closest('a')!;
  expect(link.getAttribute('href')).toBe('https://house.example/front');
  front.click();
  expect(contextMenu.value?.items).toContainEqual(expect.objectContaining({ label: 'Open Link' }));
  closeMenu();
  const menu = await mailLinkMenu(link, m.id, mailMessageMenu(m, () => {}));
  expect(menu.items).toContainEqual(expect.objectContaining({ label: 'Open Link' }));
  const open = menu.items.find((item) => 'label' in item && item.label === 'Open Image');
  if (!open || !('run' in open)) throw new Error('missing picture action');
  open.run!();
  expect(viewer.peek()?.index).toBe(1);
  expect(viewer.peek()?.images[1]).toMatchObject({ name: 'Front', url: second });
});

test('holding a mail link keeps the mail actions and the same destination warning as a click', async () => {
  const m = makeMailMsg('mml_links', 'Schedule', {
    blocks: [
      { t: 'p', c: [{ t: 'a', href: 'https://events.example/plan', c: ['Schedule'] }] },
      { t: 'p', c: [{ t: 'a', href: 'https://events.example/rsvp', c: [{ t: 'b', c: ['https://club.example/rsvp'] }] }] },
    ],
  });
  await dom.mount(<MailWords m={m} />);
  const [plan, rsvp] = dom.container.querySelectorAll<HTMLAnchorElement>('.mail-words a');
  const reply = mock(() => {});
  const plain = await mailLinkMenu(plan, m.id, mailMessageMenu(m, reply));
  const held = await mailLinkMenu(rsvp, m.id, mailMessageMenu(m, reply));
  for (const menu of [plain, held]) {
    const actions = menu?.items.find((item) => 'sub' in item && item.sub);
    if (!actions || !('sub' in actions)) throw new Error('missing mail actions');
    expect(actions.sub).toContainEqual(expect.objectContaining({ label: 'Reply', run: reply }));
    expect(actions.sub).toContainEqual(expect.objectContaining({ label: 'Reply all in the full editor' }));
  }
  expect(plain?.items).toContainEqual(expect.objectContaining({ label: 'Open Link' }));
  rsvp.click();
  for (const menu of [held, contextMenu.value]) {
    expect(menu?.items).toContainEqual(expect.objectContaining({ label: 'Open events.example' }));
    expect(menu?.items).not.toContainEqual(expect.objectContaining({ label: 'Open Link' }));
    const warning = menu?.items[0];
    if (warning?.kind !== 'row') throw new Error('missing warning');
    await dom.rerender(<>{warning.render(closeMenu, true)}</>);
    expect(dom.container.textContent).toContain('shows club.example but goes to events.example');
  }
});

test('holding a mail file loaded after the timeline opens the same part as a click', async () => {
  const m = makeMailMsg('mml_parts', 'Notes', { hasAttachments: true });
  const part = { id: 'part', url: '/api/mail/part', infoUrl: '/api/mail/part/info', name: 'notes.txt', mime: 'text/plain', size: 10, inline: false };
  const body = { messageId: m.id, text: m.body, attachments: [part] } as P.MailBodyView;
  bodies.set(m.id, body);
  await dom.mount(<MailFiles body={body} />);
  const link = dom.container.querySelector<HTMLAnchorElement>('.mail-files a')!;
  link.click();
  const clicked = fileViewer.value;
  expect(clicked?.att.infoUrl).toBe(part.infoUrl);
  fileViewer.value = null;
  const menu = await mailLinkMenu(link, m.id, mailMessageMenu(m, () => {}));
  const view = menu.items.find((item) => 'label' in item && item.label === 'View File');
  if (!view || !('run' in view)) throw new Error('missing viewer action');
  view.run!();
  expect(fileViewer.peek()).toEqual(clicked);
});

test('SubjectTag, MailThreadHeader, and MailThreadLead render thread metadata, people count, and Only recipient switching', async () => {
  const m = makeMailMsg('mml_sub', 'Hello', {
    subject: 'Re: Quarterly Plan',
    only: [{ name: 'Alice Rivera', email: 'alice@example.com' }],
  });
  await dom.mount(<SubjectTag m={m} />);
  expect(dom.container.querySelector('.mail-tag .route-label')?.textContent).toBe('Quarterly Plan');
  expect(dom.container.querySelector('.mail-only')?.textContent).toBe('to Alice only');

  const mArch = makeMailMsg('mml_arch', 'Receipt', { threadId: 'mth_arch', subject: 'Old Receipt' });
  await dom.rerender(<SubjectTag m={mArch} />);
  expect(dom.container.querySelector('.mail-tag')?.getAttribute('title')).toContain('(archived)');

  const threadConv = {
    id: 'mth_1',
    network: 'email',
    shape: 'group',
    variant: 'text',
    name: 'Quarterly Plan',
    participantIds: [],
    vantages: [{ accountId: 'macc_1', unread: 0, mentions: 0, lastReadTs: null }],
  } as unknown as P.ConversationView;

  let backed = 0;
  await dom.rerender(<MailThreadHeader c={threadConv} onBack={() => backed++} />);
  expect(dom.container.querySelector('.mail-subject')?.textContent).toBe('Quarterly Plan');
  expect(dom.container.querySelector('.mail-people-names')?.textContent).toBe('Alice Rivera, Bob Chen');
  expect(dom.container.querySelector('.mail-people-more')?.textContent).toBe('+1');
  expect(dom.container.querySelector('.mail-thread-account')?.textContent).toContain('me@example.com');

  const backBtn = dom.container.querySelector('button[aria-label="Back"]') as HTMLButtonElement;
  backBtn.click();
  expect(backed).toBe(1);

  // MailThreadLead shows Everyone · 3 and allows restricting reply to a single recipient.
  storeTimelines.set('c:mth_1', { key: 'c:mth_1', messages: [m], hasMore: false, loading: false });
  await dom.rerender(<MailThreadLead c={threadConv} tkey="c:mth_1" />);
  const leadBtn = dom.container.querySelector('button[data-track="mail recipients"]') as HTMLButtonElement;
  expect(leadBtn.textContent).toContain('Everyone · 3');
  expect(threadPlaceholder('mth_1')).toBe('Reply to everyone');

  leadBtn.click();
  await dom.flush();
  const onlyAlice = (contextMenu.value?.items ?? []).find((it) => 'label' in it && it.label === 'Only Alice' && 'run' in it);
  expect(onlyAlice).toBeDefined();
  if (onlyAlice && 'run' in onlyAlice && onlyAlice.run) onlyAlice.run();
  await dom.flush();
  expect(onlyOf('mth_1')?.email).toBe('alice@example.com');
  expect(threadPlaceholder('mth_1')).toBe('Reply to Alice only');
  expect(dom.container.querySelector('button[data-track="mail recipients"]')?.textContent).toContain('Only Alice');
});

test('private and reply-all drafts round trip. Missing or malformed recipients always need review', () => {
  const key = 'dither-chat:draft:mth_1';
  const message = makeMailMsg('mml_original', 'Hello');
  for (const only of [null, message.mail!.from]) {
    const target = { messageId: message.id, only };
    localStorage.setItem(key, packDraft('mth_1', 'My draft', target));
    expect(readBox('mth_1')).toEqual({ text: 'My draft', target });
  }
  for (const target of [null, undefined, { messageId: message.id }, { messageId: message.id, only: {} }]) {
    localStorage.setItem(key, '\0mail:' + JSON.stringify({ text: 'Recover me', target }));
    expect(readBox('mth_1')).toEqual({ text: 'Recover me', target: { messageId: null, only: null } });
  }
  localStorage.setItem(key, '\0mail:{');
  expect(readBox('mth_1').target).toEqual({ messageId: null, only: null });
});

test('the box retains a private pick on navigation, restores a late Undo and clears an in-flight send on its own route', async () => {
  const place = 'mth_1';
  const message = makeMailMsg('mml_original', 'Hello');
  const target = { messageId: message.id, only: message.mail!.from };
  const draft = { replyTo: message.id, to: [target.only] } as P.MailDraft;
  let box!: ReturnType<typeof useComposerDraft>;
  function Box({ id }: { id: string }) {
    box = useComposerDraft({ convId: id, reply: null, onEdit() {}, queuedSend: false, canAttach: false, addFiles: async () => {} });
    return <textarea ref={box.taRef} value={box.text} onInput={(e) => box.type(e.currentTarget.value, { fromInput: true })} />;
  }
  storeTimelines.set('c:' + place, { key: 'c:' + place, messages: [message], hasMore: false, loading: false });
  await dom.mount(<Box id={place} />);
  setTarget(place, target);
  await dom.rerender(<Box id="other" />);
  await dom.rerender(<Box id={place} />);
  expect(onlyOf(place)).toEqual(target.only);
  box.type('A note');
  expect(readBox(place)).toEqual({ text: 'A note', target });
  expect(restoreMailReply(place, 'Earlier note', draft, true)).toBe(false);
  expect(box.textNow.current).toBe('A note');
  const sent = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  box.postDraft(() => { started.resolve(); return sent.promise; }, 'A note', [], () => {});
  await started.promise;
  await dom.rerender(<Box id="other" />);
  await dom.rerender(<Box id={place} />);
  sent.resolve(true);
  await dom.flush();
  expect(box.textNow.current).toBe('');
  expect(replyOf(place)).toBeUndefined();
  await dom.rerender(<Box id="other" />);
  expect(restoreMailReply(place, 'A note', draft, true)).toBe(true);
  expect(box.textNow.current).toBe('');
  await dom.rerender(<Box id={place} />);
  expect(box.textNow.current).toBe('A note');
  expect(onlyOf(place)).toEqual(target.only);
  box.clearText();
  toasted.find((t) => t.title === 'Text cleared')?.action?.();
  expect(readBox(place)).toEqual({ text: 'A note', target });
  box.type('');
  box.type('Reply all');
  expect(replyOf(place)).toEqual({ messageId: message.id, only: null });
  setTarget(place, target);
  await dom.flush();
  expect(readBox(place)).toEqual({ text: 'Reply all', target });
});

test('reply all needs a new choice if an incoming mail adds a recipient or an old draft has no saved audience', async () => {
  const place = 'mth_1';
  const first = makeMailMsg('mml_original', 'Hello');
  const next = makeMailMsg('mml_new', 'Adding someone', { cc: [{ name: 'Dana', email: 'dana@example.com' }] });
  setTarget(place, { messageId: first.id, only: null });
  expect(needsRecipients(place, first)).toBe(false);
  expect(needsRecipients(place, next)).toBe(true);
  expect(await mailPost(place, 'c:' + place, next)('Draft')).toBe(false);
  expect(toasted.map((t) => t.title)).toEqual(['Review recipients']);
  const tkey = 'c:' + place;
  storeTimelines.set(tkey, { key: tkey, messages: [first, next], hasMore: false, loading: false });
  const c = { id: place, participantIds: [] } as unknown as P.ConversationView;
  await dom.rerender(<MailThreadLead c={c} tkey={tkey} />);
  const button = dom.container.querySelector<HTMLButtonElement>('[data-track="mail recipients"]')!;
  expect(button.textContent).toContain('Review recipients');
  await dom.rerender(<MailThreadLead c={c} tkey={tkey} reply={first} />);
  expect(button.textContent).not.toContain('Review recipients');
  await dom.rerender(<MailThreadLead c={c} tkey={tkey} />);
  button.click();
  await dom.flush();
  expect(contextMenu.value?.items.some((it) => 'track' in it && it.track === 'full editor')).toBe(false);
  const everyone = contextMenu.value?.items.find((it) => 'label' in it && it.label === 'Everyone');
  if (everyone && 'run' in everyone) everyone.run?.();
  expect(needsRecipients(place, next)).toBe(false);
  localStorage.setItem('dither-chat:draft:' + place, 'Saved text');
  const saved = readBox(place);
  expect(saved.text).toBe('Saved text');
  setTarget(place, saved.target);
  expect(needsRecipients(place, next)).toBe(true);
});

test('an unrelated thread cannot take over a reply, including after a reload or Undo', async () => {
  const route = 'email:macc_1:alice@example.com';
  const original = { threadId: 'mth_1', subject: null };
  const ch = { id: route, accountId: 'macc_1', threadIds: ['mth_1'] } as P.MailChatView;
  storeDb.mail.chats.set(route, ch);
  let box!: ReturnType<typeof useComposerDraft>;
  function Box({ reply = null }: { reply?: P.MessageView | null }) {
    box = useComposerDraft({ convId: route, reply, onEdit() {}, queuedSend: false, canAttach: false, addFiles: async () => {} });
    return <textarea ref={box.taRef} value={box.text} />;
  }
  await dom.mount(<Box />);
  openSubject(route, 'mth_older');
  expect(subjectOf(route).threadId).toBe('mth_older');
  openSubject(route);
  expect(subjectOf(route)).toEqual(original);
  chooseThread(route, original.threadId);
  box.type('Dinner sounds good');
  ch.threadIds.unshift('mth_other');
  openSubject(route, 'mth_other');
  expect(subjectOf(route)).toEqual(original);
  await dom.rerender(null);
  setTarget(route);
  await dom.rerender(<Box />);
  expect(subjectOf(route)).toEqual(original);
  expect(box.textNow.current).toBe('Dinner sounds good');
  box.type('', { sent: true });
  expect(subjectOf(route)).toEqual(original);
  box.type('Follow-up');
  box.type('', { fromInput: true });
  expect(subjectOf(route).threadId).toBe('mth_other');
  const reply = { replyTo: 'mml_dinner' } as P.MailDraft;
  expect(restoreMailReply(route, 'Reply', reply, false, original.threadId)).toBe(true);
  expect(subjectOf(route)).toEqual({ ...original, messageId: 'mml_dinner' });
  box.type('');
  const fresh = { threadId: null, subject: 'A new conversation' };
  expect(restoreMailReply(route, 'New', { subject: fresh.subject, replyTo: null } as P.MailDraft, false)).toBe(true);
  expect(subjectOf(route)).toEqual(fresh);
  expect(readBox(route)).toEqual({ text: 'New', target: fresh });
  setTarget(route, { ...fresh, subject: 'Another subject' });
  await dom.flush();
  const previous = { ...fresh, subject: 'Another subject' };
  expect(readBox(route).target).toEqual(previous);
  await dom.rerender(<Box reply={makeMailMsg('mml_reply', 'A reply')} />);
  expect(readBox(route).target).toEqual({ ...original, messageId: 'mml_reply' });
  await dom.rerender(<Box />);
  expect(subjectOf(route)).toEqual(previous);
  expect(readBox(route).target).toEqual(previous);
});

test('a thread link selects its email route. Only a new subject follows the draft between accounts', () => {
  const from = 'email:macc_1:alice@example.com';
  const to = 'email:macc_2:alice@example.com';
  const key = (id: string) => 'dither-chat:draft:' + id;
  const fresh = { threadId: null, subject: 'Dinner' };
  setTarget(from, fresh);
  localStorage.setItem(key(from), packDraft(from, 'Friday'));
  focusPair('per_alice', from, to, 'mth_first');
  expect(readBox(to)).toEqual({ text: 'Friday', target: fresh });
  expect(readBox(from).text).toBe('');
  expect(subjectOf(from).subject).toBeNull();
  const routes = [{ id: from }, { id: to }] as P.ConversationView[];
  expect(focusedPair('per_alice', routes, from, 'mth_first').id).toBe(to);
  expect(focusedPair('per_alice', routes, from, 'mth_second').id).toBe(from);
  localStorage.setItem(key(to), packDraft(to, 'Tuesday', { threadId: 'mth_other', subject: null }));
  focusPair('per_alice', to, from);
  expect(readBox(from)).toEqual({ text: 'Tuesday', target: { threadId: null, subject: null } });
  focusPair('per_alice', from, 'signal_route');
  expect(localStorage.getItem(key('signal_route'))).toBe('Tuesday');
});

test('a missing reply reference cannot start a new message in the quick box or full editor', async () => {
  const place = 'email:macc_1:alice@example.com';
  db.mail.chats.set(place, { id: place, accountId: 'macc_1', threadIds: ['mth_1'] } as P.MailChatView);
  globalThis.fetch = (async () => Response.json({ drafts: [], messages: [] })) as unknown as typeof fetch;
  const pending = { place, threadId: 'mth_1', subject: null, text: 'Wait for the thread', latest: null };
  const error = { ok: false as const, error: 'Could not load the selected message. Choose a thread or try again.' };
  expect(await sendFromChat(pending)).toEqual(error);
  expect(await editFromChat(pending)).toEqual(error);
  expect(chatSends.size).toBe(0);
});

test('off-page replies load the selected thread, honor an exact reference and never substitute another message', async () => {
  const place = 'email:macc_1:alice@example.com';
  const threadId = 'mth_older';
  db.mail.chats.set(place, { id: place, accountId: 'macc_1', threadIds: ['mth_latest', threadId] } as P.MailChatView);
  const messages = ['mml_one', 'mml_two'].map((id) => ({ id, threadId, accountId: 'macc_1' }));
  const sent: string[] = [];
  let loads = 0;
  answers.set('/api/mail/send', (init) => {
    sent.push((init?.body as P.MailSendRequest).replyTo!);
    return { ok: true, item: null };
  });
  globalThis.fetch = (async (path: string) => {
    if (path === '/api/mail/threads/mth_older?quiet=1') {
      loads++;
      return Response.json({ messages });
    }
    if (path.startsWith('/api/mail/compose?')) {
      const message = new URLSearchParams(path.split('?')[1]).get('message');
      return Response.json({ draftKey: 't:' + threadId, draft: { replyTo: message, subject: 'Re: Dinner' } });
    }
    return Response.json({ drafts: [] });
  }) as unknown as typeof fetch;
  const o = { place, text: 'Reply', threadId };
  expect(await sendFromChat(o)).toEqual({ ok: true });
  expect((await sendFromChat({ ...o, reference: 'mml_one' })).ok).toBe(true);
  expect(loads).toBe(1);
  expect((await sendFromChat({ ...o, reference: 'mml_gone' })).ok).toBe(false);
  expect(sent).toEqual(['mml_two', 'mml_one']);
});

test('SubjectChip, MailSends, and BackBar render interactive email route controls and outbox states', async () => {
  const routeId = 'email:macc_1:alice@example.com';
  const chatView: P.MailChatView = {
    id: routeId,
    accountId: 'macc_1',
    address: 'alice@example.com',
    personId: 'per_alice',
    identityId: 'idn_alice',
    subject: 'Quarterly Plan',
    threadIds: ['mth_1'],
    unread: 0,
    preview: 'Looks good',
    lastFromMe: false,
    lastAt: 1_700_000_000_000,
  } as unknown as P.MailChatView;
  db.mail.chats.set(routeId, chatView);
  storeDb.mail.chats.set(routeId, chatView);

  await dom.mount(<SubjectChip routeId={routeId} subjects={[{ threadId: 'mth_1', subject: 'Quarterly Plan' }]} />);
  expect(dom.container.querySelector('.mail-pill')?.textContent).toContain('Quarterly Plan');

  // Switching to a new subject renders an input field; typing updates the pick and Escape cancels it.
  setTarget(routeId, { threadId: null, subject: '' });
  await dom.flush();
  const input = dom.container.querySelector('input[aria-label="Subject of a new thread"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  input.value = 'Launch Checklist';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  expect((dom.container.querySelector('input[aria-label="Subject of a new thread"]') as HTMLInputElement).value).toBe('Launch Checklist');

  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await dom.flush();
  expect(dom.container.querySelector('input[aria-label="Subject of a new thread"]')).toBeNull();

  // MailSends renders held and failed outbox items, and nothing when empty.
  await dom.rerender(<MailSends places={['mth_1']} held={[]} />);
  expect(dom.container.querySelector('.mail-sends')).toBeNull();

  storeDb.mail.outbox.set('out_1', { id: 'out_1', clientId: 'cli_1', accountId: 'macc_1', threadId: 'mth_1', subject: 'Quarterly Plan', state: 'held', holdUntil: Date.now() + 8000, error: null, sentMessageId: null } as unknown as P.MailOutboxView);
  storeDb.mail.outbox.set('out_2', { id: 'out_2', clientId: 'cli_2', accountId: 'macc_1', threadId: 'mth_1', subject: 'Quarterly Plan', state: 'failed', holdUntil: null, error: 'SMTP refused', sentMessageId: null } as unknown as P.MailOutboxView);
  chatSends.set('cli_1', { place: 'mth_1', text: 'Draft reply waiting', subject: 'Quarterly Plan', ts: 1_700_000_000_000 });
  chatSends.set('cli_2', { place: 'mth_1', text: 'Failed reply', subject: 'Quarterly Plan', ts: 1_700_000_001_000 });
  mailChanged();
  flush();
  await dom.rerender(<MailSends places={['mth_1']} held={[]} />);
  const rows = [...dom.container.querySelectorAll('.mail-send')];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toContain('Draft reply waiting');
  expect(rows[0]?.textContent).toContain('Undo');
  expect([...countdownsShown.value]).toEqual(['out_1']);
  expect(rows[1]?.textContent).toContain('Not sent: SMTP refused');
  expect(rows[1]?.textContent).toContain('Dismiss');

  // BackBar shows back navigation + unshade action when follow() is active.
  follow('mth_1', 'Alice Rivera', 'mml_1', ['mml_2']);
  await dom.rerender(<BackBar place="mth_1" />);
  expect(countdownsShown.value.size).toBe(0);
  expect(dom.container.querySelector('.back-bar-go')?.textContent).toContain('Back to Alice Rivera');
  const unshadeBtn = dom.container.querySelector('.back-bar-clear') as HTMLButtonElement;
  expect(unshadeBtn.textContent).toContain('Unshade (2)');
  unshadeBtn.click();
  await dom.flush();
  expect(dom.container.querySelector('.back-bar-clear')).toBeNull();
});
