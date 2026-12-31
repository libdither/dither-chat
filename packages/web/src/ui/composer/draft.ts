import type * as P from '@dither-chat/protocol';
import { firstLink } from '@dither-chat/protocol';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { coarsePointer } from '../../phone.ts';
import { android } from '../../android.ts';
import { dismissedPreviewKey, routeShowsConversation, type Attached } from '../../composerDrafts.ts';
import { convById, isEmailRoute, isMailPlace, isMailThread, refill } from '../../mail/chats.ts';
import { chooseThread, mailBoxes, packDraft, readBox, replyOf, setTarget, subjectOf, targetOf, threadMessage } from '../../mail/threadReply.ts';
import { chatPersonOf, directsOf } from '../../model.ts';
import { editDrafts, editing, route, startEditing, toast } from '../../state.ts';
import { channelView } from '../../stream.ts';
import { dismissToast } from '../../toasts.ts';
import { composerDone } from '../../typing.ts';
import { createGrowState, syncGrow, useGrow } from '../grow.ts';
import { takeQuietOpen } from '../NextUnreadLazy.tsx';

/** Keep the live textarea, saved draft and temporary edit in sync across route changes. */
export function useComposerDraft({
  convId, draft, draftFlush, also, disabledReason, reply, onEdit, queuedSend, canAttach, addFiles, previewNetwork,
}: {
  convId: string;
  draft?: string;
  draftFlush?: { current: (() => void) | null };
  also?: string[];
  disabledReason?: string | null;
  reply: P.MessageView | null;
  onEdit: () => void;
  queuedSend: boolean;
  canAttach: boolean;
  previewNetwork?: P.Network;
  addFiles: (list: File[]) => Promise<unknown>;
}) {
  const place = draft ?? convId;
  // In-flight `post` send (new Stream topic or mail-in-chat): disables Send and prevents duplicate Enter presses.
  const [posting, setPosting] = useState(false);
  const postingRef = useRef(false);
  const postRun = useRef(0);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
      postRun.current++;
    },
    [],
  );
  useEffect(() => {
    postRun.current++;
    postingRef.current = false;
    setPosting(false);
  }, [place]);

  const draftKey = `dither-chat:draft:${place}`;
  const dismissedKey = dismissedPreviewKey(place);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const rememberDismissal = (url: string | null) => {
    setDismissed(url);
    try {
      if (url) localStorage.setItem(dismissedKey, url);
      else localStorage.removeItem(dismissedKey);
    } catch {}
  };
  const draftKeyNow = useRef(draftKey);
  draftKeyNow.current = draftKey;
  const [text, setText] = useState(() => readBox(place).text);
  const ta = useRef<HTMLTextAreaElement>(null);
  const growState = useRef(createGrowState());
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraft = useRef<{ place: string; key: string; value: string; reply: P.MessageView | null } | null>(null);
  const flushDraft = useCallback(() => {
    if (draftTimer.current !== null) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    const p = pendingDraft.current;
    if (!p) return;
    pendingDraft.current = null;
    try {
      if (p.value) localStorage.setItem(p.key, packDraft(p.place, p.value, undefined, p.reply));
      else localStorage.removeItem(p.key);
    } catch {}
  }, []);
  useImperativeHandle(draftFlush ?? null, () => flushDraft, [flushDraft]);
  const scheduleDraft = (key: string, v: string, immediate = false) => {
    pendingDraft.current = { place, key, value: v, reply };
    if (immediate || typeof window === 'undefined') return flushDraft();
    if (draftTimer.current === null) draftTimer.current = setTimeout(flushDraft, 250);
  };
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, [flushDraft]);
  // The box is made again at times (a change of input device, the poll maker closed). The @ and :
  // lists listen on it, and are drawn again only when their props change: they are given the box, so a new one draws
  // them again and they move their listeners to it.
  const [taEl, setTaEl] = useState<HTMLTextAreaElement | null>(null);
  const taRef = useCallback((el: HTMLTextAreaElement | null) => {
    ta.current = el;
    if (el) setTaEl(el);
  }, []);
  const textNow = useRef(text);
  const setTextBoth = (v: string) => {
    textNow.current = v;
    if (ta.current && ta.current.value !== v) ta.current.value = v;
    setText(v);
  };
  const editShown = useRef<string | null>(null);
  const edit = editing.value?.conversationId === convId ? editing.value : null;
  // A half-written message waits for you in its own conversation. An edit of another one ends; an edit of this one
  // stays, including when a person's box switches to the route the message went through.
  useLayoutEffect(() => {
    flushDraft();
    const { text: draft, target } = readBox(place, !!reply);
    const hidden = localStorage.getItem(dismissedKey);
    if (hidden && hidden !== firstLink(draft, previewNetwork)) rememberDismissal(null);
    else setDismissed(hidden);
    // An empty box can already have a private recipient picked before a trip to another chat.
    if (isMailThread(place) && (draft || !replyOf(place)?.only)) setTarget(place, target);
    if (isEmailRoute(place) && draft) setTarget(place, target);
    editShown.current = null;
    setTextBoth(draft);
    if (editing.value?.conversationId !== convId) editing.value = null;
    // Opening a chat puts you in its box, ready to type; not on a phone, where that throws up the keyboard.
    const el = ta.current;
    const busy = document.activeElement instanceof HTMLInputElement || (document.activeElement instanceof HTMLTextAreaElement && document.activeElement !== el);
    // Gone to by `n` or the next-unread bar: the caret stays out of the box, so `n` goes on (ui/NextUnreadLazy.tsx).
    const quiet = takeQuietOpen(convId);
    if (el && !busy && !quiet && !coarsePointer.value) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(draft.length, draft.length);
    }
    return composerDone;
  }, [draftKey]);
  // Change the text with the edit controls. Even before paint, Enter must act on the right words.
  // An interrupted edit (e.g. picking another thread in a stream) also restores the saved draft.
  useLayoutEffect(() => {
    if (edit) {
      flushDraft();
      // An edit the hub refused comes back with what you wrote.
      const initial = editDrafts.get(edit.id) ?? edit.body;
      setTextBoth(initial);
      editShown.current = edit.id;
      onEdit();
      const el = ta.current;
      if (el) {
        el.focus({ preventScroll: true });
        // A selection made before the next frame already belongs to the user.
        el.setSelectionRange(el.value.length, el.value.length);
      }
    } else if (editShown.current) {
      editShown.current = null;
      setTextBoth(readBox(place).text);
    }
  }, [edit, draftKey]);
  // Undo belongs to this empty box. Retire it when the user moves on, even if the next draft is empty too.
  const clearToast = useRef<number | null>(null);
  const dismissClear = () => {
    if (clearToast.current === null) return;
    dismissToast(clearToast.current);
    clearToast.current = null;
  };
  useLayoutEffect(() => dismissClear, [draftKey, edit, disabledReason]);
  const needsRenderForText = (prev: string, next: string) =>
    !!edit ||
    !!prev !== !!next ||
    !!prev.trim() !== !!next.trim() ||
    prev.startsWith('/') ||
    next.startsWith('/') ||
    prev.includes('@') ||
    next.includes('@') ||
    prev.includes('<') ||
    next.includes('<') ||
    (previewNetwork && firstLink(prev, previewNetwork) !== firstLink(next, previewNetwork));
  const type = (v: string, opts?: { fromInput?: boolean; immediate?: boolean; sent?: boolean }) => {
    dismissClear();
    const prev = textNow.current;
    textNow.current = v;
    if (!opts?.fromInput) setTextBoth(v);
    else if (needsRenderForText(prev, v)) setText(v);
    else syncGrow(ta.current, v, growState.current, prev);
    if (edit) return;
    if (dismissed && dismissed !== firstLink(v, previewNetwork)) rememberDismissal(null);
    if (isMailThread(place)) {
      if (!v && (!opts?.fromInput || !replyOf(place)?.only)) setTarget(place);
      else if (v && !replyOf(place)) setTarget(place, { messageId: threadMessage(place, reply)?.id ?? null, only: null });
    }
    if (isEmailRoute(place)) {
      if (!v) {
        const thread = reply?.mail?.threadId ?? subjectOf(place).threadId;
        if (opts?.sent && thread) chooseThread(place, thread);
        else setTarget(place);
      } else if (!targetOf(place)) {
        setTarget(place, reply?.mail ? { threadId: reply.mail.threadId, subject: null } : subjectOf(place));
      }
    }
    scheduleDraft(draftKey, v, opts?.immediate || !opts?.fromInput || !v);
  };
  useLayoutEffect(() => {
    if (!isMailPlace(place)) return;
    const box = {
      text: () => textNow.current,
      replace: (v: string) => {
        type(v);
        if (v) ta.current?.focus();
      },
    };
    mailBoxes.set(place, box);
    return () => {
      if (mailBoxes.get(place) === box) mailBoxes.delete(place);
    };
  }, [place]);
  // A subject or recipient change after typing updates the draft even without another keystroke.
  const target = isMailPlace(place) ? targetOf(place) : undefined;
  useLayoutEffect(() => {
    if (target && target === targetOf(place) && textNow.current && !edit) scheduleDraft(draftKey, textNow.current, true);
  }, [place, target, reply?.id]);
  // The words of a held send edited from PendingNote.
  const back = refill.value;
  useEffect(() => {
    if (!back || (back.place !== convId && back.place !== draft && !also?.includes(back.place)) || (!back.append && textNow.current.trim())) return;
    refill.value = null;
    type(back.append && textNow.current.trim() ? `${textNow.current}\n${back.text}` : back.text);
    ta.current?.focus();
  }, [back?.seq]);
  // A share goes only to the selected chat. Never add it to a send already in progress.
  const shared = android?.sharedDraft.value;
  useEffect(() => {
    if (!shared || shared.convId !== convId || android?.sharedDraft.peek() !== shared) return;
    android.sharedDraft.value = null;
    if (edit || disabledReason || queuedSend || postingRef.current || (shared.files.length && !canAttach)) {
      toast({ kind: 'error', title: 'Could not add to this draft', body: disabledReason || 'Finish the current message, then share again.' });
      return;
    }
    if (shared.text) {
      flushDraft();
      const saved = readBox(place).text;
      type(saved ? `${saved}\n${shared.text}` : shared.text);
    }
    void addFiles(shared.files);
  }, [shared, convId]);
  const cancelEdit = (saving = false) => {
    const m = edit;
    const drafted = textNow.current;
    if (m) editDrafts.delete(m.id);
    // Restore once here. The interrupted-edit fallback no longer owns the box.
    editShown.current = null;
    editing.value = null;
    flushDraft();
    setTextBoth(readBox(place).text);
    if (!saving && m && drafted !== m.body) {
      toast(
        {
          kind: 'info',
          title: 'Edit cancelled',
          body: 'Your changes were discarded.',
          actionLabel: 'Undo',
          action: () => {
            editDrafts.set(m.id, drafted);
            const restored = { ...m };
            const onSameView = routeShowsConversation(route.peek(), m.conversationId, {
              convById,
              directsOfPerson: directsOf,
              personOfConv: (c) => chatPersonOf(c)?.id,
              isStream: (c) => channelView(c) === 'stream',
            });
            if (onSameView) editing.value = restored;
            else startEditing(restored);
          },
        },
        8000,
      );
    }
  };
  const curText = textNow.current;
  const link = previewNetwork && !edit ? firstLink(curText, previewNetwork) : null;
  const previewHidden = !!link && dismissed === link;
  const togglePreview = () => {
    flushDraft();
    rememberDismissal(previewHidden ? null : link);
    ta.current?.focus({ preventScroll: true });
  };
  useGrow(ta, curText, growState);
  useEffect(() => {
    if (reply) ta.current?.focus();
  }, [reply]);
  const clearText = () => {
    const el = ta.current;
    const saved = textNow.current;
    const savedTarget = targetOf(place);
    if (!el || !saved) return;
    // Follow the same input path as deleting the selection so completion lists close and pending saves stop.
    el.value = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    el.focus({ preventScroll: true });
    const id = toast({
      kind: 'info',
      title: 'Text cleared',
      body: '',
      actionLabel: 'Undo',
      action: () => {
        if (clearToast.current !== id || textNow.current) return;
        if (savedTarget) setTarget(place, savedTarget);
        type(saved);
        if (dismissed) rememberDismissal(dismissed);
        ta.current?.focus({ preventScroll: true });
      },
    });
    clearToast.current = id;
  };

  const postDraft = (post: (body: string, attachments: string[]) => Promise<boolean>, body: string, files: Attached[], onSent: () => void) => {
    if (postingRef.current) return;
    postingRef.current = true;
    setPosting(true);
    const run = ++postRun.current;
    // A new topic or mail-in-chat: its files' uploads first, then the post. Text and files stay in the box until it goes.
    void Promise.all(files.map((f) => f.job!.settle()))
      .then(
        async (ups) => {
          if (!(await post(body, ups.map((u) => u.id)))) return;
          // A route switch while posting can only clear the original, unchanged draft.
          if (postRun.current !== run) {
            const box = mailBoxes.get(place);
            if (box) {
              if (box.text().trim() === body) box.replace('');
              return;
            }
            try {
              if (readBox(place).text.trim() === body) {
                localStorage.removeItem(draftKey);
                if (isMailPlace(place)) setTarget(place);
              }
            } catch {}
            if (mounted.current && draftKeyNow.current === draftKey && textNow.current.trim() === body) setTextBoth('');
            return;
          }
          composerDone();
          // What was typed meanwhile stays.
          if (textNow.current.trim() === body) type('', { sent: true });
          onSent();
        },
        (e) => toast({ kind: 'error', title: 'A file did not upload', body: `${(e as Error)?.message ?? e}. Try it again or remove it.` }),
      )
      .finally(() => {
        if (postRun.current === run) {
          postingRef.current = false;
          setPosting(false);
        }
      });
  };

  return {
    posting, postDraft, flushDraft, text, textNow, curText, type, clearText,
    ta, taEl, taRef, edit, cancelEdit, link, previewHidden, togglePreview,
  };
}
