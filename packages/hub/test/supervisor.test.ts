/**
 * Unit tests for Supervisor WS ingress validation (`packages/hub/src/supervisor.ts`).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import type * as P from '@dither-chat/protocol';
import { Supervisor, type AdapterSocketData } from '../src/supervisor.ts';
import { Store } from '../src/store.ts';

let dir: string;
let store: Store;
let sup: Supervisor;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dither-supervisor-'));
  store = new Store(':memory:', () => null);
  sup = new Supervisor(store, {
    hubAdapterUrl: 'ws://127.0.0.1:1/adapter',
    dataDir: dir,
    repoRoot: dir,
    inproc: () => null,
    onFresh: () => {},
  });
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function fakeSocket(accountId: string): ServerWebSocket<AdapterSocketData> {
  return { data: { kind: 'adapter', accountId } } as unknown as ServerWebSocket<AdapterSocketData>;
}

test('receive validates inbound adapter frames, drops malformed payloads, and forwards valid gap/message events', () => {
  const acc = store.createAccount({ network: 'matrix', label: 'Test Matrix', color: '#0dbd8b', adapter: 'matrix' });
  const ws = fakeSocket(acc.id);

  const gaps: Extract<P.AdapterEvent, { t: 'gap' }>[] = [];
  sup.watch = {
    heard: () => {},
    queued: () => {},
    lost: () => {},
    gap: (_acc, ev) => gaps.push(ev),
    conversation: () => {},
    dropped: () => {},
    connection: () => {},
  };

  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  try {
    // Malformed JSON and invalid frame shapes are dropped safely.
    sup.receive(ws, '{bad json');
    sup.receive(ws, JSON.stringify({ t: 'unknown_event_type' }));
    sup.receive(ws, JSON.stringify({ t: 'message', message: { nativeId: 'm1' } }));
    sup.receive(ws, JSON.stringify({ t: 'gap', dropped: -3 }));

    expect(warnings.length).toBe(3);
    expect(gaps).toHaveLength(0);

    // Valid events ingest normally.
    sup.receive(ws, JSON.stringify({ t: 'hello', network: 'matrix', version: '0.1.0', capabilities: ['send'] }));
    sup.receive(ws, JSON.stringify({ t: 'gap', from: 1_700_000_000_000, to: 1_700_000_005_000, dropped: 7, note: 'queue overflow' }));
    sup.receive(ws, JSON.stringify({ t: 'identity', identity: { nativeId: '@alice:example.org', displayName: 'Alice' } }));
    sup.receive(ws, JSON.stringify({ t: 'conversation', conversation: { nativeId: '!room:example.org', shape: 'direct', participants: ['@alice:example.org'] } }));
    sup.receive(
      ws,
      JSON.stringify({
        t: 'message',
        message: { nativeId: '$ev1', conversation: '!room:example.org', author: '@alice:example.org', ts: 1_700_000_010_000, body: 'Validated hello' },
        live: true,
      }),
    );

    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ t: 'gap', dropped: 7 });
    const row = store.db.query('SELECT body FROM message WHERE native_id = ?').get('$ev1') as { body: string } | null;
    expect(row?.body).toBe('Validated hello');
  } finally {
    console.warn = realWarn;
  }
});
