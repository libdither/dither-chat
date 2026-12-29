/**
 * About and settings for a conversation or a space (docs/group-settings.md): what it is, who is in it with what
 * role, who may do what, its invite link and pinned messages, and its settings, each editable only where the
 * network says your account may, with the reason where it may not. The pieces here make up a place's profile page
 * (PlaceProfile.tsx, docs/profile.md).
 */
import type * as P from '@dither-chat/protocol';
import { ABOUT_LABEL, ABOUT_RULES, durationLabel, HISTORY_LABEL, JOIN_RULE_LABEL, noticeAccounts, WHO_LABEL } from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { authorName, identityName, plainBody } from '../model.ts';
import { askConfirm } from '../confirm.ts';
import { absorbIdentities, api, db, eventHooks, freshHooks, isSelfIdentity, metaRev, openProfile, toast } from '../state.ts';
import { getProfileSync, patchProfileCached, subscribeProfile } from '../profilecache.ts';
import { loadProfileBundle, profileCacheKey, profilePreview } from '../profileloader.ts';
import { Avatar } from './bits.tsx';
import { groups, Menuable, type MenuEntry, type MenuSpec } from './menuState.tsx';
import { noteTimer } from './Disappearing.tsx';
import { Icon } from './icons.tsx';
import { Picker } from './kit/index.ts';
import { identityMenu } from './menus.tsx';
import { QrImage } from './QrCodes.tsx';
import './About.css';

export type AboutTarget = { kind: 'conversation' | 'space'; id: string };


const BOOL_ON: Partial<Record<P.AboutKey, string>> = { nsfw: 'Age-restricted', announceOnly: 'Only admins', joinApproval: 'Admins approve', encrypted: 'On' };
const BOOL_OFF: Partial<Record<P.AboutKey, string>> = { nsfw: 'No', announceOnly: 'Everyone', joinApproval: 'No', encrypted: 'Off' };
const HINT: Partial<Record<P.AboutKey, string>> = {
  autoArchive: 'New threads hide themselves after this long without a message.',
  userLimit: 'How many can be in it at once.',
  bitrate: 'Higher sounds better and uses more data.',
  disappearing: 'New messages disappear after this long.',
  slowMode: 'How long members wait between messages.',
  nsfw: 'Members confirm their age before they see it.',
  announceOnly: 'Only admins can send messages.',
  joinApproval: 'People with the link wait for an admin to let them in.',
  encrypted: 'Once on, it cannot be turned off.',
};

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

/** The choices a select offers for a setting, with the current value kept even when the network's list lacks it. */
function choices(network: P.Network, key: P.AboutKey, current: unknown, options?: number[]): { value: string; label: string }[] {
  const r = ABOUT_RULES[network];
  const numbers = (xs?: number[]) => [...new Set([...(xs ?? []), ...(typeof current === 'number' ? [current] : [])])]
    .sort((a, b) => a - b).map(n => ({ value: String(n), label: valueText(key, n) }));
  if (key === 'disappearing' || key === 'slowMode') return numbers(r[key]);
  // The place's own choices where they differ (a voice channel's bitrate by its server's boosts).
  if (key === 'autoArchive' || key === 'userLimit' || key === 'bitrate') return numbers(options ?? r[key]);
  const labels = (values: Record<string, string>) => Object.entries(values).map(([value, label]) => ({ value, label }));
  if (key === 'editInfo' || key === 'addMembers') return labels(WHO_LABEL);
  if (key === 'joinRule') return labels(JOIN_RULE_LABEL);
  if (key === 'history') return labels(HISTORY_LABEL);
  return [];
}

const NUMERIC: P.AboutKey[] = ['disappearing', 'slowMode', 'autoArchive', 'userLimit', 'bitrate'];
const BOOLEAN: P.AboutKey[] = ['nsfw', 'announceOnly', 'joinApproval', 'encrypted'];
const TOP: P.AboutKey[] = ['name', 'topic', 'avatar'];

/** How recent a kept place About must be before opening the place skips asking the hub/network again. */
const PLACE_ABOUT_FRESH_MS = 5 * 60_000;
const UNAVAILABLE = 'Settings are unavailable on this account.';

// A pin can refer to another topic. Its current conversation must still
// be accessible, even when membership of the place itself hasn't changed.
function filterPins(v: P.AboutView, keep: (m: P.MessageView) => boolean | 'unpinned') {
  const pins = v.pinned;
  if (!pins?.messages.length) return v;
  let missing = pins.missing;
  const messages = pins.messages.filter(m => {
    const result = keep(m);
    if (!result) missing++;
    return result === true;
  });
  return messages.length === pins.messages.length ? v : { ...v, pinned: { ...pins, messages, missing } };
}

// During an initial load even the IDs may be unknown. Retain only the
// location, observer list and pin state, never a second copy of the body.
type PinState = { conversationId?: string; observers?: string[]; pinned?: boolean; retired?: boolean };
function keepPin(v: P.AboutView, pin: P.MessageView, current?: PinState) {
  if (!current) return true;
  if (current.conversationId !== pin.conversationId || (v.accountId && !current.observers?.includes(v.accountId))) return false;
  // An explicit network list can include messages without any local pin
  // event. Only a transition from a known pin establishes an unpin.
  return pin.pinned && !current.pinned ? 'unpinned' : true;
}

/**
 * A place's About, served immediately from the local profile cache (RAM/IndexedDB) and revalidated in the background
 * through one of your accounts (`as` picks which), plus a way to change one setting through it.
 */
export function useAbout(target: AboutTarget, account?: string) {
  const key = `${target.kind === 'space' ? 's' : 'c'}:${target.id}` as P.ProfileBundleKey;
  const [as, setAs] = useState<string | undefined>(account);
  const cKey = profileCacheKey(key, as);
  // A default route can switch accounts after a departure. A route opened
  // for a specific account cannot. Only an archive can show a former member's view.
  const place = target.kind === 'space' ? db.spaces.get(target.id) : db.conversations.get(target.id);
  const members = (place && ('vantages' in place ? place.vantages.map(v => v.accountId) : place.accountIds))?.filter(id => db.accounts.has(id)) ?? [];
  const archive = !as && !!place?.frozen;
  const available = !as || members.includes(as);
  const accepts = (id?: string | null) => archive || (as ? id === as : id ? members.includes(id) : !members.length);
  const usable = (v: P.AboutView) => available && accepts(v.accountId) && (!archive || (!v.canConfigure && !v.pinned?.canEdit));
  const cached = () => {
    const b = profilePreview(getProfileSync(cKey), cKey);
    return available && b?.kind === 'place' && accepts(b.accountId) && (!b.about || usable(b.about)) ? b : null;
  };
  const syncHit = cached();
  const full = syncHit?.coreOnly ? null : syncHit;

  const [view, setView] = useState<P.AboutView | null>(syncHit?.about ?? null);
  const [changes, setChanges] = useState<P.ChangeView[] | undefined>(full?.changes?.changes);
  const [stories, setStories] = useState<P.StoryView[] | undefined>(full?.stories);
  const [bundleLoading, setBundleLoading] = useState<boolean>(!full);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const path = `/api/${target.kind === 'space' ? 'spaces' : 'conversations'}/${target.id}/about`;
  const scope = useMemo(() => ({
    pins: new Map<string, PinState>(),
    current: syncHit?.about ?? null,
  }), [cKey, archive, JSON.stringify(members)]);
  const activeScope = useRef(scope);
  activeScope.current = scope;

  // Check before the loader publishes a bundle and again when receiving
  // shared cache updates or live About replies that started elsewhere.
  const reconcileAbout = (v: P.AboutView) => filterPins(v, pin => {
    const current = scope.pins.get(pin.id);
    const keep = keepPin(v, pin, current);
    if (current && keep !== true) current.retired = true;
    return keep;
  });
  const show = (v: P.AboutView, persist = true) => {
    if (!usable(v) || activeScope.current !== scope) return;
    const filtered = reconcileAbout(v);
    if (filtered !== v) persist = true;
    v = filtered;
    scope.current = v;
    if (v.identities?.length) absorbIdentities(v.identities, { overwrite: false, quietUnasked: true });
    if (!v.stale) noteTimer(v);
    setView(v);
    if (persist) {
      void patchProfileCached(cKey, (cur) => activeScope.current === scope && cur.kind === 'place' ? { ...cur, accountId: v.accountId, about: v } : null);
    }
  };
  useEffect(() => {
    let live = true;
    let liveAboutInFlight = false;
    let loading = 1;
    const loaded = () => {
      // Once all pending reads settle, only original IDs in this view can
      // be affected by ordinary updates. Keep known removals for late cache notifications.
      if (--loading) return;
      for (const [id, change] of scope.pins) if (!change.retired) scope.pins.delete(id);
    };
    let revision = 0;
    let pendingEvAt = 0;
    if (!available) {
      setView(null);
      setChanges(undefined);
      setStories(undefined);
      setBundleLoading(false);
      return;
    }
    setError(null);
    const initial = cached();
    scope.current = initial?.about ?? null;
    let latestAboutAt = scope.current?.fetchedAt ?? 0;
    setView(scope.current);
    const ready = initial?.coreOnly ? null : initial;
    setChanges(ready?.changes?.changes);
    setStories(ready?.stories);
    setBundleLoading(!ready);

    const applyBundle = (b: P.ProfileBundle | string) => {
      if (!live || typeof b === 'string' || b.kind !== 'place' || !accepts(b.accountId)) return null;
      if (b.about) {
        latestAboutAt = Math.max(latestAboutAt, b.about.fetchedAt);
        show(b.about, false);
      } else {
        revision++;
        scope.current = null;
        setView(null);
      }
      if (!b.coreOnly) {
        if (b.changes) setChanges(b.changes.changes);
        if (b.stories !== undefined) setStories(b.stories);
        setBundleLoading(false);
      }
      return b.about;
    };

    const askLiveIfNeeded = (kept: P.AboutView | null) => {
      if (kept && usable(kept) && !kept.stale && Date.now() - kept.fetchedAt < PLACE_ABOUT_FRESH_MS) return;
      liveAboutInFlight = true;
      loading++;
      const started = revision;
      api<P.AboutView>(`${path}${as ? `?account=${encodeURIComponent(as)}` : ''}`)
        .then((v) => {
          if (!live || started !== revision) return;
          if (!usable(v)) {
            if (!kept) setError(UNAVAILABLE);
            return;
          }
          latestAboutAt = Math.max(latestAboutAt, v.fetchedAt);
          show(v);
        })
        .catch((e: Error) => live && !kept && setError(e.message))
        .finally(() => {
          liveAboutInFlight = false;
          loaded();
          if (live && pendingEvAt > latestAboutAt) {
            pendingEvAt = 0;
            refresh();
          }
        });
    };

    const options = { accountId: as, reconcileAbout };
    void loadProfileBundle(key, { ...options, onCached: applyBundle }).then((res) => {
      if (!live) return;
      setBundleLoading(false);
      askLiveIfNeeded(applyBundle(res));
    }).finally(loaded);

    const unsub = subscribeProfile(cKey, applyBundle);
    const refresh = () => {
      loading++;
      void loadProfileBundle(key, { ...options, force: true }).then(applyBundle).finally(loaded);
    };
    const refreshPins = () => {
      if (!scope.current?.pinned && !loading && !scope.pins.size) return;
      revision++;
      refresh();
    };
    const onEv = (ev: P.ClientEvent) => {
      if (!live) return;
      const v = scope.current;
      if (ev.t === 'message' || ev.t === 'message.deleted') {
        const id = ev.t === 'message' ? ev.message.id : ev.id;
        const held = v?.pinned?.messages.find(m => m.id === id);
        const retired = scope.pins.get(id)?.retired;
        if (!held && !loading && !retired) return;
        const m = ev.t === 'message' && !ev.message.deleted ? ev.message : null;
        const update: PinState = m ? { conversationId: m.conversationId, observers: noticeAccounts(m), pinned: m.pinned, retired } : { retired };
        scope.pins.set(id, update);
        if (held && v && keepPin(v, held, update) !== true) show(v);
        if (retired && m?.pinned && !held) refresh();
        return;
      }
      if (ev.t !== 'about' || ev.targetKind !== target.kind || ev.targetId !== target.id) return;
      if (liveAboutInFlight) {
        if (ev.at > pendingEvAt) pendingEvAt = ev.at;
        return;
      }
      if (latestAboutAt < ev.at) refresh();
    };
    eventHooks.add(onEv);
    freshHooks.add(refreshPins);

    return () => {
      live = false;
      unsub();
      eventHooks.delete(onEv);
      freshHooks.delete(refreshPins);
    };
  }, [scope]);

  const change = async (c: P.AboutChange, what?: string) => {
    if (busy || !view || !usable(view) || archive || activeScope.current !== scope) return false;
    const accountId = view.accountId;
    setBusy(c.key);
    try {
      const v = await api<P.AboutView>(path, { body: { change: c, ...(accountId ? { accountId } : {}) } });
      show(v);
      if (what) toast({ kind: 'info', title: what, body: '' }, 2500);
      return true;
    } catch (e) {
      toast({ kind: 'error', title: `Could not change ${c.key === 'invite' ? 'the invite link' : c.key === 'pin' ? 'the pins' : ABOUT_LABEL[c.key as P.AboutKey].toLowerCase()}`, body: (e as Error).message });
      return false;
    } finally {
      setBusy(null);
    }
  };
  if (!available) return { view: null, changes: undefined, stories: undefined, bundleLoading: false,
    error: UNAVAILABLE, busy, as, setAs, change, replace: show };
  const visible = view && usable(view) ? filterPins(view, m => {
    if (m.deleted) return false;
    if (archive && m.conversationId === target.id) return true;
    const chat = db.conversations.get(m.conversationId);
    return !!view.accountId && noticeAccounts(m).includes(view.accountId) && !!chat?.vantages.some(v => v.accountId === view.accountId);
  }) : null;
  return { view: visible, changes, stories, bundleLoading, error, busy, as, setAs, change, replace: show };
}

/** The settings a network has here, beyond name, description and picture, that this About carries. */
export function settingKeys(network: P.Network, kind: AboutTarget['kind'], f: P.AboutFields): P.AboutKey[] {
  return (ABOUT_RULES[network][kind] as P.AboutKey[]).filter((k) => !TOP.includes(k) && f[k]);
}

/** "Who can do what", with a tick or a lock for you. */
export function RulesList({ rules }: { rules: P.AboutRule[] }) {
  return (
    <dl class="about-rules">
      {rules.map((r) => (
        <div class={`about-rule ${r.you ? 'you' : ''}`}>
          <dt>{r.what}</dt>
          <dd>
            {r.who}
            <span class="about-you" title={r.you ? 'You can' : 'You cannot'}>
              <Icon name={r.you ? 'check' : 'lock'} size={12} />
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Why a setting is locked, as a small line under it. */
export function Locked({ s }: { s?: P.AboutSetting }) {
  return s && !s.canEdit && s.reason ? (
    <small class="about-reason">
      <Icon name="lock" size={11} /> {s.reason}
    </small>
  ) : null;
}

export function EditableText({
  setting,
  fallback,
  label,
  multiline,
  big,
  busy,
  max,
  onSave,
}: {
  setting?: P.AboutSetting;
  fallback: string;
  label: string;
  multiline?: boolean;
  big?: boolean;
  busy?: boolean;
  max?: number;
  onSave: (v: string) => Promise<boolean>;
}) {
  // An empty answer where the hub knows one (a network that did not say) shows what the hub knows.
  const value = (setting?.value as string | null) || fallback;
  const [draft, setDraft] = useState<string | null>(null);
  const save = async () => {
    if (draft === null) return;
    if (draft.trim() === value.trim()) return setDraft(null);
    if (await onSave(draft.trim())) setDraft(null);
  };
  if (draft !== null) {
    const props = {
      class: `about-input ${big ? 'big' : ''}`,
      value: draft,
      maxLength: max,
      'aria-label': label,
      onInput: (e: Event) => setDraft((e.target as HTMLInputElement).value),
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setDraft(null));
        if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey) && !e.isComposing) (e.preventDefault(), void save());
      },
      ref: (el: HTMLInputElement | HTMLTextAreaElement | null) => el && document.activeElement !== el && el.focus(),
    };
    return (
      <div class={`about-edit ${multiline ? 'multi' : ''}`}>
        {multiline ? <textarea rows={3} {...(props as any)} /> : <input {...(props as any)} />}
        <div class="about-edit-btns">
          <button class="btn ghost small" onClick={() => setDraft(null)}>
            Cancel
          </button>
          <button class="btn primary small" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div class={`about-text ${big ? 'big' : ''} ${multiline ? 'multi' : ''}`}>
      {big ? <h2>{value}</h2> : <p>{value || <em>No description</em>}</p>}
      {setting?.canEdit ? (
        <button class="icon-btn small about-pencil" title={`Change the ${label.toLowerCase()}`} aria-label={`Change the ${label.toLowerCase()}`} onClick={() => setDraft(value)}>
          <Icon name="pencil" size={13} />
        </button>
      ) : (
        setting?.reason && (
          <span class="about-lock" title={setting.reason} aria-label={`${label}: ${setting.reason}`}>
            <Icon name="lock" size={12} />
          </span>
        )
      )}
    </div>
  );
}

export function SettingRow({ network, k, s, busy, onChange }: { network: P.Network; k: P.AboutKey; s: P.AboutSetting; busy: boolean; onChange: (v: unknown) => void }) {
  const id = `about-${k}`;
  let control;
  if (!s.canEdit) control = <span class="about-value">{valueText(k, s.value)}</span>;
  else if (s.writeOnly && BOOLEAN.includes(k)) {
    // It can be set but not read back (Signal's join approval): a choice, never a switch that pretends to know.
    control = (
      <Picker
        id={id}
        class="about-select"
        disabled={busy}
        scrub={false}
        aria-label={ABOUT_LABEL[k]}
        placeholder="Unknown: set it…"
        value=""
        onChange={(v) => onChange(v === 'on')}
        options={[
          { value: 'on', label: valueText(k, true) },
          { value: 'off', label: valueText(k, false) },
        ]}
      />
    );
  } else if (BOOLEAN.includes(k)) {
    const on = !!s.value;
    control = (
      <label class="about-switch">
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={on}
          disabled={busy}
          onChange={(e) => {
            const next = (e.target as HTMLInputElement).checked;
            (e.target as HTMLInputElement).checked = on;
            if (k === 'encrypted' && next) {
              void askConfirm({
                title: 'Turn on end-to-end encryption?',
                body: 'Turn on end-to-end encryption? It cannot be turned off again.',
                confirmLabel: 'Turn on encryption',
              }).then((ok) => ok && onChange(next));
              return;
            }
            onChange(next);
          }}
        />
        <span>{valueText(k, on)}</span>
      </label>
    );
  } else {
    const opts = choices(network, k, s.value, s.options);
    control = (
      <Picker
        id={id}
        class="about-select"
        disabled={busy}
        aria-label={ABOUT_LABEL[k]}
        placeholder={s.value === null ? 'Unknown' : undefined}
        value={s.value === null ? '' : String(s.value)}
        onChange={(v) => onChange(NUMERIC.includes(k) ? Number(v) : v)}
        options={opts.map((o) => ({ value: String(o.value), label: o.label }))}
      />
    );
  }
  return (
    <div class={`about-row ${s.canEdit ? 'editable' : 'locked'}`} data-key={k}>
      <div class="about-row-text">
        <label for={s.canEdit ? id : undefined}>
          <b>{ABOUT_LABEL[k]}</b>
        </label>
        {HINT[k] && s.canEdit && <small>{HINT[k]}</small>}
        {s.canEdit && s.reason && <small class="about-reason">{s.reason}</small>}
        <Locked s={s} />
      </div>
      <div class="about-row-control">
        {control}
        {!s.canEdit && !s.reason && (
          <span class="about-lock" title="You cannot change this">
            <Icon name="lock" size={12} />
          </span>
        )}
      </div>
    </div>
  );
}

export function InviteSection({ inv, busy, onChange }: { inv: P.AboutInvite; busy: boolean; onChange: (op: 'create' | 'revoke') => void }) {
  const [copied, setCopied] = useState(false);
  // The same link as a code (docs/add.md, "QR codes"); it never makes or changes the link.
  const [qr, setQr] = useState(false);
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (qr) section.current?.scrollIntoView({ block: 'nearest' });
  }, [qr]);
  return (
    <section class="about-section about-invite" ref={section}>
      <h3>Invite link</h3>
      {inv.link ? (
        <>
          <div class="about-invite-link">
            <button
              class="native-id about-link"
              title="Copy"
              onClick={() => {
                navigator.clipboard?.writeText(inv.link!);
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }}
            >
              <code>{inv.link}</code>
              <Icon name={copied ? 'check' : 'copy'} size={12} />
            </button>
            <button class="btn ghost small about-qr" aria-expanded={qr} onClick={() => setQr(!qr)}>
              <Icon name="qr" size={13} /> {qr ? 'Hide QR' : 'Show QR'}
            </button>
          </div>
          {qr && <QrImage text={inv.link} label="The invite link as a QR code" />}
        </>
      ) : (
        <p class="det-note">{inv.canCreate ? 'There is no link yet.' : 'No link you can see.'}</p>
      )}
      {(inv.canCreate || inv.canRevoke) && (
        <div class="btn-row">
          {inv.canCreate && (
            <button
              class="btn ghost small"
              disabled={busy}
              onClick={() => {
                if (!inv.link) return onChange('create');
                void askConfirm({
                  title: 'Make a new invite link?',
                  body: 'Make a new link? The old one stops working for everyone.',
                  confirmLabel: 'Reset link',
                  danger: true,
                }).then((ok) => ok && onChange('create'));
              }}
            >
              <Icon name={inv.link ? 'refresh' : 'link'} size={13} /> {inv.link ? 'Reset link' : 'Make a link'}
            </button>
          )}
          {inv.canRevoke && inv.link && (
            <button
              class="btn ghost small danger"
              disabled={busy}
              onClick={() =>
                void askConfirm({
                  title: 'Turn off invite link?',
                  body: 'Turn the link off? Nobody can join with it any more.',
                  confirmLabel: 'Turn off link',
                  danger: true,
                }).then((ok) => ok && onChange('revoke'))
              }
            >
              <Icon name="unlink" size={13} /> Turn off
            </button>
          )}
        </div>
      )}
      {inv.reason && !(inv.canCreate || inv.canRevoke) && (
        <small class="about-reason">
          <Icon name={inv.derived ? 'info' : 'lock'} size={11} /> {inv.reason}
        </small>
      )}
    </section>
  );
}

export function PinnedSection({ p, network, onOpen, onUnpin }: { p: NonNullable<P.AboutView['pinned']>; network: P.Network; onOpen: (m: P.MessageView) => void; onUnpin: (m: P.MessageView) => void }) {
  const total = p.messages.length + p.missing;
  return (
    <section class="about-section about-pinned">
      <h3>Pinned{total ? ` (${total})` : ''}</h3>
      {!total && <p class="det-note">Nothing is pinned.</p>}
      {p.messages.map((m) => (
        <div class="about-pin">
          <button class="about-pin-open" onClick={() => onOpen(m)} title="Go to the message">
            <b>{isSelfIdentity(m.authorId) ? 'You' : authorName(m.authorId)}</b>
            <span>{plainBody(m.body, network).slice(0, 160) || (m.attachments.length ? 'Attachment' : 'Message')}</span>
          </button>
          {p.canEdit && (
            <button class="icon-btn small" title="Unpin" aria-label="Unpin" onClick={() => onUnpin(m)}>
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
      ))}
      {p.missing > 0 && <p class="det-note">{p.missing === 1 ? 'One pinned message is' : `${p.missing} pinned messages are`} unavailable on this account.</p>}
      {!p.canEdit && p.reason && total > 0 && <Locked s={{ value: null, canEdit: false, reason: p.reason }} />}
    </section>
  );
}

const SHOWN = 120;

export function MembersSection({ m, adding, onAdd, extra }: { m: NonNullable<P.AboutView['members']>; adding?: P.AboutAdding; onAdd?: () => void; extra?: (member: NonNullable<P.AboutView['members']>['list'][number]) => MenuEntry[] }) {
  metaRev.value; // members' names, which also sort them
  const [all, setAll] = useState(false);
  // Grouped by role, highest first, as Discord's member list does.
  const sorted = [...m.list].sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0) || identityName(a.identityId).localeCompare(identityName(b.identityId)));
  const shown = all ? sorted : sorted.slice(0, SHOWN);
  const groups: { role: string; list: typeof shown }[] = [];
  for (const x of shown) {
    const role = x.role ?? 'Members';
    const g = groups.at(-1);
    if (g && g.role === role) g.list.push(x);
    else groups.push({ role, list: [x] });
  }
  const total = m.total ?? m.list.length;
  return (
    <section class="about-section about-members">
      <div class="about-members-head">
        <h3>Members ({total})</h3>
        {adding?.can && onAdd && (
          <button class="btn ghost small about-add-people" onClick={onAdd} title={adding.reason}>
            <Icon name="userPlus" size={13} /> {adding.mode === 'invite' ? 'Invite people' : 'Add people'}
          </button>
        )}
      </div>
      {adding && !adding.can && adding.reason && <Locked s={{ value: null, canEdit: false, reason: adding.reason }} />}
      {!m.complete && <p class="det-note">Showing the {m.list.length} the network has loaded.</p>}
      {groups.map((g) => (
        <div class="about-role">
          <h4>{g.role}</h4>
          {g.list.map((x) => {
            const i = db.identities.get(x.identityId);
            const p = i?.personId ? db.persons.get(i.personId) : null;
            const self = isSelfIdentity(x.identityId);
            const name = self ? `${identityName(x.identityId)} (you)` : (p?.name ?? identityName(x.identityId));
            return (
              <Menuable build={() => withExtra(identityMenu(x.identityId), extra?.(x) ?? [])}>
                {(ctx) => (
                  <button class="member" onClick={() => openProfile(x.identityId)} {...ctx}>
                    <Avatar id={p?.id ?? x.identityId} name={name} url={p?.avatar ?? i?.avatar} size={28} presence={self ? undefined : { identity: x.identityId }} />
                    <span>
                      <b style={x.color ? { color: x.color } : undefined}>{name}</b>
                      <small>{x.label ? `${x.label.emoji ?? ''} ${x.label.text ?? ''}`.trim() : (i?.handle ?? i?.nativeId ?? '')}</small>
                    </span>
                  </button>
                )}
              </Menuable>
            );
          })}
        </div>
      ))}
      {!all && sorted.length > SHOWN && (
        <button class="btn ghost small" onClick={() => setAll(true)}>
          Show all {sorted.length}
        </button>
      )}
    </section>
  );
}

/** A member's menu with what moderating adds (Moderation.tsx), when it adds anything. */
function withExtra(spec: MenuSpec | null, more: MenuEntry[]): MenuSpec | null {
  return spec && more.length ? { ...spec, items: groups(spec.items, more) } : spec;
}
