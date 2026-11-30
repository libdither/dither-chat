/**
 * Before and after screenshots for a pull request (docs/testing.md "Screenshots for a pull request"): the same steps
 * run in headless Chromium against the base branch's build and this checkout's, each on a demo hub of its own, and the
 * pictures go on the `pr-screenshots` branch under `pr-<number>/`, with the table to paste into the description.
 *
 *   bun scripts/pr-shots.ts take <steps.ts> [--out <dir>] [--base origin/main] [--only before|after]
 *                                           [--web <built dist>] [--env KEY=VALUE]...
 *   bun scripts/pr-shots.ts push <dir> --pr <number> [--message <text>] [--dry-run]
 *
 * take: builds the web app here (unless --web names a build of this checkout), and the base's in a worktree of the
 * commit this branch left it at (the merge base with --base), starts a demo hub from each with its own free port and
 * throwaway data dir (--env sets more of its environment, DITHER_DEMO_MAIL_BIG=1 say), and runs the steps file's
 * default export once for each side. Each `shot('name')` writes <out>/<name>-before.png or <name>-after.png. It
 * pushes nothing: read every picture first.
 *
 * push: commits the directory's pictures to `pr-screenshots` as pr-<number>/ (replacing ones of the same name there)
 * and pushes that branch, then prints the Markdown for the description: a before | after row for each name that has
 * both, and the rest alone. --dry-run does all of it but the push.
 *
 * A steps file (it can live anywhere; nothing of it is committed):
 *
 *   import type { Shots } from '/path/to/dither-chat/scripts/pr-shots.ts';
 *   export default async function ({ open, click, type, until, shot, side }: Shots) {
 *     await open('#/inbox', { theme: 'dither-dark' });
 *     await shot('inbox');
 *     await click('.sidebar .row[data-row]');
 *     await until(`document.querySelectorAll('.timeline-scroll .msg').length > 3`);
 *     if (side === 'after') await click('.composer-full');   // a button the base does not have
 *     await shot('chat');
 *   }
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { launch, type Page } from './browser.ts';

export type Side = 'before' | 'after';

/** What a steps file's default export is handed, once for each side. */
export interface Shots {
  side: Side;
  /** The demo hub's address, and JSON from one of its paths (`api('/api/bootstrap')`). */
  hub: string;
  api<T = any>(path: string): Promise<T>;
  page: Page;
  /**
   * Go to a place in the app with a fresh load: the theme (dither-dark unless given), the window (1400x900, or a
   * phone's 390x844 with touch), then the address, and the app drawn.
   */
  open(hash: string, o?: { theme?: string; phone?: boolean; width?: number; height?: number }): Promise<void>;
  /** A real click (a tap on a phone) in the middle of the first element matching `sel` that `pick` accepts, once it is there. */
  click(sel: string, pick?: string): Promise<void>;
  /** Text into whatever has the caret. */
  type(text: string): Promise<void>;
  /** Wait until the expression is true in the page (15 s unless given). */
  until(expr: string, ms?: number): Promise<void>;
  /**
   * A picture of the page as it is, with the pointer out of the way and no toasts (they come when the demo world
   * says something, at a moment of its own, and cover what is shown), unless `toasts` asks for them: <name>-<side>.png.
   */
  shot(name: string, o?: { toasts?: boolean }): Promise<void>;
}

/** The pictures of a directory as rows for a description: a name with both sides is a pair, the rest stand alone. */
export function tableOf(files: string[], url: (file: string) => string): string {
  const pngs = files.filter((f) => f.endsWith('.png')).sort();
  const names = [...new Set(pngs.map((f) => f.replace(/-(before|after)\.png$/, '').replace(/\.png$/, '')))];
  const img = (f: string) => `![${f.replace(/\.png$/, '')}](${url(f)})`;
  const pairs: string[] = [];
  const alone: string[] = [];
  for (const n of names) {
    const [b, a] = [`${n}-before.png`, `${n}-after.png`];
    if (pngs.includes(b) && pngs.includes(a)) pairs.push(`| ${n} | ${img(b)} | ${img(a)} |`);
    else for (const f of [b, a, `${n}.png`]) if (pngs.includes(f)) alone.push(`**${f.replace(/\.png$/, '')}**\n\n${img(f)}`);
  }
  return [pairs.length ? ['| | Before | After |', '|---|---|---|', ...pairs].join('\n') : '', ...alone].filter(Boolean).join('\n\n') + '\n';
}

/** `owner/repo` of a GitHub remote's address, https or ssh. */
export function repoOf(remote: string): string | null {
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(remote.trim())?.[1] ?? null;
}

const root = resolve(import.meta.dir, '..');
const sh = (cmd: string[], cwd = root, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed in ${cwd}:\n${r.stderr.toString().trim() || r.stdout.toString().trim()}`);
  return r.stdout.toString().trim();
};

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  /** Every value given for an option that takes one; what is left over are the plain arguments. */
  const taking = (name: string) => {
    const out: string[] = [];
    for (let i; (i = rest.indexOf(`--${name}`)) >= 0; ) out.push(rest.splice(i, 2)[1] ?? '');
    return out;
  };
  const flag = (name: string) => rest.includes(`--${name}`) && !!rest.splice(rest.indexOf(`--${name}`), 1);
  if (verb === 'take') await take();
  else if (verb === 'push') await push();
  else {
    console.error('usage: bun scripts/pr-shots.ts take <steps.ts> [--out <dir>] [--base origin/main] [--only before|after] [--web <dist>] [--env KEY=VALUE]\n       bun scripts/pr-shots.ts push <dir> --pr <number> [--message <text>] [--dry-run]');
    process.exit(2);
  }

  async function take() {
    const out = resolve(taking('out')[0] ?? mkdtempSync(join(tmpdir(), 'dither-pr-shots-')));
    const base = taking('base')[0] ?? 'origin/main';
    const only = taking('only')[0] as Side | undefined;
    const webAfter = taking('web')[0];
    const env = Object.fromEntries(taking('env').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
    const steps = rest[0];
    if (!steps || rest.length > 1) throw new Error('take wants one steps file');
    if (only && only !== 'before' && only !== 'after') throw new Error('--only wants before or after');
    const run = (await import(resolve(steps))).default as (s: Shots) => Promise<void>;
    if (typeof run !== 'function') throw new Error(`${steps} has no default export to run`);
    mkdirSync(out, { recursive: true });

    const work = mkdtempSync(join(tmpdir(), 'dither-pr-shots-work-'));
    const stops: (() => Promise<unknown> | unknown)[] = [() => rmSync(work, { recursive: true, force: true })];
    let failed = false;
    try {
      const sides: { side: Side; dir: string; web: string }[] = [];
      if (only !== 'after') {
        const at = sh(['git', 'merge-base', base, 'HEAD']);
        const dir = join(work, 'before');
        console.log(`before: ${base} at ${at.slice(0, 12)}, built in a worktree of its own`);
        sh(['git', 'worktree', 'add', '--detach', dir, at]);
        stops.push(() => sh(['git', 'worktree', 'remove', '--force', dir]));
        sh(['bun', 'install', '--frozen-lockfile'], dir);
        sh(['bun', 'run', 'web:build'], dir);
        sides.push({ side: 'before', dir, web: join(dir, 'packages/web/dist') });
      }
      if (only !== 'before') {
        if (webAfter && !existsSync(join(webAfter, 'index.html'))) throw new Error(`--web: ${webAfter} is not a built web app (no index.html)`);
        if (!webAfter) {
          console.log('after: this checkout, built');
          sh(['bun', 'run', 'web:build']);
        }
        sides.push({ side: 'after', dir: root, web: resolve(webAfter ?? join(root, 'packages/web/dist')) });
      }
      for (const s of sides) {
        const hub = await demoHub(s.dir, s.web, join(work, `data-${s.side}`), env);
        stops.push(hub.stop);
        // No jank whatever the environment says: a picture is of the page at rest.
        const b = await launch({ jank: null });
        stops.push(b.close);
        console.log(`${s.side}: the steps, against ${hub.url}`);
        await run(shotsFor(s.side, hub.url, b.page, out));
        if (b.page.errors.length) console.log(`${s.side}: the page logged errors: ${JSON.stringify(b.page.errors.slice(0, 5))}`);
      }
    } catch (e) {
      failed = true;
      console.error(`FAILED: ${(e as Error).message}`);
    } finally {
      for (const stop of stops.reverse()) await Promise.resolve().then(stop).catch((e) => console.error(`cleaning up: ${(e as Error).message}`));
    }
    const made = readdirSync(out).filter((f) => f.endsWith('.png')).sort();
    console.log(`\n${made.length} pictures in ${out}:\n${made.map((f) => `  ${join(out, f)}`).join('\n')}`);
    console.log(`Read each one (invented data only, nothing of a real account) before: bun scripts/pr-shots.ts push ${out} --pr <number>`);
    process.exit(failed ? 1 : 0);
  }

  async function push() {
    const pr = Number(taking('pr')[0]);
    const message = taking('message')[0];
    const dry = flag('dry-run');
    const dir = rest[0] && resolve(rest[0]);
    if (!dir || rest.length > 1 || !Number.isInteger(pr) || pr < 1) throw new Error('push wants the pictures\' directory and --pr <number>');
    const pngs = readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
    if (!pngs.length) throw new Error(`no pictures in ${dir}`);
    const repo = repoOf(sh(['git', 'remote', 'get-url', 'origin']));
    if (!repo) throw new Error('origin is not a GitHub repository: the pictures\' addresses are written for one');

    const BRANCH = 'pr-screenshots';
    const tree = mkdtempSync(join(tmpdir(), 'dither-pr-shots-branch-'));
    try {
      const has = Bun.spawnSync(['git', 'fetch', 'origin', BRANCH], { cwd: root, stderr: 'pipe' }).exitCode === 0;
      if (has) sh(['git', 'worktree', 'add', '--detach', tree, 'FETCH_HEAD']);
      else {
        // The branch's first pictures: a branch with no history of the code, holding only them.
        sh(['git', 'worktree', 'add', '--detach', tree, 'HEAD']);
        sh(['git', 'checkout', '--orphan', `${BRANCH}-new`], tree);
        sh(['git', 'rm', '-rfq', '.'], tree);
      }
      const into = join(tree, `pr-${pr}`);
      mkdirSync(into, { recursive: true });
      for (const f of pngs) cpSync(join(dir, f), join(into, f));
      sh(['git', 'add', `pr-${pr}`], tree);
      if (!sh(['git', 'status', '--porcelain'], tree)) console.log(`pr-${pr}/ on ${BRANCH} already holds these pictures: nothing to push`);
      else {
        sh(['git', 'commit', '-q', '-m', message ?? `Screenshots for #${pr}`], tree);
        console.log(`${pngs.length} pictures committed as pr-${pr}/ (${sh(['git', 'rev-parse', '--short=12', 'HEAD'], tree)})`);
        if (dry) console.log('--dry-run: not pushed');
        else sh(['git', 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`], tree);
      }
    } finally {
      Bun.spawnSync(['git', 'worktree', 'remove', '--force', tree], { cwd: root });
      Bun.spawnSync(['git', 'branch', '-D', `${BRANCH}-new`], { cwd: root, stderr: 'pipe' });
      rmSync(tree, { recursive: true, force: true });
    }
    const table = tableOf(pngs, (f) => `https://github.com/${repo}/blob/${BRANCH}/pr-${pr}/${encodeURIComponent(f)}?raw=true`);
    writeFileSync(join(dir, 'shots.md'), table);
    console.log(`\nFor the description (also in ${join(dir, 'shots.md')}):\n\n${table}`);
  }
}

/** A demo hub from `dir`'s code serving `web`, on a free port with its own data dir. */
async function demoHub(dir: string, web: string, data: string, env: Record<string, string>) {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  const proc = Bun.spawn(['bun', 'packages/hub/src/main.ts', '--demo', '--data', data, '--port', String(port), '--host', '127.0.0.1', '--web', web], {
    cwd: dir,
    // Nobody writes in while it is looked at, and the inbox sorts by its model's mean, not a random sample of it:
    // the two hubs then show the same world in the same order, and a pair differs only by the change.
    env: { ...process.env, DITHER_CALENDAR_URL: 'off', DITHER_DEMO_CHATTER: '0', DITHER_INBOX_EXPLORE: '0', ...env },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  process.on('exit', () => proc.kill());
  const url = `http://127.0.0.1:${port}`;
  const end = Date.now() + 60_000;
  while (!(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) {
    if (Date.now() > end || proc.exitCode !== null) throw new Error(`the demo hub in ${dir} did not answer`);
    await Bun.sleep(200);
  }
  return { url, stop: async () => (proc.kill(), await proc.exited, rmSync(data, { recursive: true, force: true })) };
}

/** What a steps file drives one side with. */
function shotsFor(side: Side, hub: string, page: Page, out: string): Shots {
  let phone = false;
  const frames = () => page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const until = (expr: string, ms = 15_000) => page.until(expr, ms);
  return {
    side,
    hub,
    page,
    until,
    api: (path) => fetch(hub + path).then((r) => r.json()) as Promise<any>,
    async open(hash, o = {}) {
      phone = !!o.phone;
      await page.size(o.width ?? (phone ? 390 : 1400), o.height ?? (phone ? 844 : 900), phone);
      // The theme is a preference kept in the page's storage, which needs the page's origin first.
      if (!(await page.eval<string>('location.origin')).startsWith(hub)) await page.goto(`${hub}/#/inbox`);
      await page.eval(`localStorage.setItem('dither-chat:prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('dither-chat:prefs') || '{}'), theme: ${JSON.stringify(o.theme ?? 'dither-dark')} }))`);
      await page.eval('window.__prShotsOld = true');
      await page.eval(`(location.hash = ${JSON.stringify(hash)}, location.reload())`).catch(() => {});
      await until(`!window.__prShotsOld && !!document.querySelector('.app')`);
      await frames();
    },
    async click(sel, pick = '() => true') {
      const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find(${pick})`;
      await until(`!!${find}`);
      const [x, y] = await page.eval<[number, number]>(`(() => { const el = ${find}; el.scrollIntoView({ block: 'nearest' }); const b = el.getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()`);
      if (phone) {
        const touch = (type: string, pts: { x: number; y: number }[]) => page.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map((p, i) => ({ ...p, id: i + 1, radiusX: 6, radiusY: 6, force: 1 })) });
        await touch('touchStart', [{ x, y }]);
        await touch('touchEnd', []);
      } else for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
      await frames();
    },
    async type(text) {
      await page.send('Input.insertText', { text });
      await frames();
    },
    async shot(name, o = {}) {
      if (!/^[\w.-]+$/.test(name)) throw new Error(`shot: "${name}" is not a file's name (letters, digits, - _ .)`);
      // Hidden for the picture, not closed: one that comes between a close and the picture would be in it.
      if (!o.toasts) await page.eval(`document.head.insertAdjacentHTML('beforeend', '<style id="pr-shots-no-toasts">.toasts { visibility: hidden !important; }</style>')`);
      // A hovered row is not what the page looks like at rest.
      if (!phone) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
      await frames();
      // At rest: two looks 200 ms apart that agree to the pixel. What a step set off (a focus ring that comes a
      // moment after the page, a list still sliding) is otherwise in one side's picture and not the other's.
      let png = '';
      for (let i = 0; i < 15; i++) {
        const now = (await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })).data;
        if (now === png) break;
        png = now;
        await Bun.sleep(200);
      }
      const file = join(out, `${name}-${side}.png`);
      await Bun.write(file, Buffer.from(png, 'base64'));
      await page.eval(`document.getElementById('pr-shots-no-toasts')?.remove()`);
      console.log(`  ${basename(file)}`);
    },
  };
}
