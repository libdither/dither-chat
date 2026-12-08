/**
 * End-to-end integration tests for packages/deploy/src/deployer.ts: real git repo, real worktree releases, real
 * SQLite VACUUM INTO backups, real HTTP hub/manager endpoints, and fake `gh` / `systemctl` shims on PATH.
 *
 * Covers the real update modes:
 *   1. web-alone hot-swap (POST /api/web, no restart) and rollback when the swapped build fails verification;
 *   2. routine hub restart with unchanged schema (skips pre-deploy.sqlite when < 6 h old);
 *   3. schema-changing hub restart (forces online pre-deploy.sqlite BEFORE systemctl restart, even when < 6 h old);
 *   4. broken hub release (health check fails -> rolls back current to previous, marks commit failed, never retried);
 *   5. interrupted deploy recovery (state.pending left in `checking` rolls back; `restarting` before link move drops).
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hubSchemaSig, MAIL_SCHEMA_FILE } from '../src/plan.ts';

const DEPLOYER = resolve(import.meta.dir, '../src/deployer.ts');

interface Env {
  work: string;
  origin: string;
  author: string;
  root: string;
  hubData: string;
  mgrData: string;
  bin: string;
  ghFile: string;
  token: string;
  hubPort: number;
  mgrPort: number;
  ctlPort: number;
  hubServer: ReturnType<typeof Bun.serve>;
  mgrServer: ReturnType<typeof Bun.serve>;
  ctlServer: ReturnType<typeof Bun.serve>;
  state: {
    activeRelease: string;
    webDir: string;
    active: boolean;
    nRestarts: number;
    restarts: { at: number; rel: string; preDeployMtime: number | null }[];
    webSwaps: string[];
    corruptNextWeb: boolean;
    notices: { id: string; title: string; body: string; urgency: string }[];
  };
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commitFiles(env: Env, files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(env.author, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  git(env.author, 'add', '-A');
  git(env.author, 'commit', '-q', '-m', message);
  git(env.author, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  return git(env.author, 'rev-parse', 'HEAD');
}

function setGhChecks(env: Env, checks: Record<string, { check: string; held?: number }>) {
  writeFileSync(env.ghFile, JSON.stringify(checks));
}

async function runDeployer(env: Env, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, DEPLOYER, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PATH: `${env.bin}:${process.env.PATH ?? ''}`,
      DITHER_DEPLOY_ROOT: env.root,
      DITHER_DEPLOY_HUB: `http://127.0.0.1:${env.hubPort}`,
      DITHER_DEPLOY_MANAGER: `http://127.0.0.1:${env.mgrPort}`,
      DITHER_DEPLOY_HUB_DATA: env.hubData,
      DITHER_DEPLOY_MANAGER_DATA: env.mgrData,
      DITHER_DEPLOY_CHAT_URL: env.origin,
      DITHER_DEPLOY_CHAT_BUILD: '[]',
      DITHER_DEPLOY_APPS: 'chat',
      DITHER_DEPLOY_POLL_MS: '20',
      DITHER_DEPLOY_STEADY_MS: '0',
      DITHER_DEPLOY_UP_TIMEOUT_MS: '400',
      ...extraEnv,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

/** Simulates Store's startup schema check + pre-migrate snapshot rule (PRE_DEPLOY_FRESH_MS = 15 min). */
function bootReleaseOnDb(hubData: string, releaseDir: string): { ok: boolean; skippedCopy: boolean } {
  if (existsSync(join(releaseDir, 'CRASH'))) return { ok: false, skippedCopy: false };
  const hubSrc = join(releaseDir, 'packages/hub/src');
  const storeSource = readFileSync(join(hubSrc, 'store.ts'), 'utf8');
  const schema = readFileSync(join(hubSrc, 'schema.sql'), 'utf8');
  const mailDir = join(hubSrc, 'mail');
  const mailSchemas = readdirSync(mailDir)
    .filter((f) => MAIL_SCHEMA_FILE.test(f))
    .map((name) => ({ name, text: readFileSync(join(mailDir, name), 'utf8') }));
  const sig = hubSchemaSig(storeSource, schema, mailSchemas)!;
  const dbPath = join(hubData, 'hub.sqlite');
  const db = new Database(dbPath);
  let skippedCopy = false;
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);');
    const prev = (db.query(`SELECT value FROM meta WHERE key = 'schema_sig'`).get() as { value: string } | null)?.value ?? null;
    if (prev !== null && prev !== sig) {
      const backupsDir = join(hubData, 'backups');
      mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
      const preDeploy = join(backupsDir, 'pre-deploy.sqlite');
      const fresh = existsSync(preDeploy) && Date.now() - statSync(preDeploy).mtimeMs < 15 * 60_000; // wall-clock: mirrors Store PRE_DEPLOY_FRESH_MS check
      if (fresh) {
        skippedCopy = true;
        appendFileSync(join(hubData, 'hub.log'), `schema changed: ${preDeploy} was copied just before this start, so no second copy before migrating\n`);
      } else {
        const copy = join(backupsDir, `pre-migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
        db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
        appendFileSync(join(hubData, 'hub.log'), `schema changed: copied the database to ${copy} before migrating\n`);
      }
    }
    db.exec(schema);
    db.query(`INSERT INTO meta (key, value) VALUES ('schema_sig', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(sig);
  } finally {
    db.close();
  }
  appendFileSync(join(hubData, 'hub.log'), `startup: ready in 0.1 s (code 10 ms)\n`);
  return { ok: true, skippedCopy };
}

let env: Env;
let shaA = '';
let shaB = '';
let shaD = '';
let shaE = '';

beforeAll(async () => {
  const work = mkdtempSync(join(tmpdir(), 'dither-deployer-it-'));
  const origin = join(work, 'origin.git');
  const author = join(work, 'author');
  const root = join(work, 'deploy');
  const hubData = join(work, 'hub-data');
  const mgrData = join(work, 'mgr-data');
  const bin = join(work, 'bin');
  const ghFile = join(work, 'gh-checks.json');
  for (const d of [origin, author, root, hubData, mgrData, bin]) mkdirSync(d, { recursive: true });
  git(origin, 'init', '--bare', '-q');
  git(author, 'init', '-q');
  git(author, 'remote', 'add', 'origin', origin);

  const token = 'svc_test_token';
  writeFileSync(join(hubData, 'api.token'), `${token}\n`);
  writeFileSync(join(mgrData, 'cli.token'), 'mgr_test_token\n');
  writeFileSync(join(hubData, 'hub.log'), '');

  const state: Env['state'] = {
    activeRelease: '',
    webDir: '',
    active: true,
    nRestarts: 0,
    restarts: [],
    webSwaps: [],
    corruptNextWeb: false,
    notices: [],
  };

  const hubServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') {
        if (!state.active) return new Response('down', { status: 503 });
        return Response.json({ ok: true, gapRestarts: 0 });
      }
      if (url.pathname === '/api/calls') return Response.json([]);
      if (url.pathname === '/api/bootstrap') return Response.json({ accounts: [{ status: 'online' }] });
      if (url.pathname === '/api/notices') return Response.json({ access: 'granted', items: state.notices });
      if (url.pathname === '/api/web' && req.method === 'POST') {
        if (req.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized', { status: 401 });
        const { dir } = (await req.json()) as { dir: string };
        state.webSwaps.push(dir);
        state.webDir = dir;
        return Response.json({ ok: true });
      }
      if (url.pathname === '/' || url.pathname === '/sw.js') {
        if (state.corruptNextWeb && url.pathname === '/') {
          state.corruptNextWeb = false;
          return new Response('<!doctype html><title>stale</title>');
        }
        const file = join(state.webDir, url.pathname === '/' ? 'index.html' : 'sw.js');
        if (!existsSync(file)) return new Response('missing', { status: 404 });
        return new Response(readFileSync(file, 'utf8'));
      }
      return new Response('not found', { status: 404 });
    },
  });

  const mgrServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/notices/local' && req.method === 'POST') {
        const body = (await req.json()) as { id: string; title: string; body: string; urgency: string };
        state.notices.push(body);
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const ctlServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/is-active') return new Response(state.active ? 'active\n' : 'failed\n');
      if (url.pathname === '/nrestarts') return new Response(`${state.nRestarts}\n`);
      if (url.pathname === '/restart') {
        const curLink = join(root, 'chat', 'current');
        const rel = readlinkSync(curLink).split('/').pop()!;
        const relDir = join(root, 'chat', 'releases', rel);
        const preDeploy = join(hubData, 'backups', 'pre-deploy.sqlite');
        const preDeployMtime = existsSync(preDeploy) ? statSync(preDeploy).mtimeMs : null;
        state.restarts.push({ at: Date.now(), rel, preDeployMtime });
        const boot = bootReleaseOnDb(hubData, relDir);
        state.active = boot.ok;
        if (boot.ok) {
          state.activeRelease = rel;
          state.webDir = join(relDir, 'packages/web/dist');
        }
        return new Response('ok\n');
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Fake `gh` shim: answers check-runs and pulls queries from ghFile.
  const ghShim = join(bin, 'gh');
  writeFileSync(
    ghShim,
    `#!${process.execPath}
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const path = args[1] ?? '';
const data = JSON.parse(readFileSync(${JSON.stringify(ghFile)}, 'utf8'));
const m = path.match(/commits\\/([0-9a-f]+)\\/(check-runs|pulls)/);
if (!m) process.exit(0);
const entry = data[m[1]];
if (m[2] === 'check-runs') {
  if (!entry || entry.check === 'none') process.stdout.write('');
  else if (entry.check === 'success') process.stdout.write('completed:success');
  else if (entry.check === 'pending') process.stdout.write('in_progress:');
  else process.stdout.write('completed:failure');
} else {
  process.stdout.write(String(entry?.held ?? 0));
}
`,
  );
  chmodSync(ghShim, 0o755);

  // Fake `systemctl` shim: forwards to ctlServer so restarts happen synchronously in-process.
  const systemctlShim = join(bin, 'systemctl');
  writeFileSync(
    systemctlShim,
    `#!${process.execPath}
const args = process.argv.slice(2);
const base = 'http://127.0.0.1:${ctlServer.port}';
if (args.includes('restart')) {
  const r = await fetch(base + '/restart');
  process.exit(r.ok ? 0 : 1);
}
if (args.includes('is-active')) {
  const t = await (await fetch(base + '/is-active')).text();
  process.stdout.write(t);
  process.exit(t.trim() === 'active' ? 0 : 3);
}
if (args.includes('show')) {
  process.stdout.write(await (await fetch(base + '/nrestarts')).text());
  process.exit(0);
}
`,
  );
  chmodSync(systemctlShim, 0o755);

  // Fallback sqlite3 shim only if the environment lacks the sqlite3 binary.
  if (!Bun.which('sqlite3')) {
    const sqliteShim = join(bin, 'sqlite3');
    writeFileSync(
      sqliteShim,
      `#!${process.execPath}
import { Database } from 'bun:sqlite';
const [dbPath, sql] = process.argv.slice(2);
const db = new Database(dbPath);
db.exec(sql);
db.close();
`,
    );
    chmodSync(sqliteShim, 0o755);
  }

  env = {
    work,
    origin,
    author,
    root,
    hubData,
    mgrData,
    bin,
    ghFile,
    token,
    hubPort: hubServer.port!,
    mgrPort: mgrServer.port!,
    ctlPort: ctlServer.port!,
    hubServer,
    mgrServer,
    ctlServer,
    state,
  };

  // Seed initial commit A and initialize the deployer on it.
  shaA = commitFiles(
    env,
    {
      'packages/hub/src/store.ts': 'const MIGRATIONS = 10;\nexport class Store {}\n',
      'packages/hub/src/schema.sql': 'CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, body TEXT);\n',
      'packages/hub/src/mail/schema.sql': 'CREATE TABLE IF NOT EXISTS mail_box (id TEXT PRIMARY KEY);\n',
      'packages/hub/src/server.ts': 'export const VER = 1;\n',
      'packages/web/src/app.ts': 'export const WEB = "a";\n',
      'packages/web/dist/index.html': '<!doctype html><title>build-a</title>',
      'packages/web/dist/sw.js': "const BUILD = 'a';\n",
    },
    'Init: seed release (#1)',
  );
  setGhChecks(env, { [shaA]: { check: 'success' } });
  const init = await runDeployer(env, ['init', 'chat', shaA]);
  expect(init.exitCode).toBe(0);
  const relADir = join(root, 'chat', 'releases', shaA);
  expect(bootReleaseOnDb(hubData, relADir).ok).toBe(true);
  // Seed a row in hub.sqlite so VACUUM INTO backups can be verified for real data.
  const db = new Database(join(hubData, 'hub.sqlite'));
  db.exec(`INSERT INTO item (id, body) VALUES ('row1', 'before-deploy')`);
  db.close();
  state.activeRelease = shaA;
  state.webDir = join(relADir, 'packages/web/dist');
});

afterAll(() => {
  env.hubServer.stop(true);
  env.mgrServer.stop(true);
  env.ctlServer.stop(true);
  rmSync(env.work, { recursive: true, force: true });
});

describe('deployer end-to-end', () => {
  test('web-alone commit hot-swaps via POST /api/web with no restart; failed swap rolls back', async () => {
    shaB = commitFiles(
      env,
      {
        'packages/web/src/app.ts': 'export const WEB = "b";\n',
        'packages/web/dist/index.html': '<!doctype html><title>build-b</title>',
        'packages/web/dist/sw.js': "const BUILD = 'b';\n",
      },
      'Web: hot-swap build b (#2)',
    );
    setGhChecks(env, { [shaA]: { check: 'success' }, [shaB]: { check: 'success' } });

    const restartsBefore = env.state.restarts.length;
    const r = await runDeployer(env);
    expect(r.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaB}`);
    expect(readlinkSync(join(env.root, 'chat', 'previous'))).toBe(`releases/${shaA}`);
    expect(await (await fetch(`http://127.0.0.1:${env.hubPort}/`)).text()).toContain('<title>build-b</title>');
    expect(readFileSync(join(env.root, 'deploy.log'), 'utf8')).toContain(`${shaB.slice(0, 7)} is served (web app alone)`);

    // A web-alone deploy whose served page does not match rolls back POST /api/web and records failure.
    const shaC = commitFiles(
      env,
      {
        'packages/web/src/app.ts': 'export const WEB = "c";\n',
        'packages/web/dist/index.html': '<!doctype html><title>build-c</title>',
        'packages/web/dist/sw.js': "const BUILD = 'c';\n",
      },
      'Web: bad build c (#3)',
    );
    setGhChecks(env, { [shaA]: { check: 'success' }, [shaB]: { check: 'success' }, [shaC]: { check: 'success' } });
    env.state.corruptNextWeb = true;
    const r2 = await runDeployer(env);
    expect(r2.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaB}`);
    expect(await (await fetch(`http://127.0.0.1:${env.hubPort}/`)).text()).toContain('<title>build-b</title>');
    const st = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
    expect(st.failed.chat[shaC]).toContain('does not serve the new build');
  });

  test('routine hub restart skips pre-deploy.sqlite when < 6 h old and schema did not change', async () => {
    const preDeploy = join(env.hubData, 'backups', 'pre-deploy.sqlite');
    mkdirSync(join(env.hubData, 'backups'), { recursive: true });
    writeFileSync(preDeploy, 'older-but-under-6h');
    // 31 minutes ago: older than Store's 15-min freshness window, younger than deployer's 6-h interval.
    const thirtyOneMinAgo = new Date(Date.now() - 31 * 60_000);
    utimesSync(preDeploy, thirtyOneMinAgo, thirtyOneMinAgo);
    const mtimeBefore = statSync(preDeploy).mtimeMs;

    shaD = commitFiles(
      env,
      { 'packages/hub/src/server.ts': 'export const VER = 2;\n' },
      'Hub: routine server change (#4)',
    );
    setGhChecks(env, { [shaD]: { check: 'success' } });

    const restartsBefore = env.state.restarts.length;
    const r = await runDeployer(env);
    expect(r.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore + 1);
    expect(env.state.activeRelease).toBe(shaD);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaD}`);
    // Backup was not rewritten because schema did not change and pre-deploy.sqlite is < 6 h old.
    expect(statSync(preDeploy).mtimeMs).toBe(mtimeBefore);
  });

  test('schema-changing hub restart copies pre-deploy.sqlite online BEFORE restarting so hub skips pre-migrate copy', async () => {
    const preDeploy = join(env.hubData, 'backups', 'pre-deploy.sqlite');
    const mtimeBefore = statSync(preDeploy).mtimeMs;
    const hubLogBefore = statSync(join(env.hubData, 'hub.log')).size;

    shaE = commitFiles(
      env,
      {
        'packages/hub/src/schema.sql':
          'CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, body TEXT);\nCREATE INDEX IF NOT EXISTS item_body ON item(body);\n',
      },
      'Hub: add item_body index (#5)',
    );
    setGhChecks(env, { [shaE]: { check: 'success' } });

    const restartsBefore = env.state.restarts.length;
    const r = await runDeployer(env);
    expect(r.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore + 1);
    expect(env.state.activeRelease).toBe(shaE);

    // pre-deploy.sqlite was refreshed via VACUUM INTO BEFORE systemctl restart ran.
    const restartEv = env.state.restarts.at(-1)!;
    expect(restartEv.rel).toBe(shaE);
    expect(restartEv.preDeployMtime).not.toBeNull();
    expect(restartEv.preDeployMtime!).toBeGreaterThan(mtimeBefore);

    // And the online backup is a real SQLite copy containing pre-deploy rows.
    const copy = new Database(preDeploy, { readonly: true });
    expect((copy.query(`SELECT body FROM item WHERE id = 'row1'`).get() as { body: string }).body).toBe('before-deploy');
    copy.close();

    // Because pre-deploy.sqlite was fresh, the new hub skipped its blocking pre-migrate copy.
    const newHubLog = readFileSync(join(env.hubData, 'hub.log'), 'utf8').slice(hubLogBefore);
    expect(newHubLog).toContain('no second copy before migrating');
    expect(readdirSync(join(env.hubData, 'backups')).filter((f) => f.startsWith('pre-migrate-'))).toEqual([]);
    expect(readFileSync(join(env.root, 'deploy.log'), 'utf8')).toContain('changes the schema: copying the database while the hub still runs');
  });

  test('broken hub release rolls back to previous, marks failed, and is never retried', async () => {
    const shaF = commitFiles(
      env,
      {
        'packages/hub/src/server.ts': 'export const VER = 3;\n',
        CRASH: 'boom\n',
      },
      'Hub: broken release (#6)',
    );
    setGhChecks(env, { [shaF]: { check: 'success' } });

    const restartsBefore = env.state.restarts.length;
    const r = await runDeployer(env);
    expect(r.exitCode).toBe(0);
    // Two restarts: once onto broken F, then rollback onto E.
    expect(env.state.restarts.length).toBe(restartsBefore + 2);
    expect(env.state.restarts.slice(-2).map((x) => x.rel)).toEqual([shaF, shaE]);
    expect(env.state.activeRelease).toBe(shaE);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);

    const st = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
    expect(st.failed.chat[shaF]).toBeTruthy();
    expect(env.state.notices.some((n) => n.urgency === 'high' && n.title.includes(`Rolled back dither-chat from ${shaF.slice(0, 7)}`))).toBe(true);

    // Running deployer again does not retry the failed commit.
    const restartsAfter = env.state.restarts.length;
    const r2 = await runDeployer(env);
    expect(r2.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsAfter);
  });

  test('interrupted deploy in state.pending rolls back a half-checked release and drops an unstarted one', async () => {
    const stPath = join(env.root, 'state.json');
    const st = JSON.parse(readFileSync(stPath, 'utf8'));

    // Case 1: killed in `restarting` before `current` moved -> forgotten without restarting.
    st.pending.chat = { rel: shaD, previous: shaE, target: shaD, at: new Date().toISOString(), phase: 'restarting' };
    writeFileSync(stPath, JSON.stringify(st, null, 2));
    const restartsBefore = env.state.restarts.length;
    const r1 = await runDeployer(env);
    expect(r1.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    expect(JSON.parse(readFileSync(stPath, 'utf8')).pending.chat).toBeUndefined();

    // Case 2: killed in `checking` after `current` moved -> rolled back to previous and marked failed.
    const st2 = JSON.parse(readFileSync(stPath, 'utf8'));
    st2.pending.chat = { rel: shaD, previous: shaE, target: shaD, at: new Date().toISOString(), phase: 'checking' };
    writeFileSync(stPath, JSON.stringify(st2, null, 2));
    rmSync(join(env.root, 'chat', 'current'), { force: true });
    // Point current at shaD as if killed mid-check.
    Bun.spawnSync(['ln', '-s', `releases/${shaD}`, join(env.root, 'chat', 'current')]);
    const r2 = await runDeployer(env);
    expect(r2.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore + 1);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);
    expect(env.state.activeRelease).toBe(shaE);
    const stAfter = JSON.parse(readFileSync(stPath, 'utf8'));
    expect(stAfter.pending.chat).toBeUndefined();
    expect(stAfter.failed.chat[shaD]).toContain('check did not finish');
  });
});
