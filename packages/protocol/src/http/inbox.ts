import type * as P from '../index.ts';
import { endpoint } from './contract.ts';
import { id, type Ok, type Zone } from './shared.ts';

export const feedback = /* @__PURE__ */ endpoint<({ marks: P.TriageMarks; policy: P.TriagePolicyView } | (Ok & { marks?: never })),
  P.TriageMarks & { vote?: 'up' | 'down' }>()('POST', `/api/messages/${id}/feedback`);
export const clocks = /* @__PURE__ */ endpoint<P.TheirClocksView, undefined, Zone & { ids?: string }>()('GET', '/api/people/clocks');
export const answer = /* @__PURE__ */ endpoint<P.TheirAnswerView>()('GET', `/api/people/${id}/answer`);
export const rule = /* @__PURE__ */ endpoint<Ok, { scope: P.NotifyScope; target: string | null; level: P.NotifyLevel | null }>()('PUT', '/api/rules');
