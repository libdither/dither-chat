/**
 * A link out of a mail (docs/mail.md "Links"), for the framed mail (HtmlBody.tsx) and a mail's words in a chat
 * (MailChat.tsx). Keep the same click policy for the letter, quoted text and the sender's own layout.
 */
import { hostsDiffer, shownHost } from '@dither-chat/protocol';
import { openLink } from '../../desk.ts';
import { mailFileSource } from '../../files.ts';
import { bodies } from '../../mail/held.ts';
import { linkify } from '../../mail/text.ts';
import { touchOnly } from '../../phone.ts';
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
export function linkMismatch(url: Pick<URL, 'protocol' | 'hostname'>, text: string): string | null {
  const shown = url.protocol === 'mailto:' ? null : shownHost(text);
  return shown && hostsDiffer(shown, url.hostname) ? shown : null;
}

/** Keep the same actions when warning about a mismatch, without advertising a shortcut past the warning. */
function linkPrompt({ href, hostname }: HTMLAnchorElement, shown: string | null): MenuSpec {
  return {
    label: shown ? 'Open link' : 'Link actions',
    items: [
      {
        kind: 'row',
        render: () => shown ? (
          <div class="cm-target mail-link-ask">
            The link shows {shown} but goes to <b>{hostname}</b>
          </div>
        ) : (
          <div class="cm-target" dir="auto">{href}</div>
        ),
      },
      {
        label: shown ? `Open ${hostname}` : 'Open Link',
        icon: 'external',
        hint: shown ? undefined : 'O',
        detail: shown ? undefined : 'Shift-click the link to open directly',
        run: () => openOut(href),
      },
      { label: shown ? 'Copy the link' : 'Copy Link', icon: 'copy', hint: 'C', run: () => void copy(href, 'Link copied') },
    ],
  };
}

/** Leave normal presses to the caret. Only Shift-click should reach the opener, including when paired. */
export function draftLink(e: MouseEvent) {
  const link = (e.target as Element).closest<HTMLAnchorElement>('a[href]');
  if (!link) return;
  if (e.type === 'click' && e.shiftKey) clickMailLink(e, link);
  else if (e.type !== 'mousedown' || e.shiftKey) e.preventDefault();
}

/** Handle Shift here too. The browser would open a separate window and bypass the desktop helper. */
export function clickMailLink(e: MouseEvent, link: HTMLAnchorElement, frame?: HTMLIFrameElement) {
  e.preventDefault();
  e.stopPropagation();
  if (!/^(https?|mailto):$/.test(link.protocol)) return;
  const shown = linkMismatch(link, link.textContent ?? '');
  const pointer = (e as PointerEvent).pointerType;
  const tap = pointer === 'touch' || pointer === 'pen' || (!pointer && touchOnly.value);
  if (!shown && (tap || e.shiftKey)) return openOut(link.href);

  // Leave the link visible and ready for a Shift-click in the same spot.
  const offset = frame?.getBoundingClientRect();
  const rect = link.getBoundingClientRect();
  const top = offset?.top ?? 0;
  const at = { x: (offset?.left ?? 0) + rect.left, y: top + rect.bottom + 4 };
  openMenu(at, { ...linkPrompt(link, shown), flipY: top + rect.top - 4 });
}

/** Keep the original text in the full message. Chat can supply a shorter label for bare URLs. */
export function linkedText(text: string, label?: (url: string) => string) {
  return linkify(text).map((p) => 'url' in p ? <a {...mailLinkProps(p.url)}>{label ? label(p.url) : p.text}</a> : p.text);
}

export function mailLinkProps(href: string) {
  return {
    href,
    title: href,
    target: '_blank',
    rel: 'noreferrer noopener',
    onClick: (e: MouseEvent & { currentTarget: HTMLAnchorElement }) => clickMailLink(e, e.currentTarget),
    onAuxClick: (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    },
  };
}

/** A linked picture's menu can open the picture itself in either mail view. */
export async function mailLinkActions(link: HTMLAnchorElement, picture: HTMLImageElement | null): Promise<MenuSpec | null> {
  const shown = linkMismatch(link, link.textContent ?? '');
  const target: MenuSpec | null = link.getAttribute('href')?.startsWith('#')
    ? { items: [{ label: 'Open Link', icon: 'link', run: () => link.click() }] }
    : shown ? linkPrompt(link, shown) : await linkMenuLazy(link.href, null);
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
