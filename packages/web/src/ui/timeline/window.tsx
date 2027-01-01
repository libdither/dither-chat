import type { PictureLayout } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { untracked, type Signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { pictureLayout } from '../../arrange.ts';
import { isArrivedCopy } from '../../arrived.ts';
import { showTimeline } from '../../client/banners.ts';
import { dayLabel, fullTime, sameDay } from '../../format.ts';
import { contextParentsOf, messageInterest } from '../../interest.ts';
import { convById, isMailPlace } from '../../mail/chats.ts';
import { authorName, convLabel, convTitle, resolvedTopic, threadWords } from '../../model.ts';
import { createOriginTracker, nextOriginCue, resetOriginTracker } from '../../originCue.ts';
import { counting, markPainted, rendered } from '../../perf.ts';
import { appKeyboard, imeHeight, phone, roomOverKeyboard } from '../../phone.ts';
import { onlyPictures, pictureRuns } from '../../pictures.ts';
import { jumpPillLabel } from '../../scrollStream.ts';
import {
  accountsRev,
  convNamesRev,
  convRev,
  db,
  deletingIds,
  editing,
  identitiesRev,
  isSelfIdentity,
  notificationMessage,
  notificationTapSeq,
  pref,
  quoted,
  savingEdits,
} from '../../state.ts';
import { headBefore } from '../../stream.ts';
import { retention } from '../../store.ts';
import { Empty } from '../bits.tsx';
import { PendingFiles } from '../ComposerFiles.tsx';
import { ElsewhereRows, ElsewhereVoice, QuietRunFold } from '../Elsewhere.tsx';
import { Icon } from '../icons.tsx';
import { Loading } from '../Loader.tsx';
import { MailSends } from '../MailChat.tsx';
import { memo } from '../memo.ts';
import { NextUnreadBar } from '../NextUnreadLazy.tsx';
import { headNames } from '../Pairs.tsx';
import { PendingNote } from '../PendingNote.tsx';
import { TheirDayHost } from '../TheirTime.tsx';
import { useVirtualList } from '../virtual.ts';
import { MsgActionsSlotContext } from './actions.tsx';
import { PendingBody } from './body.tsx';
import { isEditingFocus, useShiftWatcher } from './header.tsx';
import { MessageItem } from './message.tsx';
import { type ChatOpts, type StreamOpts, useTimelineScroll } from './scroll.ts';

const TIMELINE_VIRTUAL_THRESHOLD = 400;

// WebView can focus the timeline before its native contextmenu, while the message
// sheet is still loading. Defer dismissing the keyboard until a real tap. A hold's
// click is swallowed by guardLift in longpress.ts, and scrolling produces no click.
function messageTouch(e: MouseEvent & { pointerType?: string }) {
  if (!phone.peek() || (e.pointerType ? e.pointerType !== 'touch' : !e.detail)) return;
  const draft = document.activeElement;
  if (!(draft instanceof HTMLTextAreaElement) || !draft.closest('.composer') || !roomOverKeyboard()) return;
  const target = e.target as Element;
  if (!target.closest('.msg') || target.closest('input, textarea, select, [contenteditable]')) return;
  if (e.type === 'pointerdown') e.preventDefault();
  else draft.blur();
}

/**
 * Windowed virtualizer for very long timelines (`items.length > TIMELINE_VIRTUAL_THRESHOLD`).
 * Keeps `.msg` elements as direct children of `.timeline-inner`, renders every item in its true positional slot
 * (using `scrollToIndex` before jump/reveal/focus targets rather than out-of-order pinned rows), and isolates scroll
 * re-windowing from `Timeline` so already-mounted memoized messages do not re-render.
 */
function TimelineWindow({
  items,
  keys,
  estimates,
  scrollerRef,
  scrollToIndexRef,
  onWindowChange,
}: {
  items: readonly ComponentChildren[];
  keys: readonly string[];
  estimates: readonly number[];
  scrollerRef: { current: HTMLDivElement | null };
  scrollToIndexRef: { current: ((index: number, align?: 'start' | 'center' | 'end' | 'nearest') => void) | null };
  onWindowChange: { current: () => void };
}) {
  const estimate = useCallback((i: number) => estimates[i] ?? 64, [estimates]);
  const { active, range, topSpacerRef, botSpacerRef, scrollToIndex } = useVirtualList({
    scrollerRef,
    keys,
    estimateHeight: estimate,
    threshold: TIMELINE_VIRTUAL_THRESHOLD,
    overscanPx: 1400,
    overscanItems: 12,
    hysteresisPx: 400,
    reverse: true,
    onMeasure: () => onWindowChange.current(),
  });
  scrollToIndexRef.current = active ? scrollToIndex : null;
  // Notify Timeline immediately after the virtual window commits a new slice so pending quote/focus/spot jumps run.
  useLayoutEffect(() => {
    onWindowChange.current();
  }, [active, range]);
  if (!active) return <>{items}</>;
  return (
    <>
      <div key="__vtop" ref={topSpacerRef} aria-hidden="true" style={{ height: `${range.topSpacer}px`, flexShrink: 0 }} />
      {items.slice(range.start, range.end)}
      <div key="__vbot" ref={botSpacerRef} aria-hidden="true" style={{ height: `${range.bottomSpacer}px`, flexShrink: 0 }} />
    </>
  );
}

/** Local-day midnight bounds and stable key for a timestamp: avoids per-message Date allocations in the render loop. */
function localDaySpan(ts: number): { start: number; end: number; key: string } {
  const d = new Date(ts);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  return { start, end, key: `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` };
}

/** Floating "Jump to latest" / "N new messages" pill, reading only its own signals so scroll toggles never redraw Timeline. */
function JumpLatestPill({
  detached,
  away,
  newCount,
  onJump,
}: {
  detached: boolean;
  away: Signal<boolean>;
  newCount: Signal<number>;
  onJump: () => void;
}) {
  const n = newCount.value;
  if (!detached && !away.value && n === 0) return null;
  return (
    <button
      class={`jump-latest${!detached && n > 0 ? ' has-new' : ''}`}
      data-track="jump to latest"
      data-detached={detached ? '1' : undefined}
      // Keep the keyboard up. After Android Back the box can still have focus, and keeping it
      // through a tap would reopen the keyboard the user just dismissed.
      onPointerDown={(e) => {
        if (isEditingFocus() && (!appKeyboard.peek() || imeHeight.peek() > 0)) e.preventDefault();
      }}
      onClick={onJump}
    >
      <Icon name="chevronDown" size={14} />
      <span>{jumpPillLabel(detached, n)}</span>
    </button>
  );
}

/** One read mark per route or stream thread, kept for this visit even as reading advances them. */
export function unreadOnOpen(convs: (P.ConversationView | undefined)[]) {
  const opened = Date.now();
  const readTo = new Map<string, number>();
  const mail = new Map<string, { last: number; count: number; left: number; first?: string }>();
  for (const c of convs) {
    if (!c) continue;
    if (c.network === 'email') {
      mail.set(c.id, { last: c.lastMessageAt ?? 0, count: c.vantages[0].unread, left: 0 });
    } else {
      const marks = c.vantages.filter((v) => v.unread > 0).map((v) => v.lastReadTs ?? 0);
      if (marks.length) readTo.set(c.id, Math.min(...marks));
    }
  }
  return (rows: P.MessageView[], loading = false) => {
    let from = readTo.size ? rows.findIndex((m) => m.ts > (readTo.get(m.conversationId) ?? Infinity) && !isSelfIdentity(m.authorId)) : -1;
    if (loading || !mail.size) return from;
    // The newest page can replace stale cached flags. Count back from the newest unseen mail, up to
    // the route's unread count at open. A page can also bring mail newer than that summary.
    for (const r of mail.values()) r.left = r.count;
    for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i];
      if (!m.mail) continue;
      const r = mail.get(m.conversationId) ?? mail.get(m.mail.threadId);
      if (!r || m.ts > Math.max(opened, r.last) || isSelfIdentity(m.authorId)) continue;
      // Retain the id when auto-read clears the flags. A fresh unseen message wins over a stale id.
      if (!m.mail.seen && (m.ts > r.last || r.left-- > 0)) r.first = m.id;
      if (m.id === r.first && (from < 0 || i < from)) from = i;
    }
    return from;
  };
}

/**
 * `chat`: a person's chat over several routes (PersonChat): messages name each account by its own name and picture
 * (Pairs.tsx headNames, over the routes shown); `badge`, whether pictures
 * carry the network's badge; `onFocus`, a route tag's click; `onMissing`, a message linked to (`focus`) that paging
 * back through the chat did not reach. `stream`: a channel's stream (StreamPane), a header where the thread changes.
 */
export function Timeline({ tkey, convIds, onReply, focus, chat, stream }: { tkey: string; convIds: string[]; onReply: (m: P.MessageView) => void; focus?: string; chat?: ChatOpts; stream?: StreamOpts }) {
  useShiftWatcher();
  if (counting) rendered('Timeline');
  const editingId = editing.value?.id;
  const openedId = notificationMessage.value;
  const tapSeq = notificationTapSeq.value;
  const targetFocus = focus ?? openedId ?? undefined;
  const {
    t, msgs, all, at, start, end, off, locating, preview, layout, showOlderLoading, mine,
    scroller, inner, onScroll, scrollToVirtual, onWindowChange, itemCount, itemIdxByMsgId,
    away, newCount, jumpLatest, actionSlots, flash, refShaded, onUnshade, onQuote, onHead, onTag,
  } = useTimelineScroll(tkey, convIds, targetFocus, chat, stream, { fromNotification: !focus && !!openedId, seq: focus ? 0 : tapSeq });

  // A switch is done once the newest message is on screen, or the hub has answered (docs/perf.md).
  const painted = useRef('');
  useEffect(() => {
    if (!t || painted.current === tkey) return;
    const newestHeld = msgs[msgs.length - 1];
    const newest = tkey.startsWith('c:') ? db.conversations.get(tkey.slice(2))?.lastMessage?.id : newestHeld?.id;
    if (t.loading && !(newestHeld && newestHeld.id === newest)) return;
    painted.current = tkey;
    markPainted('dither:timeline', { key: tkey, messages: msgs.length });
  });
  const items: ComponentChildren[] = [];
  const itemKeys: string[] = [];
  const itemEst: number[] = [];
  const msgItemIdx = new Map<string, number>();
  const pushItem = (el: ComponentChildren, key: string, est: number, msgId?: string) => {
    const idx = items.length;
    items.push(el);
    itemKeys.push(key);
    itemEst.push(est);
    if (msgId) msgItemIdx.set(msgId, idx);
  };
  let prev: P.MessageView | null = null;
  // Reuse `at` when `all === msgs` (the common case) to avoid allocating a second full Map every render.
  const hiddenById = all === msgs ? null : new Map(msgs.map((x) => [x.id, x]));
  const msgById = (id: string) => {
    if (hiddenById) return hiddenById.get(id);
    const idx = at.get(id);
    return idx === undefined ? undefined : all[idx];
  };
  // What came in after what you saw, for a send held by it: marked where it is.
  const cameSince = new Set(mine.flatMap((x) => x.hold?.ids ?? []));
  const saving = savingEdits.value;
  const deleting = deletingIds.value;
  useLayoutEffect(() => showTimeline(convIds, tkey), [convIds, tkey]);
  // A person's chat: how each account in it is named (the routes shown; a bot in a DM is not among them).
  const heads = chat ? headNames(convIds) : null;
  const unread = useMemo(() => untracked(() => unreadOnOpen(convIds.map(convById))), [tkey]);
  const unreadFrom = useMemo(() => unread(all, t?.loading && !t.older), [unread, at, t?.loading, t?.older]);
  // Cached local-day span: avoids allocating two Date objects per message on every render.
  let daySpan: { start: number; end: number; key: string } | null = null;
  const inDaySpan = (ts: number) => daySpan !== null && ts >= daySpan.start && ts < daySpan.end;
  const setDaySpan = (ts: number) => (daySpan = localDaySpan(ts));
  const groups = (prev: P.MessageView | null, m: P.MessageView) =>
    !!prev && prev.authorId === m.authorId && prev.conversationId === m.conversationId && m.ts - prev.ts < 7 * 60_000 && (inDaySpan(prev.ts) && inDaySpan(m.ts) ? true : sameDay(prev.ts, m.ts)) && prev.kind !== 'system' && prev.kind !== 'call' && m.kind !== 'call' && !m.replyToId && prev.sms === m.sms && prev.mail?.threadId === m.mail?.threadId && !m.mail?.only;
  // Mail (mail/chats.ts): the subject where the thread changes, except in the thread's own chat, which it names.
  const ownThread = tkey.startsWith('c:mth_');
  let lastThread: string | null = null;
  // Unified elsewhere rows (docs/chats.md "Elsewhere", ui/Elsewhere.tsx): multi-person mail threads, group chats,
  // channels and public posts, gathered per day gap between DM messages on both multi-route chats and 1-route DMs.
  const elsewherePerson = tkey.startsWith('p:')
    ? db.persons.get(tkey.slice(2))
    : tkey.startsWith('c:')
      ? (() => {
          const dc = db.conversations.get(tkey.slice(2));
          return dc?.shape === 'direct' && dc.peerPersonId ? db.persons.get(dc.peerPersonId) : undefined;
        })()
      : undefined;
  const rawElsewhere = elsewherePerson && !elsewherePerson.isSelf ? (t?.elsewhere ?? []) : [];
  const elsewhere = rawElsewhere.some((e) => e.placeKind === 'voice') && !(retention.value.adversarial && retention.value.voice)
    ? rawElsewhere.filter((e) => e.placeKind !== 'voice')
    : rawElsewhere;
  let ew = 0;
  const elsewhereUpTo = (ts: number) => {
    if (ew >= elsewhere.length || elsewhere[ew].ts > ts) return;
    const from = ew;
    while (ew < elsewhere.length && elsewhere[ew].ts <= ts) ew++;
    const chunk = elsewhere.slice(from, ew);
    pushItem(<ElsewhereRows key={`ew-${chunk[0].messageId}`} view={`person:${elsewherePerson!.id}`} person={elsewherePerson!} items={chunk} />, `ew-${chunk[0].messageId}`, 56);
    above = null;
  };
  // Before the first message drawn, nothing older than it: those are above, with older pages. At the start of the
  // history they come first.
  if (elsewhere.length && all[start] && (t?.hasMore || start > 0)) while (ew < elsewhere.length && elsewhere[ew].ts < all[start].ts) ew++;
  // One person's pictures one after another are one run, drawn by its last message (docs/pictures.md); a message of
  // it that is nothing but pictures has no row of its own. How each chat draws them, once per chat.
  // Keep the tapped picture in a row of its own so it has a scroll target and a bell.
  const runs = pictureRuns(all, start, end, (p, m, i) => p.id !== openedId && m.id !== openedId && groups(p, m) && i !== unreadFrom && p.sentFrom === m.sentFrom);
  const layouts = new Map<string, PictureLayout>();
  const layoutOf = (cid: string) => layouts.get(cid) ?? layouts.set(cid, pictureLayout(cid)).get(cid)!;
  // A phone's switch for a run sits on its first row, with that row's words (ui/PictureSwitch.tsx).
  const chipped = new Set<P.MessageView[]>();
  // The row above, for grouping: a left-out row isn't one.
  let above: P.MessageView | null = null;
  const originTracker = createOriginTracker();
  const dayStyle = pref('dayDivider') ?? 'date';
  const collapseQuiet = convIds.length === 1 && !chat && !!(pref('collapseQuiet') ?? {})[convIds[0]];
  let keptInterest: Set<string> | null = null;
  if (collapseQuiet) {
    const slice = all.slice(start, end);
    const base = new Set<string>();
    for (const m of slice) {
      const target = m.replyToId ? (msgById(m.replyToId) ?? quoted.get(m.replyToId) ?? null) : null;
      const author = m.authorId ? db.identities.get(m.authorId) : undefined;
      if (
        messageInterest(m, {
          self: isSelfIdentity(m.authorId),
          bot: !!author?.isBot,
          repliedToSelf: !!target && isSelfIdentity(target.authorId),
        }).interesting
      ) {
        base.add(m.id);
      }
    }
    const parents = contextParentsOf(slice, base);
    keptInterest = new Set([...base, ...parents]);
  }
  const quietBuf: { m: P.MessageView; el: ComponentChildren }[] = [];
  const flushQuiet = () => {
    if (!quietBuf.length) return;
    if (quietBuf.length === 1) {
      pushItem(quietBuf[0].el, quietBuf[0].m.id, 44, quietBuf[0].m.id);
    } else {
      const authors: string[] = [];
      const seenA = new Set<string>();
      for (const q of quietBuf) {
        const who = authorName(q.m.authorId);
        if (who && !seenA.has(who)) {
          seenA.add(who);
          authors.push(who);
        }
      }
      const firstId = quietBuf[0].m.id;
      pushItem(
        <QuietRunFold key={`qr-${firstId}`} runKey={`qr:${convIds[0]}:${firstId}`} count={quietBuf.length} authors={authors}>
          {quietBuf.map((q) => q.el)}
        </QuietRunFold>,
        `qr-${firstId}`,
        36,
      );
    }
    quietBuf.length = 0;
  };
  for (let i = start; i < end; i++) {
    const m = all[i];
    if (elsewhere.length) {
      flushQuiet();
      elsewhereUpTo(m.ts - 1);
    }
    const sameAsSpan = inDaySpan(m.ts);
    const newDay = !prev || !sameAsSpan || !inDaySpan(prev.ts);
    if (!sameAsSpan) {
      flushQuiet();
      resetOriginTracker(originTracker);
      const span = setDaySpan(m.ts);
      pushItem(
        <div key={`day-${span.key}`} class="day-sep" data-row-key={`day-${span.key}`}>
          <span title={fullTime(m.ts)}>{dayLabel(m.ts, undefined, dayStyle)}</span>
        </div>,
        `day-${span.key}`,
        34,
      );
    }
    // Use the unread divider's own row when the first push is also the first unread message.
    // Its key stays put when sync moves New to the start of the missing replies.
    const missing = prev && prev.conversationId === m.conversationId && prev.liveSeq != null && m.liveSeq != null && m.liveSeq > prev.liveSeq + 1;
    const fromPush = isArrivedCopy(m) && (missing || !prev || !isArrivedCopy(prev));
    const shared = fromPush && phone.value && i === unreadFrom;
    if (i === unreadFrom && !shared) {
      flushQuiet();
      above = null;
      pushItem(<div key="new-sep" class="new-sep" data-row-key="new-sep"><span>New</span></div>, 'new-sep', 28);
    }
    // A stream: the thread's name where it changes (stream.ts headBefore), and its messages grouped under it.
    if (stream && headBefore(prev, m, newDay)) {
      flushQuiet();
      resetOriginTracker(originTracker);
      pushItem(<ThreadHead key={`h-${m.id}`} conv={db.conversations.get(m.conversationId)} onOpen={onHead} />, `h-${m.id}`, 34);
      above = null;
    }
    if (fromPush) {
      flushQuiet();
      if (shared) above = null;
      const key = shared ? 'new-sep' : `arr-${m.id}`;
      const note = phone.value
        ? off ? 'Offline · Earlier messages may be missing' : 'Earlier messages may be missing'
        : 'From notifications · earlier messages may be missing until the hub is back';
      pushItem(
        <div key={key} class="day-sep arrived-sep" data-row-key={key} role="note">
          <span>{note}</span>
        </div>,
        key,
        34,
      );
    }
    const run = runs.get(m.id);
    const ends = !!run && run[run.length - 1] === m;
    if (run && !ends && onlyPictures(m)) {
      prev = m;
      continue;
    }
    const isQuiet = !!keptInterest && !keptInterest.has(m.id) && flash !== m.id && targetFocus !== m.id;
    const prevInGroup = isQuiet ? quietBuf[quietBuf.length - 1]?.m ?? null : above;
    const grouped = isQuiet ? quietBuf.length > 0 && groups(quietBuf[quietBuf.length - 1].m, m) : groups(above, m);
    const originCue = nextOriginCue(originTracker, m, { self: isSelfIdentity(m.authorId), grouped, prevInGroup });
    const subject = !!m.mail && !ownThread && m.mail.threadId !== lastThread;
    if (m.mail) lastThread = m.mail.threadId;
    const target = m.replyToId ? (msgById(m.replyToId) ?? quoted.get(m.replyToId) ?? null) : null;
    const thread = m.threadId ? (db.conversations.get(m.threadId) ?? null) : null;
    // All chats together: where the route changes, grouping breaks (above) and the head line says which route.
    const tag = !!chat && convIds.length > 1 && !grouped && (!prev || prev.conversationId !== m.conversationId);
    const head = heads && m.authorId ? heads.get(m.authorId) : undefined;
    const edit = saving.get(m.id);
    const el = (
      <MessageItem
        key={m.id}
        opened={m.id === openedId}
        m={m}
        grouped={grouped}
        onReply={onReply}
        onQuote={onQuote}
        highlight={flash === m.id}
        editing={m.id === editingId}
        referenced={!!refShaded?.has(m.id)}
        onUnshade={refShaded?.has(m.id) ? onUnshade : undefined}
        target={target}
        onPage={m.kind === 'system' ? msgById : undefined}
        thread={thread}
        who={head?.name}
        whoIdent={head?.ident}
        net={!!chat?.badge}
        tag={tag}
        onTag={chat ? onTag : undefined}
        pictures={layoutOf(m.conversationId)}
        run={ends ? run : undefined}
        absorbed={!!run && !ends}
        chipRun={run && !chipped.has(run) ? (chipped.add(run), run) : undefined}
        subject={subject}
        quoteAbove={!!m.mail?.inReplyTo && prev?.mail?.messageId === m.mail.inReplyTo}
        cameSince={cameSince.has(m.id)}
        saving={edit && !m.deleted && !deleting.has(m.id) && edit.original.body === m.body && edit.original.editedTs === m.editedTs ? edit.body : undefined}
        deleting={deleting.has(m.id)}
        originCue={originCue}
      />
    );
    if (isQuiet) {
      quietBuf.push({ m, el });
    } else {
      flushQuiet();
      const est = m.attachments?.length ? 220 : grouped ? (originCue ? 52 : 32) : 58;
      pushItem(el, m.id, est, m.id);
      above = m;
    }
    prev = m;
  }
  flushQuiet();
  if (elsewhere.length && end === all.length) elsewhereUpTo(Infinity);
  itemIdxByMsgId.current = msgItemIdx;
  itemCount.current = items.length;
  // Your mail from here still in the outbox (MailChat.tsx): under the newest message.
  const mailPlaces = end === all.length ? convIds.filter(isMailPlace) : [];

  return (
    <div class="timeline-wrap">
      <div class="timeline-scroll" ref={scroller} onScroll={onScroll} onPointerDown={messageTouch} onClickCapture={messageTouch}>
        <div class="timeline-inner" ref={inner} onClick={stream ? (e) => pickFrom(e, msgById, stream) : undefined}>
          {layout === 'more' && <div class="tap-above" aria-hidden="true" />}
          {!preview && t && !t.hasMore && msgs.length > 0 && start === 0 && <div class="timeline-start">This is the start of what dither-chat has stored here.</div>}
          {/* Out of reach, what is not on the device waits for the hub, said rather than spun (Offline.tsx); its
              coming back draws this again, and the scroll check after it loads them. */}
          {off && msgs.length > 0 && (t?.loading || (t?.hasMore && start === 0)) ? (
            <div class="older-wait">Older messages load when the hub is back</div>
          ) : off && t?.loading ? (
            <div class="older-wait">Messages load when the hub is back</div>
          ) : (
            // Older messages spin where they will come; an open says so in the line over the message box (OpenBar.tsx),
            // over what this device kept or an empty pane, nothing spinning in the middle. The room for it is there
            // until the oldest message is drawn: coming and going, it moved the chat under a finger at its top edge. A page
            // just landed is held before any of it is drawn, so what is not drawn yet counts as well.
            msgs.length > 0 && (t?.hasMore || start > 0) && <div class="older-room">{showOlderLoading && <Loading inline label="Loading older messages" />}</div>
          )}
          {t && !t.loading && !locating && msgs.length === 0 && <Empty icon="groups" title="No messages yet" />}
          <MsgActionsSlotContext.Provider value={actionSlots.current}>
            <TimelineWindow items={items} keys={itemKeys} estimates={itemEst} scrollerRef={scroller} scrollToIndexRef={scrollToVirtual} onWindowChange={onWindowChange} />
          </MsgActionsSlotContext.Provider>
          {elsewherePerson && end === all.length && !t?.detached && <ElsewhereVoice person={elsewherePerson} />}
          {mailPlaces.length > 0 && <MailSends key="sends" places={mailPlaces} held={msgs} />}
          {/* Not yet sent: after the newest, so only while the newest is drawn. */}
          {end === all.length &&
            mine.map((p) => (
              <div key={p.key} class={`msg pending ${p.mark}${p.queued ? ' queued' : ''}${p.behind ? ' behind' : ''}${p.files.length ? ' with-files' : ''}`} data-temp-id={p.key}>
                <div class="msg-gutter" />
                <div class="msg-main">
                  <PendingBody body={p.body} conversationId={p.conversationId} />
                  {p.files.length ? <PendingFiles send={p} /> : null}
                  <PendingNote s={p} />
                </div>
              </div>
            ))}
          {/* Next unread topic (docs/threads.md "Next unread"): one mount for a thread's page and a channel's stream. */}
          {!tkey.startsWith('p:') && convIds[0] && <NextUnreadBar at={convIds[0]} stream={!tkey.startsWith('c:')} bottom={end === all.length && !t?.detached && msgs.length > 0} />}
          <TheirDayHost />
          {(layout === 'more' || (layout === 'check' && !off)) && (
            <div class={layout === 'more' ? 'tap-below' : 'tap-check'} role="status">
              {off ? 'Newer messages available when online' : layout === 'more' ? 'Loading newer messages…' : 'Checking for replies…'}
            </div>
          )}
        </div>
      </div>
      {!preview && <JumpLatestPill detached={!!t?.detached} away={away} newCount={newCount} onJump={jumpLatest} />}
    </div>
  );
}

/** A click on a stream's message picks its thread for the box (StreamPane), unless it was on a link or a button. */
function pickFrom(e: MouseEvent, byId: (id: string) => P.MessageView | undefined, stream: StreamOpts) {
  const target = e.target as Element;
  if (target.closest('a, button, input, textarea, .stream-head')) return;
  const row = target.closest('.msg[id^="m-"]');
  const m = row && byId(row.id.slice(2));
  if (m) stream.onPick(m.conversationId);
}

/**
 * Where a stream's thread changes: the thread's name (a resolved topic's Resolved chip, its name without the ✔), a
 * click opening it alone; or, back among a room's own messages, the room's name.
 */
const ThreadHead = memo(function ThreadHead({ conv, onOpen }: { conv: P.ConversationView | undefined; onOpen: (convId: string) => void }) {
  if (conv) convRev(conv.id).value;
  convNamesRev.value; // the thread's or room's name
  identitiesRev.value;
  accountsRev.value;
  if (counting) rendered('ThreadHead');
  if (!conv) return <div class="stream-head" />;
  if (conv.shape !== 'thread')
    return (
      <div class="stream-head own" role="heading" aria-level={3}>
        <span class="stream-head-own">
          <Icon name="hash" size={12} /> {convLabel(conv)}
        </span>
      </div>
    );
  return (
    <div class="stream-head" role="heading" aria-level={3}>
      <button class="stream-head-open" data-track="thread header" title={`Open this ${threadWords(conv).one} alone`} onClick={() => onOpen(conv.id)}>
        <Icon name="thread" size={12} />
        <span class="stream-head-name">{convTitle(conv)}</span>
        {resolvedTopic(conv) && (
          <span class="forum-tag resolved">
            <Icon name="check" size={11} /> Resolved
          </span>
        )}
        <Icon name="chevronRight" size={12} class="stream-head-go" />
      </button>
    </div>
  );
});
