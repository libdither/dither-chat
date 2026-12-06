/**
 * Fast hover shortcuts and the ` menu trigger (docs/menus.md "Hover shortcuts"): pure key rules with no DOM, so unit
 * tests can import them directly. `ui/HoverKeys.tsx` tracks the pointer, maintains Browse mode, and acts on the target.
 */

export interface HoverKeyIn {
  key: string;
  code: string;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  repeat: boolean;
  composing: boolean;
  /** Focus is in a text field, text area, select or editable text. */
  typing: boolean;
  /** A menu, sheet, dialog, picker, palette or viewer is over the page. */
  covered: boolean;
  /** Text is currently selected in the page (keeps bare C from fighting a copy). */
  hasSelection: boolean;
  /** Whether the open page is a mail list or a mail thread, which owns its own bare keys (mail/Composer.tsx, Filing.tsx). */
  mail?: 'none' | 'list' | 'thread';
}

type HoverKeyOut =
  /** Open the context menu on whatever sits under the pointer. */
  | { kind: 'menu'; how: 'bare' | 'ctrl' }
  /** Jump back into the conversation's message box from Browse mode. */
  | { kind: 'compose' }
  /** Quick reaction (1-4 on a message) or numbered quick-jump (1-9 on a server/folder). */
  | { kind: 'digit'; digit: number }
  /** Direct 1-key action on the hovered target (matches a hover button or menu hint). `force`: Shift+D force-delete. */
  | { kind: 'action'; hint: string; force?: boolean }
  | null;

/**
 * Bare keys owned by other global/pane listeners that hover shortcuts must never steal:
 * g (PlaceKeys), n (NextUnread), j/k/x (ForYou), i (focus composer).
 */
const RESERVED_BARE = new Set(['g', 'n', 'j', 'k', 'x', 'i']);
/** Bare keys owned by mail lists (mail/Composer.tsx, mail/Filing.tsx). */
const MAIL_LIST_KEYS = new Set(['c', 'e', 's', 'u']);
/** Additional bare keys owned by an open mail thread (mail/Composer.tsx: reply, reply all, forward). */
const MAIL_THREAD_KEYS = new Set(['r', 'a', 'f']);

export const isBackquote = (key: string, code: string) => code === 'Backquote' || key === '`';

/** Normalize a key inside an open context menu to match `MenuEntry.hint` (lowercased). */
export function menuKeyName(key: string): string | null {
  if (key === 'Delete' || key === 'Backspace') return 'del';
  return key.length === 1 ? key.toLowerCase() : null;
}

/** Decide what a keydown should do for hover shortcuts. */
export function readHoverKey(k: HoverKeyIn): HoverKeyOut {
  if (k.composing || k.repeat || k.covered || k.alt || k.meta) return null;
  if (isBackquote(k.key, k.code) && !k.shift) {
    if (k.ctrl) return { kind: 'menu', how: 'ctrl' };
    if (!k.typing) return { kind: 'menu', how: 'bare' };
    return null;
  }
  if (k.typing || k.ctrl) return null;
  if (k.shift) {
    if (k.key === 'D' || k.key === 'd') return { kind: 'action', hint: 'd', force: true };
    return null;
  }
  if (k.key === 'i' || k.key === 'I') return { kind: 'compose' };
  if (/^[1-9]$/.test(k.key)) return { kind: 'digit', digit: Number(k.key) };
  if (k.key === 'Delete') return { kind: 'action', hint: 'del' };
  if (k.key.length === 1 && /^[a-z]$/i.test(k.key)) {
    const lower = k.key.toLowerCase();
    if (RESERVED_BARE.has(lower)) return null;
    if (k.mail && k.mail !== 'none' && MAIL_LIST_KEYS.has(lower)) return null;
    if (k.mail === 'thread' && MAIL_THREAD_KEYS.has(lower)) return null;
    if (lower === 'c' && k.hasSelection) return null;
    return { kind: 'action', hint: lower };
  }
  return null;
}
