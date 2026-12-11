/**
 * Frozen archive UI (docs/servers.md): Leave & Freeze modal, Edit Invite modal, FrozenBar (bottom of frozen chats),
 * FrozenSpaceCard (PlaceProfile), and 1-click Rejoin / Delete Archive actions.
 */
import './FrozenParts.css';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, normalizePlaceInvite } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { ago, fullTime } from '../format.ts';
import { canIndex, startIndexing } from '../indexjobs.ts';
import { convsUnder, netName } from '../model.ts';
import { openEditInvite, rejoinAccounts, routeShowsPlace } from '../servers.ts';
import { askConfirm } from '../confirm.ts';
import { api, db, go, patchPlaces, rev, route, toast } from '../state.ts';
import { Avatar, Modal } from './bits.tsx';
import { copy } from './ContextMenu.tsx';
import { Icon } from './icons.tsx';
import { Segmented } from './kit/index.ts';
import { Loading } from './Loader.tsx';
import { openPalette } from './Palette.tsx';
import { Card } from './ProfileShell.tsx';

const SOURCE_LABEL: Record<P.PlaceInviteSource, string> = {
  vanity: 'Vanity · never expires',
  created: 'Created invite',
  existing: 'Server invite',
  joined: 'Joined via',
  manual: 'Saved invite',
};

/** Short display of an invite URL (strips https:// for compact chips). */
function shortInvite(url: string): string {
  return url.replace(/^https?:\/\//i, '');
}

/** Rejoin a frozen server or group using its remembered invite link. */
export async function rejoinPlace(
  kind: 'space' | 'conversation',
  id: string,
  name: string,
  network: P.Network,
  frozen: P.FrozenPlaceView,
  preferredAccountId?: string,
): Promise<boolean> {
  const accs = rejoinAccounts(network, db.accounts, preferredAccountId ?? frozen.accountId);
  if (!accs.length) {
    toast({ kind: 'error', title: `Cannot rejoin ${name}`, body: `Connect a ${netName(network)} account that can join invites first.` });
    return false;
  }
  const url = frozen.invite?.url;
  if (!url) {
    toast({ kind: 'info', title: 'No invite code saved yet', body: 'Paste an invite link or code to rejoin.' }, 3000);
    openEditInvite(kind, id, name, network, null);
    return false;
  }
  const norm = normalizePlaceInvite(network, url);
  if (!norm) {
    toast({ kind: 'error', title: 'Saved invite link is invalid', body: 'Edit the invite code and try again.' });
    openEditInvite(kind, id, name, network, url);
    return false;
  }
  const acc = accs[0]!;
  try {
    const preview = await api<P.AddPreviewView>('/api/add/resolve', { body: { accountId: acc.id, ref: norm.ref } });
    if (preview.joined) {
      toast({ kind: 'info', title: `Already in ${name}`, body: '' }, 2000);
      return true;
    }
    const action: P.AddAction | null = preview.actions.includes('join') ? 'join' : preview.actions.includes('ask') ? 'ask' : null;
    if (!action) {
      openPalette({ kind: 'new' }, url);
      return false;
    }
    const res = await api<P.AddResultView>('/api/add', { body: { accountId: acc.id, ref: norm.ref, action } });
    if (res.check) {
      toast({ kind: 'info', title: `${netName(network)} wants a ${res.check} check first`, body: 'Complete it from the New/Join dialog or Live View.' }, 5000);
      openPalette({ kind: 'new' }, url);
      return false;
    }
    if (res.confirm) {
      openPalette({ kind: 'new' }, url);
      return false;
    }
    if (res.pending) {
      toast({ kind: 'info', title: `Asked to join ${name}`, body: 'Waiting for admins to approve.' }, 3500);
      return true;
    }
    toast({ kind: 'info', title: `Rejoined ${name}`, body: `Archive unfrozen on ${acc.label} — live sync resumed.` }, 3500);
    return true;
  } catch (e) {
    toast({ kind: 'error', title: `Could not rejoin ${name}`, body: (e as Error).message });
    openEditInvite(kind, id, name, network, url);
    return false;
  }
}

/** Permanently delete a frozen archive and its stored messages after confirmation. */
export async function purgePlaceArchive(kind: 'space' | 'conversation', id: string, name: string): Promise<boolean> {
  const noun = kind === 'space' ? 'server' : 'conversation';
  const ok = await askConfirm({
    title: `Delete archive of ${name}?`,
    body: `Permanently delete the frozen archive of ${name}?\n\nAll stored messages for this ${noun} will be removed from dither-chat. This cannot be undone.`,
    confirmLabel: 'Delete archive',
    danger: true,
  });
  if (!ok) return false;
  const spaceConvs = kind === 'space' ? new Set(convsUnder(id).map((c) => c.id)) : undefined;
  try {
    await api(`/api/${kind === 'space' ? 'spaces' : 'conversations'}/${id}/archive`, { method: 'DELETE' });
    toast({ kind: 'info', title: `Deleted archive of ${name}`, body: '' }, 2500);
    if (routeShowsPlace(route.value, kind, id, spaceConvs)) go({ view: 'inbox' });
    return true;
  } catch (e) {
    toast({ kind: 'error', title: `Could not delete archive`, body: (e as Error).message });
    return false;
  }
}

// ---------------------------------------------------------------- Leave & Freeze modal

export function LeaveSpaceModal({ spaceId, accountId, onClose }: { spaceId: string; accountId?: string; onClose: () => void }) {
  rev.value;
  const space = db.spaces.get(spaceId);
  const [info, setInfo] = useState<P.SpaceLeaveInfoView | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [keep, setKeep] = useState(true);
  const [inviteDraft, setInviteDraft] = useState('');
  const [inviteEdited, setInviteEdited] = useState(false);
  const [createInvite, setCreateInvite] = useState(true);
  const [hideAfter, setHideAfter] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setInfo(null);
    setLoadErr(null);
    const q = accountId ? `?account=${encodeURIComponent(accountId)}` : '';
    api<P.SpaceLeaveInfoView>(`/api/spaces/${spaceId}/leave-info${q}`)
      .then((v) => {
        setInfo(v);
        setInviteDraft(v.invite?.url ?? '');
        setInviteEdited(false);
        setCreateInvite(!v.invite || v.invite.expiresAt != null);
      })
      .catch((e: Error) => setLoadErr(e.message));
  }, [spaceId, accountId]);

  if (!space) return null;
  const noun = space.network === 'discord' ? 'server' : NETWORK_META[space.network].spaceNoun;
  const effectiveAccId = info?.accountId ?? accountId ?? space.accountIds[0];
  const acc = effectiveAccId ? db.accounts.get(effectiveAccId) : null;
  const otherAccs = space.accountIds.filter((id) => id !== effectiveAccId).map((id) => db.accounts.get(id)?.label).filter(Boolean) as string[];
  const lastAccount = otherAccs.length === 0;
  const canLeave = info?.leaving?.can !== false;
  const trimmedInvite = inviteDraft.trim();
  const parsedInvite = trimmedInvite ? normalizePlaceInvite(space.network, trimmedInvite) : null;
  const inviteInvalid = !!trimmedInvite && !parsedInvite;
  const hasPermanentInvite = !!info?.invite && info.invite.expiresAt == null;
  const showCreateBox = !!info?.canCreateInvite && !trimmedInvite && !hasPermanentInvite;
  const capWarn = info?.accountSpaceCap != null && info.accountSpaceCount >= Math.floor(info.accountSpaceCap * 0.9);

  const submit = async (keepArchive: boolean) => {
    if (!keepArchive && lastAccount) {
      const ok = await askConfirm({
        title: `Leave ${space.name} and delete messages?`,
        body: `Leave ${space.name} and permanently delete ${info?.storedMessages.toLocaleString() ?? 'all'} stored messages?\n\nThis cannot be undone.`,
        confirmLabel: 'Leave & delete',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    const spaceConvs = new Set(convsUnder(spaceId).map((c) => c.id));
    try {
      const body: P.LeaveRequest = {
        ...(effectiveAccId ? { accountId: effectiveAccId } : {}),
        keep: keepArchive,
        ...(trimmedInvite && (inviteEdited || !info?.invite) ? { inviteUrl: trimmedInvite, inviteSource: 'manual' } : {}),
        ...(keepArchive && showCreateBox && createInvite ? { createInvite: true } : {}),
      };
      const res = await api<P.LeaveResult>(`/api/spaces/${spaceId}/leave`, { body });
      if (res.frozen && hideAfter) patchPlaces([{ kind: 'space', id: spaceId, hidden: true }]);
      const sub = res.frozen
        ? [res.invite ? `Invite saved: ${shortInvite(res.invite.url)}` : 'No invite saved', res.inviteError].filter(Boolean).join(' · ')
        : !lastAccount
          ? `Still active on ${otherAccs.join(', ')}`
          : 'Stored history removed';
      toast({ kind: 'info', title: res.frozen ? `Left & froze ${space.name}` : `Left ${space.name}`, body: sub }, 4000);
      onClose();
      if ((!res.frozen || hideAfter) && lastAccount && routeShowsPlace(route.value, 'space', spaceId, spaceConvs)) go({ view: 'inbox' });
    } catch (e) {
      toast({ kind: 'error', title: `Could not leave ${space.name}`, body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={lastAccount ? `Leave & freeze ${noun}` : `Leave ${noun}`} onClose={onClose}>
      <div class="frz-modal">
        <div class="frz-head">
          <Avatar id={space.id} name={space.name} url={space.icon} size={42} square network={space.network} />
          <div class="frz-head-text">
            <h3>{space.name}</h3>
            <div class="frz-head-sub">
              <span>
                {netName(space.network)}
                {acc ? ` · ${acc.label}` : ''}
              </span>
              {info && info.storedMessages > 0 && (
                <span>
                  {info.storedChannels} {info.storedChannels === 1 ? 'channel' : 'channels'} · {info.storedMessages.toLocaleString()} stored {info.storedMessages === 1 ? 'message' : 'messages'}
                </span>
              )}
            </div>
          </div>
          {info?.accountSpaceCap != null && (
            <span class={`frz-cap ${capWarn ? 'warn' : ''}`} title={`${netName(space.network)} community limit for ${acc?.label ?? 'this account'}`}>
              {info.accountSpaceCount} → {Math.max(0, info.accountSpaceCount - 1)} / {info.accountSpaceCap}
            </span>
          )}
        </div>

        {!info && !loadErr && <Loading inline label={`Checking ${netName(space.network)}…`} />}
        {loadErr && (
          <p class="frz-error">
            <Icon name="alert" size={14} /> {loadErr}
          </p>
        )}
        {info?.stale && (
          <p class="frz-warn">
            <Icon name="alert" size={14} /> {info.stale}
          </p>
        )}

        {info && !canLeave ? (
          <>
            <div class="frz-box">
              <p class="frz-error">
                <Icon name="lock" size={14} /> {info.leaving?.reason ?? `You cannot leave this ${noun} from here.`}
              </p>
            </div>
            <div class="frz-foot">
              <div class="frz-foot-right">
                <button class="btn primary small" onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          </>
        ) : (
          info && (
            <>
              {!lastAccount && (
                <p class="frz-hint">
                  Leaving on <b>{acc?.label}</b> only. Still active on {otherAccs.join(', ')}, so this {noun} stays live.
                </p>
              )}

              {lastAccount && (
                <div class={`frz-box ${keep ? 'ice' : ''}`}>
                  <label class="frz-check">
                    <input type="checkbox" checked={keep} onChange={(e) => setKeep((e.target as HTMLInputElement).checked)} />
                    <span class="frz-check-text">
                      <b>Keep frozen archive (read-only)</b>
                      <span class="frz-hint">
                        {info.storedMessages > 0
                          ? `Keep ${info.storedMessages.toLocaleString()} stored messages across ${info.storedChannels} channels browsable and searchable after leaving.`
                          : 'Keep this server in your archive list with its remembered invite so you can rejoin in one click.'}
                      </span>
                    </span>
                  </label>
                  {keep && canIndex('space', spaceId) && (
                    <div class="frz-row">
                      <button
                        type="button"
                        class="btn ghost small"
                        onClick={() => {
                          onClose();
                          startIndexing('space', spaceId);
                        }}
                      >
                        <Icon name="archive" size={13} /> Index full history first…
                      </button>
                    </div>
                  )}
                  {!keep && (
                    <p class="frz-warn">
                      <Icon name="alert" size={14} /> Stored messages in this {noun} will be deleted from dither-chat when you leave.
                    </p>
                  )}
                </div>
              )}

              <div class="frz-box">
                <div class="frz-box-head">
                  <b>Remembered rejoin invite</b>
                  {info.invite ? (
                    <span class="frz-badge">
                      <Icon name="link" size={11} /> {SOURCE_LABEL[info.invite.source]}
                      {info.invite.expiresAt ? ` · expires ${ago(info.invite.expiresAt)}` : ''}
                    </span>
                  ) : (
                    <span class="frz-badge muted">None saved yet</span>
                  )}
                </div>
                <input
                  class="frz-input"
                  aria-label="Rejoin invite link or code"
                  placeholder={space.network === 'discord' ? 'https://discord.gg/code or bare invite code' : `Paste a ${netName(space.network)} invite link`}
                  value={inviteDraft}
                  onInput={(e) => {
                    setInviteDraft((e.target as HTMLInputElement).value);
                    setInviteEdited(true);
                  }}
                />
                {inviteInvalid && (
                  <p class="frz-error">
                    <Icon name="alert" size={13} /> Not a valid {netName(space.network)} invite link or code.
                  </p>
                )}
                {showCreateBox && (
                  <label class="frz-check">
                    <input type="checkbox" checked={createInvite} onChange={(e) => setCreateInvite((e.target as HTMLInputElement).checked)} />
                    <span class="frz-check-text">
                      <b>Create a never-expiring invite before leaving</b>
                      <span class="frz-hint">Generates an unlimited invite on {netName(space.network)} right before leaving and saves it locally.</span>
                    </span>
                  </label>
                )}
                {!showCreateBox && !trimmedInvite && !hasPermanentInvite && info.createInviteReason && <p class="frz-hint">{info.createInviteReason}</p>}
              </div>

              {lastAccount && keep && (
                <div class="frz-row">
                  <span class="frz-hint">After leaving:</span>
                  <Segmented
                    role="radiogroup"
                    aria-label="Archive placement"
                    value={hideAfter}
                    onChange={setHideAfter}
                    options={[
                      {
                        value: false,
                        label: (
                          <>
                            <Icon name="snowflake" size={12} /> Frozen shelf
                          </>
                        ),
                      },
                      {
                        value: true,
                        label: (
                          <>
                            <Icon name="eyeOff" size={12} /> Hidden
                          </>
                        ),
                      },
                    ]}
                  />
                </div>
              )}

              {info.leaving?.warning && (
                <p class="frz-warn">
                  <Icon name="alert" size={14} /> {info.leaving.warning}
                </p>
              )}

              <div class="frz-foot">
                {lastAccount && keep && (
                  <button type="button" class="frz-danger-link" disabled={busy} onClick={() => void submit(false)}>
                    Leave & delete history
                  </button>
                )}
                <div class="frz-foot-right">
                  <button type="button" class="btn ghost small" disabled={busy} onClick={onClose}>
                    Cancel
                  </button>
                  <button type="button" class={`btn small ${keep && lastAccount ? 'primary' : 'danger'}`} disabled={busy || inviteInvalid} onClick={() => void submit(keep)}>
                    {busy ? (
                      'Leaving…'
                    ) : lastAccount && keep ? (
                      <>
                        <Icon name="snowflake" size={13} /> Leave & Freeze
                      </>
                    ) : (
                      `Leave ${noun}`
                    )}
                  </button>
                </div>
              </div>
            </>
          )
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- Edit Invite modal

export function EditInviteModal({
  kind,
  id,
  name,
  network,
  current,
  onClose,
}: {
  kind: 'space' | 'conversation';
  id: string;
  name: string;
  network: P.Network;
  current?: string | null;
  onClose: () => void;
}) {
  rev.value;
  const [raw, setRaw] = useState(current ?? '');
  const [busy, setBusy] = useState(false);
  const frozen = kind === 'space' ? db.spaces.get(id)?.frozen : db.conversations.get(id)?.frozen;
  const parsed = raw.trim() ? normalizePlaceInvite(network, raw) : null;
  const invalid = !!raw.trim() && !parsed;

  const save = async (andRejoin: boolean) => {
    if (!parsed) return;
    setBusy(true);
    try {
      const saved = await api<P.PlaceInviteView>(`/api/${kind === 'space' ? 'spaces' : 'conversations'}/${id}/invite`, { method: 'PUT', body: { url: raw.trim() } });
      toast({ kind: 'info', title: 'Invite saved', body: shortInvite(saved.url) }, 2500);
      onClose();
      if (andRejoin && frozen) await rejoinPlace(kind, id, name, network, { ...frozen, invite: saved });
    } catch (e) {
      toast({ kind: 'error', title: 'Could not save invite', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    try {
      await api(`/api/${kind === 'space' ? 'spaces' : 'conversations'}/${id}/invite`, { method: 'DELETE' });
      toast({ kind: 'info', title: 'Invite cleared', body: '' }, 2000);
      onClose();
    } catch (e) {
      toast({ kind: 'error', title: 'Could not clear invite', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Rejoin invite: ${name}`} onClose={onClose}>
      <form
        class="frz-modal"
        onSubmit={(e) => {
          e.preventDefault();
          void save(false);
        }}
      >
        <p class="frz-hint">Stored locally in dither-chat so you can rejoin {name} in one click whenever you want.</p>
        <input
          class="frz-input"
          autoFocus
          aria-label="Invite link or code"
          placeholder={network === 'discord' ? 'https://discord.gg/code or bare code' : `Paste a ${netName(network)} invite link`}
          value={raw}
          onInput={(e) => setRaw((e.target as HTMLInputElement).value)}
        />
        {invalid && (
          <p class="frz-error">
            <Icon name="alert" size={13} /> Not a valid {netName(network)} invite link or code.
          </p>
        )}
        <div class="frz-foot">
          {current && (
            <button type="button" class="frz-danger-link" disabled={busy} onClick={() => void clear()}>
              Clear invite
            </button>
          )}
          <div class="frz-foot-right">
            <button type="button" class="btn ghost small" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn ghost small" disabled={busy || !parsed}>
              Save
            </button>
            {frozen && (
              <button type="button" class="btn primary small" disabled={busy || !parsed} onClick={() => void save(true)}>
                <Icon name="plus" size={13} /> Save & Rejoin
              </button>
            )}
          </div>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- FrozenBar (timeline bottom)

export function FrozenBar({
  kind,
  id,
  name,
  network,
  frozen,
}: {
  kind: 'space' | 'conversation';
  id: string;
  name: string;
  network: P.Network;
  frozen: P.FrozenPlaceView;
}) {
  const [busy, setBusy] = useState(false);
  const invite = frozen.invite;
  const doRejoin = async () => {
    setBusy(true);
    try {
      await rejoinPlace(kind, id, name, network, frozen);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="frz-bar" role="region" aria-label="Frozen archive">
      <div class="frz-bar-info">
        <span class="frz-bar-ico" aria-hidden="true">
          <Icon name="snowflake" size={16} />
        </span>
        <div class="frz-bar-text">
          <span class="frz-bar-title">Frozen archive · Read-only</span>
          <span class="frz-bar-sub" title={fullTime(frozen.at)}>
            Left {ago(frozen.at)} · stored messages remain readable & searchable
          </span>
        </div>
      </div>
      <div class="frz-bar-actions">
        {invite ? (
          <>
            <button class="frz-invite-chip" title={`Copy invite (${SOURCE_LABEL[invite.source]})`} onClick={() => copy(invite.url, 'Invite link copied')}>
              <Icon name="link" size={12} />
              <span>{shortInvite(invite.url)}</span>
            </button>
            <button class="icon-btn small" title="Edit invite code" aria-label="Edit invite code" onClick={() => openEditInvite(kind, id, name, network, invite.url)}>
              <Icon name="pencil" size={13} />
            </button>
          </>
        ) : (
          <button class="btn ghost small" onClick={() => openEditInvite(kind, id, name, network, null)}>
            <Icon name="link" size={13} /> Add invite code…
          </button>
        )}
        <button class="btn primary small" disabled={busy} onClick={() => void doRejoin()}>
          <Icon name="plus" size={13} /> {busy ? 'Rejoining…' : 'Rejoin'}
        </button>
        <button class="icon-btn small" title="Delete stored archive…" aria-label="Delete stored archive" onClick={() => void purgePlaceArchive(kind, id, name)}>
          <Icon name="trash" size={14} />
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- FrozenSpaceCard (PlaceProfile)

export function FrozenSpaceCard({
  kind,
  id,
  name,
  network,
  frozen,
}: {
  kind: 'space' | 'conversation';
  id: string;
  name: string;
  network: P.Network;
  frozen: P.FrozenPlaceView;
}) {
  const [busy, setBusy] = useState(false);
  const invite = frozen.invite;
  return (
    <Card title="Frozen archive" icon="snowflake">
      <p class="frz-hint">
        Left {fullTime(frozen.at)}. Stored messages and channels stay readable and searchable locally. Rejoining resumes live sync automatically.
      </p>
      {invite ? (
        <div class="frz-row frz-card-invite">
          <button class="frz-invite-chip" title="Copy invite link" onClick={() => copy(invite.url, 'Invite link copied')}>
            <Icon name="link" size={12} />
            <span>{shortInvite(invite.url)}</span>
          </button>
          <span class="frz-badge">{SOURCE_LABEL[invite.source]}</span>
        </div>
      ) : (
        <p class="frz-hint frz-card-empty">No invite code saved yet.</p>
      )}
      <div class="frz-card-actions">
        <button
          class="btn primary small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await rejoinPlace(kind, id, name, network, frozen);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Icon name="plus" size={13} /> {busy ? 'Rejoining…' : 'Rejoin'}
        </button>
        <button class="btn ghost small" onClick={() => openEditInvite(kind, id, name, network, invite?.url)}>
          <Icon name="pencil" size={13} /> {invite ? 'Edit code' : 'Add code'}
        </button>
        <button class="btn ghost small danger" onClick={() => void purgePlaceArchive(kind, id, name)}>
          <Icon name="trash" size={13} /> Delete archive…
        </button>
      </div>
    </Card>
  );
}
