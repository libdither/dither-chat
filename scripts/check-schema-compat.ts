/**
 * Forward + code-only rollback schema compatibility check against the base commit (main / HEAD^1).
 *
 * The deployer rolls back code without rolling back hub.sqlite (docs/deploy.md), so every change to hub.sqlite's
 * schema must both migrate cleanly forward AND tolerate the previous release booting back onto the migrated DB.
 *
 *   bun scripts/check-schema-compat.ts [--base <ref>] [--force]
 *
 * Fast-skips (exit 0) when no hub schema/store file changed since the base ref (unless --force).
 * When triggered, checks out the base ref into a temporary worktree and runs four real demo-hub stages on one DB:
 *   1. base: start, send + react + read marker A, stop cleanly, check integrity/FKs.
 *   2. base -> HEAD: start, verify marker A + reaction + search, send + react marker B, stop cleanly,
 *      check integrity/FKs and full schema convergence against a fresh HEAD Store + MailStore.
 *   3. HEAD -> base (code-only rollback): start base on the HEAD-migrated DB, verify markers A & B are
 *      readable/searchable, send post-rollback marker C, stop cleanly, check integrity/FKs.
 *   4. base -> HEAD (re-upgrade): start HEAD again, verify all three markers A, B, C survive, stop cleanly,
 *      check integrity/FKs.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MailStore } from '../packages/hub/src/mail/store.ts';
import { Store } from '../packages/hub/src/store.ts';

const root = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const force = args.includes('--force');
const inCi = ['pull_request', 'push', 'merge_group', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME ?? '');
const baseArg = args.includes('--base') ? args[args.indexOf('--base') + 1] : '';

const TRIGGER_PATHS: RegExp[] = [
  /^packages\/hub\/src\/schema\.sql$/,
  /^packages\/hub\/src\/mail\/schema.*\.sql$/,
  /^packages\/hub\/src\/(store|schemasync)\.ts$/,
  /^packages\/hub\/src\/store\/.*\.ts$/,
  /^packages\/hub\/src\/mail\/store\.ts$/,
  /^scripts\/check-schema-compat\.ts$/,
];

export const affectsSchema = (path: string) => TRIGGER_PATHS.some((re) => re.test(path));

function git(cmd: string[], cwd = root): { ok: boolean; out: string; err: string } {
  const r = Bun.spawnSync(['git', ...cmd], { cwd, stdout: 'pipe', stderr: 'pipe' });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

function mustRun(cmd: string[], cwd = root): string {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed (${r.exitCode}):\n${r.stderr.toString() || r.stdout.toString()}`);
  return r.stdout.toString().trim();
}

function resolveBaseRef(): string {
  if (baseArg) return baseArg;
  if (process.env.GITHUB_EVENT_NAME === 'merge_group') return process.env.BUDGETS_BASE || 'HEAD^1';
  const event = process.env.GITHUB_EVENT_NAME;
  if (event === 'pull_request' || event === 'push') return 'HEAD^1';
  const head = git(['rev-parse', 'HEAD']);
  const originMain = git(['rev-parse', '--verify', 'origin/main']);
  const dirty = git(['status', '--porcelain']).out.length > 0;
  if (originMain.ok && head.ok && (originMain.out !== head.out || dirty)) return 'origin/main';
  return 'HEAD^1';
}

function changedFilesSince(baseRef: string): string[] {
  const diff = inCi ? git(['diff', '--no-renames', '--name-only', baseRef, 'HEAD']) : git(['diff', '--no-renames', '--name-only', baseRef]);
  if (!diff.ok) throw new Error(`git diff against ${baseRef} failed: ${diff.err}`);
  const files = diff.out ? diff.out.split('\n').filter(Boolean) : [];
  if (!inCi) {
    const untracked = git(['ls-files', '--others', '--exclude-standard', 'packages/hub/src', 'scripts/check-schema-compat.ts']);
    if (untracked.ok && untracked.out) files.push(...untracked.out.split('\n').filter(Boolean));
  }
  return [...new Set(files)];
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function until<T>(ms: number, what: string, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface RunningHub {
  url: string;
  boot: any;
  json: (path: string, init?: RequestInit) => Promise<any>;
  stop: () => Promise<string>;
}

const activeHubs = new Set<ReturnType<typeof Bun.spawn>>();

async function startHub(treeDir: string, dataDir: string, noWebDir: string, label: string): Promise<RunningHub> {
  const port = freePort();
  const url = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DITHER_')));
  const proc = Bun.spawn(['bun', 'packages/hub/src/main.ts', '--demo', '--data', dataDir, '--port', String(port), '--host', '127.0.0.1', '--web', noWebDir], {
    cwd: treeDir,
    env: { ...env, DITHER_DEMO_CHATTER: '0', DITHER_CATEGORY_MODEL: 'keyword' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  activeHubs.add(proc);

  let log = '';
  const drain = async (s: ReadableStream<Uint8Array>) => {
    const reader = s.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) log += decoder.decode(value, { stream: true });
      }
      log += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  };
  const reading = Promise.all([drain(proc.stdout), drain(proc.stderr)]);

  const json = async (path: string, init?: RequestInit) => {
    const r = await fetch(url + path, {
      ...init,
      headers: { 'content-type': 'application/json', origin: url, ...init?.headers },
    });
    if (!r.ok) throw new Error(`[${label}] ${init?.method ?? 'GET'} ${path}: ${r.status} ${await r.text()}`);
    return r.json() as Promise<any>;
  };

  try {
    await until(45_000, `[${label}] startup: ready`, async () => {
      if (proc.exitCode !== null) throw new Error(`[${label}] hub exited early (${proc.exitCode}):\n${log}`);
      return /startup: ready in/.test(log);
    });
    const health = await json('/api/health');
    if (!health?.ok) throw new Error(`[${label}] /api/health not ok: ${JSON.stringify(health)}`);
    const boot = await until(30_000, `[${label}] demo accounts online`, async () => {
      const b = await json('/api/bootstrap');
      return b.accounts?.length && b.accounts.every((a: any) => a.status === 'online') ? b : null;
    });
    if (/uncaught exception|unhandled rejection/i.test(log)) {
      throw new Error(`[${label}] uncaught error in hub log:\n${log}`);
    }
    return {
      url,
      boot,
      json,
      stop: async () => {
        proc.kill('SIGTERM');
        const code = await proc.exited;
        activeHubs.delete(proc);
        await reading;
        if (code !== 0) throw new Error(`[${label}] hub stopped with exit code ${code}:\n${log}`);
        if (/uncaught exception|unhandled rejection/i.test(log)) {
          throw new Error(`[${label}] uncaught error in hub log:\n${log}`);
        }
        return log;
      },
    };
  } catch (e) {
    proc.kill('SIGTERM');
    await proc.exited;
    activeHubs.delete(proc);
    await reading;
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n--- ${label} log ---\n${log}`);
  }
}

async function sendMarker(hub: RunningHub, convId: string, word: string, reaction?: string): Promise<string> {
  await hub.json(`/api/conversations/${convId}/send`, {
    method: 'POST',
    body: JSON.stringify({ body: `${word} schema compat marker` }),
  });
  const msg = await until(15_000, `sent message ${word}`, async () => {
    const res = await hub.json(`/api/conversations/${convId}/messages?limit=30`);
    return res.messages?.find((m: any) => m.body?.includes(word)) ?? null;
  });
  if (reaction) {
    await hub.json(`/api/messages/${msg.id}/react`, {
      method: 'POST',
      body: JSON.stringify({ key: reaction }),
    });
    await until(15_000, `reaction ${reaction} on ${word}`, async () => {
      const res = await hub.json(`/api/conversations/${convId}/messages?limit=30`);
      const m = res.messages?.find((x: any) => x.id === msg.id);
      return m && JSON.stringify(m.reactions ?? []).includes(reaction) ? m : null;
    });
  }
  await hub.json(`/api/conversations/${convId}/read`, { method: 'POST', body: JSON.stringify({}) });
  return msg.id as string;
}

async function assertSearchFinds(hub: RunningHub, word: string, expectedId: string, label: string) {
  const found = await hub.json(`/api/search?q=${encodeURIComponent(word)}`);
  const ids = (found.hits ?? []).map((h: any) => h.message?.id);
  if (!ids.includes(expectedId)) {
    throw new Error(`[${label}] search for "${word}" did not return ${expectedId}; got ${JSON.stringify(ids)}`);
  }
}

function assertDbHealthy(dbPath: string, label: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.query('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error(`[${label}] PRAGMA integrity_check failed: ${JSON.stringify(integrity)}`);
    }
    const fks = db.query('PRAGMA foreign_key_check').all();
    if (fks.length > 0) {
      throw new Error(`[${label}] PRAGMA foreign_key_check failed: ${JSON.stringify(fks.slice(0, 10))}`);
    }
  } finally {
    db.close();
  }
}

function schemaObjects(db: Database, type: 'table' | 'index' | 'trigger'): string[] {
  return (
    db
      .query(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts_%' ORDER BY name`)
      .all(type) as { name: string }[]
  ).map((r) => r.name);
}

function tableCols(db: Database, table: string): string[] {
  return (db.query(`SELECT name FROM pragma_table_info(?) ORDER BY name`).all(table) as { name: string }[]).map((r) => r.name);
}

function assertSchemaConverged(migratedDbPath: string) {
  const freshStore = new Store(':memory:', () => null);
  new MailStore(freshStore.db);
  const migrated = new Database(migratedDbPath, { readonly: true });
  try {
    const wantTables = schemaObjects(freshStore.db, 'table');
    const haveTables = schemaObjects(migrated, 'table');
    const missingTables = wantTables.filter((t) => !haveTables.includes(t));
    if (missingTables.length) throw new Error(`migrated DB missing tables: ${missingTables.join(', ')}`);

    const wantIndexes = schemaObjects(freshStore.db, 'index');
    const haveIndexes = schemaObjects(migrated, 'index');
    const missingIndexes = wantIndexes.filter((i) => !haveIndexes.includes(i));
    if (missingIndexes.length) throw new Error(`migrated DB missing indexes: ${missingIndexes.join(', ')}`);

    const wantTriggers = schemaObjects(freshStore.db, 'trigger');
    const haveTriggers = schemaObjects(migrated, 'trigger');
    const missingTriggers = wantTriggers.filter((t) => !haveTriggers.includes(t));
    if (missingTriggers.length) throw new Error(`migrated DB missing triggers: ${missingTriggers.join(', ')}`);

    for (const t of wantTables) {
      const wantC = tableCols(freshStore.db, t);
      const haveC = tableCols(migrated, t);
      const missingC = wantC.filter((c) => !haveC.includes(c));
      if (missingC.length) throw new Error(`migrated DB table ${t} missing columns: ${missingC.join(', ')}`);
    }
  } finally {
    migrated.close();
    freshStore.db.close();
  }
}

async function main() {
  const t0 = performance.now();
  const baseRef = resolveBaseRef();
  const baseCheck = git(['rev-parse', '--verify', baseRef]);
  if (!baseCheck.ok) {
    if (inCi || baseArg) throw new Error(`schema-compat: missing base ref ${baseRef}`);
    console.log(`schema-compat: base ref ${baseRef} is not available in this checkout; skipping`);
    return;
  }
  const baseSha = baseCheck.out;
  const changed = changedFilesSince(baseRef);
  const relevant = changed.filter(affectsSchema);
  if (!relevant.length && !force) {
    console.log(`schema-compat: no hub schema/store files changed since ${baseRef} (${baseSha.slice(0, 10)}); skipping`);
    return;
  }
  console.log(`schema-compat: checking ${baseSha.slice(0, 10)} (${baseRef}) <-> HEAD (${relevant.length ? relevant.join(', ') : '--force'})`);

  const work = mkdtempSync(join(tmpdir(), 'dither-schema-compat-'));
  const baseTree = join(work, 'base');
  const data = join(work, 'data');
  const noWeb = join(work, 'no-web');
  const dbPath = join(data, 'hub.sqlite');

  try {
    mustRun(['git', 'worktree', 'add', '--detach', baseTree, baseSha]);
    mustRun(['bun', 'install', '--frozen-lockfile'], baseTree);
    mkdirSync(data, { mode: 0o700 });

    // Stage 1: boot base release on a fresh DB and write marker A.
    const h1 = await startHub(baseTree, data, noWeb, '1:base');
    const conv = h1.boot.conversations.find((c: any) => c.network === 'signal' && c.name === 'Family') ?? h1.boot.conversations.find((c: any) => c.kind === 'dm');
    if (!conv) throw new Error('no demo conversation found on base hub');
    const baseMsgId = await sendMarker(h1, conv.id, 'compatbasealpha', '👍');
    await h1.stop();
    assertDbHealthy(dbPath, '1:base');
    console.log(`  1/4 base (${baseSha.slice(0, 10)}) seeded and wrote ${baseMsgId}`);

    // Stage 2: upgrade forward to HEAD, verify base data + search, write marker B, verify schema convergence.
    const h2 = await startHub(root, data, noWeb, '2:head-upgrade');
    await assertSearchFinds(h2, 'compatbasealpha', baseMsgId, '2:head-upgrade');
    const msgs2 = await h2.json(`/api/conversations/${conv.id}/messages?limit=50`);
    const baseMsg = msgs2.messages?.find((m: any) => m.id === baseMsgId);
    if (!baseMsg || !JSON.stringify(baseMsg.reactions ?? []).includes('👍')) {
      throw new Error(`[2:head-upgrade] base marker reaction missing on ${baseMsgId}`);
    }
    const headMsgId = await sendMarker(h2, conv.id, 'compatheadbeta', '🔥');
    await h2.stop();
    assertDbHealthy(dbPath, '2:head-upgrade');
    assertSchemaConverged(dbPath);
    console.log(`  2/4 forward upgrade -> HEAD converged, preserved base data, wrote ${headMsgId}`);

    // Stage 3: code-only rollback back to base on the HEAD-migrated DB, verify both markers, write marker C.
    const h3 = await startHub(baseTree, data, noWeb, '3:base-rollback');
    await assertSearchFinds(h3, 'compatbasealpha', baseMsgId, '3:base-rollback');
    await assertSearchFinds(h3, 'compatheadbeta', headMsgId, '3:base-rollback');
    const rollbackMsgId = await sendMarker(h3, conv.id, 'compatrollbackgamma');
    await h3.stop();
    assertDbHealthy(dbPath, '3:base-rollback');
    console.log(`  3/4 code-only rollback -> base booted cleanly, read both markers, wrote ${rollbackMsgId}`);

    // Stage 4: re-upgrade to HEAD, verify all three markers survive intact.
    const h4 = await startHub(root, data, noWeb, '4:head-reupgrade');
    await assertSearchFinds(h4, 'compatbasealpha', baseMsgId, '4:head-reupgrade');
    await assertSearchFinds(h4, 'compatheadbeta', headMsgId, '4:head-reupgrade');
    await assertSearchFinds(h4, 'compatrollbackgamma', rollbackMsgId, '4:head-reupgrade');
    await h4.stop();
    assertDbHealthy(dbPath, '4:head-reupgrade');
    console.log(`  4/4 re-upgrade -> HEAD verified all 3 markers (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  } finally {
    for (const proc of activeHubs) {
      proc.kill('SIGTERM');
      await proc.exited.catch(() => {});
    }
    git(['worktree', 'remove', '--force', baseTree]);
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
