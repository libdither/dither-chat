/**
 * Your nicknames (docs/chats.md, Names), which only you see. One for a person, no account's: it is their name over
 * every account's, set from the pencil by their name on their profile or by a one-route chat's name. One for one account
 * of theirs: it stands for that account's name wherever the account's name shows, set from the account's row on a
 * profile or the identity menu.
 */
import { http } from '@dither-chat/protocol';
import { effect } from '@preact/signals';
import './Pairs.css';
import './ChatTimeline.css';
import type * as P from '@dither-chat/protocol';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { accountName } from '../chatroutes.ts';
import { nicknamePreviews, nicknameSaves } from '../model/nicknames.ts';
import { netName } from '../model.ts';
import { askPrompt } from '../confirm.ts';
import { callEndpoint, db, isSelfIdentity, toast } from '../state.ts';
import { Icon } from './icons.tsx';
import type { MenuEntry } from './menuState.tsx';

/** What the account calls itself on its network, without your nickname. */
export const ownName = (i: P.IdentityView) => accountName({ ...i, nickname: null });

function resetName(target: P.PersonView | P.IdentityView) {
  if ('network' in target) return ownName(target);
  const face = db.identities.peek(target.faceId ?? target.identityIds[0]);
  return face ? accountName(face) : target.name;
}

function saveNickname(target: P.IdentityView | P.PersonView, text: string, initial?: string) {
  const { id } = target;
  const nickname = text.trim().slice(0, 200) || null;
  const prior = nicknamePreviews.peek(id);
  // Leaving a displayed network name untouched must not pin it as a nickname.
  if (nickname === initial?.trim() || nickname === (prior ? prior.nickname : target.nickname ?? null)) return;
  const preview = { name: nickname ?? resetName(target), nickname };
  nicknamePreviews.set(id, preview);

  // Allow editing again immediately. Send writes in order and only acknowledge the current one.
  const edit = { params: { id }, body: { nickname } };
  const send = (): Promise<unknown> => 'network' in target ? callEndpoint(http.nickname, edit) : callEndpoint(http.editPerson, edit);
  const previous = nicknameSaves.peek(id);
  const request = previous && !previous.saved ? previous.request.then(send, send) : send();
  const pending = { request, saved: false };
  nicknameSaves.set(id, pending);
  void request.then(() => {
    if (nicknameSaves.peek(id) !== pending) return;
    const saved = { request, saved: true };
    nicknameSaves.set(id, saved);
    setTimeout(() => {
      if (nicknameSaves.peek(id) === saved) nicknameSaves.delete(id);
    }, 1600);

    // The response can beat live sync. Retire the preview when the row catches up, even after leaving this chat.
    effect(function () {
      if (nicknamePreviews.get(id) !== preview) return this.dispose();
      const row = 'network' in target ? db.identities.get(id) : db.persons.get(id);
      const current = row?.nickname ?? null;
      if (row && current !== nickname && (current === (target.nickname ?? null) || current === prior?.nickname)) return;
      this.dispose();
      nicknamePreviews.delete(id);
    });
  }, (e) => {
    if (nicknameSaves.peek(id) !== pending) return;
    nicknamePreviews.delete(id);
    nicknameSaves.delete(id);
    toast({ kind: 'error', title: 'Could not save nickname', body: e.message });
  });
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
  const preview = nicknamePreviews.peek((person ?? i).id);
  const initial = useRef(preview?.name ?? person?.name ?? accountName(i)).current;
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
        placeholder={(preview ? preview.nickname : (person ?? i).nickname) ? 'Reset nickname' : 'Nickname'}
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
  const id = (person ?? i).id;
  const save = nicknameSaves.get(id);
  const status = save?.saved ? 'Nickname saved' : save ? 'Saving nickname…' : '';
  return (
    <>
      <span class="sr-only" role="status">{status}</span>
      {editing ? (
        <NicknameInput i={i} person={person} onDone={() => setEditing(false)} />
      ) : (
        <>
          <button class="conv-head-name" data-track="name" title={title} onClick={onOpen}>
            {label}
          </button>
          <button class="icon-btn pair-nick-edit" data-track="nickname" title={status || `Edit nickname for ${ownName(i)} (only you see it)`} aria-label="Edit nickname" onClick={() => setEditing(true)}>
            {save?.saved ? <Icon name="check" size={17} class="pair-nick-saved" /> : save ? <span class="pair-nick-saving" /> : <Icon name="pencil" size={14} />}
          </button>
        </>
      )}
    </>
  );
}
