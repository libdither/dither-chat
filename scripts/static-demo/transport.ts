import type { DemoStore } from './store.ts';

/** Route live frames to just this window's sockets. */
export function installSockets() {
  const RealWebSocket = window.WebSocket;
  const liveSockets = new Set<FakeWebSocket>();

  class FakeWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    readonly protocol: string;
    readonly extensions = '';
    readonly bufferedAmount = 0;
    binaryType: BinaryType = 'blob';
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    private readonly isLive: boolean;

    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      this.url = String(url);
      const list = Array.isArray(protocols) ? protocols : protocols ? [protocols] : [];
      // Never return 'dither-resume' so the client always runs a clean bootstrap over the baked data.
      this.protocol = list.find((p) => p !== 'dither-resume') ?? '';
      let pathname = '';
      try {
        pathname = new URL(this.url, location.href).pathname;
      } catch {}
      this.isLive = pathname === '/api/live';
      if (this.isLive) liveSockets.add(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        const ev = new Event('open');
        this.onopen?.(ev);
        this.dispatchEvent(ev);
      });
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState !== 1) return;
      if (data === 'ping') {
        queueMicrotask(() => this._receive('pong'));
        return;
      }
      // Accept watching frames and any other JSON payloads silently.
    }

    close(code = 1000, reason = ''): void {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      liveSockets.delete(this);
      queueMicrotask(() => {
        const ev = new CloseEvent('close', { code, reason, wasClean: true });
        this.onclose?.(ev);
        this.dispatchEvent(ev);
      });
    }

    _receive(data: string): void {
      if (this.readyState !== 1) return;
      const ev = new MessageEvent('message', { data });
      this.onmessage?.(ev);
      this.dispatchEvent(ev);
    }
  }

  function isInterceptedSocket(url: string | URL): boolean {
    try {
      const u = new URL(String(url), location.href);
      return u.pathname === '/api/live' || u.pathname === '/api/call' || u.pathname === '/api/demo/callroom' || /^\/api\/(call|liveview)\//.test(u.pathname);
    } catch {
      return false;
    }
  }

  const PatchedWebSocket = function (this: any, url: string | URL, protocols?: string | string[]) {
    if (isInterceptedSocket(url)) return new FakeWebSocket(url, protocols);
    return protocols !== undefined ? new RealWebSocket(url, protocols) : new RealWebSocket(url);
  } as unknown as typeof WebSocket;
  Object.assign(PatchedWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, prototype: RealWebSocket.prototype });
  window.WebSocket = PatchedWebSocket;

  return (payload: string) => {
    for (const sock of liveSockets) {
      if (sock.readyState === 1) sock._receive(payload);
    }
  };
}

export function installUploads({ uploads, uploadView, handleUploadStart }: DemoStore) {
  // Patch XMLHttpRequest for `/api/uploads/*` (upload.ts uses XHR for chunked uploads).
  const RealXHR = window.XMLHttpRequest;
  class DemoXHR extends RealXHR {
    private _demoMethod = 'GET';
    private _demoUrl = '';
    private _demoIntercept = false;
    private _demoStatus = 0;
    private _demoReadyState = 0;
    private _demoResponse = '';
    private _demoUpload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };

    override get status() {
      return this._demoIntercept ? this._demoStatus : super.status;
    }
    override get readyState() {
      return this._demoIntercept ? this._demoReadyState : super.readyState;
    }
    override get responseText() {
      return this._demoIntercept ? this._demoResponse : super.responseText;
    }
    override get response() {
      return this._demoIntercept ? this._demoResponse : super.response;
    }
    override get upload(): XMLHttpRequestUpload {
      return this._demoIntercept ? (this._demoUpload as unknown as XMLHttpRequestUpload) : super.upload;
    }

    override open(method: string, url: string | URL, async = true, username?: string | null, password?: string | null): void {
      const u = new URL(String(url), location.href);
      if (u.pathname.startsWith('/api/uploads')) {
        this._demoIntercept = true;
        this._demoMethod = method.toUpperCase();
        this._demoUrl = u.pathname + u.search;
        this._demoReadyState = 1;
        return;
      }
      this._demoIntercept = false;
      super.open(method, url, async, username ?? null, password ?? null);
    }

    override setRequestHeader(name: string, value: string): void {
      if (this._demoIntercept) return;
      super.setRequestHeader(name, value);
    }

    override abort(): void {
      if (!this._demoIntercept) return super.abort();
      this._demoReadyState = 4;
      this._demoStatus = 0;
      const ev = new ProgressEvent('abort');
      this.onabort?.(ev);
      this.onloadend?.(ev);
    }

    override send(body?: Document | XMLHttpRequestBodyInit | null): void {
      if (!this._demoIntercept) return super.send(body);
      const u = new URL(this._demoUrl, location.href);
      const path = u.pathname;
      const method = this._demoMethod;
      queueMicrotask(async () => {
        try {
          let status = 200;
          let json: unknown = { ok: true };
          let m: RegExpMatchArray | null;
          if (path === '/api/uploads/start' && method === 'POST') {
            const parsed = typeof body === 'string' ? JSON.parse(body) : {};
            json = uploadView(handleUploadStart(parsed));
          } else if ((m = path.match(/^\/api\/uploads\/([0-9a-f]{24})$/))) {
            const up = uploads.get(m[1]);
            if (method === 'GET') {
              if (!up) {
                status = 404;
                json = { error: 'no such upload' };
              } else json = uploadView(up);
            } else if (method === 'PUT') {
              if (!up) {
                status = 404;
                json = { error: 'no such upload' };
              } else {
                const blob = body instanceof Blob ? body : new Blob(body ? [body as BlobPart] : []);
                up.chunks.push(blob);
                up.received = Math.min(up.size || up.received + blob.size, up.received + blob.size);
                this._demoUpload.onprogress?.(new ProgressEvent('progress', { loaded: up.received, total: up.size, lengthComputable: true }));
                json = uploadView(up);
              }
            } else if (method === 'DELETE') {
              uploads.delete(m[1]);
              json = { ok: true };
            }
          } else {
            status = 501;
            json = { error: 'Not available in static demo' };
          }
          this._demoStatus = status;
          this._demoReadyState = 4;
          this._demoResponse = JSON.stringify(json);
          const loadEv = new ProgressEvent('load');
          this.onload?.(loadEv);
          this.onloadend?.(new ProgressEvent('loadend'));
        } catch {
          this._demoStatus = 500;
          this._demoReadyState = 4;
          this._demoResponse = JSON.stringify({ error: 'upload failed' });
          this.onerror?.(new ProgressEvent('error'));
          this.onloadend?.(new ProgressEvent('loadend'));
        }
      });
    }
  }
  window.XMLHttpRequest = DemoXHR;
}
