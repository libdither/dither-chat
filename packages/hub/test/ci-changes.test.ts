/** What CI runs for a pull request, including relative imports between workspaces. */
import { expect, test } from 'bun:test';
import { triggersSchemaCheck } from '../../../scripts/check-schema-compat.ts';
import { decide } from '../../../scripts/ci-changes.ts';

const none = { code: false, hub: false, hub_mail: false, packages: false, web: false, browser: false, mail: false };
const all = { code: true, hub: true, hub_mail: true, packages: true, web: true, browser: true, mail: true };
const runs = (...paths: string[]) => {
  const { reasons, ...flags } = decide(paths, { event: 'pull_request' });
  for (const reason of Object.values(reasons)) expect(reason.length).toBeGreaterThan(0);
  return flags;
};

test('a Kotlin-only generated contract edit still checks both bridge outputs', () => {
  expect(runs('apps/android/app/src/main/java/org/libdither/chat/BridgeContract.generated.kt')).toEqual({ ...none, code: true });
});

test('docs and the Android app skip everything, Android workflows still check the catalog', () => {
  expect(runs('README.md', 'docs/mail.md')).toEqual(none);
  expect(runs('apps/android/app/build.gradle.kts', 'docs/android.md')).toEqual(none);
  expect(runs('.github/workflows/android.yml')).toEqual({ ...none, code: true });
  expect(runs('.github/workflows/android-device.yml')).toEqual({ ...none, code: true });
  expect(runs('apps/android/app/src/main/MainActivity.kt', '.github/workflows/android-device.yml', 'docs/android.md')).toEqual({ ...none, code: true });
  // A doc about mail is still a doc.
  expect(runs('docs/mail-design.md')).toEqual(none);
});

test('unknown paths, shared inputs and the protocol run every job', () => {
  expect(runs()).toEqual(all);
  expect(runs('', '  ')).toEqual(all);
  for (const path of [
    'unknown', 'packages/future/src/new.ts', 'scripts/new.ts', 'package.json', 'bun.lock', 'tsconfig.base.json',
    '.github/workflows/ci.yml', 'budgets.json', 'scripts/browser.ts', 'scripts/demo-harness.ts', 'scripts/ci-graph.ts',
    'scripts/test-all.ts', 'packages/protocol/src/index.ts', 'packages/protocol/test/fixtures/picture.jpg',
  ]) expect(runs('README.md', path)).toEqual(all);
});

test('non-browser packages and web unit tests run the package suite', () => {
  for (const pkg of ['deploy', 'desk', 'adapter-matrix', 'adapter-whatsapp', 'adapter-discord']) {
    expect(runs(`packages/${pkg}/src/main.ts`)).toEqual({ ...none, code: true, packages: true });
  }
  expect(runs('packages/web/test/state.test.ts')).toEqual({ ...none, code: true, packages: true });
  expect(runs('packages/web/test/bundle.test.ts')).toEqual({ ...none, code: true, packages: true, web: true, browser: true });
});

test('production and test imports propagate to the jobs that use them', () => {
  for (const path of [
    'packages/adapter-signal/src/mapping.ts', 'packages/approvals/src/verify.ts', 'packages/hub/src/server.ts',
    'packages/web/src/keptpages.ts', 'packages/web/src/syncmodel.ts', 'packages/web/src/mail/model.ts',
  ]) expect(runs(path)).toMatchObject({ code: true, hub: true, packages: true, web: true, browser: true });
  expect(runs('packages/approvals/test/helpers.ts')).toEqual({ ...none, code: true, hub: true, packages: true });
  expect(runs('packages/hub/test/sync.test.ts')).toEqual({ ...none, code: true, hub: true });
  expect(runs('packages/hub/test/sync.test.ts', 'packages/deploy/src/plan.ts')).toEqual({ ...none, code: true, hub: true, packages: true });
});

test('mail load follows mail, storage and load test dependencies', () => {
  for (const path of ['src/mail/index.ts', 'src/schema.sql', 'src/schemasync.ts', 'src/store.ts', 'src/store/messages.ts', 'test/mail-load.test.ts', 'test/fixtures/clock.ts']) {
    expect(runs('packages/hub/' + path)).toMatchObject({ hub: true, hub_mail: true });
  }
  expect(runs('packages/hub/test/mail-load.test.ts')).toEqual({ ...none, code: true, hub: true, hub_mail: true });
  expect(runs('packages/hub/src/server.ts').hub_mail).toBe(false);
  expect(runs('packages/web/src/store.ts').hub_mail).toBe(false);
});

test('the hub job and schema compatibility check cover store and migration files', () => {
  for (const path of ['schema.sql', 'mail/schema-chats.sql', 'mail/store.ts', 'store.ts', 'schemasync.ts', 'store/messages.ts', 'store/nested/queries.ts', 'migrations/registry.ts', 'migrations/runner.ts']) {
    const file = 'packages/hub/src/' + path;
    expect(triggersSchemaCheck(file)).toBe(true);
    expect(runs(file)).toEqual(all);
  }
  expect(triggersSchemaCheck('scripts/check-schema-compat.ts')).toBe(true);
  expect(triggersSchemaCheck('packages/hub/src/store/notes.txt')).toBe(false);
  expect(triggersSchemaCheck('packages/web/src/store.ts')).toBe(false);
});

test('browser scripts request the production build even without source changes', () => {
  expect(runs('scripts/verify-perf.ts', 'scripts/perf-baseline-ci.json')).toEqual({ ...none, code: true, web: true, browser: true });
  expect(runs('scripts/verify-mail.ts')).toEqual({ ...none, code: true, web: true, mail: true });
  for (const file of ['packages/web/src/ui/CallWindow.tsx', 'packages/hub/src/attention.ts']) {
    expect(runs(file)).toMatchObject({ browser: true, mail: false });
  }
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
    expect({ path, ...runs(path) }).toMatchObject({ path, code: true, mail: true, web: true });
});

test('what mail is drawn in, client/hub core, the demo world, the check and the build run it too', () => {
  for (const path of [
    'packages/web/src/ui/App.tsx',
    'packages/web/src/ui/Timeline.tsx',
    'packages/web/src/ui/ChatTimeline.css',
    'packages/web/src/ui/ComposerFiles.tsx',
    'packages/web/src/ui/timeline/window.tsx',
    'packages/web/src/ui/timeline/scroll.ts',
    'packages/web/src/ui/composer/Composer.tsx',
    'packages/web/src/ui/composer/draft.ts',
    'packages/web/src/ui/ContextMenu.tsx',
    'packages/web/src/ui/menuState.tsx',
    'packages/web/src/ordering.ts',
    'packages/web/src/styles.css',
    'packages/web/src/styles/phone.css',
    'packages/web/src/routes.ts',
    'packages/web/src/state.ts',
    'packages/web/src/client/sync.ts',
    'packages/web/src/client/context.tsx',
    'packages/web/src/escape.ts',
    'packages/web/src/api.ts',
    'packages/web/src/model.ts',
    'packages/web/src/model/inbox.ts',
    'packages/web/src/store.ts',
    'packages/web/src/syncmodel.ts',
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
    expect({ path, ...runs(path) }).toMatchObject({ path, code: true, mail: true, web: true });
});

test('one path of mail among others is enough, and the reason names it', () => {
  const d = decide(['docs/perf.md', 'packages/web/src/scrollStream.ts', 'packages/web/src/ui/Timeline.tsx']);
  expect(d.code).toBe(true);
  expect(d.mail).toBe(true);
  expect(d.reasons.mail).toContain('packages/web/src/ui/Timeline.tsx');
  expect(d.reasons.code).toContain('packages/web/src/scrollStream.ts');
});

test('pushes to main and manual dispatches always run every job', () => {
  for (const event of ['push', 'workflow_dispatch']) {
    for (const paths of [['README.md'], ['.github/workflows/android-device.yml'], ['packages/web/src/ui/CallWindow.tsx'], []]) {
      expect(decide(paths, { event })).toMatchObject(all);
    }
  }
});
