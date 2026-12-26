/**
 * A list of threads, newest first (docs/mail.md); Inbox ranked unless this device sorts it newest first (rankedThreads). It shows what is at hand at once (the bootstrap's window), loads its
 * first page from the hub, and the next ones as it is scrolled near its end; past what the hub holds, the hub fetches
 * them from the server. A list the hub made stale while it was away loads again when it shows. The last line says how
 * the sync is going.
 */
import { parseMailList } from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useVirtualList } from '../virtual.ts';
import { loadList } from '../../mail/api.ts';
import { inboxSnap } from '../../inbox.ts';
import { hasMore, listThreads, listTitle, rankable, rankedThreads, sortSections, syncLine, updatesFold, type UpdatesFold } from '../../mail/model.ts';
import { db, mailRev, pref, setMailListLocal } from '../../state.ts';
import { Empty } from '../bits.tsx';
import { Icon } from '../icons.tsx';
import { listTime } from './listTime.ts';
import { ThreadRow } from './ThreadRow.tsx';
import { DitherOrb, Loading } from '../Loader.tsx';
import { useNavigation } from '../navigation.tsx';

/** Inbox's mail not from a person, as one row where its newest sorts (slice 8): opening it is the Updates view. */
function UpdatesRow({ fold }: { fold: UpdatesFold }) {
  const nav = useNavigation();
  return (
    <button class={`row mail-row mail-updates-row ${fold.unread ? 'unread' : ''}`} data-row={fold.key} onClick={() => nav.go({ view: 'inbox', mail: fold.key })}>
      <span class="row-avatar">
        <span class="mail-updates-icon">
          <Icon name="inbox" size={18} />
        </span>
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            Updates
            {fold.unread > 0 && <span class="mail-count">{fold.unread} new</span>}
          </span>
          <span class="row-time">{listTime(fold.lastAt)}</span>
        </span>
        <span class="row-bottom">
          <span class="row-preview">
            {fold.names.join(', ')}
            {fold.count > fold.names.length ? '…' : ''}
          </span>
          {fold.unread > 0 && <span class="unread-dot" />}
        </span>
      </span>
    </button>
  );
}

export function ThreadList({ list, active }: { list: string; active?: string }) {
  mailRev.value;
  const s = db.mail;
  const l = s.lists.get(list);
  useEffect(() => {
    if (!l?.loaded && !l?.loading) void loadList(list);
  }, [list, l?.loaded]);
  // Changed by the hub while it was not showing: again, now that it is.
  useEffect(() => {
    const now = db.mail.lists.get(list);
    if (now?.stale && !now.loading) void loadList(list);
  }, [list]);
  // Ranked: the one-list inbox's scored threads first, in its snapshot's order (inbox.ts), then the rest by date.
  const ranked = rankable(list) && pref('mailOrder') !== 'newest' ? rankedThreads(s, list, db.attention.values(), inboxSnap.value.snap) : null;
  const threads = ranked ? ranked.threads : listThreads(s, list);
  const head = ranked?.head ?? 0;
  const parsed = parseMailList(list);
  // Updates: in sections by what it is (docs/mail.md "Sorting bulk mail"), the rarely opened folded.
  const updates = !!parsed && !('mailbox' in parsed) && parsed.view === 'updates';
  const [restOpen, setRestOpen] = useState(false);
  const scope = parsed && !('mailbox' in parsed) ? parsed.accountId : null;
  const showAccount = !scope && s.accounts.size > 1;
  const accounts = [...s.accounts.values()].filter((a) => !scope || a.id === scope);
  const syncing = accounts.some((a) => a.sync.phase === 'first' || a.sync.phase === 'relist');
  const line = syncLine(accounts);
  const more = hasMore(l);

  // Near the end: the next page.
  const end = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = end.current;
    if (!el || !more || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && void loadList(list, true), { root: el.closest('.side-scroll'), rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [list, more, l?.ids.length]);

  const again = () => {
    setMailListLocal(list, { dry: false });
    void loadList(list, true);
  };
  const fold = updatesFold(s, list);
  // Where it sorts among the rows by date (after the ranked ones); after them when it is older than all of them.
  const foldAt = fold ? threads.findIndex((t, i) => i >= head && t.lastAt < fold.lastAt) : -1;
  const row = (t: (typeof threads)[number]) => {
    const account = showAccount ? s.accounts.get(t.accountId) : undefined;
    return <ThreadRow key={t.id} thread={t} active={t.id === active} dot={account?.color} dotTitle={account ? (account.address ?? account.label) : undefined} />;
  };
  const rows = updates ? [] : threads.map(row);
  if (updates) {
    const sections = sortSections(threads);
    for (const sec of sections) {
      const fold = sec.key === 'rest' && sections.length > 1;
      rows.push(
        <div key={`sec-${sec.key}`} class="mail-list-divider mail-sort-divider" role="separator">
          {sec.label}
          {fold && (
            <button class="link-btn mail-sort-toggle" aria-expanded={restOpen} onClick={() => setRestOpen(!restOpen)}>
              {restOpen ? 'Hide' : `Show ${sec.threads.length}`}
            </button>
          )}
        </div>,
      );
      // The active thread shows even while its section is folded.
      for (const t of sec.threads) if (!fold || restOpen || t.id === active) rows.push(row(t));
    }
  }
  if (fold) rows.splice(foldAt < 0 ? rows.length : foldAt, 0, <UpdatesRow key={fold.key} fold={fold} />);
  // Where the ranked rows end: the rest are by date.
  if (head > 0 && rows.length > head)
    rows.splice(head, 0, (
      <div key="ranked-end" class="mail-list-divider" role="separator">
        The rest, newest first
      </div>
    ));
  const listRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  // A cached list can already be virtual on mount. Bind the scroller before useVirtualList's layout effect.
  useLayoutEffect(() => {
    scrollerRef.current = (listRef.current?.closest('.side-scroll') as HTMLElement | null) ?? listRef.current;
  }, []);
  const rowKeys = useMemo(() => rows.map((r, i) => (r && typeof r === 'object' && 'key' in r && r.key != null ? String(r.key) : String(i))), [rows]);
  const virt = useVirtualList({
    scrollerRef,
    keys: rowKeys,
    estimateHeight: 68,
    threshold: 60,
    overscanPx: 600,
    overscanItems: 8,
    hysteresisPx: 200,
  });
  return (
    <div ref={listRef} class="mail-list" aria-label={listTitle(s, list)}>
      {virt.active ? (
        <>
          <div key="__vtop" ref={virt.topSpacerRef} aria-hidden="true" style={{ height: `${virt.range.topSpacer}px`, flexShrink: 0 }} />
          {rows.slice(virt.range.start, virt.range.end)}
          <div key="__vbot" ref={virt.botSpacerRef} aria-hidden="true" style={{ height: `${virt.range.bottomSpacer}px`, flexShrink: 0 }} />
        </>
      ) : (
        rows
      )}
      {!threads.length && !fold && (l?.loading || l?.pending || (!l?.loaded && syncing) ? <Loading label="Loading mail…" /> : l?.loaded && <Empty icon="mail" title={list === 'v:inbox:*' ? 'Inbox is empty.' : `Nothing in ${listTitle(s, list)}.`} />)}
      {l?.error && (
        <div class="mail-list-note" role="alert">
          Could not load this list: {l.error}{' '}
          <button class="link-btn" onClick={() => void loadList(list, !!l.loaded)}>
            Try again
          </button>
        </div>
      )}
      {more && (
        <button ref={end} class="mail-more" disabled={l?.loading} onClick={() => void loadList(list, true)}>
          {l?.loading ? (
            <>
              <DitherOrb size={14} /> Loading…
            </>
          ) : (
            'Older threads'
          )}
        </button>
      )}
      {l?.pending && threads.length > 0 && <Loading inline label="Fetching older mail from the server…" />}
      {l?.loaded && !more && !l.complete && !l.pending && !l.error && threads.length > 0 && (
        <div class="mail-list-note">
          {line ? 'More comes as older mail syncs.' : 'Older mail is on the server.'}{' '}
          {!line && (
            <button class="link-btn" onClick={again}>
              Look again
            </button>
          )}
        </div>
      )}
      {line && (threads.length > 0 || l?.loaded) && (
        <div class="mail-list-note mail-sync-line" role="status">
          {line}
        </div>
      )}
    </div>
  );
}
