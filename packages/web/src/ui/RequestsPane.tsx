/**
 * Chronological chat-style Requests pane (docs/add.md "Requests"), matching ApprovalChatPane (Alerts, Accounts…):
 * oldest at top, newest at bottom, day dividers, paginated older history, full interactive cards for open requests,
 * and GoneLine-style muted single-line rows for resolved, moderator-only, and spam requests (click to expand in place).
 */
import type * as P from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { clock, dayLabel, fullTime, sameDay, since } from '../format.ts';
import { identityLabel } from '../model/identity.ts';
import { homeRoute } from '../opening.ts';
import { fetchRequestHistory, requestFeedRev } from '../requestfeed.ts';
import {
  accountLine,
  approverNotice,
  isCollapsedRequest,
  mergeRequestFeed,
  messageRequestNote,
  requestLine,
  requestPastLine,
  resolutionLabel,
  targetMembers,
  waitingOnYou,
  type ApproverNotice,
} from '../requests.ts';
import { db, go, openProfile, rev } from '../state.ts';
import { Avatar, Empty } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Loading } from './Loader.tsx';
import { HeadOrb } from './Offline.tsx';
import { Answers } from './Requests.tsx';
import './RequestsPane.css';

const PAGE_SIZE = 50;

export function RequestsPane({ focus, onBack }: { focus?: string; onBack?: () => void }) {
  rev.value;
  requestFeedRev.value;
  const [history, setHistory] = useState<P.RequestView[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localResolved, setLocalResolved] = useState<Map<string, { resolution: P.RequestResolution; resolvedAt: number }>>(() => new Map());
  const scrollRef = useRef<HTMLDivElement>(null);
  const didInitialScroll = useRef(false);
  const pendingScrollRestore = useRef<{ prevHeight: number; prevTop: number } | null>(null);

  const loadLatest = async () => {
    try {
      const page = await fetchRequestHistory(null, PAGE_SIZE);
      setHistory((prev) => {
        // Keep any already-loaded older pages below the newest page window.
        if (!prev.length) return page.requests;
        const freshIds = new Set(page.requests.map((r) => r.id));
        const oldestFresh = page.requests.length ? page.requests[page.requests.length - 1]!.ts : Infinity;
        const older = prev.filter((r) => !freshIds.has(r.id) && r.ts < oldestFresh);
        return [...page.requests, ...older];
      });
      setNextBefore((prev) => (prev === null ? page.nextBefore : Math.min(prev, page.nextBefore ?? prev)));
      setError(null);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    didInitialScroll.current = false;
    void loadLatest();
  }, []);

  // Re-fetch newest page when open requests change over SSE so closed-elsewhere resolutions appear promptly.
  const openKey = db.requests.map((r) => r.id).join(',');
  useEffect(() => {
    if (!loading) void loadLatest();
  }, [openKey]);

  const loadOlder = async () => {
    if (loadingOlder || nextBefore === null) return;
    const el = scrollRef.current;
    if (el) pendingScrollRestore.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
    setLoadingOlder(true);
    try {
      const page = await fetchRequestHistory(nextBefore, PAGE_SIZE);
      setHistory((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const added = page.requests.filter((r) => !seen.has(r.id));
        return added.length ? [...prev, ...added] : prev;
      });
      setNextBefore(page.nextBefore);
    } catch {
      pendingScrollRestore.current = null;
    } finally {
      setLoadingOlder(false);
    }
  };

  const items = mergeRequestFeed(db.requests, history, localResolved);
  const mine = waitingOnYou(db.requests);
  const waitingPlain = mine.filter((r) => !r.spam);
  const spamCount = mine.length - waitingPlain.length;
  const oldestWaiting = waitingPlain.length ? [...waitingPlain].sort((a, b) => a.ts - b.ts)[0]! : null;
  const newestItem = items.at(-1) ?? null;
  const hasBuriedWaiting = !!oldestWaiting && !!newestItem && items.findIndex((x) => x.id === oldestWaiting.id) < items.length - 2;

  // Preserve scroll position after prepending older pages, or auto-scroll to bottom / focused request.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingScrollRestore.current) {
      const { prevHeight, prevTop } = pendingScrollRestore.current;
      pendingScrollRestore.current = null;
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
      return;
    }
    if (focus) {
      const target = el.querySelector(`[data-request="${CSS.escape(focus)}"]`);
      if (target) {
        target.scrollIntoView({ block: 'center' });
        didInitialScroll.current = true;
        return;
      }
    }
    if (!items.length) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (!didInitialScroll.current || nearBottom) {
      el.scrollTop = el.scrollHeight;
      didInitialScroll.current = true;
    }
  }, [items.length, focus, loading]);

  const onAnswered = (r: P.RequestView, a: P.RequestAnswer) => {
    const resolution: P.RequestResolution = a === 'accept' ? 'accepted' : a === 'decline' ? 'declined' : 'blocked';
    const resolvedAt = Date.now();
    setLocalResolved((prev) => {
      const next = new Map(prev);
      next.set(r.id, { resolution, resolvedAt });
      return next;
    });
    setHistory((prev) => {
      const closed: P.RequestView = { ...r, resolution, resolvedAt, answers: [] };
      const idx = prev.findIndex((x) => x.id === r.id);
      if (idx >= 0) return prev.map((x, i) => (i === idx ? closed : x));
      return [closed, ...prev];
    });
  };

  const jumpToWaiting = () => {
    if (!oldestWaiting || !scrollRef.current) return;
    scrollRef.current.querySelector(`[data-request="${CSS.escape(oldestWaiting.id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const subtitle = waitingPlain.length
    ? `${waitingPlain.length} waiting on you${spamCount ? ` · ${spamCount} filed as spam` : ''}`
    : spamCount
      ? `${spamCount} filed as spam`
      : items.length
        ? 'All caught up'
        : 'Nothing waiting on you';

  return (
    <section class="pane requests-pane" aria-label="Requests">
      <header class="conv-head">
        {onBack && (
          <button class="icon-btn back" data-track="pager: back button" onClick={onBack} aria-label="Back">
            <Icon name="back" />
          </button>
        )}
        <span class="req-feed-avatar" aria-hidden="true">
          <Icon name="userPlus" size={17} />
        </span>
        <div class="conv-head-text">
          <h2>Requests</h2>
          <div class="conv-head-sub">
            <span class="muted-label">{subtitle}</span>
          </div>
        </div>
        {hasBuriedWaiting && (
          <button class="req-feed-jump" onClick={jumpToWaiting} title="Jump to oldest open request">
            <Icon name="chevronUp" size={13} />
            {waitingPlain.length} waiting
          </button>
        )}
        <HeadOrb />
      </header>

      <div
        class="req-feed-scroll"
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (el && el.scrollTop < 80 && nextBefore !== null && !loadingOlder) void loadOlder();
        }}
      >
        {loading && !items.length && <Loading fill label="Loading requests…" />}
        {error && !items.length && (
          <Empty icon="alert" title="Could not load requests">
            {error}
          </Empty>
        )}
        {!loading && !error && !items.length && (
          <Empty icon="check" title="Nothing waiting on you">
            When someone asks to be friends, invites you somewhere, writes to you without being a contact, or asks to join your group, it appears here like a chat.
          </Empty>
        )}

        {nextBefore !== null && (
          <button class="btn ghost small req-feed-more" disabled={loadingOlder} onClick={loadOlder}>
            {loadingOlder ? 'Loading earlier…' : 'Load earlier requests'}
          </button>
        )}

        {items.map((r, idx) => {
          const prev = idx > 0 ? items[idx - 1]! : null;
          const showDay = !prev || !sameDay(prev.ts, r.ts);
          const collapsed = isCollapsedRequest(r);
          return (
            <div key={r.id} class="req-feed-turn">
              {showDay && (
                <div class="day-sep">
                  <span>{dayLabel(r.ts)}</span>
                </div>
              )}
              {collapsed ? (
                <CollapsedRequestRow r={r} focused={r.id === focus} onAnswered={onAnswered} />
              ) : (
                <div class="req-feed-card-wrap">
                  <RequestCard r={r} focused={r.id === focus} onAnswered={onAnswered} />
                </div>
              )}
            </div>
          );
        })}
      </div>

      {!waitingPlain.length && items.length > 0 && (
        <footer class="req-feed-foot">
          <span>All caught up · click any past request to inspect details</span>
        </footer>
      )}
    </section>
  );
}

function RequestCard({
  r,
  focused,
  onAnswered,
  onCollapse,
  collapseNote,
}: {
  r: P.RequestView;
  focused: boolean;
  onAnswered: (r: P.RequestView, a: P.RequestAnswer) => void;
  onCollapse?: () => void;
  collapseNote?: string;
}) {
  const who = r.from ? db.identities.get(r.from) : undefined;
  const name = r.from ? identityLabel(who) : 'Someone';
  const account = db.accounts.get(r.accountId);
  const conv = r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id ? db.conversations.get(r.target.id) : undefined;
  const members = targetMembers(r);
  const said = (conv?.lastMessage?.text ?? r.preview)?.trim();
  return (
    <article class={`request-card ${focused ? 'focused' : ''} ${r.warning ? 'warned' : ''}`} data-request={r.id} data-kind={r.kind} data-network={r.network}>
      {onCollapse && (
        <div class="req-feed-collapse-bar">
          <span>{collapseNote ?? (r.forOthers ? 'For the moderators of this group' : r.spam ? 'Filed as spam' : '')}</span>
          <button class="req-feed-collapse-btn" onClick={onCollapse} aria-label="Collapse request">
            <Icon name="chevronUp" size={12} /> Collapse
          </button>
        </div>
      )}
      <div class="request-head">
        <button class="request-avatar" onClick={() => openProfile(r.from)} disabled={!r.from} aria-label={`${name}'s profile`} title={`${name}'s profile`}>
          <Avatar id={who?.id ?? r.id} name={name} url={who?.avatar} size={44} network={r.network} />
        </button>
        <div class="request-text">
          <div class="request-title">
            <button class="link-btn request-name" onClick={() => openProfile(r.from)} disabled={!r.from}>
              {name}
            </button>{' '}
            {requestLine(r)}
          </div>
          <small class="request-meta">
            {members && <span>{members} · </span>}
            <span class="request-to">
              {account && <span class="acc-dot" style={{ background: account.color }} />}
              {accountLine(r.network, account?.label, r.kind === 'join' ? 'on' : 'to')}
            </span>{' '}
            · <time title={fullTime(r.ts)}>{clock(r.ts)}</time>
          </small>
          {who?.handle && <small class="request-handle">{who.handle}</small>}
        </div>
      </div>
      {r.kind === 'join' && <JoinApproverNote notice={approverNotice(r)} />}
      {r.kind === 'message' && (
        <>
          {said && <p class="request-said">“{said.length > 280 ? `${said.slice(0, 280)}…` : said}”</p>}
          <p class="set-help request-note">
            <Icon name="eyeOff" size={13} />
            <span>{messageRequestNote(r.network, name)}</span>
          </p>
          {conv && (
            <button class="btn ghost small request-read" onClick={() => go({ view: 'inbox', conv: conv.id })}>
              <Icon name="eye" size={13} /> Read what they wrote
            </button>
          )}
        </>
      )}
      {!r.forOthers && <Answers r={r} name={name} message={r.kind === 'friend' || r.kind === 'follow'} after={(a) => onAnswered(r, a)} />}
    </article>
  );
}

/**
 * A closed, moderator-only, or spam request collapsed into one muted line (patterned after Timeline.tsx GoneLine).
 * Clicking toggles expanded details in place (or full RequestCard for open spam / moderator-only requests).
 */
function CollapsedRequestRow({ r, focused, onAnswered }: { r: P.RequestView; focused: boolean; onAnswered: (r: P.RequestView, a: P.RequestAnswer) => void }) {
  rev.value;
  const [open, setOpen] = useState(focused);
  useEffect(() => {
    if (focused) setOpen(true);
  }, [focused]);

  // Open spam or moderator-only requests expand into the full RequestCard so actions / approver links stay accessible.
  if (open && !r.resolution) {
    return (
      <div class="req-feed-card-wrap collapsed-open">
        <RequestCard r={r} focused={focused} onAnswered={onAnswered} onCollapse={() => setOpen(false)} />
      </div>
    );
  }

  const who = r.from ? db.identities.get(r.from) : undefined;
  const name = r.from ? identityLabel(who) : 'Someone';
  const account = db.accounts.get(r.accountId);
  const members = targetMembers(r);
  const conv = r.target?.kind === 'conversation' && r.target.id ? db.conversations.get(r.target.id) : undefined;
  const space = r.target?.kind === 'space' && r.target.id ? db.spaces.get(r.target.id) : undefined;
  const said = (r.preview ?? (r.kind === 'message' ? conv?.lastMessage?.text : undefined))?.trim();

  const statusText = r.resolution ? resolutionLabel(r) : r.spam ? 'Filed as spam' : 'For moderators';
  const statusIcon =
    r.resolution === 'accepted'
      ? 'check'
      : r.resolution === 'declined' || r.resolution === 'blocked'
        ? 'x'
        : r.resolution === 'gone'
          ? 'clock'
          : r.spam
            ? 'alert'
            : 'users';
  const markClass = r.resolution ?? (r.spam ? 'spam' : 'others');
  const resolvedTs = r.resolvedAt ?? r.ts;
  const when = r.resolution ? (since(resolvedTs) === 'now' ? 'just now' : `${since(resolvedTs)} ago`) : clock(r.ts);
  const markTitle = r.resolution ? `${statusText} ${fullTime(resolvedTs)} · requested ${fullTime(r.ts)}` : `${statusText} · ${fullTime(r.ts)}`;

  const toggle = () => setOpen((v) => !v);
  const summaryLine = r.resolution ? requestPastLine(r) : requestLine(r);

  return (
    <div
      class={`req-gone ${open ? 'open' : ''} ${focused ? 'focused' : ''} ${!r.resolution && r.spam ? 'spam' : ''}`}
      data-request={r.id}
      data-kind={r.kind}
      data-network={r.network}
      data-resolution={r.resolution ?? (r.spam ? 'spam' : 'for-others')}
      role="button"
      tabindex={0}
      aria-expanded={open}
      aria-label={open ? undefined : `${name} ${summaryLine}, ${statusText} ${when}`}
      onClick={(e) => !(open && (e.target as HTMLElement).closest?.('a, button')) && toggle()}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && (e.preventDefault(), toggle())}
    >
      <span class="req-gone-face">
        <Avatar id={who?.id ?? r.id} name={name} url={who?.avatar} size={18} />
      </span>
      <div class="req-gone-main">
        <div class="req-gone-summary">
          <span class="req-gone-who">{name}</span>
          <span class="req-gone-text">
            {summaryLine}
            {!open && said && <span class="req-gone-snip"> — “{said}”</span>}
          </span>
          <span class={`req-gone-mark ${markClass}`} title={markTitle}>
            <Icon name={statusIcon} size={10} />
            {statusText} · {when}
          </span>
        </div>

        {open && (
          <div class="req-gone-detail">
            <div class="req-gone-meta">
              {members && <span>{members} · </span>}
              <span class="request-to">
                {account && <span class="acc-dot" style={{ background: account.color }} />}
                {accountLine(r.network, account?.label, r.kind === 'join' ? 'on' : 'to')}
              </span>
              <span>· Requested {fullTime(r.ts)}</span>
              {r.resolvedAt && (
                <span>
                  · {statusText} {fullTime(r.resolvedAt)}
                </span>
              )}
            </div>
            {who?.handle && <small class="request-handle">{who.handle}</small>}
            {r.warning && (
              <p class="request-warning">
                <Icon name="alert" size={13} /> <span>{r.warning}</span>
              </p>
            )}
            {r.kind === 'join' && <JoinApproverNote notice={approverNotice(r)} />}
            {said && <p class="request-said">“{said.length > 280 ? `${said.slice(0, 280)}…` : said}”</p>}
            <div class="req-gone-links">
              {r.from && (
                <button class="btn ghost small" onClick={() => openProfile(r.from)}>
                  <Icon name="user" size={12} /> View profile
                </button>
              )}
              {conv && (
                <button class="btn ghost small" onClick={() => go(conv.shape === 'direct' || conv.shape === 'group' ? { view: 'inbox', conv: conv.id } : homeRoute(conv))}>
                  <Icon name="chat" size={12} /> Open chat
                </button>
              )}
              {!conv && space && (
                <button class="btn ghost small" onClick={() => go({ view: 'space', space: space.id })}>
                  <Icon name="grid" size={12} /> Open {space.name}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function JoinApproverNote({ notice }: { notice: ApproverNotice | null }) {
  if (!notice) return null;
  if (notice.kind === 'only') {
    return (
      <p class="set-help request-note">
        <Icon name="users" size={13} />
        <span>{notice.text}</span>
      </p>
    );
  }
  const items: (string | { id: string; name: string })[] = notice.ids.map((id) => ({ id, name: identityLabel(db.identities.get(id)) }));
  if (notice.overflow > 0) items.push(`${notice.overflow} ${notice.also || items.length ? 'other ' : ''}${notice.role}`);
  return (
    <p class="set-help request-note">
      <Icon name="users" size={13} />
      <span>
        {items.map((item, i) => (
          <>
            {i > 0 && (i === items.length - 1 ? ' and ' : ', ')}
            {typeof item === 'string' ? (
              item
            ) : (
              <button class="link-btn request-approver" onClick={() => openProfile(item.id)}>
                {item.name}
              </button>
            )}
          </>
        ))}
        {` can ${notice.also ? 'also ' : ''}${notice.verb}.`}
      </span>
    </p>
  );
}
