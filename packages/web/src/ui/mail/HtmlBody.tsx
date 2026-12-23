/**
 * A mail's HTML (docs/mail-design.md §7): the hub's sanitised copy in a frame sandboxed without scripts, on a white
 * sheet in every theme, scaled down to fit the width when the mail is wider than the screen.
 *
 * Nothing runs in the frame. The page reaches into it (same origin, the only thing `allow-same-origin` is for) to size
 * it, fold the quoted part behind ···, catch every click on a link and open it the way chat's links open (a link whose
 * text names another site asks first), and hand touches to the pager so a swipe over the body still goes back.
 * When the frame cannot load (the hub is away), the text part shows instead.
 *
 * Formatted plain HTML (`html.formatted`: bold, headings, code, and no colours or fonts of its own, as Markdown sent
 * from here makes) is drawn in the app's theme instead of on the sheet: the page gives the frame its colours and font.
 */
import type * as P from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bodies } from '../../mail/api.ts';
import { api } from '../../state.ts';
import { mailChanged } from '../../versions.ts';
import { askLink, linkMismatch, mailLinkActions, openOut } from './linkOut.tsx';
import { pictureLabel, viewMailPicture } from './pictures.ts';
import { openMenu } from '../menuState.tsx';
import { longPress } from '../longpress.ts';
import { forwardTouches } from '../Pager.ts';
import { ImageBanner } from './ImageBanner.tsx';
import type { BodyProps } from './slots.tsx';
import { TextBody } from './TextBody.tsx';
import { themeFrame } from './frameTheme.ts';

/** The quoted part: the top-level quotes the hub marked that nothing but more quotes follows. */
function foldQuotes(doc: Document, wrap: HTMLElement): HTMLElement[] {
  const quotes = [...wrap.querySelectorAll<HTMLElement>('.dc-quote')].filter((q) => !q.parentElement?.closest('.dc-quote'));
  const hide: HTMLElement[] = [];
  for (const q of quotes.reverse()) {
    if (q.dataset.dcQuote === 'rest') {
      for (let n: Element | null = q; n; n = n.nextElementSibling) hide.push(n as HTMLElement);
      continue;
    }
    // Text after it that is not itself quoted: an inline reply, so this quote stays.
    const r = doc.createRange();
    r.setStartAfter(q);
    r.setEnd(wrap, wrap.childNodes.length);
    const after = r.cloneContents();
    after.querySelectorAll('.dc-quote').forEach((x) => x.remove());
    if ((after.textContent ?? '').trim()) break;
    hide.push(q);
  }
  if (!hide.length) return [];
  for (const h of hide) h.classList.add('dc-folded');
  // Nothing would be left to read above it: show it all.
  if (!wrap.innerText.trim()) {
    for (const h of hide) h.classList.remove('dc-folded');
    return [];
  }
  const first = hide.reduce((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING ? b : a));
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'dc-fold';
  btn.textContent = '···';
  btn.title = 'Show the quoted text';
  btn.setAttribute('aria-expanded', 'false');
  first.before(btn);
  return hide;
}

/** Everything the page does inside a loaded frame; returns how to undo it. */
function host(f: HTMLIFrameElement, doc: Document, themed: boolean): () => void {
  const win = doc.defaultView!;
  const wrap = doc.querySelector<HTMLElement>('.dc-mail')!;
  const unTheme = themed ? themeFrame(f, doc) : null;
  const folded = foldQuotes(doc, wrap);
  let width = 0;
  const fit = () => {
    const W = f.clientWidth;
    width = W;
    if (!W) return;
    wrap.style.transform = '';
    wrap.style.width = '';
    const natural = Math.max(wrap.scrollWidth, doc.documentElement.scrollWidth);
    let k = 1;
    if (natural > W + 1) {
      k = W / natural;
      wrap.style.width = `${natural}px`;
      wrap.style.transformOrigin = '0 0';
      wrap.style.transform = `scale(${k})`;
    }
    f.style.height = `${Math.max(24, Math.ceil(wrap.offsetHeight * k))}px`;
  };

  // Keep the sender's layout intact. An unlinked image acts like the picture button in the chat.
  for (const img of wrap.querySelectorAll('img')) {
    if (img.closest('a[href]')) {
      img.style.setProperty('-webkit-touch-callout', 'none');
      continue;
    }
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', pictureLabel(img.alt));
    img.style.cursor = 'zoom-in';
  }
  const context = (e: MouseEvent) => {
    if (e.shiftKey || !(e.target instanceof win.Element)) return;
    const link = e.target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return;
    const picture = e.target instanceof win.HTMLImageElement ? e.target : link.querySelector('img');
    if (!picture) return;
    e.preventDefault();
    if (e.type === 'contextmenu' && (e as PointerEvent).pointerType === 'touch') return;
    const r = f.getBoundingClientRect();
    openMenu({ x: r.left + e.clientX, y: r.top + e.clientY }, mailLinkActions(link, picture));
  };
  const press = longPress(context);
  const down = (e: PointerEvent) => {
    if (e.target instanceof win.HTMLImageElement && e.target.closest('a[href]')) press.onPointerDown(e);
    else press.onPointerCancel();
  };
  const click = (e: MouseEvent) => {
    const el = e.target instanceof win.Element ? e.target : ((e.target as Node | null)?.parentElement ?? null);
    const toggle = el?.closest('.dc-fold');
    if (toggle) {
      e.preventDefault();
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('title', open ? 'Hide the quoted text' : 'Show the quoted text');
      for (const h of folded) h.classList.toggle('dc-folded', !open);
      return fit();
    }
    const a = el?.closest<HTMLAnchorElement>('a[href]');
    if (!a) {
      if (el instanceof win.HTMLImageElement) viewMailPicture(el);
      return;
    }
    // Never followed in the frame.
    e.preventDefault();
    e.stopPropagation();
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {}
      doc.getElementById(id)?.scrollIntoView({ block: 'start' });
      return;
    }
    let url: URL;
    try {
      url = new URL(a.href);
    } catch {
      return;
    }
    if (!/^(https?|mailto):$/.test(url.protocol)) return;
    const shown = linkMismatch(url, a.textContent ?? '');
    if (shown) {
      const r = f.getBoundingClientRect();
      return askLink(url, shown, { x: r.left + e.clientX, y: r.top + e.clientY });
    }
    openOut(url.href);
  };
  const block = (e: Event) => e.preventDefault();
  // The app's keys (Escape, Ctrl+K) work with the focus in the frame too.
  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof win.HTMLImageElement && !e.target.closest('a[href]')) {
      e.preventDefault();
      return viewMailPicture(e.target);
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, bubbles: true, cancelable: true }));
  };
  doc.addEventListener('click', click, true);
  doc.addEventListener('contextmenu', context, true);
  doc.addEventListener('pointerdown', down);
  doc.addEventListener('pointermove', press.onPointerMove);
  doc.addEventListener('pointerup', press.onPointerUp);
  doc.addEventListener('pointercancel', press.onPointerCancel);
  doc.addEventListener('auxclick', block, true);
  doc.addEventListener('submit', block, true);
  doc.addEventListener('keydown', key);
  // Images arriving change the height.
  doc.addEventListener('load', fit, true);
  doc.addEventListener('error', fit, true);
  const ro = new ResizeObserver(() => f.clientWidth !== width && fit());
  ro.observe(f);
  const untouch = forwardTouches(f);
  fit();
  // Web fonts and late layout.
  const late = setTimeout(fit, 400);
  return () => {
    unTheme?.();
    clearTimeout(late);
    ro.disconnect();
    untouch();
    doc.removeEventListener('click', click, true);
    doc.removeEventListener('contextmenu', context, true);
    press.onPointerCancel();
    doc.removeEventListener('pointerdown', down);
    doc.removeEventListener('pointermove', press.onPointerMove);
    doc.removeEventListener('pointerup', press.onPointerUp);
    doc.removeEventListener('pointercancel', press.onPointerCancel);
    doc.removeEventListener('auxclick', block, true);
    doc.removeEventListener('submit', block, true);
    doc.removeEventListener('keydown', key);
    doc.removeEventListener('load', fit, true);
    doc.removeEventListener('error', fit, true);
  };
}

/** Bodies asked of the hub again this session. */
const checked = new Set<string>();

/**
 * A body kept from an earlier session (the offline snapshot) may be stale: images allowed since, on another device or
 * for the sender, or a newer sanitiser. Asked again once, quietly; offline the kept one stays.
 */
function useFresh(messageId: string) {
  useEffect(() => {
    if (checked.has(messageId)) return;
    checked.add(messageId);
    api<P.MailBodyView>(`/api/mail/messages/${encodeURIComponent(messageId)}/body`)
      .then((b) => {
        if (JSON.stringify(b) === JSON.stringify(bodies.get(messageId))) return;
        bodies.set(messageId, b);
        mailChanged();
      })
      .catch(() => checked.delete(messageId));
  }, [messageId]);
}

export function HtmlBody(p: BodyProps) {
  const html = p.body.html!;
  useFresh(p.message.id);
  const frame = useRef<HTMLIFrameElement>(null);
  // Key readiness to the active frame URL + format so changing `html.url` (e.g. Load all) switches back to `loading`
  // on the same render instead of leaving `.mail-html.ready` on the DOM until useLayoutEffect's setState commits.
  const key = `${html.url}\0${html.formatted ? 1 : 0}`;
  const [settled, setSettled] = useState<{ key: string; state: 'ready' | 'failed' } | null>(null);
  const state = settled?.key === key ? settled.state : 'loading';
  useLayoutEffect(() => {
    const f = frame.current;
    if (!f) return;
    let undo: (() => void) | null = null;
    const loaded = () => {
      undo?.();
      undo = null;
      const doc = f.contentDocument;
      if (!doc?.querySelector('.dc-mail')) {
        // about:blank before the real document, or an error from the hub.
        if (doc && doc.URL !== 'about:blank') setSettled({ key, state: 'failed' });
        return;
      }
      undo = host(f, doc, !!html.formatted);
      setSettled({ key, state: 'ready' });
    };
    f.addEventListener('load', loaded);
    if (f.contentDocument?.readyState === 'complete') loaded();
    return () => {
      f.removeEventListener('load', loaded);
      undo?.();
    };
  }, [key]);
  if (state === 'failed') return <TextBody {...p} />;
  const from = p.message.from.name || p.message.from.email;
  return (
    <div class={`mail-html ${state}`}>
      <ImageBanner message={p.message} body={p.body} />
      <div class={`mail-sheet ${html.formatted ? 'themed' : ''}`}>
        <iframe ref={frame} key={html.url} class="mail-frame" src={html.url} sandbox="allow-same-origin" referrerpolicy="no-referrer" title={`Mail from ${from}`} />
      </div>
    </div>
  );
}
