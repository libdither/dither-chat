import type { PictureLayout } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { callDisplay, clock, fullTime, gap, since } from '../../format.ts';
import { postKey } from '../../feed.ts';
import { singleEventAccount } from '../../eventAccount.ts';
import { announcementEvent } from '../../system.ts';
import { gifLinkOf } from '../../gifs.ts';
import { convById, isMailPlace } from '../../mail/chats.ts';
import { historyOnMenu, openHistory } from '../../messageHistory.ts';
import { authorName, chatPersonOf, convTitle, directsOf, faceOf, netName, plainBody, selfNameParts } from '../../model.ts';
import type { OriginCue } from '../../originCue.ts';
import { counting, rendered } from '../../perf.ts';
import { touchOnly } from '../../phone.ts';
import { picturesOf } from '../../pictures.ts';
import { calendarOn } from '../../plans.ts';
import { accountsRev, convNamesRev, db, identitiesRev, isSelfIdentity, readMinute } from '../../state.ts';
import { Avatar, NetGlyph } from '../bits.tsx';
import { PlanChipLazy } from '../calendar/lazy.tsx';
import { DisappearsMark } from '../Disappearing.tsx';
import { SharedPostsLazy } from '../feed/lazy.tsx';
import { DitherMark, Icon } from '../icons.tsx';
import { lazyChunk } from '../lazy.ts';
import { useLongPress } from '../longpress.ts';
import { mailLinkMenu } from '../mail/linkOut.tsx';
import { mailMessageMenu, MailWords, SubjectTag } from '../MailChat.tsx';
import { memo } from '../memo.ts';
import { attachmentMenuLazy, identityMenuLazy, imageMenuLazy, linkMenuLazy, messageMenuLazy } from '../menusLazy.ts';
import { onMenu, openMenu, type MenuResult } from '../menuState.tsx';
import { useNavigation } from '../navigation.tsx';
import { MessageBell } from '../MessageBell.tsx';
import { ContactCards, MissingFiles, QuoteFallback, ReplyQuote, SendFailures, StoryReplyLine, withoutCardLines } from '../MessageExtras.tsx';
import { swipeReply } from '../Pager.ts';
import { RouteTag } from '../Pairs.tsx';
import { PictureChip } from '../PictureSwitch.tsx';
import { PollCardLazy } from '../PollLazy.tsx';
import { ReactionBar } from '../Reactions.tsx';
import { RichFoot, RichHead, RichMarks } from '../rich/parts.tsx';
import { dayClick, TimeStamps } from '../TheirTime.tsx';
import { Ticks } from '../Ticks.tsx';
import { MsgActionsSlot } from './actions.tsx';
import { Attachments, Embeds, MediaFold, PlainGif } from './attachments.tsx';
import { Body, Edited, Moved, PendingBody, SystemLine } from './body.tsx';
import { ShiftWorthPill } from './header.tsx';

function Announcement({ m }: { m: P.MessageView }) {
  const nav = useNavigation();
  const event = () => announcementEvent(m, db.conversations.get(m.conversationId), singleEventAccount(m.network));
  return (
    <span class="msg-blast">
      <Icon name="announcement" size={12} /> Announcement to every guest
      {event() && <button type="button" class="msg-event-link" onClick={() => {
        const id = event();
        if (id) nav.go({ view: 'feed', post: postKey(m.network, id) });
      }}>View event</button>}
    </span>
  );
}

/**
 * A deleted or disappeared message the hub kept (docs/history.md): one short line in grey, so the eye passes over it.
 * The name, the words cut at the edge, and how long it stayed and when it went ("2 min later · 1h ago"). A click
 * (a tap) opens it in place, files and all; another folds it. A mention of you keeps a faint amber.
 */
function GoneLine({ m, name, picture, layout, highlight, menuProps }: { m: P.MessageView; name: string; picture: string | null | undefined; layout: PictureLayout; highlight: boolean; menuProps: Record<string, unknown> }) {
  // Its "1h ago" moves on with the minute clock.
  readMinute();
  const [open, setOpen] = useState(false);
  const g = m.gone!;
  const how = g.how === 'disappeared' ? 'Disappeared' : 'Deleted';
  const shown = { ...m, deleted: false };
  const files = m.attachments.length;
  const later = gap(g.at - m.ts);
  const went = since(g.at);
  const toggle = () => setOpen((o) => !o);
  return (
    <div
      class={`msg msg-gone ${open ? 'open' : ''} ${m.mentionsSelf ? 'to-you' : ''} ${highlight ? 'flash' : ''}`}
      id={`m-${m.id}`}
      data-how={g.how}
      role="button"
      tabindex={0}
      aria-expanded={open}
      aria-label={open ? undefined : `${how} message from ${name}, ${later} after it was sent, ${went === 'now' ? 'just now' : `${went} ago`}`}
      // Open, a link, a file or a spoiler does its own thing; anywhere else folds it again.
      onClick={(e) => !(open && (e.target as HTMLElement).closest?.('a, button, [data-att], .spoiler, video, audio')) && toggle()}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && (e.preventDefault(), toggle())}
      {...menuProps}
    >
      <span class="msg-gone-face">
        <Avatar id={m.authorId || m.id} name={name} url={picture} size={18} />
      </span>
      <span class="msg-gone-who">{name}</span>
      <div class="msg-gone-text">
        {m.body ? <Body m={shown} /> : <span class="msg-gone-files">{files === 1 ? 'a file' : `${files} files`}</span>}
        {open && <Attachments m={shown} layout={layout} />}
      </div>
      <span class="msg-gone-mark" title={`${how} ${fullTime(g.at)}`}>
        <Icon name={g.how === 'disappeared' ? 'clock' : 'trash'} size={10} />
        {later} later · {went === 'now' ? 'just now' : `${went} ago`}
      </span>
    </div>
  );
}

function Marks({ m }: { m: P.MessageView }) {
  return (
    <>
      {m.pinned && (
        <span class="msg-pin" title="Pinned">
          <Icon name="pin" size={11} />
        </span>
      )}
      <RichMarks m={m} />
    </>
  );
}

/**
 * Where your own message came from when sent outside dither-chat: quiet `· <Net> app` on switch, a faint glyph on
 * consecutive turns, and a slim inline divider when origin changes inside a single-avatar grouped burst.
 */
function OriginHead({ m, cue, hasRouteGlyph }: { m: P.MessageView; cue: 'head-switch' | 'head-whisper'; hasRouteGlyph?: boolean }) {
  const net = netName(m.network);
  const title = `Sent from ${net}, not dither-chat`;
  const open = (e: MouseEvent) => openHistory(m, 'all', (e.currentTarget as HTMLElement).getBoundingClientRect());
  const glyph = hasRouteGlyph ? <Icon name="external" size={10} /> : <NetGlyph network={m.network} size={10} decorative />;
  if (cue === 'head-whisper') {
    return (
      <button class="msg-origin whisper" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
        {glyph}
      </button>
    );
  }
  return (
    <button class="msg-origin switch" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
      {glyph}
      <span>{net} app</span>
    </button>
  );
}

function OriginInline({ m, cue }: { m: P.MessageView; cue: 'inline-platform' | 'inline-dither' }) {
  const open = (e: MouseEvent) => openHistory(m, 'all', (e.currentTarget as HTMLElement).getBoundingClientRect());
  if (cue === 'inline-dither') {
    const title = 'Back in dither-chat';
    return (
      <button class="msg-origin-div dither" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
        <DitherMark size={10} />
        <span>dither-chat · {clock(m.ts)}</span>
      </button>
    );
  }
  const net = netName(m.network);
  const title = `Sent from ${net}, not dither-chat`;
  return (
    <button class="msg-origin-div" title={title} aria-label={title} onClick={open} onContextMenu={historyOnMenu(m, 'all')}>
      <NetGlyph network={m.network} size={10} decorative />
      <span>{net} app · {clock(m.ts)}</span>
    </button>
  );
}

/**
 * Drawn again only when its props change (memo.ts) or a name or setting does (`metaRev`): a message arriving draws
 * itself and the one before it, not the whole timeline. The timeline looks up what it would read that changes with
 * each message: `target`, the message it replies to (a map per render, not a search per message); `thread`, its
 * thread's conversation. `onQuote` shows the quoted message. In a person's chat over several routes (ui/Pairs.tsx):
 * `who`, the author's account's own name (theirs or yours; their picture is the account's too), and `whoIdent`, the
 * account's identifier where another account on the same side shares that name; `net`, the network's badge on the
 * picture, where it would differ between the routes; `tag`, where the route changes, what of the route the head does
 * not say, after the time, which `onTag` sends through. Pictures (docs/pictures.md): `pictures`, how this chat
 * draws them; `run`, the messages whose pictures this one draws after its own, when it ends a run of them; `absorbed`,
 * a message of a run whose pictures the run's last message draws.
 */
export const MessageItem = memo(function MessageItem({ m, opened, grouped, onReply, onQuote, highlight, editing: isEditing, referenced, onUnshade, target, onPage, thread, who, whoIdent, net, tag, onTag, pictures, run, absorbed, chipRun, subject, quoteAbove, cameSince, saving, deleting, originCue }: { m: P.MessageView; opened: boolean; grouped: boolean; onReply: (m: P.MessageView) => void; onQuote: (id: string) => void; highlight: boolean; editing?: boolean; referenced?: boolean; onUnshade?: (id: string) => void; target: P.MessageView | null; onPage?: (id: string) => P.MessageView | undefined; thread: P.ConversationView | null; who?: string; whoIdent?: string; net?: boolean; tag?: boolean; onTag?: (convId: string) => void; pictures: PictureLayout; run?: P.MessageView[]; absorbed?: boolean; chipRun?: P.MessageView[]; subject?: boolean; quoteAbove?: boolean; cameSince?: boolean; saving?: string; deleting?: boolean; originCue?: OriginCue }) {
  const nav = useNavigation();
  if (counting) rendered('MessageItem');
  identitiesRev.value;
  accountsRev.value;
  // A route shows the conversation's accounts and peer. Following its whole row would redraw
  // every tagged message for a new last message or a read.
  const needsRoute = net || tag || m.kind === 'call';
  if (needsRoute) convNamesRev.value;
  // On a touch screen the action bar (it shows on hover) and the tooltips are not drawn: a long-press opens the same
  // actions. That is a third of a message's DOM nodes on a phone (docs/perf.md).
  const hover = !touchOnly.value;
  const author = m.authorId ? db.identities.get(m.authorId) : null;
  const self = isSelfIdentity(m.authorId);
  const selfHead = self && who === undefined ? selfNameParts(m.authorId) : null;
  // In a person's chat, each account by its own name and picture (`who`); elsewhere by the person's (or your self display mode).
  const name = who ?? (selfHead ? selfHead.name : authorName(m.authorId));
  const ident = whoIdent ?? selfHead?.sub;
  // Their face elsewhere (model.ts faceOf): with the network's badge where the picture is from another network's account.
  const face = who !== undefined && !self ? null : faceOf(m.authorId);
  const picture = face ? face.url : author?.avatar;
  const faceElsewhere = !!face?.network && face.network !== m.network && !self;
  const conv = !needsRoute ? undefined : isMailPlace(m.conversationId) ? convById(m.conversationId) : db.conversations.peek(m.conversationId);
  const chatPerson = tag ? chatPersonOf(conv) : null;
  // A mail message (mail/chats.ts): its subject is its tag, its words are plain text, and it has mail's menu.
  const mail = m.mail;
  const reply = () => onReply(m);
  // Right-click or hold: the innermost thing that has a menu of its own (a file, a link, a person), else the message.
  const menuAt = (target: EventTarget | null): MenuResult => {
    const el = target as HTMLElement | null;
    const att = el?.closest<HTMLElement>('[data-att]');
    if (att && !mail) {
      // A picture of the run this message draws is its own message's (ui/Pictures.tsx data-msg).
      const owner = (att.dataset.msg && run?.find((x) => x.id === att.dataset.msg)) || m;
      const a = owner.attachments[Number(att.dataset.att)];
      const pics = (run ?? [m]).flatMap(picturesOf).map(({ a: x }) => ({ url: x.url, name: x.name, width: x.width, height: x.height }));
      if (a) return attachmentMenuLazy(a, owner, pics, owner === m ? reply : () => onReply(owner), onQuote, nav);
    }
    const img = el?.closest<HTMLImageElement>('img.embed-image');
    if (img) return imageMenuLazy(img.src, null, m, reply, onQuote, nav);
    const user = el?.closest<HTMLElement>('[data-user], [data-identity]');
    if (user) {
      const id = user.dataset.identity ?? db.identityByNative.get(`${m.network}:${user.dataset.user}`);
      if (id && db.identities.get(id)) return identityMenuLazy(id, nav);
    }
    const link = el?.closest<HTMLAnchorElement>('a[href]');
    const targetLink = link && /^(https?|tel|mailto):$/.test(link.protocol);
    if (mail) {
      const menu = mailMessageMenu(m, reply);
      return targetLink ? mailLinkMenu(link, m.id, menu) : menu;
    }
    return targetLink ? linkMenuLazy(link.href, m, reply, onQuote, link.textContent ?? '', nav) : messageMenuLazy(m, reply, onQuote, undefined, nav);
  };
  const press = useLongPress((e) => openMenu({ x: e.clientX, y: e.clientY }, menuAt(e.target), undefined, nav));
  const menuProps = { ...press, onContextMenu: (e: MouseEvent) => onMenu(() => menuAt(e.target), nav)(e) };

  if (m.kind === 'system')
    return (
      <div class={`msg system${highlight ? ' flash' : ''}${deleting ? ' deleting' : ''}`} id={`m-${m.id}`} {...menuProps}>
        <SystemLine m={m} onPage={onPage} /> <span class="msg-time">{clock(m.ts)}</span>
        {!m.deleted && !!m.attachments.length && <Attachments m={m} layout={pictures} />}
        {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        <ReactionBar m={m} />
      </div>
    );

  if (m.kind === 'call') {
    const info = callDisplay(m.body);
    const showDir = conv?.shape === 'direct' && !info.explicit;
    const hasRoute = !!(conv && chatPerson && onTag);
    return (
      <div class={`msg call ${highlight ? 'flash' : ''} ${referenced ? 'referenced' : ''} ${cameSince ? 'came-since' : ''} ${deleting ? 'deleting' : ''}`} id={`m-${m.id}`} {...menuProps}>
        <span class={`call-chip ${info.missed ? 'missed' : ''}`}>
          <Icon name={info.missed ? 'phoneOff' : info.video ? 'camera' : 'phone'} size={13} />
          {showDir && <span class="call-dir">{self ? 'Outgoing' : 'Incoming'}</span>}
          <Body m={{ ...m, body: info.text }} />
          {net && !hasRoute && <NetGlyph network={m.network} size={12} />}
        </span>
        {hasRoute && <RouteTag c={conv} directs={directsOf(chatPerson.id)} side={self ? 'mine' : who !== undefined ? 'theirs' : 'other'} onPick={() => onTag(conv.id)} />}
        <span class="msg-time" title={hover ? fullTime(m.ts) : undefined}>
          {clock(m.ts)}
        </span>
        {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        <ReactionBar m={m} />
      </div>
    );
  }

  // A deleted or disappeared message the hub kept: one short grey line the eye passes over (docs/history.md).
  if (m.deleted && m.gone?.kept && !mail) return <GoneLine m={m} name={name} picture={picture} layout={pictures} highlight={highlight} menuProps={menuProps} />;

  // On a touch screen, the chip that switches a run of two or more pictures: on the run's first row (`chipRun`), or on
  // a message with several pictures of its own.
  const chipOn = chipRun ?? (!run && !absorbed && m.attachments.length > 1 ? [m] : undefined);
  const chip = !hover && !!chipOn && !m.deleted && !m.forward && chipOn.reduce((k, x) => k + picturesOf(x).length, 0) > 1;
  // Your message's ticks, after its text.
  const ticks = m.receipts && isSelfIdentity(m.authorId) ? <Ticks m={m} /> : null;
  // A Discord GIF: just the GIF, with no link or card (docs/media-kinds.md "GIFs").
  const gif = !m.deleted && !m.forward && !m.poll ? gifLinkOf(m) : null;
  const tier = !mail && !self && !m.deleted && m.triage?.decision;
  const bell = tier && tier !== 'silent' ? tier : undefined;
  const onMsgClick =
    referenced && onUnshade
      ? (e: MouseEvent) => {
          if (window.getSelection()?.toString()) return;
          const el = e.target as HTMLElement | null;
          if (el?.closest('a, button, img, video, audio, input, textarea, .spoiler, .media-morph, .embed, .reaction, .msg-actions, [data-att], .reply-quote, .msg-author, .msg-time-opens, .msg-changed')) return;
          onUnshade(m.id);
        }
      : undefined;
  return (
    <div
      class={`msg ${grouped ? 'grouped' : target || m.quote ? '' : 'head'} ${m.mentionsSelf ? 'mentioned' : ''} ${highlight ? 'flash' : ''} ${isEditing ? 'editing' : ''} ${referenced ? 'referenced' : ''} ${m.blast ? 'blast' : ''} ${cameSince ? 'came-since' : ''} ${deleting ? 'deleting' : ''}`}
      id={`m-${m.id}`}
      tabIndex={hover ? -1 : undefined}
      ref={(el) => void (el && swipeReply.set(el, () => onReply(m)))}
      onClick={onMsgClick}
      {...menuProps}
    >
      {target && <ReplyQuote m={m} target={target} onQuote={onQuote} />}
      {!target && m.quote && <QuoteFallback m={m} />}
      <div class="msg-gutter">
        {grouped ? (
          // Pointing shows the full date and time; a click on another's opens their usual day (ui/TheirTime.tsx).
          <span class={`msg-time-hover${hover && !self && m.authorId ? ' msg-time-opens' : ''}`} title={hover ? fullTime(m.ts) : undefined} {...(hover && !self ? dayClick(m, name, 'yours') : {})}>
            {clock(m.ts)}
          </span>
        ) : (
          <button class="avatar-btn" data-identity={m.authorId ?? undefined} onClick={() => nav.openProfile(m.authorId)} aria-label={`Profile of ${name}`}>
            <Avatar id={(face ? face.id : m.authorId) || m.authorId || m.id} name={name} url={picture} size={36} network={net || faceElsewhere ? m.network : undefined} accountIds={net ? conv?.vantages.map((v) => v.accountId) : undefined} />
          </button>
        )}
      </div>
      <div class={chip ? 'msg-main has-pchip' : 'msg-main'}>
        {opened && bell && <MessageBell m={m} tier={bell} />}
        {/* A phone's switch for a run of pictures: top right, the words wrap round it (ui/PictureSwitch.tsx). */}
        {chip && <PictureChip runKey={chipOn![0].id} convId={m.conversationId} layout={pictures} />}
        {!grouped && (
          <div class="msg-head">
            <span class={`msg-author ${self ? 'self' : ''}`} data-identity={m.authorId ?? undefined} role="link" tabindex={0} onClick={() => nav.openProfile(m.authorId)} onKeyDown={(e) => e.key === 'Enter' && nav.openProfile(m.authorId)} title={author ? `${author.nickname ? `${author.nickname} (your nickname; their name: ${author.displayName ?? author.handle ?? author.nativeId})` : (author.displayName ?? '')} ${author.handle ? '· ' + author.handle : ''} on ${netName(author.network)}` : ''}>
              {name}
            </span>
            {ident && (
              <span class="msg-ident" title={`${name} on ${netName(m.network)}`}>
                {ident}
              </span>
            )}
            {author?.isBot && <span class="bot-tag">BOT</span>}
            {/* A text from a Signal backup (SMS or MMS) heads its own run, so the mark covers each of them. */}
            {m.sms && (
              <span class="msg-sms" title={`Sent as ${m.sms.toUpperCase()}, not over ${netName(m.network)}`}>
                {m.sms.toUpperCase()}
              </span>
            )}
            {/* Theirs beside yours where their clock differs (ui/TheirTime.tsx); a click on either shows their usual day. */}
            {self || !m.authorId ? (
              <span class="msg-time" title={hover ? fullTime(m.ts) : undefined}>
                {clock(m.ts)}
              </span>
            ) : (
              <TimeStamps m={m} name={name} hover={hover} />
            )}
            {/* A person's chat (ui/Pairs.tsx): where the route changes, which one, quietly. A click sends through it. */}
            {mail ? (subject || mail.only) && <SubjectTag m={m} tag={!!subject} /> : conv && chatPerson && onTag && <RouteTag c={conv} directs={directsOf(chatPerson.id)} side={self ? 'mine' : who !== undefined ? 'theirs' : 'other'} onPick={() => onTag(conv.id)} />}
            {(originCue === 'head-switch' || originCue === 'head-whisper') && <OriginHead m={m} cue={originCue} hasRouteGlyph={!!(conv && chatPerson && onTag && net)} />}
            {(m.editedTs || m.edits) && !saving && !deleting && <Edited m={m} />}
            {saving && <span class="msg-edited msg-inflight">Saving…</span>}
            {deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
            {m.movedAt && <Moved m={m} />}
            <DisappearsMark m={m} self={self} />
            <Marks m={m} />
            <ShiftWorthPill m={m} self={self} bot={!!author?.isBot} repliedToSelf={!!target && isSelfIdentity(target.authorId)} />
            {m.encryptionWarning && (
              <span class="msg-e2ee-warning" title={m.encryptionWarning} aria-label={m.encryptionWarning}>
                <Icon name="alert" size={12} />
              </span>
            )}
          </div>
        )}
        {grouped && (originCue === 'inline-platform' || originCue === 'inline-dither') && <OriginInline m={m} cue={originCue} />}
        {grouped && <ShiftWorthPill m={m} self={self} bot={!!author?.isBot} repliedToSelf={!!target && isSelfIdentity(target.authorId)} />}
        {mail ? (
          <MailWords m={m} quoteAbove={quoteAbove} />
        ) : saving ? (
          <>
            <PendingBody body={saving} conversationId={m.conversationId} />
            <Attachments m={m} run={run} absorbed={absorbed} layout={pictures} switchable collapsible />
          </>
        ) : m.forward && !m.deleted ? (
          <ForwardCardLazy m={m}>
            <RichHead m={m} />
            <Body m={m.forward.text !== undefined ? { ...m, body: m.forward.text } : m} tail={ticks} />
            <Attachments m={m} layout={pictures} />
            <Embeds m={m} />
            <SharedPostsLazy m={m} />
            <InviteCardsLazy m={m} body={m.forward.text ?? m.body} />
            <RichFoot m={m} />
          </ForwardCardLazy>
        ) : (
          <>
            {m.blast && <Announcement m={m} />}
            <RichHead m={m} />
            <StoryReplyLine m={m} />
            {m.poll ? <PollCardLazy m={m} fallback={<Body m={m} />} /> : gif ? null : <Body m={m.contacts ? withoutCardLines(m) : m} tail={ticks} />}
            <Attachments m={m} run={run} absorbed={absorbed} layout={pictures} switchable collapsible />
            <MissingFiles m={m} />
            <ContactCards m={m} />
            {gif ? (
              <MediaFold stateKey={`tl:gif:${m.id}`} label={gif.title ? `GIF: ${gif.title}` : 'GIF'} clickToFold>
                <PlainGif e={gif} m={m} />
              </MediaFold>
            ) : (
              <Embeds m={m} collapsible />
            )}
            <SharedPostsLazy m={m} />
            <InviteCardsLazy m={m} body={m.body} />
            <RichFoot m={m} />
          </>
        )}
        <SendFailures m={m} />
        {ticks && (!m.body || gif || m.deleted || (m.poll && !m.forward)) && <span class="msg-marks">{ticks}</span>}
        {grouped && (m.editedTs || m.edits) && !saving && !deleting && <Edited m={m} />}
        {grouped && saving && <span class="msg-edited msg-inflight">Saving…</span>}
        {grouped && deleting && <span class="msg-edited msg-inflight">Deleting…</span>}
        {grouped && m.movedAt && <Moved m={m} />}
        {grouped && <DisappearsMark m={m} self={self} />}
        {grouped && (m.pinned || m.rich?.silent || m.rich?.marks) && (
          <span class="msg-marks">
            <Marks m={m} />
          </span>
        )}
        <ReactionBar m={m} />
        {/* A plan the calendar found in this message (docs/calendar.md): nothing at all on a hub without a calendar. */}
        {calendarOn && <PlanChipLazy messageId={m.id} />}
        {thread && (
          <button class="thread-chip" onClick={() => nav.openConv(thread)}>
            <Icon name="thread" size={13} />
            <b>{convTitle(thread)}</b>
            <span>{thread.lastMessage ? `${authorName(thread.lastMessage.authorId)}: ${plainBody(thread.lastMessage.text, thread.network)}` : 'Open thread'}</span>
          </button>
        )}
      </div>
      {hover && (
        <MsgActionsSlot
          m={m}
          bell={opened ? undefined : bell}
          mail={mail}
          saving={!!saving}
          deleting={deleting}
          reply={reply}
          onReply={onReply}
          onQuote={onQuote}
          referenced={referenced}
          onUnshade={onUnshade}
        />
      )}
    </div>
  );
});

const forwardChunk = lazyChunk(() => import('../Forward.tsx'));
function ForwardCardLazy({ m, children }: { m: P.MessageView; children: ComponentChildren }) {
  const Card = forwardChunk.use(true).mod?.ForwardCard;
  return Card ? <Card m={m}>{children}</Card> : <>{children}</>;
}

const inviteCardChunk = lazyChunk(() => import('../InviteCard.tsx'));
function InviteCardsLazy({ m, body }: { m: P.MessageView; body: string }) {
  const maybe = !!(body && (body.includes('://') || body.includes('discord.gg') || body.includes('t.me/') || body.includes('matrix.to')));
  const C = inviteCardChunk.use(maybe).mod?.InviteCards;
  return maybe && C ? <C m={m} body={body} /> : null;
}
