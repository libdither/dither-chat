/**
 * Schema-introspection completeness test for `Store.deleteAccount()` and `MailStore.deleteAccount()`.
 *
 * Queries `sqlite_master` + `PRAGMA table_info(...)` for EVERY table with an `account_id` column across both
 * `schema.sql` and `mail/schema*.sql`, populates rows for both a target account and a control account in every one
 * of them (plus secondary account-referencing columns/tables), calls `deleteAccount()`, and asserts ZERO rows remain
 * for the deleted account while the control account is untouched.
 */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { MailStore } from '../src/mail/store.ts';
import { Store } from '../src/store.ts';

function tablesWithAccountId(db: Database): string[] {
  const tables = db
    .query(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
        ORDER BY name`,
    )
    .all() as { name: string }[];
  const out: string[] = [];
  for (const { name } of tables) {
    const cols = db.query(`PRAGMA table_info(${name})`).all() as { name: string }[];
    if (cols.some((c) => c.name === 'account_id')) out.push(name);
  }
  return out;
}

interface FixtureIds {
  accountId: string;
  spaceId: string;
  convId: string;
  archivedConvId: string;
  identId: string;
  msgId: string;
  jobId: string;
  holeId: string;
  mailboxId: string;
  threadId: string;
  mailMsgId: string;
  email: string;
}

function seedAccountWorld(store: Store, db: Database, tag: string, accountId: string): FixtureIds {
  const now = 1_760_000_000_000;
  const ids: FixtureIds = {
    accountId,
    spaceId: `spc_${tag}`,
    convId: `cnv_${tag}`,
    archivedConvId: `cnv_arch_${tag}`,
    identId: `idn_${tag}`,
    msgId: `msg_${tag}`,
    jobId: `job_${tag}`,
    holeId: `hol_${tag}`,
    mailboxId: `mbx_${tag}`,
    threadId: `mth_${tag}`,
    mailMsgId: `mml_${tag}`,
    email: `u_${tag}@mail.invalid`,
  };

  store.createAccount({ id: accountId, network: 'discord', label: `Acc ${tag}`, color: '#5CC8FF', adapter: 'demo' });
  db.query(
    `INSERT INTO mail_account (id, kind, label, address, color, online, created_at)
     VALUES (?, 'imap', ?, ?, '#5CC8FF', 1, ?)`,
  ).run(accountId, `Mail ${tag}`, ids.email, now);

  // Core parent entities required by FK constraints.
  db.query(`INSERT INTO space (id, network, native_id, kind, name, updated_at) VALUES (?, 'discord', ?, 'community', ?, ?)`).run(
    ids.spaceId,
    `s_${tag}`,
    `Space ${tag}`,
    now,
  );
  db.query(`INSERT INTO conversation (id, network, native_id, shape, name, updated_at) VALUES (?, 'discord', ?, 'channel', ?, ?)`).run(
    ids.convId,
    `c_${tag}`,
    `Chan ${tag}`,
    now,
  );
  db.query(`INSERT INTO conversation (id, network, native_id, shape, name, updated_at) VALUES (?, 'discord', ?, 'channel', ?, ?)`).run(
    ids.archivedConvId,
    `ca_${tag}`,
    `Archived ${tag}`,
    now,
  );
  db.query(`INSERT INTO identity (id, network, native_id, display_name, seen_via, updated_at) VALUES (?, 'discord', ?, ?, ?, ?)`).run(
    ids.identId,
    `u_${tag}`,
    `User ${tag}`,
    accountId,
    now,
  );
  db.query(
    `INSERT INTO message (id, network, native_id, conversation_id, author_id, ts, kind, body)
     VALUES (?, 'discord', ?, ?, ?, ?, 'text', ?)`,
  ).run(ids.msgId, `m_${tag}`, ids.convId, ids.identId, now, `hello ${tag}`);
  db.query(`INSERT INTO job (id, target_kind, target_id, history, members, state, created_at) VALUES (?, 'conversation', ?, 1, 0, 'queued', ?)`).run(
    ids.jobId,
    ids.convId,
    now,
  );

  // Mail parent entities (mailbox -> mail_thread -> mail_message).
  db.query(
    `INSERT INTO mailbox (id, account_id, native_id, name, path, role)
     VALUES (?, ?, ?, 'Inbox', 'INBOX', 'inbox')`,
  ).run(ids.mailboxId, accountId, `mb_${tag}`);
  db.query(
    `INSERT INTO mail_thread (id, account_id, subject_key, subject, first_at, last_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(ids.threadId, accountId, `subj_${tag}`, `Subject ${tag}`, now, now);
  db.query(
    `INSERT INTO mail_message (id, account_id, thread_id, thread_by, subject, date, received_at)
     VALUES (?, ?, ?, 'subject', ?, ?, ?)`,
  ).run(ids.mailMsgId, accountId, ids.threadId, `Subject ${tag}`, now, now);

  // Per-table seeders covering EVERY table with an `account_id` column.
  const seeders: Record<string, () => void> = {
    about: () =>
      db.query(`INSERT INTO about (target_id, account_id, data, fetched_at) VALUES (?, ?, '{}', ?)`).run(ids.identId, accountId, now),
    account_self: () =>
      db.query(`INSERT INTO account_self (account_id, notices) VALUES (?, '{}')`).run(accountId),
    activity_now: () =>
      db.query(`INSERT INTO activity_now (conversation_id, account_id, app, at) VALUES (?, ?, 'app1', ?)`).run(ids.convId, accountId, now),
    activity_surface: () =>
      db.query(`INSERT INTO activity_surface (account_id, conversation_id, app, at) VALUES (?, ?, 'app1', ?)`).run(accountId, ids.convId, now),
    add_pace: () =>
      db.query(`INSERT INTO add_pace (account_id, kind, at) VALUES (?, 'lookup', ?)`).run(accountId, now),
    add_request: () =>
      db.query(`INSERT INTO add_request (id, account_id, native_id, kind, ts, answers) VALUES (?, ?, ?, 'friend', ?, '[]')`).run(`ar_${tag}`, accountId, `arn_${tag}`, now),
    add_request_seen: () =>
      db.query(`INSERT INTO add_request_seen (account_id, native_id, at) VALUES (?, ?, ?)`).run(accountId, `arn_${tag}`, now),
    call_log: () =>
      db
        .query(
          `INSERT INTO call_log (id, account_id, native_id, conversation_id, conversation_native, started_at, state, heard_at)
           VALUES (?, ?, ?, ?, ?, ?, 'ringing', ?)`,
        )
        .run(`cal_${tag}`, accountId, `cn_${tag}`, ids.convId, `c_${tag}`, now, now),
    catchup_hole: () =>
      db
        .query(
          `INSERT INTO catchup_hole (id, scope, account_id, conversation_id, from_ts, to_ts, strength, causes, notes, state, plan_at, created_at, updated_at)
           VALUES (?, 'account', ?, ?, ?, ?, 'sure', '[]', '[]', 'open', ?, ?, ?)`,
        )
        .run(ids.holeId, accountId, ids.convId, now - 1000, now, now, now, now),
    catchup_task: () =>
      db
        .query(
          `INSERT INTO catchup_task (hole_id, conversation_id, account_id, rank, why, from_ts, to_ts, updated_at)
           VALUES (?, ?, ?, 1, 'test', ?, ?, ?)`,
        )
        .run(ids.holeId, ids.convId, accountId, now - 1000, now, now),
    change_log: () =>
      db
        .query(
          `INSERT INTO change_log (target_kind, target_id, field, old, new, at, account_id)
           VALUES ('identity', ?, 'display_name', '"a"', '"b"', ?, ?)`,
        )
        .run(ids.identId, now, accountId),
    chat_route: () =>
      db.query(`INSERT INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, ?)`).run(`conv:${ids.convId}`, ids.convId, accountId, now),
    feed_item: () =>
      db
        .query(
          `INSERT INTO feed_item (account_id, feed, post_id, message_id, pos, item, seen_at)
           VALUES (?, 'home', ?, ?, 1, '{}', ?)`,
        )
        .run(accountId, `p_${tag}`, ids.msgId, now),
    feed_read: () =>
      db.query(`INSERT INTO feed_read (account_id, feed, top, bottom, read_at) VALUES (?, 'home', '1', '1', ?)`).run(accountId, now),
    gap_fill: () =>
      db.query(`INSERT INTO gap_fill (account_id, conversation_id, updated_at) VALUES (?, ?, ?)`).run(accountId, ids.convId, now),
    import_run: () =>
      db
        .query(
          `INSERT INTO import_run (id, source_id, source_sha, account_id, reader, started_at, status)
           VALUES (?, ?, ?, ?, 'discord', ?, 'done')`,
        )
        .run(`imp_${tag}`, `src_${tag}`, `sha_${tag}`, accountId, now),
    job_task: () =>
      db
        .query(
          `INSERT INTO job_task (job_id, kind, target_id, account_id, updated_at)
           VALUES (?, 'history', ?, ?, ?)`,
        )
        .run(ids.jobId, ids.convId, accountId, now),
    mail_audit: () =>
      db.query(`INSERT INTO mail_audit (account_id, start, end) VALUES (?, ?, ?)`).run(accountId, now - 1000, now),
    mail_draft: () =>
      db.query(`INSERT INTO mail_draft (key, account_id, data, updated_at) VALUES (?, ?, '{}', ?)`).run(`drf_${tag}`, accountId, now),
    mail_keep: () =>
      db.query(`INSERT INTO mail_keep (account_id, keep) VALUES (?, 1)`).run(accountId),
    mail_message: () => {
      // Already inserted above as a parent row.
    },
    mail_op: () =>
      db
        .query(
          `INSERT INTO mail_op (id, account_id, op, args, next_at, created_at)
           VALUES (?, ?, 'archive', '{}', ?, ?)`,
        )
        .run(`mop_${tag}`, accountId, now, now),
    mail_outbox: () =>
      db
        .query(
          `INSERT INTO mail_outbox (id, client_id, account_id, kind, draft, outgoing, state, created_at, updated_at)
           VALUES (?, ?, ?, 'new', '{}', '{}', 'queued', ?, ?)`,
        )
        .run(`mob_${tag}`, `mcl_${tag}`, accountId, now, now),
    mail_party: () =>
      db.query(`INSERT INTO mail_party (address, thread_id, account_id, last_at) VALUES (?, ?, ?, ?)`).run(ids.email, ids.threadId, accountId, now),
    mail_ref: () =>
      db.query(`INSERT INTO mail_ref (account_id, ref, thread_id) VALUES (?, ?, ?)`).run(accountId, `<ref-${tag}@mail.invalid>`, ids.threadId),
    mail_search: () => {
      // Already auto-inserted by mail_message trigger; assert presence or insert if absent.
      const n = (db.query('SELECT COUNT(*) AS n FROM mail_search WHERE account_id = ?').get(accountId) as { n: number }).n;
      if (!n) {
        db.query(`INSERT INTO mail_search (message_id, account_id, thread_id, at, subject) VALUES (?, ?, ?, ?, 's')`).run(
          ids.mailMsgId,
          accountId,
          ids.threadId,
          now,
        );
      }
    },
    mail_search_measure: () =>
      db
        .query(`INSERT INTO mail_search_measure (account_id, at, found, held, bodies, local) VALUES (?, ?, 1, 1, 1, 1)`)
        .run(accountId, now),
    mail_thread: () => {
      // Already inserted above as a parent row.
    },
    mail_triage: () =>
      db
        .query(
          `INSERT INTO mail_triage (message_id, thread_id, account_id, decision, reasons, decided_by, created_at)
           VALUES (?, ?, ?, 'quiet', '[]', 'rules', ?)`,
        )
        .run(ids.mailMsgId, ids.threadId, accountId, now),
    mail_unsupported: () =>
      db.query(`INSERT INTO mail_unsupported (account_id, op, at) VALUES (?, 'snooze', ?)`).run(accountId, now),
    mailbox: () => {
      // Already inserted above as a parent row.
    },
    membership: () =>
      db
        .query(
          `INSERT INTO membership (space_id, identity_id, source, first_seen, last_seen, account_id)
           VALUES (?, ?, 'seen', ?, ?, ?)`,
        )
        .run(ids.spaceId, ids.identId, now, now, accountId),
    message_event: () =>
      db
        .query(`INSERT INTO message_event (message_id, kind, at, account_id) VALUES (?, 'pin', ?, ?)`)
        .run(ids.msgId, now, accountId),
    message_seen: () =>
      db.query(`INSERT INTO message_seen (message_id, account_id) VALUES (?, ?)`).run(ids.msgId, accountId),
    person_ignore: () =>
      db.query(`INSERT INTO person_ignore (account_id, identity_id) VALUES (?, ?)`).run(accountId, ids.identId),
    person_link: () =>
      db.query(`INSERT INTO person_link (account_id, identity_id, relationship) VALUES (?, ?, 'friend')`).run(accountId, ids.identId),
    post_follow: () =>
      db
        .query(
          `INSERT INTO post_follow (conversation_id, account_id, network, post, since, last_new, gap)
           VALUES (?, ?, 'discord', ?, ?, ?, 60000)`,
        )
        .run(ids.convId, accountId, `post_${tag}`, now, now),
    post_group: () =>
      db.query(`INSERT INTO post_group (message_id, grp, account_id, at) VALUES (?, ?, ?, ?)`).run(ids.msgId, `g_${tag}`, accountId, now),
    profile_version: () =>
      db.query(`INSERT INTO profile_version (identity_id, account_id, data, at) VALUES (?, ?, '{}', ?)`).run(ids.identId, accountId, now),
    read_queue: () =>
      db.query(`INSERT INTO read_queue (account_id, conversation_id, up_to, created_at) VALUES (?, ?, ?, ?)`).run(accountId, ids.convId, `m_${tag}`, now),
    saved_message: () =>
      db.query(`INSERT INTO saved_message (account_id, message_id, conversation_id, saved_at) VALUES (?, ?, ?, ?)`).run(accountId, ids.msgId, ids.convId, now),
    scheduled_event: () =>
      db
        .query(`INSERT INTO scheduled_event (id, account_id, space_id, data, updated_at) VALUES (?, ?, ?, '{}', ?)`)
        .run(`ev_${tag}`, accountId, ids.spaceId, now),
    send_later: () =>
      db
        .query(
          `INSERT INTO send_later (id, conversation_id, account_id, body, due_at, state, created_at)
           VALUES (?, ?, ?, 'later', ?, 'scheduled', ?)`,
        )
        .run(`sl_${tag}`, ids.convId, accountId, now + 60_000, now),
    send_queue: () =>
      db
        .query(
          `INSERT INTO send_queue (client_id, seq, conversation_id, account_id, body, pressed_at, state, sent_by, updated_at)
           VALUES (?, ?, ?, ?, 'hi', ?, 'queued', ?, ?)`,
        )
        .run(`sq_${tag}`, tag === 'tgt' ? 1 : 2, ids.convId, accountId, now, accountId, now),
    space_gate: () =>
      db.query(`INSERT INTO space_gate (space_id, account_id, data, updated_at) VALUES (?, ?, '{}', ?)`).run(ids.spaceId, accountId, now),
    story: () =>
      db
        .query(
          `INSERT INTO story (id, account_id, native_id, author_id, conversation_id, ts, expires_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, '{}')`,
        )
        .run(`sty_${tag}`, accountId, `sn_${tag}`, ids.identId, ids.convId, now, now + 86_400_000),
    thread_info: () =>
      db.query(`INSERT INTO thread_info (conversation_id, account_id, data, updated_at) VALUES (?, ?, '{}', ?)`).run(ids.convId, accountId, now),
    vantage: () => {
      db.query(`INSERT INTO vantage (account_id, target_kind, target_id) VALUES (?, 'space', ?)`).run(accountId, ids.spaceId);
      db.query(`INSERT INTO vantage (account_id, target_kind, target_id) VALUES (?, 'conversation', ?)`).run(accountId, ids.convId);
    },
    voice_member: () =>
      db.query(`INSERT INTO voice_member (conversation_id, identity_id, account_id, since) VALUES (?, ?, ?, ?)`).run(ids.convId, ids.identId, accountId, now),
  };

  // Seed EVERY table discovered from sqlite_master (fail loudly if a new account_id table lacks a seeder).
  const allTables = tablesWithAccountId(db);
  for (const t of allTables) {
    const fn = seeders[t];
    if (!fn) throw new Error(`Schema added account_id table '${t}' without a seeder in account-delete-completeness.test.ts`);
    fn();
  }

  // Secondary tables referencing account id without an `account_id` column.
  db.query(`INSERT INTO place_archive (kind, id, archived_at, reason, last_account_id) VALUES ('conversation', ?, ?, 'left', ?)`).run(
    ids.archivedConvId,
    now,
    accountId,
  );
  db.query(
    `INSERT INTO notice (id, account, native_id, grp, source, title, urgency, at, created_at)
     VALUES (?, ?, ?, 'g', 'discord', 'Notice', 'normal', ?, ?)`,
  ).run(`ntc_${tag}`, accountId, `nn_${tag}`, now, now);
  db.query(`INSERT INTO notify_rule (id, scope, target, level, created_at) VALUES (?, 'account', ?, 'none', ?)`).run(`nr_${tag}`, accountId, now);
  db.query(`INSERT INTO device_rule (device, scope, target, level) VALUES ('dev1', 'account', ?, 'none')`).run(accountId);
  db.query(
    `INSERT INTO mail_sort (message_id, thread_id, address, bucket, p_read, created_at)
     VALUES (?, ?, ?, 'rest', 0.5, ?)`,
  ).run(ids.mailMsgId, ids.threadId, ids.email, now);
  db.query(`INSERT INTO mail_override (scope, key, class, at) VALUES ('thread', ?, 'personal', ?)`).run(ids.threadId, now);
  db.query(`INSERT INTO reply_mark (message_id, target_kind, conversation_id, mark, at) VALUES (?, 'mail', ?, 'done', ?)`).run(
    ids.mailMsgId,
    ids.threadId,
    now,
  );

  return ids;
}

describe('deleteAccount completeness across sqlite_master', () => {
  test('Store.deleteAccount removes every account_id row and secondary account reference while preserving other accounts', () => {
    const store = new Store(':memory:', (u) => u ?? null);
    new MailStore(store.db);
    const db = store.db;

    const allTables = tablesWithAccountId(db);
    expect(allTables.length).toBeGreaterThanOrEqual(45);

    const tgt = seedAccountWorld(store, db, 'tgt', 'acc_tgt');
    const keep = seedAccountWorld(store, db, 'keep', 'acc_keep');

    // Cross-account secondary references:
    // 1. presence_now with solo target (must be deleted) and shared target+keep (must strip target and retain keep).
    db.query(`INSERT INTO presence_now (identity_id, state, devices, at, heard, accounts) VALUES (?, 'online', '[]', 1000, 1000, ?)`).run(
      tgt.identId,
      tgt.accountId,
    );
    db.query(`INSERT INTO presence_now (identity_id, state, devices, at, heard, accounts) VALUES (?, 'online', '[]', 1000, 1000, ?)`).run(
      keep.identId,
      `${tgt.accountId},${keep.accountId}`,
    );
    // 2. A send_queue row owned by keep whose sent_by points at tgt (must clear sent_by to NULL without dropping keep's row).
    db.query(
      `INSERT INTO send_queue (client_id, seq, conversation_id, account_id, body, pressed_at, state, sent_by, updated_at)
       VALUES ('sq_cross', 3, ?, ?, 'cross', 1000, 'sent', ?, 1000)`,
    ).run(keep.convId, keep.accountId, tgt.accountId);

    // Pre-check: EVERY account_id table has >= 1 row for BOTH accounts before delete.
    for (const t of allTables) {
      const nTgt = (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(tgt.accountId) as { n: number }).n;
      const nKeep = (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(keep.accountId) as { n: number }).n;
      expect(nTgt, `pre-delete ${t} for target`).toBeGreaterThanOrEqual(1);
      expect(nKeep, `pre-delete ${t} for keep`).toBeGreaterThanOrEqual(1);
    }

    store.deleteAccount(tgt.accountId);

    // Post-check: ZERO rows remain for acc_tgt in EVERY SINGLE account_id table in sqlite_master; acc_keep stays intact.
    const leftover: string[] = [];
    for (const t of allTables) {
      const nTgt = (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(tgt.accountId) as { n: number }).n;
      if (nTgt !== 0) leftover.push(`${t}:${nTgt}`);
      const nKeep = (db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(keep.accountId) as { n: number }).n;
      expect(nKeep, `post-delete ${t} for keep`).toBeGreaterThanOrEqual(1);
    }
    expect(leftover).toEqual([]);

    // Verify secondary account-referencing tables/columns.
    expect(db.query('SELECT COUNT(*) AS n FROM account WHERE id = ?').get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM mail_account WHERE id = ?').get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM mail_account WHERE id = ?').get(keep.accountId)).toEqual({ n: 1 });
    expect(db.query('SELECT COUNT(*) AS n FROM notice WHERE account = ?').get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM notice WHERE account = ?').get(keep.accountId)).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM notify_rule WHERE scope = 'account' AND target = ?`).get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM notify_rule WHERE scope = 'account' AND target = ?`).get(keep.accountId)).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM device_rule WHERE scope = 'account' AND target = ?`).get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM device_rule WHERE scope = 'account' AND target = ?`).get(keep.accountId)).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM job WHERE target_kind = 'conversation' AND target_id = ?`).get(tgt.convId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM job WHERE target_kind = 'conversation' AND target_id = ?`).get(keep.convId)).toEqual({ n: 1 });
    expect(db.query('SELECT COUNT(*) AS n FROM identity WHERE seen_via = ?').get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM identity WHERE seen_via = ?').get(keep.accountId)).toEqual({ n: 1 });
    expect(db.query('SELECT last_account_id FROM place_archive WHERE id = ?').get(tgt.archivedConvId)).toEqual({ last_account_id: null });
    expect(db.query('SELECT last_account_id FROM place_archive WHERE id = ?').get(keep.archivedConvId)).toEqual({ last_account_id: keep.accountId });
    expect(db.query(`SELECT sent_by FROM send_queue WHERE client_id = 'sq_cross'`).get()).toEqual({ sent_by: null });
    expect(db.query('SELECT * FROM presence_now WHERE identity_id = ?').get(tgt.identId)).toBeNull();
    expect(db.query('SELECT accounts FROM presence_now WHERE identity_id = ?').get(keep.identId)).toEqual({ accounts: keep.accountId });
    expect(db.query('SELECT COUNT(*) AS n FROM mail_sort WHERE thread_id = ?').get(tgt.threadId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM mail_sort WHERE thread_id = ?').get(keep.threadId)).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM mail_override WHERE scope = 'thread' AND key = ?`).get(tgt.threadId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM mail_override WHERE scope = 'thread' AND key = ?`).get(keep.threadId)).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM reply_mark WHERE target_kind = 'mail' AND conversation_id = ?`).get(tgt.threadId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM reply_mark WHERE target_kind = 'mail' AND conversation_id = ?`).get(keep.threadId)).toEqual({ n: 1 });

    store.db.close();
  });

  test('MailStore.deleteAccount removes every mail account_id table atomically', () => {
    const store = new Store(':memory:', (u) => u ?? null);
    const mail = new MailStore(store.db);
    const db = store.db;

    const tgt = seedAccountWorld(store, db, 'tgt', 'acc_tgt');
    const keep = seedAccountWorld(store, db, 'keep', 'acc_keep');

    const mailAccountIdTables = tablesWithAccountId(db).filter((t) => t === 'mailbox' || t.startsWith('mail_'));
    expect(mailAccountIdTables.length).toBeGreaterThanOrEqual(13);

    mail.deleteAccount(tgt.accountId);

    for (const t of mailAccountIdTables) {
      expect(db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(tgt.accountId), `mail ${t} target`).toEqual({ n: 0 });
      expect((db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(keep.accountId) as { n: number }).n, `mail ${t} keep`).toBeGreaterThanOrEqual(1);
    }
    expect(db.query('SELECT COUNT(*) AS n FROM mail_account WHERE id = ?').get(tgt.accountId)).toEqual({ n: 0 });
    expect(db.query('SELECT COUNT(*) AS n FROM mail_sort WHERE thread_id = ?').get(tgt.threadId)).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM mail_override WHERE scope = 'thread' AND key = ?`).get(tgt.threadId)).toEqual({ n: 0 });

    store.db.close();
  });
});
