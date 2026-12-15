/**
 * What CI must run for a set of changed paths. Docs-only changes (any *.md, anything under docs/) and changes only to
 * the Android app skip hub and web work. The Android build and device checks have their own selectors.
 * The mail check (scripts/verify-mail.ts, CI's `mail` job: minutes of browser work) runs on pull requests only for a
 * change that can reach what it looks at: MAIL below.
 *
 *   bun scripts/ci-changes.ts README.md docs/sync.md        # paths as arguments
 *   git diff --name-only origin/main... | bun scripts/ci-changes.ts
 *   bun scripts/ci-changes.ts --github                       # in CI: writes the job selections to $GITHUB_OUTPUT
 *
 * With --github, a pull request is judged by what its merge commit changes (checkout with fetch-depth: 2). A push to
 * main and a manual run always run everything, including the mail check, so main validates mail before auto-deploy.
 */
import { appendFileSync } from 'node:fs';

/** Paths that cannot change what typecheck, tests or the web build see. */
const SKIPPABLE: [string, RegExp][] = [
  ['docs', /^docs\/|\.md$/],
  ['android', /^apps\/android\/|^\.github\/workflows\/android(?:-device|-build)?\.yml$/],
];

/**
 * Paths that can change what the mail check sees, each kind with the reason it is here. Not every file the app is
 * made of: the check takes minutes, and a change to the call window cannot break a reply. What this list misses, the
 * nightly run of the same check on main finds (.github/workflows/mail-nightly.yml). A new file that mail is drawn in
 * or written from goes here.
 */
const MAIL: [string, RegExp][] = [
  // The web app's mail/ and ui/mail/, MailChat and MailLists; the hub's mail/; the protocol's mail types.
  ["mail's own code", /^packages\/(web|hub|protocol)\/src\/.*mail/i],
  // The check asserts on the demo mail by its subjects, senders and chats.
  ['the demo world', /^packages\/hub\/src\/demo[^/]*\.ts$/],
  // A chat's pieces that mail is drawn in and written from, and what the check clicks on its way: the app shell,
  // timeline and its stylesheet/box, menus and sheets, search, the sidebar and Accounts, routes, phone layers,
  // themes, shared styles, and client state/store/model/API/socket/Escape handling.
  ['what a mail chat is drawn in', /^packages\/web\/src\/ui\/(App|Timeline|ContextMenu|menus|Sheet|Search|SearchBox|Sidebar|Accounts|Toasts)\.tsx$|^packages\/web\/src\/ui\/Timeline\.css$/],
  ['what a mail chat is drawn in', /^packages\/web\/src\/(styles\.css|routes\.ts|phone\.ts|inboxfilter\.ts|markdown\.ts|themes\.ts|state\.ts|escape\.ts|api\.ts|model\.ts|db\.ts|ws\.ts)$/],
  ['shared mail controls and inbox', /^packages\/web\/src\/(inbox\.ts$|ui\/kit\/)/],
  ['shared hub stores', /^packages\/hub\/src\/store\//],
  // The hub HTTP/WebSocket server and SQLite store that mail endpoints and chat state depend on.
  ['the hub core mail runs on', /^packages\/hub\/src\/(server|store)\.ts$/],
  ['the mail check', /^scripts\/(verify-mail|browser|demo-harness|ci-changes)\.ts$|^\.github\/workflows\/(ci|mail-nightly)\.yml$/],
  // A dependency (the editor's, the sanitizer's) or the way the app is built.
  ['what the app is built from', /(^|\/)package\.json$|^bun\.lock$|^packages\/web\/(vite\.config\.ts|index\.html)$/],
];

export interface Decision {
  /** Whether typecheck, tests and the web build must run. */
  code: boolean;
  /** Whether the mail check must run. */
  mail: boolean;
  reason: string;
  mailReason: string;
}

/** Whether the mail check must run for these paths, and why. */
function decideMail(files: string[]): { mail: boolean; mailReason: string } {
  for (const f of files) {
    const kind = MAIL.find(([, re]) => re.test(f))?.[0];
    if (kind) return { mail: true, mailReason: `${f} is ${kind}: running the mail check` };
  }
  return { mail: false, mailReason: 'nothing mail is made of changed: skipping the mail check' };
}

/** What must run, and why. Non-pull-request events (push to main, workflow_dispatch) always run everything including mail. */
export function decide(paths: string[], opts?: { event?: string }): Decision {
  if (opts?.event && opts.event !== 'pull_request') {
    return {
      code: true,
      mail: true,
      reason: `${opts.event} event: running everything`,
      mailReason: `${opts.event} event: running the mail check`,
    };
  }
  const files = paths.map((p) => p.trim()).filter(Boolean);
  if (!files.length) return { code: true, mail: true, reason: 'no changed paths known: running everything', mailReason: 'no changed paths known: running the mail check' };
  const kinds = new Set<string>();
  for (const f of files) {
    const kind = SKIPPABLE.find(([, re]) => re.test(f))?.[0];
    if (!kind) return { code: true, reason: `${f} may affect the code: running everything`, ...decideMail(files) };
    kinds.add(kind);
  }
  const only = `only ${[...kinds].join(' and ')} changed`;
  return { code: false, mail: false, reason: `${only}: skipping typecheck, tests and the web build`, mailReason: `${only}: skipping the mail check` };
}

// The aggregate check accepts a skipped job only for a false output of the same name.
export function selection(paths: string[], event = 'pull_request') {
  const files = paths.map((p) => p.trim()).filter((p) => p && !/^(docs\/)|\.md$/.test(p));
  const unknown = !paths.some((p) => p.trim());
  const any = (pattern: RegExp) => files.some((path) => pattern.test(path));
  const full = event !== 'pull_request' || unknown || any(/^(\.github\/workflows\/ci\.yml|scripts\/(ci-changes|demo-harness|browser)\.ts|bun\.lock|(.+\/)?package\.json)$/);
  // Published APKs and main-branch device runs have their own triggers. PRs and merge groups
  // call the read-only build and device jobs directly, including on mixed Android and web diffs.
  const android = event === 'merge_group' || (event === 'pull_request' && (unknown ||
    any(/^(apps\/android\/|\.github\/workflows\/android(?:-build)?\.yml$|scripts\/android-release\.ts$)/)));
  const emulator = android || (event === 'pull_request' &&
    any(/^(packages\/web\/src\/(android|arrived|nowplaying)\.ts$|scripts\/(android-device|android-testpush|verify-android[^/]*)\.ts$|\.github\/workflows\/android-device\.yml$)/));
  const shared = full || any(/^packages\/(protocol\/|hub\/src\/(server|store|demo|routes\/))/) ||
    any(/^packages\/web\/src\/(ui\/kit\/|(state|api|db|ws|routes|snapshot|store|inbox|styles|phone|model|ui\/(App|Timeline))\.)/);
  const sends = shared || any(/^(packages\/(web|hub)\/src\/(.*\/)?(send|outbox|composer)|scripts\/verify-sends\.ts)/i);
  const sync = shared || any(/^(packages\/(web|hub)\/src\/(.*\/)?(sync|keptpages|offline|socket)|scripts\/verify-sync\.ts)/i);
  const relationships = shared || any(/^(packages\/(web|hub)\/src\/(.*\/)?(profile|people|relationship|add)|scripts\/verify-profile-relationships\.ts)/i);
  const integration = full || any(/^(packages\/(protocol|adapter-[^/]+)\/|packages\/hub\/(src|test)\/(.*\/)?(remote|mail|manager|supervisor|transform|upload|server|media|account|store)|scripts\/(accounts-sync|test-env|check-adapter-contracts)\.ts)/);
  return { android, emulator, integration, sends, sync, relationships, demo: sends || sync || relationships };
}

/** Prospective savings only. Keep the full jobs running until their failures have been compared. */
export function shadow(paths: string[]) {
  const files = paths.filter((f) => !/^docs\/|\.md$/.test(f));
  if (!files.length) return [];
  if (files.every((f) => /^packages\/web\/(src|test)\//.test(f) || f === 'budgets.json') && files.some((f) => f.startsWith('packages/web/'))) {
    return ['test-hub-mail'];
  }
  if (files.every((f) => /^scripts\/(verify-perf\.ts|perf-baseline-ci\.json|verify-scroll-up\.ts)$/.test(f))) {
    return ['boot', 'back', 'response', 'memory', 'test-hub-mail'];
  }
  return [];
}

function git(...args: string[]): string | null {
  const r = Bun.spawnSync(['git', ...args], { stderr: 'pipe' });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let result: Decision;
  let paths: string[] = [];
  if (args[0] === '--github') {
    const event = process.env.GITHUB_EVENT_NAME;
    if (event !== 'pull_request') {
      result = decide([], { event: event ?? 'unknown' });
    } else {
      // A pull request's checkout is its merge commit, whose first parent is the base branch it would merge into.
      const out = git('diff', '--no-renames', '--name-only', '-z', 'HEAD^1', 'HEAD');
      if (out === null) {
        result = {
          code: true,
          mail: true,
          reason: 'could not diff the commit: running everything',
          mailReason: 'could not diff the commit: running the mail check',
        };
      } else {
        paths = out.split('\0').filter(Boolean);
        result = decide(paths, { event });
      }
    }
    const file = process.env.GITHUB_OUTPUT;
    const outputs = { code: result.code, mail: result.mail, ...selection(paths, event) };
    if (file) for (const [name, enabled] of Object.entries(outputs)) appendFileSync(file, `${name}=${enabled}\n`);
    console.log(outputs);
    const candidates = event === 'pull_request' ? shadow(paths) : [];
    if (file) appendFileSync(file, `candidates=${JSON.stringify(candidates)}\n`);
    if (process.env.GITHUB_STEP_SUMMARY && candidates.length) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Candidate skips (still running): ${candidates.join(', ')}\n`);
    }
  } else {
    const paths = args.length ? args : process.stdin.isTTY ? [] : (await Bun.stdin.text()).split('\n').filter(Boolean);
    result = decide(paths);
    console.log(selection(paths), { candidates: shadow(paths) });
  }
  console.log(`code=${result.code}: ${result.reason}`);
  console.log(`mail=${result.mail}: ${result.mailReason}`);
}
