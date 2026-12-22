/**
 * History on a profile page (docs/history.md): what changed about a place (name, description, picture, settings,
 * who joined and left) or a person (names, pictures, bio, pronouns on each network), newest first. A person's status
 * and presence over time are in their Activity section (ActivityCard.tsx) instead.
 */
import './Profile.css';
import type * as P from '@dither-chat/protocol';
import { ABOUT_KEYS, ABOUT_LABEL } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { ago, fullTime } from '../format.ts';
import { loadChanges, presenceText, retention } from '../history.ts';
import { identityLabel, convTitle, netName } from '../model.ts';
import { db, go, metaRev, openProfile, rev } from '../state.ts';
import { valueText } from './About.tsx';
import { Avatar, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Card } from './ProfileShell.tsx';
import './HistoryCard.css';

const FIELD: Record<string, string> = {
  name: 'Name',
  topic: 'Description',
  avatar: 'Picture',
  banner: 'Banner',
  displayName: 'Display name',
  handle: 'Username',
  bio: 'Bio',
  status: 'Status',
  pronouns: 'Pronouns',
};
const LONG = new Set(['topic', 'bio']);
const PICTURE = new Set(['avatar', 'banner']);

/** A setting's value in words. Older entries kept it as text ("604800", "true"). */
export function settingValue(key: P.AboutKey, v: unknown): string {
  if (v === null || v === undefined) return 'nothing';
  const parsed: unknown = typeof v !== 'string' ? v : v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v;
  return valueText(key, parsed);
}

/** A status, as `{ text, emoji }` (older entries: text). */
function statusText(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v;
  const s = v as { text?: string; emoji?: string };
  return [s.emoji, s.text].filter(Boolean).join(' ') || null;
}

const asText = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));

/** Who, as a name you can click. */
function Who({ id }: { id: string }) {
  const i = db.identities.get(id);
  const p = i?.personId ? db.persons.get(i.personId) : null;
  const name = p?.name ?? identityLabel(i);
  return (
    <button class="hist-who" onClick={() => openProfile(id)}>
      <Avatar id={p?.id ?? id} name={name} url={p?.avatar ?? i?.avatar} size={18} />
      {name}
    </button>
  );
}

/** Where a role was given or lost, as a link to its page: on a person's History, whose rows come from many places. */
function Place({ target }: { target: P.ChangeView['target'] }) {
  metaRev.value;
  const space = target.kind === 'space' ? db.spaces.get(target.id) : null;
  const conv = target.kind === 'conversation' ? db.conversations.get(target.id) : null;
  if (!space && !conv) return null;
  return (
    <>
      <span>in</span>
      <button class="hist-who" onClick={() => go(space ? { view: 'profile', space: target.id } : { view: 'profile', conv: target.id })}>
        {space ? space.name : convTitle(conv)}
      </button>
    </>
  );
}

const SHOWN = 8;

/** `person`: a person's History, where roles they were given in places show with the place. */
export function HistoryCard({ path, network, person, prefetched, defer }: { path: string; network?: P.Network; person?: boolean; prefetched?: P.ChangeView[]; defer?: boolean }) {
  rev.value;
  const [changes, setChanges] = useState<P.ChangeView[] | null>(prefetched ?? null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (prefetched !== undefined) {
      setChanges(prefetched);
      return;
    }
    if (defer) return;
    let live = true;
    loadChanges(path).then((c) => live && setChanges(c), () => live && setChanges([]));
    return () => void (live = false);
  }, [path, prefetched, defer]);
  if (!changes) return null;
  if (!changes.length && !retention.value.changes) return null;
  const shown = all ? changes : changes.slice(0, SHOWN);
  return (
    <Card title="History" icon="clock" count={changes.length || undefined}>
      {!changes.length && (
        <p class="pf-empty">
          {person ? 'No changes seen yet. New names, pictures, bios and roles show here as they happen.' : 'No changes seen yet. Renames, new descriptions and pictures, settings and members show here as they happen.'}
        </p>
      )}
      <ol class="hist-list">{shown.map((c) => <Change c={c} network={network} person={person} />)}</ol>
      {!all && changes.length > SHOWN && (
        <button class="btn ghost small" onClick={() => setAll(true)}>
          Show all {changes.length}
        </button>
      )}
    </Card>
  );
}

/** `expanded`: a long value (a description, a bio) shows at once, as in the card of what a line changed. */
export function Change({ c, network, person, expanded }: { c: P.ChangeView; network?: P.Network; person?: boolean; expanded?: boolean }) {
  metaRev.value; // voice channels' names, and who it is about
  const [open, setOpen] = useState(!!expanded);
  const ident = c.target.kind === 'identity' ? db.identities.get(c.target.id) : null;
  const where = ident && !network ? (
    <span class="hist-src" title={netName(ident.network)}>
      <NetGlyph network={ident.network} size={11} />
    </span>
  ) : null;
  const when = (
    <time class="hist-when" title={fullTime(c.at)}>
      {ago(c.at)}
    </time>
  );

  const by = c.actorId ? (
    <>
      <span>by</span>
      <Who id={c.actorId} />
    </>
  ) : null;

  if (c.field === 'member') {
    const joined = c.new !== null;
    return (
      <li class="hist-item">
        <Icon name={joined ? 'plus' : 'x'} size={12} />
        <Who id={c.identityId!} />
        <span>{joined ? 'joined' : 'left'}</span>
        {when}
      </li>
    );
  }

  if (c.field === 'role') {
    const r = (c.new ?? c.old) as { role: string; color?: string };
    const given = c.new !== null;
    return (
      <li class="hist-item">
        <Icon name={given ? 'plus' : 'x'} size={12} />
        <Who id={c.identityId!} />
        <span>{given ? 'was given' : 'lost'}</span>
        <span class="pf-role" style={r.color ? { '--role': r.color } : undefined}>
          {r.role}
        </span>
        {person && c.target.kind !== 'identity' && <Place target={c.target} />}
        {by}
        {when}
      </li>
    );
  }

  if (c.field === 'status')
    return (
      <li class="hist-item">
        <Icon name="smile" size={12} />
        {where}
        <span>
          Status: {statusText(c.old) && <s>{statusText(c.old)}</s>} {statusText(c.old) && '→'} <b>{statusText(c.new) ?? 'cleared'}</b>
        </span>
        {when}
      </li>
    );

  if (c.field === 'voice') {
    // Where they are in voice: the channel joined, or null for none (docs/history.md).
    const to = typeof c.new === 'string' ? db.conversations.get(c.new) : null;
    const from = typeof c.old === 'string' ? db.conversations.get(c.old) : null;
    return (
      <li class="hist-item">
        <Icon name="voice" size={14} />
        {where}
        <span>{c.new ? <>Joined <b>{to ? convTitle(to) : 'a voice channel'}</b></> : <>Left <b>{from ? convTitle(from) : 'voice'}</b></>}</span>
        {when}
      </li>
    );
  }

  if (c.field === 'presence')
    return (
      <li class="hist-item">
        <span class={`presence-dot ${(c.new as P.PresenceView | null)?.state ?? 'offline'}`} />
        {where}
        <span>
          Presence: <b>{presenceText(c.new as P.PresenceView | null)}</b>
        </span>
        {when}
      </li>
    );

  if (PICTURE.has(c.field))
    return (
      <li class="hist-item">
        <Icon name="image" size={12} />
        {where}
        <span>{FIELD[c.field]} changed</span>
        <span class="hist-pics">
          {typeof c.old === 'string' && <img src={c.old} alt="Before" loading="lazy" />}
          <Icon name="chevronRight" size={11} />
          {typeof c.new === 'string' && <img src={c.new} alt="After" loading="lazy" />}
        </span>
        {when}
      </li>
    );

  const setting = (ABOUT_KEYS as readonly string[]).includes(c.field) && !FIELD[c.field];
  const label = setting ? ABOUT_LABEL[c.field as P.AboutKey] : (FIELD[c.field] ?? c.field);
  const show = (v: unknown) => (setting ? settingValue(c.field as P.AboutKey, v) : asText(v));
  if (LONG.has(c.field))
    return (
      <li class="hist-item long">
        <button class="hist-line" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="pencil" size={12} />
          {where}
          <span>{!c.old ? `${label} added` : !c.new ? `${label} removed` : `${label} changed`}</span>
          <span class="hist-more">{open ? 'Hide' : 'Show'}</span>
          {when}
        </button>
        {open && (
          <div class="hist-diff">
            {asText(c.old) && <p class="was">{asText(c.old)}</p>}
            {asText(c.new) && <p class="now">{asText(c.new)}</p>}
          </div>
        )}
      </li>
    );
  return (
    <li class="hist-item">
      <Icon name={setting ? 'settings' : 'pencil'} size={12} />
      {where}
      <span>
        {label}: {c.old !== null && <s>{show(c.old)}</s>} {c.old !== null && '→'} <b>{show(c.new) ?? 'cleared'}</b>
      </span>
      {by}
      {when}
    </li>
  );
}
