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

  // Triage runs serially so notifications keep message order. Each message waits in triage_pending until it is decided,
  // so one a crash or restart caught in the queue is decided at the next start (below, after the server starts).
  let queue = Promise.resolve();
  function triageLater(ids: string[]) {
    const now = Date.now();
    const fresh = ids.filter((id) => isFreshLive(store.one<TableRow<'message', 'ts'>>('SELECT ts FROM message WHERE id = ?', id)?.ts, now));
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
      const conversationId = store.one<TableRow<'message', 'conversation_id'>>('SELECT conversation_id FROM message WHERE id = ?', id)?.conversation_id;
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
      if (d.unjudged) timers.after(() => void judgeLate(id), LATE_JUDGE_MS);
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
      const was = store.one<TableRow<'triage', 'decision'>>('SELECT decision FROM triage WHERE message_id = ?', id)?.decision;
      const conversationId = store.one<TableRow<'message', 'conversation_id'>>('SELECT conversation_id FROM message WHERE id = ?', id)?.conversation_id;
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

  return { connect, triageLater, deliver, deliverNotice, deliverMail, pending: () => queue };
}
