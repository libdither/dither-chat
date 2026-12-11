/**
 * Conflict-free semantic page & action synchronization for static PR demos
 * (`scripts/static-demo/shim.ts` <-> `scripts/static-demo/wrapper.html`).
 *
 * Pure descriptor/scoring helpers are exported so unit tests can exercise
 * matching, role-family compatibility, overlay isolation, and safe-skip
 * behavior without a browser.
 */

export type RoleFamily = 'picker' | 'option' | 'toggle' | 'tab' | 'input' | 'action';

export interface TargetDescriptor {
  id?: string;
  dataTrack?: string;
  dataKeys?: Record<string, string>;
  href?: string;
  name?: string;
  role?: string;
  roleFamily: RoleFamily;
  rowLabel?: string;
  ariaLabel?: string;
  placeholder?: string;
  title?: string;
  text?: string;
  section?: string;
  inOverlay: boolean;
  overlayLabel?: string;
  nth?: number;
  groupSize?: number;
}

export interface ScrollDescriptor {
  id?: string;
  dataTrack?: string;
  ariaLabel?: string;
  knownClass?: string;
  section?: string;
  inOverlay: boolean;
  isDocument?: boolean;
  nth?: number;
}

export type SyncAction =
  | { kind: 'click'; target: TargetDescriptor }
  | { kind: 'input'; target: TargetDescriptor; value: string }
  | { kind: 'change'; target: TargetDescriptor; value?: string; checked?: boolean; selectedText?: string }
  | { kind: 'scroll'; container: ScrollDescriptor; top: number; left: number; ratioY: number; ratioX: number; maxY: number; maxX: number }
  | { kind: 'key'; key: 'Escape' | 'ArrowDown' | 'ArrowUp' | 'Enter'; target?: TargetDescriptor }
  | { kind: 'dismiss' };

export interface ActionMessage {
  type: 'dither-demo:action';
  side: string;
  seq: number;
  action: SyncAction;
}

export interface ActionResultMessage {
  type: 'dither-demo:action-result';
  side: string;
  seq: number;
  status: 'applied' | 'skipped';
  reason?: string;
  label?: string;
}

export interface CandidateEntry<T = unknown> {
  el: T;
  desc: TargetDescriptor;
}

const DATA_KEY_ATTRS = [
  'data-row',
  'data-conv',
  'data-msg-id',
  'data-id',
  'data-key',
  'data-tab',
  'data-value',
  'data-opt',
  'data-mode',
  'data-theme',
  'data-section',
  'data-action',
  'data-thread',
  'data-person',
  'data-account',
  'data-source',
] as const;

const KNOWN_SCROLL_CLASSES = [
  'side-scroll',
  'timeline-scroll',
  'rail-scroll',
  'mail-list',
  'mail-body',
  'feed-main',
  'feed-srcs',
  'board-scroll',
  'set-body',
  'settings',
  'settings-page',
  'kit-pop',
  'dialog-body',
  'modal-body',
  'drawer-body',
  'people-body',
] as const;

const OVERLAY_SELECTOR = '[data-overlay], [role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], .kit-pop, .menu, .popover, .modal';
const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'summary',
  'input',
  'select',
  'textarea',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="combobox"]',
  '[role="treeitem"]',
  '[data-track]',
  '[data-row]',
  '[data-conv]',
  '[data-id]',
].join(', ');

export const MIN_MATCH_SCORE = 55;

export function normalizeText(raw: string | null | undefined, maxLen = 80): string {
  if (!raw) return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

/** Skip generated/ephemeral IDs (`:r1:`, `kit-pop-12`, `uid-4`, etc.) that differ across builds/mounts. */
export function isEphemeralId(id: string | null | undefined): boolean {
  if (!id) return true;
  const s = id.trim();
  if (!s) return true;
  if (s.startsWith(':r') || s.startsWith('preact-') || s.startsWith('uid-') || s.startsWith('kit-')) return true;
  if (/^(el|id|opt|pop|menu|dlg|tip|lbl|row)[-_]?\d+$/i.test(s)) return true;
  return false;
}

export function normalizeRoleFamily(
  tagName: string,
  role?: string | null,
  inputType?: string | null,
  hasPopup?: string | null,
  classList?: readonly string[] | null,
): RoleFamily {
  const tag = tagName.toLowerCase();
  const r = (role ?? '').toLowerCase();
  const t = (inputType ?? '').toLowerCase();
  const pop = (hasPopup ?? '').toLowerCase();
  const cls = classList ?? [];

  if (tag === 'option' || r === 'option' || r === 'menuitem' || r === 'menuitemradio' || r === 'menuitemcheckbox') {
    return 'option';
  }
  if (tag === 'select' || r === 'combobox' || r === 'listbox' || pop === 'listbox' || cls.includes('kit-trigger')) {
    return 'picker';
  }
  if (r === 'tab') return 'tab';
  if (r === 'switch' || r === 'checkbox' || r === 'radio' || (tag === 'input' && (t === 'checkbox' || t === 'radio'))) {
    return 'toggle';
  }
  if (
    tag === 'textarea' ||
    r === 'textbox' ||
    r === 'searchbox' ||
    (tag === 'input' && t !== 'button' && t !== 'submit' && t !== 'reset' && t !== 'checkbox' && t !== 'radio' && t !== 'range' && t !== 'file')
  ) {
    return 'input';
  }
  return 'action';
}

export function areRoleFamiliesCompatible(a: RoleFamily, b: RoleFamily): boolean {
  if (a === b) return true;
  const pair = a < b ? `${a}:${b}` : `${b}:${a}`;
  // Allow UI refactors that upgrade plain buttons into combobox pickers, tabs, or listbox options.
  return pair === 'action:picker' || pair === 'action:option' || pair === 'action:tab' || pair === 'option:tab';
}

/** Score how strongly `cand` matches `want`. Returns -1 when structurally incompatible. */
export function scoreTargetMatch(want: TargetDescriptor, cand: TargetDescriptor): number {
  if (want.inOverlay !== cand.inOverlay) return -1;
  if (!areRoleFamiliesCompatible(want.roleFamily, cand.roleFamily)) return -1;

  let score = 0;
  let hasIdentityOrLabel = false;

  if (want.dataTrack && cand.dataTrack && want.dataTrack === cand.dataTrack) {
    score += 120;
    hasIdentityOrLabel = true;
  }

  if (want.dataKeys && cand.dataKeys) {
    for (const [k, v] of Object.entries(want.dataKeys)) {
      if (cand.dataKeys[k] === v) {
        score += 115;
        hasIdentityOrLabel = true;
        break;
      }
    }
  }

  if (want.id && cand.id && !isEphemeralId(want.id) && want.id === cand.id) {
    score += 110;
    hasIdentityOrLabel = true;
  }

  if (want.href && cand.href && want.href === cand.href) {
    score += 105;
    hasIdentityOrLabel = true;
  }

  if (want.name && cand.name && want.name === cand.name) {
    score += 90;
    hasIdentityOrLabel = true;
  }

  const wRow = normalizeText(want.rowLabel).toLowerCase();
  const cRow = normalizeText(cand.rowLabel).toLowerCase();
  const wAria = normalizeText(want.ariaLabel).toLowerCase();
  const cAria = normalizeText(cand.ariaLabel).toLowerCase();
  const wTitle = normalizeText(want.title).toLowerCase();
  const cTitle = normalizeText(cand.title).toLowerCase();
  const wPh = normalizeText(want.placeholder).toLowerCase();
  const cPh = normalizeText(cand.placeholder).toLowerCase();
  const wText = normalizeText(want.text).toLowerCase();
  const cText = normalizeText(cand.text).toLowerCase();

  if (wRow && cRow && wRow === cRow) {
    score += 75;
    hasIdentityOrLabel = true;
  } else if (wRow && (cAria === wRow || cTitle === wRow)) {
    score += 65;
    hasIdentityOrLabel = true;
  } else if (cRow && (wAria === cRow || wTitle === cRow)) {
    score += 65;
    hasIdentityOrLabel = true;
  }

  if (wAria && cAria && wAria === cAria) {
    score += 70;
    hasIdentityOrLabel = true;
  } else if (wAria && (cTitle === wAria || cText === wAria)) {
    score += 58;
    hasIdentityOrLabel = true;
  } else if (cAria && (wTitle === cAria || wText === cAria)) {
    score += 58;
    hasIdentityOrLabel = true;
  }

  if (wPh && cPh && wPh === cPh) {
    score += 70;
    hasIdentityOrLabel = true;
  }

  if (wTitle && cTitle && wTitle === cTitle) {
    score += 55;
    hasIdentityOrLabel = true;
  }

  // Visible text matching: primary signal for options, buttons, tabs, links, rows.
  // For pickers, the visible text is the currently selected value, so only use it lightly unless row/aria didn't match.
  if (wText && cText && wText === cText) {
    score += want.roleFamily === 'picker' && cand.roleFamily === 'picker' ? 35 : 62;
    hasIdentityOrLabel = true;
  }

  if (!hasIdentityOrLabel) return -1;

  if (want.roleFamily === cand.roleFamily) score += 10;

  const wSec = normalizeText(want.section).toLowerCase();
  const cSec = normalizeText(cand.section).toLowerCase();
  if (wSec && cSec) {
    if (wSec === cSec) score += 20;
    else score -= 25;
  }

  if (want.inOverlay && want.overlayLabel && cand.overlayLabel) {
    if (normalizeText(want.overlayLabel).toLowerCase() === normalizeText(cand.overlayLabel).toLowerCase()) {
      score += 15;
    } else {
      score -= 20;
    }
  }

  return score;
}

export function pickBestCandidate<T>(
  want: TargetDescriptor,
  candidates: readonly CandidateEntry<T>[],
): { match: T | null; score: number; reason?: string } {
  let bestScore = -1;
  let tied: CandidateEntry<T>[] = [];

  for (const cand of candidates) {
    const s = scoreTargetMatch(want, cand.desc);
    if (s < MIN_MATCH_SCORE) continue;
    if (s > bestScore) {
      bestScore = s;
      tied = [cand];
    } else if (s === bestScore) {
      tied.push(cand);
    }
  }

  if (tied.length === 0) {
    return { match: null, score: -1, reason: want.inOverlay ? 'no matching overlay item' : 'not present on this side' };
  }
  if (tied.length === 1) {
    return { match: tied[0].el, score: bestScore };
  }
  // Safe tie-break: only pick by sibling index when the group structure matches or they share the exact section.
  if (typeof want.nth === 'number' && want.nth >= 0 && want.nth < tied.length) {
    if (want.groupSize === tied.length || Boolean(want.section)) {
      return { match: tied[want.nth].el, score: bestScore };
    }
  }
  return { match: null, score: bestScore, reason: 'ambiguous match' };
}

export function actionDisplayLabel(action: SyncAction): string {
  if (action.kind === 'scroll') return action.container.knownClass || action.container.ariaLabel || 'scroll';
  if (action.kind === 'dismiss') return 'dismiss';
  if (action.kind === 'key') return action.key;
  const t = action.target;
  return t.rowLabel || t.ariaLabel || t.text || t.placeholder || t.title || t.dataTrack || t.name || action.kind;
}

// ------------------------------------------------------------------ DOM helpers (browser only)

function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement || el instanceof SVGElement)) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  if (el.closest('[hidden], [inert]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findOverlayAncestor(el: Element | null): Element | null {
  if (!el) return null;
  return el.closest(OVERLAY_SELECTOR);
}

function extractOverlayLabel(overlay: Element | null): string | undefined {
  if (!overlay) return undefined;
  const aria = normalizeText(overlay.getAttribute('aria-label'));
  if (aria) return aria;
  const heading = overlay.querySelector('h1, h2, h3, h4, .dialog-title, .modal-title, .head');
  const txt = normalizeText(heading?.textContent);
  return txt || undefined;
}

function extractSectionHeading(el: Element): string | undefined {
  const container = el.closest('section, fieldset, [role="dialog"], [role="region"], .set-card, .set-group, .card, .panel, .pane, .sidebar, .timeline, .feed-main');
  if (container) {
    const aria = normalizeText(container.getAttribute('aria-label'));
    if (aria) return aria;
    const h = container.querySelector(':scope > legend, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > .set-h, :scope > .sec-head, :scope > header h1, :scope > header h2, :scope > header h3');
    const txt = normalizeText(h?.textContent);
    if (txt) return txt;
  }
  // Walk backwards through preceding sibling headings in the nearest list/page container.
  let cur: Element | null = el;
  for (let depth = 0; depth < 6 && cur; depth++) {
    let sib = cur.previousElementSibling;
    while (sib) {
      if (/^H[1-4]$/.test(sib.tagName) || sib.classList.contains('set-h') || sib.classList.contains('sec-head')) {
        const txt = normalizeText(sib.textContent);
        if (txt) return txt;
      }
      sib = sib.previousElementSibling;
    }
    cur = cur.parentElement;
  }
  return undefined;
}

function extractRowLabel(el: Element): string | undefined {
  // Explicit <label for="id">
  const id = el.getAttribute('id');
  if (id) {
    try {
      const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      const txt = normalizeText(lbl?.textContent);
      if (txt) return txt;
    } catch {}
  }
  // Wrapping <label> (excluding text inside the control itself)
  const wrapLabel = el.closest('label');
  if (wrapLabel && wrapLabel !== el) {
    const clone = wrapLabel.cloneNode(true) as Element;
    clone.querySelectorAll('button, select, input, textarea, [role="combobox"], .kit-trigger').forEach((n) => n.remove());
    const txt = normalizeText(clone.textContent);
    if (txt) return txt;
  }
  // Settings / form row sibling label (e.g. `.set-rule > .set-rule-label`, `.kit-row`, `.field`)
  const row = el.closest('.set-rule, .set-row, .kit-row, .field, .pref-row, .form-row, tr');
  if (row) {
    const lbl = row.querySelector('.set-rule-label, .set-lbl, .set-name, .kit-lbl, .field-label, .row-label, label, th');
    if (lbl && lbl !== el && !el.contains(lbl)) {
      const txt = normalizeText(lbl.textContent);
      if (txt) return txt;
    }
  }
  return undefined;
}

function normalizeHref(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith('#')) return s;
  try {
    const u = new URL(s, location.href);
    if (u.hash) return u.hash;
    return u.pathname + u.search;
  } catch {
    return s;
  }
}

export function describeElement(el: Element): TargetDescriptor {
  const tag = el.tagName;
  const role = el.getAttribute('role') || undefined;
  const inputType = el instanceof HTMLInputElement ? el.type : undefined;
  const hasPopup = el.getAttribute('aria-haspopup');
  const classList = [...el.classList];
  const roleFamily = normalizeRoleFamily(tag, role, inputType, hasPopup, classList);
  const overlay = findOverlayAncestor(el);

  const dataKeys: Record<string, string> = {};
  for (const attr of DATA_KEY_ATTRS) {
    const v = el.getAttribute(attr);
    if (v) dataKeys[attr] = v;
  }

  let ariaLabel = normalizeText(el.getAttribute('aria-label')) || undefined;
  if (!ariaLabel) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => normalizeText(document.getElementById(id)?.textContent))
        .filter(Boolean);
      if (parts.length) ariaLabel = parts.join(' ');
    }
  }

  const rawId = el.getAttribute('id');
  const id = rawId && !isEphemeralId(rawId) ? rawId : undefined;
  const dataTrack = el.getAttribute('data-track') || undefined;
  const href = tag.toLowerCase() === 'a' ? normalizeHref(el.getAttribute('href')) : undefined;
  const name = el.getAttribute('name') || undefined;
  const placeholder = el.getAttribute('placeholder') || undefined;
  const title = normalizeText(el.getAttribute('title')) || undefined;
  const rowLabel = extractRowLabel(el);
  const text = tag.toLowerCase() === 'input' || tag.toLowerCase() === 'textarea' || tag.toLowerCase() === 'select'
    ? undefined
    : normalizeText(el.textContent) || undefined;
  const section = overlay ? undefined : extractSectionHeading(el);

  return {
    ...(id ? { id } : {}),
    ...(dataTrack ? { dataTrack } : {}),
    ...(Object.keys(dataKeys).length ? { dataKeys } : {}),
    ...(href ? { href } : {}),
    ...(name ? { name } : {}),
    ...(role ? { role } : {}),
    roleFamily,
    ...(rowLabel ? { rowLabel } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(section ? { section } : {}),
    inOverlay: Boolean(overlay),
    ...(overlay ? { overlayLabel: extractOverlayLabel(overlay) } : {}),
  };
}

function describeElementWithNth(el: Element): TargetDescriptor {
  const base = describeElement(el);
  const scope = findOverlayAncestor(el) ?? document;
  const all = [...scope.querySelectorAll(INTERACTIVE_SELECTOR)].filter(isElementVisible);
  const same: Element[] = [];
  for (const other of all) {
    const d = describeElement(other);
    if (scoreTargetMatch(base, d) >= MIN_MATCH_SCORE) {
      same.push(other);
    }
  }
  if (same.length > 1) {
    const idx = same.indexOf(el);
    if (idx >= 0) {
      base.nth = idx;
      base.groupSize = same.length;
    }
  }
  return base;
}

function describeScrollContainer(el: Element): ScrollDescriptor {
  if (el === document.scrollingElement || el === document.documentElement || el === document.body) {
    return { isDocument: true, inOverlay: false };
  }
  const overlay = findOverlayAncestor(el);
  const rawId = el.getAttribute('id');
  const id = rawId && !isEphemeralId(rawId) ? rawId : undefined;
  const dataTrack = el.getAttribute('data-track') || undefined;
  const ariaLabel = normalizeText(el.getAttribute('aria-label')) || undefined;
  const knownClass = KNOWN_SCROLL_CLASSES.find((c) => el.classList.contains(c));
  const section = overlay ? extractOverlayLabel(overlay) : extractSectionHeading(el);

  let nth: number | undefined;
  if (knownClass) {
    const matches = [...document.querySelectorAll(`.${knownClass}`)].filter(isElementVisible);
    if (matches.length > 1) {
      const i = matches.indexOf(el);
      if (i >= 0) nth = i;
    }
  }

  return {
    ...(id ? { id } : {}),
    ...(dataTrack ? { dataTrack } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(knownClass ? { knownClass } : {}),
    ...(section ? { section } : {}),
    inOverlay: Boolean(overlay),
    ...(nth !== undefined ? { nth } : {}),
  };
}

function resolveScrollContainer(desc: ScrollDescriptor): Element | null {
  if (desc.isDocument) return document.scrollingElement || document.documentElement;
  if (desc.id) {
    const byId = document.getElementById(desc.id);
    if (byId && isElementVisible(byId)) return byId;
  }
  if (desc.dataTrack) {
    try {
      const byTrack = document.querySelector(`[data-track="${CSS.escape(desc.dataTrack)}"]`);
      if (byTrack && isElementVisible(byTrack)) return byTrack;
    } catch {}
  }
  if (desc.knownClass) {
    const cands = [...document.querySelectorAll(`.${desc.knownClass}`)].filter((el) => {
      if (!isElementVisible(el)) return false;
      return Boolean(findOverlayAncestor(el)) === desc.inOverlay;
    });
    if (cands.length === 1) return cands[0];
    if (cands.length > 1) {
      if (desc.section) {
        const want = desc.section.toLowerCase();
        const bySec = cands.find((c) => {
          const ov = findOverlayAncestor(c);
          const s = (ov ? extractOverlayLabel(ov) : extractSectionHeading(c))?.toLowerCase();
          return s === want;
        });
        if (bySec) return bySec;
      }
      if (typeof desc.nth === 'number' && desc.nth < cands.length) return cands[desc.nth];
    }
  }
  if (desc.ariaLabel) {
    const want = desc.ariaLabel.toLowerCase();
    const all = [...document.querySelectorAll('[aria-label]')].filter(isElementVisible);
    const match = all.find((el) => normalizeText(el.getAttribute('aria-label')).toLowerCase() === want && Boolean(findOverlayAncestor(el)) === desc.inOverlay);
    if (match) return match;
  }
  return null;
}

function findInteractiveTarget(raw: EventTarget | null): Element | null {
  if (!(raw instanceof Element)) return null;
  const direct = raw.closest(INTERACTIVE_SELECTOR);
  if (direct && isElementVisible(direct)) return direct;
  return null;
}

function hasOpenOverlay(): boolean {
  return [...document.querySelectorAll(OVERLAY_SELECTOR)].some(isElementVisible);
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

export interface ActionSyncOptions {
  side: string;
  initialEnabled?: boolean;
}

export function installActionSync(opts: ActionSyncOptions): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || window.parent === window) return;

  let enabled = opts.initialEnabled !== false;
  let seq = 0;
  let replaying = 0;
  let suppressUntil = 0;
  const scrollSuppressUntil = new WeakMap<Element, number>();
  const pendingScrolls = new Map<Element, ScrollDescriptor>();
  let scrollRaf = 0;

  function withReplaying(fn: () => void): void {
    replaying += 1;
    suppressUntil = performance.now() + 80;
    try {
      fn();
    } finally {
      queueMicrotask(() => {
        replaying = Math.max(0, replaying - 1);
      });
    }
  }

  function isSuppressed(): boolean {
    return !enabled || replaying > 0 || performance.now() < suppressUntil;
  }

  function postAction(action: SyncAction): void {
    const msg: ActionMessage = {
      type: 'dither-demo:action',
      side: opts.side,
      seq: ++seq,
      action,
    };
    try {
      window.parent.postMessage(msg, '*');
    } catch {}
  }

  function postResult(replySeq: number, status: 'applied' | 'skipped', reason?: string, label?: string): void {
    const msg: ActionResultMessage = {
      type: 'dither-demo:action-result',
      side: opts.side,
      seq: replySeq,
      status,
      ...(reason ? { reason } : {}),
      ...(label ? { label } : {}),
    };
    try {
      window.parent.postMessage(msg, '*');
    } catch {}
  }

  // --- Capture user actions (trusted events only -> zero echo loops) ---

  document.addEventListener(
    'click',
    (ev: MouseEvent) => {
      if (!ev.isTrusted || isSuppressed()) return;
      const raw = ev.target instanceof Element ? ev.target : null;
      if (raw && (raw.classList.contains('kit-shade') || raw.classList.contains('modal-backdrop'))) {
        postAction({ kind: 'dismiss' });
        return;
      }
      const target = findInteractiveTarget(raw);
      if (!target) return;
      // Checkboxes/radios and <select> emit `change`; syncing both click and change would double-toggle!
      if (target instanceof HTMLSelectElement) return;
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      postAction({ kind: 'click', target: describeElementWithNth(target) });
    },
    true,
  );

  document.addEventListener(
    'input',
    (ev: Event) => {
      if (!ev.isTrusted || isSuppressed()) return;
      const el = ev.target;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio' || el.type === 'file')) return;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        postAction({ kind: 'input', target: describeElementWithNth(el), value: el.value });
      }
    },
    true,
  );

  document.addEventListener(
    'change',
    (ev: Event) => {
      if (!ev.isTrusted || isSuppressed()) return;
      const el = ev.target;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        postAction({ kind: 'change', target: describeElementWithNth(el), checked: el.checked, value: el.value });
      } else if (el instanceof HTMLSelectElement) {
        const selectedText = normalizeText(el.selectedOptions?.[0]?.textContent) || undefined;
        postAction({ kind: 'change', target: describeElementWithNth(el), value: el.value, selectedText });
      }
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (ev: KeyboardEvent) => {
      if (!ev.isTrusted || isSuppressed()) return;
      if (ev.key === 'Escape') {
        if (hasOpenOverlay()) postAction({ kind: 'key', key: 'Escape' });
        return;
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter') {
        const active = document.activeElement;
        if (!active || active === document.body) return;
        // Only sync arrow/enter navigation inside open overlays or combobox/tab/listbox controls (not plain textarea typing).
        if (active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.type !== 'search')) return;
        if (findOverlayAncestor(active) || active.matches('[role="combobox"], [role="tab"], [role="option"], [role="listbox"], .kit-trigger')) {
          postAction({ kind: 'key', key: ev.key, target: describeElementWithNth(active) });
        }
      }
    },
    true,
  );

  document.addEventListener(
    'scroll',
    (ev: Event) => {
      if (isSuppressed()) return;
      const raw = ev.target;
      const el =
        raw === document || raw === window
          ? document.scrollingElement || document.documentElement
          : raw instanceof Element
            ? raw
            : null;
      if (!el) return;
      if ((scrollSuppressUntil.get(el) ?? 0) > performance.now()) return;
      const desc = describeScrollContainer(el);
      // Only sync identifiable scroll containers so random inner animations never spam messages.
      if (!desc.isDocument && !desc.knownClass && !desc.id && !desc.dataTrack && !desc.ariaLabel) return;
      pendingScrolls.set(el, desc);
      if (!scrollRaf) {
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          if (isSuppressed()) {
            pendingScrolls.clear();
            return;
          }
          for (const [node, container] of pendingScrolls) {
            const maxY = Math.max(0, node.scrollHeight - node.clientHeight);
            const maxX = Math.max(0, node.scrollWidth - node.clientWidth);
            postAction({
              kind: 'scroll',
              container,
              top: node.scrollTop,
              left: node.scrollLeft,
              ratioY: maxY > 0 ? node.scrollTop / maxY : 0,
              ratioX: maxX > 0 ? node.scrollLeft / maxX : 0,
              maxY,
              maxX,
            });
          }
          pendingScrolls.clear();
        });
      }
    },
    true,
  );

  // --- Replay incoming actions from the sibling pane ---

  function resolveInteractive(want: TargetDescriptor): { match: Element | null; reason?: string } {
    const scopeRoot = want.inOverlay ? document : document;
    const rawCands = [...scopeRoot.querySelectorAll(INTERACTIVE_SELECTOR)].filter((el) => {
      if (!isElementVisible(el)) return false;
      return Boolean(findOverlayAncestor(el)) === want.inOverlay;
    });
    const entries: CandidateEntry<Element>[] = rawCands.map((el) => ({ el, desc: describeElement(el) }));
    const res = pickBestCandidate(want, entries);
    return { match: res.match, reason: res.reason };
  }

  function replayAction(replySeq: number, action: SyncAction): void {
    const label = actionDisplayLabel(action);

    if (action.kind === 'scroll') {
      const target = resolveScrollContainer(action.container);
      if (!target) return;
      const maxY = Math.max(0, target.scrollHeight - target.clientHeight);
      const maxX = Math.max(0, target.scrollWidth - target.clientWidth);
      const nextTop =
        action.maxY > 0 && action.top >= action.maxY - 4
          ? maxY
          : Math.min(maxY, Math.max(0, Math.round(action.top)));
      const nextLeft =
        action.maxX > 0 && action.left >= action.maxX - 4
          ? maxX
          : Math.min(maxX, Math.max(0, Math.round(action.left)));
      scrollSuppressUntil.set(target, performance.now() + 140);
      target.scrollTop = nextTop;
      target.scrollLeft = nextLeft;
      return;
    }

    if (action.kind === 'dismiss') {
      if (!hasOpenOverlay()) return;
      withReplaying(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      postResult(replySeq, 'applied', undefined, label);
      return;
    }

    if (action.kind === 'key') {
      if (action.key === 'Escape') {
        if (!hasOpenOverlay()) {
          postResult(replySeq, 'skipped', 'no open overlay', label);
          return;
        }
        withReplaying(() => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        postResult(replySeq, 'applied', undefined, label);
        return;
      }
      if (!action.target) return;
      const { match, reason } = resolveInteractive(action.target);
      if (!match) {
        postResult(replySeq, 'skipped', reason, label);
        return;
      }
      withReplaying(() => {
        if (match instanceof HTMLElement) match.focus({ preventScroll: true });
        match.dispatchEvent(new KeyboardEvent('keydown', { key: action.key, bubbles: true, cancelable: true }));
      });
      postResult(replySeq, 'applied', undefined, label);
      return;
    }

    const { match, reason } = resolveInteractive(action.target);
    if (!match) {
      postResult(replySeq, 'skipped', reason, label);
      return;
    }

    if (action.kind === 'click') {
      withReplaying(() => {
        if (match instanceof HTMLElement) {
          match.click();
        } else {
          match.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
      });
      postResult(replySeq, 'applied', undefined, label);
      return;
    }

    if (action.kind === 'input') {
      if (!(match instanceof HTMLInputElement || match instanceof HTMLTextAreaElement)) {
        postResult(replySeq, 'skipped', 'target is not a text input', label);
        return;
      }
      withReplaying(() => {
        setNativeValue(match, action.value);
        match.dispatchEvent(new Event('input', { bubbles: true }));
      });
      postResult(replySeq, 'applied', undefined, label);
      return;
    }

    if (action.kind === 'change') {
      if (match instanceof HTMLInputElement && (match.type === 'checkbox' || match.type === 'radio')) {
        if (typeof action.checked === 'boolean' && match.checked !== action.checked) {
          withReplaying(() => {
            match.click();
          });
        }
        postResult(replySeq, 'applied', undefined, label);
        return;
      }
      if (match instanceof HTMLSelectElement) {
        let applied = false;
        if (typeof action.value === 'string' && [...match.options].some((o) => o.value === action.value)) {
          withReplaying(() => {
            setNativeValue(match, action.value!);
            match.dispatchEvent(new Event('change', { bubbles: true }));
          });
          applied = true;
        } else if (action.selectedText) {
          const wantOpt = action.selectedText.toLowerCase();
          const opt = [...match.options].find((o) => normalizeText(o.textContent).toLowerCase() === wantOpt);
          if (opt) {
            withReplaying(() => {
              setNativeValue(match, opt.value);
              match.dispatchEvent(new Event('change', { bubbles: true }));
            });
            applied = true;
          }
        }
        postResult(replySeq, applied ? 'applied' : 'skipped', applied ? undefined : 'option not present', label);
        return;
      }
      postResult(replySeq, 'skipped', 'incompatible control', label);
    }
  }

  window.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'dither-demo:set-sync-actions' && typeof msg.enabled === 'boolean') {
      enabled = msg.enabled;
    } else if (msg.type === 'dither-demo:replay-action' && msg.action && typeof msg.seq === 'number') {
      if (!enabled) return;
      replayAction(msg.seq, msg.action as SyncAction);
    }
  });
}
