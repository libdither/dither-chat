/**
 * The account's own client as something you look at (docs/surfaces.md): which apps run in a conversation and the one
 * a client of yours has open (the `activities` client event, GET /api/surfaces after each bootstrap), a conversation
 * or a message shown in the network's own app, and which client's screen is open over the page (ui/Surface.tsx).
 */
import { signal } from '@preact/signals';
import { askConfirm } from './confirm.ts';
import type * as P from '@dither-chat/protocol';
import { api } from './api.ts';
import { netName } from './model/identity.ts';
import { db, eventHooks, freshHooks, toast } from './state.ts';

/** The apps running in a conversation, by conversation id. Only conversations with one. */
export const activities = signal<Map<string, P.ActivityChannelView>>(new Map());
/** The app each account's own client has open, by account id. */
export const surfaces = signal<Map<string, P.ActivitySurfaceView>>(new Map());
/** The client open over the page: its whole screen, or only the app it is in. */
export const surfaceShown = signal<{ accountId: string; mode: 'screen' | 'app' } | null>(null);

type ActivitiesEvent = Extract<P.ClientEvent, { t: 'activities' }>;

function applyActivities(ev: Pick<ActivitiesEvent, 'channels' | 'surfaces'>) {
  if (ev.channels.length) {
    const next = new Map(activities.value);
    for (const c of ev.channels) {
      if (c.activities.length) next.set(c.conversationId, c);
      else next.delete(c.conversationId);
    }
    activities.value = next;
  }
  if (ev.surfaces.length) {
    const next = new Map(surfaces.value);
    for (const s of ev.surfaces) {
      if ('gone' in s) next.delete(s.accountId);
      else next.set(s.accountId, s);
    }
    surfaces.value = next;
  }
}

/** After a bootstrap: what runs where now. A hub from before this answers 404: nothing. */
async function loadActivities() {
  const v = await api<P.ActivitiesView>('/api/surfaces').catch(() => null);
  if (!v) return;
  activities.value = new Map();
  surfaces.value = new Map();
  applyActivities(v);
}

eventHooks.add((ev) => {
  if (ev.t === 'activities') applyActivities(ev);
});
freshHooks.add(() => void loadActivities());

const accountsOf = (conversationId: string): P.AccountView[] =>
  (db.conversations.get(conversationId)?.vantages ?? []).map((v) => db.accounts.get(v.accountId)).filter((a): a is P.AccountView => !!a);

/** Whether a conversation can be shown in its network's own app: an account that sees it runs one with a screen. */
export const canReveal = (conversationId: string): boolean => accountsOf(conversationId).some((a) => a.capabilities.includes('reveal') && a.liveView);

/** "Show in Discord": the menu's words for it. */
export function revealLabel(conversationId: string): string {
  const c = db.conversations.get(conversationId);
  return `Show in ${c ? netName(c.network) : 'Its App'}`;
}

/** Whether an account of yours can join the apps running in a conversation. */
export const canJoinActivities = (conversationId: string): boolean => accountsOf(conversationId).some((a) => a.capabilities.includes('activities') && a.liveView && a.status === 'online');

const failed = (title: string, e: unknown) => toast({ kind: 'error', title, body: (e as Error).message });

/**
 * Show a conversation, or one message in it, in the network's own app, and open that account's live view on it. Where
 * showing does more than change what the app's window shows (a network that then tells them you read it), the hub
 * answers with what to ask first, and nothing is shown unless you agree.
 */
export async function revealInClient(
  conversationId: string,
  messageId?: string,
  ask: (question: string) => boolean | Promise<boolean> = (q) => askConfirm({ title: revealLabel(conversationId), body: q, confirmLabel: 'Show anyway' }),
): Promise<void> {
  const post = (agreed: boolean) => api<P.RevealView>(`/api/conversations/${conversationId}/reveal`, { method: 'POST', body: { ...(messageId ? { messageId } : {}), ...(agreed ? { confirm: true } : {}) } });
  try {
    let r = await post(false);
    if (r.confirm) {
      if (!(await ask(`${r.confirm}\n\nShow it anyway?`))) return;
      r = await post(true);
      if (r.confirm) return;
    }
    surfaceShown.value = { accountId: r.accountId, mode: 'screen' };
    if (r.note) toast({ kind: 'info', title: revealLabel(conversationId), body: r.note });
  } catch (e) {
    failed('Not shown', e);
  }
}

/** Apps being joined now, as "conversation app": their Join waits. */
export const joining = signal<Set<string>>(new Set());

/** Join an app running in a conversation, in the account's own client, and open the part of its screen the app is on. */
export async function joinActivity(conversationId: string, app: string): Promise<void> {
  const key = `${conversationId} ${app}`;
  if (joining.value.has(key)) return;
  joining.value = new Set([...joining.value, key]);
  try {
    const r = await api<{ accountId: string }>(`/api/conversations/${conversationId}/activities/${encodeURIComponent(app)}/join`, { method: 'POST', body: {} });
    surfaceShown.value = { accountId: r.accountId, mode: 'app' };
  } catch (e) {
    failed('Not joined', e);
  } finally {
    joining.value = new Set([...joining.value].filter((k) => k !== key));
  }
}

/** Leave the app an account's own client is in. */
export async function leaveActivity(accountId: string): Promise<void> {
  try {
    await api(`/api/accounts/${accountId}/activity/leave`, { method: 'POST', body: {} });
    if (surfaceShown.value?.accountId === accountId && surfaceShown.value.mode === 'app') surfaceShown.value = null;
  } catch (e) {
    failed('Not left', e);
  }
}

/** The client of yours that is in this app in this conversation, if one is. */
export function surfaceFor(conversationId: string, app: string): P.ActivitySurfaceView | null {
  for (const s of surfaces.value.values()) if (s.conversationId === conversationId && s.app === app) return s;
  return null;
}
