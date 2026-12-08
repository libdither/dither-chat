/**
 * How your own name and picture show across the app (docs/profile.md "How you appear"): synced through ArrangeSettings
 * on the hub (arrange.ts), kept in its own tiny signal so model.ts never imports arrange.ts.
 */
import { signal } from '@preact/signals';
import { DEFAULT_SELF_NAME_MODE, DEFAULT_SELF_PICTURE_MODE, isSelfNameMode, isSelfPictureMode, type ArrangeSettings, type SelfNameMode, type SelfPictureMode } from '@dither-chat/protocol';

const ARRANGE_KEY = 'dither-chat:arrange';

function initial(): { name: SelfNameMode; picture: SelfPictureMode } {
  try {
    if (typeof localStorage === 'undefined') return { name: DEFAULT_SELF_NAME_MODE, picture: DEFAULT_SELF_PICTURE_MODE };
    const a = JSON.parse(localStorage.getItem(ARRANGE_KEY) ?? '') as Partial<ArrangeSettings>;
    return {
      name: isSelfNameMode(a?.selfName) ? a.selfName : DEFAULT_SELF_NAME_MODE,
      picture: isSelfPictureMode(a?.selfPicture) ? a.selfPicture : DEFAULT_SELF_PICTURE_MODE,
    };
  } catch {
    return { name: DEFAULT_SELF_NAME_MODE, picture: DEFAULT_SELF_PICTURE_MODE };
  }
}

export const selfDisplayState = signal<{ name: SelfNameMode; picture: SelfPictureMode }>(initial());

export const selfNameMode = (): SelfNameMode => selfDisplayState.value.name;
export const selfPictureMode = (): SelfPictureMode => selfDisplayState.value.picture;

/** Synced from ArrangeSettings (arrange.ts). Returns true when either mode changed. */
export function syncSelfDisplay(a: Pick<ArrangeSettings, 'selfName' | 'selfPicture'>): boolean {
  const name = isSelfNameMode(a.selfName) ? a.selfName : DEFAULT_SELF_NAME_MODE;
  const picture = isSelfPictureMode(a.selfPicture) ? a.selfPicture : DEFAULT_SELF_PICTURE_MODE;
  const cur = selfDisplayState.value;
  if (cur.name === name && cur.picture === picture) return false;
  selfDisplayState.value = { name, picture };
  return true;
}

export const SELF_NAME_OPTIONS: readonly { mode: SelfNameMode; label: string; help: string }[] = [
  { mode: 'default', label: 'Default name everywhere', help: 'Always show your default profile name.' },
  { mode: 'both', label: 'Default + platform name', help: 'Show your default name, with the account’s platform name beside it when they differ.' },
  { mode: 'multi', label: 'Default, platform in merged chats', help: 'Show your default name in single chats, and each account’s name in multi-route chats.' },
  { mode: 'platform', label: 'Platform-specific name', help: 'Show each account’s own name on its network.' },
];
