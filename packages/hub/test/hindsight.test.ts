import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hindsight } from '../src/hindsight.ts';
import { Store } from '../src/store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('hindsight.ts blind in-chat EVOI engine', () => {
  test('generates blind questions from recent visits, updates posterior & RoA on answer, and raises ask bar on dismiss', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dither-hindsight-'));
    const store = new Store(join(dir, 'hub.sqlite'), (raw) => raw ?? null);
    try {
      const acc = store.createAccount({ network: 'signal', label: 's', color: '#000', adapter: 'signal' });
      store.ingest(acc, { t: 'status', status: 'online', self: { nativeId: 'me', displayName: 'Me' } });
      const liveAcc = store.account(acc.id)!;
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'sam', displayName: 'Sam', contact: true } });
      store.ingest(liveAcc, { t: 'identity', identity: { nativeId: 'kim', displayName: 'Kim', contact: true } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm1', shape: 'direct', participants: ['me', 'sam'] } });
      store.ingest(liveAcc, { t: 'conversation', conversation: { nativeId: 'dm2', shape: 'direct', participants: ['me', 'kim'] } });
      const convs = store.raw<{ id: string; native_id: string }>('SELECT id, native_id FROM conversation');
      const cid1 = convs.find((c) => c.native_id === 'dm1')!.id;
      const cid2 = convs.find((c) => c.native_id === 'dm2')!.id;

      const now = 1_760_000_000_000;
      const insVisit = store.db.query(
        `INSERT INTO visit (id, device, view, conversation_id, start_at, end_at, active, source, sent, updated_at)
         VALUES (?, 'dev', 'conversation', ?, ?, ?, ?, 'inbox', 1, ?)`,
      );
      // Seed 12 visits in each chat over the last 10 days (high decision volume => high EVOI)
      for (let i = 0; i < 12; i++) {
        const t = now - (i + 1) * 4 * HOUR;
        insVisit.run(`v1_${i}`, cid1, t, t + 6 * MIN, 360, t + 6 * MIN);
        insVisit.run(`v2_${i}`, cid2, t, t + 5 * MIN, 300, t + 5 * MIN);
      }

      const h = new Hindsight(store.db);
      const created = h.refreshQuestions(now, () => 0.1); // < 0.2 -> uniform_audit
      expect(created.length).toBe(2);

      // Blindness invariant: listPending must never leak pred_mult
      const pending = h.listPending();
      expect(pending.length).toBe(2);
      for (const q of pending) {
        expect((q as any).predMult).toBeUndefined();
        expect((q as any).pred_mult).toBeUndefined();
        expect(q.evoiMin).toBeGreaterThan(2);
        expect(q.dropPct).toBeGreaterThan(30);
      }

      // Answering 'more' updates posterior upward and reveals before -> after
      const q1 = pending.find((q) => q.conversationId === cid1)!;
      const res = h.answer(q1.id, 'more', now + MIN);
      expect(res).not.toBeNull();
      expect(res!.afterMult).toBeGreaterThan(res!.beforeMult);
      expect(h.posteriorFor(cid1, null, now + MIN).mean).toBeGreaterThan(0);
      expect(h.roaSummary(now + MIN).roa).toBeCloseTo(2.0, 2);

      // Dismissing raises the personal askThresholdMin bar
      const barBefore = h.askThresholdMin;
      const q2 = pending.find((q) => q.conversationId === cid2)!;
      expect(h.dismiss(q2.id, now + 2 * MIN)).toBe(true);
      expect(h.askThresholdMin).toBeGreaterThan(barBefore);
      expect(h.listPending().length).toBe(0);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
