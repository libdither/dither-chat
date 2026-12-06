/**
 * Plans whether a CI run of `.github/workflows/android.yml` should sign and publish a new Android GitHub release, and
 * picks its version and release notes (docs/android.md, "Building and installing").
 *
 *   bun scripts/android-release.ts                                           # dry-run on the current checkout
 *   bun scripts/android-release.ts --github --notes-out /tmp/notes.md        # in CI: writes outputs & env vars
 *
 * Rules:
 * - Tag push `refs/tags/android-v<version>`: always releases that exact version.
 * - Pull request or non-main branch: never releases; builds a dev APK (`0.0.0-dev.<run>`).
 * - Push to `main` (or manual dispatch on `main`): releases the next semver version whenever any file that feeds the
 *   release APK (`RELEASE_APK_PATHS`) changed since the latest `android-v*` tag, or when `--force` / `force=true`.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

/** Paths under `apps/android/` that affect `:app:assembleRelease`. Test/debug-only changes do not trigger a release. */
export const RELEASE_APK_PATHS: readonly string[] = [
  'apps/android/app/src/main/',
  'apps/android/app/src/release/',
  'apps/android/app/build.gradle.kts',
  'apps/android/app/proguard-rules.pro',
  'apps/android/build.gradle.kts',
  'apps/android/settings.gradle.kts',
  'apps/android/gradle.properties',
  'apps/android/gradle/',
  'apps/android/gradlew',
];

export type BumpKind = 'patch' | 'minor';

export function isReleaseApkPath(file: string): boolean {
  return RELEASE_APK_PATHS.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}

export function parseAndroidTag(tag: string): [number, number, number] | null {
  const m = /^android-v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpVersion(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function latestAndroidTag(tags: readonly string[], excludeTag?: string): { tag: string; version: [number, number, number] } | null {
  let best: { tag: string; version: [number, number, number] } | null = null;
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag || tag === excludeTag) continue;
    const version = parseAndroidTag(tag);
    if (!version) continue;
    if (!best || cmpVersion(version, best.version) > 0) best = { tag, version };
  }
  return best;
}

export function bumpVersion(v: readonly [number, number, number] | null, bump: BumpKind = 'patch'): string {
  if (!v) return '0.1.0';
  return bump === 'minor' ? `${v[0]}.${v[1] + 1}.0` : `${v[0]}.${v[1]}.${v[2] + 1}`;
}

export interface PlanInput {
  eventName: string;
  ref: string;
  runNumber: number;
  tags: readonly string[];
  /** Files under `apps/android/` changed since the latest `android-v*` tag (empty when up to date). */
  changedSinceLatest: readonly string[];
  bump?: BumpKind;
  forceRelease?: boolean;
}

export interface ReleasePlan {
  release: boolean;
  version: string;
  tag: string;
  prevTag: string | null;
  reason: string;
}

export function planRelease(i: PlanInput): ReleasePlan {
  const devVersion = `0.0.0-dev.${i.runNumber}`;
  if (i.ref.startsWith('refs/tags/android-v')) {
    const tag = i.ref.slice('refs/tags/'.length);
    const version = i.ref.slice('refs/tags/android-v'.length);
    const prev = latestAndroidTag(i.tags, tag);
    return { release: true, version, tag, prevTag: prev?.tag ?? null, reason: `tagged release ${tag}` };
  }
  const latest = latestAndroidTag(i.tags);
  const onMain = i.ref === 'refs/heads/main' && (i.eventName === 'push' || i.eventName === 'workflow_dispatch');
  if (!onMain) {
    return { release: false, version: devVersion, tag: '', prevTag: latest?.tag ?? null, reason: `${i.eventName} on ${i.ref || 'branch'}: dev build only` };
  }
  const apkFiles = i.changedSinceLatest.filter(isReleaseApkPath);
  const bump = i.bump === 'minor' ? 'minor' : 'patch';
  if (apkFiles.length > 0 || i.forceRelease) {
    const version = bumpVersion(latest?.version ?? null, bump);
    const tag = `android-v${version}`;
    const reason = apkFiles.length > 0 ? `${apkFiles.length} release APK file${apkFiles.length === 1 ? '' : 's'} changed since ${latest?.tag ?? 'start'}: releasing ${tag}` : `forced release: releasing ${tag}`;
    return { release: true, version, tag, prevTag: latest?.tag ?? null, reason };
  }
  return { release: false, version: devVersion, tag: '', prevTag: latest?.tag ?? null, reason: `no release APK files changed since ${latest?.tag ?? 'start'}: dev build only` };
}

export function formatReleaseNotes(prevTag: string | null, commits: readonly string[]): string {
  const intro = "The dither-chat Android app. Install the APK, open it and enter your hub's https address. See docs/android.md.";
  const lines = commits.map((c) => c.trim()).filter(Boolean);
  if (!lines.length) return `${intro}\n`;
  const heading = prevTag ? `### Changes since ${prevTag}` : '### Changes';
  return `${intro}\n\n${heading}\n${lines.join('\n')}\n`;
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function runCli() {
  const args = process.argv.slice(2);
  const github = args.includes('--github');
  const notesIdx = args.indexOf('--notes-out');
  const notesOut = notesIdx >= 0 ? args[notesIdx + 1] : undefined;
  const forceRelease = args.includes('--force') || process.env.INPUT_FORCE === 'true';
  const bump: BumpKind = process.env.INPUT_BUMP === 'minor' || args.includes('--minor') ? 'minor' : 'patch';

  const eventName = process.env.GITHUB_EVENT_NAME ?? 'push';
  const ref = process.env.GITHUB_REF ?? 'refs/heads/main';
  const runNumber = Number.parseInt(process.env.GITHUB_RUN_NUMBER ?? '1', 10) || 1;
  const tags = git(['tag', '-l', 'android-v*']).split('\n').filter(Boolean);
  const currentTag = ref.startsWith('refs/tags/android-v') ? ref.slice('refs/tags/'.length) : undefined;
  const latest = latestAndroidTag(tags, currentTag);
  const changedSinceLatest = latest
    ? git(['diff', '--name-only', `${latest.tag}..HEAD`, '--', 'apps/android/']).split('\n').filter(Boolean)
    : git(['ls-files', '--', 'apps/android/']).split('\n').filter(Boolean);

  const plan = planRelease({ eventName, ref, runNumber, tags, changedSinceLatest, bump, forceRelease });
  const range = plan.prevTag ? `${plan.prevTag}..HEAD` : 'HEAD';
  const commits = plan.release ? git(['log', '--format=- %s (%h)', range, '--', ...RELEASE_APK_PATHS]).split('\n').filter(Boolean) : [];
  const notes = formatReleaseNotes(plan.prevTag, commits);

  if (notesOut) writeFileSync(notesOut, notes);

  if (github) {
    const out = process.env.GITHUB_OUTPUT;
    if (out) {
      appendFileSync(out, `release=${plan.release}\nversion=${plan.version}\ntag=${plan.tag}\nprev_tag=${plan.prevTag ?? ''}\nreason=${plan.reason}\n`);
    }
    const env = process.env.GITHUB_ENV;
    if (env) {
      appendFileSync(env, `DITHER_VERSION_NAME=${plan.version}\nDITHER_VERSION_CODE=${100 + runNumber}\n`);
    }
  }
  console.log(`android-release: ${plan.reason} (version=${plan.version}, code=${100 + runNumber}, release=${plan.release})`);
  if (!github && plan.release) console.log(`\n${notes}`);
}

if (import.meta.main) runCli();
