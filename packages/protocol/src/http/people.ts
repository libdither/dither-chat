import type * as P from '../index.ts';
import { endpoint } from './contract.ts';
import { id, type Ok, type Empty, type Zone } from './shared.ts';

export const activityChart = /* @__PURE__ */ endpoint<P.ActivityChartView, undefined, Zone & { days?: string }>()('GET', `/api/people/${id}/activity`);
export const day = /* @__PURE__ */ endpoint<P.TheirDayView, undefined, Zone>()('GET', `/api/people/${id}/day`);
export const pinZone = /* @__PURE__ */ endpoint<Ok, P.ZonePinBody>()('PUT', `/api/people/${id}/zone`, {
  body: ({ zone }) => zone === null || typeof zone === 'string'
    ? { ok: true, value: { zone } } : { ok: false, error: 'zone: an IANA name, or null' },
});
export const zoneFeedback = /* @__PURE__ */ endpoint<Ok, P.ZoneFeedbackBody>()('POST', `/api/people/${id}/zone-feedback`, {
  body: ({ action }) => action === 'confirm' || action === 'travel'
    ? { ok: true, value: { action } } : { ok: false, error: 'action: confirm or travel' },
});
export const profileBatch = /* @__PURE__ */ endpoint<P.ProfileBatchResponse, P.ProfileBatchRequest>()('POST', '/api/profiles/batch');
export const about = /* @__PURE__ */ endpoint<P.PersonAboutView, undefined, { fresh?: '1' }>()('GET', `/api/identities/${id}/about`);
export type ProfileEdit = Omit<P.ProfileChange, 'avatar' | 'banner'> & { avatar?: string | null; banner?: string | null };
export const editAbout = /* @__PURE__ */ endpoint<P.PersonAboutView, ProfileEdit>()('PUT', `/api/identities/${id}/about`);
export const verifyIdentity = /* @__PURE__ */ endpoint<P.PersonAboutView, { safetyNumber: string } | { clear: true }>()('POST', `/api/identities/${id}/verify`);
// A dedicated path prevents an older hub from silently picking its default account.
type SafetyScope = { conversationId: string; accountId: string };
export const readSafety = /* @__PURE__ */ endpoint<P.PersonAboutView, undefined, SafetyScope>()('GET', `/api/identities/${id}/safety`);
export const verifySafety = /* @__PURE__ */ endpoint<P.PersonAboutView, SafetyScope & ({ safetyNumber: string } | { clear: true })>()('POST', `/api/identities/${id}/safety`);
export const ensurePerson = /* @__PURE__ */ endpoint<{ personId: string }, Empty>()('POST', `/api/identities/${id}/person`);
export const splitIdentity = /* @__PURE__ */ endpoint<{ personId?: string }, Empty>()('POST', `/api/identities/${id}/split`);
export const nickname = /* @__PURE__ */ endpoint<{ identity: P.IdentityView }, { nickname: string | null }>()('PATCH', `/api/identities/${id}`);
export const candidates = /* @__PURE__ */ endpoint<{ persons: P.PersonView[]; identities: P.IdentityView[] }, undefined,
  { q?: string; except?: string }>()('GET', '/api/persons/candidates');
export const merge = /* @__PURE__ */ endpoint<Ok, { into: string; from: string }>()('POST', '/api/persons/merge', {
  body: ({ into, from }) => typeof into === 'string' && into && typeof from === 'string' && from
    ? { ok: true, value: { into, from } } : { ok: false, error: 'into and from must be person ids' },
});
export const editPerson = /* @__PURE__ */ endpoint<Ok, {
  note?: string; face?: string | null; picture?: string | null; nameFrom?: P.NameFrom | null; nickname?: string | null;
}>()('PATCH', `/api/persons/${id}`);
