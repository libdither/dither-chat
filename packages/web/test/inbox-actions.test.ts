import { expect, mock, test } from 'bun:test';
import { applyEventTo } from '../src/syncmodel.ts';
import { changed } from '../src/versions.ts';
import { db, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);
const { approvalChats } = await import('../src/approvals.ts');
const { inboxRows } = await import('../src/model/inbox.ts');

test('approval and request rows use the supplied attention scores, with a fallback for older hubs', () => {
  const previous = { approvals: approvalChats.peek(), requests: db.requests, attention: db.attention };
  const at = Date.now();
  const id = 'apv_chat:example';
  try {
    db.attention = new Map();
    approvalChats.value = [{ id, name: 'Example', slug: 'example', waiting: 1, unread: 1, lastAt: at,
      lastTitle: '', lastPreview: '', lastKind: 'alert', lastState: 'waiting', lastAction: null, lastFromMe: false, hasPhoneOnly: false }];
    db.requests = [{ id: 'one', nativeId: 'one', network: 'matrix', accountId: 'demo', kind: 'message',
      from: null, target: null, ts: at, answers: [], warning: null }];
    const score = (key: string) => inboxRows().find((row) => row.key === key)?.score;
    expect(score(id)).toBeGreaterThan(0);
    expect(score('requests')).toBeGreaterThan(0);
    applyEventTo(db, { t: 'attention', items: [
      { id, kind: 'approval', score: 7, reasons: [], needs: true, owedSince: at, at },
      { id: 'requests', kind: 'requests', score: 95, reasons: [], needs: true, owedSince: at, at },
    ], removed: [] });
    changed('list');
    expect(score(id)).toBe(7);
    expect(score('requests')).toBe(95);
  } finally {
    db.requests = previous.requests;
    db.attention = previous.attention;
    approvalChats.value = previous.approvals;
    changed('meta');
  }
});
