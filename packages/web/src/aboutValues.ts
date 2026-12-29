/** Shared by setting controls and nearby history. Reading a change shouldn't load the settings panel. */
import type * as P from '@dither-chat/protocol';
import { durationLabel, HISTORY_LABEL, JOIN_RULE_LABEL, WHO_LABEL } from '@dither-chat/protocol';

const BOOL_ON: Partial<Record<P.AboutKey, string>> = { nsfw: 'Age-restricted', announceOnly: 'Only admins', joinApproval: 'Admins approve', encrypted: 'On' };
const BOOL_OFF: Partial<Record<P.AboutKey, string>> = { nsfw: 'No', announceOnly: 'Everyone', joinApproval: 'No', encrypted: 'Off' };

/** A setting's value in words. */
export function valueText(key: P.AboutKey, v: unknown): string {
  if (v === null || v === undefined) return 'Unknown';
  switch (key) {
    case 'disappearing':
    case 'slowMode':
      return durationLabel(v as number);
    case 'autoArchive':
      return durationLabel((v as number) * 60);
    case 'userLimit':
      return v ? `${v} people` : 'No limit';
    case 'bitrate':
      return `${Math.round((v as number) / 1000)} kbps`;
    case 'editInfo':
    case 'addMembers':
      return WHO_LABEL[v as P.Who];
    case 'joinRule':
      return JOIN_RULE_LABEL[v as P.JoinRule];
    case 'history':
      return HISTORY_LABEL[v as P.HistoryVisibility];
    default:
      return typeof v === 'boolean' ? (v ? BOOL_ON[key] : BOOL_OFF[key]) ?? (v ? 'On' : 'Off') : String(v);
  }
}
