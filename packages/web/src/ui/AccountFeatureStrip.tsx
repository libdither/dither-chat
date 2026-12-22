import type * as P from '@dither-chat/protocol';
import { http, FEATURE_INTERFACE } from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import type { AccountRow } from '../accountrows.ts';
import { android } from '../android.ts';
import { webLinks } from '../linkSites.ts';
import { callEndpoint, db, toast } from '../state.ts';
import { FEATURE_ICON, featureLabel } from './AccountFeatures.tsx';
import { Icon } from './icons.tsx';

/** Ask dither-accounts for one interface of one account: a request on its page. */
function AskButton({ row, f, again }: { row: AccountRow; f: P.FeatureView; again?: boolean }) {
  const [busy, setBusy] = useState(false);
  const iface = FEATURE_INTERFACE[f.feature];
  if (!iface) return null;
  return (
    <button
      class="btn small"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await callEndpoint(http.askAccount, { params: { id: row.id }, body: { interface: iface } });
          toast({ kind: 'info', title: 'Asked dither-accounts', body: `Approve it on its page to see this account's ${featureLabel(f.feature, row.network).toLowerCase()} here.` });
        } catch (e: any) {
          toast({ kind: 'error', title: 'Could not ask', body: e.message });
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Asking…' : again ? 'Ask again' : 'Show it here'}
    </button>
  );
}

/** On the account's page: each feature with its state, what stopped it, and asking for the ones not used here. */
export function FeatureStrip({ row }: { row: AccountRow }) {
  const links = webLinks(row.chat);
  if (!row.features.length && !links) return null;
  const page = db.accountsManager?.url ?? null;
  return (
    <ul class="feat-strip" aria-label="What it does here">
      {row.features.map((f) => {
        const label = featureLabel(f.feature, row.network);
        return (
          <li class={`feat-chip ${f.state}`} data-feature={f.feature} data-state={f.state}>
            <span class="feat-chip-icon">
              <Icon name={FEATURE_ICON[f.feature]} size={16} />
            </span>
            <span class="feat-chip-text">
              <b>{label}</b>
              {f.state === 'on' ? null : f.state === 'asked' ? (
                <small>
                  Asked: approve it on{' '}
                  {page ? (
                    <a href={page} target="_blank" rel="noopener">
                      dither-accounts’ page
                    </a>
                  ) : (
                    'dither-accounts’ page'
                  )}
                </small>
              ) : (
                <small title={f.why}>{f.state === 'off' ? 'Not shown here' : f.state === 'denied' ? 'Declined on dither-accounts’ page' : f.why}</small>
              )}
            </span>
            {(f.state === 'off' || f.state === 'denied') && <AskButton row={row} f={f} again={f.state === 'denied'} />}
          </li>
        );
      })}
      {links && (
        <li class={`feat-chip ${links.state}`} data-feature="links" data-state={links.state}>
          <span class="feat-chip-icon"><Icon name="link" size={16} /></span>
          <span class="feat-chip-text">
            <b>Open web links</b>
            <small>{links.text}</small>
          </span>
          <button class="btn ghost" onClick={() => android?.open('links')}>Android settings</button>
        </li>
      )}
    </ul>
  );
}
