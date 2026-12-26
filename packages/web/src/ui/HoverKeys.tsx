/**
 * Fast hover shortcuts and the ` menu trigger (docs/menus.md "Hover shortcuts"):
 * - ` (when not typing) or Ctrl+` (even in the message box) opens the context menu on whatever sits under the pointer.
 * - In Browse mode (not typing, e.g. after Esc in an empty message box), hovering shows keycap hints on the action bar
 *   and single keys act directly on the hovered message, inbox row, rail server/folder, attachment or link.
 * - I returns focus to the open conversation's message box.
 */
import { useEffect } from 'preact/hooks';
import { effect } from '@preact/signals';
import { countKey } from '../clicklog.ts';
import { fullKey, pageOf } from '../clicks.ts';
import { readHoverKey } from '../hoverkeys.ts';
import { isMailThread } from '../mail/chats.ts';
import { layerCount, touchOnly } from '../phone.ts';
import { contextMenu, openHoverMenu, openMenu, peekMenuOrAsync, type MenuEntry, type MenuSpec } from './menuState.tsx';
import { resolveNavigation, type Navigation } from './navigation.tsx';

const COVERS = '[data-overlay]:not([data-overlay="passive"])';

function isTyping(el: Element | null): boolean {
  return !!el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
}

function isCovered(): boolean {
  return layerCount() > 0 || !!document.querySelector(COVERS);
}

type ActionItem = Extract<MenuEntry, { label: string; kind?: 'item' }>;
const isAction = (e: MenuEntry): e is ActionItem => (!e.kind || e.kind === 'item') && !e.disabled;

function applyMenuHint(spec: MenuSpec | null, x: number, y: number, hint: string, force: boolean, nav: Navigation): boolean {
  if (!spec) return false;
  const matches = (it: MenuEntry): it is ActionItem => isAction(it) && (it.hint?.toLowerCase() === hint || !!it.altHints?.includes(hint));
  const item = (spec.link?.expanded && spec.link.actions.find(matches)) || spec.items.find(matches) || spec.items.find((it): it is ActionItem => isAction(it) && !!it.hoverShortcuts)?.sub?.find(matches);
  if (!item) return false;
  if (force && !item.forceRun) return false;
  if (item.track) countKey(`${fullKey(item.track, spec.track ?? null, pageOf(nav.currentRoute()))} (hover ${force ? `Shift+${item.hint}` : item.hint})`);
  else countKey(`keys: hover (${force ? `Shift+${item.hint}` : item.hint})`);
  if (force && item.forceRun) item.forceRun();
  else if (item.sub) openMenu({ x, y }, { label: item.label, track: spec.track, items: item.sub }, undefined, nav);
  else item.run?.();
  return true;
}

function runMenuHint(el: Element, x: number, y: number, hint: string, force = false): boolean {
  const nav = resolveNavigation(el);
  const res = peekMenuOrAsync(el, x, y);
  if (!res) return false;
  if (typeof (res as Promise<MenuSpec | null>).then === 'function') {
    void (res as Promise<MenuSpec | null>).then((spec) => applyMenuHint(spec, x, y, hint, force, nav));
    return true;
  }
  return applyMenuHint(res as MenuSpec, x, y, hint, force, nav);
}

/** Mounted once at the app root (App.tsx). */
export function HoverKeys() {
  useEffect(() => {
    let ptr: { x: number; y: number } | null = null;
    const syncBrowse = () => {
      const on = !touchOnly.value && !isTyping(document.activeElement) && !isCovered();
      document.documentElement.classList.toggle('browse-keys', on);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      ptr = { x: e.clientX, y: e.clientY };
    };
    const onFocus = () => queueMicrotask(syncBrowse);
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || touchOnly.value) return;
      const target = e.target instanceof Element ? e.target : null;
      const r = resolveNavigation(target).currentRoute();
      const mail = r.view === 'inbox' ? (isMailThread(r.conv) ? 'thread' : r.mail ? 'list' : 'none') : 'none';
      const out = readHoverKey({
        key: e.key,
        code: e.code,
        alt: e.altKey,
        ctrl: e.ctrlKey,
        meta: e.metaKey,
        shift: e.shiftKey,
        repeat: e.repeat,
        composing: e.isComposing,
        typing: isTyping(target),
        covered: isCovered(),
        hasSelection: !!window.getSelection()?.toString(),
        mail,
      });
      if (!out) return;

      if (out.kind === 'compose') {
        const ta = [...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea:not(:disabled)')].find((el) => el.getClientRects().length > 0);
        if (!ta) return;
        e.preventDefault();
        countKey('keys: focus composer (I)');
        ta.focus();
        return;
      }

      if (!ptr) return;
      const under = document.elementFromPoint(ptr.x, ptr.y);
      if (!under) return;

      if (out.kind === 'menu') {
        if (!openHoverMenu(under, ptr.x, ptr.y)) return;
        e.preventDefault();
        countKey(out.how === 'ctrl' ? 'keys: hover menu (Ctrl+`)' : 'keys: hover menu (`)');
        return;
      }

      if (out.kind === 'digit') {
        if (out.digit <= 4) {
          const msg = under.closest('.msg:not(.system)');
          const btn = msg?.querySelector<HTMLButtonElement>(`.msg-actions button[data-key="${out.digit}"]:not(:disabled)`);
          if (btn) {
            e.preventDefault();
            countKey(`keys: hover react (${out.digit})`);
            btn.click();
            return;
          }
        }
        if (runMenuHint(under, ptr.x, ptr.y, String(out.digit))) e.preventDefault();
        return;
      }

      if (out.force) {
        if (runMenuHint(under, ptr.x, ptr.y, out.hint, true)) e.preventDefault();
        return;
      }

      if (out.hint === 'd') {
        const mark = under.closest('.inbox-row')?.querySelector<HTMLButtonElement>('.row-mark:not(:disabled)');
        if (mark) {
          e.preventDefault();
          countKey('keys: hover reply mark (D)');
          mark.click();
          return;
        }
      }

      const msg = under.closest('.msg:not(.system)');
      if (msg && !under.closest('[data-att], .msg-body a, .msg-author, .avatar-btn')) {
        const want = out.hint === 'del' ? 'd' : out.hint;
        const barBtn = [...msg.querySelectorAll<HTMLButtonElement>('.msg-actions button[data-key]:not(:disabled)')].find((b) => b.dataset.key?.toLowerCase() === want);
        if (barBtn) {
          e.preventDefault();
          countKey(`keys: hover action (${barBtn.dataset.key})`);
          barBtn.click();
          return;
        }
      }

      if (runMenuHint(under, ptr.x, ptr.y, out.hint)) e.preventDefault();
    };

    const stopSig = effect(() => {
      touchOnly.value;
      contextMenu.value;
      syncBrowse();
    });
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('focusin', onFocus, true);
    document.addEventListener('focusout', onFocus, true);
    window.addEventListener('keydown', onKey);
    syncBrowse();
    return () => {
      stopSig();
      document.documentElement.classList.remove('browse-keys');
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('focusin', onFocus, true);
      document.removeEventListener('focusout', onFocus, true);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return null;
}
