/**
 * Which version of the app this device runs, and the ones it ran before (Settings, About): each build's git commit,
 * its title and time, and when this device first started it. Kept on the device, newest first; a device that is new
 * to the app knows only what it has run since.
 */
declare const __BUILD_SHA__: string;
declare const __BUILD_SUBJECT__: string;
declare const __BUILD_TIME__: number;

export interface Version {
  /** The commit's short sha; 'dev' for a build git could not name. */
  sha: string;
  /** The commit's title. */
  subject: string;
  /** When the commit was made, ms. */
  committed: number;
  /** When this device first started it, ms. */
  at: number;
}

export const THIS_BUILD = {
  sha: typeof __BUILD_SHA__ === 'string' ? __BUILD_SHA__ : 'dev',
  subject: typeof __BUILD_SUBJECT__ === 'string' ? __BUILD_SUBJECT__ : '',
  committed: typeof __BUILD_TIME__ === 'number' ? __BUILD_TIME__ : 0,
};

const KEY = 'dither-chat:versions';
const KEEP = 50;

/** The list with this build at its head: added when it is new here, otherwise as it was. */
export function withBuild(list: Version[], build: Omit<Version, 'at'>, now: number): Version[] {
  if (list[0]?.sha === build.sha) return list;
  return [{ ...build, at: now }, ...list.filter((v) => v.sha !== build.sha)].slice(0, KEEP);
}

function read(): Version[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => x && typeof x.sha === 'string' && typeof x.at === 'number') : [];
  } catch {
    return [];
  }
}

/** At start: this build goes at the head of the list when it is new on this device. */
export function noteVersion(now = Date.now()) {
  const list = read();
  const next = withBuild(list, THIS_BUILD, now);
  if (next === list) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
}

/** The versions this device has run, newest (this one) first. */
export function versionsRun(): Version[] {
  const list = read();
  return list[0]?.sha === THIS_BUILD.sha ? list : withBuild(list, THIS_BUILD, Date.now());
}
