/**
 * Shared demo-hub harness for verification scripts (scripts/verify-*.ts):
 * - Strips stray DITHER_* environment variables so a live hub's env never leaks into demo runs
 *   (unless DITHER_TEST_KEEP_ENV=1, matching scripts/test-env.ts), defaulting DITHER_DEMO_CHATTER=0
 *   and DITHER_CALENDAR_URL=off unless overridden.
 * - Supports --web <dir> and DITHER_WEB_DIST, reusing prebuilt packages/web/dist when present
 *   and building packages/web only when requested or missing.
 * - Allocates a free loopback port and a temporary data directory under os.tmpdir(), guaranteeing
 *   subprocess termination and temporary directory removal on stop(), exit, SIGINT, and SIGTERM.
 * - Provides an until(fn, opts) polling helper with clear elapsed-time and diagnostic error messages.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO = resolve(import.meta.dir, '..');
export const DEFAULT_WEB_DIST = join(REPO, 'packages/web/dist');

/** Machine-level tool/checkout paths preserved across env stripping (mirrors scripts/test-env.ts). */
const KEEP_DITHER_ENV = new Set(['DITHER_CHROMIUM', 'DITHER_DAVE_DIR', 'DITHER_ACCOUNTS_REPO', 'DITHER_JXL_DIR', 'DITHER_TEST_KEEP_ENV']);

export interface UntilOptions {
  /** Human-readable description of what we are waiting for, included in timeout errors. */
  what?: string;
  /** Maximum wait time in milliseconds (default: 30_000). */
  timeoutMs?: number;
  /** Poll interval in milliseconds (default: 100). */
  intervalMs?: number;
  /** Optional diagnostic callback evaluated on timeout and included in the error message. */
  describe?: () => unknown | Promise<unknown>;
}

/**
 * Poll `fn` until it returns a truthy value, throwing a descriptive Error on timeout.
 * Accepts either an options object or a short `what` string.
 */
export async function until<T>(
  fn: () => T | Promise<T>,
  opts: UntilOptions | string = {},
): Promise<Exclude<T, null | undefined | false | 0 | ''>> {
  const o = typeof opts === 'string' ? { what: opts } : opts;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const intervalMs = o.intervalMs ?? 100;
  const what = o.what ?? 'condition';
  const started = Date.now();
  const end = started + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value as Exclude<T, null | undefined | false | 0 | ''>;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= end) {
      const elapsed = Date.now() - started;
      const parts = [`timed out after ${elapsed}ms waiting for ${what}`];
      if (lastError !== undefined) {
        parts.push(`last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      }
      if (o.describe) {
        const seen = await Promise.resolve()
          .then(o.describe)
          .then((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
          .catch((e) => `describe failed: ${String(e)}`);
        parts.push(`saw: ${seen}`);
      }
      throw new Error(parts.join('; '));
    }
    await Bun.sleep(intervalMs);
  }
}

/** Allocate an unused loopback TCP port from the OS. */
export function freePort(): number {
  const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = s;
  s.stop(true);
  return port;
}

/**
 * Build a clean environment for a child hub process: strips stray DITHER_* variables from
 * process.env (keeping only machine tool paths, or keeping all when DITHER_TEST_KEEP_ENV=1),
 * defaults DITHER_CALENDAR_URL=off and DITHER_DEMO_CHATTER=0, and applies any explicit overrides
 * (undefined removes a key).
 */
export function cleanDemoEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const keepAll = process.env.DITHER_TEST_KEEP_ENV === '1';
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!keepAll && k.startsWith('DITHER_') && !KEEP_DITHER_ENV.has(k)) continue;
    env[k] = v;
  }
  env.DITHER_CALENDAR_URL ??= 'off';
  env.DITHER_DEMO_CHATTER ??= '0';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** Extract `--web <dir>` or `--web=<dir>` from a CLI argv slice, or null if absent. */
export function parseWebArg(argv: readonly string[] = process.argv.slice(2)): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--web' && argv[i + 1]) return resolve(argv[i + 1]);
    if (a.startsWith('--web=')) return resolve(a.slice('--web='.length));
  }
  return null;
}

/** Build packages/web into `outDir` (defaulting to packages/web/dist) via vite. */
export async function buildWebDist(outDir = DEFAULT_WEB_DIST, opts: { minify?: boolean } = {}): Promise<string> {
  const dir = resolve(outDir);
  const args = ['bunx', '--bun', 'vite', 'build', '--outDir', dir, '--emptyOutDir'];
  if (opts.minify === false) args.push('--minify', 'false');
  const proc = Bun.spawn(args, { cwd: join(REPO, 'packages/web'), stdout: 'ignore', stderr: 'pipe' });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`web build failed (exit ${code}):\n${stderr}`);
  return dir;
}

export interface ResolveWebOptions {
  /** Explicit web directory (highest precedence). */
  web?: string | null;
  /** CLI argv to scan for `--web <dir>` (default: process.argv.slice(2)). Pass [] to skip. */
  argv?: readonly string[];
  /** When to build packages/web: 'if-missing' (default), 'always' (unless web/CLI/env given), or false. */
  build?: 'if-missing' | 'always' | false;
  /** Output directory when building (default: packages/web/dist). */
  outDir?: string;
  /** Pass `--minify false` when building. */
  minify?: boolean;
}

/**
 * Resolve the web build directory: explicit option > `--web <dir>` > `DITHER_WEB_DIST` >
 * existing `packages/web/dist`, building only when missing (default) or explicitly requested.
 */
export async function resolveWebDist(opts: ResolveWebOptions = {}): Promise<string> {
  const explicit = opts.web || parseWebArg(opts.argv) || (process.env.DITHER_WEB_DIST ? resolve(process.env.DITHER_WEB_DIST) : null);
  if (explicit) return resolve(explicit);
  const mode = opts.build ?? 'if-missing';
  if (mode === 'always') return buildWebDist(opts.outDir ?? DEFAULT_WEB_DIST, { minify: opts.minify });
  if (existsSync(join(DEFAULT_WEB_DIST, 'index.html'))) return DEFAULT_WEB_DIST;
  if (mode === 'if-missing') return buildWebDist(opts.outDir ?? DEFAULT_WEB_DIST, { minify: opts.minify });
  return DEFAULT_WEB_DIST;
}

// ------------------------------------------------------------------ process & temp-dir lifecycle

interface ActiveCleanup {
  cleanupSync(): void;
  cleanupAsync(): Promise<void>;
}
const activeCleanups = new Set<ActiveCleanup>();
let signalsInstalled = false;
let shuttingDown = false;

function installSignalHandlers(): void {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const runAllSync = () => {
    for (const c of [...activeCleanups]) {
      try {
        c.cleanupSync();
      } catch {}
    }
  };
  const onSignal = (code: number) => {
    if (shuttingDown) {
      runAllSync();
      process.exit(code);
    }
    shuttingDown = true;
    void Promise.allSettled([...activeCleanups].map((c) => c.cleanupAsync())).finally(() => {
      runAllSync();
      process.exit(code);
    });
  };
  process.on('exit', runAllSync);
  process.on('SIGINT', () => onSignal(130));
  process.on('SIGTERM', () => onSignal(143));
}

export interface DemoHubOptions {
  /** Prefix for the temp directory created under os.tmpdir() (default: 'dither-demo-hub-'). */
  prefix?: string;
  /** Use an existing or caller-chosen data directory instead of creating one under workDir. */
  dataDir?: string;
  /** Use an existing or caller-chosen work directory instead of creating one via mkdtempSync. */
  workDir?: string;
  /** Keep created temp directories on cleanup (default: false). */
  keep?: boolean;
  /** Explicit loopback port (default: allocate a free port). */
  port?: number;
  /** Explicit web dist directory (overrides `--web` and `DITHER_WEB_DIST`). */
  web?: string | null;
  /** CLI argv to scan for `--web <dir>` (default: process.argv.slice(2)). Pass [] to skip. */
  argv?: readonly string[];
  /** When to build packages/web: 'if-missing' (default), 'always', or false. */
  buildWeb?: 'if-missing' | 'always' | false;
  /** Output dir for an automatic web build (default: packages/web/dist, or `<workDir>/web` if buildWeb==='always'). */
  webOutDir?: string;
  /** Pass `--demo` to packages/hub/src/main.ts (default: true). */
  demo?: boolean;
  /** Additional CLI arguments passed to packages/hub/src/main.ts. */
  extraArgs?: string[];
  /** Bun preload for a demo-only clock fixture. */
  preload?: string;
  /** Environment overrides merged onto cleanDemoEnv(). */
  env?: Record<string, string | undefined>;
  /** Hook run after dataDir/workDir are created and before the first hub spawn (e.g. prepareLogin, seedWorld). */
  beforeStart?: (ctx: { dataDir: string; workDir: string; port: number; url: string; webDir: string }) => void | Promise<void>;
  /** Health-check timeout in ms (default: 60_000). */
  readyTimeoutMs?: number;
  /** Health-check path (default: '/api/health'). */
  readyPath?: string;
  /** Hub stdout mode (default: 'ignore'). Ignored when `logFile` is set. */
  stdout?: 'ignore' | 'inherit' | 'pipe' | number;
  /** Hub stderr mode (default: 'inherit'). Ignored when `logFile` is set. */
  stderr?: 'ignore' | 'inherit' | 'pipe' | number;
  /** Optional path to append both hub stdout and stderr to. */
  logFile?: string;
}

export interface DemoHub {
  readonly url: string;
  readonly port: number;
  readonly dataDir: string;
  readonly workDir: string;
  readonly webDir: string;
  readonly proc: ReturnType<typeof Bun.spawn> | null;
  readonly pid: number | undefined;
  /** Kill the running hub subprocess without removing temp directories (so restart() can reuse them). */
  kill(signal?: NodeJS.Signals | number): Promise<void>;
  /** Start or restart the hub subprocess on the same port and dataDir, optionally changing webDir or env. */
  restart(opts?: { web?: string; env?: Record<string, string | undefined>; readyTimeoutMs?: number }): Promise<void>;
  /** Stop the hub subprocess and remove owned temp directories (idempotent). */
  stop(): Promise<void>;
  /** Fetch a JSON endpoint on this hub, throwing on non-2xx responses. */
  json<T = any>(path: string, init?: RequestInit): Promise<T>;
}

/**
 * Start a hub subprocess against a fresh temp data dir and free loopback port, wait for it to
 * answer on `/api/health`, and guarantee subprocess + temp dir cleanup via stop(), exit, and signals.
 */
export async function startDemoHub(opts: DemoHubOptions = {}): Promise<DemoHub> {
  installSignalHandlers();

  const prefix = opts.prefix ?? 'dither-demo-hub-';
  const ownedWork = !opts.workDir && !opts.dataDir;
  const workDir = opts.workDir ? resolve(opts.workDir) : opts.dataDir ? resolve(opts.dataDir) : mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(workDir, { recursive: true });
  const dataDir = opts.dataDir ? resolve(opts.dataDir) : opts.workDir ? join(workDir, 'data') : workDir;
  mkdirSync(dataDir, { recursive: true });

  const port = opts.port || freePort();
  const url = `http://127.0.0.1:${port}`;
  const demo = opts.demo ?? true;
  const readyPath = opts.readyPath ?? '/api/health';
  const defaultReadyMs = opts.readyTimeoutMs ?? 60_000;
  const keep = opts.keep ?? false;

  let currentProc: ReturnType<typeof Bun.spawn> | null = null;
  let currentWebDir = '';
  let currentEnv: Record<string, string | undefined> = { ...(opts.env ?? {}) };
  let logFd: number | null = null;
  let cleaned = false;

  const closeLog = () => {
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {}
      logFd = null;
    }
  };

  const cleanupSync = () => {
    if (cleaned) return;
    cleaned = true;
    activeCleanups.delete(cleaner);
    try {
      currentProc?.kill('SIGKILL');
    } catch {}
    currentProc = null;
    closeLog();
    if (ownedWork && !keep) {
      rmSync(workDir, { recursive: true, force: true });
    }
  };
  const terminate = async (proc: ReturnType<typeof Bun.spawn>, signal: NodeJS.Signals | number = 'SIGTERM') => {
    try {
      proc.kill(signal);
    } catch {}
    if (signal !== 'SIGKILL' && signal !== 9) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          proc.exited.catch(() => {}),
          new Promise<void>((r) => {
            timer = setTimeout(r, 3000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }
    }
    await proc.exited.catch(() => {});
  };

  const cleanupAsync = async () => {
    if (cleaned) return;
    const proc = currentProc as ReturnType<typeof Bun.spawn> | null;
    currentProc = null;
    if (proc) await terminate(proc, 'SIGTERM');
    cleanupSync();
  };
  const cleaner: ActiveCleanup = { cleanupSync, cleanupAsync };
  activeCleanups.add(cleaner);

  const spawnAndWait = async (webDir: string, envOverrides: Record<string, string | undefined>, readyTimeoutMs: number) => {
    const cli = ['bun'];
    if (opts.preload) cli.push('--preload', opts.preload);
    cli.push(join(REPO, 'packages/hub/src/main.ts'));
    if (demo) cli.push('--demo');
    cli.push('--data', dataDir, '--port', String(port), '--host', '127.0.0.1', '--web', webDir);
    if (opts.extraArgs?.length) cli.push(...opts.extraArgs);

    closeLog();
    let stdout: 'ignore' | 'inherit' | 'pipe' | number = opts.stdout ?? 'ignore';
    let stderr: 'ignore' | 'inherit' | 'pipe' | number = opts.stderr ?? 'inherit';
    if (opts.logFile) {
      logFd = openSync(opts.logFile, 'a');
      stdout = logFd;
      stderr = logFd;
    }

    const proc = Bun.spawn(cli, {
      cwd: REPO,
      env: cleanDemoEnv(envOverrides),
      stdout,
      stderr,
    });
    currentProc = proc;
    currentWebDir = webDir;

    const ready = await until(
      async () => {
        if (proc.exitCode !== null) return { exited: proc.exitCode };
        const r = await Promise.race([
          fetch(`${url}${readyPath}`, { signal: AbortSignal.timeout(2000) }).catch(() => null),
          proc.exited.then((code) => ({ exited: code }) as const),
        ]);
        if (r && 'exited' in r) return r;
        if (!r?.ok) return false;
        if (proc.exitCode !== null) return { exited: proc.exitCode };
        return { exited: null };
      },
      {
        what: `hub at ${url}${readyPath} to answer`,
        timeoutMs: readyTimeoutMs,
        intervalMs: 100,
      },
    );
    if (ready.exited !== null || proc.exitCode !== null) {
      throw new Error(`hub at ${url} exited early with code ${ready.exited ?? proc.exitCode}`);
    }
  };

  try {
    const webDir = await resolveWebDist({
      web: opts.web,
      argv: opts.argv,
      build: opts.buildWeb ?? 'if-missing',
      outDir: opts.webOutDir ?? (opts.buildWeb === 'always' ? join(workDir, 'web') : DEFAULT_WEB_DIST),
    });
    currentWebDir = webDir;
    if (opts.beforeStart) {
      await opts.beforeStart({ dataDir, workDir, port, url, webDir });
    }
    await spawnAndWait(webDir, currentEnv, defaultReadyMs);
  } catch (err) {
    // Wait for any partially-spawned hub to exit before removing temp dir so SQLite/traces don't race rmSync.
    const proc = currentProc as ReturnType<typeof Bun.spawn> | null;
    currentProc = null;
    if (proc) await terminate(proc, 'SIGTERM');
    cleanupSync();
    throw err;
  }

  const kill = async (signal: NodeJS.Signals | number = 'SIGTERM') => {
    const proc = currentProc;
    currentProc = null;
    if (!proc) return;
    await terminate(proc, signal);
  };

  const restart = async (rOpts: { web?: string; env?: Record<string, string | undefined>; readyTimeoutMs?: number } = {}) => {
    await kill();
    const nextWeb = rOpts.web ? resolve(rOpts.web) : currentWebDir;
    const nextEnv = rOpts.env ? { ...currentEnv, ...rOpts.env } : currentEnv;
    currentEnv = nextEnv;
    await spawnAndWait(nextWeb, nextEnv, rOpts.readyTimeoutMs ?? defaultReadyMs);
  };

  const stop = async () => {
    await kill();
    cleanupSync();
  };

  const json = async <T = any>(path: string, init?: RequestInit): Promise<T> => {
    const r = await fetch(`${url}${path}`, init);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json() as Promise<T>;
  };

  return {
    url,
    port,
    dataDir,
    workDir,
    get webDir() {
      return currentWebDir;
    },
    get proc() {
      return currentProc;
    },
    get pid() {
      return currentProc?.pid;
    },
    kill,
    restart,
    stop,
    json,
  };
}
