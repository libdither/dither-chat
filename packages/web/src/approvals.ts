/**
 * Approval chats (docs/approvals.md): each approval source ("place": Alerts, Accounts, Code review, Deploys…) is its
 * own chat row in the inbox (`apv_chat:<slug>`), instead of cluttering the inbox with one row per notice.
 */
import { signal } from '@preact/signals';
import { api, eventHooks, freshHooks, openRouteHooks } from './state.ts';

export interface ApprovalChatSummary {
  id: string;
  slug: string;
  name: string;
  waiting: number;
  unread: number;
  lastAt: number;
  lastTitle: string;
  lastPreview: string;
  lastKind: string;
  lastState: 'waiting' | 'answered' | 'expired' | 'cancelled' | 'sent';
  lastAction: string | null;
  lastFromMe: boolean;
  hasPhoneOnly: boolean;
}

export interface ApprovalActionDef {
  id: string;
  label: string;
  needs: 'signed' | 'any';
}

export interface ApprovalItem {
  id: string;
  kind: string;
  asker: string;
  chatId: string;
  chatSlug: string;
  chatName: string;
  title: string;
  body: string;
  payload: string;
  actions: ApprovalActionDef[];
  urgency: 'high' | 'normal' | 'low';
  topic: string | null;
  created: number;
  expires: number;
  state: 'waiting' | 'answered' | 'expired' | 'cancelled' | 'sent';
  action: string | null;
  message: string | null;
  signed: boolean;
  device: { id: string; name: string; kind: string } | null;
  via: 'device' | 'page' | null;
  answeredAt: number | null;
  cancelReason: string | null;
  progress?: { summary: string; final: boolean } | null;
  signing: string | null;
  image: { mime: string; base64: string } | null;
  requirePhone: boolean;
  external: boolean;
  readAt: number | null;
}

export interface ApprovalChatPayload {
  chat: { id: string; slug: string; name: string };
  items: ApprovalItem[];
  deskOnline: boolean;
  deskPaired?: boolean;
}

export const approvalChats = signal<ApprovalChatSummary[]>([]);
export const approvalRev = signal(0);

let inflight: Promise<void> | null = null;
const chatCache = new Map<string, ApprovalChatPayload>();
const chatInflight = new Map<string, Promise<ApprovalChatPayload>>();

export const cachedApprovalChat = (slug: string): ApprovalChatPayload | null => chatCache.get(slug) ?? null;

export function loadApprovalChat(slug: string, force = false): Promise<ApprovalChatPayload> {
  const existing = !force ? chatInflight.get(slug) : undefined;
  if (existing) return existing;
  const p = api<ApprovalChatPayload>(`/api/approvals/chats/${encodeURIComponent(slug)}`)
    .then((r) => {
      chatCache.set(slug, r);
      return r;
    })
    .finally(() => {
      if (chatInflight.get(slug) === p) chatInflight.delete(slug);
    });
  chatInflight.set(slug, p);
  return p;
}

export function loadApprovalChats(): Promise<void> {
  if (inflight) return inflight;
  inflight = api<{ chats: ApprovalChatSummary[] }>('/api/approvals/chats')
    .then((r) => {
      approvalChats.value = r.chats ?? [];
      approvalRev.value++;
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export async function markApprovalChatRead(slug: string): Promise<void> {
  approvalChats.value = approvalChats.value.map((c) => (c.slug === slug ? { ...c, unread: c.waiting } : c));
  approvalRev.value++;
  await api(`/api/approvals/chats/${encodeURIComponent(slug)}/read`, { method: 'POST' }).catch(() => {});
  void loadApprovalChats();
}

/** Deterministic tasteful accent color + icon per approval chat source, matching person avatars. */
const CHAT_STYLE: Record<string, { color: string; icon: 'bell' | 'lock' | 'check' | 'monitor' | 'alert' }> = {
  alerts: { color: '#D97706', icon: 'bell' },
  accounts: { color: '#2563EB', icon: 'lock' },
  review: { color: '#7C3AED', icon: 'check' },
  'nrb-request': { color: '#059669', icon: 'monitor' },
  'nixos-deploy': { color: '#0891B2', icon: 'monitor' },
};

const FALLBACK_COLORS = ['#2563EB', '#7C3AED', '#059669', '#D97706', '#DB2777', '#0891B2'];

export function approvalChatStyle(slug: string): { color: string; icon: 'bell' | 'lock' | 'check' | 'monitor' | 'alert' } {
  const hit = CHAT_STYLE[slug];
  if (hit) return hit;
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return { color: FALLBACK_COLORS[h % FALLBACK_COLORS.length]!, icon: 'lock' };
}

eventHooks.add((ev) => {
  if (ev.t === 'approvalChange' || (ev.t === 'notify' && ev.approvalChat)) void loadApprovalChats();
  if (ev.t === 'notify' && ev.approvalChat?.startsWith('apv_chat:')) {
    void loadApprovalChat(ev.approvalChat.slice('apv_chat:'.length), true).catch(() => {});
  }
});
openRouteHooks.add((r) => {
  if (r.view === 'inbox' && r.conv?.startsWith('apv_chat:')) {
    void loadApprovalChat(r.conv.slice('apv_chat:'.length)).catch(() => {});
  }
});
freshHooks.add(() => void loadApprovalChats());
