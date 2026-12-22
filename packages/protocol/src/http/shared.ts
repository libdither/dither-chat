export type Ok = { ok: true };
export type Empty = Record<string, never>;
export type Zone = { tz?: string; offset?: string };
export const id = ':id([\\w-]+)';
