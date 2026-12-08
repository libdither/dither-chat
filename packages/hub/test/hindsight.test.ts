import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hindsight } from '../src/hindsight.ts';
import { Store } from '../src/store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('hindsight.ts passive worth estimation & on-demand calibration', () => {
  test('estimates chat worth passively from proactive opens, two-way replies, and flags ambiguous passive dwell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-hindsight-beh-'));
    const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
      const liveAcc = store.account(acc.id)!;
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'sam', displayName: 'Sam', contact: true } });
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'kim', displayName: 'Kim' } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['me', 'sam'] } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'grp1', shape: 'group', name: 'Topic room', participants: ['me', 'sam', 'kim'] } });
      const convs = store.raw<{ id: string; native_id: string }>('SELECT id, native_id FROM conversation');
      const cidDm = convs.find((c) => c.native_id === 'dm1')!.id;
      const cidGrp = convs.find((c) => c.native_id === 'grp1')!.id;

      const now = 1_760_000_000_000;
      const insVisit = store.db.query(
        `INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, active, source, sent, updated_at)
         VALUES (?, 'dev', 'conversation', ?, ?, ?, ?, ?, 1, ?)`,
      );
      // dm1: 10 proactive opens + active two-way conversation -> confident high worth
      for (let i = 0; i < 10; i++) {
        const t = now - (i + 1) * 8 * HOUR;
        insVisit.run(`vdm_${i}`, cidDm, t, t + 2 * MIN, 120, 'inbox', t + 2 * MIN);
        store.ingest(liveAcc, { t: 'message', message: { nativeId: `mdm_s_${i}`, conversation: 'dm1', author: 'sam', ts: t - 5 * MIN, body: 'hey' } });
        store.ingest(liveAcc, { t: 'message', message: { nativeId: `mdm_m_${i}`, conversation: 'dm1', author: 'me', ts: t, body: 'hi' } });
      }

      // grp1: 25 messages from others, 0 replies, 8 minutes passive reading -> ambiguous dwell (high uncertainty)
      for (let i = 0; i < 25; i++) {
        const t = now - (i + 1) * 3 * HOUR;
        store.ingest(liveAcc, { t: 'message', message: { nativeId: `mgrp_${i}`, conversation: 'grp1', author: 'kim', ts: t, body: 'update' } });
      }
      insVisit.run('vgrp_1', cidGrp, now - 2 * HOUR, now - 2 * HOUR + 8 * MIN, 480, 'inbox', now - 2 * HOUR + 8 * MIN);

      const h = new Hindsight(store.db);
      const dmWorth = h.worthDetail(cidDm, null, now);
      expect(dmWorth.multiplier).toBeGreaterThan(1.1);
      expect(dmWorth.highUncertainty).toBe(false);
      expect(dmWorth.uncertaintyPct).toBeLessThan(45);
      expect(dmWorth.factors.some((f) => f.label === 'Proactive opens')).toBe(true);
      expect(dmWorth.factors.some((f) => f.label === 'Two-way conversation')).toBe(true);

      const grpWorth = h.worthDetail(cidGrp, null, now);
      expect(grpWorth.highUncertainty).toBe(true);
      expect(grpWorth.uncertaintyPct).toBeGreaterThanOrEqual(55);
      expect(grpWorth.factors.some((f) => f.label === 'Passive reading')).toBe(true);

      // Rating on-demand from the top-bar worth menu cuts uncertainty and updates multiplier live
      const rated = h.rateConversation(cidGrp, null, 'more', now + MIN);
      expect(rated.afterMult).toBeGreaterThan(rated.beforeMult);
      expect(rated.worth.highUncertainty).toBe(false);
      expect(rated.worth.uncertaintyPct).toBeLessThan(grpWorth.uncertaintyPct);
      expect(rated.worth.ratings).toBe(1);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('caps background audit rows at 1, preserves blindness, and raises ask bar on dismiss', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-hindsight-'));
    const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
      const liveAcc = store.account(acc.id)!;
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'sam', displayName: 'Sam', contact: true } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['me', 'sam'] } });
      const cid1 = store.raw<{ id: string }>('SELECT id FROM conversation')[0].id;

      const now = 1_760_000_000_000;
      const insVisit = store.db.query(
        `INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, active, source, sent, updated_at)
         VALUES (?, 'dev', 'conversation', ?, ?, ?, ?, 'inbox', 1, ?)`,
      );
      insVisit.run('v1', cid1, now - 4 * HOUR, now - 4 * HOUR + 6 * MIN, 360, now - 4 * HOUR + 6 * MIN);

      const h = new Hindsight(store.db);
      const created = h.refreshQuestions(now, () => 0.1); // < 0.2 -> uniform_audit
      expect(created.length).toBe(1);

      // Blindness invariant: listPending must never leak pred_mult
      const pending = h.listPending();
      expect(pending.length).toBe(1);
      expect((pending[0] as any).predMult).toBeUndefined();
      expect((pending[0] as any).pred_mult).toBeUndefined();

      // Dismissing raises the personal askThresholdMin bar
      const barBefore = h.askThresholdMin;
      expect(h.dismiss(pending[0].id, now + MIN)).toBe(true);
      expect(h.askThresholdMin).toBeGreaterThan(barBefore);
      expect(h.listPending().length).toBe(0);

      // Answering via rateConversation updates RoA
      const r = h.rateConversation(cid1, null, 'worth', now + 2 * MIN);
      expect(r.ok).toBe(true);
      expect(h.roaSummary(now + 2 * MIN).roa).toBeCloseTo(1.0, 2);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
