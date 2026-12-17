/**
 * Regular message-style chat pane for an approval source (`apv_chat:<slug>`): Alerts, Accounts, Code review, Deploys…
 * Renders chronologically like a DM with a person—incoming messages from the source (with inline screenshot preview,
 * collapsible signed details, and compact inline action buttons when waiting) and your decisions as outgoing messages,
 * plus a bottom composer bar to attach a note and approve/deny the active request.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api.ts';
import {
  approvalChatStyle,
  approvalRev,
  cachedApprovalChat,
  loadApprovalChat,
  loadApprovalChats,
  markApprovalChatRead,
  type ApprovalActionDef,
  type ApprovalChatPayload,
  type ApprovalItem,
} from '../approvals.ts';
import { clock, dayLabel } from '../format.ts';
import { Empty } from './bits.tsx';
import { Icon } from './icons.tsx';
import { HeadOrb } from './Offline.tsx';
import './ApprovalChatPane.css';

const sameDay = (a: number, b: number) => {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};

const expiresInLabel = (t: number) => {
  const s = Math.round((t - Date.now()) / 1000);
  if (s <= 0) return 'expiring now';
  if (s < 90) return `${s}s left`;
  if (s < 5400) return `${Math.round(s / 60)}m left`;
  if (s < 2 * 86_400) return `${Math.round(s / 3600)}h left`;
  return `${Math.round(s / 86_400)}d left`;
};

const KIND_TAG: Record<string, string> = {
  rebuild: 'Rebuild',
  deploy: 'Deploy',
  merge: 'Merge',
  policy: 'Standing policy',
  card: 'Card',
  lease: 'Temporary lease',
  fillcard: 'Card fill',
  press: 'Button press',
  purchase: 'Purchase',
  deskcheck: 'Laptop check',
};

export function ApprovalChatPane({ slug, onBack }: { slug: string; onBack?: () => void }) {
  const [data, setData] = useState<ApprovalChatPayload | null>(() => cachedApprovalChat(slug));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const generation = useRef(0);
  const rev = approvalRev.value;

  const refresh = async (force = false) => {
    const request = ++generation.current;
    try {
      const r = await loadApprovalChat(slug, force);
      if (generation.current !== request) return;
      setData(r);
      setErr(null);
    } catch (e: any) {
      if (generation.current === request) setErr(String(e?.message ?? e));
    }
  };

  useEffect(() => {
    atBottom.current = true;
    setData(cachedApprovalChat(slug));
    setErr(null);
    setActionErr({});
    setDraft(null);
    void refresh().then(() => markApprovalChatRead(slug));
  }, [slug]);

  useEffect(() => {
    if (rev > 0) void refresh(true);
  }, [rev, slug]);

  // Keep polling lightly while any item is waiting (e.g. signing on fingerprint reader or phone).
  const hasWaiting = !!data?.items.some((x) => x.state === 'waiting');
  useEffect(() => {
    if (!hasWaiting) return;
    const t = setInterval(() => void refresh(true), 5000);
    return () => clearInterval(t);
  }, [hasWaiting, slug]);

  // Auto-scroll to bottom like a regular chat when opening or when new messages arrive near the bottom.
  const itemCount = data?.items.length ?? 0;
  const lastStateKey = data?.items.map((x) => `${x.id}:${x.state}:${x.signing ?? ''}:${x.progress?.summary ?? ''}`).join(',') ?? '';
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && itemCount && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [itemCount, lastStateKey, slug, actionErr]);

  const answer = async (item: ApprovalItem, act: ApprovalActionDef, customMsg?: string) => {
    const key = `${item.id}:${act.id}`;
    setBusy(key);
    setActionErr((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    const text = (customMsg ?? '').trim();
    try {
      await api(`/api/approvals/${encodeURIComponent(item.id)}/answer`, {
        body: { action: act.id, message: text || undefined },
      });
      if (customMsg !== undefined) setDraft((d) => d?.id === item.id ? null : d);
      await refresh(true);
      void loadApprovalChats();
    } catch (e: any) {
      setActionErr((prev) => ({ ...prev, [item.id]: String(e?.message ?? e) }));
      await refresh(true);
    } finally {
      setBusy(null);
    }
  };

  const style = approvalChatStyle(slug);
  const name = data?.chat.name ?? (slug === 'alerts' ? 'Alerts' : slug);
  const items = data?.chat.slug === slug ? data.items : [];
  const waitingItems = items.filter((x) => x.state === 'waiting');
  const activeWaiting = waitingItems.at(-1) ?? null;
  const note = draft && draft.id === activeWaiting?.id ? draft.text : '';
  const deskOnline = data?.deskOnline ?? false;
  const availability = waitingItems.every((x) => x.requirePhone) ? 'Approve on your phone'
    : waitingItems.some((x) => x.signing) ? 'Waiting for your fingerprint'
    : deskOnline ? 'Laptop fingerprint ready'
    : data?.deskPaired === false ? 'Laptop not paired · Use your phone' : 'Laptop signer offline · Use your phone';

  const subtitle =
    slug === 'alerts'
      ? items.length
        ? `${items.length} alert${items.length === 1 ? '' : 's'} from your services`
        : 'System alerts'
      : waitingItems.length
        ? `${waitingItems.length} waiting · ${availability}`
        : deskOnline
          ? 'Laptop fingerprint ready'
          : 'All caught up';

  return (
    <section class="pane apv-chat-pane" aria-label={name}>
      <header class="conv-head">
        {onBack && (
          <button class="icon-btn back" data-track="pager: back button" onClick={onBack} aria-label="Back">
            <Icon name="back" />
          </button>
        )}
        <span class="apv-avatar" style={{ background: style.color }} aria-hidden="true">
          <Icon name={style.icon} size={17} />
        </span>
        <div class="conv-head-text">
          <h2>{name}</h2>
          <div class="conv-head-sub">
            <span class="muted-label">{subtitle}</span>
          </div>
        </div>
        <HeadOrb />
      </header>

      <div class="apv-scroll" ref={scrollRef} onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
      }}>
        {err && !data && <Empty icon="alert" title="Could not load messages">{err}</Empty>}
        {data && !items.length && (
          <Empty icon={style.icon} title={`No messages from ${name} yet`}>
            {slug === 'alerts'
              ? 'Alerts from your services and automated checks appear here like a chat.'
              : `Requests from ${name} will appear here as messages you can approve or deny.`}
          </Empty>
        )}

        {items.map((item, idx) => {
          const prev = idx > 0 ? items[idx - 1]! : null;
          const showDay = !prev || !sameDay(prev.created, item.created);
          const grouped = !showDay && prev && prev.state === 'sent' && item.state === 'sent' && item.created - prev.created < 5 * 60_000;
          const kindTag = KIND_TAG[item.kind];
          const waiting = item.state === 'waiting';
          const itemErr = actionErr[item.id];

          return (
            <div key={item.id} class="apv-turn" data-approval={item.id}>
              {showDay && (
                <div class="day-sep">
                  <span>{dayLabel(item.created)}</span>
                </div>
              )}

              {/* Incoming message from this approval source */}
              <div class={`apv-row apv-in ${grouped ? 'grouped' : ''}`}>
                {!grouped ? (
                  <span class="apv-msg-avatar" style={{ background: style.color }} aria-hidden="true">
                    <Icon name={style.icon} size={14} />
                  </span>
                ) : (
                  <span class="apv-msg-avatar spacer" aria-hidden="true" />
                )}
                <div class="apv-bubble apv-in">
                  {!grouped && (
                    <div class="apv-msg-head">
                      <span class="apv-author">{item.kind === 'alert' ? item.asker : name}</span>
                      {kindTag && <span class="apv-kind-pill">{kindTag}</span>}
                      <span class="apv-time">{clock(item.created)}</span>
                      {waiting && <span class="apv-exp">{expiresInLabel(item.expires)}</span>}
                    </div>
                  )}

                  <div class="apv-title">{item.title}</div>
                  {item.body && <div class="apv-body">{item.body}</div>}

                  {waiting && item.kind === 'press' && !item.image && (
                    <div class="apv-err">No verified preview here. Check the preview on your phone before approving.</div>
                  )}
                  {item.image && (
                    <button
                      type="button"
                      class="apv-img-btn"
                      onClick={() => setLightbox(`data:${item.image!.mime};base64,${item.image!.base64}`)}
                      title="Click to inspect redacted preview"
                    >
                      <img src={`data:${item.image.mime};base64,${item.image.base64}`} alt="Redacted preview of guarded action" />
                    </button>
                  )}

                  {item.payload && (
                    <details class="apv-details">
                      <summary>Signed details</summary>
                      <pre>{item.payload}</pre>
                    </details>
                  )}

                  {waiting && (
                    <div class="apv-inline-controls">
                      {item.signing && (
                        <div class="apv-signing" role="status">
                          <Icon name="lock" size={14} /> Touch the laptop's fingerprint reader to sign “{item.actions.find((a) => a.id === item.signing)?.label ?? item.signing}”…
                        </div>
                      )}
                      {item.requirePhone && (
                        <div class="apv-phone-only">
                          <Icon name="phone" size={13} /> Approve on your phone (laptop signing disabled for this action)
                        </div>
                      )}
                      <div class="apv-actions">
                        {item.actions.map((act) => {
                          const isDeny = act.id === 'deny';
                          const phoneLocked = item.requirePhone && !isDeny;
                          const isBusy = busy === `${item.id}:${act.id}`;
                          return (
                            <button
                              key={act.id}
                              type="button"
                              class={`apv-btn ${isDeny ? 'deny' : act.needs === 'signed' ? 'primary' : ''}`}
                              disabled={!!busy || phoneLocked || (!!item.signing && !isDeny)}
                              title={
                                phoneLocked
                                  ? 'Requires your phone'
                                  : act.needs === 'signed'
                                    ? deskOnline
                                      ? 'Click and touch the laptop fingerprint reader'
                                      : 'Needs a signature (approve on phone or pair desk-signer)'
                                    : undefined
                              }
                              onClick={() => void answer(item, act, item.id === activeWaiting?.id ? note : undefined)}
                            >
                              {act.needs === 'signed' && <Icon name="lock" size={12} />}
                              {isBusy ? '…' : act.label}
                            </button>
                          );
                        })}
                      </div>
                      {itemErr && (
                        <div class="apv-err" role="alert">
                          {itemErr}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Outgoing reply bubble once you answered */}
              {item.state === 'answered' && (
                <div class="apv-row apv-out">
                  <div class={`apv-bubble apv-out ${item.action === 'deny' ? 'denied' : 'approved'}`}>
                    <div class="apv-reply-status">
                      <Icon name={item.action === 'deny' ? 'x' : 'check'} size={13} />
                      <span>{item.actions.find((a) => a.id === item.action)?.label ?? item.action ?? 'Answered'}</span>
                    </div>
                    {item.message && <div class="apv-reply-text">{item.message}</div>}
                    <div class="apv-reply-meta">
                      {item.signed ? `Signed on ${item.device?.name ?? 'device'}` : item.via === 'page' ? 'Answered here' : `On ${item.device?.name ?? 'device'}`}
                      {item.answeredAt ? ` · ${clock(item.answeredAt)}` : ''}
                    </div>
                  </div>
                </div>
              )}

              {/* Quiet system line for expired / cancelled */}
              {(item.state === 'expired' || item.state === 'cancelled') && (
                <div class="apv-sys">
                  {item.state === 'expired' ? 'Expired without an answer' : `Cancelled${item.cancelReason ? `: ${item.cancelReason}` : ''}`}
                </div>
              )}

              {item.progress && <div class="apv-sys" role="status">{item.progress.summary}</div>}
            </div>
          );
        })}
      </div>

      {/* Bottom composer bar, styled like regular chat composer */}
      {activeWaiting ? (
        <form
          class="apv-composer"
          onSubmit={(e) => e.preventDefault()}
        >
          <input
            type="text"
            class="apv-input"
            maxLength={1000}
            value={note}
            onInput={(e) => setDraft({ id: activeWaiting.id, text: e.currentTarget.value })}
            placeholder={`Reply to “${activeWaiting.title}”…`}
          />
          {activeWaiting.actions
            .filter((a) => !activeWaiting.requirePhone || a.id === 'deny')
            .slice(0, 2)
            .map((act) => (
              <button
                key={act.id}
                type="button"
                class={`apv-btn ${act.id === 'deny' ? 'deny' : act.needs === 'signed' ? 'primary' : ''}`}
                disabled={!!busy || (!!activeWaiting.signing && act.id !== 'deny')}
                onClick={() => void answer(activeWaiting, act, note)}
              >
                {act.needs === 'signed' && <Icon name="lock" size={12} />}
                {act.label}
              </button>
            ))}
        </form>
      ) : (
        <div class="apv-composer idle">
          <span class="muted-label">{slug === 'alerts' ? 'Alerts from your services arrive here automatically.' : 'No requests waiting right now.'}</span>
        </div>
      )}

      {lightbox && (
        <div class="apv-lightbox" role="dialog" aria-label="Redacted screenshot preview" onClick={() => setLightbox(null)}>
          <img src={lightbox} alt="Full redacted preview" />
        </div>
      )}
    </section>
  );
}
