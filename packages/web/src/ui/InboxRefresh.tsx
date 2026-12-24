import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';
import { MAIL_PLATFORM_NAMES, mailPlatform, parseMailList, searchOfList } from '@dither-chat/protocol';
import { searchIn } from '../mail/model.ts';
import { phone, reducedMotion } from '../phone.ts';
import { api, db, mailRev, refresh, route, toast, wakeLink } from '../state.ts';
import { Icon } from './icons.tsx';
import { preloadMail } from './mail/lazy.tsx';
import { tipProps } from './Tooltip.tsx';

// A check can outlive the sidebar. Keep the button focused for Space, but never queue more checks.
const busy = signal(false);

/** A mailbox belongs to one account even though it has no account picker. A missing account must never mean all. */
function mailScope(list?: string | null) {
  const scope = list ? parseMailList(list) : null;
  const online = [...db.mail.accounts.values()].filter((a) => a.level && a.online);
  if (scope && ('mailbox' in scope || scope.accountId)) {
    const id = 'mailbox' in scope ? db.mail.mailboxes.get(scope.mailbox)?.accountId : scope.accountId;
    const a = online.find((a) => a.id === id);
    return a ? { ids: [a.id], label: a.address ?? a.label } : null;
  }
  if (scope?.platform) {
    const ids = online.filter((a) => mailPlatform(a) === scope.platform).map((a) => a.id);
    return ids.length ? { ids, label: MAIL_PLATFORM_NAMES[scope.platform] ?? scope.platform } : null;
  }
  return online.length ? { ids: [undefined], label: 'All mail accounts' } : null;
}

/** The same request without an id checks every account in one trip. */
function refreshMail(accountId?: string) {
  return api(`/api/mail/refresh${accountId ? `/${encodeURIComponent(accountId)}` : ''}`, { method: 'POST', body: {}, quiet: 60_000 });
}

export function InboxRefresh({ mailOnly, list }: { mailOnly: boolean; list?: string }) {
  const [turning, setTurning] = useState(false);
  if (phone.value) return null;
  mailRev.value;
  const query = list && searchOfList(list);
  const mail = mailScope(query ? searchIn(query).list : list);
  if (mailOnly && !mail) return null;
  const check = async () => {
    if (busy.peek()) return;
    busy.value = true;
    // Even a quick answer gets a full turn. The next click can start as soon as the request finishes.
    setTurning(!reducedMotion());
    try {
      // The live link updates loaded lists in place. Search results are cached separately.
      const checks = mail?.ids.map(refreshMail) ?? [];
      if (mailOnly) wakeLink('wake');
      else checks.push(refresh('changes'));
      const results = await Promise.allSettled(checks);
      for (const r of results) if (r.status === 'rejected') throw r.reason;
      const here = route.value;
      if (query && here.view === 'inbox' && here.mail === list) {
        const screens = await preloadMail();
        await screens.refreshSearch(query);
      }
    } catch (e) {
      toast({ kind: 'error', title: mailOnly ? 'Could not check mail' : 'Could not refresh inbox', body: (e as Error).message });
    } finally {
      busy.value = false;
    }
  };
  return (
    <button
      class={`icon-btn small inbox-refresh ${turning || busy.value ? 'turning' : ''}`}
      data-track="refresh"
      {...tipProps(mailOnly ? 'Check for new mail' : 'Refresh inbox', mail?.label, 'bottom')}
      aria-busy={busy.value}
      aria-disabled={busy.value}
      onClick={check}
      onAnimationIteration={() => !busy.peek() && setTurning(false)}
    >
      <Icon name="refresh" size={15} />
    </button>
  );
}
