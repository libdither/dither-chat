/**
 * Minimal in-process dither-accounts client implementation for hub unit tests (remote-unit.test.ts).
 * Loaded via DITHER_ACCOUNTS_CLIENT so RoutedSupervisor tests run over real HTTP + WebSocket against
 * a local port-0 mock manager with zero external ../dither-accounts checkout.
 */
import type { ClientModule } from '../../src/remote.ts';

export type ClientEvent =
  | { t: 'connection'; connected: boolean }
  | { t: 'accounts'; accounts: MockAccountView[] }
  | { t: 'events'; account: string; count: number }
  | { t: 'gap'; account: string; dropped: number };

const clientWaiters: { pred: (e: ClientEvent) => boolean; resolve: (e: ClientEvent) => void }[] = [];

function emitClientEvent(e: ClientEvent) {
  for (let i = clientWaiters.length - 1; i >= 0; i--) {
    if (clientWaiters[i]!.pred(e)) {
      const w = clientWaiters.splice(i, 1)[0]!;
      w.resolve(e);
    }
  }
}

export function waitClientEvent(pred: (e: ClientEvent) => boolean): Promise<ClientEvent> {
  return new Promise((resolve) => clientWaiters.push({ pred, resolve }));
}

export function clearClientWaiters() {
  clientWaiters.length = 0;
}

export interface MockAccountView {
  id: string;
  kind: string;
  label: string;
  interfaces: string[];
  running: boolean;
  online: boolean;
  enabled: boolean;
  grants: Record<string, 'read' | 'write' | 'manage'>;
  dryRun: boolean;
  error?: string | null;
  manages?: boolean;
  liveView?: boolean;
  origin?: 'self' | 'app' | 'page' | 'import';
}

interface ClientOpts {
  url: string;
  app: string;
  token: string;
  onAccounts?: (a: MockAccountView[]) => void;
  onEvents?: (account: string, events: { t: string; [k: string]: unknown }[]) => void;
  onGap?: (account: string, dropped: number) => void;
  onConnection?: (connected: boolean) => void;
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const text = await r.text();
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}: ${text}`);
    (err as { status?: number }).status = r.status;
    throw err;
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export async function register(url: string, body: unknown): Promise<{ app: string; token: string }> {
  return reqJson(`${url}/api/apps/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function self(url: string, app: string, token: string): Promise<unknown> {
  return reqJson(`${url}/api/apps/${encodeURIComponent(app)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

export async function requestAccess(url: string, app: string, token: string, requests: unknown[]): Promise<unknown> {
  return reqJson(`${url}/api/apps/${encodeURIComponent(app)}/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ requests }),
  });
}

export class AccountsClient {
  accounts: MockAccountView[] = [];
  connected = false;
  private ws: WebSocket | null = null;
  private closed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private opts: ClientOpts) {
    this.open();
  }

  private open() {
    if (this.closed) return;
    const wsUrl = `${this.opts.url.replace(/^http/, 'ws')}/api/apps/${encodeURIComponent(this.opts.app)}/ws?token=${encodeURIComponent(this.opts.token)}`;
    const sock = new WebSocket(wsUrl);
    this.ws = sock;
    sock.onopen = () => {
      if (this.ws !== sock || this.closed) return;
      this.connected = true;
      this.opts.onConnection?.(true);
      emitClientEvent({ t: 'connection', connected: true });
    };
    sock.onmessage = (e) => {
      if (this.ws !== sock || this.closed) return;
      const msg = JSON.parse(String(e.data)) as
        | { t: 'accounts'; accounts: MockAccountView[] }
        | { t: 'events'; account: string; events: { t: string; [k: string]: unknown }[] }
        | { t: 'gap'; account: string; dropped: number };
      if (msg.t === 'accounts') {
        this.accounts = msg.accounts;
        this.opts.onAccounts?.(msg.accounts);
        emitClientEvent({ t: 'accounts', accounts: msg.accounts });
      } else if (msg.t === 'events') {
        this.opts.onEvents?.(msg.account, msg.events);
        emitClientEvent({ t: 'events', account: msg.account, count: msg.events.length });
      } else if (msg.t === 'gap') {
        this.opts.onGap?.(msg.account, msg.dropped);
        emitClientEvent({ t: 'gap', account: msg.account, dropped: msg.dropped });
      }
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      const was = this.connected;
      this.connected = false;
      if (was) {
        this.opts.onConnection?.(false);
        emitClientEvent({ t: 'connection', connected: false });
      }
      if (!this.closed) {
        this.retryTimer = setTimeout(() => this.open(), 10);
      }
    };
    sock.onerror = () => {};
  }

  async callRaw(account: string, op: string, input: Record<string, unknown> = {}, timeoutMs = 30_000, o?: { trace?: string }): Promise<unknown> {
    return reqJson(`${this.opts.url}/api/apps/${encodeURIComponent(this.opts.app)}/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.opts.token}`,
        ...(o?.trace ? { traceparent: o.trace } : {}),
      },
      body: JSON.stringify({ account, op, input }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async admin(action: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    return reqJson(`${this.opts.url}/api/apps/${encodeURIComponent(this.opts.app)}/admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.token}` },
      body: JSON.stringify(action),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  liveViewUrl(account: string): string {
    return `${this.opts.url.replace(/^http/, 'ws')}/api/accounts/${encodeURIComponent(account)}/live?token=${encodeURIComponent(this.opts.token)}`;
  }

  close() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.connected = false;
    const sock = this.ws;
    this.ws = null;
    try {
      sock?.close();
    } catch {}
  }
}

void ({ AccountsClient, register, self, requestAccess } satisfies ClientModule);
