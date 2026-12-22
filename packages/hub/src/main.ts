import { findJxl } from './jxl.ts';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Categorizer, JevProvider, KeywordProvider, OllamaProvider, type CategoryProvider } from './categorize.ts';
import { ActivityStore } from './activity.ts';
import { ForYou } from './foryou.ts';
import { Attention } from './attention.ts';
import { exploreOn, InboxRanker, mailRankMode, rankMode } from './ranker.ts';
import { DemoManager, type ManagerLink } from './accounts-manager.ts';
import { loadDemoRuntime } from './demo-loader.ts';
import { MailHub, ManagerMailBackend } from './mail/index.ts';
import { mailPeople } from './mail/people.ts';
import { mailAttention } from './mail/attention.ts';
import { mailTriage, type MailNotice } from './mail/triage.ts';
import { keywordSortJudge, mailSort } from './mail/sort.ts';
import { APPROVALS_ACCOUNT, Notices, type NoticeDelivery } from './notices/index.ts';
import { NoticeAttention } from './notices/attention.ts';
import { Approvals } from './approvals.ts';
import { clearRead } from './clears.ts';
import { capped, Delivery } from './delivery.ts';
import { isFreshLive, STALE_LIVE_MS } from './latenews.ts';
import { Notifier } from './notify.ts';
import { RequestNotifier, requestChain, type RequestNotice } from './requestnotify.ts';
import { Devices } from './devices.ts';
import { Embeddings, Jev } from './embeddings.ts';
import { PushService } from './push.ts';
import { ReadQueue } from './readqueue.ts';
import { HubServer, mediaSigner } from './server.ts';
import { BRISK, paceFromEnv } from './readingpace.ts';
import { followFromEnv } from './follows.ts';
import { Store } from './store.ts';
import { RoutedSupervisor } from './remote.ts';
import { Supervisor } from './supervisor.ts';
import { STOP_QUESTION, Triage, URGENT, type Judge } from './triage.ts';
import { LoudLearner } from './loudlearn.ts';
import { mergeBonds } from './bonds.ts';
import { TriageVotes } from './votes.ts';
import { dailyRetrain } from './retrain.ts';
import { Scorecard, seedDemoScores } from './scorecard.ts';
import { loadVapidKeys } from './webpush.ts';
import { NightlyBackup, pruneMediaCacheSteps, rotateAdapterLogs, tightenPermissions } from './housekeeping.ts';
import { StartupTrace } from './startup.ts';
import { startCheckpointer } from './checkpoint.ts';
import { sliced } from './slices.ts';
import { StallWatch, timedWrite } from './stalls.ts';
import { ownCgroup, waitsOf } from './pressure.ts';
import { NdjsonFile, setSpanThrowHook, setTraceSink, span, spansBetween, type Span } from './trace.ts';
import { onRing, ringGate, ringWords, sweepCalls } from './callstate.ts';
import { CalendarAccounts, seedCalendarAccount } from './calendar-account.ts';
import { ErrorLog, jobFailed, reportError, setErrorLog } from './errors.ts';
import { readPassword } from './auth.ts';
import { noteListening, noteStopping, readRestarts, usualDown } from './restarts.ts';

// Each part of the start, logged in one line once requests are answered (startup.ts).
const startup = new StartupTrace();
startup.mark('code');

// Everything the hub writes is its user's alone: the database holds every message.
process.umask(0o077);
// One stray throw must not take the hub down. systemd would restart it, but every client would then start over with a
// full download, and what was queued would wait for the next start. Log it and carry on.
// Both also go to traces/errors.ndjson (errors.ts) once it is open, below.
process.on('uncaughtException', (e) => {
  console.error('uncaught exception (the hub keeps running)', e);
  reportError({ source: 'uncaught', where: 'process', error: e });
});
process.on('unhandledRejection', (e) => {
  console.error('unhandled rejection (the hub keeps running)', e);
  reportError({ source: 'rejection', where: 'process', error: e });
});

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`) || process.env[`DITHER_${n.toUpperCase()}`] === '1';
const opt = (n: string, d: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : (process.env[`DITHER_${n.toUpperCase().replace(/-/g, '_')}`] ?? d);
};

const repoRoot = resolve(import.meta.dir, '../../..');
// A demo world is its own hub with its own data dir (.data-demo unless told otherwise), never mixed into a real one.
const demo = flag('demo');
const demoRuntime = demo ? await loadDemoRuntime() : null;
const dataDir = resolve(opt('data', join(repoRoot, demo ? '.data-demo' : '.data')));
const port = Number(opt('port', '8460'));
const hostname = opt('host', '0.0.0.0');
const webDist = resolve(opt('web', join(repoRoot, 'packages/web/dist')));
const tlsCert = opt('tls-cert', '');
const tlsKey = opt('tls-key', '');
const tls = tlsCert && tlsKey ? { cert: resolve(tlsCert), key: resolve(tlsKey), ca: resolve(opt('tls-ca', join(dataDir, 'tls/ca.crt'))) } : undefined;
const plainPort = Number(opt('plain-port', String(port + 1)));

if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
for (const p of tightenPermissions(dataDir)) console.log(`made ${p} private to this user`);
const secretPath = join(dataDir, 'hub-secret');
if (!existsSync(secretPath)) writeFileSync(secretPath, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'), { mode: 0o600 });
chmodSync(secretPath, 0o600);
const secret = readFileSync(secretPath, 'utf8').trim();
// Every finished span to traces/hub.trace.ndjson, every hold of the event loop to traces/event-loop-stalls.ndjson,
// both rotated by size (docs/tracing.md; scripts/trace-summary.ts reads them). DITHER_TRACE=0 turns them off.
const traceOn = opt('trace', '1') !== '0';
const traceFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/hub.trace.ndjson')) : null;
const stallFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/event-loop-stalls.ndjson'), { maxBytes: 2 * 1024 * 1024, keep: 3 }) : null;
if (traceFile) setTraceSink(traceFile.push);
// Every real error, the hub's and the page's, to traces/errors.ndjson (errors.ts; the contract dither-accounts'
// bugwatch reads, docs/tracing.md "Errors"). Off with the trace.
const errorFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/errors.ndjson'), { maxBytes: 5 * 1024 * 1024, keep: 5 }) : null;
const errorLog = errorFile ? new ErrorLog(errorFile.push, { root: repoRoot, version: buildVersion() }).start() : null;
setErrorLog(errorLog);
// A span a throw ended is a job that failed, but for a request (its 5xx is reported as one, server.ts) and a command to
// an adapter (what came of it is its caller's to say: a refusal can be expected).
setSpanThrowHook((name, e) => {
  if (!/^[A-Z]+ \//.test(name) && !name.startsWith('command ')) jobFailed(name, e);
});
startup.mark('data dir');

/** This build's git short sha: DITHER_VERSION, else the checkout's HEAD; undefined when neither says. */
function buildVersion(): string | undefined {
  const v = process.env.DITHER_VERSION?.trim();
  if (v) return v.slice(0, 40);
  try {
    const r = Bun.spawnSync(['git', 'rev-parse', '--short=8', 'HEAD'], { cwd: repoRoot, stdout: 'pipe', stderr: 'ignore' });
    const sha = r.success ? r.stdout.toString().trim() : '';
    return /^[0-9a-f]{7,40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

const store = new Store(join(dataDir, 'hub.sqlite'), mediaSigner(secret));
startup.add(store.opening);
// SQLite's checkpoints on a thread of their own, not inside whichever commit of the hub's comes next (checkpoint.ts).
const checkpoints = startCheckpointer(store.db, join(dataDir, 'hub.sqlite'));
// What the last run left undecided, before this run's adapters add their own (decided once the server is up).
const leftover = store.takePendingTriage(Date.now() - 30 * 60_000);
// The activity log (docs/activity.md). DITHER_ACTIVITY_FEATURES=1 lets triage see what it says, as reasons only.
const activity = new ActivityStore(store, { featuresInTriage: args.includes('--activity-features') || process.env.DITHER_ACTIVITY_FEATURES === '1' });
activity.prune(Date.now(), true);
startup.mark('activity log');
const triage = new Triage(store, activity);
// Cap cold-cache activity feature scans so a 200k-message channel warming after restart never stalls live triage.
triage.activityTimeoutMs = 500;
const votes = new TriageVotes(store, triage);
// One loudness scale (loudness.ts, docs/notifications.md): decides what sounds, shows silently, waits in the inbox, or stays unread.
const loud = new LoudLearner(store);
triage.loud = loud;
loud.mark = (id, marks) => void votes.mark(id, marks, undefined, { defer: true });
loud.namer = votes.namer();
// Notices' and mail's marks teach the scale too (loudlearn.ts otherExamples), and mail's own vote route says so.
loud.others = (now) => votes.others.flatMap((o) => o.examples(now));
votes.onMark = (id, marks) => loud.fromMark(id, marks, undefined, { defer: true });
/** When the last sound went out: a second one minutes later costs more (loudness.ts momentKeys). */
let lastSoundAt: number | null = null;
// For you (docs/foryou.md): served items and their events are logged only while the activity log is on.
const foryou = new ForYou(store, {
  logging: () => activity.enabled,
  levelOf: (id) => triage.effectiveLevel(id).level,
  worth: (c: { conv: string; author: string | null }) => loud.worth(c),
});
// How the models did, day by day (scorecard.ts, docs/scorecard.md): each day scored once its outcomes are in. A demo
// world has three invented weeks of it.
const scorecard = new Scorecard(store.db);
if (demo) seedDemoScores(store.db, Date.now());
// A demo world's calibration feed (demo-calibration.ts): once its accounts have brought messages in.
if (demoRuntime) {
  const seedCalibration = setInterval(() => {
    try {
      if (demoRuntime.seedDemoCalibration(store.db, loud, loud.prefs())) clearInterval(seedCalibration);
    } catch (e) {
      clearInterval(seedCalibration);
      console.error('demo calibration', e);
    }
  }, 2000);
}
const attention = new Attention(store, triage);
attention.affinityOf = (cid, peer) => loud.affinity({ conv: cid, author: peer });
// The inbox's learned order (ranker.ts, docs/inbox.md). DITHER_INBOX_RANK=shadow works it out without sorting by it; off.
// DITHER_INBOX_EXPLORE=0 sorts by its mean instead of a Thompson sample. DITHER_INBOX_MAIL: the order with mail sorts
// chats and mail together (`model`, the default), runs in shadow (`shadow`), or is left out (`off`).
const ranker = new InboxRanker(
  store,
  triage,
  rankMode(process.env.DITHER_INBOX_RANK),
  join(dataDir, 'hub.sqlite'),
  Date.now,
  exploreOn(process.env.DITHER_INBOX_EXPLORE),
  mailRankMode(process.env.DITHER_INBOX_MAIL),
);
attention.judge = ranker;
// The learned order learns from rows weighed as the inbox weighs them now.
ranker.owedTable = () => attention.owedTable;
ranker.needsModel = () => attention.needsModel;
// Per-device notification rules (docs/devices.md).
const devices = new Devices(store, triage);
// One notification per conversation, buzzing once a burst (docs/notifications.md).
const delivery = new Delivery(store, triage);
// A chat's row keeps its loudest band for an hour.
delivery.keepTop = 3_600_000;
triage.momentOf = (now) => ({ desk: delivery.inUse(now), sinceSound: lastSoundAt !== null && lastSoundAt <= now ? now - lastSoundAt : null });
// A person waiting on you: the inbox's needs-reply chance, more the longer they have waited (up to twice, at a day).
triage.owedOf = (cid) => {
  // Before the first (sliced) scores are in, view() would score every chat at once on triage's thread.
  if (!attention.hasScores) return null;
  const v = attention.view(cid);
  if (!v?.needsReply || !v.owedSince) return null;
  return v.needsReply * (1 + Math.min(1, Math.max(0, Date.now() - v.owedSince) / 86_400_000));
};
triage.estimateTimeOf = (cid, shape, personKey, pReply, now) => {
  if (!attention.hasScores) return null;
  return attention.estimateTime(cid, shape, personKey, { pReply, owed: pReply > 0.2 }, now);
};
// New requests from someone you know notify once (docs/add.md "Requests").
const requestNotices = new RequestNotifier(store);
devices.otherChain = (id) => otherChain(id);
/** Rule keys for what is not a chat conversation: a request (its account, its network), a mail thread once mail is on (below). */
let mailChain: ((id: string) => string[] | null) | null = null;
let noticeChain: ((id: string) => string[] | null) | null = null;
function otherChain(id: string): string[] | null {
  if (id.startsWith('req_')) return requestChain(store.db, id);
  if (id.startsWith('apv_chat:')) return [`conversation:${id}`, `account:${APPROVALS_ACCOUNT}`, 'network:notice'];
  return mailChain?.(id) ?? noticeChain?.(id) ?? null;
}
attention.activity = activity;
// Message embeddings and jev's answers as content features (docs/embeddings.md): made in the background, never blocking.
const embeddings = flag('embeddings') ? new Embeddings(store.db, join(dataDir, 'embeddings.sqlite'), { jev: new Jev(process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862') }) : null;
embeddings?.start();
// The shadow model weighs them (votes.ts); the live decision does not.
if (embeddings) triage.content = (id) => embeddings.features(id, 'important');
// What reads a message that may alert (docs/notifications.md): jev, the machine's local model, unless
// DITHER_ALERT_MODEL says otherwise: `keyword` (a demo hub's: urgent words) or `off` (only your rules alert).
triage.judge = alertJudge();
// Who wrote when, for the Conversation rule: folded now, not when the first message arrives.
triage.warm();
function alertJudge(): Judge | null {
  const name = process.env.DITHER_ALERT_MODEL ?? (demo ? 'keyword' : 'jev');
  if (name === 'off') return null;
  if (name === 'keyword') return async (text) => (URGENT.test(text) ? 0.6 : 0.01);
  try {
    const jev = new Jev(process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862', 10_000);
    return async (text) => (await jev.judge(STOP_QUESTION, [text]))[0] ?? null;
  } catch (e) {
    console.error(`alerts: ${(e as Error).message}; only your rules alert`);
    jobFailed('alerts: model', e);
    return null;
  }
}
// Your words in a "why" (loudlearn.ts): read by the local model alone, as the alert question is; keywords on a demo hub.
if (!demo && process.env.DITHER_ALERT_MODEL !== 'off' && process.env.DITHER_ALERT_MODEL !== 'keyword') {
  try {
    const jev = new Jev(process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862', 10_000);
    loud.ask = async (question, text) => (await jev.judge(question, [text]))[0] ?? null;
  } catch (e) {
    console.error(`attention: ${(e as Error).message}; reasons from your words by keywords`);
  }
}
startup.mark('models');

// Triage runs serially so notifications keep message order. Each message waits in triage_pending until it is decided,
// so one a crash or restart caught in the queue is decided at the next start (below, after the server starts).
let queue = Promise.resolve();
function triageLater(ids: string[]) {
  const now = Date.now();
  const fresh = ids.filter((id) => isFreshLive(store.one<{ ts: number }>('SELECT ts FROM message WHERE id = ?', id)?.ts, now));
  if (!fresh.length) return;
  store.pendTriage(fresh);
  queue = queue.then(() => triageNow(fresh)).catch((e) => {
    console.error('triage queue', e);
    jobFailed('triage queue', e);
  });
}
async function triageNow(ids: string[]) {
  await store.callSetup.wait();
  // The new messages' content features, if jev answers quickly; else triage goes on without them (embeddings.ts
  // stops waiting for a minute after jev was slow, so a hung jev cannot hold notifications up).
  await embeddings?.prepare(ids, 800).catch(() => {});
  for (const id of ids) {
    // Give pending socket events a turn even when a whole batch hits warm caches.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await store.callSetup.wait();
    await span('triage', {}, (sp) => triageOne(id, sp));
  }
}
async function triageOne(id: string, sp: Span) {
  let done = false;
  try {
    const d = await triage.decide(id);
    if (!d) return;
    sp.set({ decision: d.decision, unjudged: !!d.unjudged });
    // The message may have gone while it was decided (a leave, a deleted account).
    const conversationId = store.one<{ conversation_id: string }>('SELECT conversation_id FROM message WHERE id = ?', id)?.conversation_id;
    if (!conversationId) return;
    // What the decision writes, in one commit rather than four: each commit waits for the disk, and on a busy
    // machine that wait holds the hub.
    timedWrite('triage decision', () =>
      store.db.transaction(() => {
        store.setTriage(id, d, d.facts);
        if (d.features) activity.keepInputs(id, d.features);
        attention.triaged(id, d);
        store.triageDone(id);
      })(),
    );
    done = true;
    store.dirty.messages.set(id, true);
    // Sound and Show reach the devices; Inbox and Unread stay in the app.
    const sent =
      d.decision === 'push' || d.decision === 'quiet'
        ? deliver(d.title, d.body, conversationId, id, d.reasons, server.replyFields(conversationId, id), 'message', d.decision, d.score, { rule: !!d.alwaysNotify, capped: capped(d.decision, d.facts), ...(d.deskToast ? { deskToast: true } : {}) })
        : false;
    if (d.decision === 'push' && sent) lastSoundAt = Date.now();
    // The local model was too slow: the message went out silent, and is read again once it has had time.
    if (d.unjudged) setTimeout(() => void judgeLate(id), LATE_JUDGE_MS);
  } catch (e) {
    console.error('triage failed', id, e);
    jobFailed('triage', e);
    sp.fail(e);
  } finally {
    if (!done) store.triageDone(id);
  }
}

/** How long after a decision the local model could not read in time it is asked again. */
const LATE_JUDGE_MS = 20_000;
/** A message the local model was too slow for, read again: if it is an alert after all, it goes out as one. */
async function judgeLate(id: string) {
  try {
    await store.callSetup.wait();
    const was = store.one<{ decision: string }>('SELECT decision FROM triage WHERE message_id = ?', id)?.decision;
    const conversationId = store.one<{ conversation_id: string }>('SELECT conversation_id FROM message WHERE id = ?', id)?.conversation_id;
    if (!conversationId || was === 'push' || was === 'silent') return;
    const d = await triage.decide(id);
    if (!d || d.unjudged || (d.decision !== 'push' && !d.deskToast)) return;
    store.setTriage(id, d, d.facts);
    store.dirty.messages.set(id, true);
    attention.triaged(id, d);
    deliver(d.title, d.body, conversationId, id, d.reasons, server.replyFields(conversationId, id), 'message', d.decision as 'push' | 'quiet', d.score, d.deskToast ? { deskToast: true } : {});
  } catch (e) {
    console.error('late alert check failed', id, e);
    jobFailed('late alert check', e);
  }
}

/** Chat's, mail's and notices' notifications (notify.ts). Made once push and server are. */
let notifier: Notifier | null = null;
const deliver: (...a: Parameters<Notifier['message']>) => boolean = (...a) => notifier?.message(...a) ?? false;
const deliverMail = (n: MailNotice) => {
  const ok = notifier?.mail(n) ?? false;
  if (ok && n.level === 'push') lastSoundAt = Date.now();
};
const deliverNotice = (n: NoticeDelivery) => {
  const ok = notifier?.notice(n) ?? false;
  if (ok && n.level === 'push') lastSoundAt = Date.now();
  return ok;
};

/** A request's row on the list sorts as something the network would have notified you about. */
const REQUEST_IMPORTANCE = 0.8;
/**
 * A new request from someone you know (requestnotify.ts, docs/add.md): a silent row on the phone's list and nothing
 * on a computer, opening the request under Requests. Device rules for its account or network keep it off.
 */
function deliverRequest(n: RequestNotice) {
  const nid = activity.notification({ kind: 'request' });
  const quiet = devices.quietOn(n.requestId, false);
  const look = { network: n.network, ...(n.icon ? { icon: n.icon } : {}) };
  server.notify({ t: 'notify', requestId: n.requestId, title: n.title, body: n.body, reasons: [n.reason], level: 'digest', ...look, ...(nid ? { nid } : {}), ...(quiet.length ? { quiet } : {}) });
  push
    .notify(n.title, n.body, undefined, { ...look, requestId: n.requestId, level: 'quiet', tier: 'digest', importance: REQUEST_IMPORTANCE, ...(nid ? { nid } : {}) }, [...quiet, ...push.desktops()], 'quiet')
    .then((r) => nid && activity.sent(nid, r, false))
    .catch((e) => {
      console.error('push failed', e);
      jobFailed('push: request', e);
    });
}

const pushClearFailed = (e: unknown) => {
  console.error('push clear failed', e);
  jobFailed('push: clear', e);
};
/**
 * A call ringing you (callstate.ts, docs/calls.md "Ringing"): once, as an alert that sounds on every device, with
 * Answer and Decline; taken back from the Android app and eligible desktop browsers when it stops ringing.
 * A mute that covers it and device rules keep it off; the ring card in open pages shows either way.
 */
onRing(store, (n) => {
  const c = n.call;
  const tag = `call:${c.id}`;
  if (n.kind === 'stop') {
    const reads = [{ id: tag, upTo: Date.now() }];
    store.dirty.extra.push({ t: 'cleared', reads });
    Promise.all([push.clear(tag), push.clearBrowsers(reads)]).catch((e) => console.error('push clear failed', e));
    return;
  }
  const gate = ringGate(store, c);
  if (gate !== 'ring') {
    console.log(`ring: ${c.id} not sent to devices (muted)`);
    return;
  }
  const { title, body } = ringWords(store, c);
  const look = store.notifyLook(c.conversationId, undefined);
  const call = { id: c.id, tag, accountId: c.accountId, canAnswer: c.canAnswer, canDecline: c.canDecline };
  // Logged as a notification of its own, so the phones' delivered and shown reports say whether it rang there.
  const nid = activity.notification({ kind: 'ring', conversationId: c.conversationId });
  push
    .notify(title, body, c.conversationId, { ...look, call, level: 'push', tier: 'push', ...(nid ? { nid } : {}) }, devices.quietOn(c.conversationId, false), 'push')
    .then((r) => nid && activity.sent(nid, r, true))
    .catch((e) => console.error('push failed', e));
});

// Read anywhere since its notification went out: off open pages, the phones and the computers (clears.ts). New
// requests that settled: judged, once each.
setInterval(
  () =>
    span('notifications: read and requests', {}, () => {
      void clearRead({ delivery, push, live: (ev) => store.dirty.extra.push(ev), failed: pushClearFailed });
      for (const n of requestNotices.due()) deliverRequest(n);
      // Rings the network left hanging stop, as missed (callstate.ts).
      sweepCalls(store);
    }),
  5_000,
);

// Upkeep (housekeeping.ts): a nightly copy of the database, the media cache under its size, logs rotated, and triage
// rows nobody learns from let go after 90 days.
const backup = new NightlyBackup({ dataDir, db: join(dataDir, 'hub.sqlite') });
if (!demo) backup.start();
const upkeep = () => span('upkeep', {}, upkeepNow);
const upkeepNow = async () => {
  try {
    // Tens of thousands of files: a slice at a time (slices.ts).
    const m = await sliced('upkeep: media cache', pruneMediaCacheSteps(join(dataDir, 'media-cache')));
    if (m.removed) console.log(`media cache: removed ${m.removed} files, ${Math.round(m.bytes / 1048576)} MB kept`);
    rotateAdapterLogs(join(dataDir, 'accounts'));
    // In batches, with room for everything else between them.
    let gone = 0;
    for (let n = store.pruneTriage(); n > 0; n = store.pruneTriage()) {
      gone += n;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (gone) console.log(`triage: let go of ${gone} rows nobody learns from`);
  } catch (e) {
    console.error('upkeep failed', e);
    jobFailed('upkeep', e);
  }
};
setTimeout(() => void upkeep(), 60_000);
setInterval(() => void upkeep(), 6 * 3_600_000);

// Fill the search indexes (docs/search.md) in batches after startup, newest first. The time index
// stays usable while attachment and preview indexing catches up.
if (!store.searchIndexReady)
  setTimeout(() => {
    const t = Date.now();
    sliced('search: fill indexes', store.fillSearchIndexSteps())
      .then(() => console.log(`search: indexes filled in ${Math.round((Date.now() - t) / 1000)} s`))
      .catch((e) => (console.error('search: index fill failed', e), jobFailed('search index', e)));
  }, 90_000);
// The scorecard, in slices (slices.ts): a few minutes after the start (backfilling every day the data covers, the
// first time), then every hour, which finds the day that matured since.
setTimeout(() => void scorecard.run(), 3 * 60_000);
setInterval(() => void scorecard.run(), 3_600_000);

setInterval(
  () => {
    if (stopping) return;
    void span('votes and calibration', {}, () =>
      dailyRetrain(votes, loud)
        .catch((e) => (console.error('triage: daily retrain failed', e), jobFailed('triage: daily retrain', e)))
        .finally(() => {
          if (stopping) return;
          // The calibration feed: what came, once what you did with it is known (at most once an hour), using the newly refit model.
          try {
            loud.feed.fill(loud.prefs());
          } catch (e) {
            console.error('calibration: feed fill failed', e);
            jobFailed('calibration: feed fill', e);
          }
        }),
    );
  },
  60_000,
);

const push = new PushService(store, loadVapidKeys(dataDir), process.env.DITHER_PUSH_SUBJECT ?? process.env.DITHER_PUBLIC_URL ?? 'https://github.com/libdither/dither-chat');
// A tap or a swipe: a browser no longer shows that notification (clears.ts).
activity.noted = (w) => {
  push.browsers.noted(w);
};

/**
 * jev, the machine's reranker, unless DITHER_CATEGORY_MODEL says otherwise ("keyword", or an Ollama model name). A demo
 * hub keeps to keywords so its world is the same every time.
 */
function categoryProvider(): CategoryProvider {
  const name = process.env.DITHER_CATEGORY_MODEL ?? (demo ? 'keyword' : 'jev');
  if (name === 'keyword') return new KeywordProvider();
  try {
    if (name === 'jev') return new JevProvider(process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862');
    return new OllamaProvider(process.env.DITHER_OLLAMA_URL ?? 'http://127.0.0.1:11434', name);
  } catch (e) {
    console.error(`categories: ${(e as Error).message}; using keywords`);
    jobFailed('categories: model', e);
    return new KeywordProvider();
  }
}
const categorizer = new Categorizer(store, categoryProvider());
store.categoryProvider = categorizer.provider.id;
startup.mark('categories');

// dither-calendar beside the hub (calendar-account.ts, docs/calendar.md): on while an enabled calendar account is. Its
// account runs in the hub, linked to the calendar's address; never on a demo hub.
const calendars = new CalendarAccounts(store, { broadcast: (evs) => server.broadcast(evs), demo });
const supOpts = {
  hubAdapterUrl: `ws://127.0.0.1:${tls ? plainPort : port}/adapter`,
  dataDir,
  repoRoot,
  inproc: (acc: import('./store.ts').AccountRow, dir: string) => calendars.factory(acc) ?? demoRuntime?.demoFactory(acc, dir) ?? null,
  onFresh: triageLater,
};
// dither-accounts (docs/accounts.md): the accounts its manager runs come through it; the rest run here as always.
const accountsUrl = process.env.DITHER_ACCOUNTS_URL;
const accountsPage = process.env.DITHER_ACCOUNTS_PUBLIC_URL || null;
const sup = accountsUrl && !demo ? new RoutedSupervisor(store, supOpts, { url: accountsUrl, dataDir, repoRoot, publicUrl: accountsPage }) : new Supervisor(store, supOpts);
if (sup instanceof RoutedSupervisor) {
  store.accountsManager = { url: accountsPage, reachable: false };
  store.accountManaged = (id) => sup.managed(id);
}

// Mail (docs/mail.md): through dither-accounts' mail interface, or a fake account in a demo world; off otherwise.
const demoMail = demoRuntime ? new demoRuntime.FakeMailBackend() : null;
const mailBackend = demoMail ?? (sup instanceof RoutedSupervisor ? new ManagerMailBackend({ callRaw: (a, op, input, t) => sup.callMail(a, op, input, t), askMailAgain: () => sup.askMailAgain() }) : null);
if (sup instanceof RoutedSupervisor && mailBackend instanceof ManagerMailBackend) sup.mail = mailBackend;
// A manager on this machine reads attachments from the outbox's folder; one elsewhere gets their bytes.
if (mailBackend instanceof ManagerMailBackend) mailBackend.localFiles = /^(?:https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(accountsUrl ?? '');
// Every mail account keeps all of its mail unless it is turned off for it (mail/keep.ts, docs/mail.md "Keeping all mail").
// A demo world keeps a year, as the verify scripts expect (its receipt only the server finds), unless DITHER_DEMO_MAIL_KEEP.
const keepAll = !demo || !!process.env.DITHER_DEMO_MAIL_KEEP;
const mail = new MailHub({ db: store.db, backend: mailBackend, managerUrl: accountsPage, dataDir, keepAll, media: { dir: join(dataDir, 'media-cache'), key: secret, ...(demoMail && demoRuntime ? demoRuntime.demoMailImages : {}) } });
// Correspondents become identities and persons (mail/people.ts).
mailPeople(mail)?.connect(store);
// Mail from people in the one-list inbox, scored with the chats (mail/attention.ts).
mailAttention(mail)?.connect(store, attention);
ranker.mailOwedTable = () => mailAttention(mail)?.owedTable;
// New mail from people triaged by chat's model, with chat's votes, and notified the same way (mail/triage.ts).
const mailTriaged = mailTriage(mail);
if (mailTriaged) {
  mailTriaged.connect({ store, triage, votes, deliver: (n) => deliverMail(n) });
  mailChain = (id) => mailTriaged.chain(id);
}
// Mail not from a person sorted into buckets by the local model and your reading (mail/sort.ts): DITHER_SORT_MODEL
// `off` asks nothing (codes and your reading alone), `keyword` is the demo hub's stand-in.
const sorter = mailSort(mail);
if (sorter) {
  const name = process.env.DITHER_SORT_MODEL ?? (demo ? 'keyword' : 'jev');
  if (name === 'keyword') sorter.judge = keywordSortJudge;
  else if (name !== 'off') {
    try {
      const jev = new Jev(process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862', 60_000);
      sorter.judge = (question, texts, instruct) => jev.judge(question, texts, instruct);
    } catch (e) {
      console.error(`mail sort: ${(e as Error).message}; sorted by your reading alone`);
    }
  }
  sorter.start();
}
// Notices (docs/notices.md): dither-accounts' notifications interface, or a fake source in a demo world; off otherwise.
const demoNotices = demoRuntime ? new demoRuntime.FakeNoticeSource() : null;
const noticeLink = demoNotices ?? (sup instanceof RoutedSupervisor ? { call: (a: string, op: string, input: Record<string, unknown>, t: number) => sup.callNotices(a, op, input, t), askAgain: () => sup.askNoticesAgain() } : null);
const notices = noticeLink ? new Notices({ store, triage, votes, link: noticeLink, deliver: (n) => deliverNotice(n), managerUrl: accountsPage, access: demoNotices ? 'granted' : 'unreachable' }) : null;
const noticeAttention = notices ? new NoticeAttention(store) : null;
if (noticeAttention) attention.sources.push(noticeAttention);
if (notices) noticeChain = (id) => notices.chain(id);
if (sup instanceof RoutedSupervisor && notices) sup.notices = notices;
// Approvals (docs/approvals.md): what services ask you, answered on a paired device (through the manager's `approver`
// account) or on the page; each request is a notice too, so it notifies. A demo world has invented devices.
const demoApprovals = demoRuntime ? new demoRuntime.DemoApprovalLink() : null;
const approvals = new Approvals({
  dataDir,
  link: demoApprovals ?? (sup instanceof RoutedSupervisor ? sup.approvalLink() : null),
  notices: notices
    ? {
        raise: (n) => notices.local(APPROVALS_ACCOUNT, { id: n.id, source: 'approvals', title: n.title, body: n.body.slice(0, 600) || null, url: null, reason: n.kind, context: n.chatSlug, subject: null, actors: [], at: n.at, unread: true, urgency: n.urgency }),
        read: (id) => notices.localRead(APPROVALS_ACCOUNT, id),
      }
    : null,
});
if (demoApprovals) demoApprovals.approvals = approvals;
if (sup instanceof RoutedSupervisor) sup.approvals = approvals;
// Mail threads and groups of notices: their lines, and when they were read (delivery.ts).
delivery.other = {
  gather: (id, m) => mailTriaged?.gather(id, m) ?? notices?.gather(id, m) ?? null,
  readTs: (id) => mailTriaged?.readTs(id) ?? notices?.readTs(id) ?? null,
};
// Notifications sent before a restart still leave the phones when their chat is read (delivery.ts).
delivery.restore();

const readQueue = new ReadQueue(store, sup);
readQueue.start();
startup.mark('mail');

// The page's one list of accounts (accounts-manager.ts): what dither-accounts lists, or a demo world's stand-in for it.
const manager: ManagerLink | null = sup instanceof RoutedSupervisor ? sup : demo ? new DemoManager({ store, mail: demoMail, notices: demoNotices }) : null;

const server = new HubServer(store, sup, triage, {
  port,
  // A demo world (invented data, its own data dir) answers without the login; a hub with real accounts never does
  // (docs/login.md).
  open: demo && !store.accounts().some((a) => !a.demo),
  manager: manager ?? undefined,
  hostname,
  dataDir,
  webDist,
  secret,
  tls,
  plainPort,
  push,
  readTs: (tag) => delivery.readTs(tag),
  readQueue,
  onCategoriesChanged: (force) => void categorizer.refresh(force),
  probeCategory: (question) => categorizer.probe(question),
  attention,
  activity,
  foryou,
  devices,
  votes,
  loud,
  scorecard,
  archiveMedia: !demo,
  // JPEG XL (jxl.ts, docs/files.md "JPEG XL"): cjxl and djxl from PATH, DITHER_JXL_DIR or nix; kept pictures packed.
  jxl: () => findJxl({ nix: true }),
  packMedia: !demo && process.env.DITHER_JXL_PACK !== '0',
  // Message search on a thread of its own, reading the same database (search-thread.ts, docs/search.md).
  searchFile: join(dataDir, 'hub.sqlite'),
  // Same person? on a thread of its own; jev and local CLIP avatar embeddings stay off on a demo world (docs/same-person.md).
  matches: {
    file: join(dataDir, 'hub.sqlite'),
    jevUrl: demo || process.env.DITHER_MATCH_MODEL === 'off' ? null : (process.env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862'),
    visionDir: demo || process.env.DITHER_VISION_EMBED === 'off' ? null : dataDir,
  },
  // Index jobs and the gap fill read like a person (readingpace.ts); a demo's networks are fake, so no need there.
  pace: demo ? BRISK : paceFromEnv(),
  // A followed post's replies found by the hub's own checks are decided like any new message (follows.ts).
  onFresh: triageLater,
  follow: followFromEnv(),
  mail,
  notices: notices ?? undefined,
  approvals,
  calendar: calendars,
  // A reminder you set on a network (Discord's "Remind me") notifies like an alert (saved.ts).
  // A send that waits for you with no device on its chat (sendqueue.ts): told like a reminder, held, no read closes it.
  onSendHeld: (n) => deliver(n.title, n.body, n.conversationId, n.messageId, ['A message you sent is waiting for you'], {}, 'held', 'push'),
  onSavedReminder: (n) => deliver(n.title, n.body, n.conversationId, n.messageId, ['A reminder you set on Discord'], server.replyFields(n.conversationId, n.messageId), 'held', 'push'),
  turn: (() => {
    const urls = process.env.DITHER_TURN_URLS?.split(',').map((u) => u.trim()).filter(Boolean);
    const secret = process.env.DITHER_TURN_SECRET;
    const cfKey = process.env.DITHER_CF_TURN_KEY_ID?.trim();
    const cfToken = process.env.DITHER_CF_TURN_API_TOKEN?.trim();
    const cfTtl = Number(process.env.DITHER_CF_TURN_TTL);
    const cloudflare = cfKey && cfToken ? { keyId: cfKey, apiToken: cfToken, ...(Number.isFinite(cfTtl) && cfTtl > 0 ? { ttlSeconds: cfTtl } : {}) } : undefined;
    if (!(urls?.length && secret) && !cloudflare) return undefined;
    return { ...(urls?.length && secret ? { urls, secret } : {}), ...(cloudflare ? { cloudflare } : {}) };
  })(),
  demoCallRoom: demoRuntime?.demoCallRoom,
  onDemoReset: !demoRuntime ? undefined : async () => {
    for (const a of store.accounts().filter((a) => a.demo)) {
      await sup.stop(a.id);
      store.deleteAccount(a.id);
    }
    store.db.query(`DELETE FROM meta WHERE key = 'demo_overlay'`).run();
    for (const a of demoRuntime.createDemoAccounts(store)) sup.start(a.id);
    demoRuntime.applyDemoOverlay(store);
    if (demoMail) {
      demoMail.removeAccount(demoRuntime.DEMO_MAIL_ACCOUNT);
      mail.deleteNow(demoRuntime.DEMO_MAIL_ACCOUNT);
      demoRuntime.seedDemoMail(demoMail);
    }
  },
});

approvals.onChange = (id, chatId) => server.broadcast([{ t: 'approvalChange', ...(id ? { id } : {}), chatId }]);
activity.usingChat = (now) => server.usingChat(now);
delivery.liveDesktop = (now) => server.presence(now).desktops > 0;
delivery.computerFirst = () => loud.prefs().computerFirst;
push.browsers.liveDevice = (device) => server.hasDevice(device);
notifier = new Notifier({ store, activity, devices, push, delivery, server, computerFirst: () => loud.prefs().computerFirst, maxAgeMs: STALE_LIVE_MS });


const realAccounts = store.accounts().filter((a) => !a.demo);
if (demo && realAccounts.length) {
  console.error(`--demo: ${dataDir} holds real accounts. A demo world needs its own data dir: pass --data <dir> (default .data-demo).`);
  process.exit(1);
}
// A calendar account alone does not make a hub a real one: a demo world reopened with a calendar beside it keeps its world.
if (!demo && realAccounts.some((a) => a.network !== 'calendar')) {
  // A real hub carries no demo world. Older hubs mixed them; removing the accounts also drops what only they saw.
  for (const a of store.accounts().filter((a) => a.demo)) {
    store.deleteAccount(a.id);
    console.log(`removed demo account ${a.id}: demo worlds now run as their own hub (--demo)`);
  }
  store.db.query(`DELETE FROM meta WHERE key = 'demo_overlay'`).run();
}
// A demo world showing adversarial features from the start (scripts/manual/verify-history.ts): before its history is seeded.
if (demo && flag('adversarial') && !store.retention().adversarial) store.setRetention({ ...store.retention(), adversarial: true, deleted: true, disappearing: true, statuses: true, presence: true, members: true, voice: true });
if (demoRuntime && !store.accounts().some((a) => a.demo)) demoRuntime.createDemoAccounts(store);
// The first start with calendar accounts: the calendar this hub had by DITHER_CALENDAR_URL (or its default) becomes
// one, once (calendar-account.ts). Removing it later sticks.
const seededCalendar = seedCalendarAccount(store, process.env, demo);
calendars.sync();
if (seededCalendar) console.log(`calendar: added a calendar account for ${calendars.url()} (once; remove it under Accounts to turn the calendar off)`);
if (demoMail && demoRuntime && !mail.store.account(demoRuntime.DEMO_MAIL_ACCOUNT)) demoRuntime.seedDemoMail(demoMail);
else if (demoMail && demoRuntime) demoRuntime.seedDemoMail(demoMail, mail.store.account(demoRuntime.DEMO_MAIL_ACCOUNT)!.created_at);
if (demoNotices && demoRuntime && notices) {
  demoRuntime.seedDemoNotices(demoNotices);
  demoNotices.attach(notices);
}
if (demoApprovals && demoRuntime && process.env.DITHER_DEMO_CHATTER !== '0') {
  demoRuntime.seedDemoApprovals(approvals, demoApprovals);
}
if (manager instanceof DemoManager) manager.publish();
startup.mark('server');
// What the last run's stop could not apply (supervisor.ts `settle`), in before any adapter or the manager can send
// anything newer.
if (sup.resume()) startup.mark('carried-over events');
// Before the manager's first account list, so mail hears it.
mail.start();
startup.mark('mail start');
if (sup instanceof RoutedSupervisor) {
  await sup.connectOrRetry();
  startup.mark('accounts manager');
}
sup.startAll();
if (demoRuntime && store.accounts().some((a) => a.demo)) demoRuntime.applyDemoOverlay(store);
startup.mark('adapters');
server.start();
startup.mark('http listen');
// How long the stop before this one took to come back to here: the usual time a stopping hub tells the pages (restarts.ts).
noteListening(dataDir);
// The web build's files packed hard once, on the thread pool, what index.html loads first (compress.ts PackedFiles).
{
  const began = performance.now();
  void server.packed.packAll(webDist).then(() => {
    const s = server.packed.stats();
    if (s.files) console.log(`web build packed: ${s.files} files, ${Math.round(s.bytes / 1024)} KB to ${Math.round(s.packed / 1024)} KB as zstd in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  });
}
// Every hold-up of the event loop from here on, with what began in it, for the first ten minutes (stalls.ts).
// With what the hub's own threads waited on in each, from its cgroup's pressure files (pressure.ts).
const stalls = new StallWatch({ record: stallFile?.push ?? null, spans: spansBetween, waits: waitsOf(ownCgroup()) }).begin();
// Beside the stall log's summary: whether the checkpoints kept up, and how long the longest took on its own thread.
setTimeout(() => {
  const c = checkpoints.stats;
  console.log(`checkpoints: ${c.done} in the first 10 min, the longest ${Math.round(c.longestMs)} ms off the hub's thread${c.failed ? `, ${c.failed} failed` : ''}`);
}, 10 * 60_000).unref();
calendars.start();
span('attention: first scoring', {}, () => attention.start((events) => server.broadcast(events)));
if (notices && noticeAttention) {
  notices.onChange = () => {
    noticeAttention.touch();
    const evs = attention.sync([]);
    if (evs.length) server.broadcast(evs);
  };
}
// People-graph closeness (closeness.ts, worker thread) feeds both chat triage (bondAt) and inbox ranking.
let bondRun: unknown = null;
let bondMap: Map<string, number[]> | null = null;
triage.bonds = () => {
  const run = server.closeness.peek();
  if (!run) return bondMap;
  if (run !== bondRun) {
    bondRun = run;
    bondMap = mergeBonds(store.db, run.byIdentity);
  }
  return bondMap;
};
triage.priorsOf = () => server.closeness.peekPriors();
ranker.bonds = () => server.closeness.get().then((r) => r.byIdentity);
const rescoreInbox = () => {
  void attention
    .rescoreAllSliced()
    .then((events) => server.broadcast(events))
    .catch((e) => {
      console.error('attention: rescore failed', e);
      jobFailed('attention: rescore', e);
    });
};
ranker.onFit = rescoreInbox;
loud.onLearn = () => {
  if (attention.hasScores) rescoreInbox();
};
ranker.start();
// Scores live in memory and were worked out afresh: a client resuming from before this start takes the whole list,
// once the first scoring (a slice at a time) is done.
void attention.firstScores.then(() => server.broadcast([{ t: 'attention', items: attention.list(), removed: [], replace: true }]));
startup.mark('attention');
if (store.journal.started === 'unclean') console.log('sync: the hub did not stop cleanly last time; clients start over with a full bootstrap');
// Messages a crash or restart left undecided (taken before any adapter started): those from the last half hour still
// get their notification.
if (leftover.length) {
  console.log(`triage: deciding ${leftover.length} messages left over from before this start`);
  triageLater(leftover);
}
// New servers and renamed channels turn up whenever an adapter says so; unchanged places cost a hash.
void categorizer.refresh();
setInterval(() => void span('categories', {}, () => categorizer.refresh()), 5 * 60_000);
console.log(`dither-chat hub on ${tls ? 'https' : 'http'}://${hostname}:${port}${tls ? ` (plain http on ${plainPort}: adapters, CA download)` : ''}  data=${dataDir}${calendars.url() ? `  calendar=${calendars.url()}` : ''}`);
if (!demo && !readPassword(dataDir)) console.log(`login: no password is set, so the page and the API stay shut. Set one with: bun packages/hub/src/cli.ts set-password --data ${dataDir}  (docs/login.md)`);
startup.mark('the rest');
// Ready once the event loop is free to answer: what the start queued (adapters starting, the first refresh) runs first.
setTimeout(() => {
  startup.mark('queued work');
  console.log(startup.line());
});

/**
 * How long a stop may take before it gives up applying adapter events (supervisor.ts `settle`) and carries the rest
 * over to the next start. The unit sets no TimeoutStopSec, so systemd kills the hub 90 s after SIGTERM (the deployer's
 * `systemctl restart` waits for that); this leaves about half a minute for what follows: the journal, the last
 * checkpoint, the files.
 */
const STOP_APPLY_MS = 60_000;
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  const stopBy = Date.now() + STOP_APPLY_MS;
  // Every page hears it first, with how long a restart usually takes, then the stop is kept for the next start to time.
  server.sayStopping(usualDown(readRestarts(dataDir)));
  noteStopping(dataDir);
  // What is being triaged finishes first (a few seconds at most); the rest waits in triage_pending for the next start.
  await Promise.race([queue, new Promise((r) => setTimeout(r, 5_000))]);
  backup.stop();
  checkpoints.stop();
  stalls.stop();
  votes.stop();
  loud.stop();
  ranker.stop();
  attention.stop();
  mail.stop();
  calendars.stop();
  embeddings?.close();
  server.stop();
  // Nothing new comes after this: the manager's client is closed and the adapters here are stopped.
  await sup.stopAll();
  // Approvals' sweeper and its own SQLite handle close once HTTP and manager events have stopped.
  approvals.stop();
  // Adapter events still queued or held (a backlog after a gap, a locked database): the manager handed them over and
  // keeps no copy, so they are applied now, and what does not make it by stopBy is carried over to the next start.
  // From here to exit nothing awaits, so no event can come in between.
  const settled = sup.settle(stopBy);
  // What the catch-up must know at the next start: when the hub last heard each account, and events it lost now.
  let caughtUp = true;
  try {
    server.catchup.stopping(settled.lost);
  } catch (e) {
    console.error('catch-up: saving at the stop failed', e);
    caughtUp = false;
  }
  // What stopping changed is in the journal too; then the next start can trust it (journal.ts).
  // Presence held for coalescing goes too (presence.ts).
  server.flush(true);
  // Closing the journal marks the stop clean. Events lost at it that the catch-up could not note are reported only
  // after an unclean one, from the marker its ticks saved while they waited: then it stays open.
  if (caughtUp || !settled.lost) store.journal.close();
  // Commits reach the disk at checkpoints (synchronous = NORMAL, store.ts): a clean stop leaves none behind.
  try {
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (e) {
    console.error('the last checkpoint failed', e);
  }
  errorLog?.stop();
  traceFile?.close();
  stallFile?.close();
  errorFile?.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
