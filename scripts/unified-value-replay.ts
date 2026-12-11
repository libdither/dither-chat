/**
 * Unified physical attention/value replay (docs/notifications.md): replays the last N days of chat, mail (personal,
 * automated, newsletters), and notices from a read-only SQLite copy through `scoreValue()` and reports daily band
 * rates (`sound`, `show`, `inbox`, `unread`), recall on opened/replied items, and precision on `sound`/`show`.
 *
 *   bun scripts/unified-value-replay.ts --db <hub-copy.sqlite> [--days 30] [--thread <mth_id> ...]
 *
 * Reads metadata and stored triage/sort scores only; never writes to the database and never prints message text,
 * subjects, names, or email addresses.
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import type { Facts } from '../packages/hub/src/learn.ts';
import { mailWaitVector, noticeWaitVector, scoreValue, type MailKind, type PriceContext, type ValueDecision } from '../packages/hub/src/value.ts';
import { signInCode } from '../packages/hub/src/mail/codes.ts';

type Row = Record<string, any>;
const DAY = 86_400_000;
const BANDS: P.LoudBand[] = ['sound', 'show', 'inbox', 'unread'];

const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const optAll = (name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]!);
  return out;
};

const r1 = (x: number) => Math.round(x * 10) / 10;
const pct = (num: number, den: number) => (den > 0 ? `${Math.round((num / den) * 1000) / 10}%` : 'n/a');
const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

function bandCounts() {
  return { sound: 0, show: 0, inbox: 0, unread: 0 } as Record<P.LoudBand, number>;
}

const NO_PART = { recent: 0, habit: 0, intimacy: 0 };

function priceAt(ts: number): PriceContext {
  const d = new Date(ts);
  return {
    desk: false,
    inChat: false,
    hour: d.getHours() + d.getMinutes() / 60,
    weekend: d.getDay() === 0 || d.getDay() === 6,
    sinceSoundMs: null,
  };
}

function hasTable(db: Database, name: string): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function inferMailKind(m: Row, t: Row, self: Set<string>): MailKind {
  const bulk = json<{ listId?: string | null; unsubscribe?: string | null; precedence?: string | null; autoSubmitted?: string | null }>(m.bulk, {});
  const labels = json<string[]>(m.labels, []);
  const hasNewsletterLabel = labels.some((l) => /newsletter/i.test(l));
  const isUnsub = !!bulk.unsubscribe || !!bulk.listId || bulk.precedence === 'list' || bulk.precedence === 'bulk';
  if (m.class === 'bulk') {
    if (hasNewsletterLabel || (isUnsub && !bulk.autoSubmitted)) return 'newsletter';
    return 'automated';
  }
  const participants = json<{ e?: string }[]>(t.participants, []);
  const others = new Set(participants.map((p) => lc(p.e)).filter((e) => e && !self.has(e)));
  return others.size <= 1 ? 'direct' : 'group';
}

function main() {
  const dbPath = opt('db');
  if (!dbPath) {
    console.error('usage: bun scripts/unified-value-replay.ts --db <hub-copy.sqlite> [--days 30] [--thread <mth_id>]');
    process.exit(2);
  }
  const full = resolve(dbPath);
  if (!existsSync(full)) {
    console.error(`database not found: ${full}`);
    process.exit(1);
  }
  const days = Math.max(1, Number(opt('days', '30')) || 30);
  const inspectThreads = optAll('thread');

  const db = new Database(full, { readonly: true });
  const wallNow = Date.now();
  const maxChatTs = Number((db.query('SELECT MAX(ts) AS t FROM message WHERE ts <= ?').get(wallNow) as Row | null)?.t ?? 0);
  const maxMailTs = hasTable(db, 'mail_message') ? Number((db.query('SELECT MAX(received_at) AS t FROM mail_message WHERE received_at <= ?').get(wallNow) as Row | null)?.t ?? 0) : 0;
  const maxNoticeTs = hasTable(db, 'notice') ? Number((db.query('SELECT MAX(at) AS t FROM notice WHERE at <= ?').get(wallNow) as Row | null)?.t ?? 0) : 0;
  const now = Math.max(maxChatTs, maxMailTs, maxNoticeTs) || wallNow;
  const since = now - days * DAY;

  console.log(`=== Unified Physical Value Replay (${days}d window) ===`);

  // ------------------------------------------------------------------ 1. Chat
  const chatCounts = bandCounts();
  let chatTotal = 0;
  let chatReplied = 0;
  let chatRepliedShowPlus = 0;
  let chatSoundShow = 0;
  let chatSoundShowEngaged = 0;

  const chatRows = db
    .query(
      `SELECT t.message_id, t.decision, t.loud_view, t.facts, m.ts, m.conversation_id
       FROM triage t
       JOIN message m ON m.id = t.message_id
       WHERE m.ts >= ? AND t.decision != 'silent'
       ORDER BY m.ts ASC`,
    )
    .all(since) as Row[];

  const selfIds = new Set((db.query(`SELECT self_identity AS id FROM account WHERE self_identity IS NOT NULL`).all() as Row[]).map((r) => String(r.id)));
  const selfRepliesByConv = new Map<string, number[]>();
  if (selfIds.size) {
    for (const r of db
      .query(`SELECT conversation_id, ts FROM message WHERE ts >= ? AND author_id IN (SELECT value FROM json_each(?)) ORDER BY ts ASC`)
      .all(since, JSON.stringify([...selfIds])) as Row[]) {
      const list = selfRepliesByConv.get(r.conversation_id) ?? [];
      list.push(Number(r.ts));
      selfRepliesByConv.set(r.conversation_id, list);
    }
  }
  const hasLater = (sorted: number[] | undefined, ts: number, withinMs: number) => {
    if (!sorted?.length) return false;
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid]! < ts) lo = mid + 1;
      else hi = mid;
    }
    const v = sorted[lo]!;
    return v >= ts && v <= ts + withinMs;
  };

  for (const r of chatRows) {
    const lv = json<{ band?: P.LoudBand; shadowVal?: { band?: P.LoudBand } } | null>(r.loud_view, null);
    const band: P.LoudBand = lv?.shadowVal?.band ?? lv?.band ?? (r.decision === 'push' ? 'sound' : r.decision === 'quiet' ? 'show' : r.decision === 'digest' ? 'inbox' : 'unread');
    chatCounts[band]++;
    chatTotal++;
    const repliedSoon = hasLater(selfRepliesByConv.get(r.conversation_id), Number(r.ts), 30 * 60_000);
    if (repliedSoon) {
      chatReplied++;
      if (band === 'sound' || band === 'show') chatRepliedShowPlus++;
    }
    if (band === 'sound' || band === 'show') {
      chatSoundShow++;
      if (repliedSoon) chatSoundShowEngaged++;
    }
  }
  console.log('\n[Chat]');
  console.log(`  n=${chatTotal} (${r1(chatTotal / days)}/day)`);
  console.log(`  bands/day: ${BANDS.map((b) => `${b}=${r1(chatCounts[b] / days)} (${chatCounts[b]})`).join('  ')}`);
  console.log(`  replied<=30m show+: ${pct(chatRepliedShowPlus, chatReplied)} (${chatRepliedShowPlus}/${chatReplied})  sound+show reply rate: ${pct(chatSoundShowEngaged, chatSoundShow)}`);

  // ------------------------------------------------------------------ 2. Mail
  if (hasTable(db, 'mail_message') && hasTable(db, 'mail_thread')) {
    const selfByAcc = new Map<string, Set<string>>();
    if (hasTable(db, 'mail_account')) {
      for (const a of db.query(`SELECT id, address, addresses FROM mail_account`).all() as Row[]) {
        const s = new Set<string>();
        if (a.address) s.add(lc(a.address));
        for (const x of json<{ email?: string; address?: string }[]>(a.addresses, [])) {
          const e = lc(x.email ?? x.address);
          if (e) s.add(e);
        }
        selfByAcc.set(a.id, s);
      }
    }
    // Known email identities (linked to a person or written to before).
    const knownEmails = new Set<string>();
    for (const r of db.query(`SELECT native_id FROM identity WHERE network = 'email' AND person_id IS NOT NULL`).all() as Row[]) {
      knownEmails.add(lc(r.native_id));
    }
    if (hasTable(db, 'mail_party')) {
      for (const r of db.query(`SELECT address FROM mail_party WHERE sent > 0`).all() as Row[]) {
        knownEmails.add(lc(r.address));
      }
    }

    // Sender historical open rates (threads older than `since`, or all prior threads per sender).
    const senderStats = new Map<string, { total: number; opened: number }>();
    for (const r of db
      .query(
        `SELECT LOWER(m.from_addr) AS addr, MAX(CASE WHEN t.opened_at IS NOT NULL OR m.seen = 1 THEN 1 ELSE 0 END) AS was_open
         FROM mail_message m
         JOIN mail_thread t ON t.id = m.thread_id
         WHERE m.addressed != 'self' AND m.draft = 0 AND m.from_addr IS NOT NULL AND m.received_at >= ?
         GROUP BY m.thread_id, LOWER(m.from_addr)`,
      )
      .all(now - 180 * DAY) as Row[]) {
      const a = String(r.addr);
      const slot = senderStats.get(a) ?? { total: 0, opened: 0 };
      slot.total++;
      if (r.was_open) slot.opened++;
      senderStats.set(a, slot);
    }

    const hasSort = hasTable(db, 'mail_sort');
    const hasTriage = hasTable(db, 'mail_triage');
    const hasParty = hasTable(db, 'mail_party');

    const mailRows = db
      .query(
        `SELECT m.id, m.thread_id, m.account_id, m.from_addr, m.addressed, m.subject, m.class, m.class_why,
                m.received_at, m.seen, m.seen_local, m.has_attachments, m.bulk, m.labels, m.in_reply_to,
                t.participants, t.opened_at, t.opened_ms, t.muted, t.roles
         FROM mail_message m
         JOIN mail_thread t ON t.id = m.thread_id
         WHERE m.received_at >= ? AND m.received_at <= ? AND m.addressed != 'self' AND m.draft = 0
           AND m.class IN ('personal', 'bulk')
           AND COALESCE(m.class_why, '') != 'junk'
           AND EXISTS (SELECT 1 FROM json_each(t.roles) WHERE value = 'inbox')
         ORDER BY m.received_at ASC`,
      )
      .all(since, now) as Row[];

    const sortByMsg = new Map<string, Row>();
    if (hasSort) {
      for (const r of db.query(`SELECT message_id, bucket, answers, p_read FROM mail_sort`).all() as Row[]) sortByMsg.set(r.message_id, r);
    }
    const triageByMsg = new Map<string, Row>();
    if (hasTriage) {
      for (const r of db.query(`SELECT message_id, facts, loud_view FROM mail_triage`).all() as Row[]) triageByMsg.set(r.message_id, r);
    }
    const threadReplied = new Set<string>(
      (db.query(`SELECT DISTINCT thread_id FROM mail_message WHERE addressed = 'self' AND draft = 0 AND received_at >= ?`).all(since) as Row[]).map((r) => String(r.thread_id)),
    );

    const scoreMailRow = (m: Row): { mailKind: MailKind; known: boolean; threadKnown: number; senderOpenRate: number; val: ValueDecision } => {
      const self = selfByAcc.get(m.account_id) ?? new Set<string>();
      const mailKind = inferMailKind(m, m, self);
      const from = lc(m.from_addr);
      const known = !!from && knownEmails.has(from);
      const addrs = new Set<string>();
      if (hasParty) {
        for (const p of db.query(`SELECT address FROM mail_party WHERE thread_id = ?`).all(m.thread_id) as Row[]) {
          const a = lc(p.address);
          if (a && !self.has(a)) addrs.add(a);
        }
      }
      for (const p of json<{ e?: string }[]>(m.participants, [])) {
        const a = lc(p.e);
        if (a && !self.has(a)) addrs.add(a);
      }
      let threadKnown = 0;
      for (const a of addrs) if (knownEmails.has(a)) threadKnown++;
      const chatBond = mailKind === 'group' && threadKnown > 0 ? Math.min(0.75, 0.35 + 0.1 * (threadKnown - 1)) : undefined;

      const tr = triageByMsg.get(m.id);
      const storedFacts = tr ? json<Partial<Facts> | null>(tr.facts, null) : null;
      const sortRow = sortByMsg.get(m.id);
      // mail_sort.answers is [alert, act, record, read] in SORT_QUESTIONS order.
      const ans = sortRow ? json<number[]>(sortRow.answers, []) : [];
      const stopNow = typeof storedFacts?.judge === 'number' ? storedFacts.judge : (ans[0] ?? 0);
      const act = ans[1] ?? 0;
      const readScore = ans[3] ?? 0;
      const contentLift = Math.max(0, Math.min(1, Math.max(act, readScore * 0.85, stopNow)));

      const st = from ? senderStats.get(from) : undefined;
      // Laplace-smoothed sender open rate matching mail/triage.ts (also honoring mail_sort.p_read when present).
      const histOpenRate = st && st.total >= 2 ? (st.opened + 0.5) / (st.total + 2) : 0;
      const senderOpenRate = Math.max(histOpenRate, typeof sortRow?.p_read === 'number' ? sortRow.p_read : 0);
      const code = signInCode(String(m.subject ?? ''));
      const bot = mailKind === 'automated' || mailKind === 'newsletter';
      const facts: Facts = {
        network: 'email',
        shape: 'mail',
        conversation: m.thread_id,
        spaces: [m.account_id],
        author: from || null,
        base: code ? 'push' : known && m.addressed === 'to' ? 'quiet' : 'digest',
        bot,
        mention: m.addressed === 'to',
        everyone: m.addressed === 'cc' || m.addressed === 'hidden',
        reply: !!m.in_reply_to && threadReplied.has(m.thread_id),
        question: !!storedFacts?.question,
        urgent: !!storedFacts?.urgent,
        active: !!storedFacts?.active,
        media: !!m.has_attachments,
        link: !!storedFacts?.link,
        long: !!storedFacts?.long,
        known,
        ...(chatBond !== undefined ? { chatBond } : {}),
        ...(addrs.size > 1 ? { members: addrs.size + 1 } : {}),
      };
      const readMin = mailKind === 'newsletter' ? 2.5 : mailKind === 'automated' ? 0.5 : 1.5;
      const replyMin = mailKind === 'direct' ? 2.5 : mailKind === 'group' ? 2.0 : 0.3;
      const pReply = !bot && (facts.mention || facts.reply || (mailKind === 'direct' && known)) ? 0.45 : act >= 0.4 ? Math.min(0.6, act * 0.6) : 0;
      const val = scoreValue({
        facts,
        part: { ...NO_PART, read: senderOpenRate },
        readMin,
        replyMin,
        pReply,
        wait: mailWaitVector({ code, stopNow, actionOrInvite: act, urgent: facts.urgent, reply: facts.reply, mailKind }),
        priceCtx: priceAt(Number(m.received_at)),
        mailKind,
        contentLift,
        senderOpenRate,
      });
      return { mailKind, known, threadKnown, senderOpenRate, val };
    };

    const byKind: Record<MailKind, { counts: Record<P.LoudBand, number>; opened: number; openedInboxPlus: number; replied: number; repliedShowPlus: number; soundShow: number; soundShowOpened: number }> = {
      direct: { counts: bandCounts(), opened: 0, openedInboxPlus: 0, replied: 0, repliedShowPlus: 0, soundShow: 0, soundShowOpened: 0 },
      group: { counts: bandCounts(), opened: 0, openedInboxPlus: 0, replied: 0, repliedShowPlus: 0, soundShow: 0, soundShowOpened: 0 },
      automated: { counts: bandCounts(), opened: 0, openedInboxPlus: 0, replied: 0, repliedShowPlus: 0, soundShow: 0, soundShowOpened: 0 },
      newsletter: { counts: bandCounts(), opened: 0, openedInboxPlus: 0, replied: 0, repliedShowPlus: 0, soundShow: 0, soundShowOpened: 0 },
    };
    const mailAll = bandCounts();

    for (const m of mailRows) {
      const { mailKind, val } = scoreMailRow(m);
      mailAll[val.band]++;
      const slot = byKind[mailKind];
      slot.counts[val.band]++;
      const wasOpened = m.opened_at != null || !!m.seen || !!m.seen_local;
      const wasReplied = threadReplied.has(m.thread_id);
      if (wasOpened) {
        slot.opened++;
        if (val.band !== 'unread') slot.openedInboxPlus++;
      }
      if (wasReplied) {
        slot.replied++;
        if (val.band === 'sound' || val.band === 'show') slot.repliedShowPlus++;
      }
      if (val.band === 'sound' || val.band === 'show') {
        slot.soundShow++;
        if (wasOpened || wasReplied) slot.soundShowOpened++;
      }
    }

    console.log('\n[Mail]');
    console.log(`  n=${mailRows.length} (${r1(mailRows.length / days)}/day)`);
    console.log(`  all/day: ${BANDS.map((b) => `${b}=${r1(mailAll[b] / days)} (${mailAll[b]})`).join('  ')}`);
    for (const kind of ['direct', 'group', 'automated', 'newsletter'] as MailKind[]) {
      const s = byKind[kind];
      const n = s.counts.sound + s.counts.show + s.counts.inbox + s.counts.unread;
      console.log(
        `  ${kind.padEnd(10)} n=${String(n).padStart(4)} (${String(r1(n / days)).padStart(4)}/d)  ` +
          `${BANDS.map((b) => `${b}=${r1(s.counts[b] / days)}`).join(' ')}  ` +
          `open->inbox+=${pct(s.openedInboxPlus, s.opened)}  reply->show+=${pct(s.repliedShowPlus, s.replied)}  show+prec=${pct(s.soundShowOpened, s.soundShow)}`,
      );
    }

    if (inspectThreads.length) {
      console.log('\n[Inspected Mail Threads (metadata/scores only)]');
      for (const tid of inspectThreads) {
        const m = db
          .query(
            `SELECT m.id, m.thread_id, m.account_id, m.from_addr, m.addressed, m.subject, m.class, m.class_why,
                    m.received_at, m.seen, m.seen_local, m.has_attachments, m.bulk, m.labels, m.in_reply_to,
                    t.participants, t.opened_at, t.opened_ms, t.muted, t.roles
             FROM mail_message m
             JOIN mail_thread t ON t.id = m.thread_id
             WHERE m.thread_id = ? AND m.addressed != 'self' AND m.draft = 0
             ORDER BY m.received_at DESC, m.id DESC LIMIT 1`,
          )
          .get(tid) as Row | null;
        if (!m) {
          console.log(`  ${tid}: not found`);
          continue;
        }
        const res = scoreMailRow(m);
        console.log(
          `  ${tid}: kind=${res.mailKind} class=${m.class} knownSender=${res.known} threadKnown=${res.threadKnown} openRate=${r1(res.senderOpenRate * 100)}% ` +
            `-> band=${res.val.band} endorsed=${r1(res.val.endorsedMin)}m est=${r1(res.val.estMin)}m mult=${r1(res.val.multiplier)}x ` +
            `spoilSound=${r1(res.val.spoilageSoundMin)}m spoilShow=${r1(res.val.spoilageShowMin)}m cost=${r1(res.val.interruptCostMin)}m`,
        );
      }
    }
  }

  // ------------------------------------------------------------------ 3. Notices
  if (hasTable(db, 'notice')) {
    const noticeRows = db
      .query(`SELECT id, grp, account, source, reason, urgency, at, unread, read_at, decision, facts FROM notice WHERE at >= ? AND COALESCE(decision, '') != 'silent' ORDER BY at ASC`)
      .all(since) as Row[];
    const nAll = bandCounts();
    const byUrg: Record<'high' | 'normal' | 'low', Record<P.LoudBand, number>> = {
      high: bandCounts(),
      normal: bandCounts(),
      low: bandCounts(),
    };
    let readCount = 0;
    let readInboxPlus = 0;

    for (const r of noticeRows) {
      const urg = (r.urgency === 'high' || r.urgency === 'low' ? r.urgency : 'normal') as 'high' | 'normal' | 'low';
      const sf = json<Partial<Facts> | null>(r.facts, null);
      const facts: Facts = {
        network: 'notice',
        shape: 'notice',
        conversation: r.grp,
        spaces: [r.account],
        author: null,
        base: urg === 'high' ? 'push' : urg === 'low' ? 'drop' : 'digest',
        bot: false,
        mention: !!sf?.mention || ['mention', 'review_requested', 'assign', 'author'].includes(String(r.reason ?? '')),
        everyone: false,
        reply: false,
        question: false,
        urgent: urg === 'high',
        active: false,
        media: false,
        link: false,
        long: false,
        known: false,
      };
      const val = scoreValue({
        facts,
        part: NO_PART,
        readMin: 0.25,
        replyMin: 0.8,
        pReply: urg === 'high' ? 0.65 : facts.mention ? 0.35 : 0.05,
        wait: noticeWaitVector(urg, typeof sf?.judge === 'number' ? sf.judge : null),
        priceCtx: priceAt(Number(r.at)),
        noticeUrgency: urg,
      });
      nAll[val.band]++;
      byUrg[urg][val.band]++;
      if (!r.unread) {
        readCount++;
        if (val.band !== 'unread') readInboxPlus++;
      }
    }
    console.log('\n[Notices]');
    console.log(`  n=${noticeRows.length} (${r1(noticeRows.length / days)}/day)`);
    console.log(`  all/day: ${BANDS.map((b) => `${b}=${r1(nAll[b] / days)} (${nAll[b]})`).join('  ')}`);
    for (const u of ['high', 'normal', 'low'] as const) {
      const c = byUrg[u];
      const n = c.sound + c.show + c.inbox + c.unread;
      console.log(`  ${u.padEnd(7)} n=${String(n).padStart(4)} (${String(r1(n / days)).padStart(4)}/d)  ${BANDS.map((b) => `${b}=${r1(c[b] / days)}`).join(' ')}`);
    }
    console.log(`  read->inbox+: ${pct(readInboxPlus, readCount)} (${readInboxPlus}/${readCount})`);
  }

  db.close();
}

main();
