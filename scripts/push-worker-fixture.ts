import type { NotificationPayload, ToWorker } from '../packages/web/src/worker/messages.ts';
import { compileWorker } from '../packages/web/build/worker.ts';

export const src = await compileWorker();

/** `showing`: the notifications already up, by tag and data; without it every tag has one, with no data. */
export function worker(opts: { canReply?: boolean; caches?: unknown; fetch?: (url: string, init: any) => Promise<Response>; showing?: { tag: string; data?: any }[]; indexedDB?: unknown; windows?: unknown[] } = {}) {
  const listeners: Record<string, (e: any) => void> = {};
  const shown: { title: string; o: any }[] = [];
  const closed: string[] = [];
  const fetched: { url: string; body: any; method: string }[] = [];
  const opened: string[] = [];
  const posted: unknown[] = [];
  const registration = {
    showNotification: async (title: string, o: any) => void shown.push({ title, o }),
    getNotifications: async ({ tag }: { tag: string }) =>
      opts.showing
        ? opts.showing.filter((n) => n.tag === tag).map((n) => ({ ...n, close: () => closed.push(`other:${tag}`) }))
        : [{ close: () => closed.push(`other:${tag}`) }],
  };
  const self: any = { indexedDB: opts.indexedDB, registration, addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] = fn), clients: { matchAll: async () => opts.windows ?? [], openWindow: async (u: string) => { opened.push(u); return { postMessage: (data: unknown) => posted.push(data) }; } } };
  const NotificationEvent: any = function () {};
  if (opts.canReply !== false) NotificationEvent.prototype.reply = null;
  const fetchStub = async (url: string, init: any) => {
    fetched.push({ url, body: init.body ? JSON.parse(init.body) : undefined, method: init.method });
    return (opts.fetch ?? (async () => Response.json({ ok: true })))(url, init);
  };
  // No waiting in a test: a timer runs at once (the "Noted" a mark leaves closes after one).
  new Function('self', 'fetch', 'NotificationEvent', 'caches', 'setTimeout', src)(self, fetchStub, NotificationEvent, opts.caches ?? {}, (fn: () => void) => fn());
  const run = async (type: string, e: any) => {
    let done: Promise<unknown> = Promise.resolve();
    listeners[type]({ ...e, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  const push = (d: unknown) => run('push', { data: { json: () => d } });
  const click = (data: unknown, action = '', reply: string | null | undefined = null) => run('notificationclick', { action, reply, notification: { tag: 'cnv_1', data, close: () => closed.push('it') } });
  const dismiss = (data: unknown) => run('notificationclose', { notification: { data } });
  const notify = (d: NotificationPayload) => run('message', { data: { t: 'notify', d } satisfies ToWorker });
  return { registration, shown, closed, fetched, opened, posted, push, click, dismiss, notify, run };
}
