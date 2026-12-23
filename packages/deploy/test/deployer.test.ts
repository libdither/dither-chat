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
import { dlopen, FFIType } from 'bun:ffi';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hubSchemaSig, MAIL_SCHEMA_FILE } from '../src/plan.ts';

const DEPLOYER = resolve(import.meta.dir, '../src/deployer.ts');
const PLAN = resolve(import.meta.dir, '../src/plan.ts');
const LIBC = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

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
    hubData: string;
    active: boolean;
    nRestarts: number;
    restarts: { at: number; rel: string; preDeployMtime: number | null }[];
    webSwaps: string[];
    corruptNextWeb: boolean;
    notices: { id: string; title: string; body: string; urgency: string }[];
    calls: number;
    noticesProbe?: { release: string; status: number; hit: boolean };
    healthOnlineAccounts: number | null;
    bootstrapCalls: number;
    failRestarts: number;
    omitReadyFor?: string;
    onCalls?: () => Promise<void> | void;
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

function setGhChecks(env: Env, checks: Record<string, { check: string; held?: number; pullsError?: boolean }>) {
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
function bootReleaseOnDb(hubData: string, releaseDir: string, logReady = true): { ok: boolean; skippedCopy: boolean } {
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
  if (logReady) appendFileSync(join(hubData, 'hub.log'), `startup: ready in 0.1 s (code 10 ms)\n`);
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
    hubData,
    active: true,
    nRestarts: 0,
    restarts: [],
    webSwaps: [],
    corruptNextWeb: false,
    notices: [],
    calls: 0,
    healthOnlineAccounts: null,
    bootstrapCalls: 0,
    failRestarts: 0,
  };

  const hubServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/health') {
        if (!state.active) return new Response('down', { status: 503 });
        const authed = req.headers.get('authorization') === `Bearer ${token}`;
        return Response.json({
          ok: true,
          gapRestarts: 0,
          ...(authed && state.healthOnlineAccounts !== null ? { onlineAccounts: state.healthOnlineAccounts } : {}),
        });
      }
      if (url.pathname === '/api/calls') {
        await state.onCalls?.();
        return Response.json(Array.from({ length: state.calls }, (_, i) => ({ id: i })));
      }
      if (url.pathname === '/api/bootstrap') {
        state.bootstrapCalls++;
        return Response.json({ accounts: [{ status: 'online' }] });
      }
      if (url.pathname === '/api/notices') {
        const probe = state.noticesProbe;
        if (probe?.release === state.activeRelease && url.searchParams.get('limit') === '1') {
          probe.hit = true;
          return new Response('status', { status: probe.status });
        }
        return Response.json({ access: 'granted', items: state.notices });
      }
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
        const preDeploy = join(state.hubData, 'backups', 'pre-deploy.sqlite');
        const preDeployMtime = existsSync(preDeploy) ? statSync(preDeploy).mtimeMs : null;
        state.restarts.push({ at: Date.now(), rel, preDeployMtime });
        if (state.failRestarts > 0) {
          state.failRestarts--;
          state.active = false;
          return new Response('restart failed\n', { status: 500 });
        }
        const boot = bootReleaseOnDb(state.hubData, relDir, state.omitReadyFor !== rel);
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
  if (entry?.pullsError) {
    process.stderr.write('gh api: rate limit exceeded\\n');
    process.exit(1);
  }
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

  test('heldOf fails closed on gh api errors and never caches hold-deploy status alongside CI success', async () => {
    // Clear CRASH left by the broken-release test so subsequent commits boot cleanly.
    rmSync(join(env.author, 'CRASH'), { force: true });
    const shaG = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 4;\n' }, 'Hub: heldOf test (#7)');
    const restartsBefore = env.state.restarts.length;

    // 1. gh api /pulls failure must fail closed (do NOT deploy).
    setGhChecks(env, { [shaG]: { check: 'success', pullsError: true } });
    const rErr = await runDeployer(env);
    expect(rErr.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);

    // 2. CI success seen while a call is on (so state.known caches CI success without shipping yet).
    setGhChecks(env, { [shaG]: { check: 'success', held: 0 } });
    env.state.calls = 1;
    const rCall = await runDeployer(env);
    expect(rCall.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    const stMid = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
    expect(stMid.known[shaG]?.check).toBe('success');
    expect(stMid.known[shaG]?.held).toBeUndefined();

    // 3. hold-deploy is added to PR #42 after CI was already cached -> must be seen and hold the deploy!
    env.state.calls = 0;
    setGhChecks(env, { [shaG]: { check: 'success', held: 42 } });
    const rHeld = await runDeployer(env);
    expect(rHeld.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);
    expect(env.state.notices.some((n) => n.title.includes('#42 waits for a deploy by hand'))).toBe(true);

    // 4. hold-deploy is later removed -> deploy proceeds on the next pass.
    setGhChecks(env, { [shaG]: { check: 'success', held: 0 } });
    const rGo = await runDeployer(env);
    expect(rGo.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBefore + 1);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaG}`);
    shaE = shaG;
  });

  test('onlineAccounts prefers /api/health numeric onlineAccounts and falls back to /api/bootstrap when absent', async () => {
    // 1. /api/health provides numeric onlineAccounts -> /api/bootstrap is never called.
    const shaH = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 5;\n' }, 'Hub: health onlineAccounts (#8)');
    setGhChecks(env, { [shaH]: { check: 'success' } });
    env.state.healthOnlineAccounts = 2;
    env.state.bootstrapCalls = 0;
    try {
      const r1 = await runDeployer(env);
      expect(r1.exitCode).toBe(0);
      expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaH}`);
      expect(env.state.bootstrapCalls).toBe(0);
    } finally {
      env.state.healthOnlineAccounts = null;
    }

    // 2. Older hub without onlineAccounts on /api/health -> falls back to /api/bootstrap.
    const shaI = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 6;\n' }, 'Hub: fallback bootstrap (#9)');
    setGhChecks(env, { [shaI]: { check: 'success' } });
    env.state.bootstrapCalls = 0;
    const r2 = await runDeployer(env);
    expect(r2.exitCode).toBe(0);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaI}`);
    expect(env.state.bootstrapCalls).toBeGreaterThan(0);
    shaE = shaI;
  });

  // Each status requires a full deploy. Keep the rollback and the two successful releases in separate tests.
  for (const code of [500, 404, 501]) {
    const outcome = code === 500 ? 'rolls back' : 'allows notices to be off';
    test(`hubLinked ${outcome} on ${code} from /api/notices`, async () => {
      const previous = env.state.activeRelease;
      const release = commitFiles(env, { 'packages/hub/src/server.ts': `export const VER = ${code};\n` }, `Hub: notices ${code} (#${code})`);
      setGhChecks(env, { [release]: { check: 'success' } });
      const probe = { release, status: code, hit: false };
      env.state.noticesProbe = probe;
      try {
        const r = await runDeployer(env);
        expect(r.exitCode).toBe(0);
        expect(probe.hit).toBe(true);
        const expected = code === 500 ? previous : release;
        expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${expected}`);
        expect(env.state.activeRelease).toBe(expected);
        if (code === 500) {
          const st = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
          expect(st.failed.chat[release]).toContain('dither-accounts');
          // The fake service logs readiness before the restart command returns.
          const notice = env.state.notices.find((n) => n.title === `Rolled back dither-chat from ${release.slice(0, 7)}`);
          expect(notice?.body).toContain(`runs ${previous.slice(0, 7)} again`);
        } else {
          shaE = release;
        }
      } finally {
        delete env.state.noticesProbe;
      }
    });
  }

  test('a rollback without its own readiness line still warns that the hub may be down', async () => {
    const previous = env.state.activeRelease;
    const release = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 502;\n' }, 'Hub: test rollback readiness');
    setGhChecks(env, { [release]: { check: 'success' } });
    // The candidate logged readiness before its Notices check failed. That line cannot verify the rollback.
    const probe = { release, status: 500, hit: false };
    env.state.noticesProbe = probe;
    env.state.omitReadyFor = previous;
    try {
      const r = await runDeployer(env);
      expect(r.exitCode).toBe(0);
      expect(probe.hit).toBe(true);
      expect(env.state.activeRelease).toBe(previous);
      expect(r.stdout).toContain('waiting for the hub to log "startup: ready"');
      const notice = env.state.notices.find((n) => n.title === `Rolled back dither-chat from ${release.slice(0, 7)}`);
      expect(notice?.body).toContain('may be down');
    } finally {
      delete env.state.noticesProbe;
      delete env.state.omitReadyFor;
    }
  });

  test('failed systemctl restart triggers immediate rollback; rollback restart failure still clears pending and sends notice', async () => {
    const previous = env.state.activeRelease;
    // Case A: forward restart fails (exit 1), rollback restart succeeds.
    const shaR1 = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 101;\n' }, 'Hub: forward restart fail (#11)');
    setGhChecks(env, { [shaR1]: { check: 'success' } });
    const noticesBefore = env.state.notices.length;
    env.state.failRestarts = 1;
    try {
      const r1 = await runDeployer(env);
      expect(r1.exitCode).toBe(0);
      expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${previous}`);
      expect(env.state.activeRelease).toBe(previous);
      const st1 = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
      expect(st1.pending.chat).toBeUndefined();
      expect(st1.failed.chat[shaR1]).toContain('systemctl');
      const notice = env.state.notices.slice(noticesBefore).find((n) => n.title === `Rolled back dither-chat from ${shaR1.slice(0, 7)}`);
      expect(notice?.urgency).toBe('high');
      expect(notice?.body).toContain(`runs ${previous.slice(0, 7)} again`);
    } finally {
      env.state.failRestarts = 0;
      env.state.active = true;
    }

    // Case B: BOTH forward and rollback restarts fail -> pending still cleared and high-urgency "may be down" notice sent.
    const shaR2 = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 102;\n' }, 'Hub: both restarts fail (#12)');
    setGhChecks(env, { [shaR2]: { check: 'success' } });
    const noticesBefore2 = env.state.notices.length;
    env.state.failRestarts = 2;
    try {
      const r2 = await runDeployer(env);
      expect(r2.exitCode).toBe(0);
      expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${previous}`);
      const st2 = JSON.parse(readFileSync(join(env.root, 'state.json'), 'utf8'));
      expect(st2.pending.chat).toBeUndefined();
      expect(st2.failed.chat[shaR2]).toContain('systemctl');
      expect(env.state.notices.slice(noticesBefore2).some((n) => n.urgency === 'high' && n.body.includes('may be down'))).toBe(true);
    } finally {
      env.state.failRestarts = 0;
      env.state.active = true;
    }
  });

  let quotedRun = 0;
  test("backup creates parent dir and escapes single quotes in HUB_DATA path for VACUUM INTO", async () => {
    const quotedData = join(env.work, `hub's-data-${++quotedRun}`);
    rmSync(quotedData, { recursive: true, force: true });
    mkdirSync(quotedData, { recursive: true });
    writeFileSync(join(quotedData, 'api.token'), `${env.token}\n`);
    writeFileSync(join(quotedData, 'hub.log'), '');
    // Seed hub.sqlite directly (no backups/ dir yet).
    const db = new Database(join(quotedData, 'hub.sqlite'));
    db.exec(`CREATE TABLE item (id TEXT PRIMARY KEY, body TEXT); INSERT INTO item VALUES ('k', 'quoted-ok');`);
    db.close();

    const shaQ = commitFiles(
      env,
      { 'packages/hub/src/schema.sql': `CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, body TEXT);\nCREATE INDEX IF NOT EXISTS item_q_${quotedRun} ON item(id);\n` },
      `Hub: quoted backup dir (#13-${quotedRun})`,
    );
    setGhChecks(env, { [shaQ]: { check: 'success' } });
    const prevHubData = env.state.hubData;
    env.state.hubData = quotedData;
    try {
      const r = await runDeployer(env, [], { DITHER_DEPLOY_HUB_DATA: quotedData });
      expect(r.exitCode).toBe(0);
      const preDeploy = join(quotedData, 'backups', 'pre-deploy.sqlite');
      expect(existsSync(preDeploy)).toBe(true);
      const copy = new Database(preDeploy, { readonly: true });
      expect((copy.query(`SELECT body FROM item WHERE id = 'k'`).get() as { body: string }).body).toBe('quoted-ok');
      copy.close();
      shaE = shaQ;
    } finally {
      env.state.hubData = prevHubData;
      rmSync(quotedData, { recursive: true, force: true });
    }
  });

  test('stale lock takeover is atomic under concurrency and reexecFrom waits for lock confirmation', async () => {
    // 1. Concurrent runs on a stale lockfile: exactly one acquires the lock; the rest exit 1 cleanly.
    const shaLock = commitFiles(env, { 'packages/hub/src/server.ts': 'export const VER = 200;\n' }, 'Hub: lock race (#14)');
    setGhChecks(env, { [shaLock]: { check: 'success' } });
    writeFileSync(join(env.root, 'deploy.lock'), JSON.stringify({ pid: 99999999, start: '1', at: new Date().toISOString() }));

    const N = 4;
    let inCalls = 0;
    let exited = 0;
    let releaseCalls!: () => void;
    const callsGate = new Promise<void>((r) => {
      releaseCalls = r;
    });
    const maybeRelease = () => {
      if (inCalls + exited >= N) releaseCalls();
    };
    env.state.onCalls = async () => {
      inCalls++;
      maybeRelease();
      await callsGate;
    };
    try {
      const runs = Array.from({ length: N }, () =>
        runDeployer(env, ['ship', 'chat', shaLock]).then((res) => {
          exited++;
          maybeRelease();
          return res;
        }),
      );
      const results = await Promise.all(runs);
      expect(inCalls).toBe(1);
      expect(results.filter((r) => r.exitCode === 0).length).toBe(1);
      expect(results.filter((r) => r.exitCode === 1).length).toBe(N - 1);
      expect(results.filter((r) => r.exitCode === 1).every((r) => r.stdout.includes('another deployer run'))).toBe(true);
      shaE = shaLock;
    } finally {
      env.state.onCalls = undefined;
    }

    // 2. reexecFrom must NOT run while another live deploy holds the lock, and must release the lock before handing off.
    const isoRoot = mkdtempSync(join(tmpdir(), 'dither-reexec-'));
    try {
      const relPrev = '1111111111111111111111111111111111111111';
      const relCur = '2222222222222222222222222222222222222222';
      const prevDir = join(isoRoot, 'chat', 'releases', relPrev, 'packages/deploy/src');
      const curDir = join(isoRoot, 'chat', 'releases', relCur, 'packages/deploy/src');
      mkdirSync(prevDir, { recursive: true });
      mkdirSync(curDir, { recursive: true });
      copyFileSync(DEPLOYER, join(curDir, 'deployer.ts'));
      copyFileSync(PLAN, join(curDir, 'plan.ts'));
      const marker = join(isoRoot, 'reexec-ran.json');
      // Fake previous release deployer: contains "resolvePending" and verifies it can acquire flock on deploy.lock.
      writeFileSync(
        join(prevDir, 'deployer.ts'),
        `// resolvePending
import { dlopen, FFIType } from 'bun:ffi';
import { closeSync, constants, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const lib = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
const fd = openSync(join(process.env.DITHER_DEPLOY_ROOT!, 'deploy.lock'), constants.O_RDWR | constants.O_CREAT, 0o600);
const gotLock = lib.symbols.flock(fd, 2 | 4) === 0;
closeSync(fd);
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ reexec: process.env.DITHER_DEPLOY_REEXEC, gotLock }));
`,
      );
      writeFileSync(
        join(isoRoot, 'state.json'),
        JSON.stringify({
          failed: {},
          branchOf: {},
          known: {},
          toldHeld: {},
          pending: { chat: { rel: relCur, previous: relPrev, target: relCur, at: new Date().toISOString(), phase: 'checking' } },
        }),
      );

      const lockPath = join(isoRoot, 'deploy.lock');
      const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT, 0o600);
      expect(LIBC.symbols.flock(fd, 2 | 4)).toBe(0);
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));

      const runCur = () => {
        const proc = Bun.spawn([process.execPath, join(curDir, 'deployer.ts')], {
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, DITHER_DEPLOY_ROOT: isoRoot, DITHER_DEPLOY_APPS: 'chat' },
        });
        return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
      };

      // While live deploy holds flock: must exit immediately and NOT hand off to prevDeployer.
      const blocked = await runCur();
      expect(blocked.exitCode).toBe(0);
      expect(blocked.stdout).toContain('another deployer run');
      expect(existsSync(marker)).toBe(false);

      // Once lock is released and holder PID is dead (killed run): hands off to prevDeployer, which acquires flock cleanly.
      writeFileSync(lockPath, JSON.stringify({ pid: 99999999, start: '1', at: new Date().toISOString() }));
      closeSync(fd);
      const handed = await runCur();
      expect(handed.exitCode).toBe(0);
      expect(handed.stdout).toContain('handing the run to');
      expect(existsSync(marker)).toBe(true);
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ reexec: '1', gotLock: true });
    } finally {
      rmSync(isoRoot, { recursive: true, force: true });
    }
  });

  let edgeRun = 0;
  test('corrupt state.json recovers cleanly, hold file and --dry skip deployment without side effects, and build failure marks commit failed', async () => {
    const runId = ++edgeRun;
    const stPath = join(env.root, 'state.json');

    // 1. Corrupt state.json is treated as fresh empty state and atomically rewritten after shipping.
    writeFileSync(stPath, '{corrupt truncated json');
    const shaCorrupt = commitFiles(env, { 'packages/hub/src/server.ts': `export const VER = 300 + ${runId};\n` }, `Hub: corrupt state recovery (#15-${runId})`);
    setGhChecks(env, { [shaCorrupt]: { check: 'success' } });
    const rCorrupt = await runDeployer(env);
    expect(rCorrupt.exitCode).toBe(0);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaCorrupt}`);
    expect(existsSync(`${stPath}.tmp`)).toBe(false);
    const parsedState = JSON.parse(readFileSync(stPath, 'utf8'));
    expect(parsedState.known[shaCorrupt]?.check).toBe('success');
    shaE = shaCorrupt;

    // 2. --dry previews a green commit without restarting, moving current, or mutating state.json.
    const shaDry = commitFiles(env, { 'packages/hub/src/server.ts': `export const VER = 400 + ${runId};\n` }, `Hub: dry and hold (#16-${runId})`);
    setGhChecks(env, { [shaDry]: { check: 'success' } });
    const stateBeforeDry = readFileSync(stPath, 'utf8');
    const restartsBeforeDry = env.state.restarts.length;
    const rDry = await runDeployer(env, ['--dry']);
    expect(rDry.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBeforeDry);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);
    expect(readFileSync(stPath, 'utf8')).toBe(stateBeforeDry);

    // 3. <root>/chat/hold pauses deploys with its reason; removing it allows deployment to proceed.
    const holdFile = join(env.root, 'chat', 'hold');
    writeFileSync(holdFile, 'maintenance window\n');
    try {
      const rHold = await runDeployer(env);
      expect(rHold.exitCode).toBe(0);
      expect(rHold.stdout).toContain('held');
      expect(rHold.stdout).toContain('maintenance window');
      expect(env.state.restarts.length).toBe(restartsBeforeDry);
      expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);
    } finally {
      rmSync(holdFile, { force: true });
    }
    const rAfterHold = await runDeployer(env);
    expect(rAfterHold.exitCode).toBe(0);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaDry}`);
    shaE = shaDry;

    // 4. Build step failure leaves current untouched with zero restarts, records failure, and is never retried.
    const shaBuildFail = commitFiles(env, { 'packages/hub/src/server.ts': `export const VER = 500 + ${runId};\n` }, `Hub: build fail (#17-${runId})`);
    setGhChecks(env, { [shaBuildFail]: { check: 'success' } });
    const restartsBeforeFail = env.state.restarts.length;
    const noticesBeforeFail = env.state.notices.length;
    const rBuildFail = await runDeployer(env, [], {
      DITHER_DEPLOY_CHAT_BUILD: JSON.stringify([[process.execPath, '-e', 'console.error("compile failed"); process.exit(2)']]),
    });
    expect(rBuildFail.exitCode).toBe(0);
    expect(env.state.restarts.length).toBe(restartsBeforeFail);
    expect(readlinkSync(join(env.root, 'chat', 'current'))).toBe(`releases/${shaE}`);
    const stAfterBuild = JSON.parse(readFileSync(stPath, 'utf8'));
    expect(stAfterBuild.failed.chat[shaBuildFail]).toContain('compile failed');
    expect(env.state.notices.slice(noticesBeforeFail).some((n) => n.urgency === 'normal' && n.title.includes('Did not deploy') && n.title.includes(shaBuildFail.slice(0, 7)))).toBe(true);
    // Next run skips the failed commit without re-running its build.
    const rerunMarker = join(env.root, `build-rerun-${runId}`);
    const noticesAfterFail = env.state.notices.length;
    const rSkip = await runDeployer(env, [], {
      DITHER_DEPLOY_CHAT_BUILD: JSON.stringify([
        [process.execPath, '-e', `require("node:fs").writeFileSync(${JSON.stringify(rerunMarker)}, "ran"); console.error("should not rerun"); process.exit(2)`],
      ]),
    });
    expect(rSkip.exitCode).toBe(0);
    expect(existsSync(rerunMarker)).toBe(false);
    expect(rSkip.stdout).not.toContain('should not rerun');
    expect(rSkip.stderr).not.toContain('should not rerun');
    expect(env.state.restarts.length).toBe(restartsBeforeFail);
    expect(env.state.notices.length).toBe(noticesAfterFail);
    const stAfterSkip = JSON.parse(readFileSync(stPath, 'utf8'));
    expect(stAfterSkip.failed.chat[shaBuildFail]).toBe(stAfterBuild.failed.chat[shaBuildFail]);
  });
});
