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
async function openShare(items = files) {
  deliver({ t: 'share', id: 7, files: items, text: 'Caption' });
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
