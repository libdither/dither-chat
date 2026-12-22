/**
 * Run with paths as arguments or on stdin, or --github for the diff against the merge commit's first parent.
 * Only pull requests can skip jobs. Pushes to main and manual runs validate everything before deployment.
 */
import { appendFileSync } from 'node:fs';
import { impact } from './ci-graph.ts';

/** Paths that cannot change what typecheck, tests or the web build see. */
const SKIPPABLE = /^docs\/|\.md$|^apps\/android\//;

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
  ['shared mail UI', /^packages\/web\/src\/ui\/(App|Timeline|ComposerFiles|ChatTimeline|ContextMenu|menus|Sheet|Search|SearchBox|Sidebar|Accounts|Toasts)\.(tsx|css)$/],
  ['shared mail UI', /^packages\/web\/src\/(client|model)\//],
  ['shared mail UI', /^packages\/web\/src\/ui\/(timeline|composer)\//],
  ['shared mail UI', /^packages\/web\/src\/(styles\.css|styles\/.+\.css|routes\.ts|phone\.ts|inboxfilter\.ts|markdown\.ts|themes\.ts|state\.ts|escape\.ts|api\.ts|model\.ts|store\.ts|syncmodel\.ts|idb\.ts|keptpages\.ts|main\.tsx|boot\.ts|ws\.ts)$/],
  // The hub HTTP/WebSocket server and SQLite store that mail endpoints and chat state depend on.
  ['the hub core mail runs on', /^packages\/hub\/src\/(main\.ts|server\.ts|router\.ts|routes\/|runtime\/|migrations\/|store[./]|schema|sync\.ts)/],
  ['the mail check', /^scripts\/(verify-mail|browser|demo-harness|ci-changes)\.ts$|^\.github\/workflows\/(ci|mail-nightly)\.yml$/],
  // A dependency (the editor's, the sanitizer's) or the way the app is built.
  ['what the app is built from', /^packages\/(hub|web)\/package\.json$|^packages\/web\/(vite\.config\.ts|index\.html|build\/|public\/|src\/worker\/)/],
];

const flags = ['code', 'hub', 'hub_mail', 'packages', 'web', 'browser', 'mail'] as const;
type Flag = (typeof flags)[number];
type Decision = Record<Flag, boolean> & { reasons: Record<Flag, string> };

const skipped: Record<Flag, string> = {
  code: 'only documentation or Android changed',
  hub: 'no hub tests or their dependencies changed',
  hub_mail: 'no mail load test, store, schema or load test dependency changed',
  packages: 'no tests outside the hub or their dependencies changed',
  web: 'no browser or mail job needs the production build',
  browser: 'no demo hub, web app or browser checks changed',
  mail: 'no mail, shared UI, server, demo or mail check inputs changed',
};

export function decide(paths: string[], opts?: { event?: string }): Decision {
  const result: Decision = { code: false, hub: false, hub_mail: false, packages: false, web: false, browser: false, mail: false, reasons: { ...skipped } };
  function run(flag: Flag, why: string) {
    if (!result[flag]) result.reasons[flag] = why;
    result[flag] = true;
  }
  function all(why: string) {
    for (const flag of flags) run(flag, why);
    return result;
  }
  if (opts?.event && opts.event !== 'pull_request') return all(opts.event + ' runs everything');
  const files = paths.filter((p) => p.trim());
  if (!files.length) return all('no diff available, running everything');
  for (const file of files) {
    if (file.endsWith('/BridgeContract.generated.kt')) {
      run('code', 'generated Android bridge needs a drift check');
      continue;
    }
    if (/^\.github\/workflows\/android(-device)?\.yml$/.test(file)) {
      run('code', 'Android workflow needs a scenario catalog check');
      continue;
    }
    if (SKIPPABLE.test(file)) continue;
    run('code', file + ' can affect code');
    if (file.startsWith('packages/protocol/')) return all(file + ' is shared protocol');
    if (/^packages\/hub\/src\/migrations\/.*\.ts$/.test(file)) run('hub', file + ' changes startup migrations');
    const affected = file.startsWith('packages/') && impact(file);
    if (affected) {
      if (affected.mail) run('mail', file + ' is imported by web mail');
      if (affected.hub) run('hub', file + ' affects the hub or its tests');
      if (affected.hub_mail) run('hub_mail', file + ' affects mail load or storage');
      if (affected.packages) run('packages', file + ' affects tests outside the hub');
      if (affected.browser) run('browser', file + ' affects the demo hub, web app or bundle test');
    } else if (/^scripts\/(verify-perf\.ts|perf-baseline(-ci)?\.json|verify-response\.ts|response-known\.json|verify-scroll-up\.ts|verify-memory\.ts)$/.test(file)) {
      run('browser', file + ' is a browser check input');
    } else if (file !== 'scripts/verify-mail.ts' && file !== '.github/workflows/mail-nightly.yml') {
      return all(file + ' is shared or unclassified, running everything');
    }
    const mail = MAIL.find(([, re]) => re.test(file));
    if (mail) run('mail', file + ' affects ' + mail[0]);
  }
  if (result.browser || result.mail) run('web', 'production build needed by ' + (result.browser ? 'browser checks' : 'mail'));
  return result;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const github = args[0] === '--github';
  const event = github ? process.env.GITHUB_EVENT_NAME ?? 'unknown' : 'pull_request';
  let paths: string[] = [];
  if (!github) {
    paths = args.length ? args : process.stdin.isTTY ? [] : (await Bun.stdin.text()).split(/\r?\n/);
  } else if (event === 'pull_request') {
    // Treat a rename as a deletion and an addition so neither side can lose coverage.
    const diff = Bun.spawnSync(['git', 'diff', '--name-only', '-z', '--no-renames', 'HEAD^1', 'HEAD'], { stderr: 'pipe' });
    if (diff.exitCode === 0) paths = diff.stdout.toString().split('\0');
  }
  const result = decide(paths, { event });
  for (const flag of flags) console.log(flag + '=' + result[flag] + ': ' + result.reasons[flag]);
  if (github && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, flags.map((f) => f + '=' + result[f] + '\n').join(''));
}
