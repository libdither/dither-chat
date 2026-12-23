/**
 * Mark many conversations read. The hub's own state changes at once; telling each network follows
 * one read at a time, because every read is a request and Discord rate-limits them.
 *
 * An account whose network marks many read in one request (Discord's bulk ack, capability 'markReadMany') is sent a
 * batch at a time instead, on the same pace.
 *
 * The queue is a table, so a restart picks up where it left off. An offline account just waits. A failed
 * read backs off and tries again a few times, and holds up the rest of that account so a rate limit is respected.
 */

import type * as P from '@dither-chat/protocol';
import { MARK_READ_MANY_MAX } from '@dither-chat/protocol';
import type { Store } from './store.ts';
import { requestHeld } from './add.ts';
import { isFeed } from './feed.ts';
import { jobFailed } from './errors.ts';

/** Time between reads on one account, in ms. */
export const READ_PACE: Record<P.Network, number> = { discord: 1500, matrix: 300, signal: 300, whatsapp: 1000, telegram: 500, gmessages: 500, messenger: 1000, instagram: 1000, x: 1000, email: 1000, calendar: 0, t3: 300, mastodon: 1000, reddit: 2000, lemmy: 1000, substack: 2000, bluesky: 1000, lesswrong: 2000, zulip: 300, luma: 2000, partiful: 2000, patreon: 2000 };
const MAX_ATTEMPTS = 5;
const BACKOFF = 30_000;
const REQUEST = 'account_id = ? AND conversation_id = ? AND up_to = ? AND request_id IS ?';

interface Link {
  online(accountId: string): boolean;
  command(accountId: string, cmd: { t: 'markRead'; conversation: string; upTo: string } | { t: 'markReadMany'; items: { conversation: string; upTo: string }[] }, timeoutMs?: number): Promise<unknown>;
}

type Row = { account_id: string; conversation_id: string; up_to: string; attempts: number; request_id: string | null };

export class ReadQueue {
  private busy = new Set<string>();
  private notBefore = new Map<string, number>();
  private failed = 0;
  private reported = 0;
  private timer?: Timer;

  constructor(
    private store: Store,
    private link: Link,
    private pace: Record<P.Network, number> = READ_PACE,
  ) {}

  start(everyMs = 250) {
    this.timer = setInterval(() => void this.tick(), everyMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  pending(): number {
    return this.store.one<{ n: number }>('SELECT COUNT(*) AS n FROM read_queue')!.n;
  }

  /** Read here at once, on the networks soon. Returns how many conversations had anything unread. */
  add(conversationIds: string[], now = Date.now()): number {
    const s = this.store;
    let marked = 0;
    for (const id of new Set(conversationIds)) {
      if (!s.one(`SELECT 1 FROM vantage WHERE target_kind = 'conversation' AND target_id = ? AND (unread > 0 OR mentions > 0)`, id)) continue;
      const targets = s.markRead(id, { allAt: now });
      if (!targets.length) continue;
      marked++;
      if (isFeed(s.db, id) || requestHeld(s.db, id)) continue;
      for (const t of targets) {
        if (!t.upTo) continue; // nothing stored here to point at, so the network keeps its own idea
        s.db
          .query(
            `INSERT INTO read_queue (account_id, conversation_id, up_to, attempts, next_at, created_at, request_id) VALUES (?, ?, ?, 0, 0, ?, ?)
             ON CONFLICT (account_id, conversation_id) DO UPDATE SET up_to = excluded.up_to, attempts = 0, next_at = 0,
               created_at = excluded.created_at, request_id = excluded.request_id`,
          )
          .run(t.accountId, id, t.upTo, now, crypto.randomUUID());
      }
    }
    if (marked) this.failed = 0;
    this.report();
    return marked;
  }

  /** One read per account that is due. Returns when they have all answered, for tests. */
  async tick(now = Date.now()): Promise<void> {
    // Mark Unread can cancel work without going through this worker, including on an offline account.
    const accounts = this.store.raw<{ account_id: string; n: number }>('SELECT account_id, COUNT(*) AS n FROM read_queue GROUP BY account_id');
    const pending = accounts.reduce((sum, a) => sum + a.n, 0);
    if (pending !== this.reported) this.report(pending);
    const runs: Promise<void>[] = [];
    for (const { account_id: id } of accounts) {
      if (this.busy.has(id) || (this.notBefore.get(id) ?? 0) > now || !this.link.online(id)) continue;
      // An account that marks many read in one request (capability 'markReadMany') takes a batch; others one at a time.
      if (this.many(id)) {
        const rows = this.store.raw<Row>('SELECT * FROM read_queue WHERE account_id = ? AND next_at <= ? ORDER BY rowid LIMIT ?', id, now, MARK_READ_MANY_MAX);
        if (rows.length) runs.push(this.sendMany(id, rows, now));
        continue;
      }
      const row = this.store.one<Row>('SELECT * FROM read_queue WHERE account_id = ? AND next_at <= ? ORDER BY rowid LIMIT 1', id, now);
      if (row) runs.push(this.send(row, now));
    }
    await Promise.all(runs);
  }

  // A manual rewind can cancel this work and mark-all can replace it while a command is in flight.
  // Check the request ID, even if both target the same message, before consuming the row or applying a failure to it.
  private current(row: Row): boolean {
    return !!this.store.one(`SELECT 1 FROM read_queue WHERE ${REQUEST}`,
      row.account_id, row.conversation_id, row.up_to, row.request_id);
  }

  private remove(row: Row) {
    this.store.db.query(`DELETE FROM read_queue WHERE ${REQUEST}`).run(row.account_id, row.conversation_id, row.up_to, row.request_id);
  }

  private defer(row: Row, attempts: number, next: number) {
    this.store.db.query(`UPDATE read_queue SET attempts = ?, next_at = ? WHERE ${REQUEST}`)
      .run(attempts, next, row.account_id, row.conversation_id, row.up_to, row.request_id);
  }

  private async send(row: Row, now: number) {
    const s = this.store;
    const conv = s.nativeOf('conversation', row.conversation_id);
    const acc = s.account(row.account_id);
    // An open message request tells the sender nothing until it is accepted (add.ts).
    // Nor does a feed's (docs/feed.md): its reads stay on the hub.
    if (!conv || !acc || requestHeld(s.db, row.conversation_id) || isFeed(s.db, row.conversation_id)) {
      this.remove(row);
      return this.report();
    }
    this.busy.add(acc.id);
    this.notBefore.set(acc.id, now + this.pace[acc.network]);
    try {
      await this.link.command(acc.id, { t: 'markRead', conversation: conv.nativeId, upTo: row.up_to }, 20_000);
      this.remove(row);
    } catch (e) {
      if (!this.current(row)) return this.report();
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        console.warn(`read queue: giving up on ${row.conversation_id} for ${acc.id}: ${(e as Error).message}`);
        jobFailed('read queue: mark read', e, { account: acc.id, network: acc.network, conversation: row.conversation_id });
        this.remove(row);
        this.failed++;
      } else {
        const wait = BACKOFF * 2 ** (attempts - 1);
        this.defer(row, attempts, now + wait);
        this.notBefore.set(acc.id, now + wait);
      }
    } finally {
      this.busy.delete(acc.id);
    }
    this.report();
  }

  private many(accountId: string): boolean {
    try {
      return (JSON.parse(this.store.account(accountId)?.capabilities ?? '[]') as string[]).includes('markReadMany');
    } catch {
      return false;
    }
  }

  /** A batch of one account's reads in one request, as its network's own client marks many read. */
  private async sendMany(accountId: string, rows: Row[], now: number) {
    const s = this.store;
    const acc = s.account(accountId);
    const items: { conversation: string; upTo: string }[] = [];
    const sent: Row[] = [];
    for (const r of rows) {
      const conv = s.nativeOf('conversation', r.conversation_id);
      // An open message request tells the sender nothing until it is accepted (add.ts).
      if (!conv || !acc || requestHeld(s.db, r.conversation_id) || isFeed(s.db, r.conversation_id)) this.remove(r);
      else {
        items.push({ conversation: conv.nativeId, upTo: r.up_to });
        sent.push(r);
      }
    }
    if (!acc || !items.length) return this.report();
    this.busy.add(acc.id);
    this.notBefore.set(acc.id, now + this.pace[acc.network]);
    try {
      await this.link.command(acc.id, { t: 'markReadMany', items }, 30_000);
      for (const r of sent) this.remove(r);
    } catch (e) {
      const current = sent.filter((r) => this.current(r));
      if (!current.length) return this.report();
      const attempts = Math.max(...current.map((r) => r.attempts)) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        console.warn(`read queue: giving up on ${current.length} conversations for ${acc.id}: ${(e as Error).message}`);
        for (const r of current) this.remove(r);
        this.failed += current.length;
      } else {
        const wait = BACKOFF * 2 ** (attempts - 1);
        for (const r of current) this.defer(r, attempts, now + wait);
        this.notBefore.set(acc.id, now + wait);
      }
    } finally {
      this.busy.delete(acc.id);
    }
    this.report();
  }

  private report(pending = this.pending()) {
    this.reported = pending;
    this.store.dirty.extra.push({ t: 'readProgress', pending, failed: this.failed });
  }
}
