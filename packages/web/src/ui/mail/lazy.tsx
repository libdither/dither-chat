/**
 * Mail's screens (its lists, bodies, compose and filing) are a chunk of their own, loaded at idle or the first time a
 * chat draws mail, as the people graph is (GraphPane.tsx): the chat app's first load does not carry them (docs/perf.md).
 */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { db, mailRev } from '../../state.ts';
import type { MenuEntry } from '../ContextMenu.tsx';
import { Loading } from '../Loader.tsx';
import { composePlace, type MailSlot } from '../../mail/place.ts';

type Screens = typeof import('./screens.ts');
let screens: Screens | null = null;
let loading: Promise<Screens> | null = null;

/** Starts loading them (the rail calls it when the pointer comes near). */
export function preloadMail(): Promise<Screens> {
  return (loading ??= import('./screens.ts').then(
    (m) => (screens = m),
    (e) => {
      loading = null;
      throw e;
    },
  ));
}

function useScreens(): { m: Screens | null; failed: boolean } {
  const [m, setM] = useState(screens);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!m) preloadMail().then(setM, () => setFailed(true));
  }, []);
  return { m, failed };
}

export function MailSidebarLazy(p: { list: string; active?: string }) {
  const { m } = useScreens();
  return m ? (
    <m.MailSidebar {...p} />
  ) : (
    <Loading />
  );
}

/** A thread's filing in its chat's header (ChatMail.tsx), once mail's chunk is here. */
export function MailThreadActionsLazy(p: { threadId: string }) {
  const { m } = useScreens();
  return m ? <m.MailThreadActions {...p} /> : null;
}

/** In a mail thread's header: "No-reply address" under the subject, or Unsubscribe with its buttons (Sender.tsx). */
export function MailSenderLazy(p: { threadId: string; part: 'tag' | 'button' }) {
  const { m } = useScreens();
  return m ? <m.MailSender {...p} /> : null;
}

/** A mail message's star, tier and its thread's filing for its menu: none until mail's chunk is here (it loads at idle). */
export const mailMessageExtras = (msg: P.MessageView): MenuEntry[] => screens?.mailMessageItems(msg) ?? [];

/** A thread's Archive and Star from a chat (ChatMail.tsx threadFiling): none until mail's chunk is here. */
export const mailThreadFiling = (threadId: string, long: boolean): MenuEntry[] => screens?.threadFiling(threadId, long) ?? [];

/** A mail message in a chat, opened up (ChatMail.tsx): its quote, the mail as sent (`cap`: framed in place, its height capped), or its files. */
export function ChatMailBodyLazy(p: { m: P.MessageView; show: 'words' | 'quote' | 'sent' | 'files' | 'pictures'; words?: (text: string, quoted: boolean, blocks?: P.MailBlock[], foot?: number) => preact.JSX.Element; cap?: boolean }) {
  const { m, failed } = useScreens();
  if (m) return <m.ChatMailBody {...p} />;
  return failed || p.show === 'files' || p.show === 'pictures' ? null : <Loading inline label="Loading the mail…" />;
}

/** A mail's held pictures, loaded from its words (ChatMail.tsx loadMailPictures). */
export async function loadMailPictures(messageId: string) {
  const m = await preloadMail();
  return m.loadMailPictures(messageId);
}

/** What a chat box writes, sent as mail (mail/chatsend.ts), once Mail's chunk is here. */
export async function sendMailFromChat(o: Parameters<typeof import('../../mail/chatsend.ts').sendFromChat>[0]) {
  const m = await preloadMail();
  return m.sendFromChat(o);
}

/** Settings → Indexing → Mail (MailKeep.tsx), in Mail's chunk: loaded there only when the hub has mail accounts. */
export function MailKeepLazy() {
  mailRev.value;
  const want = db.mail.access.state === 'granted' && db.mail.accounts.size > 0;
  const [m, setM] = useState(screens);
  useEffect(() => {
    if (want && !m) preloadMail().then(setM, () => {});
  }, [want]);
  return want && m ? <m.MailKeepSection /> : null;
}

// ------------------------------------------------------------------ the composer (slice 5)

/** What the composer opens on: a reply, reply all or forward of a message, a new message, or a draft. */
export interface ComposeOpen {
  kind: P.MailComposeKind;
  messageId?: string;
  threadId?: string;
  accountId?: string;
  draftKey?: string;
  /** A draft in hand (Undo gives it back), shown at once. */
  draft?: P.MailDraft;
  /**
   * Drawn in a chat, in its box's place, not floating (docs/mail.md "The full editor in a chat"): the chat whose box
   * it takes, a thread's or a person's email route. A computer only: a phone's composer is a page of its own.
   */
  inPlace?: string;
  /** The chat it was popped out of, so it can go back in while that chat is open. */
  home?: string;
  /** Each opening is new, so the same thread can be answered twice. */
  seq: number;
}

/** The composer that is open; null when none (Composer.tsx). */
export const mailCompose = signal<ComposeOpen | null>(null);
/**
 * The mail chat whose box is on screen on a computer (Timeline.tsx MailBox), and whether it shows a thread: an answer
 * on one of its threads opens the full editor there, in the box's place.
 */
export const mailSlot = signal<MailSlot | null>(null);
let composeSeq = 0;
/** `floating`: in a window of its own, even when its thread's chat is open (mail/place.ts). */
export function openCompose({ floating, ...o }: Omit<ComposeOpen, 'seq'> & { floating?: boolean }) {
  const inPlace = composePlace(o, mailSlot.value, floating);
  const { inPlace: _, ...rest } = o;
  mailCompose.value = { ...rest, ...(inPlace ? { inPlace } : {}), seq: ++composeSeq };
  void preloadMail();
}

/** The composer in a chat, in its box's place (Composer.tsx InPlaceComposer), once Mail's chunk is here. */
export function InPlaceComposerLazy({ open }: { open: ComposeOpen }) {
  const { m, failed } = useScreens();
  if (m) return <m.InPlaceComposer key={open.seq} open={open} />;
  return failed ? null : <Loading inline label="Opening the editor…" />;
}

/** "Draft" over a mail chat's box (Composer.tsx DraftPill): nothing until Mail's chunk is here. */
export function MailDraftPillLazy(p: { place: string; threads: string[]; address?: string; Draw: (p: { title: string; onClick: () => void }) => preact.JSX.Element }) {
  const { m } = useScreens();
  return m ? <m.DraftPill {...p} /> : null;
}

/** What a chat box holds, opened in the full editor in its place (mail/chatsend.ts editFromChat). */
export async function editMailFromChat(o: Parameters<typeof import('../../mail/chatsend.ts').editFromChat>[0]) {
  const m = await preloadMail();
  return m.editFromChat(o);
}

/** A draft thrown away, its Undo in the strip until `until` (Composer.tsx discardLater). */
export interface MailDiscarded {
  key: string;
  kind: P.MailComposeKind;
  threadId?: string;
  subject: string;
  until: number;
}
export const mailDiscarded = signal<MailDiscarded[]>([]);

/** Something of the outbox to show: a send held for Undo, on its way, or failed. */
const outboxShows = () => [...db.mail.outbox.values()].some((o) => o.state !== 'sent' || (o.createdAt ?? 0) > Date.now() - 60_000);

/** The composer and the outbox's strip, over everything; loaded with Mail's screens when first needed. */
export function MailComposerLazy() {
  mailRev.value;
  const want = !!mailCompose.value || outboxShows() || mailDiscarded.value.length > 0;
  const [m, setM] = useState(screens);
  useEffect(() => {
    if (want && !m) preloadMail().then(setM, () => {});
  }, [want]);
  return want && m ? <m.ComposerLayer /> : null;
}
