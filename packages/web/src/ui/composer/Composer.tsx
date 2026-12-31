import { durationLabel, formatLimitMb, linkPreviewMode } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { useInteraction, queuedAction, type Destination } from './interaction.ts';
import type { AccountId, ConversationId, MessageId } from '../ids.ts';
import { useMutation, useSubscription } from '../lifetime.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { android, onNativeCamera } from '../../android.ts';
import { claimSend } from '../../apps.ts';
import { CAPTURE_ACCEPT, MEDIA_ACCEPT, opensSendScreen } from '../../camera.ts';
import { countKey } from '../../clicklog.ts';
import { latestEditableMessage } from '../../composerDrafts.ts';
import { captureFile } from '../../device.ts';
import { loadEmoji } from '../../emoji.ts';
import { attachmentLimitFor, composerSender, netName, plainBody, sendingAccounts } from '../../model.ts';
import { coarsePointer, closePanel, layerCount, openPanel, panelOpen, panelThere, phone } from '../../phone.ts';
import { pollMaker } from '../../polls.ts';
import { accountsRev, canEdit, convRev, db, editing, editMessage, identitiesRev, savingEdits, deletingIds, send, spacesRev, timelineKey, timelines, toast } from '../../state.ts';
import { composerDone, composerTyped } from '../../typing.ts';
import { SlashCommandsLazy } from '../apps/lazy.tsx';
import { CameraView, SendScreen } from '../Attach.tsx';
import { Menu } from '../bits.tsx';
import { useChipBox } from '../ChipBox.tsx';
import { AttachedFiles, sendFileOf, useAttached } from '../ComposerFiles.tsx';
import { GifPicker, gifSend, mediaOffer, preloadStickers, StickerPicker, ViewOnceChip, VoiceButton } from '../ComposerMedia.tsx';
import type { GifPick } from '../ComposerMediaParts.tsx';
import { EmojiComplete, insertAtCaret } from '../EmojiComplete.tsx';
import { Icon } from '../icons.tsx';
import { lazyChunk } from '../lazy.ts';
import { DitherOrb } from '../Loader.tsx';
import { useLongPress } from '../longpress.ts';
import { MentionComplete } from '../MentionComplete.tsx';
import type { PanelTab } from '../panel/Panel.tsx';
import { PollMakerLazy } from '../PollLazy.tsx';
import { InsertPicker } from '../Reactions.tsx';
import { ScheduledStrip, useSendExtras } from '../SendExtras.tsx';
import { revealMessage } from '../timeline/jumps.ts';
import { useComposerDraft } from './draft.ts';
import { usePaneDrop } from './DropPane.tsx';
import { useLinkPreview } from './LinkPreview.tsx';
import { ReplyBanner } from './reply.tsx';

// The phone's + panel is a chunk of its own, loaded at the first press of + (ui/panel/Panel.tsx).
const panels = lazyChunk(() => import('../panel/Panel.tsx'));
const nativeCam = lazyChunk(() => import('../NativeCamera.tsx'));

export function Composer({ targets, placeholder, reply, clearReply, disabledReason, routed, draft, post, also, full, timeline, draftFlush }: {
  targets: { convId: string; accountId?: string; newTopic?: string };
  /** The other chats shown above the box (a person's routes, a stream's threads): Edit on a held send of one of them puts its text here. */
  also?: string[];
  /** Timeline key holding the messages shown above the box, for ArrowUp quick-edit and live reply snippets. */
  timeline?: string;
  placeholder: string;
  /** Where the half-written message is kept, when not by its conversation: a stream's, whichever thread it goes to. */
  draft?: string;
  /** Sends a new topic's first message instead (StreamPane): false when it did not go, and the text comes back. */
  post?: (body: string, attachments: string[]) => Promise<boolean>;
  /** Prepare a mail editor. Opening it replaces the box on desktop. */
  full?: (body: string) => Promise<{ open: () => void; moved: boolean }>;
  /** A person page: the line over the box says where the message goes (ui/Pairs.tsx), so the placeholder is just "Message". */
  routed?: boolean;
  /** Switching the send route can keep focus, so blur may not flush the last keystroke. */
  draftFlush?: { current: (() => void) | null };
  reply: P.MessageView | null;
  clearReply: () => void;
  disabledReason?: string | null;
}) {
  accountsRev.value; // which accounts are connected, and what they can send
  spacesRev.value; // space upload limits and parent chain for attachmentLimitFor
  identitiesRev.value; // reply banner author name and self-identity check
  convRev(targets.convId).value;
  const conv = db.conversations.get(targets.convId);
  if (conv?.parentId) convRev(conv.parentId).value;
  const sender = composerSender(sendingAccounts(conv), targets.accountId);
  const canAttach = !!conv && !!sender?.capabilities.includes('sendMedia') && !(conv.network === 'matrix' && conv.encrypted && !sender.capabilities.includes('e2ee'));
  // Each uploads as it is attached; one that cannot be sent stays in the row with the reason (ComposerFiles.tsx).
  // A stream's box (draft) stays one box whichever thread its chip says: what is attached and open stays with it.
  const place = draft ?? targets.convId;
  const attLimit = attachmentLimitFor(conv, sender);
  const unsupportedAttach =
    !canAttach && conv
      ? conv.network === 'matrix' && conv.encrypted
        ? 'Set up encryption on the account’s page to send files here'
        : `Cannot send files on ${netName(conv.network)} here`
      : null;
  const att = useAttached(conv?.network, place, attLimit, { conversationId: targets.convId, accountId: sender?.id }, unsupportedAttach);
  const picker = useRef<HTMLInputElement>(null);
  // A phone's attaching: the + panel in the keyboard's place (ui/panel/), the camera and the send screen
  // (ui/Attach.tsx), and the system pickers' inputs.
  const onPhone = phone.value;
  const photos = useRef<HTMLInputElement>(null);
  const capture = useRef<HTMLInputElement>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>('photos');
  const [panelMod, setPanelMod] = useState(panels.current());
  const [camMod, setCamMod] = useState(nativeCam.current());
  const panelUp = onPhone && !!panelMod && panelThere.value;
  const useNativeCam = !!android?.hasCamera();
  const { life, surface, show } = useInteraction(place);
  const stickerAt = surface.kind === 'sticker' && surface.anchor;
  const gifAt = surface.kind === 'gif' && surface.anchor;
  const emojiAt = surface.kind === 'emoji' && surface.anchor;
  const target: Destination = {
    convId: targets.convId as ConversationId,
    accountId: sender?.id as AccountId | undefined,
    replyTo: reply?.id as MessageId | undefined,
    newTopic: targets.newTopic,
  };
  // Stickers, recording and view-once, where the sending account has them (ComposerMedia.tsx).
  const offer = mediaOffer(sender, canAttach);
  const [viewOnce, setViewOnce] = useState(false);
  // If the route changes while a file is fitting, keep the draft and require another press of Send.
  const [queuedFor, setQueuedFor] = useState<Destination | null>(null);
  const queuedSend = queuedFor !== null;
  const addFiles = async (list: File[]) => {
    if (!list.length || !conv) return [];
    if (!canAttach) return (toast({ kind: 'error', title: 'Cannot send files here', body: conv.encrypted ? 'Set up encryption on the account\'s page to send files in encrypted Matrix rooms.' : `${netName(conv.network)} is not set up to send files.` }), []);
    return att.add(list);
  };
  /** Photos and videos, picked or taken on a phone, go to the send screen; other files to the row. */
  const addMedia = async (list: File[]) => {
    await addFiles(list);
    if (onPhone && canAttach && opensSendScreen(list)) show({ kind: 'review' });
  };
  useLayoutEffect(() => {
    closePanel(true);
    setViewOnce(false);
    setQueuedFor(null);
  }, [place]);
  const files = att.sendable;
  const previewMode = sender && !post ? linkPreviewMode(sender.network, sender.capabilities) : null;
  const {
    posting, postDraft, flushDraft, text, textNow, curText, type, clearText,
    ta, taEl, taRef, edit, cancelEdit, link, dismissed, dismissPreview,
  } = useComposerDraft({
    convId: targets.convId, draft, draftFlush, also, disabledReason, reply, queuedSend, canAttach, addFiles,
    previewNetwork: previewMode ? sender?.network : undefined,
    onEdit: () => {
      show({ kind: 'closed' });
      setQueuedFor(null);
      closePanel(true);
    },
  });
  const previewUrl = !disabledReason && !(previewMode === 'attach' && att.files.length) && surface.kind !== 'poll' && link !== dismissed ? link : null;
  const preview = useLinkPreview(targets.convId, sender, previewMode, previewUrl, dismissPreview);
  const submit = () => {
    // A slash command picked over the box runs instead of the text being sent (ui/apps, docs/apps.md).
    if (!edit && claimSend(targets.convId)) return;
    const body = textNow.current.trim();
    const hasContent = edit ? !!body : !!body || files.length > 0 || att.preparing;
    if (!hasContent || disabledReason || (att.blocker && !edit)) return;
    if (edit) {
      const m = edit;
      cancelEdit(true);
      if (body !== m.body) void editMessage(m, body);
      return;
    }
    if (att.preparing && !att.blocker) {
      setQueuedFor(target);
      show({ kind: 'dismiss', which: 'review' });
      return;
    }
    setQueuedFor(null);
    if (post) {
      postDraft(post, body, files, () => {
        att.clear(true);
        clearReply();
      });
      return;
    }
    send(target.convId, body, {
      accountId: target.accountId,
      replyTo: target.replyTo,
      files: files.map(sendFileOf),
      uploads: files.map((f) => f.job!),
      filesPerMessage: att.filesPerMessage,
      ...extras.opts,
      ...(viewOnce && offer.viewOnce && files.length ? { media: { viewOnce: true } } : {}),
    });
    extras.sent();
    composerDone();
    type('');
    att.clear(true);
    clearReply();
    show({ kind: 'dismiss', which: 'review' });
    setViewOnce(false);
    // What the panel picked went: it goes too, as Telegram's does.
    if (files.length) closePanel();
  };
  useEffect(() => {
    if (!queuedFor) return;
    const action = queuedAction(queuedFor, target, !!edit || !!att.blocker || !!disabledReason || !att.files.length, att.preparing);
    if (action === 'cancel') setQueuedFor(null);
    if (action === 'send' && !life.aborted) submit();
  }, [queuedFor, target.convId, target.accountId, target.replyTo, target.newTopic, edit, att.preparing, att.blocker, att.files.length, disabledReason]);
  /** A sticker or a recording goes at once, on its own, as a reply when one is open. */
  const sendMedia = (opts: { files?: File[]; media?: { sticker?: string; voice?: P.VoiceOut; gif?: boolean } }) => {
    send(target.convId, '', { accountId: target.accountId, replyTo: target.replyTo, ...opts });
    if (!life.aborted) clearReply();
  };
  /** A GIF goes at once too: its link on Discord, its file elsewhere (ComposerMedia.tsx gifSend). */
  const sendGif = async (g: GifPick) => {
    if (!conv) return;
    try {
      const r = await gifSend(g, conv.network);
      if ('body' in r) {
        send(target.convId, r.body, { accountId: target.accountId, replyTo: target.replyTo });
        if (!life.aborted) clearReply();
      } else sendMedia({ files: [r.file], media: { gif: r.gif } });
    } catch (e) {
      toast({ kind: 'error', title: 'The GIF did not go', body: (e as Error).message });
    }
  };
  const canSend = !((edit ? !curText.trim() : !curText.trim() && !files.length && !att.preparing) || !!disabledReason || (!!att.blocker && !edit) || posting);
  const sendTitle = posting ? 'Sending…' : !edit && att.blocker ? att.blocker : !edit && att.preparing ? 'Send when ready — sends automatically once files finish fitting' : undefined;
  // Reply without a ping, send silently, send later (SendExtras.tsx, docs/sending.md).
  const extras = useSendExtras({
    conv,
    sender,
    reply,
    canSend,
    // A failed lookup says nothing about a network's own embed. Only an explicit dismissal removes it.
    noPreview: previewMode === 'attach' ? !!dismissed || (!!previewUrl && !preview) : previewMode === 'remove' && !!link && link === dismissed,
    blocked: !!edit || !!disabledReason || posting,
    draft: async () => ({ body: textNow.current.trim(), attachments: (await Promise.all(files.map((f) => f.job!.settle()))).map((u) => u.id) }),
    done: () => {
      if (life.aborted) return;
      composerDone();
      type('');
      att.clear(true);
      clearReply();
    },
  });
  const onText = (v: string) => {
    type(v, { fromInput: true });
    // Editing a sent message is not typing a new one.
    if (!edit) composerTyped({ conversationId: targets.convId, accountId: sender?.id }, v);
  };
  // Mentions in the box are chips; the box holds their names, the body their tokens (ChipBox.tsx, docs/mentions.md).
  const chips = useChipBox(ta, curText, onText, conv?.network);
  const limit = attLimit && attLimit.bytes > 0 ? `up to ${formatLimitMb(attLimit.bytes)} each${attLimit.source ? ` (${attLimit.source})` : ''}` : '';
  const attaching = canAttach && !edit && !disabledReason;
  usePaneDrop(attaching, addFiles);
  // Making a poll (docs/polls.md): where an account here makes them, not in an open message request.
  const pollAccount = conv && !edit && !disabledReason ? pollMaker(targets.convId, sender?.id) : null;
  // A computer's + (docs/sending.md "The + menu"): what this chat's network takes besides words, and only that. Where
  // files are all it takes, the + is a paperclip that opens the file picker at once.
  const plusRef = useRef<HTMLButtonElement>(null);
  const canSticker = !!conv && !disabledReason && !edit && offer.stickers;
  // GIFs (docs/media-kinds.md "GIFs"): a link on Discord, a file anywhere files go.
  const canGif = !!conv && !disabledReason && !edit && (conv.network === 'discord' || attaching);
  type PlusItem = { track: string; icon: string; label: string; note?: string; run: () => void; hover?: () => void };
  const plusItems: PlusItem[] = onPhone
    ? []
    : ([
        attaching && { track: 'attach', icon: 'paperclip', label: 'Upload a file', note: limit.replace('up to ', ''), run: () => picker.current?.click() },
        pollAccount && { track: 'poll', icon: 'list', label: 'Poll', run: () => show({ kind: 'poll' }) },
        canSticker && { track: 'stickers', icon: 'sticker', label: 'Sticker', run: () => plusRef.current && show({ kind: 'sticker', anchor: plusRef.current.getBoundingClientRect() }), hover: preloadStickers },
        canGif && { track: 'gifs', icon: 'gif', label: 'GIF', run: () => plusRef.current && show({ kind: 'gif', anchor: plusRef.current.getBoundingClientRect() }), hover: preloadStickers },
      ] as (PlusItem | false | null | undefined)[]).filter((x): x is PlusItem => !!x);
  const plus =
    plusItems.length === 1 && plusItems[0].track === 'attach' ? (
      <button class="icon-btn attach-btn" data-track="attach" onClick={() => picker.current?.click()} title={`Attach files, ${limit}`} aria-label="Attach files">
        <Icon name="paperclip" size={17} />
      </button>
    ) : plusItems.length > 0 ? (
      <Menu
        up
        trigger={(toggle) => (
          <button ref={plusRef} class="icon-btn composer-plus-menu" data-track="plus" onClick={toggle} title="Files, polls, stickers and GIFs" aria-label="More to send">
            <Icon name="plus" size={18} />
          </button>
        )}
      >
        {(close) => (
          <div class="level-menu plus-menu">
            {plusItems.map((it) => (
              <button
                class="menu-item"
                data-track={it.track}
                onPointerEnter={it.hover}
                onClick={() => {
                  close();
                  it.run();
                }}
              >
                <Icon name={it.icon} size={15} /> {it.label}
                {it.note && <span class="plus-note">{it.note}</span>}
              </button>
            ))}
          </div>
        )}
      </Menu>
    ) : null;
  // The box re-renders as each emoji goes in and, unfocused, loses its caret or selection: the panel keeps it here, and
  // puts it back for whatever gives the box the focus next.
  const caret = useRef<[number, number] | null>(null);
  const placeCaret = () => {
    const el = ta.current;
    if (el && caret.current) el.setSelectionRange(...caret.current);
  };
  useLayoutEffect(() => void (caret.current = null), [place]);
  useLayoutEffect(() => {
    if (panelOpen.peek() && document.activeElement !== ta.current) placeCaret();
  }, [curText]);
  const insertFromPanel = (t: string) => {
    const el = ta.current;
    if (!el) return;
    caret.current ??= [el.value.length, el.value.length];
    placeCaret();
    insertAtCaret(el, t, false);
    // Read back, not counted: a server's emoji can go in as a chip, shorter than its markup.
    caret.current = [el.selectionStart, el.selectionEnd];
  };
  const backToKeyboard = () => {
    ta.current?.focus();
    placeCaret();
  };
  // + opens the panel in the keyboard's place on the last of its tabs (Photos first, or Stickers or Poll where files
  // can't go); the box's emoji button opens it on Emoji. The button whose tab is showing becomes the keyboard's.
  const lastPlusTab = useRef<PanelTab>('photos');
  if (panelTab !== 'emoji') lastPlusTab.current = panelTab;
  const plusTab: PanelTab = attaching ? lastPlusTab.current : lastPlusTab.current === 'stickers' || lastPlusTab.current === 'gifs' || lastPlusTab.current === 'poll' ? lastPlusTab.current : canSticker ? 'stickers' : canGif ? 'gifs' : pollAccount ? 'poll' : 'emoji';
  const onEmojiTab = panelOpen.value && panelTab === 'emoji';
  const onPlusTab = panelOpen.value && !onEmojiTab;
  const togglePanel = (at: PanelTab) => {
    if (panelOpen.value && at === panelTab) return backToKeyboard();
    setPanelTab(at);
    if (panelOpen.value) return;
    void panels.load().then(
      (m) => {
        if (life.aborted) return;
        setPanelMod(m);
        openPanel();
      },
      () => {
        if (life.aborted) return;
        // Fall back to the emoji sheet directly if the panel chunk could not load.
        if (at === 'emoji') show({ kind: 'emoji', anchor: new DOMRect(0, 0, 0, 0) });
        else toast({ kind: 'error', title: 'Could not open panel', body: 'Check your connection and try again.' });
      },
    );
  };
  // The native event is broadcast to all mounted composers. Only the draft that
  // launched the system camera may accept its result, including across A → B → A.
  const systemCamera = useRef<AbortSignal | null>(null);
  useSubscription(useNativeCam ? onNativeCamera : null, (ev) => {
    if (ev.t !== 'camera.systemResult' || systemCamera.current !== life) return;
    systemCamera.current = null;
    if (!Array.isArray(ev.items) || !ev.items.length) return;
    void Promise.all(ev.items.map((it: any) => captureFile(it).catch(() => null))).then((got) => {
      const list = got.filter((f): f is File => !!f);
      if (!life.aborted && list.length) void addMedia(list);
    });
  });
  const openCamera = () => {
    if (useNativeCam) {
      closePanel(true);
      void nativeCam.load().then((m) => {
        if (life.aborted) return;
        setCamMod(m);
        show({ kind: 'camera' });
      }, () => {
        if (!life.aborted) capture.current?.click();
      });
      return;
    }
    // No camera API at all: the system's camera, from this tap.
    if (!navigator.mediaDevices?.getUserMedia) return capture.current?.click();
    show({ kind: 'camera' });
  };
  const field = (
    <textarea
      ref={taRef}
      data-track="text box"
      rows={1}
      value={chips.shown}
      placeholder={disabledReason ?? (routed ? 'Message' : placeholder)}
      disabled={!!disabledReason}
      onInput={chips.onInput}
      onBlur={(e) => {
        // Where the caret or selection was: the panel's emoji go there while the box is not focused.
        const { selectionStart, selectionEnd } = e.currentTarget as HTMLTextAreaElement;
        caret.current = [selectionStart, selectionEnd];
        flushDraft();
        composerDone();
      }}
      onPaste={(e) => {
        const pasted = [...(e.clipboardData?.files ?? [])];
        if (!pasted.length || edit) return void chips.onPaste(e);
        e.preventDefault();
        void addFiles(pasted);
      }}
      enterkeyhint={coarsePointer.value ? 'enter' : 'send'}
      onKeyDown={(e) => {
        // A phone keyboard has no Shift+Enter, so there Enter is a new line and the button sends. Not the Enter that ends
        // an input method's word: Safari sends it with isComposing false, but keyCode 229.
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && (!coarsePointer.value || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (extras.shelfOpen && !edit) {
            countKey('composer: schedule (Enter)');
            extras.submitShelf();
          } else {
            countKey(edit ? 'composer: save edit (Enter)' : 'composer: send (Enter)');
            submit();
          }
        } else if (e.key === 'Escape' && !layerCount() && (edit || reply)) {
          e.preventDefault();
          countKey(`composer: cancel ${edit ? 'edit' : 'reply'} (Esc)`);
          if (edit) cancelEdit();
          else clearReply();
        } else if (e.key === 'Escape' && !layerCount() && !extras.shelfOpen && !textNow.current && !files.length) {
          e.preventDefault();
          countKey('composer: leave box (Esc)');
          (e.currentTarget as HTMLTextAreaElement).blur();
        } else if (
          e.key === 'ArrowUp' &&
          !edit &&
          !disabledReason &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.isComposing &&
          e.keyCode !== 229 &&
          !e.defaultPrevented &&
          !layerCount()
        ) {
          const el = e.currentTarget as HTMLTextAreaElement;
          if (!textNow.current && el.value === '' && el.selectionStart === 0 && el.selectionEnd === 0 && !el.closest('.composer')?.querySelector('.ec-pop, [role="listbox"]')) {
            const tl = timeline ?? timelineKey('c', targets.convId);
            const msgs = timelines.get(tl)?.messages ?? timelines.get(timelineKey('c', targets.convId))?.messages ?? [];
            const allowed = new Set([targets.convId, ...(also ?? [])]);
            const latest = latestEditableMessage(msgs, canEdit, allowed);
            if (latest && !savingEdits.peek().has(latest.id) && !deletingIds.peek().has(latest.id)) {
              e.preventDefault();
              countKey('composer: edit latest (ArrowUp)');
              editing.value = latest;
            }
          }
        }
      }}
    />
  );
  // The chips' layer goes first: drawn behind the box's text (ChipLayer.ts).
  const box = (
    <>
      {chips.layer}
      {field}
      {curText && !edit && !disabledReason && !posting && !queuedSend && (
        <button
          type="button"
          class="icon-btn composer-clear"
          data-track="clear text"
          title="Clear text"
          aria-label="Clear text"
          onPointerDown={(e) => e.preventDefault()}
          onClick={clearText}
        >
          <Icon name="x" size={onPhone ? 20 : 18} />
        </button>
      )}
    </>
  );
  // A mail chat's way to the full editor (formatting, Cc and Bcc, files), which takes the box's words with it.
  const editor = useMutation(place, async (body: string, life) => {
    const ready = await full?.(body);
    if (!ready || life.aborted) return;
    // Open and clear in one turn, before unmount can flush the moved text back to storage.
    ready.open();
    if (ready.moved && textNow.current.trim() === body) type('');
  }, (e) => toast({ kind: 'error', title: 'Could not open editor', body: (e as Error).message }));
  const fullBtn = full && !edit && !disabledReason && (
    <button
      class="icon-btn composer-full"
      data-track="full editor"
      disabled={editor.pending !== null}
      title="Full editor: formatting, Cc and Bcc, files. What you wrote here goes with you."
      aria-label="Open the full editor"
      onClick={() => void editor.run(textNow.current.trim())}
    >
      <Icon name="expand" size={onPhone ? 18 : 16} />
    </button>
  );
  const emojiBtn = conv && !disabledReason && (
    <button
      class="icon-btn composer-emoji"
      data-track="emoji"
      title="Emoji"
      aria-label={onEmojiTab ? 'Back to the keyboard' : 'Emoji'}
      aria-expanded={!!emojiAt}
      // The catalog loads while the pointer is on its way, so the picker opens whole.
      onPointerEnter={() => void loadEmoji().catch(() => {})}
      // On a phone the panel's Emoji tab, in the keyboard's place; it keeps the box focused until then.
      onPointerDown={(e) => onPhone && e.preventDefault()}
      onClick={(e) => (onPhone ? togglePanel('emoji') : show(emojiAt ? { kind: 'closed' } : { kind: 'emoji', anchor: e.currentTarget.getBoundingClientRect() }))}
    >
      <Icon name={onEmojiTab ? 'keyboard' : 'smile'} size={onPhone ? 20 : 18} />
    </button>
  );
  const recording = attaching && offer.record && !curText.trim() && !files.length && !extras.shelfOpen && !posting;
  // The chat's disappearing timer is on: a stopwatch on whatever sits in send's place (Disappearing.tsx).
  // Send never takes the focus from the box: on a phone that would drop the keyboard after every message.
  const keepFocus = (e: MouseEvent) => e.preventDefault();
  const primaryAct = edit ? submit : extras.shelfOpen ? extras.submitShelf : submit;
  const primaryDisabled = edit ? !canSend : extras.shelfOpen ? !canSend || !extras.shelfAction || extras.shelfAction.disabled : !canSend;
  const primaryIcon = edit ? 'check' : extras.shelfOpen ? (extras.shelfAction?.icon ?? 'clock') : 'send';
  const primaryLabel = edit ? 'Save edit' : extras.shelfOpen ? (extras.shelfAction?.label ?? 'Schedule') : posting ? 'Sending…' : 'Send';
  const primaryTrack = edit ? 'save edit' : extras.shelfOpen ? 'send later (composer)' : 'send';
  const primaryTitle = edit
    ? 'Save edit'
    : extras.shelfOpen
      ? `${primaryLabel} (Enter)`
      : `${sendTitle ?? 'Send'}${extras.timer ? `, disappears after ${durationLabel(extras.timer).toLowerCase()}` : ''}`;
  const sendBtn = recording ? (
      <VoiceButton conversationId={targets.convId} onPhone={onPhone} voice={offer.voice} onSend={(f, voice) => sendMedia({ files: [f], ...(voice ? { media: { voice } } : {}) })} />
  ) : (
    <button
      class={`send-btn${edit ? ' editing' : ''}${posting ? ' posting' : ''}`}
      data-track={primaryTrack}
      disabled={primaryDisabled}
      aria-busy={posting || undefined}
      onMouseDown={keepFocus}
      onClick={primaryAct}
      aria-label={primaryLabel}
      title={primaryTitle}
    >
      {posting ? <DitherOrb size={16} appear={false} /> : <Icon name={primaryIcon} size={17} />}
    </button>
  );
  // On a phone, holding send opens the send menu (Send silently, Send later…); a right-click does with a mouse.
  const sendMenuOpen = useRef<(() => void) | null>(null);
  const sendHold = useLongPress(() => sendMenuOpen.current?.());
  const phoneSend = (toggle: () => void) => {
    sendMenuOpen.current = toggle;
    return (
      <button
        class={`send-btn ${edit ? 'editing' : ''} ${extras.silent ? 'silent' : ''}${posting ? ' posting' : ''}`}
        data-track={primaryTrack}
        disabled={primaryDisabled}
        aria-busy={posting || undefined}
        onMouseDown={keepFocus}
        onClick={primaryAct}
        {...sendHold}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!coarsePointer.value) toggle();
        }}
        aria-label={primaryLabel}
        aria-haspopup="menu"
        title={edit ? 'Save edit' : extras.shelfOpen ? `${primaryLabel} (hold for more ways to send)` : `${sendTitle ?? 'Send'}${extras.silent ? ', silently' : ''}${extras.timer ? `, disappears after ${durationLabel(extras.timer).toLowerCase()}` : ''} (hold for more ways to send)`}
      >
        {posting ? <DitherOrb size={16} appear={false} /> : <Icon name={primaryIcon} size={17} />}
        {!posting && !edit && extras.silent && <Icon name="bellOff" size={10} class="send-badge" />}
      </button>
    );
  };
  const viewOnceChip = offer.viewOnce && files.length > 0 && !edit && <ViewOnceChip on={viewOnce} set={setViewOnce} />;
  const editSnippet = edit ? plainBody(edit.body, edit.network).slice(0, 80) || (edit.attachments.length ? (edit.attachments.length === 1 ? 'Attachment' : `${edit.attachments.length} attachments`) : '') : '';
  const replyTimeline = timeline ?? timelineKey('c', targets.convId);
  return (
    <div class="composer" data-track-area="composer">
      <ScheduledStrip conversationId={targets.convId} />
      {extras.shelf}
      {posting && (
        <div class="composer-reply composer-posting" role="status" aria-live="polite">
          <DitherOrb size={13} appear={false} /> Sending…
        </div>
      )}
      {edit && (
        <div class="composer-reply composer-edit">
          <button
            type="button"
            class="composer-edit-jump"
            data-track="jump to edited message"
            title="Jump to the message you are editing"
            onClick={() => revealMessage(edit.conversationId, edit.id)}
          >
            <Icon name="pencil" size={13} />
            <b>Editing your message</b>
            {editSnippet && <span>{editSnippet}</span>}
          </button>
          <button class="icon-btn small" data-track="cancel edit" onClick={() => cancelEdit()} aria-label="Cancel editing">
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
      {!edit && reply && <ReplyBanner reply={reply} tkey={replyTimeline} replyToggle={extras.replyToggle} clearReply={clearReply} />}
      {preview}
      {!edit && (
        <AttachedFiles
          files={att.files}
          remove={att.remove}
          network={conv?.network}
          actions={att.actions}
          queuedSend={queuedSend}
          onCancelQueuedSend={() => setQueuedFor(null)}
          open={
            onPhone
              ? (f) => {
                  show({ kind: 'review', start: f.key });
                }
              : undefined
          }
        />
      )}
      {viewOnceChip}
      <EmojiComplete ta={ta} el={taEl} convId={targets.convId} network={conv?.network} />
      {!edit && <SlashCommandsLazy ta={ta} convId={targets.convId} accountId={sender?.id} text={curText} />}
      <MentionComplete ta={ta} el={taEl} text={curText} convId={targets.convId} network={conv?.network} accountId={sender?.id} />
      {attaching && (
        <>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const el = e.target as HTMLInputElement;
              void addFiles([...(el.files ?? [])]);
              el.value = '';
            }}
          />
          {onPhone && (
            <>
              <input
                ref={photos}
                class="attach-photos"
                type="file"
                accept={MEDIA_ACCEPT}
                multiple
                hidden
                onChange={(e) => {
                  const el = e.target as HTMLInputElement;
                  void addMedia([...(el.files ?? [])]);
                  el.value = '';
                }}
              />
              <input
                ref={capture}
                class="attach-capture"
                type="file"
                accept={CAPTURE_ACCEPT}
                capture="environment"
                hidden
                onChange={(e) => {
                  const el = e.target as HTMLInputElement;
                  void addMedia([...(el.files ?? [])]);
                  el.value = '';
                }}
              />
            </>
          )}
        </>
      )}
      {surface.kind === 'poll' && conv && pollAccount ? (
        // A poll is drafted where the message box was; what the box held is its question (docs/polls.md).
        <PollMakerLazy
          conversationId={targets.convId}
          network={conv.network}
          accountId={pollAccount.id}
          question={text.trim()}
          onClose={() => {
            show({ kind: 'dismiss', which: 'poll' });
            requestAnimationFrame(() => !life.aborted && ta.current?.focus());
          }}
          onSent={() => type('')}
        />
      ) : onPhone ? (
        <div class="composer-row">
          {!!conv && !disabledReason && !edit && (
            <button
              ref={plusRef}
              class={`icon-btn composer-plus ${onPlusTab ? 'on' : ''}`}
              data-track={onPlusTab ? 'keyboard' : 'plus'}
              // Keeps the box focused, so the panel takes the keyboard's room before the keyboard goes.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => togglePanel(onPlusTab ? panelTab : plusTab)}
              aria-label={onPlusTab ? 'Back to the keyboard' : 'Photos, files, stickers, GIFs and polls'}
            >
              <Icon name={onPlusTab ? 'keyboard' : 'plus'} size={22} />
            </button>
          )}
          <div class={`composer-box ${disabledReason ? 'disabled' : ''}`}>
            {box}
            {fullBtn}
            {emojiBtn}
            {/* Clear text uses the camera's space. The panel's camera tile is still there. */}
            {attaching && !curText && (
              <button class="icon-btn composer-camera" data-track="camera" onClick={openCamera} aria-label="Take a photo or video">
                <Icon name="camera" size={20} />
              </button>
            )}
          </div>
          {/* A phone has no room for the send menu's arrow: holding the send button opens it. */}
          {extras.menu && !recording ? extras.menu(phoneSend) : sendBtn}
        </div>
      ) : (
        <div class={`composer-box ${disabledReason ? 'disabled' : ''}`}>
          {plus}
          {box}
          {fullBtn}
          {emojiBtn}
          <div class={`send-split ${extras.button ? 'two' : ''}`}>
            {sendBtn}
            {extras.button}
          </div>
        </div>
      )}
      {stickerAt && canSticker && (
        <StickerPicker
          conversationId={targets.convId}
          accountId={sender?.id}
          anchor={stickerAt}
          onSend={(st) => sendMedia({ media: { sticker: st.id } })}
          onClose={() => show({ kind: 'dismiss', which: 'sticker' })}
        />
      )}
      {gifAt && canGif && <GifPicker conversationId={targets.convId} accountId={sender?.id} anchor={gifAt} onSend={(g) => void sendGif(g)} onClose={() => show({ kind: 'dismiss', which: 'gif' })} />}
      {emojiAt && conv && (
        <InsertPicker
          conversationId={targets.convId}
          network={conv.network}
          anchor={emojiAt}
          onInsert={(t) => ta.current && insertAtCaret(ta.current, t, !onPhone)}
          onClose={() => show({ kind: 'dismiss', which: 'emoji' })}
        />
      )}
      {panelUp && conv && (
        <panelMod.Panel
          tab={panelTab}
          setTab={setPanelTab}
          ctx={{
            convId: targets.convId,
            network: conv.network,
            limit,
            attached: att.files,
            add: addFiles,
            remove: att.remove,
            canAttach: attaching,
            openCamera,
            pickPhotos: () => photos.current?.click(),
            pickFiles: () => picker.current?.click(),
            openLarge: () => show({ kind: 'review' }),
            ...(offer.viewOnce ? { viewOnce: { on: viewOnce, set: setViewOnce } } : {}),
            ...(canSticker ? { stickers: () => <StickerPicker inline conversationId={targets.convId} accountId={sender?.id} onSend={(st) => sendMedia({ media: { sticker: st.id } })} onClose={() => closePanel()} /> } : {}),
            ...(canGif ? { gifs: () => <GifPicker inline conversationId={targets.convId} accountId={sender?.id} onSend={(g) => void sendGif(g)} onClose={() => closePanel()} /> } : {}),
            emoji: () => <InsertPicker inline conversationId={targets.convId} network={conv.network} anchor={null} onInsert={insertFromPanel} onClose={() => closePanel()} />,
            ...(pollAccount
              ? { poll: () => <PollMakerLazy conversationId={targets.convId} network={conv.network} accountId={pollAccount.id} question={text.trim()} focus={false} onClose={() => closePanel()} onSent={() => type('')} /> }
              : {}),
          }}
        />
      )}
      {surface.kind === 'camera' &&
        (useNativeCam && camMod ? (
          <camMod.NativeCamera
            onSystem={() => {
              systemCamera.current = life;
              android?.send({ t: 'camera.system' });
            }}
            files={att.files}
            onAdd={(fs) => void addFiles(fs)}
            onRemove={att.remove}
            onReview={(k) => {
              show({ kind: 'review', start: k });
            }}
            onSend={submit}
            canSend={canSend}
            onGallery={() => photos.current?.click()}
            onClose={() => show({ kind: 'dismiss', which: 'camera' })}
            viewOnce={viewOnce}
          />
        ) : (
          <CameraView
            onClose={() => show({ kind: 'dismiss', which: 'camera' })}
            onFallback={() => capture.current?.click()}
            onGallery={() => photos.current?.click()}
            onShot={(f) => {
              show({ kind: 'dismiss', which: 'camera' });
              void addMedia([f]);
            }}
          />
        ))}
      {surface.kind === 'review' && onPhone && !edit && (
        <SendScreen
          files={att.files}
          remove={att.remove}
          text={text}
          onText={onText}
          canSend={canSend}
          sendTitle={sendTitle}
          onSend={submit}
          onAddMore={() => photos.current?.click()}
          onClose={() => {
            show({ kind: 'dismiss', which: 'review' });
          }}
          enterSends={() => !coarsePointer.value}
          extra={viewOnceChip}
          network={conv?.network}
          start={surface.start}
          actions={att.actions}
          onStripExif={att.setStripExif}
          onAddCamera={
            useNativeCam
              ? () => {
                  show({ kind: 'dismiss', which: 'review' });
                  openCamera();
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
