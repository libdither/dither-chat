import type { CalendarNotifyRef, PushArrived } from '@dither-chat/protocol';

/** The Android bridge stores the same records as the worker. Older clears may lack a timestamp. */
export type ArrivedRecord = { key: string; at: number; conv: string } & (
  | { kind: 'message'; arrived: PushArrived }
  | { kind: 'clear'; upTo?: number }
);

export interface NotificationPayload {
  title?: string;
  body?: string;
  conversationId?: string;
  call?: { id: string; tag?: string; canAnswer?: boolean; canDecline?: boolean };
  tapMessageId?: string;
  inbox?: boolean;
  icon?: string;
  network?: string;
  nid?: string;
  ts?: number;
  alert?: boolean;
  conv?: { shape: string; icon?: string; title?: string };
  calendar?: CalendarNotifyRef;
  noticeId?: string;
  approvalChat?: string;
  keep?: boolean;
}

export type LazyStatus = { ok: boolean; cached: number; total: number; failed: number };

/** Pages and workers update independently. Keep the original bare strings alongside tagged requests. */
export type ToWorker =
  | 'skipWaiting'
  | 'canReply'
  | { t: 'skipWaiting'; unlessSeen: true }
  | { t: 'notify'; d: NotificationPayload }
  | { t: 'keepAccounts'; ids: string[] }
  | { t: 'mediaCleared' }
  | { t: 'setMediaBudget'; bytes: number }
  | { t: 'mediaStats' }
  | { t: 'clearMedia' }
  | { t: 'warmLazy'; waitOnly?: boolean };

export type FromWorker =
  | { t: 'canReply'; value: boolean }
  | { t: 'open'; hash: string; call?: string; conversationId?: string }
  | { t: 'arrived'; records: ArrivedRecord[] }
  | { t: 'mediaStats'; bytes: number; count: number; budget?: number }
  | { t: 'clearMedia'; ok: boolean }
  | ({ t: 'warmLazyDone' } & LazyStatus);
