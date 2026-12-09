/**
 * Which version of the app this device runs, and the ones it ran before (Settings, About): each build's git commit,
 * its title and time, and when this device first started it. Kept on the device, newest first; a device that is new
 * to the app knows only what it has run since.
 *
 * Build metadata is read from `/build.json` (emitted by vite.config.ts and precached by sw.js) rather than inlined
 * into the startup JS bundle, so bundle sizes stay deterministic regardless of commit message length.
 */
import { signal } from '@preact/signals';

interface BuildMeta {
  /** The commit's short sha; 'dev' for a build git could not name. */
  sha: string;
  /** The commit's title. */
  subject: string;
  /** When the commit was made, ms. */
  committed: number;
}

export interface Version extends BuildMeta {
  /** When this device first started it, ms. */
  at: number;
}

const FALLBACK: BuildMeta = { sha: 'dev', subject: '', committed: 0 };

/** Current build metadata once `/build.json` has loaded. */
export const buildMeta = signal<BuildMeta>(FALLBACK);

let loaded = false;
let inflight: Promise<BuildMeta> | null = null;
let noted = false;

function parseBuildMeta(raw: unknown): BuildMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.sha !== 'string' || !r.sha) return null;
  return {
    sha: r.sha,
    subject: typeof r.subject === 'string' ? r.subject : '',
    committed: typeof r.committed === 'number' && Number.isFinite(r.committed) ? r.committed : 0,
  };
}

/** Short commit sha once loaded, or undefined for dev/unloaded (for errors.ts). */
export function currentBuildSha(): string | undefined {
  const sha = buildMeta.value.sha;
  return sha && sha !== 'dev' ? sha : undefined;
}

/** Load `/build.json` once (served from SW shell cache when offline). Safe to call repeatedly; never throws. */
export function loadBuildMeta(): Promise<BuildMeta> {
  if (loaded) return Promise.resolve(buildMeta.value);
  if (inflight) return inflight;
  if (typeof fetch !== 'function') return Promise.resolve(buildMeta.value);
  inflight = fetch('/build.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((raw) => {
      const parsed = parseBuildMeta(raw);
      if (parsed) {
        loaded = true;
        buildMeta.value = parsed;
      }
      return buildMeta.value;
    })
    .catch(() => buildMeta.value)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Reset module cache for unit tests. */
export function resetBuildMetaForTest(): void {
  loaded = false;
  inflight = null;
  noted = false;
  buildMeta.value = FALLBACK;
}

const KEY = 'dither-chat:versions';
const KEEP = 50;

/** The list with this build at its head: added when it is new here, otherwise as it was. */
export function withBuild(list: Version[], build: BuildMeta, now: number): Version[] {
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

/** After boot or when Settings opens: load `/build.json` and record this build at the head when it is new here. */
export async function noteVersion(now = Date.now()): Promise<void> {
  const meta = await loadBuildMeta();
  if (!loaded || noted) return;
  noted = true;
  const list = read();
  const next = withBuild(list, meta, now);
  if (next === list) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
}

/** The versions this device has run, newest (this one) first. */
export function versionsRun(): Version[] {
  const cur = buildMeta.value;
  const list = read();
  if (!loaded && list.length) return list;
  return list[0]?.sha === cur.sha ? list : withBuild(list, cur, Date.now());
}
