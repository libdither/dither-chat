import type * as P from '../index.ts';
import { endpoint } from './contract.ts';
import { id, type Ok, type Empty } from './shared.ts';

export const kinds = /* @__PURE__ */ endpoint<P.KindsPage>()('GET', '/api/accounts/kinds');
export const askKind = /* @__PURE__ */ endpoint<Ok, Empty>()('POST', '/api/accounts/kinds/:kind([\\w.-]+)/ask');
export const managed = /* @__PURE__ */ endpoint<{ id: string }, { kind: string; label?: string; form?: Record<string, string> }>()('POST', '/api/accounts/managed');
export const askAccount = /* @__PURE__ */ endpoint<Ok, { interface: string }>()('POST', `/api/accounts/${id}/ask`);
export const addAccount = /* @__PURE__ */ endpoint<P.AccountView, {
  network: P.Network; label?: string; color?: string; adapter?: string; config?: unknown; secret?: unknown;
}>()('POST', '/api/accounts');
export const removeAccount = /* @__PURE__ */ endpoint<Ok, undefined, { purge?: '1' }>()('DELETE', `/api/accounts/${id}`);
export const editAccount = /* @__PURE__ */ endpoint<Ok, { label?: string; color?: string; enabled?: boolean }>()('PATCH', `/api/accounts/${id}`);
export const accountAction = /* @__PURE__ */ endpoint<Ok & { result?: unknown }, { action: string; args?: unknown }>()('POST', `/api/accounts/${id}/action`);
export const devices = /* @__PURE__ */ endpoint<{ devices: P.DeviceView[] }>()('GET', '/api/devices');
export const hello = /* @__PURE__ */ endpoint<Ok, { id: string; label?: string; endpoint?: string | null; clears?: boolean; refreshes?: boolean }>()('POST', '/api/devices/hello');
export const deviceRule = /* @__PURE__ */ endpoint<Ok, { device: string; scope: P.DeviceScope; target: string; level: P.DeviceLevel | null }>()('PUT', '/api/devices/rules');
export const forgetDevice = /* @__PURE__ */ endpoint<Ok, { id: string }>()('DELETE', '/api/devices');
type Session = {
  id: string; createdAt: number; lastUsed: number; expiresAt: number; userAgent: string | null;
  ip: string | null; lastIp: string | null; current: boolean;
};
export const sessions = /* @__PURE__ */ endpoint<{ sessions: Session[] }>()('GET', '/api/sessions');
export const revokeSessions = /* @__PURE__ */ endpoint<{ revoked: number }, undefined, { others?: '1' }>()('DELETE', '/api/sessions');
export const revokeSession = /* @__PURE__ */ endpoint<{ revoked: number }>()('DELETE', `/api/sessions/${id}`);
