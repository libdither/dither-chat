import type * as P from '@dither-chat/protocol';
import { ATTACHMENT_LIMITS, fileBatches, splitsFiles } from '@dither-chat/protocol';
import { afterFailure, openOutbox, restoredState, type OutboxEntry, type OutboxFile, type SendMedia } from '../outbox.ts';
import { seenUpTo } from '../sendrows.ts';
import { keepSent, keptFiles, noteSends } from '../sentcopies.ts';
import { hubTransport, UploadJob, type Packer } from '../upload.ts';
import { newTempId } from '../prefs.ts';
import { api } from '../api.ts';
import { db, timelines, type PendingSend, connected, pending, hubSends, sentHere } from '../store.ts';
import { sized } from '../perf.ts';
import { toast } from '../toasts.ts';
import { readyToSend, link, nudge } from './connection.ts';

/** A file attached in the composer starts uploading at once, a piece at a time (upload.ts, docs/uploads.md). */
export const startUpload = (f: File, opts?: { packer?: Packer | null }) => new UploadJob(f, f.name, f.type || 'application/octet-stream', opts);
/** The uploads of sends not yet through, by tempId, for their progress on the pending copy. */
const sendUploads = new Map<string, UploadJob[]>();
export const uploadsOf = (tempId: string): UploadJob[] => sendUploads.get(tempId) ?? [];
/** A send's files as kept with it, for its pending copy's tiles; once the hub has it, its photos and videos a while longer (sentcopies.ts). */
export const filesOf = (tempId: string): OutboxFile[] => outgoing.get(tempId)?.files ?? keptFiles(tempId);

/** `uploads`: the composer's uploads of `files`, one each, already under way. */
type SendOpts = { accountId?: string; replyTo?: string; files?: File[]; uploads?: UploadJob[]; media?: SendMedia; /** docs/sending.md */ silent?: boolean; mentionReplied?: boolean; noPreview?: boolean; /** Optional per-message file cap chosen by user ("Bunches & quality"). */ filesPerMessage?: number };
/** Sends kept on this device until the hub has them (outbox.ts): a reload or the app being closed does not lose them. */
const outbox = openOutbox(typeof indexedDB === 'undefined' ? undefined : indexedDB);
/** Sends not yet with the hub, by tempId: what they need to go out again. The outbox keeps the same. */
const outgoing = new Map<string, OutboxEntry>();
/** On their way now: a send goes to the hub once at a time, whoever asks. */
const delivering = new Set<string>();
/** Each conversation's sends go to the hub one after another, in the order they were made: the hub keeps that order. */
const postChains = new Map<string, Promise<void>>();
const setPending = (tempId: string, patch: Partial<PendingSend>) => (pending.value = pending.value.map((x) => (x.tempId === tempId ? { ...x, ...patch } : x)));
const pendingOf = (e: OutboxEntry): PendingSend => ({
  tempId: e.tempId,
  conversationId: e.conversationId,
  body: e.body,
  ts: e.ts,
  accountId: e.accountId,
  files: e.files?.map((f) => f.name),
  failed: e.failed,
  editing: e.editing,
});

/** This install of the app (activity.ts deviceId, read here without importing it): its own earlier sends never hold a send. */
function thisDevice(): string | undefined {
  try {
    return localStorage.getItem('dither-chat:device') ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The hub's send queue, as it says it now. A device copy the hub has a row for is through: the hub's row is shown in
 * its place from now on, and nothing of the copy is kept.
 */
export function setHubSends(rows: P.SendRow[], hubNow: number) {
  hubSends.value = { rows, offset: hubNow - Date.now() };
  noteSends(rows);
  // One whose files are still coming keeps this device's copy: it uploads them on, after a reload too (carryOn).
  const known = new Set(rows.filter((r) => !r.filesComing).map((r) => r.clientId));
  const through = pending.value.filter((p) => known.has(p.tempId) && !delivering.has(p.tempId) && !carrying.has(p.tempId));
  for (const p of through) forget(p.tempId);
  if (through.length) pending.value = pending.value.filter((p) => !through.includes(p));
}

/** One row the hub answered with, put in the list at once: the socket's own list may come a moment later. */
function putHubSend(row: P.SendRow) {
  const { rows, offset } = hubSends.value;
  const i = rows.findIndex((r) => r.clientId === row.clientId);
  if (i >= 0 && rows[i].updatedAt > row.updatedAt) return;
  hubSends.value = { rows: i >= 0 ? rows.map((r, k) => (k === i ? row : r)) : [...rows, row], offset };
  noteSends(hubSends.value.rows);
}

/**
 * Shown at once as on this device. Without the hub it waits, and goes to the hub when it is back (flushOutgoing).
 *
 * More files than the network takes in one message go as several sends, each with as many as it takes, in order: the
 * words and the reply with the first (docs/uploads.md, "More files than a message takes"). Each is a send of its own,
 * with its own pending copy and retry, so a batch that fails does not send the others twice.
 */
export async function send(conversationId: string, body: string, opts: SendOpts = {}) {
  const network = db.conversations.get(conversationId)?.network;
  const maxPer = network && splitsFiles(network) ? ATTACHMENT_LIMITS[network].files : 0;
  const per = maxPer ? (opts.filesPerMessage ? Math.min(maxPer, Math.max(1, opts.filesPerMessage)) : maxPer) : 0;
  const files = opts.files ?? [];
  // What you could see as you pressed Send: the hub holds the send if more came into the chat by the time it goes.
  const seen = seenUpTo(conversationId, timelines.values()) ?? undefined;
  if (!per || files.length <= per) return sendOne(conversationId, body, opts, Date.now(), seen);
  const fileRuns = fileBatches(files, per);
  const uploadRuns = opts.uploads ? fileBatches(opts.uploads, per) : [];
  const now = Date.now();
  // All shown at once, a millisecond apart so they keep their order; then each goes once the one before is through.
  const ids = await Promise.all(
    fileRuns.map((run, k) =>
      queueSend(conversationId, k ? '' : body, { ...opts, files: run, uploads: uploadRuns[k], ...(k ? { replyTo: undefined, mentionReplied: undefined } : {}) }, now + k, seen),
    ),
  );
  for (const id of ids) if (id) await deliverInOrder(id);
}

async function sendOne(conversationId: string, body: string, opts: SendOpts, ts: number, seen?: P.SeenUpTo) {
  const tempId = await queueSend(conversationId, body, opts, ts, seen);
  if (tempId) await deliverInOrder(tempId);
}

/** Kept and shown as on this device; the tempId to deliver now, or null when it waits for the hub. */
async function queueSend(conversationId: string, body: string, opts: SendOpts, ts: number, seen?: P.SeenUpTo): Promise<string | null> {
  const tempId = newTempId();
  sentHere.add(tempId);
  if (sentHere.size > 500) {
    const first = sentHere.values().next().value;
    if (first !== undefined) sentHere.delete(first);
  }
  const e: OutboxEntry = { tempId, conversationId, body, ts, accountId: opts.accountId, replyTo: opts.replyTo, files: opts.files?.map((f) => ({ name: f.name, type: f.type, blob: f })), ...(opts.media ? { media: opts.media } : {}), ...(opts.silent ? { silent: true } : {}), ...(opts.noPreview ? { noPreview: true } : {}), ...(opts.mentionReplied === false ? { mentionReplied: false } : {}), ...(seen ? { seenUpTo: seen } : {}) };
  // Sends that wait for the hub in this chat go first, when it is back: this one waits behind them.
  const behind = pending.value.some((p) => p.conversationId === conversationId && p.queued);
  pending.value = [...pending.value, pendingOf(e)];
  outgoing.set(tempId, e);
  if (opts.uploads?.length) {
    sendUploads.set(tempId, opts.uploads);
    // Their ids go with the send as soon as the hub gives them, so a reload carries on rather than starting again.
    const ids = (e.uploads = opts.uploads.map((j) => j.id));
    opts.uploads.forEach((j, i) => (j.onId = (id) => ((ids[i] = id), outgoing.has(tempId) && void outbox.put(e))));
  }
  // Kept before it goes, so that closing the app meanwhile cannot lose it; a slow IndexedDB does not hold it up long.
  await Promise.race([outbox.put(e), new Promise((r) => setTimeout(r, 500))]);
  if (!outgoing.has(tempId)) return null;
  if (!connected.value || behind) {
    setPending(tempId, { queued: true });
    if (!connected.value) nudge('action');
    else void flushOutgoing();
    return null;
  }
  return tempId;
}

/** To the hub after the ones before it in its chat. */
function deliverInOrder(tempId: string): Promise<void> {
  const conv = outgoing.get(tempId)?.conversationId ?? '';
  const next = (postChains.get(conv) ?? Promise.resolve()).then(() => deliver(tempId));
  postChains.set(conv, next);
  void next.finally(() => postChains.get(conv) === next && postChains.delete(conv));
  return next;
}

// Each file's upload: the composer's, still going or done, or one carrying on from what the hub has. `again`:
// the hub let them expire, so each begins anew.
function jobsFor(o: OutboxEntry, again = false) {
  const { tempId } = o;
  const ids = (o.uploads ??= []);
  const had = sendUploads.get(tempId) ?? [];
  const jobs = o.files!.map((f, i) => {
    const prev = had[i];
    const j = !again && prev && prev.status.value !== 'cancelled' ? prev : new UploadJob(f.blob, f.name, f.type || 'application/octet-stream', { id: again ? undefined : ids[i] });
    if (prev && j !== prev) prev.cancel();
    ids[i] = j.id;
    j.onId = (id) => ((ids[i] = id), outgoing.has(tempId) && void outbox.put(o));
    // The progressive photo is what the hub has the bytes of: kept in its place, so a reload carries on the same file.
    j.onPacked = (b) => ((o.files![i] = { ...o.files![i], blob: b }), outgoing.has(tempId) && void outbox.put(o));
    return j;
  });
  sendUploads.set(tempId, jobs);
  if (outgoing.has(tempId)) void outbox.put(o);
  if (jobs.some((j) => j.status.value !== 'done')) setPending(tempId, { uploading: true });
  return jobs;
}

async function deliver(tempId: string) {
  const o = outgoing.get(tempId);
  if (!o || o.editing || delivering.has(tempId)) return;
  // An older one of its chat waits for the hub (its post just failed): this waits behind it, so the hub takes them in
  // the order they were made (flushOutgoing sends the oldest first).
  if (pending.value.some((p) => p.conversationId === o.conversationId && p.queued && p.ts < o.ts && p.tempId !== tempId)) {
    setPending(tempId, { queued: true });
    return;
  }
  delivering.add(tempId);
  setPending(tempId, { queued: false, failed: undefined });
  const uploadAll = async (again = false) => {
    const jobs = jobsFor(o, again);
    try {
      o.attachments = (await Promise.all(jobs.map((j) => j.settle()))).map((u) => u.id);
    } finally {
      setPending(tempId, { uploading: false });
    }
    if (outgoing.has(tempId)) void outbox.put(o);
  };
  const post = (attachments = o.attachments, waitForFiles = false) => {
    // Once the request is in flight only the hub can safely pause delivery.
    if (o.files?.length) setPending(tempId, { uploading: false, queued: false });
    // `ack: 'hub'`: answered as soon as the hub has it in its queue (one tick). The clientId is kept by the hub for
    // good, so going again after a lost answer, or after a reload, is the same send, never a second one.
    const body = {
      body: o.body,
      accountId: o.accountId,
      replyTo: o.replyTo,
      attachments,
      ...(waitForFiles ? { waitForFiles: true } : {}),
      clientId: o.tempId,
      ack: 'hub',
      pressedAt: o.ts,
      device: thisDevice(),
      ...(o.seenUpTo ? { seenUpTo: o.seenUpTo } : {}),
      ...o.media,
      ...(o.silent ? { silent: true } : {}),
      ...(o.noPreview ? { noPreview: true } : {}),
      ...(o.mentionReplied === false ? { mentionReplied: false } : {}),
    };
    // Given up with its socket, when that is found dead: it goes again after the next catch-up, under the same id.
    return api<P.SendAccepted>(`/api/conversations/${o.conversationId}/send`, { body, signal: link.signal });
  };
  try {
    let r: P.SendAccepted | null = null;
    let jobs: UploadJob[] | null = null;
    try {
      // Its files still uploading: handed to the hub at once (docs/uploads.md "A send the hub holds"), whose row heads
      // the chat until they are in, or, should this device go away, as far as its photos came. A file that could not
      // even begin: the old way, all of them uploaded and then the send.
      if (o.files?.length && !o.attachments) {
        jobs = jobsFor(o);
        const ids = await idsOf(jobs);
        if (!outgoing.has(tempId) || o.editing) return;
        if (ids) r = await post(ids, true);
      }
      if (!outgoing.has(tempId)) return;
      if (!r && o.files?.length && !o.attachments) await uploadAll();
      if (!outgoing.has(tempId) || o.editing) return;
      r ??= await post();
    } catch (e: any) {
      if (!outgoing.has(tempId)) return;
      // The hub let the uploads expire while this waited: make them again from the files, once (never re-uploading a raw original for a derived transform).
      if (e?.status !== 410 || !o.files?.length || jobs?.some((j) => j.derived)) throw e;
      jobs = null;
      await uploadAll(true);
      if (!outgoing.has(tempId) || o.editing) return;
      r = await post();
    }
    // Discarded on this device while the POST was in flight: ask the hub to cancel it if it is still open.
    if (!outgoing.has(tempId)) {
      if (r?.row && r.row.state !== 'cancelled' && r.row.state !== 'sent') {
        void api(`/api/sends/${encodeURIComponent(tempId)}`, { body: { action: 'cancel' } satisfies P.SendAction }).catch(() => {});
      }
      return;
    }
    // The hub has it: from now on its row is shown, here and on every device.
    if (r?.row) putHubSend(r.row);
    if (r?.row?.filesComing && jobs) void carryOn(tempId, jobs);
    else {
      forget(tempId);
      pending.value = pending.value.filter((x) => x.tempId !== tempId);
    }
  } catch (e: any) {
    if (!outgoing.has(tempId) || o.editing) return;
    // The hub said it has it after all (its list came on the socket meanwhile): nothing to keep.
    if (hubSends.value.rows.some((r) => r.clientId === tempId)) {
      forget(tempId);
      pending.value = pending.value.filter((x) => x.tempId !== tempId);
      return;
    }
    if (afterFailure(e, { online: connected.value }) === 'queued') {
      setPending(tempId, { queued: true });
      nudge('action');
    } else {
      o.failed = e.message;
      void outbox.put(o);
      setPending(tempId, { failed: e.message });
    }
  } finally {
    delivering.delete(tempId);
  }
}

/** Every job's hub id, once each has one; null if one ended without (failed or cancelled first). */
async function idsOf(jobs: UploadJob[]): Promise<string[] | null> {
  for (const j of jobs) {
    while (!j.id) {
      const st = j.status.value;
      if (st === 'failed' || st === 'cancelled') return null;
      await new Promise<void>((r) => {
        const off = j.progress.subscribe(() => (j.id || j.progress.peek().status !== st ? (queueMicrotask(() => off()), r()) : undefined));
      });
    }
  }
  return jobs.map((j) => j.id!);
}

/** Sends the hub took with their files still coming, whose files this device uploads on (carryOn). */
const carrying = new Set<string>();
/**
 * Once the hub's row for this send is through: sent (whole, or as far as its files came), cancelled, failed, or gone.
 * Held for you, its files may all be in, and its photos are still shown from this device's copy.
 */
const rowThrough = (clientId: string) =>
  new Promise<void>((done) => {
    const off = hubSends.subscribe((v) => {
      if (v.rows.some((r) => r.clientId === clientId && (r.filesComing || r.state === 'queued' || r.state === 'sending' || r.state === 'held' || r.state === 'unsure'))) return;
      queueMicrotask(() => off());
      done();
    });
  });

/**
 * A send the hub took with its files still coming: this device uploads them on until they are in, or until the hub's
 * row no longer waits for them (it cut them, or you cancelled it). Its copy stays, hidden behind the row, so a reload
 * carries on; a lost link leaves it waiting for the hub, and the next catch-up carries on.
 */
async function carryOn(tempId: string, jobs: UploadJob[]) {
  if (carrying.has(tempId)) return;
  carrying.add(tempId);
  let done = false;
  try {
    const through = rowThrough(tempId);
    await Promise.race([Promise.all(jobs.map((j) => j.settle())), through]);
    // All up, and the row not through yet (held for you: the chat moved on): its photos stay shown from this device's
    // copy until it goes or is cancelled, rather than as bare file names.
    await through;
    done = true;
  } catch {
    // An upload failed (the link, most likely): the hub keeps the row; this carries on when it is back.
  } finally {
    carrying.delete(tempId);
  }
  if (!outgoing.has(tempId)) return;
  if (!done) {
    setPending(tempId, { queued: true });
    return void nudge('action');
  }
  for (const j of jobs) j.stop();
  setPending(tempId, { uploading: false });
  forget(tempId);
  pending.value = pending.value.filter((x) => x.tempId !== tempId);
}

/** A send the hub has: nothing of it is kept on this device any more, but its pictures for a while (sentcopies.ts). */
function forget(tempId: string) {
  const files = outgoing.get(tempId)?.files;
  if (files) keepSent(tempId, files), noteSends(hubSends.value.rows);
  outgoing.delete(tempId);
  sendUploads.delete(tempId);
  void outbox.remove(tempId);
}

/** One at a time, oldest first: the batches of one send (and sends in a row) reach the hub in the order they were made. */
let flushing = false;
export async function flushOutgoing() {
  if (flushing) return;
  flushing = true;
  try {
    // On reload or reconnect a local edit still needs its uploads, even though it must not be posted.
    for (const o of outgoing.values()) {
      if (!o.editing || o.attachments) continue;
      for (const j of sendUploads.get(o.tempId) ?? jobsFor(o)) j.retry();
    }
    for (;;) {
      // A caption edit holds later sends in this chat only. Other conversations can still drain.
      const blocked = new Set<string>();
      const next = pending.value.filter((p) => p.queued).sort((a, b) => a.ts - b.ts).find((p) => {
        if (p.editing) blocked.add(p.conversationId);
        return !blocked.has(p.conversationId) && !delivering.has(p.tempId);
      });
      if (!next) break;
      await deliverInOrder(next.tempId);
      // Still queued: the hub went away again, and its coming back flushes the rest.
      if (pending.value.some((p) => p.tempId === next.tempId && p.queued && !p.editing)) break;
    }
  } finally {
    flushing = false;
  }
}

/** A send the hub refused before taking it, again. */
export function retrySend(tempId: string) {
  const o = outgoing.get(tempId);
  if (!o) return;
  o.failed = undefined;
  void outbox.put(o);
  if (connected.value) return void deliverInOrder(tempId);
  setPending(tempId, { failed: undefined, queued: true });
  nudge('action');
}

/** A refused send, thrown away, and its files with it. */
export function discardSend(tempId: string) {
  const o = outgoing.get(tempId);
  for (const j of uploadsOf(tempId)) j.cancel();
  for (const id of o?.uploads ?? []) if (id) void hubTransport.cancel(id);
  sendUploads.delete(tempId);
  outgoing.delete(tempId);
  void outbox.remove(tempId);
  pending.value = pending.value.filter((x) => x.tempId !== tempId);
  if (o?.editing && connected.value) void flushOutgoing();
}

/** Pause/resume a caption before the hub takes the send. The same jobs, files and client id stay in the outbox. */
function localCaption(clientId: string, change: P.SendAction) {
  const o = outgoing.get(clientId);
  const copy = pending.value.find((p) => p.tempId === clientId);
  if (!o?.files?.length || !(copy?.queued || copy?.uploading)) throw new Error('The message is already on its way');
  if (change.action === 'resume') {
    if (!o.editing || typeof change.body !== 'string') throw new Error('This message is no longer paused for editing');
    o.body = change.body;
  }
  o.editing = change.action === 'pause';
  setPending(clientId, { editing: o.editing, body: o.body, queued: true });
  void outbox.put(o);
  if (!o.editing && connected.value) void flushOutgoing();
  return o;
}

/** Send queue controls. Only the old text-only Edit action takes the send out of the queue. */
export async function sendAction(clientId: string, change: P.SendAction) {
  const { action } = change;
  try {
    if ((action === 'pause' || action === 'resume') && !hubSends.peek().rows.some((r) => r.clientId === clientId)) {
      return localCaption(clientId, change);
    }
    const row = await api<P.SendRow>(`/api/sends/${encodeURIComponent(clientId)}`, { body: change });
    putHubSend(row);
    if ((action === 'cancel' || action === 'edit') && (outgoing.has(clientId) || pending.value.some((x) => x.tempId === clientId))) {
      discardSend(clientId);
    }
    return row;
  } catch (e) {
    toast({ kind: 'error', title: action === 'send' ? 'Not sent' : 'Could not do that', body: (e as Error).message });
    return false;
  }
}

/**
 * Sends kept from before this start (a reload, the app closed meanwhile): shown again where they were, and sent to
 * the hub once it is caught up with, under the same clientId. The hub answers a send it already has with its row.
 */
export async function restoreOutbox() {
  const kept = (await outbox.all()).filter((e) => !outgoing.has(e.tempId));
  if (!kept.length) return;
  const shown = kept.map((e) => {
    outgoing.set(e.tempId, e);
    return { ...pendingOf(e), ...restoredState(e) };
  });
  pending.value = [...pending.value, ...shown].sort((a, b) => a.ts - b.ts);
  // The sync after connecting sends them; if it is already done, now.
  if (connected.value && readyToSend()) void flushOutgoing();
  else if (!connected.value) nudge('action');
}

sized('outgoing', () => outgoing.size);
sized('sendUploads', () => sendUploads.size);
