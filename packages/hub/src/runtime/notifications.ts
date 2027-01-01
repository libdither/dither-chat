import type { ActivityStore } from '../activity.ts';
import type { Attention } from '../attention.ts';
import { onRing, ringGate, ringWords, sweepCalls } from '../callstate.ts';
import { NotifyQueue } from '../notify-queue.ts';
import { capped, type Delivery } from '../delivery.ts';
import type { Devices } from '../devices.ts';
import { jobFailed } from '../errors.ts';
import { isFreshLive, STALE_LIVE_MS, STALE_SOUND_MS } from '../latenews.ts';
import type { LoudLearner } from '../loudlearn.ts';
import type { MailNotice } from '../mail/triage.ts';
import type { NoticeDelivery } from '../notices/index.ts';
import { Notifier } from '../notify.ts';
import type { PushService } from '../push.ts';
import { RequestNotifier, type RequestNotice } from '../requestnotify.ts';
import type { HubServer } from '../server.ts';
import { timedWrite } from '../stalls.ts';
import type { Store } from '../store.ts';
import type { TableRow } from '../store/rows.generated.ts';
import { span, type Span } from '../trace.ts';
import type { Decision, Triage } from '../triage.ts';
import { JudgePool, type Judgment } from './judge-pool.ts';
import type { HubTimers } from './timers.ts';

interface Dependencies {
  store: Store;
  activity: ActivityStore;
  attention: Attention;
  devices: Devices;
  delivery: Delivery;
  loud: LoudLearner;
  triage: Triage;
  timers: HubTimers;
}

export function createNotifications({ store, activity, attention, devices, delivery, loud, triage, timers }: Dependencies) {
  // The server needs the delivery callbacks at construction. Connect it before starting any adapter.
  let server: HubServer;
  let push: PushService;
  let jobs: NotifyQueue;
  function onSound(at: number) {
    if (lastSoundAt != null && lastSoundAt >= at) return;
    lastSoundAt = at;
    store.setMetaValue('last_sound_at', at);
  }
  // Charge the next decision even while an avatar or relay is pending. Persist only accepted sounds.
  let lastSoundAt = store.metaValue<number>('last_sound_at');
  const reservations = new Set<{ at: number }>();
  triage.momentOf = (now) => {
    let last = lastSoundAt;
    const pending = store.one<{ at: number | null }>('SELECT MAX(created_at) AS at FROM notify_job WHERE sound = 1 AND attempts = 0')?.at;
    if (pending != null && (last == null || pending > last)) last = pending;
    for (const { at } of reservations) if (last == null || at > last) last = at;
    return { desk: delivery.inUse(now), sinceSound: last != null && last <= now ? now - last : null };
  };
  // New requests from someone you know notify once (docs/add.md "Requests").
  const requestNotices = new RequestNotifier(store);

  // Adapter callbacks only wake the queue. Start with every pending row, including arrivals before listen succeeded.
  const MAX_WAIT_MS = 30 * 60_000;
  let running = false;
  let pool: JudgePool;
  let sweep: Timer | undefined;
  let queue = Promise.resolve();
  const warming = new Map<string, Promise<void>>();

  // Warming before plan() would invalidate its own result when the notification is logged.
  function warmAfterCommit(cid: string) {
    if (!activity.featuresInTriage || !activity.enabled || warming.has(cid)) return;
    const work = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (running) await activity.featuresSliced(cid);
    }).catch(e => jobFailed('activity features', e)).finally(() => warming.delete(cid));
    warming.set(cid, work);
  }

  function start() {
    if (running) return;
    const ids = store.takePendingTriage(Date.now() - MAX_WAIT_MS);
    running = true;
    pool = new JudgePool(timers, judgeLate);
    sweep = timers.every(sweepNotifications, 5_000);
    jobs.start();
    triageLater(ids);
  }
  function stop() {
    running = false;
    if (sweep) timers.cancel(sweep);
    sweep = undefined;
    return Promise.all([jobs?.stop(), pool?.stop(), queue, ...warming.values()]);
  }
  function triageLater(ids: string[]) {
    if (!running || !ids.length) return;
    // onFresh includes stale live events. Never submit them to the model, even for content features.
    const queued = ids.filter((id) => store.one('SELECT 1 FROM triage_pending WHERE message_id = ?', id));
    if (!queued.length) return;
    queue = queue.then(() => triageNow(queued)).catch((e) => {
      console.error('triage queue', e);
      jobFailed('triage queue', e);
    });
  }
  async function triageNow(ids: string[]) {
    await store.callSetup.wait();
    if (!running) return;
    // Live loudness/value decisions do not read embedding content features, so never block triage on /v1/embed.
    // GPU deferral happens only when jev.judge() is actually invoked (create-hub.ts alertJudge).
    let count = 0;
    for (const id of ids) {
      // Give pending socket events a turn even when a whole batch hits warm caches.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await store.callSetup.wait();
      if (!running) return;
      await span('triage', {}, (sp) => triageOne(id, sp));
      if (++count % 32 === 0) pool.run();
    }
    pool.run();
  }

  function fresh(at: number, ts: number) {
    const now = Date.now();
    return at >= now - MAX_WAIT_MS && isFreshLive(ts, now);
  }

  function lookup(id: string) {
    const row = store.one<{ at: number; conversation_id: string; ts: number; deleted: number; decided: number }>(
      `SELECT p.at, m.conversation_id, m.ts, m.deleted, t.message_id IS NOT NULL AS decided
       FROM triage_pending p JOIN message m ON m.id = p.message_id LEFT JOIN triage t ON t.message_id = m.id
       WHERE p.message_id = ?`, id,
    );
    if (!row) return;
    return { ...row, eligible: !row.deleted && !row.decided && fresh(row.at, row.ts) };
  }

  // Check both before the fast pass and inside the write transaction. A replay of a decided message
  // (even an old database with both rows) must never deliver the alert again.
  function pending(id: string, sp: Span, started?: number) {
    const row = lookup(id);
    if (!row || (started !== undefined && row.at !== started)) {
      sp.set({ outcome: 'superseded' });
      return;
    }
    if (!row.eligible) {
      store.triageDone(id);
      sp.set({ outcome: row.deleted ? 'deleted' : row.decided ? 'already decided' : 'expired' });
      return;
    }
    return row;
  }

  async function triageOne(id: string, sp: Span) {
    let committed = false;
    try {
      const work = pending(id, sp);
      if (!work) return;
      const d = await triage.decide(id, Date.now(), 'fast');
      if (!running) {
        sp.set({ outcome: 'stopped' });
        return;
      }
      // An exception leaves the original pending row (and its age) intact for the next start.
      const result = timedWrite('triage decision', () =>
        store.db.transaction(() => {
          const row = pending(id, sp, work.at);
          if (!row) return;
          store.triageDone(id);
          if (!d) {
            sp.set({ outcome: 'ignored' });
            return;
          }
          store.setTriage(id, d, d.facts);
          if (d.features) activity.keepInputs(id, d.features);
          attention.triaged(id, d);
          const planned = plan(row.conversation_id, id, d);
          return { conversationId: row.conversation_id, planned };
        }).immediate(),
      );
      if (!d || !result) return;
      const { conversationId, planned } = result;
      committed = true;
      sp.set({ outcome: 'decided', decision: d.decision, unjudged: !!d.pendingJudge });
      store.dirty.messages.set(id, true);
      if (d.decision !== 'silent' && !d.features) warmAfterCommit(conversationId);
      if (d.pendingJudge) {
        const expires = Math.min(work.at + MAX_WAIT_MS, work.ts + STALE_SOUND_MS);
        pool.add(id, conversationId, expires, d, !!d.deskToast && planned);
      }
    } catch (e) {
      console.error('triage failed', id, e);
      jobFailed(committed ? 'triage delivery' : 'triage', e, { messageId: id });
      sp.set({ outcome: committed ? 'delivery failed' : 'failed' });
      sp.fail(e);
    }
  }

  const tier = { silent: -1, drop: 0, digest: 1, quiet: 2, push: 3 };
  let finalizing: Promise<void> = Promise.resolve();
  const serializeFinalize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = finalizing.then(fn, fn);
    finalizing = next.then(() => {}, () => {});
    return next;
  };

  /** Only a transport failure merits another attempt. Check freshness on both sides of the model call. */
  async function judgeLate({ id, expires, toasted }: Judgment, signal: AbortSignal): Promise<boolean> {
    const eligible = () => {
      if (signal.aborted || Date.now() >= expires) return;
      return store.one<TableRow<'message', 'conversation_id' | 'ts'> & { decision: Decision['decision']; created_at: number }>(
        `SELECT m.conversation_id, m.ts, t.decision, t.created_at FROM message m JOIN triage t ON t.message_id = m.id
         WHERE m.id = ? AND m.deleted = 0 AND m.ts > ? AND t.decision != 'silent'`, id, Date.now() - STALE_SOUND_MS,
      );
    };
    try {
      await store.callSetup.wait();
      if (!eligible()) return false;
      let updated = false;
      let handled = false;
      const commitLate = (decided: Decision) => {
        if (decided.decision === 'silent' || decided.unjudged) return;
        updated = timedWrite('late triage decision', () =>
          store.db.transaction(() => {
            const prior = eligible();
            if (!prior) return false;
            // Replay uses these inputs until the answer actually arrived, including across midnight.
            store.db.query(`UPDATE triage SET initial_json = json_object(
              'until', ?, 'level', decision, 'score', COALESCE(loud / 100.0, score), 'value', json(value_json),
              'valueEndorsed', json_extract(loud_view, '$.shadowVal.endorsedMin'))
              WHERE message_id = ? AND initial_json IS NULL`).run(Date.now(), id);
            const upgrade = tier[decided.decision] > tier[prior.decision] || (decided.decision === 'quiet' && !!decided.deskToast);
            // Preserve the tier already delivered. A second judgment can refine the inbox even after a Sound.
            if (tier[decided.decision] < tier[prior.decision] || (toasted && decided.decision === 'push')) {
              store.db.query(`UPDATE triage SET value_json = ?, facts = ?, probs = ?,
                loud_view = json_set(loud_view, '$.replay', json(?), '$.part', json(?),
                  '$.shadowVal', json(COALESCE(?, json_extract(loud_view, '$.shadowVal')))) WHERE message_id = ?`)
                .run(JSON.stringify(decided.value), JSON.stringify(decided.facts), JSON.stringify(decided.probs),
                  JSON.stringify(decided.loud?.replay ?? null), JSON.stringify(decided.loud?.part ?? null), JSON.stringify(decided.loud?.shadowVal) ?? null, id);
            } else {
              store.setTriage(id, decided, decided.facts);
            }
            attention.triaged(id, decided, prior.decision);
            const floor = Math.max(prior.ts, prior.created_at);
            if (upgrade && !toasted && prior.decision !== 'push' && !store.one(
              `SELECT 1 FROM notification WHERE conversation_id = ? AND dismissed_at IS NOT NULL
               AND (message_id = ? OR (sent_at >= ? AND dismissed_at >= ?)) LIMIT 1`,
              prior.conversation_id, id, floor, floor,
            )) plan(prior.conversation_id, id, decided, decided.decision === 'push' || !!decided.deskToast);
            return true;
          }).immediate(),
        );
      };
      const d = await triage.decide(id, undefined, {
        refine: signal,
        serialize: serializeFinalize,
        onDecided(decided) {
          handled = true;
          commitLate(decided);
        },
      });
      if (!d || d.decision === 'silent') return false;
      if (d.unjudged) {
        const prior = eligible();
        return !!prior && prior.decision !== 'push' && !toasted;
      }
      if (!handled) await serializeFinalize(async () => { commitLate(d); });
      if (updated) store.dirty.messages.set(id, true);
    } catch (e) {
      console.error('late alert check failed', id, e);
      jobFailed('late alert check', e, { messageId: id });
    }
    return false;
  }

  function plan(tag: string, id: string, d: Decision, escalation = false): boolean {
    if (d.decision !== 'push' && d.decision !== 'quiet') return false;
    return deliver(d.title, d.body, tag, id, d.reasons, {}, 'message', d.decision, d.score, {
      rule: !!(d.alwaysNotify || d.forced), capped: !escalation && capped(d.decision, d.facts), deskToast: d.deskToast,
    });
  }

  /** Chat's, mail's and notices' notifications (notify.ts). Made once push and server are. */
  let notifier: Notifier | null = null;
  const deliver: (...a: Parameters<Notifier['message']>) => boolean = (...a) => notifier?.message(...a) ?? false;
  const deliverMail = (n: MailNotice) => notifier?.mail(n) ?? false;
  const deliverNotice = (n: NoticeDelivery) => notifier?.notice(n) ?? false;

  /** A request's row on the list sorts as something the network would have notified you about. */
  const REQUEST_IMPORTANCE = 0.8;
  /**
   * A new request from someone you know (requestnotify.ts, docs/add.md): a silent row on the phone's list and nothing
   * on a computer, opening the request under Requests. Device rules for its account or network keep it off.
   */
  function deliverRequest(n: RequestNotice) {
    const nid = activity.notification({ kind: 'request', tier: 'digest' });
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
    const nid = activity.notification({ kind: 'ring', conversationId: c.conversationId, tier: 'push' });
    push
      .notify(title, body, c.conversationId, { ...look, call, level: 'push', tier: 'push', ...(nid ? { nid } : {}) }, devices.quietOn(c.conversationId, false), 'push')
      .then((r) => nid && activity.sent(nid, r, true))
      .catch((e) => console.error('push failed', e));
  });

  // Read anywhere since its notification went out: off open pages, the phones and the computers (clears.ts). New
  // requests that settled: judged, once each.
  function sweepNotifications() {
    if (!running) return;
    span('notifications: read and requests', {}, () => {
      jobs.read();
      void notifier?.flushRefreshes().catch(e => jobFailed('push: refresh', e));
      for (const n of requestNotices.due()) deliverRequest(n);
      // Rings the network left hanging stop, as missed (callstate.ts).
      sweepCalls(store);
    });
  }

  function connect(hub: HubServer, service: PushService) {
    server = hub;
    push = service;
    activity.usingChat = (now) => server.usingChat(now);
    delivery.liveDesktop = (now) => server.presence(now).desktops > 0;
    delivery.computerFirst = () => loud.prefs().computerFirst;
    push.browsers.liveDevice = (device) => server.hasDevice(device);
    jobs = new NotifyQueue({ store, delivery, devices, activity, push, server, onSound });
    server.notificationChanged = tag => {
      if (!running) return;
      if (tag) jobs.read(tag);
      else {
        delivery.presenceChanged();
        jobs.wake();
      }
    };
    notifier = new Notifier({
      jobs,
      store,
      activity,
      devices,
      push,
      delivery,
      server,
      computerFirst: () => loud.prefs().computerFirst,
      maxAgeMs: STALE_LIVE_MS,
      maxSoundAgeMs: STALE_SOUND_MS,
      reserveSound: (at) => {
        const entry = { at };
        reservations.add(entry);
        return () => reservations.delete(entry);
      },
      onSound,
    });
  }

  const clearDevice = (device: string, tag: string, upTo: number) => jobs.clearDevice(device, tag, upTo);
  return { connect, start, stop, triageLater, deliver, deliverNotice, deliverMail, clearDevice, pending: () => queue, judgments: () => pool?.settled() ?? Promise.resolve() };
}
