import { NETWORK_META, RULE_LABEL, RULE_LEVELS } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { messageInterest } from '../../interest.ts';
import { isMailPlace } from '../../mail/chats.ts';
import {
  AUTOMATIC,
  AUTOMATIC_HELP,
  convLabel,
  convTitle,
  crumbs,
  effectiveLevel,
  heldHere,
  OLDER_RULE,
  OLDER_RULE_HELP,
  peerIdentity,
  RULE_HELP,
  ruleIcon,
  ruleName,
  ruleOn,
  visibleAccount,
} from '../../model.ts';
import { fitsSplit } from '../../panes.ts';
import { phone } from '../../phone.ts';
import { accountsRev, convNamesRev, convRev, db, globalRulesRev, identitiesRev, metaRev, pref, route, setPrefs, setRule, spacesRev } from '../../state.ts';
import { Avatar, FromChips, Menu, variantIcon } from '../bits.tsx';
import { WorthMenu } from '../ChatWorth.tsx';
import { Icon } from '../icons.tsx';
import { lazyChunk } from '../lazy.ts';
import { TriageWhy } from '../Marks.tsx';
import { conversationMenuLazy, personMenuLazy } from '../menusLazy.ts';
import { onMenu, openMenu } from '../menuState.tsx';
import { useNavigation } from '../navigation.tsx';
import { nicknamable, NicknamedName, ownName } from '../Nickname.tsx';
import { HeadOrb } from '../Offline.tsx';
import { detailsShown, showDetails } from '../Pager.ts';
import { PairDropdown, SendLine } from '../Pairs.tsx';
import { convPresence } from '../PresenceDot.tsx';
import { RequestSentMarkLazy } from './requests.tsx';

/**
 * Where a place is, under its name: its server and the sections or parent chat in between. The network is the chip
 * before it (FromChips), and a chat's own name is the title, so neither repeats here; nor does "Groups".
 */
function Crumbs({ c }: { c: P.ConversationView }) {
  const nav = useNavigation();
  spacesRev.value;
  convNamesRev.value;
  identitiesRev.value;
  accountsRev.value;
  convRev(c.id).value;
  if (c.parentId) convRev(c.parentId).value;
  const r = route.value;
  const within = r.view === 'space' ? r.space : undefined;
  const cs = crumbs(c, within).filter((x) => x.kind !== 'network' && x.id && x.id !== c.id);
  if (cs.length === 0) return null;
  return (
    <span class="crumbs">
      {cs.map((x, i) => (
        <>
          {i > 0 && <span class="crumb-sep">›</span>}
          {x.kind === 'space' ? (
            <button class="crumb link" data-track="crumb (community)" onClick={() => nav.go({ view: 'space', space: x.id! })}>
              {x.label}
            </button>
          ) : x.kind === 'conversation' ? (
            <button class="crumb link" data-track="crumb (parent)" onClick={() => nav.openConv(db.conversations.get(x.id!)!)}>
              {x.label}
            </button>
          ) : (
            <span class={`crumb ${i === cs.length - 1 ? 'last' : ''}`}>{x.label}</span>
          )}
        </>
      ))}
    </span>
  );
}

/** Per-conversation toggle in the header of groups/channels to fold runs of quieter messages. */
function QuietToggleButton({ convId }: { convId: string }) {
  const map = pref('collapseQuiet') ?? {};
  const on = !!map[convId];
  const toggle = () => {
    const next = { ...map };
    if (on) delete next[convId];
    else next[convId] = true;
    setPrefs({ collapseQuiet: next });
  };
  return (
    <button
      type="button"
      class={`hdr-btn phone-hide ${on ? 'on' : ''}`}
      data-track="collapse quieter messages"
      data-quiet-toggle
      aria-pressed={on}
      title={on ? 'Showing highlights (click to expand all messages)' : 'Collapse quieter messages'}
      aria-label={on ? 'Show all messages' : 'Collapse quieter messages'}
      onClick={toggle}
    >
      <Icon name="sparkles" size={16} />
    </button>
  );
}

/** Live signal while the user holds Shift outside a text box, revealing per-message worth indicators. */
const shiftHeld = signal(false);
let shiftWatchers = 0;

export function isEditingFocus(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
}

const syncShift = (e: KeyboardEvent) => {
  const next = e.shiftKey && !isEditingFocus();
  if (shiftHeld.value !== next) shiftHeld.value = next;
};
const clearShift = () => {
  if (shiftHeld.value) shiftHeld.value = false;
};

export function useShiftWatcher() {
  useEffect(() => {
    if (shiftWatchers++ === 0) {
      window.addEventListener('keydown', syncShift);
      window.addEventListener('keyup', syncShift);
      window.addEventListener('blur', clearShift);
    }
    return () => {
      if (--shiftWatchers === 0) {
        window.removeEventListener('keydown', syncShift);
        window.removeEventListener('keyup', syncShift);
        window.removeEventListener('blur', clearShift);
        shiftHeld.value = false;
      }
    };
  }, []);
}

/** Compact per-message physical/interest indicator shown only while holding Shift. */
export function ShiftWorthPill({ m, self, bot, repliedToSelf }: { m: P.MessageView; self: boolean; bot: boolean; repliedToSelf: boolean }) {
  if (!shiftHeld.value) return null;
  const info = messageInterest(m, { self, bot, repliedToSelf });
  const clickable = !!m.triage;
  const openWhy = (e: MouseEvent) => {
    if (!clickable) return;
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu(
      { x: r.right - 340, y: r.bottom + 4 },
      { label: 'Notification', items: [{ kind: 'row', render: (close) => <TriageWhy m={m} marks={!self} onDone={close} /> }] },
      e.currentTarget as HTMLElement,
    );
  };
  return clickable ? (
    <button
      type="button"
      class={`msg-worth-xray tone-${info.tone}`}
      data-shift-worth={m.id}
      title={`${info.reason} (click for Why breakdown)`}
      onClick={openWhy}
    >
      {info.label}
    </button>
  ) : (
    <span class={`msg-worth-xray tone-${info.tone}`} data-shift-worth={m.id} title={info.reason}>
      {info.label}
    </span>
  );
}

/**
 * A conversation's notification rule, from its header: Automatic (no rule), Always alert, List only or Mute. With no
 * rule of its own, the line under Automatic says what holds: a rule above it, or what the network does here.
 */
function LevelMenu({ c, also }: { c: P.ConversationView; /** A person's other chats, which take the same rule (all chats together). */ also?: P.ConversationView[] }) {
  const eff = effectiveLevel(c);
  // The button says the rule that holds; with none, Automatic. A place muted on its network looks kept to the list.
  const held = eff.rule === 'mentions' ? 'Mentions only' : ruleName(eff.rule);
  const look = eff.rule ?? (eff.level === 'digest' ? 'digest' : 'auto');
  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        // A bell, with a dot where a rule other than Automatic holds; the rule's own icon says which.
        <button class={`hdr-btn level ${look} phone-hide`} data-track="notification level" onClick={toggle} title={`Notifications: ${ruleName(eff.rule)} (${eff.source})`} aria-label={`Notifications: ${held}`}>
          <Icon name={eff.rule ? ruleIcon(eff.rule) : 'bell'} size={16} />
          {eff.rule && <span class="hdr-dot" aria-hidden="true" />}
        </button>
      )}
    >
      {(close) => <LevelItems c={c} also={also} close={close} />}
    </Menu>
  );
}

/** The notification rules, as the header's bell lists them and a phone's ⋯ menu does. */
function LevelItems({ c, also, close }: { c: P.ConversationView; also?: P.ConversationView[]; close: () => void }) {
  metaRev.value;
  const eff = effectiveLevel(c);
  const own = ruleOn('conversation', c.id);
  const com = c.spaceIds[0] ?? (c.parentId ? db.conversations.get(c.parentId)?.spaceIds[0] : undefined);
  const pick = (l: P.RuleLevel | null, close: () => void) => () => {
    for (const x of [c, ...(also ?? [])]) setRule('conversation', x.id, l);
    close();
  };
  return (
        <div class="level-menu">
          <div class="menu-title">Notify me about {convLabel(c)}</div>
          {own === 'mentions' && (
            <div class="menu-item on" data-rule="mentions">
              <Icon name={ruleIcon(own)} size={15} />
              <span>
                <b>{OLDER_RULE}</b>
                <small>{OLDER_RULE_HELP}</small>
              </span>
            </div>
          )}
          <button data-track="notification level (automatic)" data-rule="" class={`menu-item ${own === null ? 'on' : ''}`} onClick={pick(null, close)}>
            <Icon name={ruleIcon(null)} size={15} />
            <span>
              <b>{AUTOMATIC}</b>
              <small>
                {AUTOMATIC_HELP}
                {own === null && `. Now: ${heldHere(eff)}`}
              </small>
            </span>
          </button>
          {RULE_LEVELS.map((l) => (
            <button data-track={`notification level (${l})`} data-rule={l} class={`menu-item ${own === l ? 'on' : ''}`} onClick={pick(l, close)}>
              <Icon name={ruleIcon(l)} size={15} />
              <span>
                <b>{RULE_LABEL[l]}</b>
                <small>{RULE_HELP[l]}</small>
              </span>
            </button>
          ))}
          {com && (
            <div class="menu-foot">
              Whole {NETWORK_META[c.network].spaceNoun}:
              {(['digest', 'none'] as const).map((l) => (
                <button
                  class="chip-btn"
                  data-track={`notification level (whole community, ${l})`}
                  onClick={() => {
                    const root = db.spaces.get(com);
                    const top = root?.kind === 'section' ? (db.parents.get(com)?.[0]?.parentId ?? com) : com;
                    setRule('space', top, l);
                    close();
                  }}
                >
                  {RULE_LABEL[l]}
                </button>
              ))}
            </div>
          )}
        </div>
  );
}

/**
 * A phone's header keeps Call and Search; the rest is in this menu: the profile or the place's about page, the
 * details panel, and the notification rules.
 */
function HeadMore({ c, also, profile }: { c: P.ConversationView; also?: P.ConversationView[]; profile?: string }) {
  const nav = useNavigation();
  return (
    <Menu
      align="right"
      trigger={(toggle) => (
        <button class="hdr-btn phone-only" data-track="header menu" title="More" aria-label="More" onClick={toggle}>
          <Icon name="more" size={18} />
        </button>
      )}
    >
      {(close) => (
        <>
          <button
            class="menu-item"
            data-track={profile ? 'profile' : 'about'}
            onClick={() => {
              close();
              if (profile) nav.go({ view: 'profile', person: profile });
              else nav.openAbout('conversation', c.id);
            }}
          >
            <Icon name="info" size={15} />
            <span>
              <b>{profile ? 'Profile' : 'About and settings'}</b>
            </span>
          </button>
          <button
            class="menu-item"
            data-track="details"
            onClick={() => {
              close();
              showDetails(!detailsShown());
            }}
          >
            <Icon name="panel" size={15} />
            <span>
              <b>Details</b>
            </span>
          </button>
          <LevelItems c={c} also={also} close={close} />
        </>
      )}
    </Menu>
  );
}

/**
 * A conversation's header. Under the name of a direct conversation, one line says where your message goes: the
 * network and, where you have several accounts, yours (`SendLine`); a group, a channel or a server says where it is
 * (the crumbs) and your account. The picture's badge is the network you send on.
 *
 * `chat`: someone you reach through several routes (PersonChat), and `c` the route messages go through. The header is
 * the same, saying the same of that route; it adds one control, the pill that opens the list of routes (Pairs.tsx).
 */
export function ConvHeader({ c, onBack, chat }: { c: P.ConversationView; onBack?: () => void; chat?: { person: P.PersonView; directs: P.ConversationView[]; all: boolean; onView: (view: string) => void } }) {
  const nav = useNavigation();
  // Scoped subscriptions: names, accounts, spaces, broad rules, and this conversation's own state/rules.
  identitiesRev.value;
  accountsRev.value;
  spacesRev.value;
  globalRulesRev.value;
  convRev(c.id).value;
  if (chat) for (const d of chat.directs) convRev(d.id).value;
  const accounts = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a && visibleAccount(a.id));
  const isDirect = c.shape === 'direct';
  const person = chat?.person ?? (c.peerPersonId ? db.persons.get(c.peerPersonId) : null);
  // All chats together: the header is the person's, not one conversation's.
  const all = !!chat?.all;
  const whoTitle = person && isDirect ? `${person.name}'s profile` : `About ${convTitle(c)}`;
  // One route: the pencil by the name is for the nickname of their account in it. Several: the name is made of
  // their accounts' names, each with its own nickname on their profile, so it has none.
  const peer = isDirect && !chat ? db.identities.get(peerIdentity(c) ?? '') : null;
  // The pencil by its name gives the person a nickname, no account's (docs/chats.md, Names).
  const peerPerson = peer && c.peerPersonId ? db.persons.get(c.peerPersonId) : undefined;
  const openWho = () => nav.go(person && isDirect ? { view: 'profile', person: person.id } : { view: 'profile', conv: c.id });
  return (
    <header class="conv-head" data-track-area="chat header" onContextMenu={onMenu((scope) => (all ? personMenuLazy(chat!.person, undefined, scope) : conversationMenuLazy(c, undefined, false, scope)), nav)}>
      {onBack && (
        <button class="icon-btn back" data-track="pager: back button" onClick={onBack} aria-label="Back">
          <Icon name="back" />
        </button>
      )}
      {/* The picture and the name open its profile page: theirs for a DM, the place's otherwise. */}
      <button class="conv-head-icon conv-head-who" tabIndex={-1} data-track="picture" title={whoTitle} onClick={openWho}>
        {isDirect || c.shape === 'group' || c.shape === 'self' ? (
          <Avatar
            id={person?.id ?? c.id}
            name={convTitle(c)}
            url={person?.avatar ?? c.avatar}
            size={34}
            square={!isDirect}
            network={c.network}
            presence={isDirect ? (person ? { person: person.id } : convPresence(c)) : undefined}
          />
        ) : (
          <span class="conv-head-variant">
            <Icon name={variantIcon(c.variant, c.shape)} size={20} />
          </span>
        )}
      </button>
      <div class="conv-head-text">
        <h2>
          {chat ? (
            <button class="conv-head-name" data-track="name" title={whoTitle} onClick={openWho}>
              {chat.person.name}
            </button>
          ) : nicknamable(peer) && !peer.isBot ? (
            <NicknamedName i={peer} person={peerPerson} label={convTitle(c)} title={(peerPerson?.nickname ?? peer.nickname) ? `${whoTitle} (your nickname for ${ownName(peer)})` : whoTitle} onOpen={openWho} />
          ) : (
            <button class="conv-head-name" data-track="name" title={whoTitle} onClick={openWho}>
              {convTitle(c)}
            </button>
          )}
          {c.encrypted && !all && (
            <span class="e2ee" title="End-to-end encrypted on the network">
              <Icon name="lock" size={12} />
            </span>
          )}
        </h2>
        <div class="conv-head-sub">
          {chat ? (
            <PairDropdown person={chat.person} directs={chat.directs} focus={c} view={all ? 'all' : c.id} onPick={chat.onView} />
          ) : isDirect ? (
            <SendLine c={c} accounts={accounts} />
          ) : (
            <>
              <FromChips network={c.network} accounts={accounts} />
              <Crumbs c={c} />
              {c.shape === 'group' && c.participantIds.length > 1 && <span class="head-count">{c.participantIds.length} people</span>}
            </>
          )}
          {isDirect && <RequestSentMarkLazy convs={chat ? [c, ...chat.directs] : [c]} />}
        </div>
      </div>
      <div class="conv-head-actions">
        <HeadOrb />
        <JoinCallButtonLazy c={c} />
        {/* A DM's profile is its picture and name, and the details panel's Profile. */}
        {!isDirect && (
          <button class="hdr-btn phone-hide" data-track="about" title="About and settings" aria-label="About and settings" onClick={() => nav.openAbout('conversation', c.id)}>
            <Icon name="info" size={16} />
          </button>
        )}
        <button class="hdr-btn" data-track="search here" title={all ? 'Search in every chat with them' : 'Search in this conversation'} aria-label={all ? 'Search in every chat with them' : 'Search in this conversation'} onClick={() => nav.go({ view: 'search', q: `in:${all ? chat!.person.id : c.id}`, ...(!phone.value && fitsSplit() ? { conv: c.id } : {}) })}>
          <Icon name="search" size={16} />
        </button>
        {(c.shape === 'group' || c.shape === 'channel' || c.shape === 'thread') && !isMailPlace(c.id) && (
          <QuietToggleButton convId={c.id} />
        )}
        {(c.shape === 'direct' || c.shape === 'group' || c.shape === 'channel' || c.shape === 'thread') && !isMailPlace(c.id) && (
          <WorthMenu c={c} personId={person?.id ?? null} />
        )}
        <LevelMenu c={c} also={all ? chat!.directs.filter((d) => d.id !== c.id) : undefined} />
        <button class={`hdr-btn phone-hide ${detailsShown() ? 'on' : ''}`} data-track="details" onClick={() => showDetails(!detailsShown())} title="Details" aria-label="Details">
          <Icon name="panel" size={16} />
        </button>
        <HeadMore c={c} also={all ? chat!.directs.filter((d) => d.id !== c.id) : undefined} profile={person && isDirect ? person.id : undefined} />
      </div>
    </header>
  );
}

const callUiChunk = lazyChunk(() => import('../Call.tsx'));
function mayShowCallButton(c: P.ConversationView): boolean {
  if (c.variant === 'voice' || c.variant === 'stage') return true;
  if (c.shape !== 'direct' && c.shape !== 'group') return false;
  return c.vantages.some((v) => {
    const a = db.accounts.get(v.accountId);
    return !!a && a.capabilities.includes('calls') && a.capabilities.includes('ringCalls');
  });
}
function JoinCallButtonLazy({ c }: { c: P.ConversationView }) {
  const need = mayShowCallButton(c);
  const C = callUiChunk.use(need).mod?.JoinCallButton;
  return C ? <C c={c} /> : null;
}
