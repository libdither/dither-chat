/**
 * The @ list over the composer (docs/mentions.md): a chunk of its own, which MentionComplete.tsx loads the first time
 * an `@` is typed. While it is open it owns the keys, as the emoji list does (EmojiComplete.tsx): arrows move, Enter or
 * Tab puts the row in, Escape closes it and nothing else. Rows come at once from this device, then from the hub 150 ms
 * after the typing stops (mentionRows.ts), which asks the network too; a row says whether its name pings. Past the
 * people here come friends and everyone you know, as the place says: → (or the row's arrow) opens the accounts of
 * someone with several, as does Enter on a person from those; ← or Escape goes back.
 */
import type * as P from '@dither-chat/protocol';
import { cleanMentionQuery, mentionRowTier } from '@dither-chat/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { MentionTrigger } from '../mentionComplete.ts';
import { hubRows, knownRows, localRows, mergeRows } from '../mentionRows.ts';
import { netName } from '../model.ts';
import { Avatar } from './bits.tsx';
import { Icon } from './icons.tsx';
import type { MentionProps } from './MentionComplete.tsx';
import './mentions.css';

/** How long the typing pauses before the hub is asked. */
const WAIT = 150;

/** Replaces [start, end) of the textarea the way typing would: undoable, and through its input event. */
function replaceRange(el: HTMLTextAreaElement, start: number, end: number, text: string) {
  el.focus();
  el.setSelectionRange(start, end);
  if (!document.execCommand('insertText', false, text)) {
    el.setRangeText(text, start, end, 'end');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
}

/** What a row says beside its name. */
function noteOf(r: P.MentionRow, network: P.Network | undefined): string | null {
  if (r.kind === 'role') return 'role';
  if (r.kind === 'here') return network === 'zulip' ? 'everyone in this topic' : 'everyone online here';
  if (r.kind === 'everyone' && network === 'whatsapp') return 'everyone in this group';
  if (r.kind === 'everyone') return network === 'matrix' ? 'everyone in this room' : network === 'zulip' ? 'everyone in this channel' : 'everyone who can see this channel';
  if (r.accounts && r.accounts.length > 1) return r.accounts.map((a) => netName(a.network as P.Network)).join(' · ');
  return r.isBot ? 'bot' : null;
}

/** A chip's name: an account by reference says its network, as a message names it ("@Theo · Signal"). */
const labelOf = (r: P.MentionRow) => (r.insert.startsWith('<@identity:') && r.network ? `@${r.name} · ${netName(r.network as P.Network)}` : `@${r.name}`);

const SECTION: Record<P.MentionRow['section'], string> = { here: 'Here', friends: 'Friends', everyone: 'Everyone you know' };
/** Someone whose accounts the list can open: a person, or an account here whose person has others. */
const opens = (r: P.MentionRow | undefined) => (r?.accounts?.length ?? 0) > 1;

/**
 * `find` is mentionComplete.ts's findMentionTrigger, handed in by MentionComplete.tsx: imported here as well, it would
 * be split out of the app's own chunk into a file of its own that the app loads at start.
 */
export function MentionPicker({
  ta,
  convId,
  network,
  accountId,
  find,
  chip,
}: MentionProps & { find: (text: string, caret: number) => MentionTrigger | null; chip: (token: string, label: string) => string }) {
  const [trig, setTrig] = useState<MentionTrigger | null>(null);
  const [sel, setSel] = useState(0);
  // MentionComplete keys the list by conversation and sender, including any open account list.
  const [rows, setRows] = useState<P.MentionRow[]>([]);
  /** Asking: the hub's answer is on its way; partial: it came without the network's part. */
  const [state, setState] = useState<'asking' | 'done' | 'partial'>('asking');
  const dismissed = useRef<number | null>(null);
  /** The keys or the pointer moved the choice since the query changed. */
  const moved = useRef(false);
  /** The person whose accounts are shown instead of the list. */
  const [person, setPerson] = useState<P.MentionRow | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef<P.MentionRow[]>([]);
  shown.current = rows;
  /** The row chosen with the keys or the pointer: it stays chosen when the hub's rows come in another order. */
  const picked = useRef<string | null>(null);
  picked.current = !person && (sel > 0 || moved.current) ? (rows[sel]?.insert ?? null) : null;
  const put = (next: P.MentionRow[]) => {
    const was = picked.current;
    setRows(next);
    if (was) setSel(Math.max(0, next.findIndex((r) => r.insert === was)));
  };

  // The rows for what is typed: the hub's if it answered this lately, else this device's and those already shown that
  // still match, then the hub's after a pause.
  useEffect(() => {
    if (!trig) {
      // Reopening uses the timed cache. Never carry an old permission past its expiry via the visible rows.
      setRows([]);
      return;
    }
    const q = cleanMentionQuery(trig.query);
    const local = localRows(convId, trig.query);
    const known = knownRows(convId, accountId, trig.query);
    if (known) {
      put(mergeRows(known, local));
      setState(known.partial ? 'partial' : 'done');
      return;
    }
    const still = shown.current.filter((r) => mentionRowTier(r, q) > 0);
    const have = new Set(local.map((r) => r.insert));
    put([...local, ...still.filter((r) => !have.has(r.insert))]);
    setState('asking');
    let live = true;
    const timer = setTimeout(
      () =>
        hubRows(convId, accountId, trig.query).then(
          (v) => {
            if (!live) return;
            put(mergeRows(v, local));
            setState(v.partial ? 'partial' : 'done');
          },
          () => {
            if (!live) return;
            put(local);
            setState('partial');
          },
        ),
      WAIT,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [trig?.query, trig?.start, convId, accountId]);

  const open = !!trig && dismissed.current !== trig.start && rows.length > 0;
  // Someone opened: a person first (what their row puts in), then each account.
  const shownRows = person ? (person.kind === 'person' ? [person, ...person.accounts!] : person.accounts!) : rows;
  /** The opened list's first row is the person themselves. */
  const lead = person?.kind === 'person';

  const insert = (r: P.MentionRow) => {
    const el = ta.current;
    // The box changed under the list (sent, or set by the app): what was typed is not there to replace.
    if (!el || !trig || el.value.slice(trig.start, trig.end) !== '@' + trig.query) return setTrig(null);
    // Tokens go in as chips. Plain group mentions like @room stay text.
    const token = r.insert.trimEnd();
    const text = token.startsWith('<@') ? chip(token, labelOf(r)) : token;
    // One space after it, as the network's own client puts one, unless one is there already.
    const next = el.value[trig.end];
    replaceRange(el, trig.start, trig.end, r.insert.endsWith(' ') && !(next !== undefined && /\s/.test(next)) ? text + ' ' : text);
    setTrig(null);
  };

  const back = () => {
    setSel(Math.max(0, rows.indexOf(person!)));
    setPerson(null);
  };
  const openRow = (r: P.MentionRow) => {
    setPerson(r);
    setSel(0);
  };
  // Enter or a click: a person from friends or everyone opens; someone here is put in as their mention here, as ever.
  const choose = (r: P.MentionRow) => (!person && r.kind === 'person' && opens(r) ? openRow(r) : insert(r));

  // The latest of everything for the listeners, which are added once.
  const live = useRef({ open, rows: shownRows, sel, trig, insert, choose, openRow, person, back });
  live.current = { open, rows: shownRows, sel, trig, insert, choose, openRow, person, back };

  useLayoutEffect(() => {
    const el = ta.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    const update = () => {
      const t = el.selectionStart === el.selectionEnd ? find(el.value, el.selectionStart) : null;
      if (!t || t.start !== dismissed.current) dismissed.current = null;
      setTrig((cur) => (cur?.start === t?.start && cur?.end === t?.end && cur?.query === t?.query ? cur : t));
    };
    const onKey = (e: KeyboardEvent) => {
      const s = live.current;
      // Not a key of an input method's word: Safari sends the Enter that ends one with isComposing false, but keyCode 229.
      if (!s.open || e.isComposing || e.keyCode === 229 || e.target !== el) return;
      const n = s.rows.length;
      const stop = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        stop();
        moved.current = true;
        setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
      } else if (e.key === 'Enter' && !e.shiftKey) {
        stop();
        s.choose(s.rows[Math.min(s.sel, n - 1)]);
      } else if (e.key === 'Tab' && !e.shiftKey) {
        stop();
        s.insert(s.rows[Math.min(s.sel, n - 1)]);
      } else if (e.key === 'ArrowRight' && !s.person && opens(s.rows[s.sel])) {
        stop();
        s.openRow(s.rows[s.sel]);
      } else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && s.person) {
        stop();
        s.back();
      } else if (e.key === 'Escape') {
        stop();
        dismissed.current = s.trig!.start;
        setTrig((t) => (t ? { ...t } : t));
      }
    };
    const onBlur = () => setTrig(null);
    // Arrows and clicks that move the caret; not the keys the list takes.
    const onKeyUp = (e: KeyboardEvent) => !['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key) && !(e.defaultPrevented && /^Arrow/.test(e.key)) && update();
    box.addEventListener('keydown', onKey, true);
    el.addEventListener('input', update);
    el.addEventListener('keyup', onKeyUp);
    el.addEventListener('click', update);
    el.addEventListener('focus', update);
    el.addEventListener('blur', onBlur);
    // Loaded because an @ was just typed: it is open already.
    if (document.activeElement === el) update();
    return () => {
      box.removeEventListener('keydown', onKey, true);
      el.removeEventListener('input', update);
      el.removeEventListener('keyup', onKeyUp);
      el.removeEventListener('click', update);
      el.removeEventListener('focus', update);
      el.removeEventListener('blur', onBlur);
    };
  }, [ta.current, convId]);

  // The app set the box's text itself (a send empties it, an edit cancelled puts the draft back): no input event says
  // so, so each time it draws (the composer hands it the text, `text`), the list checks the @ it is open for is still there.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!trig || !el) return;
    const t = el.selectionStart === el.selectionEnd ? find(el.value, el.selectionStart) : null;
    if (t?.start !== trig.start || t?.end !== trig.end || t?.query !== trig.query) setTrig(t);
  });
  useEffect(() => {
    setSel(0);
    moved.current = false;
    setPerson(null);
  }, [trig?.query, trig?.start]);
  useEffect(() => {
    if (sel >= shownRows.length && shownRows.length) setSel(shownRows.length - 1);
  }, [shownRows.length]);
  useEffect(() => {
    list.current?.querySelector('.ec-opt.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel, open]);

  if (!open) return null;
  const net = network ? netName(network) : 'The network';
  // Headers only when there is more than the people here.
  const sections = !person && rows.some((r) => r.section !== 'here');
  return (
    <div class="ec-pop mp-pop" role="listbox" aria-label={person ? `Accounts of ${person.name}` : `People matching @${trig!.query}`} ref={list} onMouseDown={(e) => e.preventDefault()}>
      <div class="ec-head">
        {person ? (
          <button class="mp-back" onClick={back} aria-label="Back to the list">
            <Icon name="back" size={13} /> <b>{person.name}</b>
          </button>
        ) : trig!.query ? (
          <>
            Mention <b>@{trig!.query}</b>
          </>
        ) : (
          'Mention'
        )}
        {state === 'asking' && <span class="mp-state">asking {net}…</span>}
        {state === 'partial' && <span class="mp-state">{net} did not answer: people this hub knows</span>}
      </div>
      {shownRows.map((r, i) => {
        // A phone hides handles, but not where two rows share a name: there the handle tells them apart.
        const twin = !!r.handle && shownRows.some((o, j) => j !== i && o.name === r.name);
        const note = person ? (lead && !i ? 'the person' : null) : noteOf(r, network);
        const tint = r.kind === 'role' && r.color ? { color: r.color } : undefined;
        const who = r.kind === 'identity' || r.kind === 'person';
        return [
          sections && r.section !== shownRows[i - 1]?.section && (
            <div class="mp-sec" role="presentation">
              {SECTION[r.section]}
            </div>
          ),
          <button
            class={`ec-opt mp-opt ${i === sel ? 'on' : ''}`}
            role="option"
            aria-selected={i === sel}
            tabIndex={-1}
            onMouseMove={() => i !== sel && ((moved.current = true), setSel(i))}
            onClick={() => choose(r)}
          >
            {who ? (
              <Avatar
                id={r.identityId ?? r.personId ?? r.insert}
                name={r.name}
                url={r.avatar}
                size={24}
                network={r.network as P.Network | undefined}
                presence={r.identityId ? { identity: r.identityId } : r.personId ? { person: r.personId } : undefined}
              />
            ) : (
              <span class="mp-glyph" style={tint}>
                <Icon name={r.kind === 'role' ? 'users' : 'at'} size={15} />
              </span>
            )}
            <span class="mp-name" style={tint}>
              {!who ? `@${r.name}` : person && (i || !lead) ? `${r.name} · ${netName(r.network as P.Network)}` : r.name}
            </span>
            {r.handle && <span class={`mp-handle ${twin ? 'twin' : ''}`}>{r.handle}</span>}
            {note && <span class="mp-note">{note}</span>}
            <span class={`mp-ping ${r.pings ? '' : 'off'}`} title={r.pings ? `${net} notifies ${who ? 'them' : 'everyone it names'}` : 'Text only: nobody is notified'}>
              <Icon name={r.pings ? 'bell' : 'bellOff'} size={13} />
            </span>
            {!person && opens(r) && (
              <span
                class="mp-more"
                title="Their accounts (→)"
                onClick={(e) => {
                  e.stopPropagation();
                  openRow(r);
                }}
              >
                <Icon name="chevronRight" size={13} />
              </span>
            )}
          </button>,
        ];
      })}
    </div>
  );
}
