/**
 * Your nicknames (docs/chats.md, Names), which only you see. One for a person, no account's: it is their name over
 * every account's, set from the pencil by their name on their profile or by a one-route chat's name. One for one account
 * of theirs: it stands for that account's name wherever the account's name shows, set from the account's row on a
 * profile or the identity menu.
 */
import { http } from '@dither-chat/protocol';
import './Pairs.css';
import './ChatTimeline.css';
import type * as P from '@dither-chat/protocol';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { accountName } from '../chatroutes.ts';
import { netName } from '../model.ts';
import { askPrompt } from '../confirm.ts';
import { callEndpoint, isSelfIdentity, toast } from '../state.ts';
import { Icon } from './icons.tsx';
import type { MenuEntry } from './menuState.tsx';

/** What the account calls itself on its network, without your nickname. */
export const ownName = (i: P.IdentityView) => accountName({ ...i, nickname: null });

/** Leaving the displayed name as it was must not turn a network name into a fixed nickname. */
function saveNickname(target: P.IdentityView | P.PersonView, text: string, initial?: string) {
  const nickname = text.trim() || null;
  if (nickname === initial?.trim() || nickname === (target.nickname ?? null)) return;
  const edit = { params: { id: target.id }, body: { nickname } };
  const saved = 'network' in target ? callEndpoint(http.nickname, edit) : callEndpoint(http.editPerson, edit);
  void saved.catch((e) => toast({ kind: 'error', title: 'Could not save nickname', body: e.message }));
}

/** Whether you can give this account a nickname: anyone's but your own. */
export const nicknamable = (i: P.IdentityView | null | undefined): i is P.IdentityView => !!i && !isSelfIdentity(i.id);

/**
 * The menu's entries for an account's nickname. `edit` opens an inline editor where the menu has one (a profile's
 * tile, its name); without it the browser asks.
 */
export function nicknameEntries(i: P.IdentityView | null | undefined, edit?: () => void): MenuEntry[] {
  if (!nicknamable(i)) return [];
  const ask = () => {
    const initial = accountName(i);
    void askPrompt({
      title: `Nickname for ${ownName(i)}`,
      body: `Only you see this nickname on ${netName(i.network)}. Leave empty to clear.`,
      initial,
      placeholder: ownName(i),
      confirmLabel: 'Save nickname',
    }).then((v) => {
      if (v !== null) saveNickname(i, v, initial);
    });
  };
  return [
    { label: i.nickname ? 'Change Nickname…' : 'Set Nickname…', icon: 'pencil', run: edit ?? ask },
    !!i.nickname && { label: 'Remove Nickname', icon: 'x', run: () => saveNickname(i, '') },
  ].filter(Boolean) as MenuEntry[];
}

/**
 * The inline editor: Enter or leaving it saves, Escape keeps what was there, empty takes the nickname away. With
 * `person`, the nickname is the person's (no account's); else account `i`'s.
 */
export function NicknameInput({ i, person, onDone, class: cls = 'pair-nick-input' }: { i: P.IdentityView; person?: P.PersonView; onDone: () => void; class?: string }) {
  // Take the displayed name once. The browser owns the draft and selection across live header updates.
  const initial = useRef(person?.name ?? accountName(i)).current;
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    const el = field.current!;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    if (save && field.current) saveNickname(person ?? i, field.current.value, initial);
    onDone();
  };
  return (
    <span
      class="pair-nick-editor"
      onFocusOut={(e) => {
        if (document.activeElement !== e.target && !e.currentTarget.contains(e.relatedTarget as Node | null)) finish(true);
      }}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        } else if (e.key === 'Enter' && e.target === field.current) {
          e.preventDefault();
          finish(true);
        }
      }}
    >
      <input
        ref={field}
        class={cls}
        defaultValue={initial}
        placeholder={(person ? person.nickname : i.nickname) ? 'Reset nickname' : 'Nickname'}
        aria-label={person ? `Your nickname for ${ownName(i)}` : `Nickname for ${ownName(i)} on ${netName(i.network)}`}
        title="Only you see this nickname. Clear it to reset the name."
        autocomplete="off"
        spellcheck={false}
        enterkeyhint="done"
        onContextMenu={(e) => e.stopPropagation()}
      />
      <button class="icon-btn on" data-track="nickname: save" aria-label="Save nickname" title="Save (Enter)" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(true)}>
        <Icon name="check" size={17} />
      </button>
      <button class="icon-btn" data-track="nickname: cancel" aria-label="Cancel" title="Cancel (Esc)" onMouseDown={(e) => e.preventDefault()} onClick={() => finish(false)}>
        <Icon name="x" size={16} />
      </button>
    </span>
  );
}

/** A one-route chat's name opens the profile. The pencil edits the person's nickname, or the account's without a person. */
export function NicknamedName({ i, person, label, title, onOpen }: {
  i: P.IdentityView;
  person?: P.PersonView;
  label: string;
  title: string;
  onOpen: () => void;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) return <NicknameInput i={i} person={person} onDone={() => setEditing(false)} />;
  return (
    <>
      <button class="conv-head-name" data-track="name" title={title} onClick={onOpen}>
        {label}
      </button>
      <button class="icon-btn pair-nick-edit" data-track="nickname" title={`Edit nickname for ${ownName(i)} (only you see it)`} aria-label="Edit nickname" onClick={() => setEditing(true)}>
        <Icon name="pencil" size={14} />
      </button>
    </>
  );
}
