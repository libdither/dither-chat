import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { fullTime } from '../../format.ts';
import { inviteRef } from '../../invites.ts';
import { isJumbo, renderMarkdown } from '../../markdown.ts';
import { recentEditBodies } from '../../historyRows.ts';
import { historyOnMenu, openHistory } from '../../messageHistory.ts';
import { authorName, convByNative, convTitle, netName } from '../../model.ts';
import { convNamesRev, db, identitiesRev, isSelfIdentity, readMinute } from '../../state.ts';
import { markChanged } from '../../wordDiff.ts';
import { stickerInstaller } from '../ComposerMedia.tsx';
import { Icon } from '../icons.tsx';
import { lazyChunk } from '../lazy.ts';
import { linkMenuLazy } from '../menusLazy.ts';
import { openMenu } from '../menuState.tsx';
import { useNavigation } from '../navigation.tsx';
import { openPaletteLazy as openPalette } from '../paletteOpen.tsx';

export function useMdContext(network: P.Network) {
  return {
    network,
    user: (nativeId: string) => {
      const id = db.identityByNative.get(`${network}:${nativeId}`);
      if (!id) return null;
      return { name: authorName(id), self: isSelfIdentity(id) };
    },
    room: (nativeId: string) => {
      const c = convByNative(network, nativeId);
      return c ? convTitle(c) : null;
    },
    person: (id: string) => db.persons.get(id)?.name ?? null,
    identity: (id: string) => {
      const i = db.identities.get(id);
      return i ? { name: authorName(id), network: netName(i.network) } : null;
    },
  };
}

const systemChunk = lazyChunk(() => import('../SystemChanges.tsx'));

// Keep the original sentence visible while the notice renderer loads.
export function SystemLine({ m, onPage }: { m: P.MessageView; onPage?: (id: string) => P.MessageView | undefined }) {
  const { mod: chunk } = systemChunk.use();
  return chunk ? (
    <chunk.SystemChanges key={m.id} m={m} onPage={onPage}>
      <Body m={m} />
    </chunk.SystemChanges>
  ) : (
    <Body m={m} />
  );
}

/** Highlight one edit pass across a message's changed words and legend pips without re-rendering the row. */
function setEditHover(from: HTMLElement, pass: number, num: number, total: number) {
  const msg = from.closest<HTMLElement>('.msg');
  if (!msg) return;
  msg.dataset.editHover = String(pass);
  const readout = msg.querySelector<HTMLElement>('.msg-edit-readout');
  if (readout) readout.textContent = `${num}/${total}`;
}
function clearEditHover(from: HTMLElement) {
  const msg = from.closest<HTMLElement>('.msg');
  if (!msg) return;
  delete msg.dataset.editHover;
  const readout = msg.querySelector<HTMLElement>('.msg-edit-readout');
  if (readout) readout.textContent = '';
}

/** A pending send's text, rendered through the same Markdown and mention rules as a sent message. */
export function PendingBody({ body, conversationId }: { body: string; conversationId: string }) {
  const network = db.conversations.get(conversationId)?.network ?? 'discord';
  const idRev = /<@/.test(body) ? identitiesRev.value : 0;
  const roomRev = /<#/.test(body) ? convNamesRev.value : 0;
  const html = useMemo(() => (body ? renderMarkdown(body, useMdContext(network)) : ''), [body, network, idRev, roomRev]);
  if (!body) return null;
  return <div class={`msg-body ${isJumbo(body) ? 'jumbo' : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** The text; `tail` (your message's ticks) sits right after its last word. */
export function Body({ m, tail }: { m: P.MessageView; tail?: ComponentChildren }) {
  const nav = useNavigation();
  // Only mentions and room links read the db (names may arrive later); other bodies render once.
  // A role's name comes with the message (docs/rich-messages.md); a relative <t:…:R> moves on with the list.
  const roles = m.rich?.roles;
  const relative = /<t:-?\d+:R>/.test(m.body);
  // The words edits put in are underlined, and open the edits (docs/history.md "A message's history"). With several
  // edits kept (`prevBodies`), earlier passes cool into grey beside the accent-lit last one. A forward shows the
  // forwarded text, which the edit was not to.
  const prevs = recentEditBodies(m);
  const prevKey = prevs ? prevs.join('\0') : '';
  const html = useMemo(() => {
    const ctx = { ...useMdContext(m.network), role: (id: string) => roles?.find((r) => r.id === id) ?? null };
    const now = renderMarkdown(m.body, ctx);
    if (!prevs) return now;
    return markChanged(
      now,
      prevs.length > 1 ? prevs.map((b) => renderMarkdown(b, ctx)) : renderMarkdown(prevs[0], ctx),
    );
  }, [m.body, prevKey, m.network, /<@/.test(m.body) ? identitiesRev.value : 0, /<#/.test(m.body) ? convNamesRev.value : 0, roles, relative ? readMinute() : 0]);
  if (m.deleted) return <div class="msg-body deleted">{m.gone?.how === 'disappeared' ? 'Message disappeared' : 'Message deleted'}</div>;
  if (m.kind === 'encrypted')
    return (
      <div class="msg-body encrypted">
        <Icon name="lock" size={13} /> Encrypted message, no key for it here. It decrypts by itself when one arrives, once encryption is set up on the account's page.
      </div>
    );
  if (!m.body) return null;
  // The words the edits put in, unless they are part of something with a click of its own (a link, a mention).
  const changedAt = (hit: HTMLElement) =>
    hit.classList?.contains('msg-changed') && !hit.parentElement?.closest?.('a[href], [data-user], [data-person], [data-identity], .spoiler:not(.shown)') ? hit : null;
  const click = (e: MouseEvent) => {
    // A changed word's mark sits inside whatever it marks (a mention, a link): that is what the click is on.
    const hit = e.target as HTMLElement;
    const changed = changedAt(hit);
    const el = hit.classList?.contains('msg-changed') ? hit.parentElement! : hit;
    if (changed && !getSelection()?.toString()) openHistory(m, 'edits', changed.getBoundingClientRect());
    if (el.classList?.contains('spoiler')) el.classList.add('shown');
    const user = el.dataset?.user;
    if (user) nav.openProfile(db.identityByNative.get(`${m.network}:${user}`));
    // A reference names a person, or one of their accounts (docs/mentions.md).
    if (el.dataset?.person) nav.go({ view: 'profile', person: el.dataset.person });
    else if (el.dataset?.identity) nav.openProfile(el.dataset.identity);
    // An invite link opens the New box on it, not the browser; the link's menu still opens it there.
    const a = el.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (inviteRef(a.href)) {
      e.preventDefault();
      openPalette({ kind: 'new', mode: 'join' }, a.href, nav);
    }
    // A sticker pack link opens its menu, where Install Sticker Pack is (ComposerMedia.tsx).
    else if (stickerInstaller(a.href, m.seenVia)) {
      e.preventDefault();
      openMenu({ x: e.clientX, y: e.clientY }, linkMenuLazy(a.href, m, undefined, undefined, '', nav), undefined, nav);
    }
  };
  const multi = !!(prevs && prevs.length > 1);
  const totalEdits = m.edits ?? prevs?.length ?? 0;
  const editOffset = multi ? Math.max(0, totalEdits - prevs!.length) : 0;
  const hoverProps = multi
    ? {
        onMouseOver: (e: MouseEvent) => {
          const span = (e.target as HTMLElement).closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (!span) return;
          const pass = Number(span.dataset.editPass);
          if (pass) setEditHover(span, pass, editOffset + pass, totalEdits);
        },
        onMouseOut: (e: MouseEvent) => {
          const from = (e.target as HTMLElement).closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (!from) return;
          const to = (e.relatedTarget as HTMLElement | null)?.closest?.('.msg-changed[data-edit-pass]') as HTMLElement | null;
          if (from.dataset.editPass !== to?.dataset.editPass) clearEditHover(from);
        },
      }
    : undefined;
  // Right-click on them opens the edits as well; Shift+right-click still gets the browser's own menu.
  const menu = historyOnMenu(m, 'edits', (e) => changedAt(e.target as HTMLElement));
  if (tail)
    return (
      <div class={`msg-body ${isJumbo(m.body) ? 'jumbo' : ''}`} onClick={click} onContextMenu={menu} {...hoverProps}>
        <span class="msg-text" dangerouslySetInnerHTML={{ __html: html }} />
        {tail}
      </div>
    );
  return <div class={`msg-body ${isJumbo(m.body) ? 'jumbo' : ''}`} dangerouslySetInnerHTML={{ __html: html }} onClick={click} onContextMenu={menu} {...hoverProps} />;
}

/** "(edited)": with earlier versions kept, a click opens the message's history on its edits; multi-edits carry legend pips. */
export function Edited({ m }: { m: P.MessageView }) {
  if (!m.edits)
    return (
      <span class="msg-edited" title={m.editedTs ? `Edited ${fullTime(m.editedTs)}` : undefined}>
        (edited)
      </span>
    );
  const count = !m.forward && m.edits > 1 && m.prevBodies && m.prevBodies.length > 1 ? m.prevBodies.length : 0;
  const open = (e: MouseEvent) => openHistory(m, 'edits', (e.currentTarget as HTMLElement).getBoundingClientRect());
  const menu = historyOnMenu(m, 'edits');
  if (!count)
    return (
      <button class="msg-edited link" onClick={open} onContextMenu={menu} title="See earlier versions">
        (edited)
      </button>
    );
  const offset = Math.max(0, m.edits - count);
  return (
    <span class="msg-edited-wrap">
      <button class="msg-edited link" onClick={open} onContextMenu={menu} title={`See earlier versions (${m.edits} edits)`}>
        (edited)
      </button>
      <span class="msg-edit-pips" role="group" aria-label={`${m.edits} edits`}>
        {Array.from({ length: count }, (_, i) => {
          const pass = i + 1;
          const age = Math.min(2, count - pass);
          const num = offset + pass;
          const label = `Edit ${num} of ${m.edits}`;
          return (
            <button
              key={pass}
              class={`msg-edit-pip age-${age}`}
              data-edit-pass={pass}
              aria-label={label}
              title={label}
              onMouseEnter={(e) => setEditHover(e.currentTarget as HTMLElement, pass, num, m.edits!)}
              onMouseLeave={(e) => clearEditHover(e.currentTarget as HTMLElement)}
              onFocus={(e) => setEditHover(e.currentTarget as HTMLElement, pass, num, m.edits!)}
              onBlur={(e) => clearEditHover(e.currentTarget as HTMLElement)}
              onClick={open}
              onContextMenu={menu}
            />
          );
        })}
      </span>
      <span class="msg-edit-readout" aria-hidden="true" />
    </span>
  );
}

/** "(moved)": moved here from another topic (Zulip), when it says in its tooltip. */
export function Moved({ m }: { m: P.MessageView }) {
  const [open, setOpen] = useState(false);
  const when = 'Moved here ' + fullTime(m.movedAt!);
  return (
    <button type="button" class="msg-edited msg-moved" title={when} aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? when : '(moved)'}
    </button>
  );
}

/** A mark beside the time: pinned. How far your message got sits after its text (`Ticks`). */
