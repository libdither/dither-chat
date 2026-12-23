/**
 * A link out of a mail (docs/mail.md "Links"), for the framed mail (HtmlBody.tsx) and a mail's words in a chat
 * (MailChat.tsx): opened as chat's links are, and one whose text names another site than it goes to asks first.
 */
import { hostsDiffer, shownHost } from '@dither-chat/protocol';
import { openLink } from '../../desk.ts';
import { mailFileSource } from '../../files.ts';
import { bodies } from '../../mail/held.ts';
import { attachmentMenuLazy, linkMenuLazy } from '../menusLazy.ts';
import { copy, openMenu, withMessageActions, type MenuSpec } from '../menuState.tsx';
import { viewMailPicture } from './pictures.ts';

/** Opened as chat's links are: the desktop helper, else a new tab (Android: its browser). */
export function openOut(url: string) {
  if (/^tel:/i.test(url)) return window.location.assign(url);
  void openLink(url).then((ok) => {
    if (ok) return;
    if (/^mailto:/i.test(url)) window.location.assign(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  });
}

/** The site a link's text names when it is not where the link goes; null when they agree (or the text names none). */
export function linkMismatch(url: URL, text: string): string | null {
  const shown = url.protocol === 'mailto:' ? null : shownHost(text);
  return shown && hostsDiffer(shown, url.hostname) ? shown : null;
}

/** A click and a hold show the same warning. Only the hold includes the mail's own actions. */
function mismatchMenu(url: URL, shown: string): MenuSpec {
  return {
    label: 'Open link',
    items: [
      {
        kind: 'row',
        render: () => (
          <div class="cm-target mail-link-ask">
            The link shows {shown} but goes to <b>{url.hostname}</b>
          </div>
        ),
      },
      { label: `Open ${url.hostname}`, icon: 'external', run: () => openOut(url.href) },
      { label: 'Copy the link', icon: 'copy', hint: 'C', run: () => void copy(url.href, 'Link copied') },
    ],
  };
}

export function askLink(url: URL, shown: string, at: { x: number; y: number }) {
  openMenu(at, mismatchMenu(url, shown));
}

/** A linked picture still follows its link on click. Its menu can open the picture itself in either mail view. */
export async function mailLinkActions(link: HTMLAnchorElement, picture: HTMLImageElement | null): Promise<MenuSpec | null> {
  const url = new URL(link.href);
  const shown = linkMismatch(url, link.textContent ?? '');
  const target: MenuSpec | null = link.getAttribute('href')?.startsWith('#')
    ? { items: [{ label: 'Open Link', icon: 'link', run: () => link.click() }] }
    : shown ? mismatchMenu(url, shown) : await linkMenuLazy(url.href, null);
  if (target && picture) target.items.unshift({ label: 'Open Image', icon: 'image', hint: 'I', run: () => viewMailPicture(picture) });
  return target;
}

/** A link or file in a letter keeps the mail's own reply and filing actions. */
export async function mailLinkMenu(link: HTMLAnchorElement, messageId: string, message: MenuSpec): Promise<MenuSpec> {
  let target: MenuSpec | null;
  if (link.dataset.att !== undefined) {
    // Match MailFiles: its part may have loaded after the timeline's copy of the message.
    const files = bodies.get(messageId)?.attachments.map(mailFileSource) ?? [];
    const file = files[Number(link.dataset.att)];
    if (!file) return message;
    target = await attachmentMenuLazy(file, null, files.filter((f) => f.kind === 'image'));
  } else {
    target = await mailLinkActions(link, link.querySelector('img.mail-pic'));
  }
  return target ? { ...target, items: withMessageActions(target.items, message.items) } : message;
}
