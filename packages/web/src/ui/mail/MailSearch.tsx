/**
 * Mail search (docs/mail.md, slice 7). In Mail, a search is a list key (`s:<query>`, protocol searchList), so the
 * route needs nothing new: the sidebar shows this in place of a list, and a thread opens beside it as from a list.
 *
 * The hub's own hits come at once (GET /api/mail/search); when they are under 20, or when you ask, the servers are
 * searched too, and what only they found shows after, under "On the server", with each server's note (Proton cannot
 * search the text of messages). MailSearchGroup is the app search page's Mail group: the hub's top two.
 */
import type * as P from '@dither-chat/protocol';
import { bareSubject, searchList } from '@dither-chat/protocol';
import { useResource } from '../lifetime.ts';
import { SearchError } from '../SearchError.view.tsx';
import { useEffect } from 'preact/hooks';
import { isGroupThread, senderLine, threadName } from '../../mail/model.ts';
import { MailTile } from '../MailLists.tsx';
import { absorbMailThreads, api, db, mailRev } from '../../state.ts';
import { mailChanged } from '../../versions.ts';
import { Avatar, Empty } from '../bits.tsx';
import { Icon } from '../icons.tsx';
import { listTime } from './listTime.ts';
import { Loading } from '../Loader.tsx';
import { MoreResults } from '../more.tsx';
import { useNavigation } from '../navigation.tsx';

/** Under this many of the hub's own hits, the servers are asked without asking you. */
const ASK_SERVER_UNDER = 20;

interface Found {
  q: string;
  hits: P.MailSearchHit[];
  next: string | null;
  mode: P.MailSearchPage['mode'] | null;
  corrected: string | null;
  loading: boolean;
  error: string | null;
  server: P.MailSearchPage['server'] | null;
  serverLoading: boolean;
}

/** The last few searches, so going back from a thread shows them at once. */
const held = new Map<string, Found>();
const keep = (f: Found) => {
  held.delete(f.q);
  held.set(f.q, f);
  while (held.size > 6) held.delete(held.keys().next().value!);
  mailChanged();
};

/** A search's answer, unless it has been dropped from `held` meanwhile. */
const update = (q: string, patch: Partial<Found>) => {
  const f = held.get(q);
  if (f) keep({ ...f, ...patch });
};

/** `server`: true asks every account's server; 'auto' leaves out those searched locally (the hub holds all their mail). */
const ask = (q: string, o: { cursor?: string | null; limit?: number; server?: boolean | 'auto'; signal?: AbortSignal } = {}) =>
  api<P.MailSearchPage>(`/api/mail/search?q=${encodeURIComponent(q)}&limit=${o.limit ?? 50}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ''}${o.server ? `&server=${o.server === 'auto' ? 'auto' : '1'}` : ''}`, { signal: o.signal });

/** Threads from a page go where the reader and the lists find them. */
const absorb = (hits: P.MailSearchHit[]) => absorbMailThreads(hits.map((h) => h.thread), { notify: false });

/** Unlike thread lists, a search needs to ask the hub again after a manual mail check. */
export function refreshSearch(q: string) {
  const f = held.get(q);
  if (f && !f.loading && !f.serverLoading) return run(q);
}

async function run(q: string) {
  keep({ q, hits: held.get(q)?.hits ?? [], next: null, mode: null, corrected: null, loading: true, error: null, server: null, serverLoading: false });
  try {
    const p = await ask(q);
    absorb(p.hits);
    update(q, { hits: p.hits, next: p.next, mode: p.mode, corrected: p.corrected ?? null, loading: false });
    if (p.hits.length < ASK_SERVER_UNDER && !p.next) void askServers(q, false);
  } catch (e) {
    update(q, { loading: false, error: (e as Error).message });
  }
}

async function more(q: string) {
  const f = held.get(q);
  if (!f?.next || f.loading) return;
  update(q, { loading: true });
  try {
    // A corrected search pages on as corrected.
    const p = await ask(f.corrected ?? q, { cursor: f.next });
    absorb(p.hits);
    const have = new Set(f.hits.map((h) => h.thread.id));
    update(q, { hits: [...f.hits, ...p.hits.filter((h) => !have.has(h.thread.id))], next: p.next, loading: false });
  } catch (e) {
    update(q, { loading: false, error: (e as Error).message });
  }
}

/** The servers asked: when you ask, every one; on its own (few hits here), not those searched locally. */
async function askServers(q: string, asked = true) {
  const f = held.get(q);
  if (!f || f.serverLoading) return;
  update(q, { serverLoading: true });
  try {
    const p = await ask(q, { limit: 1, server: asked ? true : 'auto' });
    absorb(p.server?.hits ?? []);
    update(q, { server: p.server ?? { hits: [], accounts: [] }, serverLoading: false });
  } catch (e) {
    update(q, { server: { hits: [], accounts: [] }, serverLoading: false, error: (e as Error).message });
  }
}

/** A snippet's matches, marked; it is plain text, so it stays out of innerHTML. */
function Marked({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\u0001[^\u0002]*\u0002)/).map((part) => (part.startsWith('\u0001') ? <mark>{part.slice(1, -1)}</mark> : part))}
    </>
  );
}

/** One thread found: who wrote, when the matching message came, the subject, and what matched. */
function HitRow({ hit, list, active, showAccount }: { hit: P.MailSearchHit; list: string; active?: boolean; showAccount: boolean }) {
  const nav = useNavigation();
  // The hub's newer copy of the thread, once it has sent one (read, starred).
  const t = db.mail.threads.get(hit.thread.id) ?? hit.thread;
  const other = [...t.from].reverse().find((f) => !f.self) ?? t.from[t.from.length - 1];
  const name = other?.name || other?.email || '?';
  const account = db.mail.accounts.get(t.accountId);
  const group = isGroupThread(t);
  return (
    <button class={`row mail-row mail-hit ${active ? 'active' : ''} ${t.unread ? 'unread' : ''}`} data-thread={t.id} onClick={() => nav.go({ view: 'inbox', mail: list, conv: t.id })}>
      <span class="row-avatar">
        {/* One colour per sender name: a sender writing from news@ and events@ is one face. A thread with more people is a chat named by its subject, with the envelope tile. */}
        {group ? <MailTile /> : <Avatar id={other?.name || other?.email || t.id} name={name} size={36} />}
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            {showAccount && account && <span class="mail-acc-dot" style={{ background: account.color }} title={account.address ?? account.label} />}
            <span class="mail-row-who">{group ? threadName(t) : senderLine(t)}</span>
            {t.count > 1 && <span class="mail-count">{t.count}</span>}
          </span>
          {t.flagged && <Icon name="star" size={12} class="mail-star" />}
          {t.attachments && <Icon name="paperclip" size={12} class="mail-clip" />}
          <span class="row-time">{listTime(hit.at)}</span>
        </span>
        <span class="row-bottom">
          <span class="mail-row-subject">{group ? senderLine(t) : bareSubject(t.subject) || '(no subject)'}</span>
          {hit.matches > 1 && <span class="mail-hit-n" title={`${hit.matches} messages in it match`}>{hit.matches}</span>}
          {t.unread > 0 && <span class="unread-dot" />}
        </span>
        {(hit.snippet || t.preview) && (
          <span class="row-bottom">
            <span class="row-preview mail-hit-snip">{hit.snippet ? <Marked text={hit.snippet} /> : t.preview}</span>
          </span>
        )}
      </span>
    </button>
  );
}

/** Some account's server was left out because the hub holds all of its mail (server=auto). */
const skipped = (server: NonNullable<P.MailSearchPage['server']>) => server.accounts.some((a) => a.state === 'local');

/** What the servers said: who could not be asked, and what they cannot search. */
function ServerNotes({ server }: { server: NonNullable<P.MailSearchPage['server']> }) {
  const label = (id: string) => {
    const a = db.mail.accounts.get(id);
    return a?.address ?? a?.label ?? id;
  };
  const lines = server.accounts.flatMap((a) => [
    ...(a.state === 'failed' || a.state === 'offline' ? [`${label(a.accountId)}: ${a.state === 'offline' ? 'not searched' : 'the search failed'}${a.error ? ` (${a.error})` : ''}.`] : []),
    // Searched locally: the hub holds all of it, so its server was not asked.
    ...(a.state === 'local' ? [`${label(a.accountId)}: searched here, since this hub holds all of its mail. Search the servers too to ask it all the same.`] : a.note ? [`${label(a.accountId)}: ${a.note}`] : []),
  ]);
  if (!lines.length) return null;
  return (
    <div class="mail-search-notes">
      {lines.map((l) => (
        <p class="mail-list-note mail-search-note">{l}</p>
      ))}
    </div>
  );
}

/**
 * A search's results in a mail list's place: its box is the Inbox header's (ui/Sidebar.tsx MailListSearch), so the
 * search keeps the list it was typed in (mail/model.ts listSearch).
 */
export function MailSearch({ q, active }: { q: string; active?: string }) {
  mailRev.value;
  const list = searchList(q);
  const f = q.trim() ? held.get(q) : undefined;
  useEffect(() => {
    if (q.trim() && !held.has(q)) void run(q);
  }, [q]);
  const showAccount = db.mail.accounts.size > 1;
  const serverHits = f?.server?.hits ?? [];
  return (
    <div class="mail-search">
      <div class="side-scroll mail-list" aria-label="Mail found" aria-busy={!!f?.loading}>
        {!q.trim() && (
          <Empty icon="search" title="Search your mail">
            Words match subjects, people and the text of mail this hub has fetched; the servers are searched too when few match here. from:, to:, with:, subject:, in:, label:, has:attachment, is:unread, is:starred, account:, before:, during: and after: narrow it.
          </Empty>
        )}
        {f?.corrected && f.hits.length > 0 && (
          <p class="mail-list-note">
            Nothing matched “{q}”, so these are for <b>{f.corrected}</b>.
          </p>
        )}
        {f?.mode === 'substring' && f.hits.length > 0 && <p class="mail-list-note">These match inside words, not whole words.</p>}
        {f?.hits.map((h) => <HitRow key={h.thread.id} hit={h} list={list} active={h.thread.id === active} showAccount={showAccount} />)}
        {f?.loading && <Loading label={f.hits.length ? undefined : 'Searching…'} inline={f.hits.length > 0} />}
        {f?.error && (
          <div class="mail-list-note" role="alert">
            Could not search: {f.error}{' '}
            <button class="link-btn" onClick={() => void run(q)}>
              Try again
            </button>
          </div>
        )}
        {f && !f.loading && f.next && <MoreResults key={f.next} class="mail-more" root=".side-scroll" onMore={() => void more(q)} />}
        {f && !f.loading && !f.next && (!f.server || skipped(f.server)) && !f.serverLoading && (f.hits.length > 0 || !!f.server) && (
          <button class="mail-more" onClick={() => void askServers(q)}>
            Search the servers too
          </button>
        )}
        {f?.serverLoading && <Loading inline label="Searching the servers…" />}
        {serverHits.length > 0 && (
          <>
            <h3 class="mail-search-head">On the server</h3>
            {serverHits.map((h) => (
              <HitRow key={h.thread.id} hit={h} list={list} active={h.thread.id === active} showAccount={showAccount} />
            ))}
          </>
        )}
        {f && !f.loading && !f.serverLoading && !f.hits.length && !serverHits.length && !f.error && (
          <Empty icon="search" title="No mail matches">
            {f.server && !skipped(f.server) ? 'Not here, and not on the servers either.' : 'Only mail this hub holds is searched here.'}
          </Empty>
        )}
        {f?.server && <ServerNotes server={f.server} />}
      </div>
    </div>
  );
}

async function readGroup(q: string, signal: AbortSignal) {
  const page = await ask(q, { limit: 2, signal });
  if (!signal.aborted) absorb(page.hits);
  return page;
}

/** The app search page's Mail group: the hub's top two and the way to the rest in Mail. */
export function MailSearchGroup({ q }: { q: string }) {
  const nav = useNavigation();
  mailRev.value;
  const result = useResource(q, readGroup);
  if (result?.tag === 'failed') return <SearchError class="search-error" message="Could not search mail." retry={result.retry} />;
  if (result?.tag !== 'ready' || !result.data.hits.length) return null;
  const page = result.data;
  const list = searchList(q);
  return (
    <section class="search-group mail-search-group" aria-label="Mail">
      <button class="search-group-head" tabIndex={-1} onClick={() => nav.go({ view: 'inbox', mail: list })}>
        <Icon name="mail" size={12} /> Mail
      </button>
      {page.hits.map((h) => (
        <HitRow key={h.thread.id} hit={h} list={list} showAccount={db.mail.accounts.size > 1} />
      ))}
      <button class="link-btn mail-search-all" onClick={() => nav.go({ view: 'inbox', mail: list })}>
        {page.next ? 'More in Mail' : 'Open in Mail'}
      </button>
    </section>
  );
}
