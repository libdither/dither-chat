/**
 * Transport client for dither-accounts' manager (HTTP registration/grants + WebSocket events/RPC).
 *
 * Extracted from remote.ts so `RoutedSupervisor` composes a dedicated RPC client alongside a local
 * `Supervisor` instead of mixing credential persistence, 401 re-registration, reconnect timers,
 * and raw RPC framing with supervisor routing logic.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jobFailed } from './errors.ts';

/** What the hub reads of dither-accounts' AccountsClient account view. */
export interface AccountView {
  id: string;
  kind: string;
  label: string;
  interfaces: string[];
  running: boolean;
  online: boolean;
  enabled: boolean;
  grants: Record<string, 'read' | 'write' | 'manage'>;
  dryRun: boolean;
  /** Why the manager is not running it. (Optional: managers before these fields did not say.) */
  error?: string | null;
  /** This hub may run it (start, stop, its log, its live view). */
  manages?: boolean;
  liveView?: boolean;
  /** Who made it: this hub, another app, the manager's page, or an import from this hub's data. */
  origin?: 'self' | 'app' | 'page' | 'import';
}

/** What the manager says of this app (AppInfo), as much as access checks read. */
export interface AppSelf {
  grants?: { interface: string; kinds: string[] | null }[];
  requests?: { interface: string; kinds?: string[] | null; accounts?: '*' | string[]; state?: string }[];
}

interface AccountsClientInstance {
  accounts: AccountView[];
  connected: boolean;
  callRaw(account: string, op: string, input?: Record<string, unknown>, timeoutMs?: number, o?: { trace?: string }): Promise<unknown>;
  admin(action: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  liveViewUrl(account: string): string;
  close(): void;
}

export interface ClientModule {
  AccountsClient: new (opts: {
    url: string;
    app: string;
    token: string;
    onAccounts?: (a: AccountView[]) => void;
    onEvents?: (account: string, events: { t: string; [k: string]: unknown }[]) => void;
    onGap?: (account: string, dropped: number) => void;
    onConnection?: (connected: boolean) => void;
  }) => AccountsClientInstance;
  register(url: string, req: unknown): Promise<{ app: string; token: string }>;
  self(url: string, app: string, token: string): Promise<unknown>;
  /** Missing from managers before it: then the hub does not ask for kinds added since it registered. */
  requestAccess?(url: string, app: string, token: string, requests: unknown[]): Promise<unknown>;
}

interface SavedCredentials {
  app: string;
  token: string;
  url: string;
  /** The accounts the manager ran last time, so a hub that starts while the manager is down does not run them too. */
  remote?: string[];
}

interface ManagerRpcOpts {
  /** The manager base URL: e.g. http://127.0.0.1:8486 */
  url: string;
  /** Where accounts-app.json is kept (the hub's data dir). */
  dataDir: string;
  repoRoot: string;
}

interface ManagerConnectHandlers {
  registration: unknown;
  /** Fallback AppSelf shape synthesized right after fresh registration. */
  initialInfo: AppSelf;
  /** Called when credentials already exist and are accepted by the manager (to request newly added scopes). */
  onKnownApp?: (info: AppSelf, requestAccess: (requests: unknown[]) => Promise<void>) => Promise<AppSelf>;
  /** Called right after self/register resolves and before opening the live WebSocket. */
  onReady?: (info: AppSelf | null) => void;
  onAccounts: (list: AccountView[]) => void;
  onEvents: (account: string, events: { t: string; [k: string]: unknown }[]) => void;
  onGap: (account: string, dropped: number) => void;
  onConnection: (connected: boolean) => void;
}

export class ManagerRpcClient {
  private client: AccountsClientInstance | null = null;
  private mod: ClientModule | null = null;
  private saved: SavedCredentials | null = null;
  private retryTimer: Timer | null = null;
  private closed = false;

  constructor(private readonly opts: ManagerRpcOpts) {
    const p = this.savedPath();
    if (existsSync(p)) {
      try {
        this.saved = JSON.parse(readFileSync(p, 'utf8')) as SavedCredentials;
      } catch {}
    }
  }

  get url(): string {
    return this.opts.url;
  }

  get connected(): boolean {
    return !!this.client?.connected;
  }

  get hasClient(): boolean {
    return !!this.client;
  }

  get savedRemote(): readonly string[] {
    return this.saved?.remote ?? [];
  }

  private savedPath(): string {
    return join(this.opts.dataDir, 'accounts-app.json');
  }

  private save(): void {
    if (!this.saved) return;
    const p = this.savedPath();
    writeFileSync(p, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
    chmodSync(p, 0o600);
  }

  saveRemoteIds(ids: string[]): void {
    if (!this.saved) return;
    this.saved.remote = ids;
    this.save();
  }

  /** Connect now if the manager answers; else keep trying in the background until closed. */
  async connectOrRetry(handlers: ManagerConnectHandlers, retryMs = 30_000): Promise<void> {
    if (this.closed) return;
    try {
      await this.connect(handlers);
    } catch (e) {
      if (this.closed) return;
      console.error(`dither-accounts at ${this.opts.url} is not reachable (${(e as Error)?.message ?? e}); trying again in ${Math.round(retryMs / 1000)} s`);
      jobFailed('dither-accounts: connect', e);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.connectOrRetry(handlers, retryMs);
      }, retryMs);
    }
  }

  /** Load client module, validate saved token (re-registering on 401), then open the live connection. */
  async connect(handlers: ManagerConnectHandlers): Promise<void> {
    const mod = (await import(process.env.DITHER_ACCOUNTS_CLIENT ?? resolve(this.opts.repoRoot, '../dither-accounts/packages/client/src/index.ts'))) as ClientModule;
    this.mod = mod;
    const url = this.opts.url;
    let info: AppSelf | null = null;
    const known =
      this.saved && this.saved.url === url
        ? await mod.self(url, this.saved.app, this.saved.token).then(
            (x) => ((info = x as AppSelf), true),
            (e) => !/\b401\b/.test(String(e)),
          )
        : false;

    if (known && info && handlers.onKnownApp && mod.requestAccess) {
      const app = this.saved!.app;
      const token = this.saved!.token;
      const reqAccess = mod.requestAccess;
      info = await handlers.onKnownApp(info, async (requests) => {
        await reqAccess(url, app, token, requests);
      });
    }

    if (!known) {
      const reg = await mod.register(url, handlers.registration);
      info = handlers.initialInfo;
      this.saved = { app: reg.app, token: reg.token, url, remote: [] };
      this.save();
      console.log(`dither-accounts: registered as ${reg.app}; approve its requests on the manager's page`);
    }

    handlers.onReady?.(info);

    this.client = new mod.AccountsClient({
      url,
      app: this.saved!.app,
      token: this.saved!.token,
      onAccounts: handlers.onAccounts,
      onEvents: handlers.onEvents,
      onGap: handlers.onGap,
      onConnection: handlers.onConnection,
    });
  }

  async self(): Promise<AppSelf | null> {
    if (!this.mod || !this.saved) return null;
    return (await this.mod.self(this.opts.url, this.saved.app, this.saved.token).catch(() => null)) as AppSelf | null;
  }

  async requestAccess(requests: unknown[], opts?: { status?: number }): Promise<void> {
    if (!this.mod?.requestAccess || !this.saved) {
      const err = new Error('dither-accounts is not reachable');
      throw opts?.status ? Object.assign(err, { status: opts.status }) : err;
    }
    await this.mod.requestAccess(this.opts.url, this.saved.app, this.saved.token, requests);
  }

  callRaw(account: string, op: string, input?: Record<string, unknown>, timeoutMs?: number, o?: { trace?: string }): Promise<unknown> {
    if (!this.client) return Promise.reject(Object.assign(new Error('dither-accounts is not reachable'), { code: 'offline' }));
    return this.client.callRaw(account, op, input, timeoutMs, o);
  }

  admin<T = unknown>(action: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!this.client) return Promise.reject(new Error('dither-accounts is not reachable'));
    return this.client.admin(action, timeoutMs) as Promise<T>;
  }

  liveViewUrl(account: string): string | null {
    return this.client ? this.client.liveViewUrl(account) : null;
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.client?.close();
    this.client = null;
  }
}
