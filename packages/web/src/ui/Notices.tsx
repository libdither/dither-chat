/**
 * Notices (docs/notices.md): the inbox's row, here, and the list (NoticesPane.tsx), a chunk of its own loaded the first
 * time Notices opens, so the app's first load does not carry it.
 */
import type * as P from '@dither-chat/protocol';
import { useEffect } from 'preact/hooks';
import { ago } from '../format.ts';
import { loadNotices, noticesPage, unreadNotices } from '../notices.ts';
import { noticesBoot } from '../state.ts';
import { LoadFailure } from './LoadFailure.view.tsx';
import { Icon } from './icons.tsx';
import { lazyChunk } from './lazy.ts';
import { Loading } from './Loader.tsx';
import { useNavigation } from './navigation.tsx';

let fetched = false;

/** The inbox's row: shown while the hub has notices. */
export function NoticesRow() {
  const nav = useNavigation();
  const boot = noticesBoot.value;
  const page = noticesPage.value;
  useEffect(() => {
    if (boot && !fetched) {
      fetched = true;
      void loadNotices();
    }
  }, [!!boot]);
  if (!boot) return null;
  const unread = unreadNotices(page);
  const newest = page?.items[0];
  // The list's word is newer than the bootstrap's (a grant given since).
  const access = page?.access ?? boot.access;
  return (
    <button class="row requests-row notices-row" data-track="notices row" onClick={() => nav.go({ view: 'notices' })} title="What your accounts and services told you">
      <span class="row-avatar">
        <span class="requests-icon">
          <Icon name="bell" size={18} />
        </span>
      </span>
      <span class="row-main">
        <span class="row-top">
          <span class="row-title">
            Notices {unread.length > 0 && <span class="requests-count">{unread.length}</span>}
          </span>
          {newest && <span class="row-time">{ago(newest.at)}</span>}
        </span>
        <span class="row-bottom">
          <span class="row-preview">
            {access !== 'granted' ? accessLine(access) : unread.length > 0 ? `${unread.length} unread · open all notices` : (newest?.title ?? 'Nothing yet')}
          </span>
        </span>
      </span>
    </button>
  );
}

export function accessLine(a: P.NoticeAccessState): string {
  if (a === 'pending') return 'Waiting for you to approve it in dither-accounts';
  if (a === 'denied') return 'You declined it in dither-accounts';
  if (a === 'off') return 'Off: the hub runs without dither-accounts';
  return 'dither-accounts is not reachable';
}

const noticesChunk = lazyChunk(() => import('./NoticesPane.tsx'));

export function NoticesPaneLazy(p: { focus?: string; onBack?: () => void }) {
  const { mod, failed, retry } = noticesChunk.use();
  if (mod) return <mod.NoticesPane {...p} />;
  return (
    <section class="pane requests-pane notices-pane">
      {failed ? <LoadFailure pane what="Notices" retry={retry} /> : <Loading fill label="Loading…" />}
    </section>
  );
}
NoticesPaneLazy.preload = () => void noticesChunk.load().catch(() => {});
