/** An Android Sharesheet pick opens one editable draft. No reads of file contents until a chat is chosen. */
import './Forward.css';
import { sendBlocker, type ConversationView } from '@dither-chat/protocol';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { android, type NativeShare } from '../android.ts';
import { sharedFile } from '../device.ts';
import { isQuietConv } from '../feed.ts';
import { chatPersonOf, communitiesOf, convLabel, convTitle, frozenPlaceOf, netName } from '../model.ts';
import { picked } from '../pairpick.ts';
import { heldRequest } from '../requestsSummary.ts';
import { db, editing, go, pref, rev } from '../state.ts';
import { showOwnOnce, takesOwn } from '../stream.ts';
import { Avatar, Modal } from './bits.tsx';
import { Icon } from './icons.tsx';

function destination(c: ConversationView, files: boolean) {
  if (isQuietConv(c) || c.variant === 'follow' || !takesOwn(c) || frozenPlaceOf(c) || heldRequest(db.requests, c.id)) return null;
  const accounts = c.vantages.map((v) => db.accounts.get(v.accountId)).filter((a) => !!a);
  const preferred = !chatPersonOf(c) && pref('sendAs')[c.id];
  const from = accounts.find((a) => a.id === preferred) ?? accounts.find((a) => a.status === 'online') ?? accounts[0];
  if (!from || sendBlocker(c, from) || !from.capabilities.includes(files ? 'sendMedia' : 'send')) return null;
  return from;
}

export function ShareTo({ share }: { share: NativeShare }) {
  const [query, setQuery] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const read = useRef<AbortController | null>(null);
  useEffect(() => () => read.current?.abort(), []);
  const close = () => {
    read.current?.abort();
    android!.finishShare(share);
  };
  const files = share.files;
  const all = useMemo(() => [...db.conversations.values()]
    .flatMap((c) => {
      const from = destination(c, !!files.length);
      if (!from) return [];
      const community = communitiesOf(c)[0];
      const parent = c.parentId && db.conversations.get(c.parentId);
      const where = [community?.name, parent && convTitle(parent), netName(c.network), from.label].filter(Boolean).join(' · ');
      return [{ c, title: convTitle(c), where, avatar: c.avatar ?? community?.icon, search: `${convTitle(c)} ${convLabel(c)} ${where}`.toLowerCase() }];
    })
    .sort((a, b) => (b.c.lastMessageAt ?? 0) - (a.c.lastMessageAt ?? 0)), [rev.value, files]);
  const needle = query.trim().toLowerCase();
  const matches = needle ? all.filter((row) => row.search.includes(needle)) : all;

  const choose = async (id: string) => {
    if (read.current) return;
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
        <label class="search fwd-search">
          <Icon name="search" size={15} />
          <input type="search" placeholder="Search conversations" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
        <div class="fwd-list">
          {matches.slice(0, 80).map(({ c, title, where, avatar }) => (
            <button key={c.id} class="fwd-row" disabled={!!progress} onClick={() => void choose(c.id)}>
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
      </div>
    </Modal>
  );
}
