import type * as P from '../index.ts';
import type { AttentionReport, ModelScoresView } from '../scorecard.ts';
import { endpoint } from './contract.ts';
import { id, type Ok, type Empty } from './shared.ts';

export const policy = /* @__PURE__ */ endpoint<P.TriagePolicyView>()('GET', '/api/triage/policy');
export const relearn = /* @__PURE__ */ endpoint<P.TriagePolicyView, Empty>()('POST', '/api/triage/policy/relearn');
export const factor = /* @__PURE__ */ endpoint<P.TriagePolicyView, { rejected: boolean }>()('POST', '/api/triage/factors/:key', {
  body: ({ rejected }) => typeof rejected === 'boolean'
    ? { ok: true, value: { rejected } } : { ok: false, error: 'Say rejected: true or false' },
});
const days = (q: URLSearchParams) => ({ ok: true as const, value: { days: q.get('days') ? Number(q.get('days')) : undefined } });
export const scores = /* @__PURE__ */ endpoint<ModelScoresView, undefined, { days?: number }>()('GET', '/api/model/scores', { query: days });
export const needsReply = /* @__PURE__ */ endpoint<P.NeedsReplyCalibration, undefined, { days?: number }>()('GET', '/api/attention/needs-reply', { query: days });
export const report = /* @__PURE__ */ endpoint<AttentionReport>()('GET', '/api/attention/report');
export const worth = /* @__PURE__ */ endpoint<P.ConversationWorthView, undefined, { person?: string }>()('GET', `/api/attention/worth/${id}`);
export const rateWorth = /* @__PURE__ */ endpoint<P.ConversationWorthAnswerResult, {
  rating: 'more' | 'worth' | 'less' | 'waste'; person?: string; questionId?: string;
}>()('POST', `/api/attention/worth/${id}`);

export const loudness = /* @__PURE__ */ endpoint<P.AttentionStateView>()('GET', '/api/loudness/state');
export const loudPrefs = /* @__PURE__ */ endpoint<P.AttentionStateView, Partial<P.AttentionPrefs>>()('PUT', '/api/loudness/prefs');
export const feedCount = /* @__PURE__ */ endpoint<{ pending: number }>()('GET', '/api/loudness/feed/count');
export const calibration = /* @__PURE__ */ endpoint<P.CalFeedView>()('GET', '/api/loudness/feed');
export const feedParts = /* @__PURE__ */ endpoint<P.CalPartsResult, { parts: P.CalPart[] }>()('POST', `/api/loudness/feed/${id}/parts`);
export const feedSettle = /* @__PURE__ */ endpoint<Ok, { settle: 'keep' | 'once' | 'undo' }>()('POST', `/api/loudness/feed/${id}/settle`);
export const feedSkip = /* @__PURE__ */ endpoint<Ok, { skip?: boolean }>()('POST', `/api/loudness/feed/${id}/skip`);
export const feedAnswer = /* @__PURE__ */ endpoint<P.CalAnswerResult, { answer: P.CalAnswer }>()('POST', `/api/loudness/feed/${id}`);
type Vote = 'up' | 'down' | null;
export const loudVote = /* @__PURE__ */ endpoint<{ vote: Vote; conflict: string | null }, { messageId: string; vote: Vote }>()('POST', '/api/loudness/vote');
export const loudAnswer = /* @__PURE__ */ endpoint<P.AttnAnswerResult, P.AttnAnswerBody>()('POST', '/api/loudness/answers');
export const loudWhy = /* @__PURE__ */ endpoint<P.WhyResult, P.WhyBody>()('POST', '/api/loudness/why');
export const loudForget = /* @__PURE__ */ endpoint<P.AttentionStateView, { key: string; rejected: boolean }>()('POST', '/api/loudness/forget');
export const messageLoudness = /* @__PURE__ */ endpoint<P.LoudView | null>()('GET', `/api/messages/${id}/loudness`);
