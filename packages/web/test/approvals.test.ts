import { beforeEach, expect, mock, test } from 'bun:test';
import { answers, asked, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);

const { cachedApprovalChat, loadApprovalChat } = await import('../src/approvals.ts');
const { eventHooks, openFromNotification } = stateMock();

beforeEach(() => {
  resetStateMock();
});

test('loadApprovalChat caches per slug, deduplicates concurrent fetches, and warms on notify and notification open', async () => {
  let hits = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  answers.set('/api/approvals/chats/deploys', async () => {
    hits++;
    await gate;
    return { chat: { id: 'apv_chat:deploys', slug: 'deploys', name: 'Deploys' }, items: [], deskOnline: true };
  });

  // Two concurrent loads for the same slug share one in-flight HTTP request.
  const p1 = loadApprovalChat('deploys');
  const p2 = loadApprovalChat('deploys');
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(hits).toBe(1);
  expect(r1).toBe(r2);
  expect(cachedApprovalChat('deploys')?.chat.name).toBe('Deploys');

  // Notification event warms the target approval chat payload in the background.
  const warmed = Promise.withResolvers<void>();
  answers.set('/api/approvals/chats', () => ({ chats: [] }));
  answers.set('/api/approvals/chats/alerts', () => {
    warmed.resolve();
    return { chat: { id: 'apv_chat:alerts', slug: 'alerts', name: 'Alerts' }, items: [], deskOnline: false };
  });
  for (const h of eventHooks) h({ t: 'notify', title: 'Alert', body: 'disk', approvalChat: 'apv_chat:alerts', reasons: [] } as any);
  await warmed.promise;
  await Promise.resolve();
  expect(cachedApprovalChat('alerts')?.chat.name).toBe('Alerts');

  // External notification open warms an uncached approval chat synchronously via openRouteHooks.
  const opened = Promise.withResolvers<void>();
  answers.set('/api/approvals/chats/review', () => {
    opened.resolve();
    return { chat: { id: 'apv_chat:review', slug: 'review', name: 'Code review' }, items: [], deskOnline: true };
  });
  openFromNotification('#/inbox/c/apv_chat:review?n=nid_5');
  await opened.promise;
  await Promise.resolve();
  expect(asked).toContain('/api/approvals/chats/review');
  expect(cachedApprovalChat('review')?.chat.name).toBe('Code review');
});
