import type * as P from '@dither-chat/protocol';
import { DemoScenarios } from '../packages/hub/src/demo-scenarios.ts';
import { demoJson, until, type DemoHub } from './demo-harness.ts';

/** A supplied URL is allowed for the timeline check. All lookups require demo-only accounts. */
export async function loadScenarios(hub: Pick<DemoHub, 'json'> | string, waitFor?: 'presence' | 'online') {
  const json = typeof hub === 'string' ? demoJson(hub) : hub.json;
  const load = async () => new DemoScenarios(await json<P.Bootstrap>('/api/bootstrap'));
  const initial = await load();
  if (!waitFor) return initial;
  const ready = ({ boot }: DemoScenarios) => {
    if (waitFor === 'online') return boot.accounts.every((a) => a.status === 'online');
    const known = new Set(boot.presence?.map((p) => p.identityId));
    return ['discord', 'matrix', 'telegram'].every((n) => boot.identities.some((i) => i.network === n && known.has(i.id)));
  };
  if (ready(initial)) return initial;
  return until(async () => {
    const next = await load();
    return ready(next) && next;
  }, { what: `demo bootstrap with ${waitFor} accounts`, timeoutMs: 60_000 });
}

export async function scrollableChannel(hub: string) {
  const demo = await loadScenarios(hub);
  const json = demoJson(hub);
  return demo.scrollableChannel(async (id) =>
    (await json<{ messages: P.MessageView[] }>(`/api/conversations/${id}/messages?limit=200`)).messages.length);
}
