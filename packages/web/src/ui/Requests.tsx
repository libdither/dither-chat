/**
 * Requests waiting on you (docs/add.md "Requests"): the inbox's Requests row, the Requests view with a card per
 * request and the buttons it offers, the bar that stands in for the composer in a held message request, the buttons
 * on a profile (Add friend, Follow, Add contact, Accept, Decline), and how your accounts stand with someone
 * ("Relationships"): a DM's banner for a friend request either way, and Remove friend, Cancel request, Unblock,
 * Remove contact and Unfollow on a profile and in People.
 */
import type * as P from '@dither-chat/protocol';
import { RELATIONSHIP_LABEL, REMOVE_LABEL } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { ACTION_LABEL } from '../add.ts';
import { identityPeer } from '../direct.ts';
import { ago } from '../format.ts';
import { directsOf, identityName, netName } from '../model.ts';
import { CONNECTION_KINDS, CONNECTION_TITLE, connectionLine, linkKind, linksLine, type Connection } from '../connections.ts';
import { accountLine, ANSWER_LABEL, approverNotice, canRemove, FOLLOW_NETWORKS, groupRequests, linkRows, linkSinceLine, messageRequestNote, nameMatches, relation, removeNote, removeQuestion, requestLine, requestsRow, sentence, waitingOnYou, sortLinkRows, talkedLine, targetMembers, type ApproverNotice, type LinkSort } from '../requests.ts';
import { absorbIdentities, api, applyEvents, db, editing, go, metaRev, openDirect, openProfile, rev, toast } from '../state.ts';
import { LiveView } from './Accounts.tsx';
import { Avatar, Empty, Menu, Modal, NetBadge, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { HeadOrb } from './Offline.tsx';
import { contextMenu, groups, openMenu, useMenu, type MenuEntry, type MenuSpec } from './ContextMenu.tsx';
import { identityMenu, personMenu } from './menus.tsx';
import { CheckFirst, ConfirmFirst } from './NewMessage.tsx';
import { Action } from './ProfileShell.tsx';
import { homeRoute } from '../opening.ts';
import { Loading } from './Loader.tsx';

/**
 * Answer one: the hub asks the network. Answered, it is gone here at once; the hub's requests event says the same.
 * `confirm`: the owner pressed "Accept anyway" after the network's words. A check or a confirm leaves it waiting.
 */
async function answerRequest(r: P.RequestView, answer: P.RequestAnswer, confirm = false): Promise<P.AddResultView> {
  const res = await api<P.AddResultView>(`/api/requests/${encodeURIComponent(r.id)}`, { body: { answer, ...(confirm ? { confirm: true } : {}) } });
  const events: P.ClientEvent[] = res.conversation ? [{ t: 'conversation', conversation: res.conversation }] : [];
  if (!res.check && !res.confirm) events.push({ t: 'requests', requests: db.requests.filter((x) => x.id !== r.id) });
  if (events.length) applyEvents(events);
  return res;
}

/** This account can open a DM with them now. */
function canMessage(accountId: string, identityId: string | null): boolean {
  const a = db.accounts.get(accountId);
  const i = identityId ? db.identities.get(identityId) : undefined;
  return !!a && !!i && a.status === 'online' && a.capabilities.includes('openDirect') && !!identityPeer(i);
}

/**
 * The DM with someone on one account: the one there is, else one opened through the hub (POST /api/directs, as the
 * New box does). A network that will not open it throws its own words.
 */
async function messageOn(accountId: string, identityId: string): Promise<string> {
  const i = db.identities.get(identityId);
  if (!i) throw new Error('Nobody by that id here');
  const have = [...db.conversations.values()].find((c) => c.shape === 'direct' && c.network === i.network && c.participantIds.includes(identityId) && c.vantages.some((v) => v.accountId === accountId));
  if (have) return have.id;
  const peer = identityPeer(i);
  if (!peer) throw new Error(`${netName(i.network)} did not say how to reach them.`);
  const r = await openDirect(accountId, peer);
  if (!r.conversation) throw new Error('The network did not say which conversation it opened.');
  return r.conversation.id;
}

/** Where an accepted request lands: the conversation, else the space. */
function landOn(res: P.AddResultView): boolean {
  const c = res.conversation ? db.conversations.get(res.conversation.id) : undefined;
  if (c) go(c.shape === 'direct' || c.shape === 'group' ? { view: 'inbox', conv: c.id } : homeRoute(c));
  else if (res.spaceId) go({ view: 'space', space: res.spaceId });
  else return false;
  return true;
}

/**
 * The inbox's row for what waits on you: how many, and from whom. Silent: it counts on no badge. Not one of the
 * ranked rows (`data-row`): it stays at the top.
 */
export function RequestsRow() {
  const row = requestsRow(db.requests, (id) => (id ? identityName(id) : 'Someone'));
  if (!row) return null;
  return (
    <button class="row requests-row" data-track="requests row" onClick={() => go({ view: 'requests' })} title="Friend requests, invites and message requests waiting on you">
      <span class="row-avatar">
        <span class="requests-icon">
          <Icon name="userPlus" size={18} />
        </span>
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            Requests {row.count > 0 && <span class="requests-count">{row.count}</span>}
          </span>
          <span class="row-time">{ago(row.lastAt)}</span>
        </span>
        <span class="row-bottom">
          <span class="row-preview">
            {row.names.join(', ')}
            {row.count > row.names.length ? '…' : ''}
            {row.spam ? `${row.names.length ? ' · ' : ''}${row.spam} filed as spam` : ''}
          </span>
        </span>
      </span>
    </button>
  );
}

export function RequestsPane({ focus, onBack }: { focus?: string; onBack?: () => void }) {
  rev.value;
  const groups = groupRequests(db.requests);
  const count = waitingOnYou(db.requests).length;
  useEffect(() => {
    if (focus) document.querySelector(`[data-request="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: 'center' });
  }, [focus, count > 0]);
  return (
    <section class="pane requests-pane" aria-label="Requests">
      <header class="conv-head">
        {onBack && (
          <button class="icon-btn back" data-track="pager: back button" onClick={onBack} aria-label="Back">
            <Icon name="back" />
          </button>
        )}
        <span class="conv-head-icon requests-icon">
          <Icon name="userPlus" size={18} />
        </span>
        <div class="conv-head-text">
          <h2>Requests</h2>
          <div class="conv-head-sub">
            <span class="muted-label">{count ? `${count} waiting on you` : 'Nothing waiting on you'}</span>
          </div>
        </div>
        <HeadOrb />
      </header>
      <div class="requests-scroll">
        {!count && (
          <Empty icon="check" title="Nothing waiting on you">
            When someone asks to be friends, invites you somewhere or writes to you without being a contact, it waits here.
          </Empty>
        )}
        {groups.map((g) => (
          <section class="requests-group" data-kind={g.kind}>
            <h3>
              {g.title} <span class="section-count">{g.requests.length}</span>
            </h3>
            {g.forOthers && <p class="set-help requests-others-note">Asked in groups you’re in. Their moderators answer these, not you.</p>}
            {g.requests.map((r) => (
              <RequestCard key={r.id} r={r} focused={r.id === focus} />
            ))}
          </section>
        ))}
      </div>
    </section>
  );
}

function RequestCard({ r, focused }: { r: P.RequestView; focused: boolean }) {
  const who = r.from ? db.identities.get(r.from) : undefined;
  const name = r.from ? identityName(r.from) : 'Someone';
  const account = db.accounts.get(r.accountId);
  const conv = r.kind === 'message' && r.target?.kind === 'conversation' && r.target.id ? db.conversations.get(r.target.id) : undefined;
  const members = targetMembers(r);
  const said = conv?.lastMessage?.text?.trim();
  return (
    <article class={`request-card ${focused ? 'focused' : ''} ${r.warning ? 'warned' : ''}`} data-request={r.id} data-kind={r.kind} data-network={r.network}>
      <div class="request-head">
        <button class="request-avatar" onClick={() => openProfile(r.from)} disabled={!r.from} aria-label={`${name}'s profile`} title={`${name}'s profile`}>
          <Avatar id={who?.id ?? r.id} name={name} url={who?.avatar} size={44} network={r.network} />
        </button>
        <div class="request-text">
          <div class="request-title">
            <button class="link-btn request-name" onClick={() => openProfile(r.from)} disabled={!r.from}>
              {name}
            </button>{' '}
            {requestLine(r)}
          </div>
          <small class="request-meta">
            {members && <span>{members} · </span>}
            <span class="request-to">
              {account && <span class="acc-dot" style={{ background: account.color }} />}
              {accountLine(r.network, account?.label, r.kind === 'join' ? 'on' : 'to')}
            </span>{' '}
            · <time>{ago(r.ts)}</time>
          </small>
          {who?.handle && <small class="request-handle">{who.handle}</small>}
        </div>
      </div>
      {r.kind === 'join' && <JoinApproverNote notice={approverNotice(r)} />}
      {r.kind === 'message' && (
        <>
          {said && <p class="request-said">“{said.length > 280 ? `${said.slice(0, 280)}…` : said}”</p>}
          <p class="set-help request-note">
            <Icon name="eyeOff" size={13} />
            <span>{messageRequestNote(r.network, name)}</span>
          </p>
          {conv && (
            <button class="btn ghost small request-read" onClick={() => go({ view: 'inbox', conv: conv.id })}>
              <Icon name="eye" size={13} /> Read what they wrote
            </button>
          )}
        </>
      )}
      {!r.forOthers && <Answers r={r} name={name} message={r.kind === 'friend' || r.kind === 'follow'} />}
    </article>
  );
}

function JoinApproverNote({ notice }: { notice: ApproverNotice | null }) {
  if (!notice) return null;
  if (notice.kind === 'only') {
    return (
      <p class="set-help request-note">
        <Icon name="users" size={13} />
        <span>{notice.text}</span>
      </p>
    );
  }
  const items: (string | { id: string; name: string })[] = notice.ids.map((id) => ({ id, name: identityName(id) }));
  if (notice.overflow > 0) items.push(`${notice.overflow} ${notice.also || items.length ? 'other ' : ''}${notice.role}`);
  return (
    <p class="set-help request-note">
      <Icon name="users" size={13} />
      <span>
        {items.map((item, i) => (
          <>
            {i > 0 && (i === items.length - 1 ? ' and ' : ', ')}
            {typeof item === 'string' ? (
              item
            ) : (
              <button class="link-btn request-approver" onClick={() => openProfile(item.id)}>
                {item.name}
              </button>
            )}
          </>
        ))}
        {` can ${notice.also ? 'also ' : ''}${notice.verb}.`}
      </span>
    </p>
  );
}

/**
 * The buttons a request offers, and what answering did: an error on the spot, the check screen, or where it landed.
 * Block asks once more first. A request the network flagged shows its words above the buttons, and Accept takes a
 * second click ("Accept anyway"), which confirms; so does an answer that came back asking for a confirm.
 * `message`: a Message button that opens or starts the DM on the account it came to. `after`: what to do once it is
 * answered, besides landing somewhere.
 */
function Answers({ r, name, after, message }: { r: P.RequestView; name: string; after?: (answer: P.RequestAnswer, res: P.AddResultView) => void; message?: boolean }) {
  metaRev.value; // the account, and whether it is online to message from
  const [busy, setBusy] = useState<P.RequestAnswer | 'message' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<P.AddResultView | null>(null);
  const [blocking, setBlocking] = useState(false);
  // The network's words to confirm: its warning once Accept is pressed, or what an answer came back with.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const account = db.accounts.get(r.accountId);
  const messageable = !!message && canMessage(r.accountId, r.from);
  const answer = async (a: P.RequestAnswer, confirm = false) => {
    if (a === 'block' && !blocking) return setBlocking(true);
    if (a === 'accept' && r.warning && !confirm) return setConfirming(r.warning);
    setBusy(a);
    setError(null);
    try {
      const res = await answerRequest(r, a, confirm);
      if (res.check) return setCheck(res);
      if (res.confirm) return setConfirming(res.confirm);
      setConfirming(null);
      if (res.notes.length) toast({ kind: 'info', title: name, body: res.notes.join(' ') });
      if (a === 'accept' && landOn(res)) return;
      if (a === 'accept' && res.relationship) toast({ kind: 'info', title: name, body: r.kind === 'follow' ? 'They follow you now.' : 'You are friends now.' });
      after?.(a, res);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(null);
      setBlocking(false);
    }
  };
  // Opens or starts the DM on the account it came to; a network that will not deliver to them says so here.
  const write = async () => {
    setBusy('message');
    setError(null);
    try {
      go({ view: 'inbox', conv: await messageOn(r.accountId, r.from!) });
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(null);
    }
  };
  const back = (
    <button class="btn ghost small" onClick={() => setCheck(null)}>
      Back
    </button>
  );
  const messageBtn = messageable && (
    <button class="btn ghost small request-message" data-answer="message" disabled={!!busy} onClick={write} title={`Open your DM with ${name} on ${netName(r.network)} ${account?.label ?? ''}, without answering`}>
      <Icon name="send" size={13} /> {busy === 'message' ? 'Opening…' : 'Message'}
    </button>
  );
  return (
    <div class="request-answers">
      {error && (
        <p class="new-message-error request-error" role="alert">
          <Icon name="alert" size={13} /> {error}
        </p>
      )}
      {r.warning && !confirming && !check && (
        <p class="request-warning">
          <Icon name="alert" size={13} /> <span>{sentence(r.warning)}</span>
        </p>
      )}
      {check ? (
        <CheckFirst network={r.network} result={check} setLive={setLive} onLeave={() => {}} back={back} />
      ) : confirming ? (
        <ConfirmFirst words={confirming} verb="accept" busy={busy === 'accept'} onConfirm={() => answer('accept', true)} canMessage={messageable}>
          {messageBtn}
          <button class="btn ghost small" disabled={!!busy} onClick={() => setConfirming(null)}>
            Back
          </button>
        </ConfirmFirst>
      ) : blocking ? (
        <div class="btn-row request-actions">
          <span class="set-help">
            Block {name} on {netName(r.network)}?
          </span>
          <button class="btn small danger" data-answer="block" disabled={!!busy} onClick={() => answer('block')}>
            {busy === 'block' ? 'Blocking…' : 'Block'}
          </button>
          <button class="btn ghost small" onClick={() => setBlocking(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <div class="btn-row request-actions">
          {r.answers.map((a) => (
            <button class={`btn small ${a === 'accept' && !r.warning ? 'primary' : 'ghost'}`} data-answer={a} disabled={!!busy} onClick={() => answer(a)}>
              {busy === a ? `${ANSWER_LABEL[a]}…` : ANSWER_LABEL[a]}
            </button>
          ))}
          {messageBtn}
          {!r.answers.length && <span class="set-help">This one can only be answered on {netName(r.network)} itself.</span>}
        </div>
      )}
      {live && account && <LiveView account={account} onClose={() => setLive(false)} />}
    </div>
  );
}

/**
 * Stands in for the composer while a conversation is an open message request: what they wrote can be read here,
 * and the network hears nothing until Accept. Accepted, the composer comes back; declined or blocked, it goes.
 */
export function RequestBar({ r }: { r: P.RequestView }) {
  const name = r.from ? identityName(r.from) : 'They';
  return (
    <div class="request-bar" role="region" aria-label="Message request">
      <p class="set-help request-note">
        <Icon name="eyeOff" size={13} />
        <span>
          <b>{name} is not in your contacts.</b> {messageRequestNote(r.network, name)}
        </span>
      </p>
      <Answers r={r} name={name} after={(a) => a !== 'accept' && go(db.requests.length ? { view: 'requests' } : { view: 'inbox' })} />
    </div>
  );
}

const CONNECT_ICON = { friend: 'userPlus', follow: 'plus', contact: 'userPlus' } as const;
/** How you stand with a stranger on one network, said on the line under their account that has the button. */
const NOT_YET = { friend: (net: string) => `Not friends on ${net}`, follow: (net: string) => `You don't follow them on ${net}`, contact: (net: string) => `Not in your ${net} contacts` } as const;

/** One button ConnectActions offers, drawn in the hero or on an account's line. */
interface ConnectButton {
  key: string;
  icon: string;
  label: string;
  kind: string;
  primary?: boolean;
  title: string;
  onClick: () => void;
}

/**
 * A profile's buttons for how you stand with them on each network (requests.ts `relation`): Add friend, Follow or Add
 * contact for a stranger; Accept and Decline for someone who asked. Nothing where no account can. `onChanged`: the
 * network's new word on how you stand, for the page to show. `row`: as a line under one account of theirs in the
 * Accounts card ("Not friends on Discord", Add friend), where Remove friend and the like sit once there is something
 * to end, instead of the hero's buttons.
 */
export function ConnectActions({ identities, abouts, onChanged, row }: { identities: P.IdentityView[]; abouts: Record<string, P.PersonAboutView | undefined>; onChanged: (about: P.PersonAboutView) => void; row?: boolean }) {
  rev.value; // requests (`db.requests`) move only `rev`, and accounts
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<{ network: P.Network; res: P.AddResultView } | null>(null);
  // The network's words before "Accept anyway" or "Add anyway", and what sends it again with confirm.
  const [confirming, setConfirming] = useState<{ key: string; about: P.PersonAboutView; words: string; verb: 'accept' | 'add'; again: () => Promise<P.AddResultView>; fallback?: P.PersonRelationship } | null>(null);
  const [live, setLive] = useState(false);
  const accounts = [...db.accounts.values()];
  const several = new Set(identities.map((i) => i.network)).size > 1;
  // The hero names the network when there are several; a line under an account says it already.
  const on = (n: P.Network) => (several && !row ? ` on ${netName(n)}` : '');
  const done = (about: P.PersonAboutView, res: P.AddResultView, ask?: Omit<NonNullable<typeof confirming>, 'about' | 'words'>) => {
    if (res.check) return setCheck({ network: about.network, res });
    if (res.confirm && ask) return setConfirming({ ...ask, about, words: res.confirm });
    if (res.relationship) onChanged({ ...about, relationship: res.relationship });
    if (res.notes.length) toast({ kind: 'info', title: netName(about.network), body: res.notes.join(' ') });
  };
  const run = async (key: string, f: () => Promise<void>) => {
    setBusy(key);
    try {
      await f();
    } catch (e: any) {
      toast({ kind: 'error', title: 'That did not go through', body: String(e?.message ?? e) });
    } finally {
      setBusy(null);
    }
  };
  // Per account of theirs: what you stand at in words (for a line), which of yours would do it, and its buttons.
  const offers = identities.flatMap((i) => {
    const about = abouts[i.id];
    const rel = about ? relation(about, i, accounts, db.requests) : null;
    if (!about || !rel) return [];
    const net = netName(i.network);
    if (rel.kind === 'connect') {
      const key = `${i.id}:${rel.action}`;
      const word = ACTION_LABEL[rel.action];
      const button: ConnectButton = {
        key,
        icon: CONNECT_ICON[rel.action],
        label: `${busy === key ? `${word}…` : word}${on(i.network)}`,
        kind: rel.action,
        title: `${word} on ${net}, as ${db.accounts.get(rel.accountId)?.label ?? 'your account'}`,
        onClick: () => {
          const send = (confirm: boolean) => api<P.AddResultView>('/api/add', { body: { accountId: rel.accountId, ref: rel.ref, action: rel.action, ...(confirm ? { confirm: true } : {}) } });
          run(key, async () => done(about, await send(false), { key, verb: 'add', again: () => send(true) }));
        },
      };
      return [{ identity: i, said: NOT_YET[rel.action](net), accountId: rel.accountId, buttons: [button] }];
    }
    const r = rel.request;
    const buttons = r.answers
      .filter((a) => a !== 'block')
      .map(
        (a): ConnectButton => ({
          key: `${r.id}:${a}`,
          icon: a === 'accept' ? 'check' : 'x',
          label: `${busy === `${r.id}:${a}` ? `${ANSWER_LABEL[a]}…` : ANSWER_LABEL[a]}${on(i.network)}`,
          kind: a,
          primary: a === 'accept',
          title: `${ANSWER_LABEL[a]} their ${r.kind} request on ${netName(r.network)}`,
          onClick: () => {
            const key = `${r.id}:${a}`;
            const fallback: P.PersonRelationship = a === 'accept' ? (r.kind === 'follow' ? 'stranger' : 'friend') : 'stranger';
            const ask = { key, verb: 'accept' as const, again: () => answerRequest(r, a, true), fallback };
            // Flagged by the network: its words first, and Accept anyway confirms.
            if (a === 'accept' && r.warning) return setConfirming({ ...ask, about, words: r.warning });
            run(key, async () => {
              const res = await answerRequest(r, a);
              done(about, res.relationship || res.check || res.confirm ? res : { ...res, relationship: fallback }, ask);
            });
          },
        }),
      );
    return [{ identity: i, said: r.kind === 'follow' ? `Wants to follow you on ${net}` : `Wants to be friends on ${net}`, accountId: r.accountId, buttons }];
  });
  const buttons = row ? (
    offers.length > 0 && (
      <div class="pf-links-list pf-offers">
        {offers.map((o) => {
          const account = db.accounts.get(o.accountId);
          return (
            <div class="pf-link-row" data-kind="offer" data-network={o.identity.network} data-account={o.accountId}>
              <NetBadge network={o.identity.network} size={22} />
              <span class="pf-link-what">
                <b>{o.said}</b>
                {account && (
                  <small>
                    <span class="acc-dot" style={{ background: account.color }} />
                    {account.label}
                  </small>
                )}
              </span>
              {o.buttons.map((b) => (
                <button class={`btn small ${b.primary || b.kind === 'friend' || b.kind === 'follow' || b.kind === 'contact' ? 'primary' : 'ghost'}`} data-connect={b.kind} title={b.title} disabled={!!busy} onClick={b.onClick}>
                  {b.label}
                </button>
              ))}
            </div>
          );
        })}
      </div>
    )
  ) : (
    offers.flatMap((o) => o.buttons).map((b) => <Action icon={b.icon} label={b.label} kind={b.kind} primary={b.primary} disabled={!!busy} title={b.title} onClick={b.onClick} />)
  );
  const account = check ? accounts.find((a) => a.id === check.res.accountId) : undefined;
  const c = confirming;
  return (
    <>
      {buttons}
      {c && (
        <Modal title={netName(c.about.network)} onClose={() => setConfirming(null)}>
          <ConfirmFirst
            words={c.words}
            verb={c.verb}
            busy={busy === c.key}
            canMessage={false}
            onConfirm={() =>
              run(c.key, async () => {
                const res = await c.again();
                setConfirming(null);
                done(c.about, res.relationship || res.check || res.confirm || !c.fallback ? res : { ...res, relationship: c.fallback });
              })
            }
          >
            <button class="btn ghost small" onClick={() => setConfirming(null)}>
              Cancel
            </button>
          </ConfirmFirst>
        </Modal>
      )}
      {check && (
        <Modal title={netName(check.network)} onClose={() => setCheck(null)}>
          <CheckFirst
            network={check.network}
            result={check.res}
            setLive={setLive}
            onLeave={() => setCheck(null)}
            back={
              <button class="btn ghost small" onClick={() => setCheck(null)}>
                Close
              </button>
            }
          />
          {live && account && <LiveView account={account} onClose={() => setLive(false)} />}
        </Modal>
      )}
    </>
  );
}

// ------------------------------------------------------------------ relationships

/**
 * Ends how one account stands with someone, after asking (POST /api/people/:id/remove): Remove friend, Cancel request,
 * Unblock, Remove contact, Unfollow. `onDone`: the hub's answer, once it went through.
 */
function RemoveDialog({ identityId, accountId, relationship, onClose, onDone }: { identityId: string; accountId: string; relationship: P.LinkRelationship; onClose: () => void; onDone: (res: P.AddResultView) => void }) {
  metaRev.value;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const i = db.identities.get(identityId);
  const network = i?.network ?? db.accounts.get(accountId)?.network ?? 'discord';
  const name = identityName(identityId);
  const label = REMOVE_LABEL[relationship];
  const end = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<P.AddResultView>(`/api/people/${encodeURIComponent(identityId)}/remove`, { body: { relationship, accountId } });
      onDone(res);
      onClose();
      toast({ kind: 'info', title: name, body: `${label}: done.` });
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`${label}?`} onClose={onClose}>
      <div class="remove-link" data-remove-dialog={relationship}>
        <p>{removeQuestion(relationship, name, network, db.accounts.get(accountId)?.label)}</p>
        <p class="set-help">{removeNote(relationship, network)}</p>
        {error && (
          <p class="new-message-error" role="alert">
            <Icon name="alert" size={13} /> {error}
          </p>
        )}
        <div class="btn-row">
          <button class={`btn small ${relationship === 'blocked' ? '' : 'danger'}`} data-confirm-remove={relationship} disabled={busy} onClick={end}>
            {busy ? `${label}…` : label}
          </button>
          <button class="btn ghost small" onClick={onClose}>
            Keep
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * A DM shows a friend request they sent you as a bar over the chat, with Accept, Decline and Block: it waits on you.
 * One you sent waits on them, so it is a mark by the line under the name (`RequestSentMark`) and a note above the
 * route line while you write through that account (`RequestSentNote`), not a bar.
 */
export function LinkBanner({ c }: { c: P.ConversationView }) {
  const p = c.pending;
  if (!p?.incoming) return null;
  const name = identityName(p.identityId);
  const account = db.accounts.get(p.accountId);
  const who = db.identities.get(p.identityId);
  const several = c.vantages.length > 1 || [...db.accounts.values()].filter((a) => a.network === c.network).length > 1;
  const r = p.requestId ? db.requests.find((x) => x.id === p.requestId) : undefined;
  if (!r) return null;
  return (
    <div class="link-banner incoming" role="region" aria-label="Friend request" data-request={r.id}>
      <div class="link-banner-head">
        <Avatar id={p.identityId} name={name} url={who?.avatar} size={28} />
        <span class="link-banner-text">
          <span>
            <b>{name}</b> {requestLine(r)}
          </span>
          {several && account && <small class="link-banner-acc">{accountLine(c.network, account.label)}</small>}
        </span>
      </div>
      <Answers r={r} name={name} />
    </div>
  );
}

/** A friend request you sent and they haven't answered, on one of these conversations: the one sending first. */
const sentOn = (convs: P.ConversationView[]) => convs.find((c) => c.pending && !c.pending.incoming);

/** Cancelling a request you sent: the dialog, and the conversation without it once it is done. */
function CancelSent({ c, onClose }: { c: P.ConversationView; onClose: () => void }) {
  const p = c.pending!;
  return (
    <RemoveDialog
      identityId={p.identityId}
      accountId={p.accountId}
      relationship="requested"
      onClose={onClose}
      onDone={() => applyEvents([{ t: 'conversation', conversation: { ...c, pending: undefined } }])}
    />
  );
}

/**
 * By the line under a DM's name: a friend request you sent is waiting, on which network and from which account of
 * yours, with Cancel in its menu. `convs`: the conversation, or every chat of a person's (the one sending first).
 */
export function RequestSentMark({ convs }: { convs: P.ConversationView[] }) {
  metaRev.value; // the account and their name
  const [cancel, setCancel] = useState<P.ConversationView | null>(null);
  const c = sentOn(convs);
  if (!c && !cancel) return null;
  const at = (c ?? cancel)!;
  const p = at.pending;
  const account = p ? db.accounts.get(p.accountId) : undefined;
  const net = netName(at.network);
  const title = `Friend request sent on ${net}${account ? ` from ${account.label}` : ''}`;
  return (
    <>
      {c && p && (
        <Menu
          align="left"
          trigger={(toggle) => (
            <button class="req-sent" data-track="request sent" data-network={at.network} title={title} aria-label={`${title}: waiting for them to accept`} onClick={toggle}>
              {/* On a person's chat the request can be another route's: its network says which. */}
              {at.id !== convs[0]?.id && <NetGlyph network={at.network} size={10} />}
              <Icon name="clock" size={12} />
              <span class="req-sent-label">Request sent</span>
            </button>
          )}
        >
          {(close) => (
            <div class="req-sent-menu">
              <div class="menu-title">Friend request sent on {net}</div>
              <p class="req-sent-what">
                {account && (
                  <>
                    <span class="acc-dot" style={{ background: account.color }} /> from {account.label} ·{' '}
                  </>
                )}
                waiting for {identityName(p.identityId)} to accept
              </p>
              {canRemove(account) && (
                <button
                  class="menu-item danger"
                  data-remove="requested"
                  onClick={() => {
                    close();
                    setCancel(c);
                  }}
                >
                  <Icon name="x" size={15} />
                  <span>
                    <b>Cancel request</b>
                  </span>
                </button>
              )}
            </div>
          )}
        </Menu>
      )}
      {cancel && <CancelSent c={cancel} onClose={() => setCancel(null)} />}
    </>
  );
}

/**
 * Above the route line (not inside the composer), while you write through an account whose friend request they
 * haven't accepted yet — placed above `TypingBar` so switching routes never moves the switcher.
 */
export function RequestSentNote({ c }: { c: P.ConversationView | undefined }) {
  metaRev.value; // the account's label
  // The conversation as it was when Cancel was pressed: its request goes once the dialog has done it.
  const [cancel, setCancel] = useState<P.ConversationView | null>(null);
  const p = c?.pending;
  const shown = !!c && !!p && !p.incoming && editing.value?.conversationId !== c.id;
  if (!shown && !cancel) return null;
  const account = p ? db.accounts.get(p.accountId) : undefined;
  return (
    <>
      {cancel && <CancelSent c={cancel} onClose={() => setCancel(null)} />}
      {shown && (
        <div class="req-sent-note" data-network={c.network}>
          <Icon name="clock" size={13} />
          <span>
            {netName(c.network)}: they haven't accepted your friend request{account ? ` from ${account.label}` : ''} yet
          </span>
          {canRemove(account) && (
            <button class="chip-btn" data-remove="requested" onClick={() => setCancel(c)}>
              Cancel request
            </button>
          )}
        </div>
      )}
    </>
  );
}

/**
 * A profile's Connections (connections.ts, docs/profile.md "Connections"): how each of your accounts stands with them,
 * in one vocabulary across networks, grouped by kind (Friends, Contacts, You follow, Follows you, Requests sent,
 * Blocked). Each row is one account's: the network's badge, its own kind of it ("You follow each other on X"),
 * whose account of theirs and which of yours, since when, and the button that ends it where the account can.
 * `onEnded`: one ended, for the page to show.
 */
export function ProfileConnections({ identities, list, onEnded }: { identities: P.IdentityView[]; list: Connection[]; onEnded: (identityId: string, accountId: string) => void }) {
  metaRev.value; // accounts' labels and their names
  const [ending, setEnding] = useState<{ identityId: string; accountId: string; relationship: P.LinkRelationship } | null>(null);
  if (!list.length) return null;
  // With several accounts of theirs, each row says which one it is about, as a route's label does: theirs ⇄ yours.
  const several = new Set(list.map((x) => x.identityId)).size > 1;
  const theirs = (id: string) => {
    const i = identities.find((x) => x.id === id);
    return i?.handle ?? identityName(id);
  };
  const kinds = CONNECTION_KINDS.filter((k) => list.some((c) => c.kind === k));
  return (
    <div class="pf-links-list">
      {kinds.map((kind) => (
        <div class="pf-conn-group" data-kind={kind}>
          {kinds.length > 1 && (
            <h4 class="pf-conn-title" aria-hidden="true">
              {CONNECTION_TITLE[kind].group}
            </h4>
          )}
          <ul class="pf-conn-list" aria-label={CONNECTION_TITLE[kind].group}>
            {list
              .filter((c) => c.kind === kind)
              .map((x) => {
                const account = db.accounts.get(x.accountId);
                const since = x.since !== null && Number.isFinite(x.since) ? ` · since ${new Date(x.since).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}` : '';
                return (
                  <li class="pf-link-row" data-rel={x.ends ?? 'follower'} data-kind={x.kind} data-network={x.network} data-account={x.accountId}>
                    <NetBadge network={x.network} size={22} />
                    <span class="pf-link-what">
                      <b>{connectionLine(x)}</b>
                      <small>
                        {account && <span class="acc-dot" style={{ background: account.color }} />}
                        {account ? `${several ? `${theirs(x.identityId)} ⇄ ` : ''}${account.label}${since}` : 'an account no longer here'}
                      </small>
                    </span>
                    {x.ends && account && canRemove(account) && (
                      // Two Discord accounts give two of the same button: each names its account.
                      <button
                        class="btn ghost small"
                        data-remove={x.ends}
                        aria-label={`${REMOVE_LABEL[x.ends]} on ${netName(x.network)} ${account.label}${several ? `, ${theirs(x.identityId)}` : ''}`}
                        onClick={() => setEnding({ identityId: x.identityId, accountId: x.accountId, relationship: x.ends! })}
                      >
                        {REMOVE_LABEL[x.ends]}
                      </button>
                    )}
                  </li>
                );
              })}
          </ul>
        </div>
      ))}
      {ending && <RemoveDialog {...ending} onClose={() => setEnding(null)} onDone={() => onEnded(ending.identityId, ending.accountId)} />}
    </div>
  );
}

/** GET /api/people for one kind of list; `reload` asks again (after a removal). Null while it is asked, or for none. */
export function usePeopleLinks(relationship: P.LinkRelationship | null) {
  const [got, setGot] = useState<{ relationship: P.LinkRelationship; view: P.PeopleLinksView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!relationship) return;
    let live = true;
    setError(null);
    api<P.PeopleLinksView>(`/api/people?relationship=${relationship}`)
      .then((v) => {
        if (!live) return;
        absorbIdentities(v.identities, { quietUnasked: true });
        setGot({ relationship, view: v });
      })
      .catch((e) => live && setError(String(e?.message ?? e)));
    return () => void (live = false);
  }, [relationship, n]);
  // Another list's answer while this one is asked: not shown.
  return { view: got && got.relationship === relationship ? got.view : null, error, reload: () => setN((x) => x + 1) };
}

/** The accounts with anyone on this list, in the order the page lists accounts. */
export function linkAccounts(view: P.PeopleLinksView): P.AccountView[] {
  const mine = new Set(view.links.map((l) => l.accountId));
  return [...db.accounts.values()].filter((a) => mine.has(a.id));
}

const accountName = (a: P.AccountView) => `${netName(a.network)} ${a.label}`;
/** Every account's colour in one dot: all of them. */
const allDot = (accounts: P.AccountView[]) => `conic-gradient(${accounts.map((a, i) => `${a.color} ${(i * 360) / accounts.length}deg ${((i + 1) * 360) / accounts.length}deg`).join(', ')})`;
const PICKER = 'People accounts';

/**
 * Under "People" when a list has people on several accounts: whose list to show, as Mail's account picker. A menu of
 * All accounts and each account with its colour, and a line saying what the dots on the rows are.
 */
export function PeopleAccountPicker({ accounts, current, pick }: { accounts: P.AccountView[]; current: string | null; pick: (id: string | null) => void }) {
  const on = accounts.find((a) => a.id === current) ?? null;
  const open = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu(
      { x: r.left, y: r.bottom + 4 },
      {
        label: PICKER,
        track: 'people',
        head: <div class="cm-sheet-title">Show people on</div>,
        items: [
          { label: 'All accounts', dot: allDot(accounts), checked: !on, radio: true, track: 'account (all)', run: () => pick(null) },
          ...accounts.map((a): MenuEntry => ({ label: accountName(a), dot: a.color, checked: on?.id === a.id, radio: true, track: 'account (one)', run: () => pick(a.id) })),
          { kind: 'sep' },
          { kind: 'row', render: () => <p class="mail-acc-note">With all accounts showing, each person has a dot in the colour of each account they are on.</p> },
        ],
      },
      e.currentTarget,
    );
  };
  return (
    <button class="mail-acc-btn people-acc-btn" aria-haspopup="menu" aria-expanded={contextMenu.value?.label === PICKER} title="Whose list to show" data-track="accounts" onClick={open}>
      <span class="mail-acc-dot" style={{ background: on ? on.color : allDot(accounts) }} aria-hidden="true" />
      <span class="mail-acc-name">{on ? accountName(on) : 'All accounts'}</span>
      <Icon name="chevronDown" size={12} />
    </button>
  );
}

type LinkRow = ReturnType<typeof linkRows>[number];
const rowPerson = (row: LinkRow) => (row.personId ? db.persons.get(row.personId) : undefined);
const rowName = (row: LinkRow) => rowPerson(row)?.name ?? identityName(row.identityId);
/** When you last talked: the latest message in your DMs with them, on any network. */
const lastTalked = (row: LinkRow) => (row.personId ? directsOf(row.personId).reduce<number | null>((a, c) => (c.lastMessageAt && c.lastMessageAt > (a ?? 0) ? c.lastMessageAt : a), null) : null);

/** A row's menu: what a person's menu has, and ending it on each account that can, as that network ends it. */
function linkMenu(row: LinkRow, onEnd: (l: P.PersonLinkView) => void): MenuSpec {
  const person = rowPerson(row);
  const name = rowName(row);
  const base = person ? personMenu(person) : identityMenu(row.identityId);
  // In the order the page lists accounts.
  const order = [...db.accounts.keys()];
  const ends = row.links.filter((l) => canRemove(db.accounts.get(l.accountId))).sort((a, b) => order.indexOf(a.accountId) - order.indexOf(b.accountId));
  const removes = ends.map((l): MenuEntry => {
    const a = db.accounts.get(l.accountId);
    const label = REMOVE_LABEL[l.relationship];
    return { label: row.links.length > 1 ? `${label} on ${a ? accountName(a) : 'that account'}` : label, icon: 'x', danger: true, track: `remove (${l.relationship})`, run: () => onEnd(l) };
  });
  return { label: base?.label ?? `${name} actions`, head: base?.head ?? <div class="cm-sheet-title">{name}</div>, track: 'people', items: groups(base?.items ?? [], removes) };
}

/** A row's tooltip, a line per kind of link: "Friends since Mar 2023 on Discord main", "You follow each other on X (its profile, 12 Nov)". */
function rowTitle(row: LinkRow): string {
  const lines: string[] = [];
  const listed = row.links.filter((l) => l.from !== 'profile');
  for (const rel of [...new Set(listed.map((l) => l.relationship))]) {
    const of = listed.filter((l) => l.relationship === rel);
    const since = Math.min(...of.map((l) => l.since ?? Infinity));
    const accounts = [...db.accounts.values()].filter((a) => of.some((l) => l.accountId === a.id));
    lines.push(of.some((l) => l.followsYou) ? `You follow each other on ${accounts.map(accountName).join(' and ')}` : linkSinceLine(rel, Number.isFinite(since) ? since : null, accounts.map(accountName)));
  }
  for (const l of row.links.filter((l) => l.from === 'profile')) {
    const a = db.accounts.get(l.accountId);
    if (!a) continue;
    const when = l.seenAt ? `, ${new Date(l.seenAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : '';
    lines.push(`${connectionLine({ kind: linkKind(l), network: a.network, ends: l.relationship })} (as its profile of them said${when})`);
  }
  return lines.join('\n');
}

/**
 * One person on a list: their name, the networks it is on when several, a dot for each account they are on (with
 * several), and when you last talked, else what the link is ("You follow each other on X"). Its menu (right-click,
 * long press) ends it, per account; the tooltip says since when.
 */
function LinkRowView({ row, relationship, active, dots, onEnd }: { row: LinkRow; relationship: P.LinkRelationship; active: boolean; dots: boolean; onEnd: (l: P.PersonLinkView) => void }) {
  const person = rowPerson(row);
  const i = db.identities.get(row.identityId);
  const name = rowName(row);
  // In the order the page lists accounts, as the account menu does.
  const on = new Set(row.links.map((l) => l.accountId));
  const accounts = [...db.accounts.values()].filter((a) => on.has(a.id));
  const nets = [...new Set(accounts.map((a) => a.network))];
  const ctx = useMenu(() => linkMenu(row, onEnd));
  const talked = talkedLine(lastTalked(row));
  return (
    <button
      class={`row conv-row plink-row ${active ? 'active' : ''}`}
      data-plink={row.identityId}
      data-track={`row (${relationship})`}
      data-kinds={[...new Set(row.links.map(linkKind))].join(' ')}
      title={rowTitle(row)}
      onClick={() => openProfile(row.identityId)}
      {...ctx}
    >
      <span class="row-avatar">
        <Avatar id={row.personId ?? row.identityId} name={name} url={person?.avatar ?? i?.avatar} size={36} network={i?.network} />
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            {name}
          </span>
          {nets.length > 1 && (
            <span class="plink-nets" role="img" aria-label={`On ${nets.map(netName).join(' and ')}`}>
              {nets.map((n) => (
                <NetGlyph network={n} size={11} decorative />
              ))}
            </span>
          )}
          {dots && (
            <span class="plink-dots" title={accounts.map(accountName).join(', ')} data-accounts={accounts.map((a) => a.id).join(' ')}>
              {accounts.map((a) => (
                <span class="acc-dot" style={{ background: a.color }} />
              ))}
            </span>
          )}
        </span>
        <span class="row-bottom">
          <span class={`row-preview ${talked ? 'plink-talked' : 'plink-kind'}`}>{talked || linksLine(row.links, (id) => db.accounts.get(id)?.network)}</span>
        </span>
      </span>
    </button>
  );
}

/**
 * People filtered to one kind of list across your accounts (GET /api/people, through usePeopleLinks): friends,
 * contacts or follows, one row per person, `accountId`'s only when given. Sorted by when you last talked or by name,
 * and narrowed by the filter box (`q`). A row opens their profile; its menu ends it.
 */
export function PeopleLinks({
  relationship,
  links,
  accountId,
  dots,
  q,
  sort,
  active,
}: {
  relationship: P.LinkRelationship;
  links: ReturnType<typeof usePeopleLinks>;
  accountId: string | null;
  dots: boolean;
  q: string;
  sort: LinkSort;
  active?: string;
}) {
  rev.value;
  const [ending, setEnding] = useState<{ identityId: string; accountId: string; relationship: P.LinkRelationship } | null>(null);
  const listing = [...db.accounts.values()].filter((a) => a.capabilities.includes('relationships') || (FOLLOW_NETWORKS.includes(a.network) && a.capabilities.includes('profile')));
  if (links.error) return <p class="inbox-empty">{links.error}</p>;
  const view = links.view;
  if (!view) return <Loading label="Asking the hub…" />;
  const shown = accountId ? view.links.filter((l) => l.accountId === accountId) : view.links;
  const all = linkRows(shown);
  const rows = sortLinkRows(
    all.filter((r) => !q.trim() || nameMatches(rowName(r), q)),
    sort,
    lastTalked,
    rowName,
  );
  const what = RELATIONSHIP_LABEL[relationship].toLowerCase();
  return (
    <div class="people-links" data-relationship={relationship}>
      {!all.length && (
        <p class="inbox-empty">
          {listing.length
            ? `Nobody here: none of your accounts lists anyone as ${relationship === 'following' ? 'followed' : what}.`
            : 'None of your accounts keeps a list the hub can read yet.'}
        </p>
      )}
      {all.length > 0 && !rows.length && <p class="inbox-empty">Nobody on this list matches “{q.trim()}”.</p>}
      {rows.map((row) => (
        <LinkRowView
          key={row.key}
          row={row}
          relationship={relationship}
          active={!!active && (active === row.personId || active === row.identityId)}
          dots={dots}
          onEnd={(l) => setEnding({ identityId: l.identityId, accountId: l.accountId, relationship: l.relationship })}
        />
      ))}
      {ending && <RemoveDialog {...ending} onClose={() => setEnding(null)} onDone={() => links.reload()} />}
    </div>
  );
}
