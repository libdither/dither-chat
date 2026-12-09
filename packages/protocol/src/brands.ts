/**
 * Branded identifier types distinguishing hub-assigned IDs from network-native IDs.
 *
 * At runtime every ID is a plain string with identical JSON serialization. The optional
 * unique-symbol brand keeps plain string literals and JSON inputs ergonomic while preventing
 * a `HubId` from being passed where a `NativeId` is expected (and vice versa).
 */

declare const ID_BRAND: unique symbol;

export type Brand<T, B extends string> = T & { readonly [ID_BRAND]?: B };

/** Hub-assigned identifier (e.g. `acc_...`, `cnv_...`, `idn_...`, `msg_...`, `per_...`, `spc_...`). */
export type HubId = Brand<string, 'HubId'>;

/** Network-native identifier as spoken by adapters (Discord snowflake, Matrix room/event/user id, Signal ACI, etc.). */
export type NativeId = Brand<string, 'NativeId'>;

const HUB_ID_RE = /^(?:idn|spc|cnv|msg|att|per|acc|fld|rul|cat|job|nsr|evt|sty|cup|mbx|mml|mth|mob|req)_[A-Za-z0-9_-]+$/;

export function asHubId(id: string): HubId {
  return id as HubId;
}

export function asNativeId(id: string): NativeId {
  return id as NativeId;
}

export function isHubId(value: unknown): value is HubId {
  return typeof value === 'string' && HUB_ID_RE.test(value);
}

export function isNativeId(value: unknown): value is NativeId {
  return typeof value === 'string' && value.length > 0 && !HUB_ID_RE.test(value);
}
