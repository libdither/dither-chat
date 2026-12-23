import type { ActivityStore } from '../activity.ts';
import type { Attention } from '../attention.ts';
import { onRing, ringGate, ringWords, sweepCalls } from '../callstate.ts';
import { clearRead } from '../clears.ts';
import { capped, type Delivery } from '../delivery.ts';
import type { Devices } from '../devices.ts';
import type { Embeddings } from '../embeddings.ts';
import { jobFailed } from '../errors.ts';
import { isFreshLive, STALE_LIVE_MS } from '../latenews.ts';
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
import type { Triage } from '../triage.ts';
import type { HubTimers } from './timers.ts';

interface Dependencies {
  store: Store;
  activity: ActivityStore;
  attention: Attention;
  devices: Devices;
  delivery: Delivery;
  loud: LoudLearner;
  embeddings: Embeddings | null;
  triage: Triage;
  timers: HubTimers;
}

export function createNotifications({ store, activity, attention, devices, delivery, loud, embeddings, triage, timers }: Dependencies) {
  // The server needs the delivery callbacks at construction. Connect it before starting any adapter.
  let server: HubServer;
  let push: PushService;
  /** When the last sound went out: a second one minutes later costs more (loudness.ts momentKeys). */
  let lastSoundAt: number | null = null;
  triage.momentOf = (now) => ({ desk: delivery.inUse(now), sinceSound: lastSoundAt !== null && lastSoundAt <= now ? now - lastSoundAt : null });
  // New requests from someone you know notify once (docs/add.md "Requests").
  const requestNotices = new RequestNotifier(store);

  // Adapter callbacks only wake the queue. Start with every pending row, including arrivals before listen succeeded.
  const MAX_WAIT_MS = 30 * 60_000;
  let running = false;
  let queue = Promise.resolve();
  function start() {
    if (running) return;
    const ids = store.takePendingTriage(Date.now() - MAX_WAIT_MS);
    running = true;
    triageLater(ids);
  }
  function stop() {
    running = false;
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
    // The new messages' content features, if jev answers quickly; else triage goes on without them (embeddings.ts
    // stops waiting for a minute after jev was slow, so a hung jev cannot hold notifications up).
    if (embeddings) {
      // Work can become ineligible while queued or across a restart. Still visit each id below to retire it.
      const ready = ids.filter((id) => lookup(id)?.eligible);
      if (ready.length) await embeddings.prepare(ready, 800).catch(() => {});
    }
    for (const id of ids) {
      // Give pending socket events a turn even when a whole batch hits warm caches.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await store.callSetup.wait();
      if (!running) return;
      await span('triage', {}, (sp) => triageOne(id, sp));
    }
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

  // Check both before asking the model and inside the write transaction. A replay of a decided message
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
      const d = await triage.decide(id);
      if (!running) {
        sp.set({ outcome: 'stopped' });
        return;
      }
      // An exception leaves the original pending row (and its age) intact for the next start.
      const conversationId = timedWrite('triage decision', () =>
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
          return row.conversation_id;
        }).immediate(),
      );
      if (!d || !conversationId) return;
      committed = true;
      sp.set({ outcome: 'decided', decision: d.decision, unjudged: !!d.unjudged });
      store.dirty.messages.set(id, true);
      // Sound and Show reach the devices; Inbox and Unread stay in the app.
      const sent =
        d.decision === 'push' || d.decision === 'quiet'
          ? deliver(d.title, d.body, conversationId, id, d.reasons, server.replyFields(conversationId, id), 'message', d.decision, d.score, { rule: !!d.alwaysNotify, capped: capped(d.decision, d.facts), ...(d.deskToast ? { deskToast: true } : {}) })
          : false;
      if (d.decision === 'push' && sent) lastSoundAt = Date.now();
      // Only a silent first pass can escalate. A desktop toast is already an alert.
      if (d.unjudged && !d.deskToast && d.decision !== 'push') scheduleLate(id, work.at);
    } catch (e) {
      console.error('triage failed', id, e);
      jobFailed(committed ? 'triage delivery' : 'triage', e, { messageId: id });
      sp.set({ outcome: committed ? 'delivery failed' : 'failed' });
      sp.fail(e);
    }
  }

  /** How long after a decision the local model could not read in time it is asked again. */
  const LATE_JUDGE_MS = 20_000;
  function scheduleLate(id: string, at: number) {
    // A desktop escalation still stores 'quiet'. Claim the one check before yielding to the model.
    let started = false;
    timers.after(() => {
      if (started) return;
      started = true;
      return judgeLate(id, at);
    }, LATE_JUDGE_MS);
  }

  /** A message the local model was too slow for, read again: if it is an alert after all, it goes out as one. */
  async function judgeLate(id: string, at: number) {
    const eligible = () => {
      if (!running) return;
      const m = store.one<TableRow<'message', 'conversation_id' | 'ts'>>(
        `SELECT m.conversation_id, m.ts FROM message m JOIN triage t ON t.message_id = m.id
         WHERE m.id = ? AND m.deleted = 0 AND t.decision NOT IN ('push', 'silent')`, id,
      );
      return m && fresh(at, m.ts) ? m.conversation_id : undefined;
    };
    try {
      await store.callSetup.wait();
      if (!eligible()) return;
      const d = await triage.decide(id);
      if (!running || !d || d.unjudged || (d.decision !== 'push' && !(d.decision === 'quiet' && d.deskToast))) return;
      const conversationId = timedWrite('late triage decision', () =>
        store.db.transaction(() => {
          const cid = eligible();
          if (!cid) return;
          store.setTriage(id, d, d.facts);
          attention.triaged(id, d);
          return cid;
        }).immediate(),
      );
      if (!conversationId) return;
      store.dirty.messages.set(id, true);
      deliver(d.title, d.body, conversationId, id, d.reasons, server.replyFields(conversationId, id), 'message', d.decision, d.score, d.deskToast ? { deskToast: true } : {});
    } catch (e) {
      console.error('late alert check failed', id, e);
      jobFailed('late alert check', e, { messageId: id });
    }
  }

  /** Chat's, mail's and notices' notifications (notify.ts). Made once push and server are. */
  let notifier: Notifier | null = null;
  const deliver: (...a: Parameters<Notifier['message']>) => boolean = (...a) => notifier?.message(...a) ?? false;
  const deliverMail = (n: MailNotice) => {
    const ok = notifier?.mail(n) ?? false;
    if (ok && n.level === 'push') lastSoundAt = Date.now();
    return ok;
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
  timers.every(
    () =>
      span('notifications: read and requests', {}, () => {
        void clearRead({ delivery, push, live: (ev) => store.dirty.extra.push(ev), failed: pushClearFailed });
        for (const n of requestNotices.due()) deliverRequest(n);
        // Rings the network left hanging stop, as missed (callstate.ts).
        sweepCalls(store);
      }),
    5_000,
  );

  function connect(hub: HubServer, service: PushService) {
    server = hub;
    push = service;
    activity.usingChat = (now) => server.usingChat(now);
    delivery.liveDesktop = (now) => server.presence(now).desktops > 0;
    delivery.computerFirst = () => loud.prefs().computerFirst;
    push.browsers.liveDevice = (device) => server.hasDevice(device);
    notifier = new Notifier({ store, activity, devices, push, delivery, server, computerFirst: () => loud.prefs().computerFirst, maxAgeMs: STALE_LIVE_MS });
  }

  return { connect, start, stop, triageLater, deliver, deliverNotice, deliverMail, pending: () => queue };
}
