/**
 * What CI runs for a set of changed paths (scripts/ci-changes.ts): everything, nothing for docs and the Android app
 * alone, and the mail check only for a change that can reach what it looks at (or always on pushes to main).
 */
import { expect, test } from 'bun:test';
import { decide } from '../../../scripts/ci-changes.ts';

const runs = (...paths: string[]) => {
  const d = decide(paths);
  return { code: d.code, mail: d.mail };
};

test('docs and the Android app (including android workflows) alone skip everything', () => {
  expect(runs('README.md', 'docs/mail.md')).toEqual({ code: false, mail: false });
  expect(runs('apps/android/app/build.gradle.kts', 'docs/android.md')).toEqual({ code: false, mail: false });
  expect(runs('.github/workflows/android.yml')).toEqual({ code: false, mail: false });
  expect(runs('.github/workflows/android-device.yml')).toEqual({ code: false, mail: false });
  expect(runs('apps/android/app/src/main/MainActivity.kt', '.github/workflows/android-device.yml', 'docs/android.md')).toEqual({ code: false, mail: false });
  // A doc about mail is still a doc.
  expect(runs('docs/mail-design.md')).toEqual({ code: false, mail: false });
});

test('paths that are not known run everything, the mail check too', () => {
  expect(runs()).toEqual({ code: true, mail: true });
  expect(runs('', '  ')).toEqual({ code: true, mail: true });
});

test('code that mail is not made of runs everything but the mail check on pull requests', () => {
  expect(runs('packages/web/src/ui/CallWindow.tsx')).toEqual({ code: true, mail: false });
  expect(runs('packages/hub/src/attention.ts', 'packages/hub/test/attention.test.ts')).toEqual({ code: true, mail: false });
  expect(runs('packages/adapter-discord/src/gateway.ts', 'docs/calls.md')).toEqual({ code: true, mail: false });
  expect(runs('scripts/verify-perf.ts', 'scripts/perf-baseline-ci.json')).toEqual({ code: true, mail: false });
  // The hub's mail tests run in the hub's jobs: they cannot change what the browser check sees.
  expect(runs('packages/hub/test/mail-load.test.ts')).toEqual({ code: true, mail: false });
});

test("mail's own code runs the mail check", () => {
  for (const path of [
    'packages/web/src/ui/mail/Composer.tsx',
    'packages/web/src/ui/mail/editor/MailEditor.tsx',
    'packages/web/src/mail/place.ts',
    'packages/web/src/ui/MailChat.tsx',
    'packages/web/src/ui/MailChat.css',
    'packages/web/src/ui/MailLists.tsx',
    'packages/hub/src/mail/blocks.ts',
    'packages/hub/src/mail/schema-chats.sql',
    'packages/protocol/src/mail.ts',
    'packages/protocol/src/mail-markdown.ts',
  ])
    expect({ path, ...runs(path) }).toEqual({ path, code: true, mail: true });
});

test('what mail is drawn in, client/hub core, the demo world, the check and the build run it too', () => {
  for (const path of [
    'packages/web/src/ui/App.tsx',
    'packages/web/src/ui/Timeline.tsx',
    'packages/web/src/ui/Timeline.css',
    'packages/web/src/ui/ContextMenu.tsx',
    'packages/web/src/styles.css',
    'packages/web/src/routes.ts',
    'packages/web/src/state.ts',
    'packages/web/src/escape.ts',
    'packages/web/src/api.ts',
    'packages/web/src/model.ts',
    'packages/web/src/db.ts',
    'packages/web/src/ws.ts',
    'packages/hub/src/server.ts',
    'packages/hub/src/store.ts',
    'packages/hub/src/demo.ts',
    'packages/hub/src/demo-posts.ts',
    'scripts/verify-mail.ts',
    'scripts/browser.ts',
    'scripts/demo-harness.ts',
    'scripts/ci-changes.ts',
    '.github/workflows/ci.yml',
    'package.json',
    'packages/web/package.json',
    'bun.lock',
    'packages/web/vite.config.ts',
  ])
    expect({ path, ...runs(path) }).toEqual({ path, code: true, mail: true });
});

test('one path of mail among others is enough, and the reason names it', () => {
  const d = decide(['docs/perf.md', 'packages/web/src/scrollStream.ts', 'packages/web/src/ui/Timeline.tsx']);
  expect(d.code).toBe(true);
  expect(d.mail).toBe(true);
  expect(d.mailReason).toContain('packages/web/src/ui/Timeline.tsx');
  expect(d.reason).toContain('packages/web/src/scrollStream.ts');
});

test('pushes to main and manual dispatches always run both code and mail', () => {
  for (const event of ['push', 'workflow_dispatch']) {
    for (const paths of [['README.md'], ['.github/workflows/android-device.yml'], ['packages/web/src/ui/CallWindow.tsx'], []]) {
      const d = decide(paths, { event });
      expect({ event, paths, code: d.code, mail: d.mail }).toEqual({ event, paths, code: true, mail: true });
    }
  }
  const prSkip = decide(['README.md'], { event: 'pull_request' });
  expect({ code: prSkip.code, mail: prSkip.mail }).toEqual({ code: false, mail: false });
  const prNoMail = decide(['packages/web/src/ui/CallWindow.tsx'], { event: 'pull_request' });
  expect({ code: prNoMail.code, mail: prNoMail.mail }).toEqual({ code: true, mail: false });
});
