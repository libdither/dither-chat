/**
 * The composer's part of sending with more than words (docs/sending.md), kept out of the composer itself: the reply
 * bar's @ toggle (ping the author or not, remembered per account), the send button's menu (Send silently, Send
 * later…, and the chat's disappearing timer where the network has one: Disappearing.tsx), the line above the box saying what waits to go out here, and the layer the lists open in. The lists and
 * the time picker are a chunk of their own (SendLists.tsx), loaded when first opened.
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { activeScheduled, canReplyQuietly, canSaveOnNetwork, canSendSilently, knowSaved, rememberReplyMentions, replyMentions, scheduled, scheduleSend, stripLine, waitingIn, watchScheduled } from '../sending.ts';
import { db, toast } from '../state.ts';
import { Menu } from './bits.tsx';
import { TimerLines, useTimer } from './Disappearing.tsx';
import { Icon } from './icons.tsx';
import { lazyChunk } from './lazy.ts';

/** Options chosen in the inline Send later / Auto-send shelf (SendLists.tsx). */
export type ScheduleOptions = Pick<P.ScheduleBody, 'dueAt' | 'trigger' | 'repeat' | 'conditions' | 'stopOn' | 'onMiss' | 'confirm' | 'expiresAt'>;

/** Primary composer action published by the open ScheduleShelf so Enter and Send schedule instead of sending now. */
export interface ShelfAction {
  icon: string;
  label: string;
  disabled: boolean;
  submit: () => void;
}

/** What the lists' layer shows: a simple time picker (Remind me), the list of what waits, or what you saved on the network. */
export type SendPanel =
  | { kind: 'later'; title: string; onPick: (dueAt: number) => void; initial?: number }
  | { kind: 'scheduled'; conversationId?: string }
  | { kind: 'saved' };
export const sendPanel = signal<SendPanel | null>(null);

const listsChunk = lazyChunk(() => import('./SendLists.tsx'));

/** Mounted once beside the app's other layers (App.tsx). */
export function SendingLayer() {
  const p = sendPanel.value;
  const { mod: m } = listsChunk.use(!!p);
  if (!p || !m) return null;
  return <m.SendPanelView panel={p} onClose={() => (sendPanel.value = null)} />;
}

interface ExtrasInput {
  conv: P.ConversationView | undefined;
  sender: P.AccountView | undefined;
  reply: P.MessageView | null;
  /** The composer has something it could send now, and nothing stops it. */
  canSend: boolean;
  /** Editing a message, or the conversation cannot be written in: none of this applies. */
  blocked: boolean;
  /** What the composer holds, its files uploaded (their upload ids): for Send later. */
  draft: () => Promise<{ body: string; attachments: string[] } | null>;
  /** It was taken (scheduled): the composer empties as after a send. */
  done: () => void;
}

/** The composer's additions, and the options its send carries. */
export function useSendExtras(o: ExtrasInput) {
  const accountId = o.sender?.id;
  const [silent, setSilent] = useState(false);
  const [mention, setMention] = useState(() => replyMentions(accountId));
  const [shelfOpen, setShelfOpen] = useState(false);
  const [shelfAction, setShelfAction] = useState<Omit<ShelfAction, 'submit'> | null>(null);
  const shelfSubmitRef = useRef<(() => void) | null>(null);
  const { mod } = listsChunk.use(shelfOpen);
  const timer = useTimer(o.conv, accountId);
  useEffect(() => setMention(replyMentions(accountId)), [accountId]);
  useEffect(() => {
    setSilent(false);
    setShelfOpen(false);
  }, [o.conv?.id]);
  useEffect(() => {
    if (o.blocked) setShelfOpen(false);
  }, [o.blocked]);
  useEffect(() => {
    if (!shelfOpen) {
      shelfSubmitRef.current = null;
      setShelfAction(null);
    }
  }, [shelfOpen]);
  useEffect(watchScheduled, []);
  // The message menu says Save or Remove from what the hub last heard: read it once, where it can mean anything.
  useEffect(() => {
    if (o.conv && (o.conv.vantages ?? []).some((v) => canSaveOnNetwork(db.accounts.get(v.accountId)))) void knowSaved();
  }, [o.conv?.id]);
  const quiet = canSendSilently(o.sender);
  const pingable = !!o.reply && canReplyQuietly(o.sender);
  const opts = { ...(silent && quiet ? { silent: true } : {}), ...(pingable && !mention ? { mentionReplied: false } : {}) };

  const toggleMention = () => {
    const next = !mention;
    setMention(next);
    rememberReplyMentions(accountId, next);
  };
  const replyToggle = pingable ? (
    <button
      class={`reply-mention ${mention ? 'on' : ''}`}
      data-track="reply ping"
      aria-pressed={mention}
      title={mention ? 'They are pinged: click to reply without pinging' : 'They are not pinged: click to ping them'}
      onClick={toggleMention}
    >
      <Icon name="at" size={12} />
      {mention ? 'On' : 'Off'}
    </button>
  ) : null;

  const submitSchedule = async (spec: ScheduleOptions) => {
    const conv = o.conv;
    const sender = o.sender;
    if (!conv || !sender) return false;
    let d: { body: string; attachments: string[] } | null;
    try {
      d = await o.draft();
    } catch (e) {
      toast({ kind: 'error', title: 'A file did not upload', body: `${(e as Error)?.message ?? e}. Try it again or remove it.` });
      return false;
    }
    if (!d) return false;
    const v = await scheduleSend({
      conversationId: conv.id,
      accountId: sender.id,
      body: d.body,
      ...(d.attachments.length ? { attachments: d.attachments } : {}),
      ...(o.reply ? { replyTo: o.reply.id } : {}),
      ...opts,
      ...spec,
    });
    if (v) {
      setSilent(false);
      setShelfOpen(false);
      o.done();
      return true;
    }
    return false;
  };

  const activeCount = activeScheduled(scheduled.value).length;
  // The send menu, opened by `trigger`'s button: a computer's arrow beside send (`button`), a phone's send button held.
  const menu = (trigger: (toggle: () => void) => ComponentChildren) => (
    <Menu up align="right" trigger={trigger}>
      {(close) => (
        <div class="level-menu">
          {quiet && (
            <button
              class={`menu-item ${silent ? 'on' : ''}`}
              data-track="send silently"
              onClick={() => {
                setSilent(!silent);
                close();
              }}
            >
              <Icon name="bellOff" size={14} /> {silent ? 'Silently: on (nobody is notified)' : 'Send silently'}
            </button>
          )}
          <button
            class={`menu-item ${shelfOpen ? 'on' : ''}`}
            data-track="send later"
            onClick={() => {
              close();
              setShelfOpen((v) => !v);
            }}
          >
            <Icon name="clock" size={14} /> {shelfOpen ? 'Close schedule shelf' : 'Send later / auto…'}
          </button>
          {activeCount > 0 && (
            <button
              class="menu-item"
              data-track="scheduled list"
              onClick={() => {
                close();
                sendPanel.value = { kind: 'scheduled', conversationId: o.conv?.id };
              }}
            >
              <Icon name="repeat" size={14} /> Scheduled & auto-sends ({activeCount})
            </button>
          )}
          {timer && <TimerLines timer={timer} close={close} />}
        </div>
      )}
    </Menu>
  );
  const on = !!o.conv && !o.blocked;
  const bindShelfAction = (a: ShelfAction | null) => {
    shelfSubmitRef.current = a?.submit ?? null;
    setShelfAction((prev) => {
      if (!a) return prev ? null : prev;
      if (prev && prev.icon === a.icon && prev.label === a.label && prev.disabled === a.disabled) return prev;
      return { icon: a.icon, label: a.label, disabled: a.disabled };
    });
  };
  const shelf =
    on && shelfOpen && mod ? (
      <mod.ScheduleShelf
        conversationId={o.conv!.id}
        canSend={o.canSend}
        silent={silent && quiet}
        noPing={pingable && !mention}
        onSchedule={submitSchedule}
        onAction={bindShelfAction}
        onClose={() => setShelfOpen(false)}
      />
    ) : null;
  const button =
    on &&
    menu((toggle) => (
      <button class={`icon-btn send-more ${silent || shelfOpen ? 'on' : ''}`} data-track="send options" onClick={toggle} title={silent ? 'Sends silently' : 'More ways to send'} aria-label="More ways to send">
        <Icon name={silent ? 'bellOff' : 'chevronUp'} size={14} />
      </button>
    ));

  return {
    /** Goes with the send (state.ts send). */
    opts,
    /** A message went: silent is for one message, as Discord's @silent is. */
    sent: () => setSilent(false),
    replyToggle,
    shelf,
    shelfOpen: on && shelfOpen,
    shelfAction: on && shelfOpen ? shelfAction : null,
    submitShelf: () => shelfSubmitRef.current?.(),
    button,
    menu: on ? menu : null,
    /** The next message goes silently: a phone's send button shows it. */
    silent: silent && quiet,
    /** The chat's disappearing timer when one is on (seconds): send shows a clock. */
    timer: timer?.value || 0,
  };
}

/** One line above the box: what waits to go out here, and when the first does. */
export function ScheduledStrip({ conversationId }: { conversationId: string }) {
  const here = waitingIn(scheduled.value, conversationId);
  if (!here.length) return null;
  const first = here[0];
  const trouble = here.find((x) => x.state === 'held' || x.state === 'failed');
  const icon = trouble
    ? 'alert'
    : here.length === 1 && first.state === 'paused'
      ? 'pause'
      : here.length === 1 && first.trigger && first.trigger.kind !== 'time'
        ? 'zap'
        : here.length === 1 && first.repeat
          ? 'repeat'
          : 'clock';
  return (
    <button class={`scheduled-strip ${trouble ? 'trouble' : ''}`} data-track="scheduled here" onClick={() => (sendPanel.value = { kind: 'scheduled', conversationId })}>
      <Icon name={icon} size={13} />
      {stripLine(here, Date.now())}
      <span class="scheduled-strip-view">View</span>
    </button>
  );
}
