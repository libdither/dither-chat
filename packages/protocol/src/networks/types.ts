import type { AboutRules, GroupRule } from '../about.ts';
import type { AccountFeature } from '../accounts.ts';
import type { PostRules } from '../compose.ts';
import type { ReactionRules } from '../ontology.ts';
import type { PollRules } from '../poll.ts';

/** Static presentation and defaults only. Actual capabilities and limits come from the adapter. */
export interface NetworkDescriptor {
  meta: { name: string; color: string; spaceNoun: string; sectionNoun: string };
  features: AccountFeature[];
  about: AboutRules;
  reactions: ReactionRules;
  attachments: { bytes: number; files: number };
  group?: GroupRule;
  poll?: PollRules;
  pinDurations?: (number | null)[];
  bioLimit?: number;
  self?: { note?: number; statusText?: number; name?: number; pronouns?: number; avatarBytes?: number };
  editWindow?: number;
  spaceCap?: number;
  posts?: PostRules;
  presence?: true;
  mentions?: true;
  event?: true;
  postsOnly?: true;
}

export const MAX_UPLOAD = 25 * 1024 * 1024;
