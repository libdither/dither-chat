import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { phoneMock } from './fixtures/phone.ts';
import { db, navigated, resetStateMock, route, stateMock } from './fixtures/state.ts';

const send = mock(() => {});
mock.module('../src/state.ts', () => ({ ...stateMock(), send }));
mock.module('../src/phone.ts', phoneMock);
const native = await import('../src/android.ts');
const posts: unknown[] = [];
let deliver: (data: object) => void;
const bridge = native.createAndroidBridge({
  postMessage: (data) => posts.push(JSON.parse(data)),
  addEventListener: (_, receive) => { deliver = (msg) => receive({ data: JSON.stringify(msg) }); },
});
bridge.connect();
mock.module('../src/android.ts', () => ({ ...native, android: bridge }));
const { ShareTo } = await import('../src/ui/ShareTo.tsx');
const { Composer } = await import('../src/ui/Timeline.tsx');
const { clearAllDrafts, getDraftFiles } = await import('../src/composerDrafts.ts');
const { inboxSnap } = await import('../src/inbox.ts');
const { rankedDestinations, watchShareTargets } = await import('../src/shareTargets.ts');
const { notifyBootstrapReset } = await import('../src/versions.ts');
const { login } = await import('../src/login.ts');
const { channelView } = await import('../src/stream.ts');

let dom: DomEnv;
const realFetch = globalThis.fetch;
const files = [{ name: 'notes.txt', mime: 'text/plain' }, { name: 'plan.pdf', mime: 'application/pdf' }];
function chat(id: string, status: P.AccountView['status'], capabilities: P.Capability[]) {
  db.accounts.set(id, { id, network: 'matrix', label: 'Work', status, capabilities } as P.AccountView);
  db.conversations.set(id, {
    id, network: 'matrix', shape: 'channel', variant: 'text', name: id, spaceIds: [], participantIds: [], vantages: [{ accountId: id }],
  } as unknown as P.ConversationView);
}

beforeEach(() => {
  dom = createDom();
  resetStateMock();
  notifyBootstrapReset();
  inboxSnap.value = { v: 0, at: null, snap: null };
  bridge.fresh.value = false;
  clearAllDrafts();
  posts.length = 0;
  send.mockClear();
  bridge.share.value = null;
  bridge.sharedDraft.value = null;
  deliver({ t: 'info', opens: ['device'], device: { token: 'demo' } });
  chat('studio', 'online', ['send', 'sendMedia']);
  chat('library', 'online', ['send']);
  chat('away', 'offline', ['send', 'sendMedia']);
  route.value = { view: 'inbox' };
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await dom.cleanup();
  clearAllDrafts();
});

const firstRow = () => dom.document.querySelector<HTMLButtonElement>('.fwd-row')!;
const close = () => dom.document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
async function openShare(items = files, conversationId?: string) {
  deliver({ t: 'share', id: 7, files: items, text: 'Caption', conversationId });
  await dom.mount(<ShareTo share={bridge.share.peek()!} />);
}

test('reads in order only on selection, then appends to the chosen draft once without sending', async () => {
  const reads: string[] = [];
  globalThis.fetch = (async (url: string) => {
    reads.push(url);
    return new Response('');
  }) as typeof fetch;
  db.threads.set('studio', ['thread']);
  localStorage.setItem('dither-chat:draft:studio', 'Keep this');
  await openShare();
  expect(dom.document.querySelectorAll('.fwd-row')).toHaveLength(1);
  expect(firstRow().textContent).toContain('studio');
  expect(reads).toEqual([]);
  firstRow().click();
  await dom.flush();
  expect(reads).toEqual(['/__device/demo/share/7/0', '/__device/demo/share/7/1']);
  expect(posts).toEqual([{ t: 'share.done', id: 7 }]);
  expect(navigated).toEqual([{ view: 'inbox', conv: 'studio' }]);
  expect(channelView(db.conversations.get('studio'))).toBe('own');
  const composer = (convId: string) => <Composer targets={{ convId }} placeholder="Message" reply={null} clearReply={() => {}} />;
  await dom.rerender(composer('library'));
  expect(getDraftFiles('library')).toHaveLength(0);
  await dom.rerender(composer('studio'));
  expect(bridge.sharedDraft.peek()).toBeNull();
  expect(localStorage.getItem('dither-chat:draft:studio')).toBe('Keep this\nCaption');
  // Empty test files use the composer's normal refusal path and don't start an upload.
  expect(getDraftFiles('studio').map(({ file, refused }) => [file.name, file.type.split(';')[0], refused])).toEqual(files.map((f) => [f.name, f.mime, 'Empty file']));
  await dom.rerender(composer('studio'));
  expect(getDraftFiles('studio')).toHaveLength(2);
  expect(send).not.toHaveBeenCalled();
  route.value = { view: 'inbox' };
  expect(channelView(db.conversations.get('studio'))).toBe('stream');
});

test('cancel during a read drops the whole share, even if the provider answers afterwards', async () => {
  let resolve!: (r: Response) => void;
  const response = new Promise<Response>((done) => { resolve = done; });
  globalThis.fetch = ((_url: string) => response) as typeof fetch;
  await openShare();
  firstRow().click();
  close();
  resolve(new Response('late'));
  await dom.flush();
  expect(posts).toEqual([{ t: 'share.done', id: 7 }]);
  expect(bridge.sharedDraft.peek()).toBeNull();
  expect(navigated).toHaveLength(0);
});

test('an unreadable file leaves the picker open with no partial draft', async () => {
  globalThis.fetch = (async (url: string) => new Response('test', { status: url.endsWith('/0') ? 200 : 404 })) as typeof fetch;
  await openShare();
  firstRow().click();
  await dom.flush();
  expect(dom.document.querySelector('[role=status]')?.textContent).toContain('Could not read plan.pdf');
  expect(posts).toEqual([]);
  expect(navigated).toHaveLength(0);
  close();
  expect(bridge.share.peek()).toBeNull();
});

test('text can go to a text-only chat, and stale dismissals leave the next share alone', async () => {
  await openShare([]);
  const input = dom.document.querySelector<HTMLInputElement>('input[type=search]')!;
  input.value = 'library';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  expect(dom.document.querySelectorAll('.fwd-row')).toHaveLength(1);
  firstRow().click();
  expect(bridge.sharedDraft.peek()).toEqual({ convId: 'library', files: [], text: 'Caption' });
  deliver({ t: 'share', id: 8, files, text: '' });
  close();
  expect(bridge.share.peek()?.id).toBe(8);
  expect(posts).toEqual([{ t: 'share.done', id: 7 }]);
});

test('the picker and filtered matches follow the inbox, then unlisted channels by recency', async () => {
  const now = Date.now();
  for (const [id, age] of [['studio', 500], ['library', 100], ['art', 50], ['garden', 10]] as const) {
    if (!db.conversations.has(id)) chat(id, 'online', ['send']);
    Object.assign(db.conversations.get(id)!, { lastMessageAt: now - age });
    if (age < 100) db.conversations.get(id)!.spaceIds = ['rooms'];
    else db.conversations.get(id)!.name = 'Team ' + id;
  }
  inboxSnap.value = { v: 1, at: now, snap: { keys: ['studio', 'library'] } };
  const names = () => Array.from(dom.document.querySelectorAll('.fwd-row b'), (el) => el.textContent);
  await openShare([]);
  expect(names()).toEqual(['#Team studio', '#Team library', '#garden', '#art']);
  const input = dom.document.querySelector<HTMLInputElement>('input[type=search]')!;
  input.value = 'team';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await dom.flush();
  expect(names()).toEqual(['#Team studio', '#Team library']);
  inboxSnap.value = { v: 2, at: now, snap: { keys: ['library', 'studio'] } };
  await dom.flush();
  expect(names()).toEqual(['#Team library', '#Team studio']);
});

test('publish distinct recent inbox rows after sync, keep their capabilities and clear on sign-out', () => {
  const now = Date.now();
  chat('second', 'online', ['send']);
  chat('old', 'online', ['send']);
  for (const c of db.conversations.values()) c.lastMessageAt = c.id === 'old' ? 1 : now;
  db.persons.set('peer', { id: 'peer', name: 'Sam', identityIds: [] } as unknown as P.PersonView);
  for (const id of ['studio', 'second']) {
    Object.assign(db.conversations.get(id)!, { shape: 'direct', peerPersonId: 'peer', lastMessageAt: id === 'second' ? now - 1 : now });
  }
  inboxSnap.value = { v: 1, at: now, snap: { keys: ['old', 'away', 'person:peer', 'library'] } };
  expect(rankedDestinations(false).map(({ c }) => c.id)).toEqual(['old', 'studio', 'library', 'second']);
  const stop = watchShareTargets(bridge);
  try {
    deliver({ t: 'info', opens: ['share.targets'] });
    expect(posts).toEqual([]);
    bridge.fresh.value = true;
    const studio = { conversationId: 'studio', title: 'Sam', files: true };
    const library = { conversationId: 'library', title: 'library', files: false };
    expect(posts).toEqual([{ t: 'share.targets', items: [studio, library] }]);
    bridge.fresh.value = false;
    bridge.fresh.value = true;
    expect(posts).toHaveLength(1);
    inboxSnap.value = { v: 2, at: now, snap: { keys: ['library', 'person:peer'] } };
    login.value = { setup: false };
    expect(posts.slice(1)).toEqual([{ t: 'share.targets', items: [library, studio] }, { t: 'share.targets', items: [] }]);
  } finally {
    stop();
    login.value = null;
  }
});

test('a cold shortcut waits for sync then opens the chosen draft once without a picker or send', async () => {
  await openShare([], 'library');
  expect(navigated).toHaveLength(0);
  expect(firstRow()).toBeNull();
  bridge.fresh.value = true;
  await dom.flush();
  expect(bridge.sharedDraft.peek()).toEqual({ convId: 'library', text: 'Caption', files: [] });
  expect(navigated).toEqual([{ view: 'inbox', conv: 'library' }]);
  expect(posts).toEqual([{ t: 'share.done', id: 7 }]);
  expect(send).not.toHaveBeenCalled();
});

test('a file shortcut reads only once and rechecks the selected chat before attaching', async () => {
  let resolve!: (r: Response) => void;
  const reads: string[] = [];
  globalThis.fetch = ((url: string) => {
    reads.push(url);
    return new Promise<Response>((done) => { resolve = done; });
  }) as typeof fetch;
  bridge.fresh.value = true;
  await openShare(files.slice(0, 1), 'studio');
  expect(firstRow()).toBeNull();
  db.accounts.get('studio')!.status = 'offline';
  resolve(new Response('notes'));
  await dom.flush();
  expect(dom.document.querySelector('[role=status]')?.textContent).toContain('no longer available');
  expect(reads).toEqual(['/__device/demo/share/7/0']);
  expect(bridge.sharedDraft.peek()).toBeNull();
  expect(navigated).toHaveLength(0);
});

test('a stale file shortcut falls back to the picker without starting a read', async () => {
  const reads: string[] = [];
  globalThis.fetch = (async (url: string) => {
    reads.push(url);
    return new Response('file');
  }) as typeof fetch;
  bridge.fresh.value = true;
  await openShare(files, 'library');
  expect(reads).toEqual([]);
  expect(navigated).toHaveLength(0);
  expect(firstRow().textContent).toContain('studio');
  firstRow().click();
  await dom.flush();
  expect(reads).toEqual(['/__device/demo/share/7/0', '/__device/demo/share/7/1']);
  expect(bridge.sharedDraft.peek()?.convId).toBe('studio');
  expect(send).not.toHaveBeenCalled();
});
