/** An Android Sharesheet pick opens one editable draft. No reads of file contents until a chat is chosen. */
import './Forward.css';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { android, type NativeShare } from '../android.ts';
import { sharedFile } from '../device.ts';
import { inboxSnap } from '../inbox.ts';
import { chatPersonOf, communitiesOf, convLabel, convTitle, netName } from '../model.ts';
import { picked } from '../pairpick.ts';
import { destination, rankedDestinations } from '../shareTargets.ts';
import { db, editing, go, rev, unreachable } from '../state.ts';
import { showOwnOnce } from '../stream.ts';
import { Avatar, Modal } from './bits.tsx';
import { Icon } from './icons.tsx';

export function ShareTo({ share }: { share: NativeShare }) {
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const read = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => read.current?.abort(), []);
  const close = () => {
    read.current?.abort();
    android!.finishShare(share);
  };
  const files = share.files;
  const choose = async (id: string) => {
    if (read.current) return;
    if (editing.peek()) return setError('Finish editing your message, then share again.');
    const controller = (read.current = new AbortController());
    setError('');
    const selected: File[] = [];
    try {
      for (const [index, file] of files.entries()) {
        setProgress(`Reading ${index + 1} of ${files.length}…`);
        selected.push(await sharedFile(share.id, index, file, controller.signal));
        if (controller.signal.aborted) return;
      }
    } catch {
      if (!controller.signal.aborted) setError(`Could not read ${files[selected.length].name}. Nothing was attached.`);
      return;
    } finally {
      read.current = null;
      setProgress('');
    }
    if (controller.signal.aborted || android!.share.peek() !== share) return;
    const c = db.conversations.get(id);
    if (!c || !destination(c, !!files.length)) return setError('This chat is no longer available. Choose another.');
    if (editing.peek()) return setError('Finish editing your message, then share again.');
    // An explicit DM wins over a previous choice on the same person's page. Leave other routes' drafts alone.
    const person = chatPersonOf(c);
    if (person) picked.value = { ...picked.peek(), [person.id]: { at: id, to: id, ts: Date.now() } };
    android!.finishShare(share, { convId: id, files: selected });
    go({ view: 'inbox', conv: id });
    showOwnOnce(c);
  };

  // A shortcut is a choice of one exact route. Wait for a live sync before trusting a cold-start snapshot.
  const direct = share.conversationId;
  const fresh = android!.fresh.value;
  const attempted = useRef(false);
  useLayoutEffect(() => {
    if (!direct || attempted.current || (!fresh && !unreachable.value)) return;
    attempted.current = true;
    const c = db.conversations.get(direct);
    if (!fresh || !c || !destination(c, !!files.length)) return setError('This chat is no longer available. Choose another.');
    void choose(direct);
  }, [direct, fresh, unreachable.value]);

  if (direct && !error) {
    if (fresh && !files.length) return null;
    return <Modal title="Share to a chat" onClose={close}><p role="status">{progress || 'Opening chat…'}</p></Modal>;
  }
  return (
    <Modal title="Share to a chat" onClose={close}>
      <div class="fwd">
        <div class="fwd-preview">
          <Icon name={files.length ? 'paperclip' : 'share'} size={16} />
          <span>
            {files.length > 1 && <b>{files.length} files · </b>}
            {files.map((f) => f.name).join(', ')}
            {files.length && share.text ? ' · ' : ''}{share.text}
          </span>
        </div>
        <p class="fwd-sub" role="status">{error || progress || 'Choose a chat to review the draft before sending.'}</p>
        <ChatList files={!!files.length} busy={!!progress} choose={choose} />
      </div>
    </Modal>
  );
}

function ChatList({ files, busy, choose }: { files: boolean; busy: boolean; choose(id: string): void }) {
  const [query, setQuery] = useState('');
  const all = useMemo(() => rankedDestinations(files).map(({ c, from }) => {
    const community = communitiesOf(c)[0];
    const parent = c.parentId && db.conversations.get(c.parentId);
    const where = [community?.name, parent && convTitle(parent), netName(c.network), from.label].filter(Boolean).join(' · ');
    const title = convTitle(c);
    return { c, title, where, avatar: c.avatar ?? community?.icon, search: `${title} ${convLabel(c)} ${where}`.toLowerCase() };
  }), [rev.value, inboxSnap.value, files]);
  const needle = query.trim().toLowerCase();
  const matches = needle ? all.filter((row) => row.search.includes(needle)) : all;

  return (
    <>
      <label class="search fwd-search">
        <Icon name="search" size={15} />
        <input type="search" placeholder="Search conversations" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      </label>
      <div class="fwd-list">
        {matches.slice(0, 80).map(({ c, title, where, avatar }) => (
          <button key={c.id} class="fwd-row" disabled={busy} onClick={() => void choose(c.id)}>
            <Avatar id={c.id} name={title} url={avatar} size={32} square={c.shape !== 'direct'} network={c.network} />
            <span class="fwd-row-text">
              <b>{c.shape === 'channel' || c.shape === 'thread' ? `#${title}` : title}</b>
              <small>{where}</small>
            </span>
          </button>
        ))}
        {!matches.length && <div class="fwd-empty">{needle ? 'No matching conversations' : 'No connected chats can receive this share.'}</div>}
        {matches.length > 80 && <div class="fwd-more">Showing 80 of {matches.length}. Search to narrow the list.</div>}
      </div>
    </>
  );
}
