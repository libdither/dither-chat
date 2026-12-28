/**
 * What each thing's right-click menu (or long-press sheet) holds, in Discord's names and order where Discord has
 * the same action. The reasoning per surface is in docs/menus.md.
 */
import './ContextMenu.css';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { isLottie } from './Sticker.tsx';
import type * as P from '@dither-chat/protocol';
import { followedPostOf, NETWORK_META, PICTURE_LAYOUTS, REACTION_RULES, RULE_LABEL, RULE_LEVELS, showsInline } from '@dither-chat/protocol';
import { emojiNow, loadEmoji, searchEmoji, skinOf } from '../emoji.ts';
import { fullTime } from '../format.ts';
import { noteRowRead } from '../activity.ts';
import { AUTOMATIC, OLDER_RULE, authorName, convTitle, deepLink, directsOf, effectiveLevel, externalProfile, frozenPlaceOf, heldHere, netName, placePref, plainBody, ruleOn, spaceLink, sumUnread, unreadOf, zulipMessageLink, type Level } from '../model.ts';
import { inheritedPictures, PICTURE_LABELS, setPlacePictures } from '../arrange.ts';
import { deviceRule, myDevice, setDeviceRule } from '../devices.ts';
import { android } from '../android.ts';
import { isTier } from '../marks.ts';
import { answer, saidOf } from '../loudness.ts';
import { phone } from '../phone.ts';
import { passFocusOn } from '../sheetfocus.ts';
import { desk } from '../desk.ts';
import { linkMismatch, openOut } from './mail/linkOut.tsx';
import { asLabel, downloadsAs, hubMedia } from '../download.ts';
import { addLook, hasMine, knownReactionContext, pickerFor, quickReactions, reactionContext, reactionScope, reactorsFor, replacing, toggleReaction, type Picked } from '../reactions.ts';
import { clearReactions, moderatorDelete, moderatorRemoveEmbeds, modOf } from '../moderate.ts';
import { askConfirm } from '../confirm.ts';
import { api, canDelete, canEdit, db, deleteMessage, href, isSelfIdentity, markAllRead, markRead, metaRev, pref, quoted, rev, setRule, startEditing, toast } from '../state.ts';
import { messageFrom, messageSomeone, openPalette } from './Palette.tsx';
import { hasHistory, openHistory } from '../messageHistory.ts';
import { DecisionVotes, MarkToggles, TriageWhy, tierHeading, tierIcon } from './Marks.tsx';
import { Avatar } from './bits.tsx';
import { closeMenu, copy, groups, menuPoint, openMenu, withMessageActions, WhyHere, type MenuEntry, type MenuItem, type MenuSpec, type PaletteHeadCtx } from './menuState.tsx';
import { DEVICE_LEVELS } from './DeviceRules.tsx';
import { forwarding } from './forwardState.ts';
import { appsFor, can } from '../apps.ts';
import { Icon } from './icons.tsx';
import { nicknameEntries } from './Nickname.tsx';
import { browserNavigation, type Navigation } from './navigation.tsx';
import { canIndex, startIndexing } from '../indexjobs.ts';
import { canCheck, checkChat } from '../catchupask.ts';
import { arrangeEntries, folderEntries, placeConvs } from './Organize.tsx';
import { viewer, type ViewerImage } from '../viewer.ts';
import { canMarkUnread, markUnreadFrom } from '../unread.ts';
import { openAttachment, openWith, save } from './fileopen.tsx';
import { fileKind, fileMime, openFileSource, openFileViewer, VIEWABLE, type FileSource } from '../files.ts';
import { inviteRef } from '../invites.ts';
import { installStickerLink, stickerInstaller } from './ComposerMedia.tsx';
import { canEndPoll, endPoll, pin, pinChoices, pinnable } from '../polls.ts';
import { readScope, threadConvEntries, threadMessageEntries } from '../threads.ts';
import { sendingEntries } from './sendingMenu.tsx';
import { accountEntries } from './accountMenu.tsx';
import { leaveAccounts, openEditInvite, openLeaveSpace } from '../servers.ts';
import { loadFrozenParts } from './FrozenPartsLazy.tsx';
import { canReveal, revealInClient, revealLabel } from '../surfaces.ts';

const appLink = (r: Parameters<typeof href>[0]) => `${location.origin}${location.pathname}${href(r)}`;

// ------------------------------------------------------------------ messages

/** A link to a message the network's own apps open; this app's own link where the network has none (Signal). */
function messageLink(m: P.MessageView): string {
  const c = db.conversations.get(m.conversationId);
  if (c?.network === 'discord') return `${deepLink(c)}/${m.nativeId}`;
  if (c?.network === 'matrix') return `https://matrix.to/#/${encodeURIComponent(c.nativeId.split('|')[0])}/${encodeURIComponent(m.nativeId)}`;
  if (c?.network === 'zulip') return zulipMessageLink(c, m.nativeId) ?? appLink({ view: 'inbox', conv: m.conversationId, msg: m.id });
  return appLink({ view: 'inbox', conv: m.conversationId, msg: m.id });
}

const forwardable = (m: P.MessageView) => !m.deleted && m.kind !== 'system' && m.kind !== 'encrypted' && (!!m.body.trim() || m.attachments.length > 0);

function QuickReactions({ m, close, sheet, limit = 10 }: { m: P.MessageView; close: () => void; sheet: boolean; limit?: number }) {
  const pick = (k: string) => () => {
    close();
    void toggleReaction(m, { key: k });
  };
  const swap = replacing(m);
  return (
    <div class={sheet ? 'sheet-quick' : 'cm-quick'}>
      {quickReactions(m.network, limit).map((k) => (
        <button class={swap?.key === k ? 'on' : ''} data-track="quick reaction" aria-label={`React ${k}`} title={swap ? (swap.key === k ? `Take back your ${k}` : `Replace your reaction with ${k}`) : `React ${k}`} onClick={pick(k)}>
          {k}
        </button>
      ))}
      {sheet && (
        <button
          class="more"
          data-track="add reaction (other)"
          aria-label="More reactions"
          onClick={() => {
            passFocusOn();
            close();
            pickerFor.value = { message: m, anchor: null };
          }}
        >
          <Icon name={addLook(m).icon} size={22} />
        </button>
      )}
    </div>
  );
}

interface SearchHit extends Picked {
  label: string;
}

/** Top of the desktop message palette: emoji search (activated with S) and up to five quick emojis. */
function MessageEmojiPalette({ m, ctx }: { m: P.MessageView; ctx: PaletteHeadCtx }) {
  const [q, setQ] = useState('');
  const [focused, setFocused] = useState(false);
  const [catalog, setCatalog] = useState(emojiNow);
  const [rctx, setRctx] = useState(() => knownReactionContext(m.conversationId));
  const [sel, setSel] = useState(0);

  useEffect(() => {
    let live = true;
    if (!catalog) void loadEmoji().then((c) => live && setCatalog(c), () => {});
    if (!rctx) void reactionContext(m.conversationId).then((c) => live && setRctx(c));
    return () => {
      live = false;
    };
  }, [m.conversationId]);

  const query = q.trim().toLowerCase().replace(/^:/, '').replace(/:$/, '');
  const tone = pref('skinTone') ?? 0;
  const rules = REACTION_RULES[m.network];
  const mine = useMemo(() => new Set(m.reactions.filter(hasMine).map((r) => r.key)), [m.reactions]);
  const swap = replacing(m);
  const quick = quickReactions(m.network, 5);

  const hits = useMemo<SearchHit[]>(() => {
    if (!query) return [];
    const scored: { hit: SearchHit; rank: number }[] = [];
    for (const pack of rctx?.custom ?? []) {
      for (const e of pack.emoji) {
        const n = e.name.toLowerCase();
        if (!n.includes(query)) continue;
        scored.push({ hit: { key: e.key, emoji: e, label: `:${e.name}:` }, rank: n === query ? 5 : n.startsWith(query) ? 3 : 1 });
      }
    }
    if (catalog) {
      for (const e of searchEmoji(catalog, query, 20)) {
        const exact = e.codes.some((c) => c.toLowerCase() === query);
        const prefix = !exact && e.codes.some((c) => c.toLowerCase().startsWith(query));
        scored.push({ hit: { key: skinOf(e, tone), label: `:${e.id}:` }, rank: exact ? 4 : prefix ? 2 : 0 });
      }
    }
    return scored.sort((a, b) => b.rank - a.rank).slice(0, 20).map((x) => x.hit);
  }, [query, rctx, catalog, tone]);

  useEffect(() => setSel(0), [query]);

  const pick = (p: Picked) => {
    ctx.close();
    void toggleReaction(m, p);
  };

  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (q) {
        setQ('');
        ctx.returnFocus();
      } else {
        ctx.close();
      }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      ctx.returnFocus();
      return;
    }
    if (!query) return;
    if (e.key === 'ArrowRight' && hits.length) {
      e.preventDefault();
      setSel((i) => (i + 1) % hits.length);
    } else if (e.key === 'ArrowLeft' && hits.length) {
      e.preventDefault();
      setSel((i) => (i - 1 + hits.length) % hits.length);
    } else if (e.key === 'ArrowDown' && hits.length) {
      e.preventDefault();
      setSel((i) => Math.min(hits.length - 1, i + (hits.length > 10 ? 10 : 1)));
    } else if (e.key === 'ArrowUp' && hits.length) {
      e.preventDefault();
      setSel((i) => Math.max(0, i - (hits.length > 10 ? 10 : 1)));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = hits[sel] ?? (rules.freeText && q.trim() ? { key: q.trim() } : null);
      if (target) pick(target);
    }
  };

  const openFull = () => {
    ctx.close();
    pickerFor.value = { message: m, anchor: menuPoint() };
  };

  return (
    <div class="cm-emoji-box">
      <label class={`cm-esearch ${focused ? 'focused' : ''}`}>
        <Icon name="search" size={14} class="cm-esearch-ic" />
        <input
          ref={ctx.searchRef}
          type="text"
          class="cm-esearch-input"
          value={q}
          placeholder={rules.freeText ? 'Search emoji or type text…' : 'Search emoji…'}
          aria-label="Search emoji"
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={onSearchKey}
        />
        {q ? (
          <button
            type="button"
            class="cm-esearch-clear"
            aria-label="Clear search"
            onClick={(e) => {
              e.preventDefault();
              setQ('');
              ctx.searchRef.current?.focus();
            }}
          >
            <Icon name="x" size={13} />
          </button>
        ) : (
          !focused && <kbd class="cm-esearch-key">S</kbd>
        )}
      </label>

      {query ? (
        <div class="cm-emoji-results">
          {hits.length > 0 ? (
            hits.map((h, i) => (
              <button
                key={h.key}
                type="button"
                class={`cm-ebtn ${mine.has(h.key) ? 'on' : ''} ${i === sel ? 'sel' : ''}`}
                data-track="emoji search reaction"
                aria-label={`React ${h.label}`}
                title={h.label}
                onMouseEnter={() => {
                  setSel(i);
                  ctx.setFoot(`React ${h.label}`);
                }}
                onMouseLeave={() => ctx.setFoot('')}
                onClick={() => pick(h)}
              >
                {h.emoji?.url ? <img class="emoji-img" src={h.emoji.url} alt={h.label} /> : h.key}
              </button>
            ))
          ) : !catalog ? (
            <div class="cm-emoji-empty">Loading emoji…</div>
          ) : rules.freeText ? (
            <button type="button" class="cm-emoji-free" onClick={() => pick({ key: q.trim() })}>
              React with <b>{q.trim()}</b>
            </button>
          ) : (
            <div class="cm-emoji-empty">No matching emoji</div>
          )}
        </div>
      ) : (
        <div class="cm-emoji-strip">
          {quick.map((k) => {
            const on = swap ? swap.key === k : mine.has(k);
            const tip = swap ? (swap.key === k ? `Take back ${k}` : `Replace with ${k}`) : `React ${k}`;
            return (
              <button
                key={k}
                type="button"
                class={`cm-ebtn ${on ? 'on' : ''}`}
                data-track="quick reaction"
                aria-label={`React ${k}`}
                title={tip}
                onMouseEnter={() => ctx.setFoot(tip)}
                onMouseLeave={() => ctx.setFoot('')}
                onClick={() => pick({ key: k })}
              >
                {k}
              </button>
            );
          })}
          <button
            type="button"
            class="cm-ebtn cm-emoji-more"
            data-track="add reaction (other)"
            aria-label="More reactions"
            title="All emoji (A)"
            onMouseEnter={() => ctx.setFoot('All emoji · A')}
            onMouseLeave={() => ctx.setFoot('')}
            onClick={openFull}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function MessageHead({ m }: { m: P.MessageView }) {
  metaRev.value; // the author's name and picture, and the accounts' labels
  const self = isSelfIdentity(m.authorId);
  const name = self ? 'You' : authorName(m.authorId);
  const author = m.authorId ? db.identities.get(m.authorId) : null;
  const person = author?.personId ? db.persons.get(author.personId) : null;
  const via = m.seenVia.map((id) => db.accounts.get(id)).filter((a): a is P.AccountView => !!a);
  return (
    <>
      <div class="msg-sheet-head">
        <Avatar id={person?.id ?? m.authorId ?? m.id} name={name} url={person?.avatar ?? author?.avatar} size={36} />
        <span>
          <b>{name}</b>
          <small>
            {fullTime(m.ts)}
            {m.editedTs ? ' · edited' : ''}
            {m.movedAt ? ' · moved' : ''} · {netName(m.network)}
            {via.length ? ` via ${via.map((a) => a.label).join(', ')}` : ''}
          </small>
        </span>
      </div>
      {m.encryptionWarning && (
        <div class="ep-note">
          <Icon name="alert" size={13} /> {m.encryptionWarning}
        </div>
      )}
      {reactionScope(m.conversationId) === 'existing' && <div class="ep-note">You can only add to reactions already on a message here. Tap one to join in.</div>}
    </>
  );
}

/** A message from someone else that triage put in a tier: it can be marked. */
const markable = (m: P.MessageView) => !!m.triage && isTier(m.triage.decision) && !isSelfIdentity(m.authorId);

/** Which tier it landed in and why, on the phone: the reasons, then the two marks. */
function TriageFoot({ m }: { m: P.MessageView }) {
  const t = m.triage;
  if (!t) return null;
  return (
    <div class="sheet-triage">
      <h4>
        <Icon name={tierIcon(t.decision)} size={14} />
        {tierHeading(t)}
      </h4>
      <ul>
        {t.reasons.map((r) => (
          <li>{r}</li>
        ))}
      </ul>
      {markable(m) && (
        <div class="triage-fb">
          <DecisionVotes m={m} onDone={closeMenu} />
          <MarkToggles m={m} onDone={closeMenu} />
        </div>
      )}
    </div>
  );
}

/** Notification details and full-size alternatives to the message bell. */
function markEntries(m: P.MessageView): MenuEntry[] {
  if (!markable(m)) return [];
  const said = saidOf(m.triage);
  return [
    {
      label: 'Notification',
      icon: tierIcon(m.triage!.decision),
      track: 'triage note',
      run: () => openMenu(menuPoint(), {
        label: 'Notification',
        items: [{ kind: 'row', render: (close) => <TriageWhy m={m} onDone={close} /> }],
      }),
    },
    { label: 'Louder', checked: said === 'louder', track: 'mark louder', run: () => void answer(m, 'louder') },
    { label: 'Quieter', checked: said === 'quieter', track: 'mark quieter', run: () => void answer(m, 'quieter') },
  ];
}

// Read the rendered message, excluding delivery ticks, author, quoted message and link destinations.
// Unlike the single-line preview, keep line breaks, code and the text of revealed spoilers.
function selectableBody(m: P.MessageView, fallback: string) {
  const body = document.getElementById(`m-${m.id}`)?.querySelector('.msg-body');
  if (!body) return plainBody(fallback, m.network);
  const text = (body.querySelector('.msg-text') ?? body).cloneNode(true) as HTMLElement;
  for (const el of text.querySelectorAll('.spoiler:not(.shown)')) el.replaceWith('[spoiler]');
  for (const el of text.querySelectorAll('img')) el.replaceWith(el.alt);
  for (const el of text.querySelectorAll('br')) el.replaceWith('\n');
  for (const el of text.querySelectorAll('li, blockquote, pre')) el.append('\n');
  return text.textContent?.trim() || plainBody(fallback, m.network);
}

/** `marks` false leaves the two triage marks out: the phone's sheet has them under the reasons (`TriageFoot`). */
function messageEntries(m: P.MessageView, onReply?: () => void, marks = true, palette = false, onQuote?: (id: string) => void, nav: Navigation = browserNavigation): MenuEntry[] {
  const scope = reactionScope(m.conversationId);
  const self = isSelfIdentity(m.authorId);
  // Notice shortcuts are validated by the account-aware timeline resolver.
  const thread = m.kind !== 'system' && m.threadId ? db.conversations.get(m.threadId) : null;
  const original = m.forward?.messageId && m.forward.conversationId ? m.forward : null;
  const text = m.forward?.text ?? m.body;
  const live = !m.deleted && m.kind !== 'system';
  const copyable = !!text.trim() && !m.deleted && m.kind !== 'encrypted';
  return groups(
    palette
      ? []
      : [
          live && scope === 'all' && { kind: 'row', render: (close, sheet) => <QuickReactions m={m} close={close} sheet={sheet} /> },
          live &&
            scope === 'all' && {
              label: replacing(m) ? 'Change Reaction' : 'Add Reaction',
              icon: addLook(m).icon,
              hint: 'A',
              track: 'add reaction',
              sub: [
                ...quickReactions(m.network, 10).map((k): MenuEntry => ({ label: k, track: 'add reaction (quick)', run: () => void toggleReaction(m, { key: k }) })),
                { kind: 'sep' },
                { label: 'Other Reactions…', icon: 'smilePlus', hint: 'O', track: 'add reaction (other)', run: () => (phone.peek() && passFocusOn(), (pickerFor.value = { message: m, anchor: menuPoint() })) },
              ],
            },
        ],
    [
      live && onReply && { label: 'Reply', icon: 'reply', hint: 'R', track: 'reply', run: onReply },
      forwardable(m) && { label: 'Forward', icon: 'forward', hint: 'F', track: 'forward', run: () => (forwarding.value = m) },
      thread && { label: 'Open Thread', icon: 'thread', hint: 'T', track: 'open thread', run: () => nav.openConv(thread) },
      // Create Thread, Publish (threads.ts).
      ...threadMessageEntries(m),
      copyable && { label: 'Copy Text', icon: 'copy', hint: 'C', track: 'copy text', run: () => copy(plainBody(text, m.network), 'Text copied') },
      copyable && phone.value && { label: 'Select text', icon: 'scan', track: 'select text', selectText: () => selectableBody(m, text) },
      pinnable(m) && pinEntry(m),
      canEdit(m) && { label: 'Edit Message', icon: 'pencil', hint: 'E', track: 'edit', run: () => startEditing(m) },
      m.reactions.length > 0 && {
        label: 'View Reactions',
        icon: 'smile',
        hint: 'V',
        track: 'view reactions',
        sub: m.reactions.map((r): MenuEntry => ({ track: 'view reactions (one)', label: `${r.emoji ? `:${r.emoji.name}:` : r.key.match(/^(.+):\d+$/) ? `:${r.key.split(':')[0]}:` : r.key}  ${r.count}${r.style === 'super' ? ' ⚡' : ''}`, run: () => (reactorsFor.value = { message: m, key: r.key, style: r.style, anchor: menuPoint() }) })),
      },
      // Everything that happened to the message: edits, reactions and receipts.
      hasHistory(m) && { label: 'Message History', icon: 'clock', hint: 'H', track: 'history', run: () => openHistory(m, 'all', menuPoint()) },
      // Apps' message commands (docs/apps.md): listed and run from a dialog of their own.
      live && can(m.conversationId, 'interactContext') && { label: 'Apps', icon: 'gamepad', track: 'message apps', run: () => (appsFor.value = m) },
      canEndPoll(m) && {
        label: 'End Poll',
        icon: 'list',
        track: 'end poll',
        run: () =>
          void askConfirm({
            title: 'End poll?',
            body: 'End this poll now? Nobody can vote after.',
            confirmLabel: 'End poll',
            danger: true,
          }).then((ok) => ok && void endPoll(m)),
      },
      { label: 'Copy Message Link', icon: 'link', hint: 'L', track: 'copy link', run: () => copy(messageLink(m), 'Link copied') },
      canMarkUnread(m, self) && { label: 'Mark Unread', icon: 'mail', hint: 'U', track: 'mark unread', run: () => void markUnreadFrom(m) },
      m.kind !== 'system' && m.replyToId && {
        label: 'Go to Replied Message',
        icon: 'chevronUp',
        track: 'go to replied',
        run: () => (onQuote ? onQuote(m.replyToId!) : nav.openMessage(quoted.get(m.replyToId!)?.conversationId ?? m.conversationId, m.replyToId!)),
      },
      original && { label: 'Go to Original Message', icon: 'external', track: 'go to original', run: () => nav.go({ view: 'inbox', conv: original.conversationId!, msg: original.messageId! }) },
      m.authorId && { label: self ? 'Your Profile' : 'Profile', icon: 'user', track: 'profile', run: () => nav.openProfile(m.authorId) },
      // Saved on Discord, Remind Me, Remove Embeds, Report (sendingMenu.tsx, docs/sending.md).
      ...sendingEntries(m),
    ],
    marks ? markEntries(m) : [],
    // Google Messages has no unsend: a delete only takes it off your phone.
    [
      canDelete(m) && {
        label: m.network === 'gmessages' ? 'Delete From Your Phone' : 'Delete Message',
        icon: 'trash',
        hint: 'D',
        altHints: ['del'],
        danger: true,
        track: 'delete',
        confirm: m.network === 'gmessages' ? 'Delete from your phone?' : 'Delete for everyone?',
        run: () => deleteMessage(m),
        forceRun: () => deleteMessage(m, true),
      },
      ...moderatorEntries(m),
      // The message in the network's own app, in the account's live view: to check what the hub holds against it (docs/surfaces.md).
      !m.deleted && canReveal(m.conversationId) && { label: revealLabel(m.conversationId), icon: 'monitor', track: 'show in client', run: () => void revealInClient(m.conversationId, m.id) },
      { label: 'Copy Message ID', icon: 'idBadge', track: 'copy message id', run: () => copy(m.nativeId, 'Message ID copied') },
      { label: 'Copy dither-chat ID', icon: 'idBadge', track: 'copy dither-chat id', run: () => copy(m.id, 'ID copied') },
    ],
  );
}

/** Pin or Unpin (docs/polls.md "Pins"), with how long where the network's pins run out (Signal). */
function pinEntry(m: P.MessageView): MenuEntry {
  if (m.pinned) return { label: 'Unpin Message', icon: 'pin', hint: 'P', track: 'unpin', run: () => void pin(m, true) };
  const choices = pinChoices(m.network);
  if (!choices.length) return { label: 'Pin Message', icon: 'pin', hint: 'P', track: 'pin', run: () => void pin(m, false) };
  return { label: 'Pin Message', icon: 'pin', hint: 'P', track: 'pin', sub: choices.map((c): MenuEntry => ({ label: c.label, track: 'pin (duration)', run: () => void pin(m, false, c.seconds) })) };
}

/** Someone else's message where this account moderates (docs/moderation.md): delete it, take its embeds or reactions off. */
function moderatorEntries(m: P.MessageView): MenuEntry[] {
  const mod = modOf(m);
  if (!mod) return [];
  const label = (r: P.ReactionView) => (r.emoji ? `:${r.emoji.name}:` : r.key.match(/^(.+):\d+$/) ? `:${r.key.split(':')[0]}:` : r.key);
  return [
    mod.delete &&
      m.kind !== 'system' && {
        label: 'Delete Message (Moderator)',
        icon: 'trash',
        hint: canDelete(m) ? undefined : 'D',
        altHints: canDelete(m) ? undefined : ['del'],
        danger: true,
        track: 'mod delete',
        confirm: 'Delete as moderator for everyone?',
        run: () => moderatorDelete(m),
        forceRun: () => moderatorDelete(m, true),
      },
    mod.embeds && m.embeds.length > 0 && { label: 'Remove Embeds (Moderator)', icon: 'eyeOff', danger: true, track: 'mod embeds', run: () => moderatorRemoveEmbeds(m) },
    mod.reactions &&
      m.reactions.length > 0 && {
        label: 'Remove Reactions',
        icon: 'smile',
        danger: true,
        track: 'mod reactions',
        sub: [
          { label: 'All Reactions', danger: true, track: 'mod reactions (all)', run: () => clearReactions(m) },
          { kind: 'sep' },
          ...m.reactions.filter((r) => r.style !== 'super').map((r): MenuEntry => ({ label: `Every ${label(r)}`, track: 'mod reactions (one)', run: () => clearReactions(m, r.key, undefined, label(r)) })),
        ],
      },
  ].filter(Boolean) as MenuEntry[];
}

export function messageMenu(m: P.MessageView, onReply?: () => void, onQuote?: (id: string) => void, target?: { url: string; text: string }, nav: Navigation = browserNavigation): MenuSpec {
  const desktop = !phone.value;
  const canReact = !m.deleted && m.kind !== 'system' && reactionScope(m.conversationId) === 'all';
  return {
    label: 'Message actions',
    track: 'message menu',
    layout: 'palette',
    link: messageLinkCard(m, target, nav),
    paletteHead: desktop && canReact ? (ctx) => <MessageEmojiPalette m={m} ctx={ctx} /> : undefined,
    items: messageEntries(m, onReply, desktop, true, onQuote, nav),
    head: <MessageHead m={m} />,
    quick: canReact && !desktop ? <QuickReactions m={m} close={closeMenu} sheet limit={5} /> : undefined,
    foot: <TriageFoot m={m} />,
  };
}

// ------------------------------------------------------------------ attachments and links

/** Copy an image as an image. Browsers take PNG, so anything else is drawn into a canvas first. */
async function copyImage(url: string) {
  try {
    const blob = await (await fetch(url)).blob();
    let png = blob;
    if (blob.type !== 'image/png') {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext('2d')!.drawImage(bmp, 0, 0);
      png = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('no image'))), 'image/png'));
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    toast({ kind: 'info', title: 'Image copied', body: '' }, 1500);
  } catch {
    toast({ kind: 'error', title: 'Could not copy the image', body: 'The browser refused. Save it instead.' });
  }
}

const absolute = (url: string) => new URL(url, location.href).href;

/** The actual destination behind a label, or the name of the file under the pointer. */
function targetTitle(text: string): MenuEntry {
  return { kind: 'row', render: () => <div class="cm-target" dir="auto">{text}</div> };
}

export function attachmentMenu(a: P.AttachmentView | FileSource, m: P.MessageView | null, images: ViewerImage[] = [], onReply?: () => void, onQuote?: (id: string) => void, nav: Navigation = browserNavigation): MenuSpec {
  // A Lottie sticker is an animation's JSON, not a picture to open or copy.
  const image = a.kind === 'image' && !isLottie(a);
  const forms = image && hubMedia(a.url) ? downloadsAs(fileMime(a)) : [];
  const noun = image ? 'Image' : a.kind === 'video' ? 'Video' : a.kind === 'audio' ? 'Audio' : 'File';
  const items = groups(
    [
      a.name && targetTitle(a.name),
      image && { label: 'Open Image', icon: 'image', hint: 'O', run: () => (viewer.value = { images: images.length ? images : [{ url: a.url, name: a.name }], index: Math.max(0, images.findIndex((x) => x.url === a.url)) }) },
      // Text, code, Markdown, tables, PDFs and archives have a viewer in the app (files.ts).
      a.kind === 'file' && VIEWABLE.has(fileKind(a)) && { label: 'View File', icon: 'eye', hint: 'V', run: () => 'infoUrl' in a ? openFileSource(a) : openFileViewer(a, m) },
      // A type the hub serves only as a download has nothing to open here: Save does the same. The desktop helper
      // can open any of them in the desktop's own apps.
      (image || showsInline(a.mime) || (!image && (!!desk.value?.files || !!android?.opensFiles()))) && { label: image ? 'Open Original' : `Open ${noun}`, icon: 'external', hint: image ? undefined : 'O', run: () => (image ? window.open(a.url, '_blank', 'noopener') : openAttachment(a)) },
      !!desk.value && !!fileMime(a) && { label: 'Open With…', icon: 'external', hint: 'W', run: () => void openWith(a) },
      image && { label: 'Copy Image', icon: 'copy', hint: 'C', run: () => void copyImage(a.url) },
      { label: `Save ${noun}`, icon: 'download', hint: 'S', run: () => save(a.url, a.name) },
      // A picture in another form: a JPEG as JPEG XL, a JPEG XL as a JPEG (download.ts).
      forms.length > 1 && { label: 'Save Image As', icon: 'download', sub: forms.map((as) => ({ label: asLabel(as, fileMime(a)), track: `save as ${as}`, run: () => save(a.url, a.name, as) })) },
      { label: 'Copy Link', icon: 'link', hint: image ? 'L' : 'C', run: () => copy(absolute(a.url), 'Link copied') },
    ],
    // A run of pictures: how this chat shows them (the rail beside it does the same; ui/PictureSwitch.tsx).
    image && m && images.length > 1 ? [{ label: 'Show Pictures As', icon: 'image', sub: pictureEntries('conversation', m.conversationId) }] : [],
  );
  return {
    label: `${noun} actions`,
    track: 'attachment menu',
    items: withMessageActions(items, m ? messageEntries(m, onReply, true, false, onQuote, nav) : []),
    head: m ? <MessageHead m={m} /> : undefined,
  };
}

export function imageMenu(url: string, name: string | null | undefined, m: P.MessageView | null, onReply?: () => void, onQuote?: (id: string) => void, nav: Navigation = browserNavigation): MenuSpec {
  return attachmentMenu({ id: url, kind: 'image', url, name: name ?? null, mime: null, size: null, width: null, height: null }, m, [{ url, name }], onReply, onQuote, nav);
}

function linkActions(url: string, m: P.MessageView | null, nav: Navigation = browserNavigation): MenuItem[] {
  const invite = !!inviteRef(url);
  const installer = stickerInstaller(url, m?.seenVia);
  const actions: MenuItem[] = [];
  if (invite) actions.push({ label: 'Preview Invite', icon: 'eye', hint: 'P', track: 'preview invite', run: () => openPalette({ kind: 'new', mode: 'join' }, url, nav) });
  if (installer) actions.push({ label: 'Install Sticker Pack', icon: 'sticker', track: 'install sticker pack', run: () => void installStickerLink(url, installer) });
  actions.push(
    { label: invite ? 'Open in Browser' : 'Open Link', icon: 'external', hint: 'O', track: 'open url', run: () => openOut(url) },
    { label: 'Copy Link', icon: 'copy', hint: 'C', track: 'copy url', run: () => copy(url, 'Link copied') },
  );
  return actions;
}

/** On a message with several links only a direct hit has an unambiguous destination. */
function messageLinkCard(m: P.MessageView, target?: { url: string; text: string }, nav: Navigation = browserNavigation): MenuSpec['link'] {
  if (m.deleted || m.kind === 'encrypted') return;
  const expanded = !!target;
  if (!target) {
    const links = document.getElementById(`m-${m.id}`)?.querySelectorAll<HTMLAnchorElement>('.msg-body a[href]');
    if (links?.length !== 1) return;
    const a = links[0];
    if (a.closest('.spoiler:not(.shown)') || !/^https?:$/.test(a.protocol)) return;
    target = { url: a.href, text: a.textContent ?? '' };
  }
  const { url, text } = target;
  const shown = linkMismatch(new URL(url), text);
  return { url, shown, expanded, actions: linkActions(url, m, nav) };
}

export function linkMenu(url: string, m: P.MessageView | null, onReply?: () => void, onQuote?: (id: string) => void, text = '', nav: Navigation = browserNavigation): MenuSpec {
  if (m) return messageMenu(m, onReply, onQuote, { url, text }, nav);
  return { label: 'Link actions', track: 'link menu', items: [targetTitle(url), ...linkActions(url, null, nav)] };
}

// ------------------------------------------------------------------ notification settings

/**
 * A place's rule: Automatic (none), Always alert, List only or Mute. `held`: with no rule here, what holds instead (a
 * rule above, or what the network does), said under Automatic. A rule from before the tiers shows as what is set,
 * and any of the four replaces it.
 */
function notifyEntries(scope: 'conversation' | 'space', id: string | string[], own: Level | null, held?: string): MenuEntry[] {
  // A person's chat (chatMenu): the rule goes on every route.
  const set = (l: P.RuleLevel | null) => () => void (Array.isArray(id) ? id : [id]).forEach((x) => setRule(scope, x, l));
  return [
    ...(own === 'mentions' ? [{ label: OLDER_RULE, radio: true, checked: true, disabled: true } as MenuEntry] : []),
    { label: AUTOMATIC, radio: true, checked: own === null, run: set(null) },
    ...(held && own === null ? [{ kind: 'label', label: held, note: true } as MenuEntry] : []),
    { kind: 'sep' },
    ...RULE_LEVELS.map((l): MenuEntry => ({ label: RULE_LABEL[l], radio: true, checked: own === l, run: set(l) })),
  ];
}

/** This device's own say over a place (docs/devices.md): only lowers what the shared rules let through. */
function deviceEntries(scope: 'conversation' | 'space', id: string): MenuEntry | null {
  const me = myDevice();
  if (!me) return null;
  const current = deviceRule(me, scope, id);
  const set = (l: P.DeviceLevel | null) => () => void setDeviceRule(me.id, scope, id, l).catch((e) => toast({ kind: 'error', title: 'Device rules', body: String(e?.message ?? e) }));
  return {
    label: 'On This Device',
    icon: 'phone',
    sub: [
      { label: 'Same as Everywhere', radio: true, checked: current === null, run: set(null) },
      { kind: 'sep' },
      ...DEVICE_LEVELS.map((l): MenuEntry => ({ label: { hub: 'Notify', mentions: 'Only @mentions', none: 'Off' }[l], radio: true, checked: current === l, run: set(l) })),
    ],
  };
}

// ------------------------------------------------------------------ conversations

/**
 * How a chat or a server shows pictures (docs/pictures.md): as the place it is in says, else as Settings say; or a
 * way of its own. Several ids (a person's chat, one per route): each of them, and a way is ticked when they all have it.
 */
function pictureEntries(kind: P.PlaceKind, ids: string | string[]): MenuEntry[] {
  const all = Array.isArray(ids) ? ids : [ids];
  const id = all[0];
  const owns = all.map((i) => placePref(kind, i).pictures ?? null);
  const own = owns.every((o) => o === owns[0]) ? owns[0] : undefined;
  const up = inheritedPictures(kind, id);
  const from = up.from && (up.from.kind === 'space' ? db.spaces.get(up.from.id)?.name : up.from.kind === 'folder' ? db.folders.find((f) => f.id === up.from!.id)?.name : convTitle(db.conversations.get(up.from.id)));
  return [
    { label: `As ${from ? `in ${from}` : 'in Settings'}: ${PICTURE_LABELS[up.layout]}`, radio: true, checked: own === null, run: () => void setPlacePictures(kind, all, null) },
    ...PICTURE_LAYOUTS.map((l): MenuEntry => ({ label: PICTURE_LABELS[l], radio: true, checked: own === l, run: () => void setPlacePictures(kind, all, l) })),
  ];
}

/** A post you follow (docs/feed.md "Following a post"): stop the hub looking for replies, or start it again. */
function followEntries(c: P.ConversationView): MenuEntry[] {
  const post = c.variant === 'follow' ? followedPostOf(c.nativeId) : null;
  if (!post) return [];
  const stopped = !!c.follow && c.follow.stopped !== null;
  const run = () =>
    void api<P.PostFollow>(`/api/posts/${c.network}/${post}/follow`, { method: stopped ? 'PUT' : 'DELETE' }).then(
      () => toast(stopped ? { kind: 'info', title: 'Following replies again', body: 'New replies will come to this chat.' } : { kind: 'info', title: 'Stopped following', body: 'No more replies come here. The chat stays.' }),
      (e) => toast({ kind: 'error', title: stopped ? 'Could not follow it again' : 'Could not stop following', body: (e as Error).message }),
    );
  return [{ label: stopped ? 'Follow Again' : 'Stop Following', icon: stopped ? 'bell' : 'bellOff', run }];
}

/**
 * Mark As Read. A channel with threads (a Zulip channel, a Discord forum or text channel, a Matrix room) is read with
 * every thread of it, at once and without a confirm: a channel is a small scope. Each goes to its network through the
 * read queue (hub readqueue.ts). Larger scopes (a server, a folder, everything) still ask.
 */
function markReadEntry(c: P.ConversationView): MenuEntry {
  const scope = readScope(c);
  if (scope.length > 1)
    return {
      label: 'Mark As Read',
      icon: 'check',
      hint: 'R',
      disabled: !scope.some((t) => unreadOf(t).unread),
      // The row read without an answer (inbox.md), as a chat's own Mark As Read says it.
      run: () => (noteRowRead('conversation', [c.id]), markAllRead(scope, convTitle(c), false)),
    };
  return { label: 'Mark As Read', icon: 'check', hint: 'R', disabled: !unreadOf(c).unread, run: () => (noteRowRead('conversation', [c.id]), markRead(c.id)) };
}

/**
 * Mark As Read on a channel's inbox row (docs/inbox.md "One row per channel"): the channel and every thread of it, the
 * ones the row does not list too, at once, with no confirm: the row said what it holds. Each goes to its network through
 * the read queue (hub readqueue.ts).
 */
function readChannelEntry(c: P.ConversationView): MenuEntry {
  const unread = readScope(c).filter((t) => unreadOf(t).unread || unreadOf(t).mentions);
  return {
    label: 'Mark As Read',
    icon: 'check',
    hint: 'R',
    disabled: !unread.length,
    run: () => {
      noteRowRead('conversation', unread.map((t) => t.id));
      if (unread.length === 1) markRead(unread[0].id);
      else markAllRead(unread, convTitle(c), false);
    },
  };
}

/**
 * `why`: the inbox's reasons for where this row sits (docs/inbox.md), shown first. `channelRow`: the menu of a
 * channel's inbox row, which stands for its threads too (Mark As Read reads them all).
 */
export function conversationMenu(c: P.ConversationView, why?: string[], channelRow = false, nav: Navigation = browserNavigation): MenuSpec {
  const eff = effectiveLevel(c);
  const own = ruleOn('conversation', c.id);
  const muted = own === 'none';
  const person = c.shape === 'direct' && c.peerPersonId ? db.persons.get(c.peerPersonId) : null;
  const link = deepLink(c);
  const channel = c.shape === 'channel' || c.shape === 'thread';
  const noun = channel ? 'Channel' : 'Conversation';
  const placeKey = `conversation:${c.id}`;
  const frozen = frozenPlaceOf(c);
  const ownFrozen = c.frozen && frozen?.kind === 'conversation' ? c.frozen : null;
  return {
    label: `${convTitle(c)} actions`,
    head: <div class="cm-sheet-title">{convTitle(c)}</div>,
    items: groups(
      why?.length ? [{ kind: 'row', render: () => <WhyHere reasons={why} /> }] : [],
      !frozen ? [channelRow ? readChannelEntry(c) : markReadEntry(c)] : [],
      [
        person && { label: 'Profile', icon: 'user', hint: 'P', run: () => nav.go({ view: 'profile', person: person.id }) },
        { label: `About This ${c.shape === 'direct' ? 'Chat' : noun}`, icon: 'info', hint: 'A', run: () => nav.openAbout('conversation', c.id) },
        { label: `Search in ${noun}`, icon: 'search', hint: 'S', run: () => nav.go({ view: 'search', q: `in:${c.id}` }) },
        !frozen && c.shape !== 'self' && canIndex('conversation', c.id) && { label: `Index This ${channel ? 'Channel' : 'Chat'}…`, icon: 'archive', run: () => startIndexing('conversation', c.id) },
        !frozen && c.shape !== 'self' && canCheck(c.id) && { label: 'Check for Missing Messages', icon: 'refresh', run: () => void checkChat(c.id) },
        { label: 'Copy Link', icon: 'link', hint: 'L', run: () => copy(link ?? appLink({ view: 'inbox', conv: c.id }), 'Link copied') },
      ],
      ownFrozen
        ? [
            (c.shape === 'group' || c.shape === 'channel') && {
              label: `Rejoin ${noun}`,
              icon: 'plus',
              track: 'rejoin conversation',
              run: () => void loadFrozenParts().then((m) => m.rejoinPlace('conversation', c.id, convTitle(c), c.network, ownFrozen)),
            },
            (c.shape === 'group' || c.shape === 'channel') && {
              label: ownFrozen.invite ? 'Edit Invite Code…' : 'Add Invite Code…',
              icon: 'link',
              track: 'edit invite',
              run: () => openEditInvite('conversation', c.id, convTitle(c), c.network, ownFrozen.invite?.url),
            },
            {
              label: 'Delete Stored Archive…',
              icon: 'trash',
              danger: true,
              track: 'delete archive',
              run: () => void loadFrozenParts().then((m) => m.purgePlaceArchive('conversation', c.id, convTitle(c))),
            },
          ]
        : [],
      !frozen
        ? [
            { label: muted ? `Unmute ${noun}` : `Mute ${noun}`, icon: muted ? 'bell' : 'bellOff', hint: 'M', run: () => setRule('conversation', c.id, muted ? null : 'none') },
            { label: 'Notification Settings', icon: 'bell', hint: 'N', sub: notifyEntries('conversation', c.id, own, heldHere(eff)) },
            deviceEntries('conversation', c.id),
            { label: 'Pictures', icon: 'image', sub: pictureEntries('conversation', c.id) },
          ]
        : [],
      c.shape !== 'thread' ? arrangeEntries(placeKey) : [],
      // Follow a thread and how it notifies; start, post, browse threads (threads.ts).
      !frozen ? threadConvEntries(c) : [],
      !frozen ? followEntries(c) : [],
      [
        canReveal(c.id) && { label: revealLabel(c.id), icon: 'monitor', track: 'show in client', run: () => void revealInClient(c.id) },
        { label: `Copy ${channel ? 'Channel' : 'Chat'} ID`, icon: 'idBadge', run: () => copy(c.nativeId, 'ID copied') },
        { label: 'Copy dither-chat ID', icon: 'idBadge', run: () => copy(c.id, 'ID copied') },
      ],
    ),
  };
}

/**
 * The inbox's row for a person reached by several routes (model.ts): its actions act on the whole chat. Mark As Read
 * reads every route, Mute and the rule go on each, search looks in every chat with them.
 */
export function chatMenu(p: P.PersonView, routes: P.ConversationView[], why?: string[], nav: Navigation = browserNavigation): MenuSpec {
  const rules = routes.map((c) => ruleOn('conversation', c.id));
  // The rule they all have, if they agree; otherwise none is shown as set.
  const own = rules.every((r) => r === rules[0]) ? rules[0] : null;
  const muted = rules.every((r) => r === 'none');
  const ids = routes.map((c) => c.id);
  return {
    label: `${p.name} actions`,
    head: <div class="cm-sheet-title">{p.name}</div>,
    items: groups(
      why?.length ? [{ kind: 'row', render: () => <WhyHere reasons={why} /> }] : [],
      [{ label: 'Mark As Read', icon: 'check', hint: 'R', disabled: !routes.some((c) => unreadOf(c).unread), run: () => (noteRowRead('conversation', ids), routes.forEach((c) => markRead(c.id))) }],
      routes.length > 1
        ? [
            {
              label: 'Open Route',
              icon: 'external',
              hint: 'O',
              sub: routes.map((c): MenuEntry => ({ label: netName(c.network), count: unreadOf(c).unread || undefined, run: () => nav.openConv(c) })),
            },
          ]
        : [],
      [
        { label: 'Profile', icon: 'user', hint: 'P', run: () => nav.go({ view: 'profile', person: p.id }) },
        { label: 'Search in Chat', icon: 'search', hint: 'S', run: () => nav.go({ view: 'search', q: `in:${p.id}` }) },
        routes.some((c) => canCheck(c.id)) && { label: 'Check for Missing Messages', icon: 'refresh', run: () => void checkChat(ids) },
        { label: 'Copy Link', icon: 'link', hint: 'L', run: () => copy(appLink({ view: 'people', person: p.id }), 'Link copied') },
      ],
      [
        { label: muted ? 'Unmute Chat' : 'Mute Chat', icon: muted ? 'bell' : 'bellOff', hint: 'M', run: () => ids.forEach((id) => setRule('conversation', id, muted ? null : 'none')) },
        { label: 'Notification Settings', icon: 'bell', hint: 'N', sub: notifyEntries('conversation', ids, own) },
        { label: 'Pictures', icon: 'image', sub: pictureEntries('conversation', ids) },
      ],
      identityCopies(p.identityIds.map((id) => db.identities.get(id)).filter((x): x is P.IdentityView => !!x)),
    ),
  };
}

// ------------------------------------------------------------------ spaces, folders, places

export function spaceMenu(s: P.SpaceView, nav: Navigation = browserNavigation): MenuSpec {
  const own = ruleOn('space', s.id);
  const muted = own === 'none';
  const section = s.kind === 'section';
  const noun = section ? 'Category' : s.network === 'discord' ? 'Server' : NETWORK_META[s.network].spaceNoun.replace(/^./, (x) => x.toUpperCase());
  const convs = placeConvs('space', s.id);
  const link = spaceLink(s);
  if (s.frozen) {
    const fr = s.frozen;
    return {
      label: `${s.name} actions`,
      head: <div class="cm-sheet-title">{s.name}</div>,
      items: groups(
        [
          { label: `About This ${noun}`, icon: 'info', run: () => nav.openAbout('space', s.id) },
          !section && {
            label: `Rejoin ${noun}`,
            icon: 'plus',
            track: 'rejoin space',
            run: () => void loadFrozenParts().then((m) => m.rejoinPlace('space', s.id, s.name, s.network, fr)),
          },
          !section && {
            label: fr.invite ? 'Edit Invite Code…' : 'Add Invite Code…',
            icon: 'link',
            track: 'edit invite',
            run: () => openEditInvite('space', s.id, s.name, s.network, fr.invite?.url),
          },
        ],
        section ? [] : arrangeEntries(`space:${s.id}`),
        !section
          ? [
              {
                label: 'Delete Stored Archive…',
                icon: 'trash',
                danger: true,
                track: 'delete archive',
                run: () => void loadFrozenParts().then((m) => m.purgePlaceArchive('space', s.id, s.name)),
              },
            ]
          : [],
        [
          fr.invite?.url && { label: 'Copy Invite Link', icon: 'copy', run: () => copy(fr.invite!.url, 'Invite link copied') },
          link && !section && { label: 'Copy Link', icon: 'link', run: () => copy(link, 'Link copied') },
          { label: `Copy ${noun} ID`, icon: 'idBadge', run: () => copy(s.nativeId, 'ID copied') },
          { label: 'Copy dither-chat ID', icon: 'idBadge', run: () => copy(s.id, 'ID copied') },
        ],
      ),
    };
  }
  const leavers = leaveAccounts(s, db.accounts);
  const leaveAs = (a: P.AccountView) => () => openLeaveSpace(s.id, a.id);
  const quickChans: MenuEntry[] = section
    ? []
    : convs
        .filter((c) => c.shape === 'channel' && c.variant !== 'voice' && c.variant !== 'stage')
        .sort((a, b) => {
          const ua = unreadOf(a);
          const ub = unreadOf(b);
          return ub.badge - ua.badge || (ub.unread > 0 ? 1 : 0) - (ua.unread > 0 ? 1 : 0) || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0);
        })
        .slice(0, 5)
        .map((c, i): MenuEntry => ({
          label: convTitle(c),
          icon: 'hash',
          hint: String(i + 1),
          count: unreadOf(c).unread || undefined,
          track: 'space quick jump',
          run: () => nav.go({ view: 'space', space: s.id, conv: c.id }),
        }));
  return {
    label: `${s.name} actions`,
    head: <div class="cm-sheet-title">{s.name}</div>,
    items: groups(
      quickChans,
      [{ label: 'Mark As Read', icon: 'check', hint: 'R', disabled: !sumUnread(convs).unread, run: () => markAllRead(convs, s.name) }],
      [
        { label: `About This ${noun}`, icon: 'info', hint: 'A', run: () => nav.openAbout('space', s.id) },
        !section && canIndex('space', s.id) && { label: `Index This ${noun}…`, icon: 'archive', run: () => startIndexing('space', s.id) },
      ],
      [
        { label: muted ? `Unmute ${noun}` : `Mute ${noun}`, icon: muted ? 'bell' : 'bellOff', hint: 'M', run: () => setRule('space', s.id, muted ? null : 'none') },
        { label: 'Notification Settings', icon: 'bell', hint: 'N', sub: notifyEntries('space', s.id, own) },
        deviceEntries('space', s.id),
        { label: 'Pictures', icon: 'image', sub: pictureEntries('space', s.id) },
      ],
      section ? [] : arrangeEntries(`space:${s.id}`),
      leavers.length === 1
        ? [{ label: `Leave ${noun}…`, icon: 'back', danger: true, track: 'leave space', run: leaveAs(leavers[0]!) }]
        : leavers.length > 1
          ? [
              {
                label: `Leave ${noun}`,
                icon: 'back',
                danger: true,
                track: 'leave space',
                sub: leavers.map((a): MenuEntry => ({ label: `As ${a.label}`, dot: a.color, danger: true, track: 'leave space (account)', run: leaveAs(a) })),
              },
            ]
          : [],
      [
        link && !section && { label: 'Copy Link', icon: 'link', hint: 'L', run: () => copy(link, 'Link copied') },
        { label: `Copy ${noun} ID`, icon: 'idBadge', run: () => copy(s.nativeId, 'ID copied') },
        { label: 'Copy dither-chat ID', icon: 'idBadge', run: () => copy(s.id, 'ID copied') },
      ],
    ),
  };
}

/** Whatever sits in the sidebar or the directory, by its place key ("space:…", "conversation:…", "folder:…", "person:…"). */
function placeMenu(key: string, _folder?: string, nav: Navigation = browserNavigation): MenuSpec | null {
  rev.value;
  const i = key.indexOf(':');
  const kind = key.slice(0, i);
  const id = key.slice(i + 1);
  if (kind === 'space') {
    const s = db.spaces.get(id);
    return s ? spaceMenu(s, nav) : null;
  }
  if (kind === 'conversation') {
    const c = db.conversations.get(id);
    return c ? conversationMenu(c, undefined, false, nav) : null;
  }
  if (kind === 'person') {
    const p = db.persons.get(id);
    return p ? personMenu(p, key, nav) : null;
  }
  if (kind === 'folder') return folderMenuSpec(id);
  return null;
}

/** Opens what a right-click or a held finger opens on a place: dnd.tsx calls this. Here, not in Organize.tsx, which this file imports. */
export const openPlaceMenu = (key: string, _label: string, x: number, y: number, folder?: string, nav: Navigation = browserNavigation) => openMenu({ x, y }, placeMenu(key, folder, nav), undefined, nav);

export function folderMenuSpec(id: string): MenuSpec | null {
  const f = db.folders.find((x) => x.id === id);
  return f ? { label: `${f.name} actions`, head: <div class="cm-sheet-title">{f.name}</div>, items: groups(...folderEntries(id)) } : null;
}

// ------------------------------------------------------------------ people

function canStartDirect(network?: P.Network) {
  return [...db.accounts.values()].some((a) => a.status === 'online' && a.capabilities.includes('openDirect') && (!network || a.network === network));
}

export function personMenu(p: P.PersonView, placeKey?: string, nav: Navigation = browserNavigation): MenuSpec {
  const directs = directsOf(p.id);
  const idents = p.identityIds.map((id) => db.identities.get(id)).filter((x): x is P.IdentityView => !!x);
  return {
    label: `${p.name} actions`,
    head: <div class="cm-sheet-title">{p.name}</div>,
    items: groups(
      [
        { label: 'Profile', icon: 'user', run: () => nav.go({ view: 'profile', person: p.id }) },
        !p.isSelf && directs.length > 0 && { label: 'Message', icon: 'groups', run: () => nav.go({ view: 'people', person: p.id }) },
        !p.isSelf && !directs.length && idents[0] && canStartDirect() && { label: 'Message', icon: 'groups', run: () => messageSomeone(idents[0].id, nav) },
      ],
      [
        directs.length > 0 && { label: 'Mark As Read', icon: 'check', disabled: !sumUnread(directs).unread, run: () => markAllRead(directs, p.name) },
        directs.length > 0 && { label: 'Pictures', icon: 'image', sub: pictureEntries('conversation', directs.map((c) => c.id)) },
      ],
      placeKey ? arrangeEntries(placeKey) : [],
      identityCopies(idents),
    ),
  };
}

/** One Copy entry: a handle, an id or a profile link, under each network when someone is on several. */
function identityCopies(idents: P.IdentityView[]): MenuEntry[] {
  return idents.length ? [{ label: 'Copy', icon: 'copy', sub: copyEntries(idents) }] : [];
}

/** What Copy holds: one account's handle, id and profile link, or a submenu of those per account (the profile's Copy button). */
export function copyEntries(idents: P.IdentityView[]): MenuEntry[] {
  const one = (i: P.IdentityView): MenuEntry[] => {
    const link = externalProfile(i);
    return [
      i.handle ? { label: 'Copy Username', icon: 'at', run: () => copy(i.handle!, 'Username copied') } : null,
      { label: 'Copy User ID', icon: 'idBadge', run: () => copy(i.nativeId, 'ID copied') },
      link ? { label: 'Copy Profile Link', icon: 'link', run: () => copy(link, 'Link copied') } : null,
    ].filter(Boolean) as MenuEntry[];
  };
  // Two identities on one network are told apart by their handle.
  const twice = (i: P.IdentityView) => idents.filter((x) => x.network === i.network).length > 1;
  const name = (i: P.IdentityView) => (twice(i) ? `${netName(i.network)} · ${i.handle ?? i.displayName ?? i.nativeId}` : netName(i.network));
  return idents.length === 1 ? one(idents[0]) : idents.map((i): MenuEntry => ({ label: name(i), icon: 'copy', sub: one(i) }));
}

/** An author, an avatar or a mention: the person behind it if the hub merged one, else just this identity. */
export function identityMenu(identityId: string | null | undefined, nav: Navigation = browserNavigation): MenuSpec | null {
  if (!identityId) return null;
  const ident = db.identities.get(identityId);
  const person = ident?.personId ? db.persons.get(ident.personId) : null;
  // Their nickname is this account's (docs/chats.md, Names), so it goes with the person's entries.
  if (person) {
    const m = personMenu(person, undefined, nav);
    // One of your own accounts, messaged from another of yours on its network (personMenu has no Message for you).
    const own = person.isSelf && ident && ident.network !== 'email' && messageFrom(ident.id).length > 0;
    return { ...m, items: groups(own ? [{ label: 'Message', icon: 'groups', run: () => messageSomeone(ident.id, nav) }] : [], m.items, nicknameEntries(ident)) };
  }
  if (!ident) return null;
  const name = isSelfIdentity(identityId) ? 'You' : authorName(identityId);
  return {
    label: `${name} actions`,
    head: <div class="cm-sheet-title">{name}</div>,
    items: groups(
      [
        { label: 'Profile', icon: 'user', run: () => nav.openProfile(identityId) },
        ident.network !== 'email' && messageFrom(identityId).length > 0 && { label: 'Message', icon: 'groups', run: () => messageSomeone(identityId, nav) },
      ],
      nicknameEntries(ident),
      identityCopies([ident]),
    ),
  };
}

// ------------------------------------------------------------------ accounts

// One account's menu (accountMenu, accountEntries) is in accountMenu.tsx.

/** The accounts button in the rail: every account, each with its own actions. */
export function accountsMenu(nav: Navigation = browserNavigation): MenuSpec {
  const accs = [...db.accounts.values()];
  return {
    label: 'Accounts',
    head: <div class="cm-sheet-title">Accounts</div>,
    items: groups(
      accs.map((a, i): MenuEntry => ({ label: `${netName(a.network)} · ${a.label}${a.status === 'online' ? '' : ` (${a.status})`}`, icon: 'user', hint: i < 9 ? String(i + 1) : undefined, sub: accountEntries(a, nav) })),
      [{ label: 'Accounts and Connections', icon: 'power', hint: 'A', run: () => nav.go({ view: 'accounts' }) }],
    ),
  };
}

