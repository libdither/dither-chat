/**
 * Lazy bridge to `menus.tsx`, `accountMenu.tsx`, and `mail/Classify.tsx` for startup surfaces (Rail, Sidebar, bits).
 * Before the first menu interaction or idle warmup, nothing from `menus.tsx` (or its 40+ action modules) loads at boot;
 * once warmed after `dither:content`, every helper returns synchronously so hover shortcuts work with zero latency.
 */
import type { MenuResult } from './menuState.tsx';

type MenusMod = typeof import('./menus.tsx');
type AccountMenuMod = typeof import('./accountMenu.tsx');
type ClassifyMod = typeof import('./mail/Classify.tsx');

let menusMod: MenusMod | null = null;
let accountMenuMod: AccountMenuMod | null = null;
let classifyMod: ClassifyMod | null = null;

export function loadClassify(): Promise<ClassifyMod> {
  return import('./mail/Classify.tsx').then((m) => (classifyMod = m));
}
export const peekClassify = (): ClassifyMod | null => classifyMod;

export function warmStartupMenus() {
  void import('./menus.tsx').then((m) => (menusMod = m)).catch(() => {});
  void import('./accountMenu.tsx').then((m) => (accountMenuMod = m)).catch(() => {});
}

export function openPlaceMenuLazy(...args: Parameters<MenusMod['openPlaceMenu']>): void {
  if (menusMod) return menusMod.openPlaceMenu(...args);
  void import('./menus.tsx').then((m) => {
    menusMod = m;
    m.openPlaceMenu(...args);
  });
}

export function accountsMenuLazy(...args: Parameters<MenusMod['accountsMenu']>): MenuResult {
  if (menusMod) return menusMod.accountsMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.accountsMenu(...args);
  });
}

export function accountMenuLazy(...args: Parameters<AccountMenuMod['accountMenu']>): MenuResult {
  if (accountMenuMod) return accountMenuMod.accountMenu(...args);
  return import('./accountMenu.tsx').then((m) => {
    accountMenuMod = m;
    return m.accountMenu(...args);
  });
}

export function conversationMenuLazy(...args: Parameters<MenusMod['conversationMenu']>): MenuResult {
  if (menusMod) return menusMod.conversationMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.conversationMenu(...args);
  });
}

export function chatMenuLazy(...args: Parameters<MenusMod['chatMenu']>): MenuResult {
  if (menusMod) return menusMod.chatMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.chatMenu(...args);
  });
}

export function personMenuLazy(...args: Parameters<MenusMod['personMenu']>): MenuResult {
  if (menusMod) return menusMod.personMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.personMenu(...args);
  });
}

export function spaceMenuLazy(...args: Parameters<MenusMod['spaceMenu']>): MenuResult {
  if (menusMod) return menusMod.spaceMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.spaceMenu(...args);
  });
}

export function folderMenuSpecLazy(...args: Parameters<MenusMod['folderMenuSpec']>): MenuResult {
  if (menusMod) return menusMod.folderMenuSpec(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.folderMenuSpec(...args);
  });
}

export function attachmentMenuLazy(...args: Parameters<MenusMod['attachmentMenu']>): MenuResult {
  if (menusMod) return menusMod.attachmentMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.attachmentMenu(...args);
  });
}

export function identityMenuLazy(...args: Parameters<MenusMod['identityMenu']>): MenuResult {
  if (menusMod) return menusMod.identityMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.identityMenu(...args);
  });
}

export function imageMenuLazy(...args: Parameters<MenusMod['imageMenu']>): MenuResult {
  if (menusMod) return menusMod.imageMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.imageMenu(...args);
  });
}

export function linkMenuLazy(...args: Parameters<MenusMod['linkMenu']>): MenuResult {
  if (menusMod) return menusMod.linkMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.linkMenu(...args);
  });
}

export function messageMenuLazy(...args: Parameters<MenusMod['messageMenu']>): MenuResult {
  if (menusMod) return menusMod.messageMenu(...args);
  return import('./menus.tsx').then((m) => {
    menusMod = m;
    return m.messageMenu(...args);
  });
}
