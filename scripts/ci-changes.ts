/**
 * What CI must run for a set of changed paths. Docs-only changes (any *.md, anything under docs/) and changes only to
 * the Android app skip typecheck, tests and the web build; anything else, or a list that is empty, runs everything.
 * The mail check (scripts/verify-mail.ts, CI's `mail` job: minutes of browser work) runs on pull requests only for a
 * change that can reach what it looks at: MAIL below.
 *
 *   bun scripts/ci-changes.ts README.md docs/sync.md        # paths as arguments
 *   git diff --name-only origin/main... | bun scripts/ci-changes.ts
 *   bun scripts/ci-changes.ts --github                       # in CI: writes code=true|false and mail=true|false to $GITHUB_OUTPUT
 *
 * With --github, a pull request is judged by what its merge commit changes (checkout with fetch-depth: 2). A push to
 * main and a manual run always run everything, including the mail check, so main validates mail before auto-deploy.
 */
import { appendFileSync } from 'node:fs';

/** Paths that cannot change what typecheck, tests or the web build see. */
const SKIPPABLE: [string, RegExp][] = [
  ['docs', /^docs\/|\.md$/],
  ['android', /^apps\/android\/|^\.github\/workflows\/android(?:-device)?\.yml$/],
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

function git(...args: string[]): string | null {
  const r = Bun.spawnSync(['git', ...args], { stderr: 'pipe' });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let result: Decision;
  if (args[0] === '--github') {
    const event = process.env.GITHUB_EVENT_NAME;
    if (event !== 'pull_request') {
      result = decide([], { event: event ?? 'unknown' });
    } else {
      // A pull request's checkout is its merge commit, whose first parent is the base branch it would merge into.
      const out = git('diff', '--name-only', 'HEAD^1', 'HEAD');
      if (out === null) {
        result = {
          code: true,
          mail: true,
          reason: 'could not diff the commit: running everything',
          mailReason: 'could not diff the commit: running the mail check',
        };
      } else {
        console.log(out.trim() || '(no changed paths)');
        result = decide(out.split('\n'), { event });
      }
    }
    const file = process.env.GITHUB_OUTPUT;
    if (file) appendFileSync(file, `code=${result.code}\nmail=${result.mail}\n`);
  } else {
    const paths = args.length ? args : process.stdin.isTTY ? [] : (await Bun.stdin.text()).split('\n');
    result = decide(paths);
  }
  console.log(`code=${result.code}: ${result.reason}`);
  console.log(`mail=${result.mail}: ${result.mailReason}`);
}
