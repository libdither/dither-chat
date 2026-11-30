/** A server's page beyond its settings (ui/ServerParts.tsx, ui/FrozenParts.tsx, docs/servers.md): the words and checks it shows. */
import type * as P from '@dither-chat/protocol';
import { signal } from '@preact/signals';
import type { Route } from './routes.ts';

/** Open the Leave & Freeze dialog for a community space (mounted lazily by FrozenLayer in App.tsx). */
export const leavingSpace = signal<{ spaceId: string; accountId?: string } | null>(null);
export function openLeaveSpace(spaceId: string, accountId?: string) {
  leavingSpace.value = { spaceId, ...(accountId ? { accountId } : {}) };
}

/** Open the Edit Invite Code modal for a place (mounted lazily by FrozenLayer in App.tsx). */
export const editingInvite = signal<{ kind: 'space' | 'conversation'; id: string; name: string; network: P.Network; current?: string | null } | null>(null);
export function openEditInvite(kind: 'space' | 'conversation', id: string, name: string, network: P.Network, current?: string | null) {
  editingInvite.value = { kind, id, name, network, current: current ?? null };
}

/** Connected accounts in this community that can leave it from here (empty for sections/categories). */
export function leaveAccounts<A extends Pick<P.AccountView, 'id' | 'status' | 'capabilities'>>(
  space: Pick<P.SpaceView, 'kind' | 'accountIds'>,
  accounts: ReadonlyMap<string, A>,
): A[] {
  if (space.kind !== 'community') return [];
  const out: A[] = [];
  for (const id of space.accountIds) {
    const a = accounts.get(id);
    if (a?.status === 'online' && a.capabilities.includes('leave')) out.push(a);
  }
  return out;
}

/** Connected accounts on `network` that can join an invite, putting `preferredId` first when present. */
export function rejoinAccounts<A extends Pick<P.AccountView, 'id' | 'network' | 'status' | 'capabilities'>>(
  network: P.Network,
  accounts: ReadonlyMap<string, A>,
  preferredId?: string | null,
): A[] {
  const out: A[] = [];
  for (const a of accounts.values()) {
    if (a.network === network && a.status === 'online' && a.capabilities.includes('join')) out.push(a);
  }
  if (preferredId) out.sort((a, b) => (a.id === preferredId ? -1 : b.id === preferredId ? 1 : 0));
  return out;
}

/** Whether `r` is currently showing this place (so leaving its last account should move off it). */
export function routeShowsPlace(r: Route, kind: 'space' | 'conversation', id: string, spaceConvIds?: ReadonlySet<string>): boolean {
  if (kind === 'space') {
    if (r.view === 'space' && r.space === id) return true;
    if (r.view === 'profile' && r.space === id) return true;
    if (spaceConvIds?.size) {
      if ('conv' in r && r.conv && spaceConvIds.has(r.conv)) return true;
      if (r.view === 'profile' && r.conv && spaceConvIds.has(r.conv)) return true;
    }
    return false;
  }
  if ('conv' in r && r.conv === id) return true;
  return r.view === 'profile' && r.conv === id;
}

/** "Every week", "Every 2 weeks", "Repeats" for a rule this does not put in words; null for once. */
export function repeatText(rrule: string | null): string | null {
  if (!rrule) return null;
  const f = /FREQ=(\w+)/.exec(rrule)?.[1];
  const n = Number(/INTERVAL=(\d+)/.exec(rrule)?.[1] ?? 1);
  const unit = f === 'DAILY' ? 'day' : f === 'WEEKLY' ? 'week' : f === 'MONTHLY' ? 'month' : f === 'YEARLY' ? 'year' : null;
  if (!unit) return 'Repeats';
  return n > 1 ? `Every ${n} ${unit}s` : `Every ${unit}`;
}

/** Whether the answer so far may be sent: the rules ticked, required questions answered, required prompts picked. */
export function gateReady(g: P.SpaceGate, agree: boolean, answers: Record<string, string | number>, picks: ReadonlySet<string>): boolean {
  if (g.kind === 'onboarding') return (g.prompts ?? []).every((p) => !p.required || p.options.some((o) => picks.has(o.id)));
  return (!g.rules?.length || agree) && (g.questions ?? []).every((q) => !q.required || String(answers[q.id] ?? '').trim() !== '');
}

/** Called-off occurrences still to come, for "2 called off". */
export function calledOff(e: Pick<P.ScheduledEventView, 'exceptions'>, now: number): number {
  return e.exceptions.filter((x) => x.cancelled && x.original > now).length;
}
