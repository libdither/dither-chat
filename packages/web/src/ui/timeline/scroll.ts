import { showsGone } from '@dither-chat/protocol';
import { useSignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { noteNewest, noteSeen } from '../../activity.ts';
import { isArrivedCopy, tapContext, withPushContext } from '../../arrived.ts';
import { retention } from '../../history.ts';
import { phone, reducedMotion } from '../../phone.ts';
import { ANCHOR_EDGE_PX, countArrivedAfter, JUMP_SHOW_PX, ScrollStream, STREAM_SLICE } from '../../scrollStream.ts';
import { shownSends } from '../../sendrows.ts';
import { pageBehind, Slices, whenIdle } from '../../slices.ts';
import {
  hubSends,
  isSelfIdentity,
  jumpInChat,
  jumpTo,
  loadNewer,
  loadTimeline,
  markRead,
  pending,
  quoted,
  sentHere,
  timelineRev,
  timelines,
  toLatest,
} from '../../state.ts';
import { clearJumpHighlights, jumpHighlightsFor, unshadeMessage } from '../MailChat.tsx';
import { useNavigation } from '../navigation.tsx';
import { linkUi, offline } from '../Offline.tsx';
import { heldByPictures } from '../PictureSwitch.tsx';
import { useMessageActions } from './actions.tsx';
import { bringToCenter, findAnchorMsg, holdJumpTarget, type JumpHold, placeMessage, sizeTapGaps } from './anchors.ts';
import { useTimelineJump } from './jumps.ts';

/** Messages drawn at the newest end of a timeline. The rest stay in memory and are drawn as the view nears them. */
const WINDOW = 150;
/** Extra arrivals buffered before trimming the top edge in a batch, avoiding per-arrival top-edge layout churn. */
const WINDOW_TRIM_SLACK = 32;
/** How many more are drawn each time the view nears an end of what is drawn. */
const STEP = 100;

/**
 * How far from the newest end (px) the view still follows it: a new message, or one growing (a picture loading),
 * keeps it on screen. Further up, what you are reading stays still.
 */
const FOLLOW = 32;

/** What is drawn: from `from` (a message id; '^' the oldest held; null the newest WINDOW) to `to` (an id; null the newest). */
interface Drawn {
  key: string;
  from: string | null;
  to: string | null;
}

/** A channel's stream (StreamPane): its channel, a thread header's click, a click on a message (whose thread it picks). */
export interface StreamOpts {
  channel: string;
  onOpen: (convId: string) => void;
  onPick: (convId: string) => void;
  onMissing: () => void;
}

/**
 * Where a stream was when a thread header opened that thread alone: back to the stream comes back to it (the message
 * at the top of the view, and how far below the view's top it was). Kept a while, for this session.
 */
const streamSpots = new Map<string, { id: string; y: number; at: number; thread: string }>();
const SPOT_KEPT = 30 * 60_000;
/** The timeline shown last (its key), so that a stream comes back to its spot only from the thread it opened. */
let lastShown = '';

export interface ChatOpts {
  badge: boolean;
  onFocus: (convId: string) => void;
  onMissing: () => void;
}

const arrivalMotion = { duration: 210, easing: 'cubic-bezier(.2,.7,.25,1)' };

function slide(el: Element, distance: number) {
  el.animate([{ transform: `translateY(${distance}px)` }, { transform: 'translateY(0)' }], { ...arrivalMotion, composite: 'add' });
}

function fade(row: Element) {
  row.animate([{ opacity: 0 }, {}], { duration: 155, easing: 'ease-out' });
}

/** A sync can fill several gaps around messages already shown from notifications. Measure visible
 * rows before Preact changes the DOM, then move each by just its own displacement before paint. */
function captureInsertions(box: HTMLElement, previous: Map<string, number>, rows: { id: string }[], start: number) {
  const added = new Set<string>();
  let held = false;
  for (let i = start; i < rows.length; i++) {
    const id = rows[i].id;
    if (previous.has(id)) held = true;
    else if (held) added.add('m-' + id); // Ignore older history above the first shared row.
  }
  // Even a complete page can close a gap. A standalone divider disappears, or the same
  // element becomes New and moves up with the rows above the inserted messages.
  const divider = box.querySelector('.arrived-sep');
  if (!added.size && !divider) return;
  const before = new Map<Element, number>();
  const { top, height } = box.parentElement!.getBoundingClientRect();
  for (let row = box.lastElementChild; row; row = row.previousElementSibling) {
    const bottom = row.getBoundingClientRect().bottom;
    if (bottom < top) break;
    before.set(row, bottom);
  }
  return () => {
    // Read all positions before starting any transforms. Include separators that move with the messages.
    const min = divider && divider.parentElement !== box ? -height : 0;
    let travel = 0;
    for (const [row, bottom] of before) {
      const delta = row.parentElement === box ? bottom - row.getBoundingClientRect().bottom : 0;
      const dy = Math.max(min, Math.min(height, delta));
      before.set(row, dy);
      travel = Math.max(travel, dy);
    }
    // When every visible row moved together, slide the whole batch in from the bottom.
    const together = travel > 0 && [...before.values()].every(dy => dy === travel);
    if (together) slide(box, travel);
    else for (const [row, dy] of before) if (dy) slide(row, dy);
    if (divider?.classList.contains('new-sep')) fade(divider);
    for (const id of added) {
      const row = document.getElementById(id);
      if (!row || !box.contains(row)) continue;
      // Reveal the text as space opens so moving rows never cross it.
      if (travel && !together) row.animate([{ clipPath: `inset(${travel}px 0 0)` }, { clipPath: 'inset(0)' }], arrivalMotion);
      fade(row);
    }
  };
}

/** Owns the drawn range and scroll position, including jumps and pagination, on the Timeline render. */
export function useTimelineScroll(
  tkey: string,
  convIds: string[],
  focus?: string,
  chat?: ChatOpts,
  stream?: StreamOpts,
  focusOpts?: { fromNotification?: boolean; seq?: number },
) {
  const nav = useNavigation();
  const focusSeq = focusOpts?.seq ?? 0;
  const fromNotification = !!focusOpts?.fromNotification;
  const focusKey = focus ? `${tkey}\0${focus}\0${focusSeq}` : null;
  const tRev = timelineRev(tkey).value;
  const scroller = useRef<HTMLDivElement>(null);
  const t = timelines.get(tkey);
  const placeKeys = convIds.length ? [...convIds, tkey] : [tkey];
  const refShaded = jumpHighlightsFor(placeKeys);
  const [flash, setFlash] = useState<string | null>(null);
  const scrolledTo = useRef<string | null>(null);
  // Scrolling cancels placement, but the preview stays visible until the real page arrives.
  const previewing = useRef<string | undefined>(undefined);
  const placedTail = useRef<string | undefined>(undefined);
  const [missed, setMissed] = useState<string | null>(null);
  const away = useSignal(false);
  const newCount = useSignal(0);
  const cancelJumpGlide = useRef<(() => void) | null>(null);
  const jumpHold = useRef<JumpHold | null>(null);
  const stopJumpHold = () => {
    jumpHold.current?.stop();
    jumpHold.current = null;
  };
  const itemCount = useRef(0);
  // A message gone to via quote, link or notification is lit up briefly (1.6s); Elsewhere jumps stay steadily shaded via `refShaded`.
  const flashRaf = useRef(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashIt = (id: string) => {
    if (jumpHighlightsFor(placeKeys)?.has(id)) return;
    cancelAnimationFrame(flashRaf.current);
    clearTimeout(flashTimer.current);
    setFlash(null);
    // Start the clear timer once the frame actually paints so a background-to-foreground window raise never eats the flash.
    flashRaf.current = requestAnimationFrame(() => {
      flashRaf.current = 0;
      setFlash(id);
      flashTimer.current = setTimeout(() => setFlash((f) => (f === id ? null : f)), 1700);
    });
  };
  const onUnshade = useMemo(() => (id: string) => unshadeMessage(id), []);
  useEffect(() => () => {
    cancelAnimationFrame(flashRaf.current);
    clearTimeout(flashTimer.current);
    cancelJumpGlide.current?.();
    stopJumpHold();
  }, []);
  useEffect(() => () => clearJumpHighlights(placeKeys), [tkey]);
  /** Whether the view follows the newest message (FOLLOW): it is drawn, and the view is at it. */
  const following = useRef(true);
  /** A jump to a message under way (goTo): its glide away from the newest end does not follow it back. */
  const jumping = useRef(false);
  const syncAway = (scrollTop: number) => {
    if (jumping.current) return;
    const dist = Math.abs(scrollTop);
    const far = dist > JUMP_SHOW_PX || drawn.current.to !== null;
    if (away.peek() !== far) away.value = far;
    if (!t?.detached && drawn.current.to === null && dist < 40 && newCount.peek() !== 0) newCount.value = 0;
  };
  const startJumpHold = (id: string) => {
    stopJumpHold();
    const s = scroller.current;
    if (!s) return;
    jumpHold.current = holdJumpTarget(s, id, (top) => {
      topSeen.current = top;
      heightSeen.current = s.scrollHeight;
      clientHeightSeen.current = s.clientHeight;
      following.current = !previewing.current && Math.abs(top) < FOLLOW && drawn.current.to === null && !timelines.get(tkey)?.detached;
      syncAway(top);
    });
  };
  const goTo = (el: HTMLElement, id: string) => {
    cancelJumpGlide.current?.();
    cancelJumpGlide.current = null;
    stopJumpHold();
    following.current = false;
    jumping.current = true;
    let finished = false;
    const finish = () => {
      finished = true;
      cancelJumpGlide.current = null;
      jumping.current = false;
      const s = scroller.current;
      if (s) {
        const top = s.scrollTop;
        topSeen.current = top;
        heightSeen.current = s.scrollHeight;
        clientHeightSeen.current = s.clientHeight;
        syncAway(top);
        startJumpHold(id);
        onScrollRef.current();
      }
      flashIt(id);
    };
    const interrupt = () => {
      finished = true;
      cancelJumpGlide.current = null;
      jumping.current = false;
      onScrollRef.current();
    };
    const cancel = bringToCenter(scroller.current, el, finish, interrupt);
    if (!finished) cancelJumpGlide.current = cancel;
  };
  /** Cached scrollHeight, clientHeight and scrollTop (updated by ResizeObserver and layout effects) so onScroll avoids forced layouts. */
  const heightSeen = useRef(0);
  const clientHeightSeen = useRef(0);
  const topSeen = useRef(0);
  const isAnchored = (prevTop: number, scrollTop: number, prevH: number, liveH: number, prevC: number, liveC: number) =>
    prevTop !== 0 && Math.abs(scrollTop - prevTop) <= Math.abs(liveH - prevH) + (prevC > 0 ? Math.abs(liveC - prevC) : 0) + 2;
  /** A quoted message on its way to the screen (onQuote below). */
  const revealing = useRef<string | null>(null);
  const jumped = useRef<{ f?: string; r?: string; s?: string }>({});
  /** Scroll helper from TimelineWindow when virtualization is active (`items.length > TIMELINE_VIRTUAL_THRESHOLD`). */
  const scrollToVirtual = useRef<((index: number, align?: 'start' | 'center' | 'end' | 'nearest') => void) | null>(null);
  const itemIdxByMsgId = useRef<Map<string, number>>(new Map());
  const jumpVirtual = (slot: 'f' | 'r' | 's', id: string, align: 'start' | 'center' = 'center') => {
    const vIdx = itemIdxByMsgId.current.get(id);
    if (vIdx === undefined || !scrollToVirtual.current || jumped.current[slot] === id) return false;
    jumped.current[slot] = id;
    scrollToVirtual.current(vIdx, align);
    return true;
  };
  useEffect(() => {
    let cancelled = false;
    const placed = !!focusKey && scrolledTo.current === focusKey;
    if (!placed) {
      cancelJumpGlide.current?.();
      cancelJumpGlide.current = null;
      stopJumpHold();
      jumping.current = false;
      away.value = false;
      // Back to a stream at its spot (streamSpots): not at the newest end.
      following.current = !focus && !spotHeld.current;
      jumped.current = {};
    }
    newCount.value = 0;
    revealing.current = null;
    spotHeld.current = false;
    lastShown = tkey;
    const open = async () => {
      if (!focus) return loadTimeline(tkey);
      // Notifications usually point into the newest page. Keep its saved messages, push copies
      // and sync cursor. Ask for a separate context window only if that page misses the target.
      if (fromNotification) {
        await loadTimeline(tkey);
        const cur = timelines.get(tkey);
        if (cancelled || cur?.messages.some(m => m.id === focus)) return;
        if (!cur?.fetchedAt) return setMissed(focusKey);
      }
      if (tkey.startsWith('p:') || tkey.startsWith('k:')) {
        const found = await jumpInChat(tkey, focus);
        if (!cancelled && !found) (chat ?? stream)?.onMissing();
      } else await jumpTo(convIds[0], focus);
      if (fromNotification && !cancelled && !timelines.get(tkey)?.messages.some(m => m.id === focus)) setMissed(focusKey);
    };
    void open();
    return () => {
      cancelled = true;
    };
  }, [tkey, focus, focusSeq]);
  // Later replies can render before the saved page finishes syncing. Recenter on that render,
  // before the gap animation can move the target, unless the reader already scrolled away.
  const opening = fromNotification && scrolledTo.current !== focusKey;
  const tapping = fromNotification && missed !== focusKey && (opening || previewing.current);
  const saved = tapping ? t?.messages.find(m => m.id === focus) : undefined;
  const waiting = tapping && !t?.detached && (!saved || t?.from || (t?.loading && !t.older) || isArrivedCopy(saved));
  const early = waiting && tapContext.value;
  const native = early && early.some(m => m.id === focus && convIds.includes(m.conversationId)) ? early : null;
  const preview = !!(waiting && (native || saved));
  const previewTail = preview ? (native ? 'native:' : 'kept:') + (native ?? t?.messages)?.at(-1)?.id : undefined;
  const needsFocus = () => scrolledTo.current !== focusKey || (placedTail.current && placedTail.current !== previewTail);
  const flushFocus = () => {
    if (!focus || !needsFocus()) return;
    const el = document.getElementById(`m-${focus}`);
    if (!el) return void (jumpVirtual('f', focus) && (following.current = false));
    const firstPlacement = scrolledTo.current !== focusKey;
    scrolledTo.current = focusKey;
    placedTail.current = previewTail;
    revealing.current = null;
    jumped.current.f = undefined;
    cancelJumpGlide.current?.();
    cancelJumpGlide.current = null;
    jumping.current = false;
    // A pending prepend may still be anchored to the message visible before the tap.
    pendingAnchor.current = liveAnchor.current = null;
    if (preview && scroller.current) sizeTapGaps(scroller.current, el);
    placeMessage(scroller.current, el);
    if (scroller.current) {
      const top = scroller.current.scrollTop;
      topSeen.current = top;
      heightSeen.current = scroller.current.scrollHeight;
      clientHeightSeen.current = scroller.current.clientHeight;
      following.current = !preview && Math.abs(top) < FOLLOW && drawn.current.to === null && !t?.detached;
      syncAway(top);
      startJumpHold(focus);
    } else {
      following.current = false;
    }
    if (firstPlacement) flashIt(focus);
  };
  useLayoutEffect(() => {
    previewing.current = preview ? focus : undefined;
    flushFocus();
  });

  // Keep the opening state until the requested window is ready. A slow or failed lookup
  // still leaves the saved chat available, even if the notification had no offline copy.
  const off = offline.value;
  const locating = opening && missed !== focusKey && !saved && !native && !off && linkUi.value !== 'slow';
  const msgs = useMemo(() => {
    if (locating) return [];
    if (native) return native;
    if (t && saved && isArrivedCopy(saved)) return withPushContext(t.messages, saved);
    return t?.messages ?? [];
  }, [locating, native, t, tRev, t?.messages, saved]);
  /** How many messages the timeline held when this was drawn: a page is merged into `msgs` before the redraw it asks for (onScroll). */
  const heldDrawn = msgs.length;
  // Settings → Adversarial features, or the chat's own say: kept deleted and disappeared messages not shown at all.
  const r = retention.value;
  // Memoize filtered list and id→index map across streaming slice redraws (tRev stays constant while peeling slices from RAM).
  const { all, at } = useMemo(() => {
    const list = r.adversarial ? msgs.filter((m) => !(m.deleted && m.gone?.kept) || showsGone(r, m.conversationId)) : msgs;
    const map = new Map<string, number>();
    for (let i = 0; i < list.length; i++) map.set(list[i].id, i);
    return { all: list, at: map };
  }, [tkey, tRev, msgs, msgs.length, msgs[0]?.id, msgs[msgs.length - 1]?.id, r.adversarial, r.showIn]);

  // A long timeline is drawn in part (docs/perf.md): a switch back to it draws the newest WINDOW, not all it holds.
  const [, redraw] = useState(0);
  const drawn = useRef<Drawn>({ key: tkey, from: null, to: null });
  if (drawn.current.key !== tkey) drawn.current = { key: tkey, from: null, to: null };
  // Back from a thread a header opened: the stream where it was (streamSpots), drawn around that message.
  const spot = useRef<{ id: string; y: number } | null>(null);
  const spotHeld = useRef(false);
  const spotTaken = useRef('');
  if (stream && spotTaken.current !== tkey && !focus && t) {
    spotTaken.current = tkey;
    const s = streamSpots.get(tkey);
    streamSpots.delete(tkey);
    const i = s && Date.now() - s.at < SPOT_KEPT && lastShown === `c:${s.thread}` ? at.get(s.id) : undefined;
    if (s && i !== undefined) {
      spot.current = s;
      spotHeld.current = true;
      following.current = false;
      if (i < all.length - WINDOW) drawn.current = { key: tkey, from: all[Math.max(0, i - STEP / 2)].id, to: i + STEP / 2 >= all.length - 1 ? null : all[i + STEP / 2].id };
    }
  }
  // And of that, the newest FIRST when it shows, then a slice more each time the page is idle (slices.ts).
  const [slices] = useState(() => new Slices());
  slices.begin(tkey);
  const [scrollStream] = useState(() => new ScrollStream());
  scrollStream.begin(tkey);
  const streamRaf = useRef(0);
  useEffect(
    () => () => {
      if (streamRaf.current) cancelAnimationFrame(streamRaf.current);
      streamRaf.current = 0;
    },
    [tkey],
  );
  const draw = (from: string | null, to: string | null, anchor = true) => {
    if (anchor) {
      if (to !== drawn.current.to && drawn.current.to !== null) captureAnchor('bot', boundsMeta.current.lastId);
      else if (from !== drawn.current.from) captureAnchor('top', boundsMeta.current.firstId);
    }
    drawn.current = { key: tkey, from, to };
    slices.whole();
    redraw((n) => n + 1);
  };
  const around = (i: number): [string, string | null] => [all[Math.max(0, i - STEP / 2)].id, i + STEP / 2 >= all.length - 1 ? null : all[i + STEP / 2].id];
  const winStartId = useRef<{ key: string; id: string | null }>({ key: tkey, id: null });
  if (winStartId.current.key !== tkey) winStartId.current = { key: tkey, id: null };
  const bounds = () => {
    const d = drawn.current;
    const toAt = d.to ? at.get(d.to) : undefined;
    const end = toAt === undefined ? all.length : toAt + 1;
    const fromAt = d.from === '^' ? 0 : d.from ? at.get(d.from) : undefined;
    if (fromAt !== undefined && fromAt < end) {
      winStartId.current.id = null;
      return { start: fromAt, end };
    }
    // Never trim the top of a detached context window as loadNewer appends newer messages below the jump target.
    if (d.from === null && d.to === null && t?.detached) {
      winStartId.current.id = null;
      return { start: 0, end };
    }
    // Hysteresis at the newest window: hold the top message steady across live arrivals until slack is exceeded.
    if (d.from === null && d.to === null && all.length > WINDOW) {
      const heldId = winStartId.current.id;
      const heldIdx = heldId ? at.get(heldId) : undefined;
      if (heldIdx !== undefined && heldIdx < end && end - heldIdx <= WINDOW + WINDOW_TRIM_SLACK) {
        return { start: heldIdx, end };
      }
      const nextStart = Math.max(0, end - WINDOW);
      winStartId.current.id = all[nextStart]?.id ?? null;
      return { start: nextStart, end };
    }
    return { start: Math.max(0, end - WINDOW), end };
  };
  // A message linked to (?m=) or opened from a notification (?nm=) that is held but not drawn: draw what is around it.
  if (focus && needsFocus()) {
    const i = at.get(focus);
    const b = bounds();
    if (i !== undefined && (i < b.start || (i - b.start < 20 && b.start > 0) || i >= b.end)) {
      const [from, to] = around(i);
      drawn.current = { key: tkey, from, to };
    }
    slices.whole();
  }
  // And a quoted message that has just come in (onQuote below), likewise.
  const shown = revealing.current;
  const si = shown ? at.get(shown) : undefined;
  if (si !== undefined) {
    const b = bounds();
    if (si < b.start || si >= b.end) {
      const [from, to] = around(si);
      drawn.current = { key: tkey, from, to };
    }
    slices.whole();
  }
  const want = bounds();
  const end = want.end;
  const start = slices.start(want.start, end);
  /** Slices still to draw. */
  const more = start > want.start;
  const first = all[start];
  const last = all[end - 1];
  const showOlderLoading = !!(t?.loading && t.older && !t.prefetch && msgs.length > 0);

  // Scroll anchoring without layout reads during render:
  // - Synchronous redraws (`stepOlderRef`, `draw`, `whenIdle`, fill-view `useLayoutEffect`) call `captureAnchor()`
  //   right before `redraw()` (0 ms before Preact commits, outside render).
  // - Asynchronous store redraws (an urgent older-page prepend) reuse `liveAnchor`, captured
  //   once in `onScroll` / `useLayoutEffect` when near an edge and tracked arithmetically (`bottom -= ΔscrollTop`) with
  //   zero layout reads while scrolling.
  // - Far above the viewport (`topRemaining > ANCHOR_EDGE_PX`), `column-reverse` already holds everything still with
  //   zero DOM measurements.
  const pendingAnchor = useRef<{ id: string; bottom: number; force?: boolean } | null>(null);
  const liveAnchor = useRef<{ id: string; bottom: number; scrollTop: number; boxTop: number; boxBottom: number; force?: boolean } | null>(null);
  const needsAnchor = useRef(false);
  const prevBounds = useRef<{ key: string; firstId: string | null; lastId: string | null; detached: boolean }>({ key: tkey, firstId: null, lastId: null, detached: false });
  const boundsMeta = useRef<{ firstId: string | null; lastId: string | null }>({ firstId: first?.id ?? null, lastId: last?.id ?? null });
  boundsMeta.current = { firstId: first?.id ?? null, lastId: last?.id ?? null };
  const captureAnchor = (edge: 'top' | 'bot', avoidId: string | null) => {
    if (pendingAnchor.current) return;
    const el = scroller.current;
    if (!el || (edge === 'top' && Math.abs(el.scrollTop) <= 1)) return;
    if (edge === 'top') {
      const topRemaining = heightSeen.current && clientHeightSeen.current ? heightSeen.current + el.scrollTop - clientHeightSeen.current : 0;
      if (topRemaining > ANCHOR_EDGE_PX) return;
    }
    const found = findAnchorMsg(el, avoidId);
    if (found) pendingAnchor.current = { id: found.id, bottom: found.bottom, force: edge === 'bot' };
  };
  {
    const pb = prevBounds.current;
    if (pb.key !== tkey) {
      pendingAnchor.current = null;
      liveAnchor.current = null;
      needsAnchor.current = false;
    } else {
      const topChanged = pb.firstId !== null && first && first.id !== pb.firstId;
      const botChanged = pb.lastId !== null && last && last.id !== pb.lastId && (drawn.current.to !== null || !!t?.detached || pb.detached);
      if (topChanged || botChanged) needsAnchor.current = true;
    }
    prevBounds.current = { key: tkey, firstId: first?.id ?? null, lastId: last?.id ?? null, detached: !!t?.detached };
  }

  /** Step the drawn top edge back by one small streaming slice (or finish the next `Slices` step). */
  const stepOlderRef = useRef<() => void>(() => {});
  stepOlderRef.current = () => {
    if (more) {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    } else if (start > 0) {
      captureAnchor('top', boundsMeta.current.firstId);
      drawn.current = { key: tkey, from: all[Math.max(0, start - STREAM_SLICE)].id, to: drawn.current.to };
      slices.whole();
      redraw((n) => n + 1);
    }
  };
  const scheduleStream = () => {
    if (streamRaf.current) return;
    streamRaf.current = requestAnimationFrame(() => {
      streamRaf.current = 0;
      stepOlderRef.current();
    });
  };

  const watchKey = useRef({}).current;
  useEffect(() => () => noteNewest(watchKey, null), []);
  const onScroll = () => {
    // The glide calls us at its final position, including when a gesture interrupts it.
    if (cancelJumpGlide.current || locating) return;
    const el = scroller.current;
    // Shown at the newest message (read as it comes): the hub sends the phones no push about it (activity.ts).
    noteNewest(watchKey, !preview && el && drawn.current.to === null && !t?.detached && Math.abs(el.scrollTop) < 40 ? convIds : null);
    if (!el) return;
    const scrollTop = el.scrollTop;
    const prevTop = topSeen.current;
    if (scrollTop !== prevTop) placedTail.current = undefined;
    // A partial window has neither a real paging boundary nor a newest message to mark read.
    if (preview) {
      following.current = false;
      topSeen.current = scrollTop;
      return;
    }
    // Only read live scrollHeight when following the bottom (or before ResizeObserver's first measure): reading
    // scrollHeight while scrolled up on a phone forces a synchronous layout on every scroll frame.
    let scrollHeight = heightSeen.current;
    let clientHeight = clientHeightSeen.current;
    if (following.current || !scrollHeight || !clientHeight) {
      const prevH = scrollHeight;
      const prevC = clientHeight;
      const liveH = el.scrollHeight;
      const liveC = el.clientHeight;
      const grew = prevH > 0 && liveH !== prevH;
      scrollHeight = heightSeen.current = liveH;
      clientHeight = clientHeightSeen.current = liveC;
      // Scroll anchoring only shifts scrollTop when the view was already off 0 (never from 0 in column-reverse), and
      // by at most the size change; a scroll away from 0 or further than the growth is the user's (or scrollIntoView).
      const anchored = grew && isAnchored(prevTop, scrollTop, prevH, liveH, prevC, liveC);
      if (heldByPictures(el)) {
        following.current = false;
        topSeen.current = scrollTop;
      } else if (following.current && anchored && scrollTop !== 0) {
        el.scrollTop = 0;
        topSeen.current = 0;
      } else {
        following.current = !jumping.current && Math.abs(scrollTop) < FOLLOW && drawn.current.to === null && !t?.detached;
        topSeen.current = scrollTop;
      }
    } else if (heldByPictures(el)) {
      following.current = false;
      topSeen.current = scrollTop;
    } else {
      following.current = !jumping.current && Math.abs(scrollTop) < FOLLOW && drawn.current.to === null && !t?.detached;
      topSeen.current = scrollTop;
    }
    syncAway(topSeen.current);

    // Track a live edge anchor outside render: captured once upon entering the edge band, then updated
    // purely arithmetically (`bottom -= ΔscrollTop`) until it scrolls out of view.
    const topRemainingNow = scrollHeight && clientHeight ? scrollHeight + scrollTop - clientHeight : 0;
    const botEdge = drawn.current.to !== null || !!t?.detached;
    const nearEdge = (Math.abs(scrollTop) > 1 && topRemainingNow <= ANCHOR_EDGE_PX) || botEdge;
    if (!nearEdge) {
      liveAnchor.current = null;
    } else {
      const cur = liveAnchor.current;
      if (cur) {
        cur.bottom -= scrollTop - cur.scrollTop;
        cur.scrollTop = scrollTop;
        cur.force = botEdge;
        if (cur.bottom <= cur.boxTop || cur.bottom > cur.boxBottom + 200) {
          const refreshed = findAnchorMsg(el, botEdge ? boundsMeta.current.lastId : boundsMeta.current.firstId);
          liveAnchor.current = refreshed ? { ...refreshed, scrollTop, force: botEdge } : null;
        }
      } else {
        const found = findAnchorMsg(el, botEdge ? boundsMeta.current.lastId : boundsMeta.current.firstId);
        liveAnchor.current = found ? { ...found, scrollTop, force: botEdge } : null;
      }
    }

    // Stream buffered older messages smoothly and proactively prefetch the next page before hitting the top wall.
    // Skip while a programmatic jump (bringToCenter) is gliding so prepends/appends never interrupt the glide.
    if (!jumping.current) {
      const plan = scrollStream.plan({
        scrollTop,
        scrollHeight,
        clientHeight,
        now: performance.now(),
        more,
        start,
        hasMore: !!t?.hasMore,
        loading: !!t?.loading,
        prefetching: !!t?.prefetch,
        offline: off,
        undrawn: (timelines.get(tkey)?.messages.length ?? 0) !== heldDrawn,
      });
      if (plan.draw === 'immediate') {
        if (streamRaf.current) (cancelAnimationFrame(streamRaf.current), (streamRaf.current = 0));
        stepOlderRef.current();
      } else if (plan.draw === 'frame') {
        scheduleStream();
      }
      if (plan.fetch === 'urgent') {
        if (t && !t.loading && t.hasMore) {
          if (drawn.current.from !== '^') drawn.current = { ...drawn.current, from: '^' };
          slices.extend(end - start);
        }
        void loadTimeline(tkey, true);
      } else if (plan.fetch === 'prefetch') {
        // Pin the drawn top edge to `first` so the prefetched page lands in memory without a sudden DOM dump;
        // rAF streaming then feeds those buffered messages into the DOM smoothly as scroll continues.
        if (drawn.current.from === null && first) {
          drawn.current = { key: tkey, from: first.id, to: drawn.current.to };
          slices.whole();
        }
        void loadTimeline(tkey, true, { prefetch: true });
      }

      const d = drawn.current;
      if (d.to !== null) {
        if (Math.abs(scrollTop) < 400) {
          draw(d.from ?? first?.id ?? null, end - 1 + STEP >= all.length - 1 ? null : all[end - 1 + STEP].id);
        }
      } else if (t?.detached) {
        if (Math.abs(scrollTop) < 400) {
          if (drawn.current.from === null && first) {
            drawn.current = { key: tkey, from: first.id, to: null };
            slices.whole();
          }
          captureAnchor('bot', boundsMeta.current.lastId);
          void loadNewer(tkey);
        }
      } else if (all.length && (!t?.loading || t.older) && Math.abs(scrollTop) < 40 && document.visibilityState === 'visible') {
        // A stream marks read the threads whose messages are drawn: what you saw, not every topic of the channel.
        const seen = stream ? [...new Set(all.slice(start, end).map((m) => m.conversationId))] : convIds;
        seen.forEach(markRead);
        // The newest message is on screen, read or not: what this stay could have seen (activity.ts).
        const newest = all[all.length - 1];
        if (newest) noteSeen(seen, newest.ts);
        // Back at the newest after drawing far up: only the newest again. What goes is above the view.
        if (d.from !== null && end - start > WINDOW + STEP) draw(null, null);
      }
    }
  };
  const onScrollRef = useRef(onScroll);
  onScrollRef.current = onScroll;
  // Post-settle check (mark read at the newest end, or load older once back online): scoped to data/network changes
  // rather than re-arming a timer on every scroll-stream frame.
  useEffect(() => {
    const id = setTimeout(() => onScrollRef.current(), 300);
    return () => clearTimeout(id);
  }, [tkey, msgs.length, end, off, !!t?.loading]);
  // If a background prefetch just landed while the user is already near the top runway, start streaming immediately.
  useEffect(() => {
    if (!start || !scroller.current || jumping.current) return;
    const scrollHeight = heightSeen.current || scroller.current.scrollHeight;
    const clientHeight = clientHeightSeen.current || scroller.current.clientHeight;
    const topRemaining = Math.max(0, scrollHeight + scroller.current.scrollTop - clientHeight);
    if (topRemaining < Math.max(1200, clientHeight * 1.5) && Math.abs(scroller.current.scrollTop) > 80) scheduleStream();
  }, [tkey, msgs.length]);
  // The next slice once the page is idle (initial open fill or urgent load).
  // A page behind a phone's lists waits with the rest of them until it is opened.
  const resting = more && pageBehind.value;
  useEffect(() => {
    if (!more || resting) return;
    return whenIdle(() => {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    });
  });
  // Until the drawn messages fill the view, a slice more before it is painted: short ones may not, the first time.
  useLayoutEffect(() => {
    const el = scroller.current;
    // Asked first: each size read below lays the page out. A view not laid out (a page out of sight) has nothing to fill.
    if (!more || slices.filled === tkey || !el || !el.clientHeight) return;
    if (el.scrollHeight > el.clientHeight) slices.filled = tkey;
    else {
      captureAnchor('top', boundsMeta.current.firstId);
      slices.next(want.start, end);
      redraw((n) => n + 1);
    }
  });

  // Sends not yet here as messages: this device's copies until the hub has them, then the hub's rows (sendrows.ts).
  // A sent one goes once its message is here.
  // Asked only of sent rows, of which there are few.
  const here = (id: string) => msgs.some((x) => x.id === id);
  const sendNow = Date.now() + hubSends.value.offset;
  const open = hubSends.value.rows.some((r) => r.state === 'sending' || (r.state === 'sent' && !r.messageId));
  const own = open ? msgs.filter((x) => isSelfIdentity(x.authorId)).map((x) => ({ id: x.id, conversationId: x.conversationId, body: x.body ?? '', ts: x.ts })) : [];
  const mine = shownSends(convIds, pending.value, hubSends.value.rows, here, sendNow, own);
  // A sent one whose message never came goes after a while: drawn again then, since nothing else may change.
  const goneAt = Math.min(...mine.map((x) => x.goneAt ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(goneAt)) return;
    const t = setTimeout(() => redraw((n) => n + 1), Math.max(0, goneAt - (Date.now() + hubSends.value.offset)) + 50);
    return () => clearTimeout(t);
  }, [goneAt]);
  // Keep the visible message at the exact pixel across near-edge prepends/appends; off-edge prepends are already
  // held still by column-reverse without touching scrollTop.
  useLayoutEffect(() => {
    const wantAnchor = needsAnchor.current || !!pendingAnchor.current;
    needsAnchor.current = false;
    const a = pendingAnchor.current ?? (wantAnchor ? liveAnchor.current : null);
    pendingAnchor.current = null;
    if (jumpHold.current?.active) {
      if (wantAnchor) jumpHold.current.adjust();
      return;
    }
    if (!a) return;
    const el = scroller.current;
    const node = document.getElementById(a.id);
    if (!el || !node || (!a.force && Math.abs(el.scrollTop) <= 1)) return;
    const moved = node.getBoundingClientRect().bottom - a.bottom;
    if (Math.abs(moved) >= 1) {
      el.scrollTop += moved;
      topSeen.current = el.scrollTop;
    }
    heightSeen.current = el.scrollHeight;
    const topRemaining = heightSeen.current && clientHeightSeen.current ? heightSeen.current + el.scrollTop - clientHeightSeen.current : 0;
    const botEdge = drawn.current.to !== null || !!t?.detached;
    if (topRemaining <= ANCHOR_EDGE_PX || botEdge) {
      const box = el.getBoundingClientRect();
      const r = node.getBoundingClientRect();
      liveAnchor.current = { id: a.id, bottom: r.bottom, scrollTop: el.scrollTop, boxTop: box.top, boxBottom: box.bottom, force: botEdge };
    } else {
      liveAnchor.current = null;
    }
  });

  const flushSpot = () => {
    const s = spot.current;
    const el = scroller.current;
    if (!s || !el) return;
    const node = document.getElementById(`m-${s.id}`);
    if (!node) return void jumpVirtual('s', s.id, 'start');
    spot.current = null;
    jumped.current.s = undefined;
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - s.y;
    topSeen.current = el.scrollTop;
    syncAway(el.scrollTop);
  };
  useLayoutEffect(flushSpot);
  /** A thread header's click: where the stream is goes into streamSpots, then the thread opens alone. */
  const openThread = useRef((_: string) => {});
  openThread.current = (convId: string) => {
    const el = scroller.current;
    if (el) {
      const top = el.getBoundingClientRect().top;
      for (let i = start; i < end; i++) {
        const node = document.getElementById(`m-${all[i].id}`);
        const r = node?.getBoundingClientRect();
        if (r && r.bottom > top) {
          if (streamSpots.has(tkey)) streamSpots.delete(tkey);
          else if (streamSpots.size >= 100) streamSpots.delete(streamSpots.keys().next().value!);
          streamSpots.set(tkey, { id: all[i].id, y: r.top - top, at: Date.now(), thread: convId });
          break;
        }
      }
    }
    stream?.onOpen(convId);
  };
  const onHead = useMemo(() => (id: string) => openThread.current(id), []);
  // A reply's quote shows the message it quotes: drawn first if it is held but not drawn. One further back than the
  // timeline holds is fetched with the page around it, in place, as a link to a message is (jumpTo, jumpInChat); one
  // in another chat, or too far back in a person's chat, opens its own chat at it.
  const quote = useRef((_: string, __?: string) => {});
  quote.current = (id: string, convId?: string) => {
    const el = document.getElementById(`m-${id}`);
    following.current = false;
    revealing.current = null;
    jumped.current.r = undefined;
    const i = at.get(id);
    // Near the top of what is drawn there is nothing above it to centre it among: what is around it is drawn first.
    const edge = i !== undefined && i - start < 20 && (start > 0 || more);
    if (el && !edge) return goTo(el, id);
    revealing.current = id;
    pendingAnchor.current = liveAnchor.current = null;
    if (!edge && jumpVirtual('r', id)) return;
    if (i !== undefined) return draw(...around(i), false);
    const q = quoted.get(id);
    const targetConv = q?.conversationId ?? convId;
    const away = () => {
      if (revealing.current === id) revealing.current = null;
      if (targetConv) nav.openMessage(targetConv, id);
    };
    if (tkey.startsWith('p:') || tkey.startsWith('k:')) void jumpInChat(tkey, id).then((found) => !found && away());
    else if ((targetConv ?? convIds[0]) === convIds[0]) void jumpTo(convIds[0], id);
    else away();
  };
  const onQuote = useMemo(() => (id: string) => quote.current(id), []);
  useTimelineJump(convIds, quote);
  // The same function from one render to the next, so a message is not drawn again for a new one (memo.ts).
  const tagTo = useRef(chat?.onFocus);
  tagTo.current = chat?.onFocus;
  const onTag = useMemo(() => (id: string) => tagTo.current?.(id), []);
  const flushReveal = () => {
    const id = revealing.current;
    if (!id) return;
    const el = document.getElementById(`m-${id}`);
    if (!el) return void jumpVirtual('r', id);
    revealing.current = null;
    jumped.current.r = undefined;
    pendingAnchor.current = liveAnchor.current = null;
    goTo(el, id);
  };
  useLayoutEffect(flushReveal);
  const { actionSlots, syncRoving } = useMessageActions(scroller);
  const onWindowChange = useRef(() => {});
  onWindowChange.current = () => {
    flushSpot();
    flushReveal();
    flushFocus();
    if (jumpHold.current?.active) jumpHold.current.adjust();
    syncRoving();
  };

  // The browser holds what is in view still while the content changes (scroll anchoring), unless the view is right at
  // the newest end: a pixel above it, a new message came in below the view and stayed out of sight. So while the view
  // follows the newest (FOLLOW), it is put back at the end whenever the content grows or shrinks, before it is painted.
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const box = inner.current;
    if (box?.dataset.ewTopPad) {
      box.style.paddingTop = '';
      delete box.dataset.ewTopPad;
      delete box.dataset.ewBasePad;
    }
    if (!el || !box || typeof ResizeObserver !== 'function') return;
    heightSeen.current = 0;
    clientHeightSeen.current = 0;
    topSeen.current = el.scrollTop;
    const stick = (entries: ResizeObserverEntry[]) => {
      const prevH = heightSeen.current;
      const prevC = clientHeightSeen.current;
      let liveH = prevH;
      let liveC = prevC;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const sz = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
        if (entry.target === box && sz > 0) liveH = sz;
        else if (entry.target === el && sz > 0) liveC = sz;
      }
      heightSeen.current = liveH;
      clientHeightSeen.current = liveC;
      if (prevC > 0 && liveC !== prevC) liveAnchor.current = null;
      // The offline banner can resize a preview long after the ordinary jump hold has expired.
      if (previewing.current && placedTail.current && !heldByPictures(el)) {
        const row = document.getElementById('m-' + previewing.current);
        if (row) {
          sizeTapGaps(el, row);
          placeMessage(el, row);
          topSeen.current = el.scrollTop;
        }
        return;
      }
      if (jumpHold.current?.active && !heldByPictures(el)) {
        jumpHold.current.adjust();
        return;
      }
      // Fast-path when already pinned at bottom (`scrollTop === 0`): skip forced `el.scrollHeight` read.
      if (!following.current) return;
      const curTop = el.scrollTop;
      if (curTop === 0) {
        topSeen.current = 0;
        return;
      }
      // A run of pictures changing its way holds itself under the finger (PictureSwitch.tsx keepStill).
      const sh = el.scrollHeight;
      const ch = el.clientHeight;
      heightSeen.current = sh;
      clientHeightSeen.current = ch;
      if (prevH > 0 && isAnchored(topSeen.current, curTop, prevH, sh, prevC, ch) && !heldByPictures(el)) {
        el.scrollTop = 0;
        topSeen.current = 0;
      }
    };
    const ro = new ResizeObserver(stick);
    ro.observe(box);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tkey]);
  // A message of your own just sent goes to the newest end, from wherever the view was (Discord does the same). Only
  // one sent from this device: the hub's rows show every device's sends, and one from the phone moves no other view.
  const sent = useRef<{ key: string; seen: Set<string> } | null>(null);
  useLayoutEffect(() => {
    const keys = mine.filter((p) => sentHere.has(p.key)).map((p) => p.key);
    const prev = sent.current;
    if (!prev || prev.key !== tkey) return void (sent.current = { key: tkey, seen: new Set(keys) });
    const grew = keys.some((k) => !prev.seen.has(k));
    prev.seen = new Set(keys);
    const el = scroller.current;
    if (!grew || !el) return;
    cancelJumpGlide.current?.();
    cancelJumpGlide.current = null;
    stopJumpHold();
    following.current = true;
    away.value = false;
    newCount.value = 0;
    if (drawn.current.to !== null) draw(null, null, false);
    if (t?.detached) void toLatest(tkey);
    el.scrollTop = 0;
    topSeen.current = 0;
  });

  // The reversed scroller has already moved the old rows up before paint. Slide that distance
  // on the compositor, leaving scrollTop and the virtualizer's measurements alone. A send takes
  // its space once, when pending, not again when the network echoes it.
  const tailId = all.at(-1)?.id;
  const moved = useRef(false);
  useLayoutEffect(() => {
    const box = inner.current;
    // Only after something moved: getAnimations works out the page's styles and layout, on every switch of chats.
    return () => {
      if (moved.current) box?.getAnimations?.().forEach((a) => a.cancel());
      moved.current = false;
    };
  }, [tkey]);
  const placed = useRef<{ page: typeof t; id?: string; pending: number; at: typeof at } | null>(null);
  const prev = placed.current;
  const same = t && prev?.page === t && !t.detached && end === all.length && phone.peek();
  const send = same && mine.length > prev.pending && sentHere.has(mine[mine.length - 1].key);
  const received = same && tailId && t.liveTail === tailId && prev.id !== tailId && prev.pending === mine.length;
  if (received && following.current) stopJumpHold();
  const canAnimate = () => {
    const el = scroller.current;
    return el && !preview && !placedTail.current && !jumping.current && !document.hidden && !reducedMotion() && el.closest('.rest-open') && Math.abs(el.scrollTop) < FOLLOW;
  };
  // The common live append and send paths only need one measurement after layout.
  const insertions = same && !received && prev.pending === mine.length && prev.at !== at && prev.at.size &&
    inner.current && canAnimate() && captureInsertions(inner.current, prev.at, all, start);
  useLayoutEffect(() => {
    placed.current = { page: t, id: tailId, pending: mine.length, at };
    const box = inner.current;
    if (!prev || (!send && !received && !insertions) || !box?.animate || !canAnimate()) return;
    moved.current = true;
    if (insertions) return insertions();
    const row = send ? box.querySelectorAll<HTMLElement>(':scope > .msg.pending')[mine.length - 1] : document.getElementById('m-' + tailId);
    if (!row || !box.contains(row)) return;
    const old = !send && prev.id ? document.getElementById('m-' + prev.id) : null;
    const rect = row.getBoundingClientRect();
    const distance = old && box.contains(old) ? rect.bottom - old.getBoundingClientRect().bottom : rect.height;
    if (distance <= 0) return;
    // Keep a burst continuous and limit the travel of a large attachment.
    slide(box, Math.min(120, distance));
    fade(row);
  }, [t, at, mine.length]);

  // Count newly arrived messages from others below the view while scrolled up (ignores prepends, edits, glides, and initial load).
  const lastTail = useRef<{ key: string; id?: string }>({ key: tkey });
  useEffect(() => {
    const prev = lastTail.current;
    lastTail.current = { key: tkey, id: tailId };
    if (preview || prev.key !== tkey || !prev.id || !tailId || t?.detached) return;
    const el = scroller.current;
    if (following.current || jumping.current || !el) return;
    if (drawn.current.to === null && Math.abs(el.scrollTop) < 40) return;
    const added = countArrivedAfter(all, prev.id, (m) => !isSelfIdentity(m.authorId));
    if (added > 0) newCount.value += added;
  }, [tkey, tailId, !!t?.detached]);

  const jumpLatest = () => {
    cancelJumpGlide.current?.();
    cancelJumpGlide.current = null;
    stopJumpHold();
    away.value = false;
    newCount.value = 0;
    if (t?.detached) {
      following.current = true;
      jumping.current = false;
      draw(null, null);
      void toLatest(tkey);
      // Off the old message in the address too, so a reload (a new build) does not jump back to it.
      const r = nav.currentRoute();
      if ('msg' in r && r.msg) nav.go({ ...r, msg: undefined }, true);
      return;
    }
    const el = scroller.current;
    if (drawn.current.to !== null) {
      following.current = true;
      jumping.current = false;
      draw(null, null);
      if (el) {
        el.scrollTop = 0;
        topSeen.current = 0;
      }
      return;
    }
    if (!el) return;
    // When TimelineWindow virtualization is active, jump directly so mid-glide spacer measurement never fights smooth scroll.
    if (scrollToVirtual.current) {
      following.current = true;
      jumping.current = false;
      if (drawn.current.from !== null && end - start > WINDOW + STEP) draw(null, null);
      else if (itemCount.current > 0) scrollToVirtual.current(itemCount.current - 1, 'end');
      el.scrollTop = 0;
      topSeen.current = 0;
      onScrollRef.current();
      return;
    }
    if (reducedMotion() || Math.abs(el.scrollTop) < 2) {
      jumping.current = false;
      following.current = true;
      el.scrollTop = 0;
      topSeen.current = 0;
      onScrollRef.current();
      return;
    }
    // A snap followed by native smooth scrolling fires an early scrollend, bringing the button back
    // mid-jump. Ease from the actual position to zero in one pass, even as rows change height.
    const from = el.scrollTop;
    const screens = Math.abs(from) / Math.max(1, el.clientHeight);
    const duration = Math.min(320, 180 + 40 * screens);
    const started = performance.now();
    const input = new AbortController();
    let frame: number;
    following.current = false;
    jumping.current = true;
    const abort = () => {
      cancelAnimationFrame(frame);
      input.abort();
      cancelJumpGlide.current = null;
      jumping.current = false;
    };
    const stop = () => {
      abort();
      onScrollRef.current();
    };
    const step = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - started) / duration));
      el.scrollTop = from * (1 - t * t * (3 - 2 * t));
      if (t < 1) frame = requestAnimationFrame(step);
      else stop();
    };
    cancelJumpGlide.current = abort;
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      el.addEventListener(event, stop, { passive: true, signal: input.signal });
    }
    frame = requestAnimationFrame(step);
  };

  return {
    t, msgs, all, at, start, end, off, locating, preview, showOlderLoading, mine,
    scroller, inner, onScroll, scrollToVirtual, onWindowChange, itemCount, itemIdxByMsgId,
    away, newCount, jumpLatest, actionSlots, flash, refShaded, onUnshade, onQuote, onHead, onTag,
  };
}
