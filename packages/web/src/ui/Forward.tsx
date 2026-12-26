/**
 * Forwarding, as Discord's dialog does it: search every conversation on every account, pick up to five, add a
 * note, send. The hub decides per destination whether the network forwards it itself or the content goes again
 * (docs/menus.md#forwarding). Also the card a forward shows as in a timeline.
 */
import './ChatTimeline.css';
import './Forward.css';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, sendBlocker } from '@dither-chat/protocol';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { phone } from '../phone.ts';
import { fullTime } from '../format.ts';
import { renderMarkdown } from '../markdown.ts';
import { authorName, communitiesOf, composerSender, convLabel, convTitle, identityName, kindLabel, netName, plainBody, sendingAccounts, visibleConv } from '../model.ts';
import { api, db, isSelfIdentity, pref, rev, toast } from '../state.ts';
import { Avatar, Modal, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { isQuietConv } from '../feed.ts';
import { forwardSummary, nextForwardIndex, resolveForwardIndex } from '../forward.ts';
import { useNavigation } from './navigation.tsx';

import { forwarding } from './forwardState.ts';
export { forwarding };

const MAX = 5;
const LIMIT = 80;

function sender(c: P.ConversationView): P.AccountView | null {
  return composerSender(sendingAccounts(c), pref('sendAs')[c.id]) ?? null;
}

/** How it will arrive, in a few words: the network's own forward, or a copy. */
function howLabel(m: P.MessageView, c: P.ConversationView): string {
  if (c.network !== m.network) return `Copy to ${netName(c.network)}`;
  const acc = sender(c);
  const native = acc && acc.capabilities.includes('forward') && m.seenVia.some((id) => c.vantages.some((v) => v.accountId === id));
  return native ? 'Forward' : 'Copy';
}

function where(c: P.ConversationView): string {
  if (c.shape === 'direct') return `Direct message · ${netName(c.network)}`;
  const com = communitiesOf(c)[0];
  return [com?.name, kindLabel(c)].filter(Boolean).join(' · ');
}

function ForwardDialog({ m, onClose }: { m: P.MessageView; onClose: () => void }) {
  rev.value;
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(-1);
  const search = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const byKeys = useRef(false);
  // Preact leaves autofocus to the browser, which honours it only while a page loads. On a phone, no keyboard unasked.
  useEffect(() => void (!phone.value && search.current?.focus()), []);
  const all = useMemo(
    () =>
      [...db.conversations.values()]
        .filter((c) => visibleConv(c) && c.variant !== 'forum' && !isQuietConv(c) && c.vantages.length > 0)
        .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)),
    [rev.value],
  );
  const needle = q.trim().toLowerCase();
  const matched = needle ? all.filter((c) => `${convTitle(c)} ${convLabel(c)} ${where(c)}`.toLowerCase().includes(needle)) : all;
  const shown = matched.slice(0, LIMIT);
  const rows = shown.map((c) => {
    const on = picked.includes(c.id);
    const blocked = sendBlocker(c, sender(c));
    const atCap = !on && picked.length >= MAX;
    return { c, on, blocked, atCap, disabled: !!blocked || atCap };
  });
  const activeIdx = resolveForwardIndex(rows, active);
  useEffect(() => {
    if (!byKeys.current) return;
    byKeys.current = false;
    listRef.current?.querySelector('.fwd-row.active')?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, q]);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= MAX ? p : [...p, id]));
  const send = async () => {
    if (!picked.length || busy) return;
    setBusy(true);
    try {
      const r = await api<{ results: P.ForwardResult[] }>(`/api/messages/${m.id}/forward`, {
        body: {
          targets: picked.map((conversationId) => {
            const preferred = pref('sendAs')[conversationId];
            const accountId = sendingAccounts(db.conversations.get(conversationId)).find((a) => a.id === preferred)?.id;
            return { conversationId, accountId };
          }),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      const summary = forwardSummary(r.results, (id) => convTitle(db.conversations.get(id)));
      toast({ kind: summary.kind, title: summary.title, body: summary.body }, summary.kind === 'info' ? 3000 : undefined);
      if (!summary.failedIds.length) onClose();
      else setPicked(summary.failedIds);
    } catch (e: any) {
      toast({ kind: 'error', title: 'Could not forward', body: e.message });
    } finally {
      setBusy(false);
    }
  };
  const onSearchKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rows.length) return;
      e.preventDefault();
      byKeys.current = true;
      setActive(nextForwardIndex(rows, activeIdx, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      if ((e.ctrlKey || e.metaKey) && picked.length) {
        e.preventDefault();
        void send();
        return;
      }
      const row = activeIdx >= 0 ? rows[activeIdx] : undefined;
      if (row && !row.disabled) {
        e.preventDefault();
        toggle(row.c.id);
      }
    }
  };
  const full = picked.length >= MAX;
  return (
    <Modal title="Forward To" onClose={onClose}>
      <div class="fwd">
        <div class="fwd-head">
          <p class="fwd-sub">{full ? `Up to ${MAX} places at once — remove one to pick another.` : `Pick up to ${MAX} places, on any account and any network.`}</p>
          <span class={`fwd-cap${full ? ' full' : ''}`} aria-live="polite">
            {picked.length}/{MAX}
          </span>
        </div>
        <label class="search fwd-search">
          <Icon name="search" size={15} />
          <input
            ref={search}
            placeholder="Search conversations"
            value={q}
            aria-activedescendant={activeIdx >= 0 ? `fwd-opt-${rows[activeIdx].c.id}` : undefined}
            onInput={(e) => {
              setQ((e.target as HTMLInputElement).value);
              setActive(-1);
            }}
            onKeyDown={onSearchKeyDown}
          />
        </label>
        {picked.length > 0 && (
          <div class="fwd-chips">
            {picked.map((id) => {
              const c = db.conversations.get(id);
              return (
                <button class="fwd-chip" onClick={() => toggle(id)} aria-label={`Remove ${convTitle(c)}`}>
                  {c && <NetGlyph network={c.network} size={11} />}
                  {convTitle(c)}
                  <Icon name="x" size={11} />
                </button>
              );
            })}
          </div>
        )}
        <div class="fwd-list" ref={listRef} role="listbox" aria-multiselectable="true">
          {rows.map(({ c, on, blocked, atCap, disabled }, idx) => {
            const person = c.peerPersonId ? db.persons.get(c.peerPersonId) : null;
            const com = communitiesOf(c)[0];
            const isActive = idx === activeIdx;
            return (
              <button
                id={`fwd-opt-${c.id}`}
                class={`fwd-row${on ? ' on' : ''}${isActive ? ' active' : ''}`}
                role="option"
                aria-selected={on}
                disabled={disabled}
                title={blocked ?? (atCap ? `Up to ${MAX} places at once` : undefined)}
                onMouseMove={() => !disabled && activeIdx !== idx && setActive(idx)}
                onClick={() => toggle(c.id)}
              >
                <Avatar id={person?.id ?? com?.id ?? c.id} name={convTitle(c)} url={person?.avatar ?? (c.shape === 'channel' || c.shape === 'thread' ? com?.icon : c.avatar) ?? c.avatar} size={32} square={c.shape !== 'direct'} network={c.network} />
                <span class="fwd-row-text">
                  <b>{c.shape === 'channel' || c.shape === 'thread' ? `#${convTitle(c)}` : convTitle(c)}</b>
                  <small>{blocked ?? where(c)}</small>
                </span>
                {!blocked && <span class="fwd-how">{howLabel(m, c)}</span>}
                <span class={`fwd-check ${on ? 'on' : ''}`} aria-hidden="true">
                  {on && <Icon name="check" size={13} />}
                </span>
              </button>
            );
          })}
          {matched.length > LIMIT && (
            <div class="fwd-more">
              Showing {LIMIT} of {matched.length} — search to narrow
            </div>
          )}
          {!rows.length && <div class="fwd-empty">Nothing matches “{q}”.</div>}
        </div>
        <ForwardPreview m={m} />
        <div class="fwd-send">
          <input
            class="fwd-note"
            placeholder="Add an optional message…"
            value={note}
            maxLength={2000}
            onInput={(e) => setNote((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && (e.preventDefault(), void send())}
          />
          <button class="btn primary" disabled={!picked.length || busy} onClick={() => void send()}>
            {busy ? 'Sending…' : picked.length > 1 ? `Send (${picked.length})` : 'Send'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** What is being forwarded, small. */
function ForwardPreview({ m }: { m: P.MessageView }) {
  const text = plainBody(m.forward?.text ?? m.body, m.network);
  const files = m.attachments.length;
  return (
    <div class="fwd-preview">
      <Icon name="forward" size={14} />
      <span>
        <b>{isSelfIdentity(m.authorId) ? identityName(m.authorId) || 'You' : authorName(m.authorId)}</b> {text.slice(0, 140) || (files ? '' : 'Message')}
        {files > 0 && <em> {files === 1 ? '1 attachment' : `${files} attachments`}</em>}
      </span>
    </div>
  );
}

export function ForwardLayer() {
  const m = forwarding.value;
  return m ? <ForwardDialog key={m.id} m={m} onClose={() => (forwarding.value = null)} /> : null;
}

// ------------------------------------------------------------------ in a timeline

/**
 * A forward: a bar down the side, "Forwarded", the content, then where it came from. Whatever the message also
 * says (a note the hub sent with it as one message) shows above the card, as Discord shows its own note below.
 */
export function ForwardCard({ m, children }: { m: P.MessageView; children: any }) {
  const nav = useNavigation();
  const f = m.forward!;
  const author = f.authorId ? (isSelfIdentity(f.authorId) ? 'You' : authorName(f.authorId)) : f.authorName;
  const origin = f.conversationId ? db.conversations.peek(f.conversationId) : null;
  const fromNet = f.network && f.network !== m.network ? f.network : null;
  const note = f.note ? renderMarkdown(f.note, { network: m.network, user: () => null, room: () => null }) : null;
  return (
    <>
      {note && <div class="msg-body" dangerouslySetInnerHTML={{ __html: note }} />}
      <div class="fwd-card">
        <div class="fwd-card-head">
          <Icon name="forward" size={13} /> <i>Forwarded</i>
          {author && (
            <button class="fwd-card-author" onClick={() => f.authorId && nav.openProfile(f.authorId)} disabled={!f.authorId}>
              {author}
            </button>
          )}
        </div>
        {children}
        {(f.source || fromNet || f.ts) && (
          <button class="fwd-card-src" disabled={!origin} onClick={() => (origin && f.messageId ? nav.go({ view: 'inbox', conv: origin.id, msg: f.messageId }) : origin && nav.openConv(origin))} title={f.ts ? fullTime(f.ts) : undefined}>
            {fromNet && <NetGlyph network={fromNet} size={11} />}
            {[f.source, fromNet ? NETWORK_META[fromNet].name : null].filter(Boolean).join(' · ')}
            {f.ts ? ` · ${new Date(f.ts).toLocaleDateString()}` : ''}
            {origin && <Icon name="chevronRight" size={11} />}
          </button>
        )}
      </div>
    </>
  );
}
