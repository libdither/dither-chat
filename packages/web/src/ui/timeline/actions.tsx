import type * as P from '@dither-chat/protocol';
import { createContext } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { nextToolbarIndex } from '../../menuKeys.ts';
import { touchOnly } from '../../phone.ts';
import { canDelete, canEdit, deleteMessage, isSelfIdentity, startEditing } from '../../state.ts';
import { forwarding } from '../forwardState.ts';
import { Icon } from '../icons.tsx';
import { openCompose } from '../mail/lazy.tsx';
import { mailMessageMenu } from '../MailChat.tsx';
import { tierHeading, tierIcon, tierName, TriageWhy } from '../Marks.tsx';
import { messageMenuLazy } from '../menusLazy.ts';
import { openMenu, type MenuSpec } from '../menuState.tsx';
import { MessageBell } from '../MessageBell.tsx';
import { HoverReactions } from '../Reactions.tsx';

/** Keep the hover details button for decisions without a feedback picker. */
function TriageNote({ m }: { m: P.MessageView }) {
  const t = m.triage;
  if (!t) return null;
  if (!m.mail && t.decision !== 'silent' && !isSelfIdentity(m.authorId)) return null;
  const label = t.delivered === false && t.decision !== 'drop' && t.decision !== 'silent' ? tierHeading(t) : tierName(t.decision);
  const spec = (): MenuSpec => ({
    label: 'Notification',
    items: [{ kind: 'row', render: (close) => <TriageWhy m={m} marks={!isSelfIdentity(m.authorId)} onDone={close} /> }],
  });
  return (
    <button
      class="icon-btn small"
      data-track="triage note"
      title={`${label}: why, and say if it was wrong`}
      aria-label={`Notification: ${label}`}
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openMenu({ x: r.right - 340, y: r.bottom + 4 }, spec(), e.currentTarget);
      }}
    >
      <Icon name={tierIcon(t.decision)} size={14} />
    </button>
  );
}

/**
 * Per-message O(1) slot manager for `.msg-actions` so only the single hovered or focused message mounts
 * the action toolbar (saving ~35 DOM nodes + HoverReactions + 6-7 Icons per visible message).
 */
type ActionSlots = {
  map: Map<string, (on: boolean) => void>;
  resync: (target: EventTarget | null) => void;
};
export const MsgActionsSlotContext = createContext<ActionSlots | null>(null);

// redraws: subscribes only to its own local hover/focus toggle; message/prop changes come from memoized MessageItem.
export function MsgActionsSlot({
  m,
  bell,
  mail,
  saving,
  deleting,
  reply,
  onReply,
  onQuote,
  referenced,
  onUnshade,
}: {
  m: P.MessageView;
  bell?: P.NotifyTier;
  mail: P.MessageView['mail'];
  saving?: boolean;
  deleting?: boolean;
  reply: () => void;
  onReply: (m: P.MessageView) => void;
  onQuote: (id: string) => void;
  referenced?: boolean;
  onUnshade?: (id: string) => void;
}) {
  const slotCtx = useContext(MsgActionsSlotContext);
  const [shown, setShown] = useState(!slotCtx);
  // The picker lives in a portal. Keep its trigger mounted and in place while open, and hold briefly after picking outside the bar.
  const [picking, setPicking] = useState(false);
  const [stickyRect, setStickyRect] = useState<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const onBellOpenChange = useCallback((open: boolean, closedRect?: { left: number; top: number; right: number; bottom: number }) => {
    setPicking(open);
    setStickyRect(open ? null : (closedRect ?? null));
  }, []);
  useLayoutEffect(() => {
    if (!slotCtx) return;
    slotCtx.map.set(m.id, setShown);
    return () => {
      if (slotCtx.map.get(m.id) === setShown) slotCtx.map.delete(m.id);
    };
  }, [slotCtx, m.id]);
  useLayoutEffect(() => {
    if (shown && barRef.current) syncActionBar(barRef.current);
  }, [shown]);
  useEffect(() => {
    if (!stickyRect) return;
    const pad = 12;
    const release = (target: EventTarget | null) => {
      setStickyRect(null);
      slotCtx?.resync(target);
    };
    const inRect = (r: { left: number; top: number; right: number; bottom: number }, x: number, y: number, p = 0) =>
      x >= r.left - p && x <= r.right + p && y >= r.top - p && y <= r.bottom + p;
    const onMove = (e: PointerEvent) => {
      const bar = barRef.current;
      const msg = bar?.closest<HTMLElement>('.msg');
      if ((bar && inRect(bar.getBoundingClientRect(), e.clientX, e.clientY)) || (msg && inRect(msg.getBoundingClientRect(), e.clientX, e.clientY))) {
        release(e.target);
        return;
      }
      if (!inRect(stickyRect, e.clientX, e.clientY, pad)) release(e.target);
    };
    const onDown = (e: PointerEvent) => {
      if (barRef.current && e.target instanceof Node && barRef.current.contains(e.target)) return;
      release(e.target);
    };
    const onGone = () => release(null);
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('scroll', onGone, true);
    window.addEventListener('blur', onGone);
    return () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('scroll', onGone, true);
      window.removeEventListener('blur', onGone);
    };
  }, [stickyRect, slotCtx]);
  const held = picking || !!stickyRect;
  if (!shown && !held) return null;
  return (
    <div ref={barRef} class={held ? 'msg-actions picking' : 'msg-actions'} role="toolbar" aria-label="Message actions" data-track-area="message">
      {!mail && <HoverReactions m={m} />}
      {canEdit(m) && (
        <button class="icon-btn small" data-track="edit" data-key="E" title="Edit" aria-label="Edit" disabled={saving || deleting} onClick={() => startEditing(m)}>
          <Icon name="pencil" size={14} />
        </button>
      )}
      {canDelete(m) && (
        <button class="icon-btn small" data-track="delete" data-key="D" title="Delete (Shift+click to force)" aria-label="Delete" disabled={deleting} onClick={(e) => deleteMessage(m, e.shiftKey)}>
          <Icon name="trash" size={14} />
        </button>
      )}
      <button class="icon-btn small" data-track="reply" data-key="R" title="Reply" aria-label="Reply" onClick={() => onReply(m)}>
        <Icon name="reply" size={15} />
      </button>
      {!m.deleted && m.kind !== 'encrypted' && (
        <button class="icon-btn small" data-track="forward" data-key="F" title="Forward" aria-label="Forward" onClick={() => (mail ? openCompose({ kind: 'forward', messageId: m.id, threadId: mail.threadId, accountId: mail.accountId }) : (forwarding.value = m))}>
          <Icon name="forward" size={15} />
        </button>
      )}
      <button
        class="icon-btn small"
        data-track="more"
        data-key="`"
        title="More"
        aria-label="More"
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          openMenu({ x: r.left, y: r.bottom + 4 }, mail ? mailMessageMenu(m, reply) : messageMenuLazy(m, reply, onQuote), e.currentTarget);
        }}
      >
        <Icon name="more" size={15} />
      </button>
      {bell ? <MessageBell m={m} tier={bell} compact onOpenChange={onBellOpenChange} /> : <TriageNote m={m} />}
      {referenced && onUnshade && (
        <button
          class="icon-btn small"
          data-track="unshade message"
          title="Unshade"
          aria-label="Unshade"
          onClick={() => onUnshade(m.id)}
        >
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  );
}

function actionBarOf(msg: HTMLElement): HTMLElement | null {
  for (let c = msg.firstElementChild; c; c = c.nextElementSibling) {
    if (c instanceof HTMLElement && c.classList.contains('msg-actions')) return c;
  }
  return null;
}

function actionButtons(bar: HTMLElement): HTMLButtonElement[] {
  return [...bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter((b) => !b.hidden);
}

/** Keeps a single tab stop inside `.msg-actions` (`role="toolbar"`), with ArrowLeft/Right/Home/End moving across buttons. */
function syncActionBar(bar: HTMLElement, active?: HTMLElement | null) {
  const btns = actionButtons(bar);
  if (!btns.length) return;
  const pick =
    (active && btns.includes(active as HTMLButtonElement) ? active : null) ??
    btns.find((b) => b.getAttribute('tabindex') === '0') ??
    btns[0];
  for (const b of btns) b.tabIndex = b === pick ? 0 : -1;
}

/** One set of pointer and keyboard listeners for all visible message rows. */
export function useMessageActions(scroller: { current: HTMLElement | null }) {
  const activeMsg = useRef<HTMLElement | null>(null);
  const syncRoving = () => {
    const el = scroller.current;
    if (!el || touchOnly.value) return;
    const cur = activeMsg.current;
    if (cur && el.contains(cur) && cur.getAttribute('tabindex') === '0') return;
    const rows = el.querySelectorAll<HTMLElement>('.msg[id^="m-"][tabindex]');
    const last = rows[rows.length - 1] ?? null;
    if (!last) return;
    if (cur && cur !== last) cur.tabIndex = -1;
    last.tabIndex = 0;
    activeMsg.current = last;
  };
  useLayoutEffect(syncRoving);
  const hoveredActionId = useRef<string | null>(null);
  const focusedActionId = useRef<string | null>(null);
  const syncActionSlots = (nextHover: string | null, nextFocus: string | null) => {
    const prevHover = hoveredActionId.current;
    const prevFocus = focusedActionId.current;
    if (prevHover === nextHover && prevFocus === nextFocus) return;
    hoveredActionId.current = nextHover;
    focusedActionId.current = nextFocus;
    const slots = actionSlots.current.map;
    if (prevHover && prevHover !== nextHover && prevHover !== nextFocus) slots.get(prevHover)?.(false);
    if (prevFocus && prevFocus !== nextHover && prevFocus !== nextFocus && prevFocus !== prevHover) slots.get(prevFocus)?.(false);
    if (nextHover && nextHover !== prevHover && nextHover !== prevFocus) slots.get(nextHover)?.(true);
    if (nextFocus && nextFocus !== prevHover && nextFocus !== prevFocus && nextFocus !== nextHover) slots.get(nextFocus)?.(true);
  };
  const actionSlots = useRef<ActionSlots>({
    map: new Map(),
    resync: (target) => {
      const el = scroller.current;
      if (!el || touchOnly.value) return;
      const msg = target instanceof Element ? target.closest<HTMLElement>('.msg[id^="m-"]') : null;
      syncActionSlots(msg && el.contains(msg) ? msg.id.slice(2) : null, focusedActionId.current);
    },
  });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onOver = (e: Event) => {
      if (touchOnly.value) return;
      if (el.querySelector('.msg-actions.picking')) return;
      // Use Element (not HTMLElement) so hovering an <svg>/<path> icon inside .msg-actions stays inside the message.
      const target = e.target instanceof Element ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[id^="m-"]');
      const nextId = msg ? msg.id.slice(2) : null;
      if (nextId !== hoveredActionId.current) {
        if (!nextId && el.querySelector('.quick-reacts.dragging')) return;
        syncActionSlots(nextId, focusedActionId.current);
      }
    };
    const onLeave = () => {
      if (el.querySelector('.quick-reacts.dragging, .msg-actions.picking')) return;
      syncActionSlots(null, focusedActionId.current);
    };
    const onFocusIn = (e: FocusEvent) => {
      if (touchOnly.value) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[id^="m-"][tabindex]');
      if (!msg) return;
      if (activeMsg.current && activeMsg.current !== msg) {
        activeMsg.current.tabIndex = -1;
        delete activeMsg.current.dataset.msgFocus;
      }
      msg.tabIndex = 0;
      msg.dataset.msgFocus = '';
      activeMsg.current = msg;
      syncActionSlots(hoveredActionId.current, msg.id.slice(2));
      const bar = actionBarOf(msg);
      if (bar) syncActionBar(bar, bar.contains(target) ? target : null);
    };
    const onFocusOut = (e: FocusEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const msg = target?.closest<HTMLElement>('.msg[data-msg-focus]');
      if (!msg) return;
      const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (next && msg.contains(next)) return;
      delete msg.dataset.msgFocus;
      if (focusedActionId.current === msg.id.slice(2)) syncActionSlots(hoveredActionId.current, null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (touchOnly.value || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) return;
      const bar = target.closest<HTMLElement>('.msg-actions');
      if (bar) {
        const btns = actionButtons(bar);
        const next = nextToolbarIndex(e.key, btns.indexOf(target as HTMLButtonElement), btns.length);
        if (next === null) return;
        e.preventDefault();
        e.stopPropagation();
        syncActionBar(bar, btns[next]);
        btns[next].focus();
        return;
      }
      if (!e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && target.matches('.msg[id^="m-"][tabindex]')) {
        const rows = [...el.querySelectorAll<HTMLElement>('.msg[id^="m-"][tabindex]')];
        const i = rows.indexOf(target);
        const nextIdx = e.key === 'ArrowUp' ? i - 1 : i + 1;
        if (nextIdx >= 0 && nextIdx < rows.length) {
          e.preventDefault();
          rows[nextIdx].focus();
          rows[nextIdx].scrollIntoView({ block: 'nearest' });
        }
      }
    };
    el.addEventListener('pointerover', onOver);
    el.addEventListener('pointermove', onOver);
    el.addEventListener('mouseover', onOver);
    el.addEventListener('mousemove', onOver);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('mouseleave', onLeave);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    el.addEventListener('keydown', onKeyDown);
    return () => {
      el.removeEventListener('pointerover', onOver);
      el.removeEventListener('pointermove', onOver);
      el.removeEventListener('mouseover', onOver);
      el.removeEventListener('mousemove', onOver);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('mouseleave', onLeave);
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
      el.removeEventListener('keydown', onKeyDown);
      hoveredActionId.current = null;
      focusedActionId.current = null;
    };
  }, []);
  return { actionSlots, syncRoving };
}
