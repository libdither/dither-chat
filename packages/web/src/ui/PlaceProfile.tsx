/**
 * A conversation's or a space's profile (docs/profile.md, docs/group-settings.md): the same frame as a person's
 * (ProfileShell.tsx). What it is and its description, its settings, pins and members on the left; how you are there
 * (whose view, notifications, the invite link, who may do what, the details) on the right. Everything editable only
 * where the network says your account may, with the reason where it may not.
 */
import type * as P from '@dither-chat/protocol';
import { ABOUT_LABEL, ABOUT_RULES, NETWORK_META, RULE_LABEL, RULE_LEVELS } from '@dither-chat/protocol';
import type { AboutSection } from '../routes.ts';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { fullTime } from '../format.ts';
import { AUTOMATIC, channelsUnder, convTitle, deepLink, effectiveLevel, heldHere, netName, OLDER_RULE, ruleHelp, ruleOn, spaceLink, unreadOf } from '../model.ts';
import { api, db, go, href, isSelfIdentity, markRead, openMessage, rev, setRule } from '../state.ts';
import { AccountChip, Empty, variantIcon } from './bits.tsx';
import { copy } from './menuState.tsx';
import { EditableText, InviteSection, MembersSection, PinnedSection, RulesList, SettingRow, settingKeys, useAbout, valueText, type AboutTarget } from './About.tsx';
import { openPalette } from './Palette.tsx';
import { HistoryCard } from './HistoryCard.tsx';
import { retention, setShowIn } from '../history.ts';
import { Icon } from './icons.tsx';
import { Picker } from './kit/index.ts';
import { conversationMenu, spaceMenu } from './menus.tsx';
import { Action, Card, Columns, Facts, Hero, ProfilePage, Tag, viewPicture } from './ProfileShell.tsx';
import { openConv } from '../opening.ts';
import { Loading } from './Loader.tsx';
import { peopleExtras } from './peopleExtras.ts';
import { ResetSessionCard } from './ResetSession.tsx';
import { canIndex, startIndexing } from '../indexjobs.ts';
import { NetworkMute } from './NetworkMute.tsx';
import { VoicePeople } from './Ringing.tsx';
import { useServerParts } from './ServerPartsLazy.tsx';
import { useFrozenParts } from './FrozenPartsLazy.tsx';
import { openLeaveSpace } from '../servers.ts';
import { Stories } from './StoriesLazy.tsx';
import { useThreadParts } from './ThreadsLazy.tsx';
import { useModeration } from './ModerationLazy.tsx';
import { usePictureEditor } from './PictureEditorLazy.tsx';
import type { PictureStart, PictureTarget } from './PictureEditor.tsx';
import { MentionFinds } from './MentionFinds.tsx';
import './Profile.css';

/** "Seen 12 of 1,287 listed (1%) · 214 online": honest about how little that may be. */
function coverageText(c: P.MemberCoverageView): string {
  const seen = c.seen.toLocaleString();
  if (!c.total) return c.seen ? `Seen ${seen}; no member count from the network yet` : 'None seen yet';
  const f = c.fraction ?? 0;
  const pct = f > 0 && f < 0.01 ? 'under 1%' : `${Math.round(f * 100)}%`;
  return `Seen ${seen} of ${c.total.toLocaleString()} listed (${pct})${c.online != null ? ` · ${c.online.toLocaleString()} online when counted` : ''}`;
}

export function PlaceProfile({ kind, id, onBack, section, account }: { section?: AboutSection; account?: string; kind: AboutTarget['kind']; id: string; onBack: () => void }) {
  rev.value;
  const conv = kind === 'conversation' ? db.conversations.get(id) : undefined;
  const space = kind === 'space' ? db.spaces.get(id) : undefined;
  const { view, changes, stories, bundleLoading, error, busy, as, setAs, change, replace } = useAbout({ kind, id }, account);
  // A server's scheduled events (ServerParts.tsx): how many, for the Events button.
  const [events, setEvents] = useState(0);
  const sp = useServerParts((kind === 'space' && db.spaces.get(id)?.kind === 'community') || !!view?.leaving || !!view?.nick || !!view?.invite?.options);
  const frozen = space?.frozen ?? conv?.frozen ?? null;
  const fp = useFrozenParts(!!frozen);
  // A thread's following, archiving and locking; a group's owner, removing and its picture (Threads.tsx).
  const tp = useThreadParts(!!view?.thread || !!view?.ownership);
  // Moderating, your label, leaving as the only admin (Moderation.tsx): a chunk loaded only where they apply.
  const md = useModeration(!!view && (!!view.moderation || !!view.label || !!view.leaving?.needsAdmin || !!view.leaving?.canForget));
  const [leavingHere, setLeavingHere] = useState(false);
  // A new picture (PictureEditor.tsx): the big picture opens it where the About says this account may change it.
  const pe = usePictureEditor(!!view?.fields.avatar?.canEdit);
  const [picturing, setPicturing] = useState<PictureStart | null>(null);
  // The editor's target, kept while it is open: the About is asked again as the picture changes.
  const editing = useRef<PictureTarget | null>(null);
  // Add people (docs/group-settings.md): the palette's picker for this group, as the account this page is seen as.
  const addPeople = () => view && kind === 'conversation' && openPalette({ kind: 'add', conversationId: id, accountId: view.accountId, adding: view.adding, onDone: replace });
  const network = (conv ?? space)?.network;
  const scroll = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  useLayoutEffect(() => {
    if (!section || !scroll.current || !view || focused.current || (account && account !== view.accountId)) return;
    const selectors: Partial<Record<AboutSection, string>> = {
      name: '.pf-hero', avatar: '.pf-hero', info: '.pf-about', topic: '.pf-about', invite: '.pf-invite',
      pins: '.pf-pins', members: '.pf-members', permissions: '.pf-permissions', session: '.pf-session',
    };
    const selector = Object.hasOwn(selectors, section) ? selectors[section] : undefined;
    const row = selector ? scroll.current.querySelector<HTMLElement>(selector)
      : [...scroll.current.querySelectorAll<HTMLElement>('[data-key]')].find(el => el.dataset.key === section);
    if (!row) return;
    focused.current = true;
    row.tabIndex = -1;
    row.classList.add('pf-notice-focus');
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'center' });
  }, [section, account, view, sp]);
  if (!network)
    return (
      <ProfilePage title="About" label="About" onBack={onBack}>
        <Empty icon="info" title="Nothing by that id" />
      </ProfilePage>
    );

  const title = conv ? convTitle(conv) : space!.name;
  const noun = view?.noun ?? (space ? (space.kind === 'section' ? NETWORK_META[network].sectionNoun : NETWORK_META[network].spaceNoun) : conv!.shape === 'direct' ? 'Chat' : 'Conversation');
  const f = view?.fields ?? {};
  const keys = settingKeys(network, kind, f);
  const picture = (f.avatar?.value as string | null | undefined) ?? conv?.avatar ?? space?.icon ?? null;
  const accountIds = conv ? conv.vantages.map((v) => v.accountId) : (space?.accountIds ?? []);
  const members = view?.members ? (view.members.total ?? view.members.list.length) : (conv?.participantIds.length ?? 0);
  const peer = conv?.shape === 'direct' && conv.peerPersonId ? db.persons.get(conv.peerPersonId) : null;
  // Its channels, not the threads and topics under them, latest first.
  const channels = space ? channelsUnder(space.id) : [];
  const link = conv ? (deepLink(conv) ?? `${location.origin}${location.pathname}${href({ view: 'inbox', conv: conv.id })}`) : space ? spaceLink(space) : null;
  const ruleOf = ruleOn(kind, id);
  const eff = conv ? effectiveLevel(conv) : null;
  const unread = conv ? unreadOf(conv).unread : 0;
  // A section is a community's category: the community is what gets indexed.
  const indexable = space?.kind !== 'section' && conv?.shape !== 'self' && canIndex(kind, id);
  // A group's own picture call where the account has it (it can also take the picture away), else the About change.
  const viaGroup = conv?.shape === 'group' && !!view?.accountId && !!db.accounts.get(view.accountId)?.capabilities.includes('groupPicture');
  const picTarget =
    pe && view?.fields.avatar?.canEdit ? pe.placeTarget({ kind, id, name: title, network, view, current: picture, viaGroup, square: conv?.shape !== 'direct', onDone: replace }) : null;
  editing.current = picturing ? (picTarget ?? editing.current) : null;

  const safetyAccount = as ?? (accountIds.length === 1 ? accountIds[0] : undefined);
  const peers = conv?.participantIds.filter(i => !isSelfIdentity(i));
  const safetyPeer = conv?.network === 'signal' && conv.shape === 'direct' && !conv.nativeId?.startsWith('sms:') && safetyAccount &&
    db.accounts.get(safetyAccount)?.capabilities.includes('safetyNumbers') && peers?.length === 1 && peers[0];
  const hero = (
    <Hero
      id={id}
      name={title}
      picture={picture}
      square={conv?.shape !== 'direct'}
      network={network}
      onPicture={picTarget ? (e) => pe!.pictureMenu(e, picTarget, setPicturing, picture ? () => viewPicture(picture, title) : undefined) : undefined}
      title={<EditableText setting={f.name} fallback={title} label="Name" busy={busy === 'name'} big onSave={(v) => change({ key: 'name', value: v }, 'Name changed')} max={ABOUT_RULES[network].nameMax} />}
      sub={
        <span class="pf-kind">
          {netName(network)} {noun.toLowerCase()}
          {members > 0 && ` · ${members.toLocaleString()} member${members === 1 ? '' : 's'}`}
          {space && channels.length > 0 && ` · ${channels.length} channel${channels.length === 1 ? '' : 's'}`}
        </span>
      }
      tags={
        <>
          {frozen && <Tag icon="snowflake" tone="accent">Frozen archive</Tag>}
          {(conv?.encrypted || f.encrypted?.value === true) && <Tag icon="lock">End-to-end encrypted</Tag>}
          {f.nsfw?.value === true && <Tag tone="warn">Age-restricted</Tag>}
          {f.announceOnly?.value === true && <Tag>Only admins send</Tag>}
          {view?.you?.role && <Tag tone="accent">You: {view.you.role}</Tag>}
          {ruleOf === 'none' && <Tag icon="bellOff" tone="muted">Muted</Tag>}
        </>
      }
      actions={
        <>
          {conv && <Action primary icon="send" label={conv.shape === 'direct' ? 'Open chat' : 'Open'} onClick={() => openConv(conv)} />}
          {space && <Action primary icon="layers" label={`Open ${noun.toLowerCase()}`} onClick={() => go({ view: 'space', space: space.id })} />}
          {peer && <Action icon="user" label="Their profile" onClick={() => go({ view: 'profile', person: peer.id })} />}
          {safetyPeer && safetyAccount && <Action icon="lock" label="Review safety number" onClick={() => go({
            view: 'profile', ...(peer ? { person: peer.id } : { identity: safetyPeer }), safety: { peer: safetyPeer, accountId: safetyAccount, conversationId: id },
          })} />}
          {conv && view?.adding?.can && <Action icon="userPlus" label={view.adding.mode === 'invite' ? 'Invite people' : 'Add people'} onClick={addPeople} />}
          {conv && unread > 0 && <Action icon="check" label="Mark read" onClick={() => markRead(conv.id)} />}
          <Action icon={ruleOf === 'none' ? 'bell' : 'bellOff'} label={ruleOf === 'none' ? 'Unmute' : 'Mute'} onClick={() => setRule(kind, id, ruleOf === 'none' ? null : 'none')} />
          {conv && <Action icon="search" label="Search" onClick={() => go({ view: 'search', q: `in:${conv.id}` })} />}
          {link && <Action icon="link" label="Copy link" onClick={() => copy(link, 'Link copied')} />}
          {space?.kind === 'community' && events > 0 && <Action icon="calendar" label="Events" title="Its scheduled events" onClick={() => document.getElementById('srv-events')?.scrollIntoView({ behavior: 'smooth', block: 'start' })} />}
          {frozen && fp && (
            <Action
              primary
              icon="plus"
              label={`Rejoin ${noun.toLowerCase()}`}
              onClick={() => void fp.rejoinPlace(kind, id, title, network, frozen)}
            />
          )}
          {!frozen && view?.leaving && (
            <Action
              icon="back"
              label="Leave"
              title={view.leaving.can ? `Leave this ${noun.toLowerCase()}` : view.leaving.reason}
              onClick={() =>
                kind === 'space' && space?.kind === 'community'
                  ? openLeaveSpace(space.id, view.accountId ?? undefined)
                  : view.leaving!.can && (view.leaving!.needsAdmin || view.leaving!.canForget) && md
                    ? setLeavingHere(true)
                    : void sp?.leavePlace(kind, id, title, view)
              }
            />
          )}
          {indexable && <Action icon="archive" label="Index…" kind="index" title={`Index this ${noun.toLowerCase()}: its whole history, and its members`} onClick={() => startIndexing(kind, id)} />}
          <Action icon="more" label="More" menu={() => (conv ? conversationMenu(conv) : spaceMenu(space!))} />
        </>
      }
    />
  );

  const main = (
    <>
      {space?.kind === 'community' && sp && <sp.GateCard spaceId={space.id} accountId={view?.accountId} />}
      <Card title="About" icon="info" class="pf-about">
        {f.topic || view === null ? (
          <EditableText setting={f.topic} fallback={conv?.topic ?? space?.topic ?? ''} label="Description" multiline busy={busy === 'topic'} onSave={(v) => change({ key: 'topic', value: v }, 'Description changed')} max={ABOUT_RULES[network].topicMax} />
        ) : (
          <p class="pf-empty">{conv?.topic ?? space?.topic ?? `${netName(network)} keeps no description for this ${noun.toLowerCase()}.`}</p>
        )}
        {conv && (conv.variant === 'voice' || conv.variant === 'stage') && <VoicePeople conversationId={conv.id} size={24} names />}
        {error && <p class="about-error">{error}</p>}
        {!view && !error && <Loading inline label={`Asking ${netName(network)}…`} />}
        {view?.stale && (
          <p class="pf-stale">
            <Icon name="alert" size={12} /> {view.stale}
          </p>
        )}
        <Facts rows={(view?.facts ?? []).map((x): [string, string] => [x.label, x.value])} />
      </Card>

      {space?.kind === 'community' && sp && <sp.EventsCard id="srv-events" spaceId={space.id} accountId={view?.accountId} onCount={setEvents} />}

      {view && keys.length > 0 && (
        <Card title="Settings" icon="settings" class="pf-settings">
          {keys.map((k) => (
            <SettingRow network={network} k={k} s={f[k]!} busy={busy === k} onChange={(v) => change({ key: k, value: v } as P.AboutChange, `${ABOUT_LABEL[k]}: ${valueText(k, v)}`)} />
          ))}
        </Card>
      )}

      {view?.pinned && (view.pinned.messages.length + view.pinned.missing > 0 || view.pinned.canEdit || section === 'pins') && (
        <div class="pf-card pf-embed pf-pins">
          <PinnedSection p={view.pinned} network={network} onOpen={(m) => openMessage(m.conversationId, m.id)} onUnpin={(m) => change({ key: 'pin', message: m.nativeId, remove: true })} />
        </div>
      )}

      {space && channels.length > 0 && (
        <Card title="Channels" icon="hash" count={channels.length}>
          <div class="pf-rows">
            {channels
              .slice(0, 12)
              .map((c) => (
                <button class="pf-row" onClick={() => openConv(c)}>
                  <span class="pf-chan-icon">
                    <Icon name={variantIcon(c.variant, c.shape)} size={16} />
                  </span>
                  <span class="pf-row-text">
                    <b>{convTitle(c)}</b>
                    {c.topic && <small>{c.topic}</small>}
                  </span>
                </button>
              ))}
          </div>
        </Card>
      )}

      {view?.members && (
        <div class="pf-card pf-embed pf-members">
          <MembersSection m={view.members} adding={view.adding} onAdd={addPeople} extra={md && view.moderation ? (x) => md.memberEntries(view, x, replace) : undefined} />
        </div>
      )}
      <HistoryCard path={`/api/${kind === 'space' ? 'spaces' : 'conversations'}/${id}/changes`} network={network} prefetched={changes} defer={bundleLoading} />
    </>
  );

  const GroupBlock = conv?.shape === 'group' ? peopleExtras()?.GroupBlock : undefined;
  const side = (
    <>
      {frozen && fp && <fp.FrozenSpaceCard kind={kind} id={id} name={title} network={network} frozen={frozen} />}
      {leavingHere && view?.leaving && md && <md.LeaveCard kind={kind} id={id} name={title} view={view} onCancel={() => setLeavingHere(false)} />}
      {accountIds.length > 1 && (
        <Card title="Seen as" icon="eye">
          <div class="about-as" role="radiogroup" aria-label="Whose view">
            {accountIds.map((aid) => {
              const a = db.accounts.get(aid);
              return a ? (
                <button class={`chip-btn ${(view?.accountId ?? as) === aid ? 'on' : ''}`} role="radio" aria-checked={(view?.accountId ?? as) === aid} onClick={() => setAs(aid)}>
                  <AccountChip account={a} small />
                </button>
              ) : null;
            })}
          </div>
          <p class="pf-hint">Each account may see and change different things here.</p>
        </Card>
      )}

      <Card title="Notifications" icon="bell">
        <div class="pf-level">
          <Picker
            aria-label="Notification rule"
            title="Notification rule"
            value={ruleOf ?? ''}
            onChange={(v) => setRule(kind, id, (v || null) as P.RuleLevel | null)}
            options={[
              ...(ruleOf === 'mentions' ? [{ value: 'mentions', label: OLDER_RULE, disabled: true }] : []),
              { value: '', label: AUTOMATIC },
              ...RULE_LEVELS.map((l) => ({ value: l, label: RULE_LABEL[l] })),
            ]}
          />
        </div>
        <p class="pf-hint">
          {ruleHelp(ruleOf)}.{!ruleOf && eff ? ` Now: ${heldHere(eff)}.` : ''}
        </p>
        <NetworkMute kind={kind} id={id} network={network} accountIds={accountIds} mute={(conv ?? space)?.nativeMute} />
      </Card>

      <MentionFinds kind={kind} id={id} network={network} refs={accountIds.some((a) => db.accounts.get(a)?.capabilities.includes('personRefs'))} />

      {conv && conv.shape === 'group' && <Stories conversationId={conv.id} network={conv.network} prefetched={stories} defer={bundleLoading} />}
      {conv && retention.value.adversarial && <KeptHere conversationId={conv.id} />}

      {conv && conv.shape === 'group' && view && view.blocked !== undefined && GroupBlock && (
        <GroupBlock conversationId={conv.id} network={network} blocked={view.blocked} onDone={() => void api<P.AboutView>(`/api/conversations/${conv.id}/about?fresh=1${view.accountId ? `&account=${encodeURIComponent(view.accountId)}` : ''}`).then(replace)} />
      )}

      {conv && view?.thread && tp && <tp.ThreadCard c={conv} view={view} onDone={replace} />}
      {conv && view?.ownership && tp && <tp.GroupCard c={conv} view={view} onDone={replace} />}

      {conv && <ResetSessionCard conv={conv} accountId={as} />}

      {space && view?.nick && sp && <sp.NickCard spaceId={space.id} view={view} onDone={replace} />}

      {conv && view?.label && md && <md.LabelCard view={view} onDone={replace} />}

      {view && md?.moderates(view) && <md.ModerationCard view={view} onDone={replace} />}

      {view?.invite?.options && sp && (
        <div class="pf-card pf-embed pf-invite">
          <sp.InviteLinks inv={view.invite} busy={busy === 'invite'} onChange={(c, what) => change(c, what)} />
        </div>
      )}
      {view?.invite && !view.invite.options && (
        <div class="pf-card pf-embed pf-invite">
          <InviteSection inv={view.invite} busy={busy === 'invite'} onChange={(op) => change({ key: 'invite', op }, op === 'create' ? 'New invite link made' : 'Invite link turned off')} />
        </div>
      )}

      {view?.coverage && (
        <Card title="Members seen" icon="users">
          <p>{coverageText(view.coverage)}</p>
          <p class="pf-hint">
            Only those your accounts' clients loaded on their own: message authors and the member list as it showed. Never everyone
            {view.coverage.total ? `, and ${netName(network)} lists at most part of a big server` : ''}.
            {view.coverage.lastSeenAt ? ` Last seen ${fullTime(view.coverage.lastSeenAt)}.` : ''}
          </p>
        </Card>
      )}

      {view?.rules && view.rules.length > 0 && (
        <Card title="Who can do what" icon="lock" class="pf-permissions">
          <RulesList rules={view.rules} />
        </Card>
      )}

      <Card title="Details" icon="idBadge">
        <Facts
          rows={[
            !!view?.you?.role && ['You are', view.you.role],
            !!view?.accountId && !!db.accounts.get(view.accountId) && ['Seen as', <AccountChip account={db.accounts.get(view.accountId)!} small />],
            conv && conv.shape === 'direct' && peer && ['With', peer.name],
            [
              `${noun} ID`,
              <button class="pf-copy" onClick={() => copy((conv ?? space)!.nativeId, 'ID copied')} title="Copy">
                <code>{(conv ?? space)!.nativeId}</code>
                <Icon name="copy" size={11} />
              </button>,
            ],
            view && ['As of', fullTime(view.fetchedAt)],
          ]}
        />
      </Card>
    </>
  );

  // Your own messages make a self chat; nothing else here applies to it.
  const selfChat = conv?.shape === 'self' || (conv?.shape === 'direct' && conv.participantIds.every(isSelfIdentity));
  return (
    <ProfilePage scroll={scroll} title={title} label={`About ${title}`} onBack={onBack}>
      {hero}
      <Columns main={main} side={selfChat ? null : side} />
      {picTarget && pe && <pe.PictureDrop open={setPicturing} />}
      {pe && picturing && editing.current && <pe.PictureEditor target={editing.current} start={picturing} onClose={() => setPicturing(null)} />}
    </ProfilePage>
  );
}

/** Kept deleted and disappeared messages in this chat: shown or hidden, or as Settings → Adversarial features says. */
function KeptHere({ conversationId }: { conversationId: string }) {
  const r = retention.value;
  const own = r.showIn[conversationId] ?? null;
  const label = (v: 'shown' | 'hidden') => (v === 'shown' ? 'Shown' : 'Hidden');
  return (
    <Card title="Kept messages" icon="clock">
      <div class="pf-level">
        <Picker
          aria-label="Kept messages"
          title="Kept messages"
          value={own ?? ''}
          onChange={(v) => void setShowIn(conversationId, (v || null) as 'shown' | 'hidden' | null)}
          options={[
            { value: '', label: `Default (${label(r.show)})` },
            { value: 'shown', label: 'Shown' },
            { value: 'hidden', label: 'Hidden' },
          ]}
        />
      </div>
      <p class="pf-hint">Deleted and disappeared messages the hub kept in this chat. Hidden only hides them here; nothing is forgotten.</p>
    </Card>
  );
}
