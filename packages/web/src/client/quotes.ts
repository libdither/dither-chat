/** Replies on different pages share a target. A live edit or a later sync may
 * already cover it by the time another page's answer arrives. */
import type * as P from '@dither-chat/protocol';
import type { KeptPage } from '../keptpages.ts';
import { absorbIdentities, quoted } from '../store.ts';
import { externalQuoteIds } from '../syncmodel.ts';
import { timelineChanged } from '../versions.ts';
import type { readMessages } from './history.ts';

type Answer = Extract<P.SyncResponse, { sync: unknown }>;
type Read = Awaited<ReturnType<typeof readMessages>>;

/** The hub sends a target once, sometimes as an ordinary inbox or timeline row.
 * Collect dependencies across the whole reconnect before applying its first batch. */
export function absorbQuotes(answers: (Answer | (P.MessagePage & { quoted?: P.MessageView[] }))[], options: {
  requests?: P.SyncTimelineRequest[];
  read?: Read;
  quiet?: boolean;
} = {}) {
  const { read, quiet } = options;
  const needed = new Set<string>();
  for (const req of options.requests ?? []) for (const id of req.quoteIds ?? []) needed.add(id);
  const rows = (r: Answer) => [r.inbox ?? [], ...r.timelines.map((tl) => tl.messages)];
  for (const r of answers) if ('sync' in r) {
    for (const page of rows(r)) for (const id of externalQuoteIds(page)) needed.add(id);
  }

  let redraw = false;
  for (const r of answers) {
    const at = 'sync' in r ? r.sync : read?.started ?? { seq: -1 };
    const take = (id: string, m?: P.MessageView) => {
      const live = read?.live.get(id);
      // A purge already retired earlier live changes. Its exclusions apply
      // only to the response, never to a live copy from after the rejoin.
      if (!live && m && read?.gone.has(m)) return;
      const notify = !quiet || quoted.known(id);
      if (quoted.apply(id, live?.message ?? m, live?.at ?? at) && notify) redraw = true;
    };
    for (const m of r.quoted ?? []) take(m.id, m);
    if ('sync' in r) {
      for (const page of rows(r)) for (const m of page) if (needed.has(m.id) || quoted.known(m.id)) take(m.id, m);
      for (const id of r.removedQuotes ?? []) take(id);
    }
  }
  if (redraw) timelineChanged();
}

/** A saved quote can be shared with other timelines. Withdraw only the cached copy we supplied. */
export function showKept(c: KeptPage) {
  absorbIdentities(c.identities ?? [], { overwrite: false, quiet: true });
  const quotes = c.quoted ?? [];
  for (const m of quotes) if (!quoted.known(m.id)) quoted.apply(m.id, m, c.sync ?? { seq: -1 });
  return () => {
    for (const m of quotes) if (quoted.peek(m.id) === m) quoted.delete(m.id);
    if (quotes.length) timelineChanged();
  };
}
