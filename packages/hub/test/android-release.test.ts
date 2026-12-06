/**
 * Automatic Android release planning (scripts/android-release.ts, .github/workflows/android.yml, docs/android.md):
 * release-APK path filtering, semver tag parsing and bumping, dev-only builds on PRs or test-only changes, auto-release
 * on main when release-APK files changed since the last android-v* tag, and release notes formatting.
 */
import { describe, expect, test } from 'bun:test';
import { bumpVersion, formatReleaseNotes, isReleaseApkPath, latestAndroidTag, planRelease, parseAndroidTag } from '../../../scripts/android-release.ts';

describe('android release planner', () => {
  test('isReleaseApkPath matches release APK inputs and ignores test/debug/harness files', () => {
    for (const p of [
      'apps/android/app/src/main/java/org/libdither/chat/Notifications.kt',
      'apps/android/app/src/main/AndroidManifest.xml',
      'apps/android/app/src/release/res/values/strings.xml',
      'apps/android/app/build.gradle.kts',
      'apps/android/app/proguard-rules.pro',
      'apps/android/build.gradle.kts',
      'apps/android/settings.gradle.kts',
      'apps/android/gradle.properties',
      'apps/android/gradle/wrapper/gradle-wrapper.properties',
      'apps/android/gradlew',
    ]) {
      expect(isReleaseApkPath(p)).toBe(true);
    }
    for (const p of [
      'apps/android/app/src/test/java/org/libdither/chat/NotificationsTest.kt',
      'apps/android/app/src/debug/java/org/libdither/chat/DebugPushReceiver.kt',
      'apps/android/testpush/src/main/java/org/libdither/chat/testpush/Distributor.kt',
      'apps/android/uitest/src/androidTest/java/org/libdither/chat/uitest/Shade.kt',
      'apps/android/.gitignore',
      '.github/workflows/android.yml',
      'docs/android.md',
    ]) {
      expect(isReleaseApkPath(p)).toBe(false);
    }
  });

  test('parses, orders, and bumps android-v* semver tags numerically', () => {
    expect(parseAndroidTag('android-v0.15.0')).toEqual([0, 15, 0]);
    expect(parseAndroidTag('android-v1.2.3')).toEqual([1, 2, 3]);
    expect(parseAndroidTag('v0.15.0')).toBeNull();
    expect(parseAndroidTag('android-v0.15.0-rc1')).toBeNull();

    const tags = ['android-v0.9.0', 'android-v0.15.0', 'android-v0.6.1', 'android-v0.14.0', 'android-v0.2.0'];
    expect(latestAndroidTag(tags)).toEqual({ tag: 'android-v0.15.0', version: [0, 15, 0] });
    expect(latestAndroidTag(tags, 'android-v0.15.0')).toEqual({ tag: 'android-v0.14.0', version: [0, 14, 0] });
    expect(latestAndroidTag([])).toBeNull();

    expect(bumpVersion([0, 15, 0], 'patch')).toBe('0.15.1');
    expect(bumpVersion([0, 15, 1], 'patch')).toBe('0.15.2');
    expect(bumpVersion([0, 15, 2], 'minor')).toBe('0.16.0');
    expect(bumpVersion(null, 'patch')).toBe('0.1.0');
  });

  test('planRelease auto-releases on main only when release-APK files changed since the latest tag', () => {
    const tags = ['android-v0.14.0', 'android-v0.15.0'];
    const mainPush = { eventName: 'push', ref: 'refs/heads/main', runNumber: 42, tags };

    // Release-APK file changed since last tag -> auto-release next patch version.
    expect(planRelease({ ...mainPush, changedSinceLatest: ['apps/android/app/src/main/java/org/libdither/chat/Notifications.kt'] })).toMatchObject({
      release: true,
      version: '0.15.1',
      tag: 'android-v0.15.1',
      prevTag: 'android-v0.15.0',
    });

    // Only unit tests or emulator harness changed -> dev build, no release.
    expect(planRelease({ ...mainPush, changedSinceLatest: ['apps/android/app/src/test/java/org/libdither/chat/NotificationsTest.kt', 'apps/android/uitest/build.gradle.kts'] })).toMatchObject({
      release: false,
      version: '0.0.0-dev.42',
      tag: '',
      prevTag: 'android-v0.15.0',
    });

    // Nothing changed since last tag -> dev build, no duplicate release.
    expect(planRelease({ ...mainPush, changedSinceLatest: [] })).toMatchObject({
      release: false,
      version: '0.0.0-dev.42',
      tag: '',
    });

    // Pull requests never release even when src/main changed.
    expect(
      planRelease({
        eventName: 'pull_request',
        ref: 'refs/pull/550/merge',
        runNumber: 42,
        tags,
        changedSinceLatest: ['apps/android/app/src/main/java/org/libdither/chat/Notifications.kt'],
      }),
    ).toMatchObject({
      release: false,
      version: '0.0.0-dev.42',
      tag: '',
    });

    // Explicit tag push always releases that exact tag and records the previous tag for notes.
    expect(
      planRelease({
        eventName: 'push',
        ref: 'refs/tags/android-v0.16.0',
        runNumber: 43,
        tags: [...tags, 'android-v0.16.0'],
        changedSinceLatest: [],
      }),
    ).toMatchObject({
      release: true,
      version: '0.16.0',
      tag: 'android-v0.16.0',
      prevTag: 'android-v0.15.0',
    });

    // Manual dispatch supports minor bump and force release.
    expect(
      planRelease({
        eventName: 'workflow_dispatch',
        ref: 'refs/heads/main',
        runNumber: 44,
        tags,
        changedSinceLatest: [],
        bump: 'minor',
        forceRelease: true,
      }),
    ).toMatchObject({
      release: true,
      version: '0.16.0',
      tag: 'android-v0.16.0',
      prevTag: 'android-v0.15.0',
    });
  });

  test('formatReleaseNotes appends a commit changelog when commits are present', () => {
    const plain = formatReleaseNotes('android-v0.15.0', []);
    expect(plain).toContain('docs/android.md');
    expect(plain).not.toContain('Changes');

    const withLog = formatReleaseNotes('android-v0.15.0', ['- Notifications: offer Quieter (abc1234)']);
    expect(withLog).toContain('### Changes since android-v0.15.0');
    expect(withLog).toContain('- Notifications: offer Quieter (abc1234)');
  });
});
