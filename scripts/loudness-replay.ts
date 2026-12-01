/**
 * The loudness replay (docs/notifications.md, "The numbers"): the last days of a hub's decisions put through the
 * loudness scale (loudness.ts) as it starts, before any answer, against what was previously decided for the same
 * messages. Counts and rates only, never message text, names or ids.
 *
 *   bun scripts/loudness-replay.ts --live <hub.sqlite> --out <scratch dir> [--days 30] [--continuation off]
 *   bun scripts/loudness-replay.ts --db <a copy> --out <scratch dir>
 *
 * It never opens the live database for writing: it copies it with VACUUM INTO (read-only) and works on the copy. Each
 * message's start is what triage stored with it then (its facts and the local model's answer), so nothing is asked of
 * the local model again. The moment is read from the visit log (a computer in use within two minutes), quiet hours as
 * set now, and "minutes since the last sound" from the replay's own sounds.
 *
 * Reports: sounds and silent shows a day (each message, and as the devices would sound them: once a chat's burst of
 * five minutes), breakdown by chat shape and group size, every band against historical decisions, and of the messages
 * you answered within 30 minutes, the share at "show" or louder.
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { alertBar, judgedAlert, words, type Facts } from '../packages/hub/src/learn.ts';
import { chatterScale, emptyAttnModel, loudness, participationOf, TIER_BAND, type Participation } from '../packages/hub/src/loudness.ts';
import { bondAt, bondScale, groupBondAt, mergeBonds } from '../packages/hub/src/bonds.ts';
import { closeness } from '../packages/hub/src/closeness.ts';
import { Interactions, SELF_SQL } from '../packages/hub/src/interact.ts';
import { ContinuationLog } from '../packages/hub/src/continuation.ts';
import { inQuietHours } from '../packages/hub/src/quiethours.ts';
import { Store } from '../packages/hub/src/store.ts';
import { Triage } from '../packages/hub/src/triage.ts';
import { PHONE } from '../packages/hub/src/delivery.ts';

type Row = Record<string, any>;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOVEL_MS = 72 * HOUR;
const BANDS: P.LoudBand[] = ['sound', 'show', 'inbox', 'unread'];

const argv = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const outDir = resolve(opt('out', join(import.meta.dir, '..', '.replay'))!);
const days = Number(opt('days', '30'));
const readily = (opt('readily', 'learned') as P.AttentionPrefs['readily']) ?? 'learned';
/** `--continuation off`: participation by the clock alone, as before continuation.ts, to compare. */
const useContinuation = opt('continuation', 'on') !== 'off';

function copyLive(): string {
  const given = opt('db');
  if (given) return resolve(given);
  const live = resolve(opt('live', join(import.meta.dir, '..', '.data', 'hub.sqlite'))!);
  if (!existsSync(live)) throw new Error(`no database at ${live}: pass --live <hub.sqlite> or --db <copy>`);
  mkdirSync(outDir, { recursive: true });
  const copy = join(outDir, `hub-copy-${Date.now()}.sqlite`);
  const src = new Database(live, { readonly: true });
  src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  src.close();
  return copy;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

function shapeBucket(f: Facts): string {
  if (f.shape === 'direct') return 'direct';
  if (f.shape === 'group') {
    const n = f.members ?? 5;
    if (n <= 10) return 'group<=10';
    if (n <= 50) return 'group11-50';
    return 'group>50';
  }
  return f.shape;
}

function main() {
  const store = new Store(copyLive(), () => null);
  const db = store.db;
  const triage = new Triage(store);
  const end = (db.query(`SELECT MAX(created_at) AS t FROM triage`).get() as Row).t as number;
  const from = end - days * DAY;
  const rows = db
    .query(
      `SELECT t.message_id AS id, m.conversation_id AS conv, m.ts, t.created_at AS at, m.body, t.decision, t.facts
       FROM triage t JOIN message m ON m.id = t.message_id
       WHERE t.created_at >= ? AND t.decision != 'silent' AND t.facts IS NOT NULL AND (m.author_id IS NULL OR m.author_id NOT IN ${SELF_SQL})
         AND ABS(t.created_at - m.ts) < ${HOUR} ORDER BY m.ts`,
    )
    .all(from) as Row[];
  // Live messages only (decided within the hour of arriving): history fetched later never notified anyone.
  console.error(`${rows.length} decisions over ${days} days`);
  const alwaysPeople = new Set(store.rules().filter((r) => r.scope === 'person' && r.level === 'all' && r.target).map((r) => r.target!));
  const always = new Map<string, boolean>();
  const membersOf = new Map<string, number>();
  for (const r of db.query(`SELECT conversation_id AS conv, COUNT(*) AS n FROM participant GROUP BY conversation_id`).all() as Row[]) membersOf.set(r.conv, r.n);
  const peersOf = new Map<string, string[]>();
  for (const r of db
    .query(
      `SELECT pa.conversation_id AS conv, COALESCE(i.person_id, pa.identity_id) AS k FROM participant pa JOIN identity i ON i.id = pa.identity_id
       LEFT JOIN person p ON p.id = i.person_id WHERE i.is_bot = 0 AND COALESCE(p.is_self, 0) = 0 AND pa.identity_id NOT IN ${SELF_SQL}`,
    )
    .all() as Row[]) {
    let list = peersOf.get(r.conv);
    if (!list) peersOf.set(r.conv, (list = []));
    list.push(r.k);
  }
  const bonds = mergeBonds(db, closeness(db).byIdentity);
  const firstMsgOf = new Map<string, number>();
  for (const r of db.query(`SELECT conversation_id AS conv, MIN(ts) AS ts FROM message WHERE deleted = 0 GROUP BY conversation_id`).all() as Row[]) firstMsgOf.set(r.conv, r.ts);
  const firstVisitOf = new Map<string, number>();
  for (const r of db.query(`SELECT conversation_id AS conv, MIN(start_at) AS at FROM visit WHERE conversation_id IS NOT NULL AND active >= 3 GROUP BY conversation_id`).all() as Row[]) firstVisitOf.set(r.conv, r.at);

  // Smooth participation, trailing chatter velocity, and closeness as of each message (no lookahead).
  const fold = new Interactions();
  const conts = new ContinuationLog();
  const wanted = new Map(rows.map((r) => [r.id as string, r]));
  const parts = new Map<string, Participation>();
  const extras = new Map<string, Partial<Facts>>();
  const quick = new Set<string>();
  const pending = new Map<string, { id: string; ts: number }[]>();
  for (const m of db
    .query(
      `SELECT m.id, m.conversation_id AS conv, m.ts, COALESCE(i.person_id, m.author_id) AS author, m.author_id IN ${SELF_SQL} AS mine,
         c.shape, m.reply_to_id AS reply_to, (m.mentions_self AND NOT m.mentions_all) AS ms,
         CASE WHEN m.author_id IN ${SELF_SQL} THEN rtrim(m.body, ' ' || char(9) || char(10) || char(13)) LIKE '%?' END AS q
       FROM message m LEFT JOIN identity i ON i.id = m.author_id LEFT JOIN conversation c ON c.id = m.conversation_id
       WHERE m.ts >= ? AND m.ts <= ? AND m.deleted = 0 ORDER BY m.ts`,
    )
    .iterate(from - 60 * DAY, end + HOUR) as Iterable<Row>) {
    if (m.shape !== 'direct' && m.shape !== 'self') conts.see(m.conv, { id: m.id, author: m.author, ts: m.ts, replyTo: m.reply_to, mine: !!m.mine, question: !!m.mine && !!m.q, mentionsSelf: !!m.ms });
    const r = wanted.get(m.id);
    if (r) {
      const f = JSON.parse(r.facts) as Facts;
      const members = f.members ?? membersOf.get(m.conv);
      const lastOwn = fold.lastOwn(m.conv);
      const chatter = fold.chatter(m.conv, m.ts);
      const part = participationOf(f.shape, members, lastOwn === null ? null : Math.max(0, m.ts - lastOwn), fold.answerRate(m.conv, m.ts), chatter, 0, useContinuation ? conts.of(m.id) : null);
      parts.set(m.id, part);
      const authorBond = f.author && !f.bot ? r3(bondScale(bondAt(bonds.get(f.author), m.ts))) : undefined;
      const chatBond = f.shape === 'group' ? groupBondAt(peersOf.get(m.conv) ?? [], bonds, m.ts) : undefined;
      const fv = firstVisitOf.get(m.conv);
      const fm = firstMsgOf.get(m.conv);
      const novel =
        f.shape === 'group' &&
        !f.cap &&
        !f.bot &&
        lastOwn === null &&
        Math.max(part.intimacy, chatBond ?? 0, authorBond ?? 0) >= 0.3 &&
        (fv === undefined || fv > m.ts) &&
        fm !== undefined &&
        m.ts - fm <= NOVEL_MS;
      const chatterVal = r3(chatterScale(chatter.msgsPerDay));
      extras.set(m.id, {
        ...(members !== undefined ? { members } : {}),
        ...(authorBond !== undefined ? { authorBond } : {}),
        ...(chatBond !== undefined ? { chatBond } : {}),
        ...(chatterVal > 0 ? { chatter: chatterVal } : {}),
        ...(novel ? { novel: true } : {}),
      });
      (pending.get(m.conv) ?? pending.set(m.conv, []).get(m.conv)!).push({ id: m.id, ts: m.ts });
    }
    if (m.mine) {
      for (const p of pending.get(m.conv) ?? []) if (m.ts - p.ts <= 30 * MIN) quick.add(p.id);
      pending.delete(m.conv);
    }
    fold.message({ conv: m.conv, ts: m.ts, author: m.author, mine: !!m.mine });
  }

  // A computer in use: a visit from a device that is not a phone, active, spanning the moment (two minutes' slack).
  const desks = (db.query(`SELECT start_at, end_at, device_label FROM visit WHERE end_at >= ? AND active > 0 ORDER BY start_at`).all(from - HOUR) as Row[]).filter((v) => !PHONE.test(v.device_label ?? ''));
  const deskAt = (ts: number) => desks.some((v) => v.start_at - 2 * MIN <= ts && ts <= v.end_at + 2 * MIN);
  const quiet = store.quietHours();

  const model = emptyAttnModel();
  let lastSound: number | null = null;
  const chatSound = new Map<string, number>();
  const chatShow = new Map<string, number>();
  const tz = -new Date().getTimezoneOffset() * MIN;
  const dayOf = (ts: number) => Math.floor((ts + tz) / DAY);
  const byDay = new Map<number, { sounds: number; buzzes: number; shows: number; showBursts: number; tierPush: number; tierBuzz: number; n: number }>();
  const byShape: Record<string, Record<string, number>> = {};
  const cross: Record<string, Record<string, number>> = {};
  const quickBand: Record<string, number> = {};
  const quickTier: Record<string, number> = {};
  const quickMissWhy: Record<string, number> = {};
  const tierChat = new Map<string, number>();
  for (const r of rows) {
    const raw = JSON.parse(r.facts) as Facts;
    const f: Facts = { ...raw, ...(extras.get(r.id) ?? {}) };
    if (!always.has(r.conv)) {
      const eff = triage.effectiveLevel(r.conv);
      always.set(r.conv, eff.level === 'all' && !eff.native);
    }
    const forced = always.get(r.conv) || (f.author !== null && alwaysPeople.has(f.author));
    const alert = typeof f.judge === 'number' ? judgedAlert(f.judge, alertBar(f)) : undefined;
    const out = loudness(
      {
        facts: f,
        words: words(r.body ?? ''),
        ...(alert !== undefined ? { alert } : {}),
        part: parts.get(r.id) ?? participationOf(f.shape, f.members, null, 0),
        moment: { desk: deskAt(r.ts), hour: new Date(r.ts).getHours(), sinceSound: lastSound !== null ? r.ts - lastSound : null, quiet: inQuietHours(quiet, r.ts) },
        ...(forced ? { rule: 'always' as const } : f.cap ? { rule: 'list' as const } : {}),
      },
      model,
      readily,
    );
    const d = dayOf(r.at);
    const day = byDay.get(d) ?? byDay.set(d, { sounds: 0, buzzes: 0, shows: 0, showBursts: 0, tierPush: 0, tierBuzz: 0, n: 0 }).get(d)!;
    day.n++;
    const sb = shapeBucket(f);
    (byShape[sb] ??= { total: 0, sound: 0, show: 0, inbox: 0, unread: 0 }).total++;
    byShape[sb][out.band]++;
    if (out.band === 'sound') {
      day.sounds++;
      // The devices sound once a chat's burst (delivery.ts BURST_MS).
      if (!chatSound.has(r.conv) || r.ts - chatSound.get(r.conv)! >= 5 * MIN) day.buzzes++;
      chatSound.set(r.conv, r.ts);
      lastSound = r.ts;
    } else if (out.band === 'show') {
      day.shows++;
      if (!chatShow.has(r.conv) || r.ts - chatShow.get(r.conv)! >= 10 * MIN) day.showBursts++;
      chatShow.set(r.conv, r.ts);
    }
    if (r.decision === 'push') {
      day.tierPush++;
      if (!tierChat.has(r.conv) || r.ts - tierChat.get(r.conv)! >= 5 * MIN) day.tierBuzz++;
      tierChat.set(r.conv, r.ts);
    }
    const tb = TIER_BAND[r.decision as P.NotifyTier] ?? 'unread';
    (cross[tb] ??= {})[out.band] = (cross[tb][out.band] ?? 0) + 1;
    if (quick.has(r.id)) {
      quickBand[out.band] = (quickBand[out.band] ?? 0) + 1;
      quickTier[tb] = (quickTier[tb] ?? 0) + 1;
      if (out.band !== 'sound' && out.band !== 'show') {
        const w = out.parts.wait;
        const k = `${out.band} (was ${tb}): ${sb}${f.judge === undefined ? ' unjudged' : ''}${f.cap ? ' list-only' : ''} want${out.parts.want >= 0.8 ? '>=.8' : out.parts.want >= 0.5 ? '>=.5' : '<.5'} keeps-${['min', 'hour', 'today', 'days'][w.indexOf(Math.max(...w))]}`;
        quickMissWhy[k] = (quickMissWhy[k] ?? 0) + 1;
      }
    }
  }
  const ds = [...byDay.values()].filter((d) => d.n >= 50);
  const mean = (k: keyof (typeof ds)[number]) => r1(ds.reduce((s, d) => s + (d[k] as number), 0) / Math.max(1, ds.length));
  const nQuick = Object.values(quickBand).reduce((a, b) => a + b, 0);
  const report = {
    days: ds.length,
    decisions: rows.length,
    readily,
    perDay: { soundMessages: mean('sounds'), soundBuzzes: mean('buzzes'), showMessages: mean('shows'), showBursts: mean('showBursts'), tierAlerts: mean('tierPush'), tierBuzzes: mean('tierBuzz') },
    maxDay: { soundBuzzes: Math.max(0, ...ds.map((d) => d.buzzes)), showBursts: Math.max(0, ...ds.map((d) => d.showBursts)), tierBuzzes: Math.max(0, ...ds.map((d) => d.tierBuzz)) },
    byShape,
    quick: {
      answeredWithin30: nQuick,
      atShowOrLouder: r3(((quickBand.sound ?? 0) + (quickBand.show ?? 0)) / Math.max(1, nQuick)),
      wasAlertOrConv: r3(((quickTier.sound ?? 0) + (quickTier.show ?? 0)) / Math.max(1, nQuick)),
      byBand: quickBand,
      belowShowByKind: quickMissWhy,
    },
    wasAgainstBands: cross,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'loudness-replay.json'), JSON.stringify(report, null, 2));
  const md = [
    `# Loudness replay`,
    '',
    `${rows.length} decisions over ${ds.length} days (days with 50 or more), the scale as it starts (no answers yet), nudge "${readily}".`,
    '',
    `| A day | Loudness | Previous |`,
    `| --- | --- | --- |`,
    `| Messages that would sound | ${report.perDay.soundMessages} | ${report.perDay.tierAlerts} |`,
    `| Sounds on the devices (once a chat's five minutes) | ${report.perDay.soundBuzzes} | ${report.perDay.tierBuzzes} |`,
    `| Silent shows (once a chat's ten minutes) | ${report.perDay.showBursts} (${report.perDay.showMessages} msgs) | — |`,
    `| Busiest day's sounds | ${report.maxDay.soundBuzzes} | ${report.maxDay.tierBuzzes} |`,
    '',
    `Answered within 30 minutes: ${nQuick} messages; at "show" or louder ${Math.round(report.quick.atShowOrLouder * 1000) / 10}% (previous: ${Math.round(report.quick.wasAlertOrConv * 1000) / 10}%).`,
    '',
    `Below "show" among them, by kind: ${Object.entries(quickMissWhy).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`,
    '',
    `## By chat shape and group size`,
    '',
    `| Shape | Total | ${BANDS.join(' | ')} |`,
    `| --- | --- | ${BANDS.map(() => '---').join(' | ')} |`,
    ...Object.entries(byShape)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([k, v]) => `| ${k} | ${v.total} | ${BANDS.map((b) => v[b] ?? 0).join(' | ')} |`),
    '',
    `## Bands against previous decisions (rows: previous, as a band; columns: loudness)`,
    '',
    `| | ${BANDS.join(' | ')} |`,
    `| --- | ${BANDS.map(() => '---').join(' | ')} |`,
    ...BANDS.map((t) => `| ${t} | ${BANDS.map((b) => cross[t]?.[b] ?? 0).join(' | ')} |`),
    '',
  ].join('\n');
  writeFileSync(join(outDir, 'loudness-replay.md'), md);
  console.log(md);
  store.db.close();
}

main();
