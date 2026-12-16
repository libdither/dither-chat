/**
 * What an account does here, drawn (docs/accounts.md "One list"): its badge and the small feature icons on its row.
 * AccountFeatureStrip.tsx shows the details when the account page opens.
 */
import type * as P from '@dither-chat/protocol';
import { FEATURE_LABEL, NETWORK_META } from '@dither-chat/protocol';
import { type AccountRow, isNetwork, KIND_META, kindName } from '../accountrows.ts';
import { webLinks } from '../linkSites.ts';
import { NetBadge } from './bits.tsx';
import { Icon } from './icons.tsx';

export const FEATURE_ICON: Record<P.AccountFeature, string> = {
  chat: 'chat',
  calls: 'phone',
  spaces: 'hash',
  feed: 'rss',
  mail: 'mail',
  calendar: 'calendar',
  notices: 'bell',
};

/** A feature's name on this row: `spaces` in the network's own word (Servers, Spaces, Communities). */
export function featureLabel(f: P.AccountFeature, network: P.Network | null): string {
  if (f !== 'spaces' || !network) return FEATURE_LABEL[f];
  const noun = NETWORK_META[network].spaceNoun;
  const plural = noun.endsWith('y') ? `${noun.slice(0, -1)}ies` : `${noun}s`;
  return plural[0].toUpperCase() + plural.slice(1);
}

const STATE_WORD: Record<P.FeatureState, string> = { on: 'on', trouble: 'stopped', off: 'not used here', asked: 'asked for', denied: 'declined' };

/** Round badge: a chat network's own, else the kind's icon on its colour. */
export function KindBadge({ kind, size = 16 }: { kind: string; size?: number }) {
  if (isNetwork(kind)) return <NetBadge network={kind} size={size} />;
  const m = KIND_META[kind] ?? { color: '#5B7083', icon: 'mail' };
  return (
    <span class="net-badge" style={{ width: `${size}px`, height: `${size}px`, background: m.color }} title={kindName(kind)}>
      <Icon name={m.icon} size={Math.round(size * 0.56)} style={{ color: '#fff' }} />
    </span>
  );
}

/** The row's icons: dim for what it offers that is not used here, a dot on what stopped. Labels are in their titles. */
export function FeatureIcons({ row, size = 13 }: { row: AccountRow; size?: number }) {
  const links = webLinks(row.chat);
  if (!row.features.length && !links) return null;
  const title = links ? `Open web links · ${links.text}` : undefined;
  return (
    <span class="feat-icons" role="list" aria-label="What it does here">
      {row.features.map((f) => {
        const label = featureLabel(f.feature, row.network);
        const title = `${label}: ${STATE_WORD[f.state]}${f.why ? `. ${f.why}` : ''}`;
        return (
          <span class={`feat ${f.state}`} role="listitem" title={title} aria-label={title} data-feature={f.feature} data-state={f.state}>
            <Icon name={FEATURE_ICON[f.feature]} size={size} />
          </span>
        );
      })}
      {links && (
        <span class={`feat ${links.state}`} role="listitem" title={title} aria-label={title} data-feature="links" data-state={links.state}>
          <Icon name="link" size={size} />
        </span>
      )}
    </span>
  );
}
