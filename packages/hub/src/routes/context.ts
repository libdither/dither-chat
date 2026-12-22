import type { AccountSelf } from '../accountself.ts';
import type { Adding } from '../add.ts';
import type { Apps } from '../apps.ts';
import type { Moderation } from '../moderation.ts';
import type { SendExtras } from '../sendextras.ts';
import type { Servers } from '../servers.ts';
import type { Threads } from '../threads.ts';
import type { AccountsRouteContext } from './accounts.ts';
import type { ConversationsRouteContext } from './conversations.ts';
import type { MessagesRouteContext } from './messages.ts';
import type { MediaRouteContext } from './media.ts';
import type { PeopleRouteContext } from './people.ts';
import type { TriageRouteContext } from './triage.ts';
import type { ServerOpts } from './core.ts';

/** Only the server composes the full request context, including its mounted sub-routers. */
export type HubRouteContext =
  & AccountsRouteContext
  & ConversationsRouteContext
  & MessagesRouteContext
  & MediaRouteContext
  & PeopleRouteContext
  & TriageRouteContext
  & {
    readonly opts: ServerOpts;
    readonly self: AccountSelf;
    readonly adding: Adding;
    readonly servers: Servers;
    readonly apps: Apps;
    readonly threads: Threads;
    readonly moderation: Moderation;
    readonly sendExtras: SendExtras;
  };
