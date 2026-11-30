/**
 * What a line like "Sam updated the group." did (docs/history.md "What a line changed"), on any network: the line
 * says it, from the chat's own History rows around it (GET /api/messages/:id/changes), as "Sam changed the
 * description to “Sunday lunch at 1”". Long values are cut short; a click on the line lists each change in full,
 * before and after. A line with no change kept around it stays as the network said it. Loaded with the first system
 * line a chat shows (Timeline.tsx SystemLine).
 */
import type * as P from '@dither-chat/protocol';
import { ABOUT_KEYS, ABOUT_LABEL } from '@dither-chat/protocol';
import { type ComponentChildren, Fragment } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { loadChanges } from '../history.ts';
import { authorName } from '../model.ts';
import { metaRev } from '../state.ts';
import { Change, settingValue } from './HistoryCard.tsx';
import './SystemChanges.css';

/** The hub keeps looking for a line's changes this long after it (Store SYSTEM_TAIL), and a little more. */
const SETTLING = 130_000;
/** A value in the line is cut to this many characters; the list has it whole. */
const CLIP = 60;

/** Each line's changes, once asked; a line still settling asks again. */
const asked = new Map<string, Promise<P.ChangeView[]>>();
const changesOf = (id: string, fresh: boolean) => {
  let p = fresh ? undefined : asked.get(id);
  if (!p) {
    p = loadChanges(`/api/messages/${id}/changes`).then((c) => [...c].reverse());
    p.catch(() => asked.delete(id));
    asked.set(id, p);
  }
  return p;
};

/** Lines whose changes are listed, by message: a row drawn again (the chat still coming in) stays open. */
const opened = new Set<string>();

const clip = (v: unknown) => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v === null || v === undefined ? '' : JSON.stringify(v);
  return s.length > CLIP ? `${s.slice(0, CLIP - 1).trimEnd()}…` : s;
};
const quote = (v: unknown) => <q>{clip(v)}</q>;
const NOUN: Record<string, string> = { name: 'name', topic: 'description', avatar: 'picture', banner: 'banner' };

/** One change as words after the line's subject: "changed the description to “…”", "added Ann". */
function phrase(c: P.ChangeView, subject: string | undefined): ComponentChildren {
  if (c.field === 'member') {
    const self = !c.identityId || c.identityId === subject;
    if (c.new !== null) return self ? 'joined' : <>added <b>{authorName(c.identityId)}</b></>;
    return self ? 'left' : <>removed <b>{authorName(c.identityId)}</b></>;
  }
  if (c.field === 'role') {
    const r = (c.new ?? c.old) as { role: string };
    return c.new !== null ? <>gave <b>{authorName(c.identityId)}</b> the role <b>{r.role}</b></> : <>took the role <b>{r.role}</b> from <b>{authorName(c.identityId)}</b></>;
  }
  if (c.field === 'avatar' || c.field === 'banner') {
    const pic = typeof c.new === 'string' && <img class="sys-pic" src={c.new} alt="" loading="lazy" />;
    return c.new ? <>{c.old ? 'changed' : 'set'} the {NOUN[c.field]} {pic}</> : `removed the ${NOUN[c.field]}`;
  }
  if (c.field === 'name') return c.new ? <>renamed it {quote(c.new)}</> : 'removed the name';
  if ((ABOUT_KEYS as readonly string[]).includes(c.field) && !NOUN[c.field])
    return <>set {ABOUT_LABEL[c.field as P.AboutKey].toLowerCase()} to <b>{clip(settingValue(c.field as P.AboutKey, c.new))}</b></>;
  const noun = NOUN[c.field] ?? c.field;
  if (c.new === null || c.new === '') return `removed the ${noun}`;
  return <>{c.old ? 'changed' : 'set'} the {noun} to {quote(c.new)}</>;
}

/** "a", "a and b", "a, b and c". */
function list(parts: ComponentChildren[]) {
  return parts.map((p, i) => (
    <Fragment key={i}>
      {i === 0 ? '' : i === parts.length - 1 ? ' and ' : ', '}
      {p}
    </Fragment>
  ));
}

/** The line in words from its changes, or `children` (the network's own words) where none were kept. */
export function SystemChanges({ m, children }: { m: P.MessageView; children: ComponentChildren }) {
  const settling = Date.now() - m.ts < SETTLING;
  // A line just arrived: its changes may come after it (Signal reads the group again), so ask again as names and
  // settings arrive, until the hub's window has passed.
  const meta = settling ? metaRev.value : 0;
  const [changes, setChanges] = useState<P.ChangeView[] | null>(null);
  const [open, setOpenState] = useState(opened.has(m.id));
  const setOpen = (o: boolean) => (o ? opened.add(m.id) : opened.delete(m.id), setOpenState(o));
  useEffect(() => {
    let live = true;
    changesOf(m.id, settling).then(
      (c) => live && setChanges(c),
      () => {},
    );
    return () => void (live = false);
  }, [m.id, meta]);

  if (!changes?.length) return <>{children}</>;
  const subject = m.authorId ?? changes.find((c) => c.actorId)?.actorId;
  const said = list(changes.map((c) => phrase(c, subject)));
  return (
    <>
      <button class="sys-what" aria-expanded={open} title={`${m.body}\n${open ? 'Hide' : 'Show'} each change`} onClick={() => setOpen(!open)}>
        {subject ? (
          <>
            <b>{authorName(subject)}</b> {said}
          </>
        ) : (
          <>The chat: {said}</>
        )}
      </button>
      {open && (
        <ol class="hist-list sys-changes">
          {changes.map((c) => (
            <Change key={c.id} c={c} network={m.network} expanded />
          ))}
        </ol>
      )}
    </>
  );
}
