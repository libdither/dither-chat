/** One message, with optional navigation or disclosure. Only an expanded line reads history. */
import type * as P from '@dither-chat/protocol';
import { durationLabel } from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { postKey } from '../feed.ts';
import { singleEventAccount } from '../eventAccount.ts';
import { loadChanges, retention } from '../history.ts';
import { logoutHooks } from '../login.ts';
import { identityName } from '../model.ts';
import { onBootstrapReset } from '../versions.ts';
import { db, eventHooks, isSelfIdentity, metaRev, quoted } from '../state.ts';
import { planNotice, type NoticeLink } from '../system.ts';
import { useTimer } from './Disappearing.tsx';
import { Change } from './HistoryCard.tsx';
import { Icon } from './icons.tsx';
import { useNavigation } from './navigation.tsx';
import './SystemChanges.css';

// Virtualized rows remount while scrolling. Keep only a bounded set of disclosure IDs.
const opened = new Set<string>();
logoutHooks.add(() => opened.clear());
onBootstrapReset(() => opened.clear());
eventHooks.add(ev => {
  if (ev.t === 'retention' || ev.t === 'account.removed' || ev.t === 'conversation.removed') opened.clear();
});

function Nearby({ m, account }: { m: P.MessageView; account: string }) {
  const [changes, set] = useState<P.ChangeView[] | null>();
  const policy = retention.value;
  useEffect(() => {
    let live = true;
    set(undefined);
    void loadChanges(`/api/messages/${m.id}/changes?account=${encodeURIComponent(account)}`).then(
      list => live && set(list.reverse()), () => live && set(null),
    );
    return () => { live = false; };
  }, [m, account, policy]);
  if (!changes?.length) return <span>{changes === undefined ? 'Checking history…' : changes === null ? 'History unavailable.' : 'No nearby changes kept.'}</span>;
  return (
    <>
      <b>Nearby changes</b>
      <ol class="hist-list">{changes.map(c => <Change key={c.id} c={c} network={m.network} expanded />)}</ol>
    </>
  );
}

function CurrentTimer({ chat, account }: { chat: string; account: string }) {
  const timer = useTimer(db.conversations.get(chat), account);
  return timer?.accountId === account ? <span>Last known · {durationLabel(timer.value)}</span> : null;
}

export function SystemChanges({ m, onPage, children }: { m: P.MessageView; onPage?: (id: string) => P.MessageView | undefined; children: ComponentChildren }) {
  metaRev.value;
  const nav = useNavigation();
  const id = useId();
  const [selected, select] = useState<string>();
  const context = {
    chat: (cid: string) => db.conversations.get(cid),
    space: (id: string) => db.spaces.get(id),
    isSelf: isSelfIdentity,
    eventAccount: singleEventAccount,
    account: (aid: string) => db.accounts.get(aid),
    person: (iid: string) => db.identities.get(iid) ? identityName(iid) : undefined,
    message: (mid: string) => quoted.known(mid) ? quoted.get(mid) : onPage?.(mid),
  };
  const plan = planNotice(m, context);
  const key = JSON.stringify([m.conversationId, m.id, plan.mode === 'choose' ? plan.accounts : plan.mode === 'plain' ? null : plan.account]);
  const [expanded, setExpanded] = useState(() => opened.has(key) ? key : null);
  const open = expanded === key;
  if (plan.mode === 'plain') return <>{children}</>;
  const link = (l: NoticeLink, account: string, index = 0) => {
    const visit = () => {
      switch (l.to) {
        case 'message': return nav.openMessage(l.chat, l.message);
        case 'profile': return nav.openProfile(l.peer);
        case 'chat': {
          const c = db.conversations.get(l.chat);
          if (c) nav.openConv(c);
          return;
        }
        case 'safety': {
          const person = db.identities.get(l.peer)?.personId;
          return nav.go({ view: 'profile', ...(person ? { person } : { identity: l.peer }),
            safety: { peer: l.peer, accountId: account, conversationId: m.conversationId } });
        }
        case 'event':
          if (singleEventAccount(m.network) === account) nav.go({ view: 'feed', post: postKey(m.network, l.event) });
          return;
        case 'account': return nav.go({ view: 'accounts', account });
        case 'about': return nav.go({ view: 'profile', ...(l.space ? { space: l.space } : { conv: m.conversationId }), section: l.section, account });
      }
    };
    return <button key={JSON.stringify([account, index, l])} type="button" class="sys-link" onClick={visit}>{l.label}</button>;
  };
  if (plan.mode === 'open') return <>{children}{link(plan.link, plan.account)}</>;
  const toggle = () => {
    if (open) opened.delete(key);
    else {
      if (opened.size >= 128) opened.delete(opened.values().next().value!);
      opened.add(key);
    }
    setExpanded(open ? null : key);
  };
  const choice = plan.mode === 'choose' && selected && plan.accounts.includes(selected) ? selected : undefined;
  const detail = choice ? planNotice(m, context, choice) : plan;
  return (
    <>
      {children}
      <button type="button" class="sys-what" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>
        <Icon name="chevronRight" size={12} />{plan.mode === 'choose' ? 'Seen as' : plan.parts.length ? 'Details' : 'Nearby changes'}
      </button>
      {open && (
        <div id={id} class="sys-changes">
          {plan.mode === 'choose' && <div class="sys-part">{plan.accounts.map(a =>
            <button key={a} type="button" class="sys-link" aria-pressed={choice === a} onClick={() => select(a)}>{db.accounts.get(a)?.label}</button>)}</div>}
          {detail.mode === 'plain' && 'No details available on this account.'}
          {detail.mode === 'open' && link(detail.link, detail.account)}
          {detail.mode === 'expand' && detail.parts.map((part, index) => (
            <div key={detail.account + index} class="sys-part">
              {part.detail && <span>{part.detail}</span>}
              {part.timer !== undefined && <CurrentTimer chat={m.conversationId} account={detail.account} />}
              {part.links.map((l, i) => link(l, detail.account, i))}
            </div>
          ))}
          {detail.mode === 'expand' && detail.nearby && <Nearby key={detail.account} m={m} account={detail.account} />}
        </div>
      )}
    </>
  );
}
