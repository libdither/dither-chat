/**
 * People and your own profile where the network lets you do more from here (docs/profile.md, Signal): safety numbers
 * to compare and mark verified, blocking someone or a group, and your own name, emoji, picture and username. Each
 * shows only where an account's capabilities or its profile's `editable` say so.
 */
import { http } from '@dither-chat/protocol';
import './Profile.css';
import type * as P from '@dither-chat/protocol';
import { canReadSafety } from '../system.ts';
import type { SafetyFocus } from '../routes.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { renderSVG } from 'uqr';
import { ago } from '../format.ts';
import { netName } from '../model.ts';
import { askConfirm } from '../confirm.ts';
import { callEndpoint, api, db, eventHooks, freshHooks, isSelfIdentity, metaRev, toast } from '../state.ts';
import type { MenuEntry } from './menuState.tsx';
import { Icon } from './icons.tsx';
import { Card, Tag } from './ProfileShell.tsx';
import './QrCodes.css';

/** Some account on this network can do it. */
const can = (network: P.Network, cap: P.Capability) => [...db.accounts.values()].some((a) => a.network === network && a.capabilities.includes(cap));

/** The digits as Signal shows them: 12 groups of 5. */
export const safetyGroups = (digits: string) => digits.match(/.{1,5}/g) ?? [];

/** A QR code of the bytes Signal's own code holds, for their phone to scan. */
async function bytesQr(base64: string): Promise<string> {
  const bytes = [...atob(base64)].map((c) => c.charCodeAt(0));
  return renderSVG(bytes, { ecc: 'M', border: 4, whiteColor: '#ffffff', blackColor: '#000000' }).replace('<svg ', '<svg shape-rendering="crispEdges" ');
}

/**
 * Your safety number with them on each network that has one: compare the digits with theirs, or let their phone scan
 * the code, then mark it verified. A number that changed since says so; a new key after you verified is unverified.
 */
export function SafetyCard({ abouts, name, onChanged }: { abouts: P.PersonAboutView[]; name: string; onChanged: (a: P.PersonAboutView) => void }) {
  const withSafety = abouts.filter((a) => a.safety && can(a.network, 'safetyNumbers'));
  if (!withSafety.length) return null;
  return (
    <Card title="Safety number" icon="lock" class="pf-safety">
      {withSafety.map((a) => (
        <SafetyNumber a={a} name={name} label={withSafety.length > 1} onChanged={onChanged} />
      ))}
    </Card>
  );
}

/** A deep link may point to one of several Signal identities on this person's profile. */
export function FocusedSafety({ scope, name }: { scope: SafetyFocus; name: string }) {
  metaRev.value;
  const { accountId, conversationId, peer } = scope;
  const account = db.accounts.get(accountId);
  const chat = db.conversations.get(conversationId);
  const available = canReadSafety(chat, account) && !isSelfIdentity(peer) && chat?.participantIds.includes(peer);
  const [current, setCurrent] = useState<{ about: P.PersonAboutView; life: AbortSignal }>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // The live trust acknowledgement may arrive on either side of the verification response.
  type Save = { expected: 'verified' | 'cleared'; recheck: boolean };
  const trust = useRef<'reading' | 'verified' | 'cleared' | 'unavailable' | Save>('reading');
  const unavailable = (reason: string) => {
    trust.current = reason ? 'unavailable' : 'reading';
    setCurrent(undefined);
    setError(reason);
  };
  const beginSave = (verify: boolean) => {
    const pending: Save = { expected: verify ? 'verified' : 'cleared', recheck: false };
    trust.current = pending;
    // Another tab may have reversed this action before its response arrived. In that
    // case a fresh read replaces both the response and its success announcement.
    return () => {
      if (!pending.recheck) return true;
      unavailable('');
      setReload(n => n + 1);
      return false;
    };
  };
  const accept = (a: P.PersonAboutView, life: AbortSignal, failure: string) => {
    if (a.accountId !== accountId || a.identityId !== peer || !a.safety || a.stale) return unavailable(failure);
    trust.current = a.safety.trust === 'verified' ? 'verified' : 'cleared';
    setCurrent({ about: a, life });
  };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: 'center' });
  }, []);
  useEffect(() => {
    if (!available) return unavailable('');
    // Retire the displayed digits, their confirmation and any outstanding response together.
    let request: AbortController;
    const refresh = () => {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      unavailable('');
      void callEndpoint(http.readSafety, { params: { id: peer }, query: { accountId, conversationId } }).then(a => {
        if (!signal.aborted) accept(a, signal, 'No current safety number available.');
      }, e => !signal.aborted && unavailable(e.message || 'Could not load the safety number.'));
    };
    const onEvent = (ev: P.ClientEvent) => {
      if (ev.t !== 'message' || !ev.live) return;
      const m = ev.message;
      if (m.conversationId !== conversationId) return;
      const items = m.system?.find(o => o.account === accountId)?.event.items;
      if (items?.some(i => {
        if (i.kind !== 'safety' || i.peer !== peer) return false;
        if (i.event === 'changed') return true;
        if (typeof trust.current === 'object') {
          if (i.event !== trust.current.expected) trust.current.recheck = true;
          return false;
        }
        return trust.current !== 'unavailable' && trust.current !== i.event;
      })) refresh();
    };
    eventHooks.add(onEvent);
    freshHooks.add(refresh);
    refresh();
    return () => {
      request.abort();
      eventHooks.delete(onEvent);
      freshHooks.delete(refresh);
    };
  }, [available, peer, accountId, conversationId, reload]);
  return (
    <div ref={ref} tabIndex={-1} class="pf-notice-focus">
      <Card title="Safety number" icon="lock" class="pf-safety">
        <p class="pf-hint">{name} · {account?.label ?? 'Account unavailable'}</p>
        {available && current?.about.safety ? <SafetyNumber key={current.about.safety.digits} a={current.about} scope={scope}
          life={current.life} name={name} label={false} beginSave={beginSave} onUnavailable={unavailable}
          onChanged={a => accept(a, current.life, 'Signal accepted the change, but the current safety number could not be loaded.')} />
          : <p role="status">{!available ? 'Unavailable on this account.' : error || 'Getting the current safety number…'}</p>}
        {available && error && <button class="btn ghost small" onClick={() => setReload(n => n + 1)}>Reload safety number</button>}
      </Card>
    </div>
  );
}

function SafetyNumber({ a, name, label, onChanged, scope, life, beginSave, onUnavailable }: {
  scope?: SafetyFocus; life?: AbortSignal; a: P.PersonAboutView; name: string; label: boolean;
  beginSave?: (verify: boolean) => () => boolean; onChanged: (a: P.PersonAboutView) => void; onUnavailable?: (reason: string) => void;
}) {
  const s = a.safety!;
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const net = netName(a.network);
  const act = async (body: { safetyNumber: string } | { clear: true }, done: string) => {
    if (life?.aborted) return;
    const acceptResult = beginSave?.('safetyNumber' in body);
    setBusy(true);
    try {
      const params = { id: a.identityId };
      const updated = scope
        ? await callEndpoint(http.verifySafety, { params, body: { ...body, accountId: scope.accountId, conversationId: scope.conversationId } })
        : await callEndpoint(http.verifyIdentity, { params, body });
      if (life?.aborted || acceptResult?.() === false) return;
      if (scope && (updated.accountId !== scope.accountId || updated.identityId !== scope.peer)) throw new Error('Safety number unavailable');
      onChanged(updated);
      if (scope && (updated.stale || updated.safety?.digits !== s.digits || (updated.safety.trust === 'verified') !== ('safetyNumber' in body))) return;
      toast({ kind: 'info', title: done, body: '' }, 2500);
    } catch (e) {
      if (life?.aborted || acceptResult?.() === false) return;
      // A rejection can mean that these digits changed. Only a fresh read can restore the controls.
      if (onUnavailable) onUnavailable((e as Error).message || 'Unable to confirm the change.');
      else toast({ kind: 'error', title: 'That did not work', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const verify = () =>
    void askConfirm({
      title: 'Mark safety number verified?',
      body: `Mark your safety number with ${name} on ${net} verified?\n\nOnly after you compared these digits with the ones ${name} sees, in person or on a call you trust, or their phone scanned this code.`,
      confirmLabel: 'Mark verified',
    }, life).then((ok) => ok && void act({ safetyNumber: s.digits }, 'Marked verified'));
  const showQr = async () => {
    if (qr) return setQr(null);
    try {
      setQr(await bytesQr(s.scannable!));
    } catch {
      toast({ kind: 'error', title: 'Could not draw the code', body: '' });
    }
  };
  return (
    <div class="pf-safety-one" data-safety={a.identityId}>
      <div class="pf-safety-tags">
        {label && <Tag>{net}</Tag>}
        {s.trust === 'verified' ? (
          <Tag icon="check" tone="accent">
            Verified
          </Tag>
        ) : (
          <Tag tone="muted">Not verified</Tag>
        )}
        {s.changedAt && (
          <Tag icon="alert" tone="warn" title={new Date(s.changedAt).toLocaleString()}>
            Changed {ago(s.changedAt)}
          </Tag>
        )}
      </div>
      <div class="pf-safety-digits" aria-label={`Safety number ${s.digits}`}>
        {safetyGroups(s.digits).map((g) => (
          <code>{g}</code>
        ))}
      </div>
      {qr && <div class="qr-code pf-safety-qr" role="img" aria-label={`The code for ${name}'s phone to scan`} dangerouslySetInnerHTML={{ __html: qr }} />}
      <div class="btn-row">
        {s.scannable && (
          <button class="btn ghost small" onClick={() => void showQr()}>
            <Icon name="qr" size={13} /> {qr ? 'Hide the code' : 'Show the code'}
          </button>
        )}
        {s.trust === 'verified' ? (
          <button class="btn ghost small" disabled={busy} onClick={() => void act({ clear: true }, 'Verification cleared')}>
            Clear verification
          </button>
        ) : (
          <button class="btn small" disabled={busy} onClick={verify}>
            <Icon name="check" size={13} /> Mark as verified
          </button>
        )}
      </div>
      {s.changedAt && s.trust !== 'verified' && (
        <p class="pf-hint">Their safety number changed: they may have a new phone or reinstalled Signal. Compare it again before trusting anything sensitive.</p>
      )}
    </div>
  );
}

/**
 * Block or unblock each of their accounts where yours can (capability 'block'), for the profile's More menu. Blocked:
 * from their account's list, else what their profile said.
 */
export function blockEntries(ids: P.IdentityView[], links: P.PersonLinkView[], abouts: Record<string, P.PersonAboutView | undefined>, onDone: () => void): MenuEntry[] {
  return ids
    .filter((i) => can(i.network, 'block'))
    .map((i): MenuEntry => {
      const blocked = links.some((l) => l.identityId === i.id && l.relationship === 'blocked') || abouts[i.id]?.relationship === 'blocked';
      const net = netName(i.network);
      return blocked
        ? { label: `Unblock on ${net}`, icon: 'check', run: () => void blockIdentity(i, true, onDone) }
        : {
            label: `Block on ${net}…`,
            icon: 'x',
            danger: true,
            run: () =>
              void askConfirm({
                title: `Block on ${net}?`,
                body: `Block them on ${net}? Their messages and calls stop reaching you, here and on your phone.`,
                confirmLabel: `Block on ${net}`,
                danger: true,
              }).then((ok) => ok && void blockIdentity(i, false, onDone)),
          };
    });
}

async function blockIdentity(i: P.IdentityView, unblock: boolean, onDone: () => void) {
  try {
    await api(`/api/identities/${i.id}/block`, { body: { unblock } });
    toast({ kind: 'info', title: unblock ? 'Unblocked' : 'Blocked', body: '' }, 2500);
    onDone();
  } catch (e) {
    toast({ kind: 'error', title: unblock ? 'Could not unblock' : 'Could not block', body: (e as Error).message });
  }
}

/** Block or unblock a group from its page (About.blocked, capability 'block'). */
export function GroupBlock({ conversationId, network, blocked, onDone }: { conversationId: string; network: P.Network; blocked: boolean; onDone: () => void }) {
  metaRev.value; // what your accounts can do
  const [busy, setBusy] = useState(false);
  if (!can(network, 'block')) return null;
  const run = async () => {
    if (
      !blocked &&
      !(await askConfirm({
        title: `Block group on ${netName(network)}?`,
        body: `Block this group on ${netName(network)}? Its messages stop reaching you, here and on your phone; you stay in it.`,
        confirmLabel: 'Block group',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      await api(`/api/conversations/${conversationId}/block`, { body: { unblock: blocked } });
      toast({ kind: 'info', title: blocked ? 'Group unblocked' : 'Group blocked', body: '' }, 2500);
      onDone();
    } catch (e) {
      toast({ kind: 'error', title: blocked ? 'Could not unblock' : 'Could not block', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Blocking" icon="x">
      <p class="pf-hint">{blocked ? 'You blocked this group: nothing from it reaches you.' : 'Messages from this group reach you.'}</p>
      <button class={`btn small ${blocked ? '' : 'danger'}`} disabled={busy} onClick={() => void run()}>
        {blocked ? 'Unblock group' : 'Block group'}
      </button>
    </Card>
  );
}

/**
 * Your own profile beyond the bio, where the network's adapter can change it (PersonAbout.editable): your name, the
 * emoji by your bio, and your username with its link. Your picture is the page's big picture (PictureEditor.tsx).
 */
export function OwnProfileExtras({ identity, about, onSaved }: { identity: P.IdentityView; about?: P.PersonAboutView; onSaved: (a: P.PersonAboutView) => void }) {
  const editable = about?.editable ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [emoji, setEmoji] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  // Your picture is the page's big picture (PictureEditor.tsx).
  if (!editable.some((f) => f !== 'bio' && f !== 'avatar')) return null;
  const net = netName(identity.network);
  const put = async (what: string, body: P.ProfileEdit) => {
    setBusy(what);
    try {
      onSaved(await callEndpoint(http.editAbout, { params: { id: identity.id }, body }));
      return true;
    } catch (e) {
      toast({ kind: 'error', title: `${net} did not take it`, body: (e as Error).message });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const u = about?.username;
  return (
    <div class="pf-own-extras" data-own-profile={identity.network}>
      {editable.includes('name') && (
        <label class="pf-own-row">
          <span>Name on {net}</span>
          <input class="input" value={name ?? about?.displayName ?? ''} onInput={(e) => setName((e.target as HTMLInputElement).value)} aria-label={`Your name on ${net}`} />
          {name !== null && name.trim() !== (about?.displayName ?? '') && (
            <button class="btn small primary" disabled={!!busy || !name.trim()} onClick={async () => (await put('name', { name })) && setName(null)}>
              Save
            </button>
          )}
        </label>
      )}
      {editable.includes('emoji') && (
        <label class="pf-own-row">
          <span>Emoji by your About</span>
          <input class="input pf-own-emoji" value={emoji ?? about?.status?.emoji ?? ''} maxLength={16} onInput={(e) => setEmoji((e.target as HTMLInputElement).value)} aria-label={`The emoji by your About on ${net}`} />
          {emoji !== null && emoji.trim() !== (about?.status?.emoji ?? '') && (
            <button class="btn small primary" disabled={!!busy} onClick={async () => (await put('emoji', { emoji: emoji.trim() })) && setEmoji(null)}>
              Save
            </button>
          )}
        </label>
      )}
      {editable.includes('username') && (
        <div class="pf-own-row pf-own-username">
          <span>Username</span>
          {u && username === null ? (
            <>
              <code>{u.name}</code>
              <button class="btn small ghost" disabled={!!busy} onClick={() => setUsername('')}>
                Change
              </button>
              <button
                class="btn small ghost danger"
                disabled={!!busy}
                onClick={() =>
                  void askConfirm({
                    title: `Delete ${net} username?`,
                    body: `Delete your ${net} username? Its link and code stop working.`,
                    confirmLabel: 'Delete username',
                    danger: true,
                  }).then((ok) => ok && void put('username', { username: null }))
                }
              >
                Delete
              </button>
            </>
          ) : (
            <>
              <input class="input" placeholder="name" value={username ?? ''} onInput={(e) => setUsername((e.target as HTMLInputElement).value)} aria-label={`Your username on ${net}`} />
              <button class="btn small primary" disabled={!!busy || !(username ?? '').trim()} onClick={async () => (await put('username', { username: (username ?? '').trim() })) && setUsername(null)}>
                Set
              </button>
              {u && (
                <button class="btn small ghost" onClick={() => setUsername(null)}>
                  Cancel
                </button>
              )}
            </>
          )}
        </div>
      )}
      {editable.includes('username') && (
        <p class="pf-hint">
          {u?.link
            ? 'Use New → My code to share your username without your number.'
            : u
              ? `${net} shows a username's link only when it is set: set it again here for a link and code.`
              : `${net} adds a number after the name you pick (name.12).`}
        </p>
      )}
    </div>
  );
}
