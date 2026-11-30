/**
 * The apps running in a conversation (a game, a shared player), under its header (docs/surfaces.md "Activities"):
 * each with who is in it where that is kept, and Join where an account of yours runs the network's own app. Joined,
 * it is Open and Leave. On a laptop only: the app is a picture of a desktop client's window, drawn for a pointer.
 */
import { authorName } from '../model.ts';
import { phone } from '../phone.ts';
import { activities, canJoinActivities, joinActivity, joining, leaveActivity, surfaceFor, surfaceShown } from '../surfaces.ts';
import { metaRev, rev } from '../versions.ts';
import { Icon } from './icons.tsx';

function who(ids: string[]): string {
  if (!ids.length) return 'Running here';
  const names = ids.slice(0, 3).map(authorName);
  return ids.length > 3 ? `${names.join(', ')} and ${ids.length - 3} more` : names.join(', ');
}

export function ActivityStrip({ conversationId }: { conversationId: string }) {
  const list = activities.value.get(conversationId)?.activities;
  rev.value; // which account of yours can join: they come, go and change what they can do
  metaRev.value; // the names of who is in each
  if (phone.value || !list?.length) return null;
  const can = canJoinActivities(conversationId);
  return (
    <div class="apps-strip" data-track-area="activities">
      {list.map((a) => {
        const mine = surfaceFor(conversationId, a.app);
        const name = a.name ?? 'An app';
        return (
          <div class="apps-row" key={a.app} data-app={a.app}>
            {a.icon ? <img class="apps-icon" src={a.icon} alt="" width={18} height={18} /> : <Icon name="gamepad" size={16} />}
            <span class="apps-name">{name}</span>
            <span class="apps-who">{mine && !a.participants.length ? 'You are in it' : who(a.participants)}</span>
            {mine ? (
              <>
                <button class="btn small primary" data-track="open app" onClick={() => (surfaceShown.value = { accountId: mine.accountId, mode: 'app' })}>
                  Open
                </button>
                <button class="btn ghost small" data-track="leave app" onClick={() => void leaveActivity(mine.accountId)}>
                  Leave
                </button>
              </>
            ) : can ? (
              <button class="btn small primary" data-track="join app" disabled={joining.value.has(`${conversationId} ${a.app}`)} onClick={() => void joinActivity(conversationId, a.app)}>
                Join
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
