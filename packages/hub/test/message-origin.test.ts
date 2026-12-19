/**
 * Message send origin: distinguishing messages sent through this hub (dither-chat) from self-authored messages sent
 * from the platform's own app, including echo-before-RPC ordering, cutoff guards, history, migration backfill, and
 * cleanup.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hubId } from '@dither-chat/protocol/ids';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

describe('message origin tracking', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dither-origin-'));
  let store: Store;
  let hub: HubServer;
  let url = '';
  let acc: AccountRow;
  let convNative = 'dm:peer';
  let convId = hubId('cnv', 'signal', convNative);
  let seq = 0;
  let onCommand: (cmd: any) => Promise<unknown> = async () => ({ nativeId: `hub-${++seq}` });

  beforeAll(() => {
    store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
    const sup = {
      authorize: () => null,
      online: () => true,
      command: async (_account: string, cmd: any) => onCommand(cmd),
    } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
    const port = hub.start().port!;
    url = `http://127.0.0.1:${port}`;
    const created = store.createAccount({ network: 'signal', label: 'Me', color: '#000', adapter: 'signal' });
    store.ingest(created, { t: 'hello', network: 'signal', version: '1', capabilities: ['send', 'forward', 'pollCreate'] as any });
    store.ingest(created, { t: 'status', status: 'online', self: { nativeId: 'self-1', isSelf: true, displayName: 'Me' } });
    acc = store.account(created.id)!;
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: convNative, shape: 'direct', participants: ['self-1', 'peer-1'] } });
    store.setOriginTrackedSince(1_700_000_000_000);
  });

  afterAll(() => {
    hub.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const ingestSelf = (nativeId: string, ts: number, extra?: Record<string, unknown>, kind: 'text' | 'system' | 'call' = 'text') => {
    store.ingest(acc, { t: 'message', live: true, message: { nativeId, conversation: convNative, author: 'self-1', ts, kind, body: `msg ${nativeId}`, ...(extra ? { extra } : {}) } });
    return hubId('msg', 'signal', nativeId);
  };

  test('marks self messages sent outside dither-chat after cutoff, omits for dither-chat and pre-cutoff', () => {
    const t0 = 1_700_000_000_000;
    const oldId = ingestSelf('old-1', t0 - 1_000);
    const otherNative = 'peer-msg-1';
    store.ingest(acc, { t: 'message', live: true, message: { nativeId: otherNative, conversation: convNative, author: 'peer-1', ts: t0 + 1_000, kind: 'text', body: 'hi from peer' } });
    const otherId = hubId('msg', 'signal', otherNative);

    const extId = ingestSelf('ext-1', t0 + 2_000);
    const ditherId = hubId('msg', 'signal', 'dither-1');
    store.recordSentHere(ditherId, t0 + 3_000);
    ingestSelf('dither-1', t0 + 3_000);

    const sysId = ingestSelf('sys-1', t0 + 4_000, undefined, 'system');
    const callId = ingestSelf('call-1', t0 + 5_000, undefined, 'call');
    const smsId = ingestSelf('sms-1', t0 + 6_000, { sms: 'sms' });

    const byId = new Map(store.messages(convId, null, 50).messages.map((m) => [m.id, m]));
    expect(byId.get(oldId)?.sentFrom).toBeUndefined();
    expect(byId.get(otherId)?.sentFrom).toBeUndefined();
    expect(byId.get(extId)?.sentFrom).toBe('platform');
    expect(byId.get(ditherId)?.sentFrom).toBeUndefined();
    expect(byId.get(sysId)?.sentFrom).toBeUndefined();
    expect(byId.get(callId)?.sentFrom).toBeUndefined();
    expect(byId.get(smsId)?.sentFrom).toBeUndefined();

    // History explicitly distinguishes dither vs platform, and omits for older / others / system.
    expect(store.messageHistory(oldId)?.sentFrom).toBeUndefined();
    expect(store.messageHistory(otherId)?.sentFrom).toBeUndefined();
    expect(store.messageHistory(extId)?.sentFrom).toBe('platform');
    expect(store.messageHistory(ditherId)?.sentFrom).toBe('dither');
    expect(store.messageHistory(sysId)?.sentFrom).toBeUndefined();
    expect(store.messageHistory(smsId)?.sentFrom).toBeUndefined();
  });

  test('does not flash as platform when echo arrives before send RPC resolves, and flushes concurrent external sends', async () => {
    const t = 1_700_000_050_000;
    let sawDuringFlight: string | undefined = 'unset';
    let concurrentExtId = '';
    let concurrentDuringFlight: string | undefined = 'unset';

    onCommand = async (cmd) => {
      if (cmd.t === 'send') {
        const nid = 'race-hub-1';
        // Echo of our own send arrives BEFORE the RPC returns.
        const mid = ingestSelf(nid, t);
        sawDuringFlight = store.messages(convId, null, 50).messages.find((m) => m.id === mid)?.sentFrom;
        // Another self message from the official app also arrives during the same in-flight window.
        concurrentExtId = ingestSelf('race-ext-1', t + 10);
        concurrentDuringFlight = store.messages(convId, null, 50).messages.find((m) => m.id === concurrentExtId)?.sentFrom;
        return { nativeId: nid };
      }
      return {};
    };

    const res = await fetch(`${url}/api/conversations/${convId}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hello from dither' }),
    });
    expect(res.ok).toBe(true);
    const data = (await res.json()) as { messageId: string };

    // Neither flashed as 'platform' while the send was in flight.
    expect(sawDuringFlight).toBeUndefined();
    expect(concurrentDuringFlight).toBeUndefined();

    // After RPC completes: our send stays unmarked (dither), while the concurrent external message resolves to 'platform'.
    const byId = new Map(store.messages(convId, null, 50).messages.map((m) => [m.id, m]));
    expect(byId.get(data.messageId)?.sentFrom).toBeUndefined();
    expect(store.messageHistory(data.messageId)?.sentFrom).toBe('dither');
    expect(byId.get(concurrentExtId)?.sentFrom).toBe('platform');
    expect(store.messageHistory(concurrentExtId)?.sentFrom).toBe('platform');
  });

  test('records origin for forwards and polls sent through the hub', async () => {
    const t = 1_700_000_080_000;
    const srcId = ingestSelf('fwd-src-1', t);
    onCommand = async (cmd) => {
      if (cmd.t === 'forward') {
        ingestSelf('fwd-out-1', t + 100);
        return { nativeId: 'fwd-out-1' };
      }
      if (cmd.t === 'pollCreate') {
        ingestSelf('poll-out-1', t + 200);
        return { nativeId: 'poll-out-1' };
      }
      return {};
    };

    const fwdRes = await fetch(`${url}/api/messages/${srcId}/forward`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: [{ conversationId: convId }] }),
    });
    expect(fwdRes.ok).toBe(true);

    const pollRes = await fetch(`${url}/api/conversations/${convId}/polls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Coffee?', options: ['Yes', 'Later'] }),
    });
    expect(pollRes.ok).toBe(true);

    const fwdId = hubId('msg', 'signal', 'fwd-out-1');
    const pollId = hubId('msg', 'signal', 'poll-out-1');
    const byId = new Map(store.messages(convId, null, 50).messages.map((m) => [m.id, m]));
    expect(byId.get(fwdId)?.sentFrom).toBeUndefined();
    expect(byId.get(pollId)?.sentFrom).toBeUndefined();
    expect(store.messageHistory(fwdId)?.sentFrom).toBe('dither');
    expect(store.messageHistory(pollId)?.sentFrom).toBe('dither');
  });

  test('startup migration backfills message_sent_here from send_queue and forward_sent and sets cutoff', () => {
    const migDir = mkdtempSync(join(tmpdir(), 'dither-origin-mig-'));
    try {
      const dbPath = join(migDir, 'hub.sqlite');
      // Initialize a database, then simulate pre-migration state by clearing origin_tracked_since & message_sent_here.
      const s1 = new Store(dbPath, mediaSigner('s'));
      const a = s1.createAccount({ network: 'signal', label: 'A', color: '#000', adapter: 'signal' });
      s1.ingest(a, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
      const accRow = s1.account(a.id)!;
      s1.ingest(accRow, { t: 'conversation', conversation: { nativeId: 'c1', shape: 'direct', participants: ['me', 'them'] } });
      const cid = hubId('cnv', 'signal', 'c1');
      const m1 = hubId('msg', 'signal', 'sq-1');
      const m2 = hubId('msg', 'signal', 'fw-1');
      s1.db.query(`INSERT INTO send_queue (client_id, seq, conversation_id, body, pressed_at, state, message_id, updated_at) VALUES ('cl-1', 1, ?, 'hi', 1000, 'sent', ?, 1001)`).run(cid, m1);
      s1.db.query(`INSERT INTO forward_sent (message_id, data, created_at) VALUES (?, '{}', 1002)`).run(m2);
      s1.db.exec(`DELETE FROM message_sent_here; DELETE FROM meta WHERE key = 'origin_tracked_since';`);
      s1.db.close();

      // Reopen: migration should backfill both and set origin_tracked_since.
      const s2 = new Store(dbPath, mediaSigner('s'));
      const ids = (s2.db.query('SELECT message_id FROM message_sent_here ORDER BY message_id').all() as { message_id: string }[]).map((r) => r.message_id);
      expect(ids).toEqual([m1, m2].sort());
      const since = s2.db.query(`SELECT value FROM meta WHERE key = 'origin_tracked_since'`).get() as { value: string } | null;
      expect(Number(since?.value)).toBeGreaterThan(0);
      s2.db.close();
    } finally {
      rmSync(migDir, { recursive: true, force: true });
    }
  });
});
