import { findJxl } from '../jxl.ts';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Categorizer, JevProvider, KeywordProvider, OllamaProvider, type CategoryProvider } from '../categorize.ts';
import { clearLateShown } from '../clears.ts';
import { ActivityStore } from '../activity.ts';
import { ForYou } from '../foryou.ts';
import { Attention } from '../attention.ts';
import { InboxRanker } from '../ranker.ts';
import { DemoManager, type ManagerLink } from '../accounts-manager.ts';
import { loadDemoRuntime } from '../demo-loader.ts';
import { MailHub, ManagerMailBackend } from '../mail/index.ts';
import { mailPeople } from '../mail/people.ts';
import { mailAttention } from '../mail/attention.ts';
import { mailTriage } from '../mail/triage.ts';
import { keywordSortJudge, mailSort } from '../mail/sort.ts';
import { APPROVALS_ACCOUNT, Notices } from '../notices/index.ts';
import { NoticeAttention } from '../notices/attention.ts';
import { Approvals } from '../approvals.ts';
import { Delivery } from '../delivery.ts';
import { requestChain } from '../requestnotify.ts';
import { Devices } from '../devices.ts';
import { Embeddings, Jev } from '../embeddings.ts';
import { PushService } from '../push.ts';
import { ReadQueue } from '../readqueue.ts';
import { HubServer, mediaSigner } from '../server.ts';
import { Store } from '../store.ts';
import { RoutedSupervisor } from '../remote.ts';
import { Supervisor } from '../supervisor.ts';
import { STOP_QUESTION, Triage, URGENT, type Judge } from '../triage.ts';
import { LoudLearner } from '../loudlearn.ts';
import { mergeBonds } from '../bonds.ts';
import { TriageVotes } from '../votes.ts';
import { Scorecard, seedDemoScores } from '../scorecard.ts';
import { loadVapidKeys } from '../webpush.ts';
import { tightenPermissions } from '../housekeeping.ts';
import { StartupTrace } from '../startup.ts';
import { startCheckpointer } from '../checkpoint.ts';
import { StallWatch } from '../stalls.ts';
import { span, spansBetween } from '../trace.ts';
import { CalendarAccounts, seedCalendarAccount } from '../calendar-account.ts';
import { jobFailed } from '../errors.ts';
import { readPassword } from '../auth.ts';
import { noteListening, noteStopping, readRestarts, usualDown } from '../restarts.ts';

import type { HubConfig } from './config.ts';
import { openLogs } from './logs.ts';
import { startMaintenance } from './maintenance.ts';
import { createNotifications } from './notifications.ts';
import { HubTimers } from './timers.ts';

export interface HubInstance extends AsyncDisposable {
  url: string;
  port: number;
  server: HubServer;
  store: Store;
  stop(options?: { exiting?: boolean }): Promise<void>;
}

export async function createHub(config: HubConfig): Promise<HubInstance> {
  // Each part of the start, logged in one line once requests are answered (startup.ts).
  const startup = new StartupTrace();
  startup.mark('code');

  const { repoRoot, demo, dataDir, port, hostname, webDist, tls, plainPort, accountsUrl, accountsPage, keepAll } = config;
  const demoRuntime = demo ? await loadDemoRuntime() : null;
  let stopping = false;
  const timers = new HubTimers();
  // If construction fails (e.g. a busy port), unwind only what started. Normal shutdown has its own order below.
  await using rollback = new AsyncDisposableStack();
  rollback.defer(() => timers.stop());

  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (const p of tightenPermissions(dataDir)) console.log(`made ${p} private to this user`);
  const secretPath = join(dataDir, 'hub-secret');
  if (!existsSync(secretPath)) writeFileSync(secretPath, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'), { mode: 0o600 });
  chmodSync(secretPath, 0o600);
  const secret = readFileSync(secretPath, 'utf8').trim();
  const logs = openLogs(config);
  rollback.defer(() => logs.close());
  startup.mark('data dir');

  const store = new Store(join(dataDir, 'hub.sqlite'), mediaSigner(secret));
  rollback.defer(() => store.db.close());
  const realAccounts = store.accounts().filter((a) => !a.demo);
  if (demo && realAccounts.length) {
    throw new Error(`--demo: ${dataDir} holds real accounts. A demo world needs its own data dir: pass --data <dir> (default .data-demo).`);
  }
  startup.add(store.opening);
  // SQLite's checkpoints on a thread of their own, not inside whichever commit of the hub's comes next (checkpoint.ts).
  const checkpoints = startCheckpointer(store.db, join(dataDir, 'hub.sqlite'));
  rollback.defer(() => checkpoints.stop());
  // The activity log (docs/activity.md). DITHER_ACTIVITY_FEATURES=1 lets triage see what it says, as reasons only.
  const activity = new ActivityStore(store, { featuresInTriage: config.activityFeatures });
  activity.prune(Date.now(), true);
  startup.mark('activity log');
  const triage = new Triage(store, activity);
  // Cap cold-cache activity feature scans so a 200k-message channel warming after restart never stalls live triage.
  triage.activityTimeoutMs = 500;
  const votes = new TriageVotes(store, triage);
  rollback.defer(() => votes.stop());
  // One loudness scale (loudness.ts, docs/notifications.md): decides what sounds, shows silently, waits in the inbox, or stays unread.
  const loud = new LoudLearner(store, triage.inbox);
  rollback.defer(() => loud.stop());
  triage.loud = loud;
  loud.mark = (id, marks) => void votes.mark(id, marks, undefined, { defer: true });
  loud.namer = votes.namer();
  votes.onMark = (id, marks) => loud.fromMark(id, marks, undefined, { defer: true });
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
    const seedCalibration = timers.every(() => {
      try {
        if (demoRuntime.seedDemoCalibration(store.db, loud, loud.prefs())) clearInterval(seedCalibration);
      } catch (e) {
        clearInterval(seedCalibration);
        console.error('demo calibration', e);
      }
    }, 2000);
  }
  const attention = new Attention(store, triage);
  rollback.defer(() => attention.stop());
  attention.affinityOf = (cid, peer) => loud.affinity({ conv: cid, author: peer });
  // The inbox's learned order (ranker.ts, docs/inbox.md). DITHER_INBOX_RANK=shadow works it out without sorting by it; off.
  // DITHER_INBOX_EXPLORE=0 sorts by its mean instead of a Thompson sample. DITHER_INBOX_MAIL: the order with mail sorts
  // chats and mail together (`model`, the default), runs in shadow (`shadow`), or is left out (`off`).
  const ranker = new InboxRanker(
    store,
    triage,
    config.rank,
    join(dataDir, 'hub.sqlite'),
    Date.now,
    config.explore,
    config.mailRank,
  );
  rollback.defer(() => ranker.stop());
  attention.judge = ranker;
  // The learned order learns from rows weighed as the inbox weighs them now.
  ranker.owedTable = () => attention.owedTable;
  ranker.needsModel = () => attention.needsModel;
  // Once a fresh/upgraded needs_model lands, refit the ranker so it does not stay trained on table-only replies.
  attention.onNeedsFit = () => ranker.invalidate();
  // Per-device notification rules (docs/devices.md).
  const devices = new Devices(store, triage);
  // One notification per conversation, buzzing once a burst (docs/notifications.md).
  const delivery = new Delivery(store, triage);
  // A chat's row keeps its loudest band for an hour.
  delivery.keepTop = 3_600_000;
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
  attention.activity = activity;
  // Message embeddings and jev's answers as content features (docs/embeddings.md): made in the background, never blocking.
  const embeddings = config.embeddings ? new Embeddings(store.db, join(dataDir, 'embeddings.sqlite'), { jev: new Jev(config.jevUrl) }) : null;
  rollback.defer(() => embeddings?.close());
  embeddings?.start();
  // The shadow model weighs them (votes.ts); the live decision does not.
  if (embeddings) triage.content = (id) => embeddings.features(id, 'important');
  // What reads a message that may alert (docs/notifications.md): jev, the machine's local model, unless
  // DITHER_ALERT_MODEL says otherwise: `keyword` (a demo hub's: urgent words) or `off` (only your rules alert).
  triage.judge = alertJudge();
  // Who wrote when, for the Conversation rule: folded now, not when the first message arrives.
  triage.warm();
  function alertJudge(): Judge | null {
    const name = config.alertModel;
    if (name === 'off') return null;
    if (name === 'keyword') return async (text) => (URGENT.test(text) ? 0.6 : 0.01);
    try {
      const jev = new Jev(config.jevUrl, 10_000);
      return async (text, signal) => {
        embeddings?.defer(4_000);
        return (await jev.judge(STOP_QUESTION, [text], undefined, signal))[0] ?? null;
      };
    } catch (e) {
      console.error(`alerts: ${(e as Error).message}; only your rules alert`);
      jobFailed('alerts: model', e);
      return null;
    }
  }
  // Your words in a "why" (loudlearn.ts): read by the local model alone, as the alert question is; keywords on a demo hub.
  if (!demo && config.alertModel !== 'off' && config.alertModel !== 'keyword') {
    try {
      const jev = new Jev(config.jevUrl, 10_000);
      loud.ask = async (question, text) => (await jev.judge(question, [text]))[0] ?? null;
    } catch (e) {
      console.error(`attention: ${(e as Error).message}; reasons from your words by keywords`);
    }
  }
  startup.mark('models');

  const notifications = createNotifications({ store, activity, attention, devices, delivery, loud, triage, timers });
  const { triageLater, deliver, deliverMail, deliverNotice } = notifications;
  const backup = startMaintenance(config, timers, store, scorecard, votes, loud, () => stopping);
  rollback.defer(async () => { await backup.stop(); });

  const push = new PushService(store, loadVapidKeys(dataDir), config.pushSubject);
  // A tap or a swipe: a browser no longer shows that notification (clears.ts). A late `shown` for a chat already read
  // past that message gets a targeted clear back to that Android registration so races never leave stale shade rows.
  activity.noted = (w) => {
    push.browsers.noted(w);
    void clearLateShown(
      {
        store,
        delivery,
        push: notifications,
        failed: (e) => {
          console.error('push clear failed', e);
          jobFailed('push: clear', e);
        },
      },
      w,
    );
  };

  /**
   * jev, the machine's reranker, unless DITHER_CATEGORY_MODEL says otherwise ("keyword", or an Ollama model name). A demo
   * hub keeps to keywords so its world is the same every time.
   */
  function categoryProvider(): CategoryProvider {
    const name = config.categoryModel;
    if (name === 'keyword') return new KeywordProvider();
    try {
      if (name === 'jev') return new JevProvider(config.jevUrl);
      return new OllamaProvider(config.ollamaUrl, name);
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
  rollback.defer(() => calendars.stop());
  const supOpts = {
    hubAdapterUrl: `ws://127.0.0.1:${tls ? plainPort : port}/adapter`,
    dataDir,
    repoRoot,
    inproc: (acc: import('../store.ts').AccountRow, dir: string) => calendars.factory(acc) ?? demoRuntime?.demoFactory(acc, dir, config.chatter) ?? null,
    onFresh: triageLater,
  };
  // dither-accounts (docs/accounts.md): the accounts its manager runs come through it; the rest run here as always.
  const sup = accountsUrl && !demo ? new RoutedSupervisor(store, supOpts, { url: accountsUrl, dataDir, repoRoot, publicUrl: accountsPage }) : new Supervisor(store, supOpts);
  rollback.defer(() => sup.stopAll());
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
  const mail = new MailHub({ db: store.db, backend: mailBackend, managerUrl: accountsPage, dataDir, keepAll, media: { dir: join(dataDir, 'media-cache'), key: secret, ...(demoMail && demoRuntime ? demoRuntime.demoMailImages : {}) } });
  rollback.defer(() => mail.stop());
  // Correspondents become identities and persons (mail/people.ts).
  mailPeople(mail)?.connect(store);
  // Mail from people in the one-list inbox, scored with the chats (mail/attention.ts).
  mailAttention(mail)?.connect(store, attention);
  ranker.mailOwedTable = () => mailAttention(mail)?.owedTable;
  // New mail from people triaged by chat's model, with chat's votes, and notified the same way (mail/triage.ts).
  const mailTriaged = mailTriage(mail);
  if (mailTriaged) {
    mailTriaged.connect({ store, triage, votes, deliver: deliverMail });
  }
  // Mail not from a person sorted into buckets by the local model and your reading (mail/sort.ts): DITHER_SORT_MODEL
  // `off` asks nothing (codes and your reading alone), `keyword` is the demo hub's stand-in.
  const sorter = mailSort(mail);
  if (sorter) {
    const name = config.sortModel;
    if (name === 'keyword') sorter.judge = keywordSortJudge;
    else if (name !== 'off') {
      try {
        const jev = new Jev(config.jevUrl, 60_000);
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
  const notices = noticeLink ? new Notices({ store, triage, link: noticeLink, deliver: deliverNotice, managerUrl: accountsPage, access: demoNotices ? 'granted' : 'unreachable' }) : null;
  const noticeAttention = notices ? new NoticeAttention(store) : null;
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
  rollback.defer(() => approvals.stop());
  if (demoApprovals) demoApprovals.approvals = approvals;
  if (sup instanceof RoutedSupervisor) sup.approvals = approvals;
  // Device rule precedence is requests, approvals, mail, notices. A missing request still owns its prefix.
  const mailSource = mailTriaged?.source() ?? mailAttention(mail)?.source();
  triage.inbox.start([
    { id: 'requests', resolveChain: (id) => id.startsWith('req_') ? requestChain(store.db, id) ?? [] : null },
    { id: 'approvals', resolveChain: (id) => id.startsWith('apv_chat:') ? [`conversation:${id}`, `account:${APPROVALS_ACCOUNT}`, 'network:notice'] : null },
    ...(mailSource ? [mailSource] : []),
    ...(notices ? [notices.source(noticeAttention ?? undefined)] : []),
  ], delivery);

  const readQueue = new ReadQueue(store, sup);
  rollback.defer(() => readQueue.stop());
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
    reactionVectors: embeddings?.store,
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
    packMedia: config.packMedia,
    // Message search on a thread of its own, reading the same database (search-thread.ts, docs/search.md).
    searchFile: join(dataDir, 'hub.sqlite'),
    // Same person? on a thread of its own; jev and local CLIP avatar embeddings stay off on a demo world (docs/same-person.md).
    matches: {
      file: join(dataDir, 'hub.sqlite'),
      jevUrl: config.match ? config.jevUrl : null,
      visionDir: config.vision ? dataDir : null,
    },
    // Index jobs and the gap fill read like a person (readingpace.ts); a demo's networks are fake, so no need there.
    pace: config.pace,
    // A followed post's replies found by the hub's own checks are decided like any new message (follows.ts).
    onFresh: triageLater,
    follow: config.follow,
    mail,
    notices: notices ?? undefined,
    approvals,
    calendar: calendars,
    // A reminder you set on a network (Discord's "Remind me") notifies like an alert (saved.ts).
    // A send that waits for you with no device on its chat (sendqueue.ts): told like a reminder, held, no read closes it.
    onSendHeld: (n) => deliver(n.title, n.body, n.conversationId, n.messageId, ['A message you sent is waiting for you'], {}, 'held', 'push'),
    onPreviewFailure: (cid, mid, network) => deliver('Message sent', `Couldn’t remove the link preview on ${network}. Check the message before trying to remove it again.`, cid, mid ?? '', ['Link preview removal failed'], {}, 'held', 'push'),
    onSavedReminder: (n) => deliver(n.title, n.body, n.conversationId, n.messageId, ['A reminder you set on Discord'], server.replyFields(n.conversationId, n.messageId), 'held', 'push'),
    turn: config.turn,
    demoCallRoom: demoRuntime?.demoCallRoom,
    onDemoReset: !demoRuntime ? undefined : async () => {
      for (const a of store.accounts().filter((a) => a.demo)) {
        await sup.stop(a.id);
        store.deleteAccount(a.id);
      }
      store.db.query(`DELETE FROM meta WHERE key = 'demo_overlay'`).run();
      for (const a of demoRuntime.createDemoAccounts(store)) sup.start(a.id);
      await sup.drained();
      demoRuntime.applyDemoOverlay(store);
      if (demoMail) {
        demoMail.removeAccount(demoRuntime.DEMO_MAIL_ACCOUNT);
        mail.deleteNow(demoRuntime.DEMO_MAIL_ACCOUNT);
        demoRuntime.seedDemoMail(demoMail);
      }
    },
  });

  rollback.defer(() => server.auth.close());
  rollback.defer(() => server.stop());
  approvals.onChange = (id, chatId) => server.broadcast([{ t: 'approvalChange', ...(id ? { id } : {}), chatId }]);
  notifications.connect(server, push);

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
  if (demo && config.adversarial && !store.retention().adversarial) store.setRetention({ ...store.retention(), adversarial: true, deleted: true, disappearing: true, statuses: true, presence: true, members: true, voice: true });
  if (demoRuntime && !store.accounts().some((a) => a.demo)) demoRuntime.createDemoAccounts(store);
  // The first start with calendar accounts: the calendar this hub had by DITHER_CALENDAR_URL (or its default) becomes
  // one, once (calendar-account.ts). Removing it later sticks.
  const seededCalendar = seedCalendarAccount(store, { DITHER_CALENDAR_URL: config.calendarUrl }, demo);
  calendars.sync();
  if (seededCalendar) console.log(`calendar: added a calendar account for ${calendars.url()} (once; remove it under Accounts to turn the calendar off)`);
  if (demoMail && demoRuntime && !mail.store.account(demoRuntime.DEMO_MAIL_ACCOUNT)) demoRuntime.seedDemoMail(demoMail);
  else if (demoMail && demoRuntime) demoRuntime.seedDemoMail(demoMail, mail.store.account(demoRuntime.DEMO_MAIL_ACCOUNT)!.created_at);
  if (demoNotices && demoRuntime && notices) {
    timers.track(demoRuntime.seedDemoNotices(demoNotices));
    demoNotices.attach(notices);
  }
  if (demoApprovals && demoRuntime && config.chatter) {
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
  if (demoRuntime && store.accounts().some((a) => a.demo)) {
    // The demo merges identities emitted after rosters, which can still be queued.
    await sup.drained();
    demoRuntime.applyDemoOverlay(store);
  }
  startup.mark('adapters');
  rollback.defer(() => { stopping = true; notifications.stop(); });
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
  const stalls = new StallWatch({ record: logs.recordStall, spans: spansBetween }).begin();
  rollback.defer(() => stalls.stop());
  // Beside the stall log's summary: whether the checkpoints kept up, and how long the longest took on its own thread.
  timers.after(() => {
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
  void attention.firstScores.then(() => {
    if (!stopping) server.broadcast([{ t: 'attention', items: attention.list(), removed: [], replace: true }]);
  });
  startup.mark('attention');
  if (store.journal.started === 'unclean') console.log('sync: the hub did not stop cleanly last time; clients start over with a full bootstrap');
  // Includes arrivals during startup. No notification work runs if opening the listener failed.
  notifications.start();
  // New servers and renamed channels turn up whenever an adapter says so; unchanged places cost a hash.
  void categorizer.refresh();
  timers.every(() => void span('categories', {}, () => categorizer.refresh()), 5 * 60_000);
  const boundPort = server.server.port!;
  console.log(`dither-chat hub on ${tls ? 'https' : 'http'}://${hostname}:${boundPort}${tls ? ` (plain http on ${plainPort}: adapters, CA download)` : ''}  data=${dataDir}${calendars.url() ? `  calendar=${calendars.url()}` : ''}`);
  if (!demo && !readPassword(dataDir)) console.log(`login: no password is set, so the page and the API stay shut. Set one with: bun packages/hub/src/cli.ts set-password --data ${dataDir}  (docs/login.md)`);
  startup.mark('the rest');
  // Ready once the event loop is free to answer: what the start queued (adapters starting, the first refresh) runs first.
  timers.after(() => {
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
  const shutdown = async (exiting: boolean) => {
    stopping = true;
    const stopBy = Date.now() + STOP_APPLY_MS;
    // Every page hears it first, with how long a restart usually takes, then the stop is kept for the next start to time.
    server.sayStopping(usualDown(readRestarts(dataDir)));
    noteStopping(dataDir);
    // What is being triaged finishes first (a few seconds at most); the rest waits in triage_pending for the next start.
    let deadline: Timer | undefined;
    try {
      await Promise.race([notifications.pending(), new Promise((r) => { deadline = setTimeout(r, 5_000); })]);
    } finally {
      clearTimeout(deadline);
      // Stop taking jobs, then allow the current batch to settle before closing SQLite. Uncertain
      // deliveries beyond this deadline are already recorded for reconciliation on the next boot.
      try {
        await Promise.race([notifications.stop(), new Promise((r) => { deadline = setTimeout(r, 2_000); })]);
      } finally {
        clearTimeout(deadline);
      }
    }
    const copying = backup.stop();
    const closingCheckpointer = checkpoints.stop();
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
    await Promise.all([sup.stopAll(), closingCheckpointer]);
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
    logs.close();
    // The CLI used to exit here. Release resources also when the caller keeps running.
    timers.stop();
    readQueue.stop();
    server.auth.close();
    store.db.close();
    if (!exiting) await copying;
  };
  rollback.move();
  let stopped: Promise<void> | undefined;
  const stop: HubInstance['stop'] = ({ exiting = false } = {}) => stopped ??= shutdown(exiting);
  return {
    url: server.server.url.origin,
    port: boundPort,
    server,
    store,
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
