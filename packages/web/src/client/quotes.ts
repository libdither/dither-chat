/** Replies on different pages share a target. A live edit or a later sync may
 * already cover it by the time another page's answer arrives. */
import type * as P from '@dither-chat/protocol';
import type { KeptPage } from '../keptpages.ts';
import { absorbIdentities, quoted } from '../store.ts';
import { timelineChanged } from '../versions.ts';
import type { FramePosition, readMessages } from './history.ts';

const positions = new WeakMap<P.MessageView, FramePosition>();
// Only formerly held targets with no row at all. Normal deletions have a MessageView.
const withdrawn = new Map<string, FramePosition>();

export function clearQuotes() {
  withdrawn.clear();
  quoted.clear();
}

function position(id: string) {
  const m = quoted.peek(id);
  return (m ? positions.get(m) : withdrawn.get(id))?.seq ?? -1;
}

function put(m: P.MessageView, at: FramePosition) {
  if (position(m.id) > at.seq) return false;
  positions.set(m, at);
  withdrawn.delete(m.id);
  quoted.set(m.id, m);
  return true;
}

export function liveQuote(m: P.MessageView, at: FramePosition) {
  if ((quoted.peekHas(m.id) || withdrawn.has(m.id)) && put(m, at)) timelineChanged();
}

type Answer = Extract<P.SyncResponse, { sync: unknown }>;

/** The hub sends each target once. It may already be travelling in the inbox or another timeline. */
export function absorbQuotes(r: Answer | (P.MessagePage & { quoted?: P.MessageView[] }), read?: Awaited<ReturnType<typeof readMessages>>) {
  const at = 'sync' in r ? r.sync : read?.started ?? { seq: -1 };
  let redraw = false;
  const take = (m: P.MessageView) => {
    const live = read?.live.get(m.id);
    const target = live?.message ?? m;
    if (!read?.gone.has(target) && put(target, live?.at ?? at)) redraw = true;
  };
  for (const m of r.quoted ?? []) take(m);
  if ('sync' in r) {
    for (const m of r.inbox ?? []) if (quoted.peekHas(m.id)) take(m);
    for (const tl of r.timelines) for (const m of tl.messages) if (quoted.peekHas(m.id)) take(m);
    for (const id of r.removedQuotes ?? []) {
      const live = read?.live.get(id);
      if (live) {
        take(live.message);
        continue;
      }
      if (position(id) > at.seq || !quoted.delete(id)) continue;
      withdrawn.set(id, at);
      redraw = true;
    }
  }
  if (redraw) timelineChanged();
}

/** A saved quote can be shared with other timelines. Withdraw only the cached copy we supplied. */
export function showKept(c: KeptPage) {
  absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
  const quotes = c.quoted ?? [];
  for (const m of quotes) if (!quoted.peekHas(m.id) && !withdrawn.has(m.id)) put(m, c.sync ?? { seq: -1 });
  return () => {
    for (const m of quotes) if (quoted.peek(m.id) === m) quoted.delete(m.id);
    if (quotes.length) timelineChanged();
  };
}
