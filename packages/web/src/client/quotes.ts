/** Replies on different pages share a target. A live edit or a later sync may
 * already cover it by the time another page's answer arrives. */
import { originalSources } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { isArrivedCopy } from '../arrived.ts';
import type { KeptPage } from '../keptpages.ts';
import { absorbIdentities, db, quoted } from '../store.ts';
import { externalQuoteIds, streamChannelOf } from '../syncmodel.ts';
import { timelineChanged } from '../versions.ts';
import type { readMessages } from './history.ts';

type Answer = Extract<P.SyncResponse, { sync: unknown }>;
type Read = Awaited<ReturnType<typeof readMessages>>;

export function noticeTargets(messages: P.MessageView[]) {
  return originalSources(messages, m => m.kind !== 'system' || isArrivedCopy(m));
}

// A notice can be on the same page as its original. Order that row against
// other pages' quotes too, or an older preview can undo a deletion or move.
function targetIds(messages: P.MessageView[], includeReplies: boolean) {
  const ids = includeReplies ? externalQuoteIds(messages, isArrivedCopy) : new Set<string>();
  for (const id of noticeTargets(messages).keys()) ids.add(id);
  return ids;
}

/** The hub sends a target once, sometimes as an ordinary inbox or timeline row.
 * Collect dependencies across the whole reconnect before applying its first batch.
 * Reconcile the incoming rows as well as the previews before they can be merged or saved. */
export function absorbQuotes(answers: (Answer | P.MessagePage)[], options: {
  requests?: P.SyncTimelineRequest[];
  read?: Read;
  key?: string;
  quiet?: boolean;
} = {}) {
  const { read, quiet } = options;
  const needed = new Set<string>();
  for (const req of options.requests ?? []) for (const id of req.quoteIds ?? []) needed.add(id);
  const rows = (r: Answer | P.MessagePage) => 'sync' in r
    ? [{ messages: r.inbox ?? [], key: undefined }, ...r.timelines]
    : [{ messages: r.messages, key: options.key }];
  for (const r of answers) {
    for (const { messages: page } of rows(r)) {
      for (const id of targetIds(page, 'sync' in r)) needed.add(id);
    }
  }

  let redraw = false;
  for (const r of answers) {
    // The preview and kept pages may have advanced beyond the last bootstrap.
    // Only older hubs lack the journal position of a chat page.
    const at = 'sync' in r ? r.sync : { seq: r.seq ?? read?.started?.seq ?? -1 };
    const take = (id: string, m?: P.MessageView) => {
      const live = read?.live.get(id);
      // A purge already retired earlier live changes. Its exclusions apply
      // only to the response, never to a live copy from after the rejoin.
      if (!live && m && read?.gone.has(m)) return;
      const notify = !quiet || quoted.known(id);
      if (quoted.apply(id, live?.message ?? m, live?.at ?? at) && notify) redraw = true;
    };
    for (const m of r.quoted ?? []) take(m.id, m);
    for (const { key, messages: page } of rows(r)) {
      for (let i = page.length - 1; i >= 0; i--) {
        const m = page[i]!;
        if (needed.has(m.id) || quoted.tracks(m.id)) take(m.id, m);
        const newer = read?.live.get(m.id)?.message;
        if (!newer) continue;
        // Sibling topics share a stream. Its detached window might not
        // have held the row when the live move arrived.
        const dest = newer.conversationId;
        if (key && dest !== m.conversationId && key !== 'c:' + dest && key !== 'k:' + streamChannelOf(db, dest)
          && key !== 'p:' + db.conversations.peek(dest)?.peerPersonId) page.splice(i, 1);
        else page[i] = newer;
      }
    }
    // The page is installed synchronously. Recheck unresolved notices after
    // that, including visible targets discarded by a concurrent purge.
    if (read && needed.size) {
      for (const refresh of read.joins) queueMicrotask(refresh);
    }
    for (const id of r.removedQuotes ?? []) take(id);
    if (r.hiddenNoticeQuotes) for (const [id, accounts] of Object.entries(r.hiddenNoticeQuotes)) {
      if (read?.live.has(id)) take(id);
      else {
        const current = quoted.peek(id);
        quoted.hideNotice(id, accounts, at.seq);
        if (current) trackCopy(id, saved.get(current));
      }
    }
  }
  if (redraw) timelineChanged();
}

// Refusing one page must not withdraw another page's quote. Saved copies
// share a count across upgrades. A live copy has its own object and is never
// withdrawn, even if the refusal arrives after the update.
type SavedQuote = { copy: P.MessageView; pages: number; absentAt?: number };
const saved = new WeakMap<P.MessageView, SavedQuote>();

// Updating just the notice observers can make a copy without changing who supplied it.
function trackCopy(id: string, entry?: SavedQuote) {
  if (!entry) return;
  entry.copy = quoted.peek(id)!;
  saved.set(entry.copy, entry);
}

export function showKept(c: KeptPage) {
  absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
  const supplied: SavedQuote[] = [];
  const at = c.sync ?? { seq: -1 };
  let redraw = false;
  const targets = targetIds(c.messages, false);
  const copies = c.quoted ?? [];
  for (const m of targets.size ? copies.concat(c.messages.filter(row => targets.has(row.id))) : copies) {
    // An unchanged delta assumes we already have this copy, even if an
    // older page supplied the first one we saw.
    const current = quoted.peek(m.id);
    let entry = current && saved.get(current);
    const known = quoted.known(m.id);
    if (!known || at.seq > (quoted.sequence(m.id) ?? Infinity)) {
      // A quote already held by the inbox or a network page stays independent
      // of saved pages. If the last copy was withdrawn, keep that boundary.
      if (!current) entry = { copy: m, pages: 0, absentAt: quoted.sequence(m.id) };
      quoted.apply(m.id, m, at);
      trackCopy(m.id, entry);
      redraw ||= known;
    }
    // An older page cannot keep a copy alive across a known withdrawal.
    if (entry && (entry.absentAt === undefined || at.seq > entry.absentAt)) {
      entry.pages++;
      supplied.push(entry);
    }
  }
  // A live notice may have been saved before its original arrived.
  for (const id of targets) quoted.watchNotice(id);
  if (redraw) timelineChanged();
  return (retained?: P.MessageView[]) => {
    // An ordinary page can replace only part of the saved window. Surviving
    // replies now own their targets independently of any other pending pages.
    const keep = retained && supplied.length ? targetIds(retained, true) : undefined;
    let removed = false;
    for (const entry of supplied.splice(0)) {
      const { copy, absentAt } = entry;
      if (keep?.has(copy.id)) saved.delete(copy);
      if (--entry.pages || saved.get(copy) !== entry || quoted.peek(copy.id) !== copy) continue;
      quoted.withdrawSaved(copy.id);
      if (absentAt !== undefined) quoted.apply(copy.id, undefined, { seq: absentAt });
      removed = true;
    }
    if (removed) timelineChanged();
  };
}
