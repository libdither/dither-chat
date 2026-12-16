/**
 * Threads, forums and group DMs beyond messages (docs/threads.md), a chunk of its own (ThreadsLazy.tsx): a forum's
 * posts with their tags, first messages and order, a channel's thread browser with its archived and your private
 * threads, the forms to start a thread or a post, and the About page's thread and group cards. Every write goes
 * through the hub, which asks the network afresh whether this account may; a refusal comes back as its sentence.
 */
import './Profile.css';
import './ChatTimeline.css';
import type * as P from '@dither-chat/protocol';
import { NETWORK_META, namedTags, POST_TAGS_MAX, postProblem, THREAD_NAME_MAX, THREAD_NOTIFY_LABEL, threadNameProblem } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { ago } from '../format.ts';
import { authorName, convTitle, effectiveLevel, netName, plainBody, resolvedTopic, ruleIcon, threadsOf, threadWords, topicForum, unreadOf } from '../model.ts';
import { askConfirm } from '../confirm.ts';
import { api, db, isSelfIdentity, metaRev, rev, toast } from '../state.ts';
import { ableAccount, followThread, threadDialog, threadMuteChoices, threadNotify, type ThreadDialog } from '../threads.ts';
import { uploadFile } from '../upload.ts';
import { Count, Empty, Modal } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Picker } from './kit/index.ts';
import { Card } from './ProfileShell.tsx';
import { openConv } from '../opening.ts';
import './Threads.css';

// ---------------------------------------------------------------- posts

/** A forum's or channel's threads the hub has, archived ones too, newest activity first. */
function allThreads(convId: string): P.ConversationView[] {
  return (db.threads.get(convId) ?? []).map((id) => db.conversations.get(id)).filter((t): t is P.ConversationView => !!t);
}

/** A post's start: when it was made, else its id's time is not known here, so its first or latest message. */
const startedAt = (t: P.ConversationView) => t.thread?.createdAt ?? t.thread?.first?.ts ?? t.lastMessageAt ?? 0;
/** The network said when it started: else "Newest first" would sort as "Latest activity" does (Zulip's topics). */
const dated = (t: P.ConversationView) => t.thread?.createdAt != null || !!t.thread?.first;

function TagChips({ forum, ids }: { forum: P.ForumView | undefined; ids: string[] }) {
  const tags = namedTags(forum, ids);
  if (!tags.length) return null;
  return (
    <span class="forum-tags">
      {tags.map((t) => (
        <span class="forum-tag">
          {t.emoji ? `${t.emoji} ` : ''}
          {t.name}
        </span>
      ))}
    </span>
  );
}

function PostRow({ t, forum, gallery }: { t: P.ConversationView; forum: P.ForumView | undefined; gallery: boolean }) {
  const first = t.thread?.first ?? null;
  const shown = first ?? t.lastMessage;
  const by = t.thread?.ownerId ?? first?.authorId ?? null;
  // A resolved Zulip topic is done, not put away: it stays as bright as the rest.
  const resolved = resolvedTopic(t);
  const u = unreadOf(t);
  return (
    <button class={`forum-post ${t.archived && !resolved ? 'archived' : ''} ${gallery ? 'tile' : ''} ${u.unread && !u.muted ? 'unread' : ''} ${u.muted ? 'muted' : ''}`} onClick={() => openConv(t)}>
      {gallery && (t.thread?.cover ? <img class="forum-cover" src={t.thread.cover} alt="" loading="lazy" /> : <span class="forum-cover none"><Icon name="image" size={22} /></span>)}
      <span class="forum-post-head">
        {t.thread?.pinned && <Icon name="pin" size={12} />}
        <b>{convTitle(t)}</b>
        {resolved ? (
          <span class="forum-tag resolved">
            <Icon name="check" size={11} /> Resolved
          </span>
        ) : (
          t.archived && <span class="forum-tag muted">Archived</span>
        )}
        {t.thread?.locked && <Icon name="lock" size={12} />}
        {(u.unread > 0 || u.muted) && (
          <span class="forum-count">
            {u.muted && <Icon name={ruleIcon(effectiveLevel(t).level)} size={12} class="chan-muted" />}
            {u.badge > 0 ? <Count n={u.badge} /> : u.unread > 0 && <span title={`${u.unread} unread`}>{u.unread > 99 ? '99+' : u.unread} new</span>}
          </span>
        )}
      </span>
      <TagChips forum={forum} ids={t.thread?.tags ?? []} />
      {!gallery && shown && (
        <span class="forum-preview">
          {shown.authorId ? `${authorName(shown.authorId)}: ` : ''}
          {plainBody(shown.text, t.network)}
        </span>
      )}
      <small class="forum-meta">
        {by ? `${isSelfIdentity(by) ? 'You' : authorName(by)} · ` : ''}
        {t.thread?.messageCount != null ? `${t.thread.messageCount} message${t.thread.messageCount === 1 ? '' : 's'} · ` : ''}
        {t.lastMessageAt ? ago(t.lastMessageAt) : ''}
        {t.thread?.following.length ? ' · following' : ''}
      </small>
    </button>
  );
}

/** A forum or media channel's page: its posts, by latest activity or newest, filtered by tag, a gallery for media. */
export function ForumView({ c }: { c: P.ConversationView }) {
  rev.value;
  const forum = c.forum;
  const words = threadWords(c);
  const [sort, setSort] = useState<'activity' | 'created'>(forum?.sort ?? 'activity');
  const [tags, setTags] = useState<ReadonlySet<string>>(new Set());
  // Zulip's resolved topics are done, not put away: its own apps list them with the rest.
  const [archived, setArchived] = useState(topicForum(c));
  // Older posts than the account said at start, a page at a time (a Zulip channel's older topics): asked of the network.
  const [older, setOlder] = useState<{ next: number | null; busy: boolean; note?: string }>({ next: 0, busy: false });
  const loadOlder = async () => {
    if (older.next === null) return;
    setOlder({ ...older, busy: true });
    try {
      const r = await api<P.ThreadPageView>(`/api/conversations/${c.id}/threads?offset=${older.next}`);
      setOlder({ next: r.next, busy: false, ...(r.note ? { note: r.note } : {}) });
    } catch (e) {
      setOlder({ next: older.next, busy: false, note: (e as Error).message });
    }
  };
  const gallery = (forum?.layout ?? (c.variant === 'media' ? 'gallery' : 'list')) === 'gallery';
  const all = allThreads(c.id);
  // "Newest first" only where some post says when it started; else it is "Latest activity" again.
  const sorts = all.some(dated);
  const order = sorts ? sort : 'activity';
  const posts = all
    .filter((t) => archived || !t.archived)
    .filter((t) => !tags.size || (t.thread?.tags ?? []).some((x) => tags.has(x)))
    .sort((a, b) => Number(!!b.thread?.pinned) - Number(!!a.thread?.pinned) || (order === 'created' ? startedAt(b) - startedAt(a) : (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)));
  const toggle = (id: string) => setTags((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  return (
    <div class="forum">
      {c.topic && <p class="forum-topic">{c.topic}</p>}
      <div class="forum-bar">
        {ableAccount(c, 'forumPosts') && (
          <button class="btn primary small" onClick={() => (threadDialog.value = { kind: 'post', convId: c.id })}>
            <Icon name="pencil" size={13} /> New {words.one}
          </button>
        )}
        {sorts && (
          <Picker
            aria-label="Order"
            title="Order"
            value={sort}
            onChange={(v) => setSort(v as 'activity' | 'created')}
            options={[
              { value: 'activity', label: 'Latest activity' },
              { value: 'created', label: 'Newest first' },
            ]}
          />
        )}
        <label class="forum-check">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived((e.target as HTMLInputElement).checked)} /> Show {words.archived.toLowerCase()}
        </label>
        {ableAccount(c, 'listThreads') && (
          <button class="btn ghost small" onClick={() => (threadDialog.value = { kind: 'browse', convId: c.id, tab: 'archived' })}>
            <Icon name="archive" size={13} /> Load {words.archived.toLowerCase()} {words.many}
          </button>
        )}
      </div>
      {older.note && <p class="pf-hint">{older.note}</p>}
      {!!forum?.tags.length && (
        <div class="forum-filter" role="group" aria-label="Filter by tag">
          {forum.tags.map((t) => (
            <button class={`chip-btn ${tags.has(t.id) ? 'on' : ''}`} aria-pressed={tags.has(t.id)} onClick={() => toggle(t.id)}>
              {t.emoji ? `${t.emoji} ` : ''}
              {t.name}
            </button>
          ))}
        </div>
      )}
      {posts.length === 0 && <Empty icon="forum" title={tags.size ? `No ${words.many} with those tags loaded` : `No ${words.many} loaded`} />}
      <div class={gallery ? 'forum-grid' : 'forum-list'}>
        {posts.map((t) => (
          <PostRow t={t} forum={forum} gallery={gallery} />
        ))}
      </div>
      {c.network === 'zulip' && ableAccount(c, 'listThreads') && older.next !== null && (
        <button class="btn ghost small forum-more" disabled={older.busy} onClick={() => void loadOlder()}>
          {older.busy ? 'Loading…' : `Load older ${words.many}`}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the browser

function ThreadBrowser({ c, tab: first }: { c: P.ConversationView; tab: 'active' | 'archived' | 'mine' }) {
  rev.value;
  const [tab, setTab] = useState(first);
  const [page, setPage] = useState<{ ids: string[]; next: number | null; note?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async (t: typeof tab, offset: number) => {
    if (t === 'active') return;
    setBusy(true);
    try {
      const r = await api<P.ThreadPageView>(`/api/conversations/${c.id}/threads?archived=1${t === 'mine' ? '&mine=1' : ''}&offset=${offset}`);
      setPage((p) => ({ ids: [...(offset && p ? p.ids : []), ...r.conversationIds], next: r.next, ...(r.note ? { note: r.note } : {}) }));
    } catch (e) {
      setPage({ ids: [], next: null, note: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setPage(null);
    void load(tab, 0);
  }, [tab]);
  const list = tab === 'active' ? threadsOf(c.id).filter((t) => !t.archived) : (page?.ids ?? []).map((id) => db.conversations.get(id)).filter((t): t is P.ConversationView => !!t);
  const pick = (t: P.ConversationView) => {
    threadDialog.value = null;
    openConv(t);
  };
  const words = threadWords(c);
  return (
    <div class="thread-browser">
      <div class="thread-tabs" role="tablist">
        {(['active', 'archived', ...(ableAccount(c, 'myThreads') && c.variant !== 'forum' && c.variant !== 'media' ? (['mine'] as const) : [])] as const).map((t) => (
          <button role="tab" aria-selected={tab === t} class={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {t === 'active' ? 'Active' : t === 'archived' ? words.archived : 'Your private ones'}
          </button>
        ))}
      </div>
      {page?.note && <p class="pf-hint">{page.note}</p>}
      {list.length === 0 && !busy && <Empty icon="thread" title={tab === 'active' ? `No active ${words.many} loaded` : 'None found'} />}
      <div class="pf-rows">
        {list.map((t) => (
          <button class="pf-row" onClick={() => pick(t)}>
            <span class="pf-chan-icon">
              <Icon name="thread" size={16} />
            </span>
            <span class="pf-row-text">
              <b>{convTitle(t)}</b>
              <small>
                {t.thread?.private ? 'Private · ' : ''}
                {t.lastMessageAt ? ago(t.lastMessageAt) : ''}
              </small>
            </span>
          </button>
        ))}
      </div>
      {busy && <p class="pf-hint">Asking {netName(c.network)}…</p>}
      {page?.next != null && !busy && (
        <button class="btn ghost small" onClick={() => void load(tab, page.next!)}>
          More
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- starting

async function uploads(files: File[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) out.push((await uploadFile(f, f.name, f.type || 'application/octet-stream')).id);
  return out;
}

function StartThread({ c, messageId, name: first }: { c: P.ConversationView; messageId?: string; name?: string }) {
  const [name, setName] = useState(first ?? '');
  const [body, setBody] = useState('');
  const [priv, setPriv] = useState(false);
  const [busy, setBusy] = useState(false);
  const problem = threadNameProblem(name);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await api<P.CreatedThreadView>(`/api/conversations/${c.id}/threads`, { body: { name, ...(messageId ? { message: messageId } : {}), ...(priv ? { private: true } : {}), ...(body.trim() ? { body } : {}), accountId: ableAccount(c, 'createThreads') } });
      threadDialog.value = null;
      const t = db.conversations.get(r.conversationId);
      if (t) openConv(t);
      toast({ kind: 'info', title: 'Thread started', body: name.trim() }, 3000);
    } catch (e) {
      toast({ kind: 'error', title: 'Could not start the thread', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="thread-form" onSubmit={(e) => (e.preventDefault(), !problem && void submit())}>
      <label>
        Name
        <input class="input" value={name} maxLength={THREAD_NAME_MAX} autoFocus onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      </label>
      {!messageId && (
        <label>
          First message (optional)
          <textarea class="input" rows={3} value={body} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
        </label>
      )}
      {c.variant !== 'announcement' && !messageId && (
        <label class="forum-check">
          <input type="checkbox" checked={priv} onChange={(e) => setPriv((e.target as HTMLInputElement).checked)} /> Private: only people you add, and moderators, see it
        </label>
      )}
      {name && problem && <small class="about-reason">{problem}</small>}
      <button class="btn primary" disabled={busy || !!problem}>
        {busy ? 'Starting…' : 'Start thread'}
      </button>
    </form>
  );
}

function NewPost({ c }: { c: P.ConversationView }) {
  const forum = c.forum;
  // A Zulip channel starts a topic: its name and first message.
  const topic = topicForum(c);
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const problem = postProblem({ name, body, tags, files: files.length }, forum?.tags.length ? forum : null) ?? (c.variant === 'media' && !files.length ? 'A media channel post starts with a picture or a video' : null);
  const toggle = (id: string) => setTags((t) => (t.includes(id) ? t.filter((x) => x !== id) : t.length < POST_TAGS_MAX ? [...t, id] : t));
  const submit = async () => {
    setBusy(true);
    try {
      const attachments = await uploads(files);
      const r = await api<P.CreatedThreadView>(`/api/conversations/${c.id}/posts`, { body: { name, body, tags, attachments, accountId: ableAccount(c, 'forumPosts') } });
      threadDialog.value = null;
      const t = db.conversations.get(r.conversationId);
      if (t) openConv(t);
      toast({ kind: 'info', title: topic ? 'Topic started' : 'Posted', body: name.trim() }, 3000);
    } catch (e) {
      toast({ kind: 'error', title: topic ? 'Could not start the topic' : 'Could not post it', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="thread-form" onSubmit={(e) => (e.preventDefault(), !problem && void submit())}>
      <label>
        {topic ? 'Topic' : 'Title'}
        <input class="input" value={name} maxLength={THREAD_NAME_MAX} autoFocus onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        Message
        <textarea class="input" rows={5} value={body} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
      </label>
      {!!forum?.tags.length && (
        <div class="forum-filter" role="group" aria-label="Tags">
          {forum.tags.map((t) => (
            <button type="button" class={`chip-btn ${tags.includes(t.id) ? 'on' : ''}`} aria-pressed={tags.includes(t.id)} title={t.moderated ? 'Only moderators may use this tag' : undefined} onClick={() => toggle(t.id)}>
              {t.emoji ? `${t.emoji} ` : ''}
              {t.name}
            </button>
          ))}
        </div>
      )}
      <label>
        Files
        <input type="file" multiple accept={c.variant === 'media' ? 'image/*,video/*' : undefined} onChange={(e) => setFiles([...((e.target as HTMLInputElement).files ?? [])])} />
      </label>
      {(name || body || files.length > 0) && problem && <small class="about-reason">{problem}</small>}
      <button class="btn primary" disabled={busy || !!problem}>
        {busy ? (topic ? 'Starting…' : 'Posting…') : topic ? 'Start topic' : 'Post'}
      </button>
    </form>
  );
}

/** What the thread menus opened: the browser or a form, over the page. */
export function ThreadsLayer() {
  rev.value;
  const d: ThreadDialog | null = threadDialog.value;
  const c = d ? db.conversations.get(d.convId) : undefined;
  if (!d || !c) return null;
  const close = () => (threadDialog.value = null);
  const words = threadWords(c);
  const More = words.many.replace(/^./, (x) => x.toUpperCase());
  const title = d.kind === 'browse' ? `${More} in ${convTitle(c)}` : d.kind === 'post' ? `New ${words.one} in ${convTitle(c)}` : d.messageId ? 'Create thread from message' : `Start a thread in ${convTitle(c)}`;
  return (
    <Modal title={title} onClose={close}>
      {d.kind === 'browse' && <ThreadBrowser c={c} tab={d.tab ?? 'active'} />}
      {d.kind === 'start' && <StartThread c={c} messageId={d.messageId} name={d.name} />}
      {d.kind === 'post' && <NewPost c={c} />}
    </Modal>
  );
}

// ---------------------------------------------------------------- About cards

/** A thread's About card: following and how it notifies, archiving and locking where you may. */
export function ThreadCard({ c, view, onDone }: { c: P.ConversationView; view: P.AboutView; onDone: (v: P.AboutView) => void }) {
  metaRev.value; // whether an account that can follow it is connected
  const t = view.thread!;
  const [busy, setBusy] = useState(false);
  const follow = !!ableAccount(c, 'followThreads');
  const words = threadWords(c);
  const state = async (change: { archived?: boolean; locked?: boolean }, what: string) => {
    setBusy(true);
    try {
      onDone(await api<P.AboutView>(`/api/conversations/${c.id}/thread-state`, { body: { ...change, ...(view.accountId ? { accountId: view.accountId } : {}) } }));
      toast({ kind: 'info', title: what, body: convTitle(c) }, 3000);
    } catch (e) {
      toast({ kind: 'error', title: `Could not change the ${words.one}`, body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const joined = !!c.thread?.following.length || t.joined;
  const net = NETWORK_META[c.network].name;
  // A Zulip topic: muted or not, for good (no timers), whether followed or not; no locking; archiving is resolving.
  const zulip = c.network === 'zulip';
  const muted = zulip ? !!(c.nativeMute?.muted ?? t.muted) : !!(c.thread?.muted ?? t.muted);
  return (
    <Card title={words.one === 'topic' ? 'Topic' : 'Thread'} icon="thread">
      {follow && (
        <>
          <p class="pf-hint">{joined ? `You follow it: ${net} tells you of its messages as set below.` : zulip ? 'You do not follow it: it notifies you as its channel does.' : 'You do not follow it: only mentions of you reach you from it.'}</p>
          <div class="pf-actions-row">
            <button class="btn ghost small" disabled={busy} onClick={() => void followThread(c, !joined)}>
              <Icon name={joined ? 'bellOff' : 'bell'} size={13} /> {joined ? 'Unfollow' : 'Follow'}
            </button>
          </div>
          {joined && (
            <div class="pf-level">
              <Picker
                aria-label="Thread notifications"
                title="Thread notifications"
                value={c.thread?.notify ?? t.notify ?? ''}
                placeholder="As its channel"
                onChange={(v) => void threadNotify(c, { notify: v as P.ThreadNotify })}
                options={(['all', 'mentions', 'none'] as const).map((n) => ({ value: n, label: THREAD_NOTIFY_LABEL[n] }))}
              />
            </div>
          )}
          {(joined || zulip) && (
            <div class="pf-level">
              <Picker
                aria-label={`Mute the ${words.one} on ${net}`}
                title={`Mute on ${net}`}
                value={muted ? 'on' : ''}
                onChange={(v) => void threadNotify(c, v === '' ? { muted: false } : { muted: true, minutes: v === 'forever' || v === 'on' ? null : Number(v) })}
                options={
                  zulip
                    ? [
                        { value: '', label: `Not muted on ${net}` },
                        { value: 'on', label: `Muted on ${net}` },
                      ]
                    : [
                        { value: '', label: `Not muted on ${net}` },
                        ...(muted
                          ? [
                              {
                                value: 'on',
                                label: `Muted on ${net}${c.thread?.mutedUntil ? ` until ${new Date(c.thread.mutedUntil).toLocaleString()}` : ''}`,
                                disabled: true,
                              },
                            ]
                          : []),
                        ...threadMuteChoices().map(([v, label]) => ({ value: v, label })),
                      ]
                }
              />
            </div>
          )}
        </>
      )}
      <div class="pf-actions-row">
        <button class="btn ghost small" disabled={busy || !t.canArchive} title={t.canArchive ? undefined : t.reason} onClick={() => void state({ archived: !t.archived }, t.archived ? words.unarchived : words.archived)}>
          <Icon name={zulip ? 'check' : 'archive'} size={13} /> {t.archived ? words.unarchive : words.archive}
        </button>
        {!zulip && (
          <button class="btn ghost small" disabled={busy || !t.canLock} title={t.canLock ? undefined : 'You need the Manage Threads permission.'} onClick={() => void state({ locked: !t.locked }, t.locked ? 'Unlocked' : 'Locked')}>
            <Icon name="lock" size={13} /> {t.locked ? 'Unlock' : 'Lock'}
          </button>
        )}
      </div>
      {!t.canArchive && t.reason && (
        <small class="about-reason">
          <Icon name="lock" size={11} /> {t.reason}
        </small>
      )}
    </Card>
  );
}

/** A group's owner card: who owns it, taking someone out or handing it over (its picture is the page's big picture, PictureEditor.tsx). */
export function GroupCard({ c, view, onDone }: { c: P.ConversationView; view: P.AboutView; onDone: (v: P.AboutView) => void }) {
  rev.value;
  const o = view.ownership!;
  const [busy, setBusy] = useState(false);
  const acct = view.accountId ? { accountId: view.accountId } : {};
  const run = async (path: string, body: object, what: string) => {
    setBusy(true);
    try {
      onDone(await api<P.AboutView>(path, { body: { ...body, ...acct } }));
      toast({ kind: 'info', title: what, body: convTitle(c) }, 3000);
    } catch (e) {
      toast({ kind: 'error', title: 'Could not change the group', body: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const others = (view.members?.list ?? []).filter((m) => !isSelfIdentity(m.identityId) && m.identityId !== o.owner);
  return (
    <Card title="Group" icon="users">
      <p class="pf-hint">{o.youOwn ? 'You own this group.' : o.owner ? `${authorName(o.owner)} owns this group.` : 'Its owner left.'}</p>
      {(o.canRemove || o.canTransfer) &&
        others.map((m) => (
          <div class="pf-actions-row">
            <span class="pf-member-name">{authorName(m.identityId)}</span>
            {o.canRemove && (
              <button
                class="btn ghost small danger"
                disabled={busy}
                onClick={() =>
                  void askConfirm({
                    title: `Remove ${authorName(m.identityId)}?`,
                    body: `Remove ${authorName(m.identityId)} from ${convTitle(c)}?`,
                    confirmLabel: 'Remove',
                    danger: true,
                  }).then((ok) => ok && void run(`/api/conversations/${c.id}/members/${m.identityId}/remove`, {}, 'Removed'))
                }
              >
                Remove
              </button>
            )}
            {o.canTransfer && (
              <button
                class="btn ghost small danger"
                disabled={busy}
                onClick={() =>
                  void askConfirm({
                    title: `Make ${authorName(m.identityId)} the owner?`,
                    body: `Make ${authorName(m.identityId)} the owner of ${convTitle(c)}?\n\nYou can no longer remove people from it, or take it back yourself.`,
                    confirmLabel: 'Transfer ownership',
                    danger: true,
                  }).then((ok) => ok && void run(`/api/conversations/${c.id}/members/${m.identityId}/owner`, {}, 'Handed over'))
                }
              >
                Make owner
              </button>
            )}
          </div>
        ))}
      {!o.youOwn && o.reason && <small class="about-reason">{o.reason} Removing people and handing it over are the owner's.</small>}
    </Card>
  );
}
