import type * as P from '@dither-chat/protocol';
import { answer, rateDecision, saidOf } from '../loudness.ts';
import { isTier } from '../marks.ts';
import { Icon } from './icons.tsx';
import { LazyPicker } from './kit/lazy.tsx';
import { DECISION_LEVEL } from './Marks.tsx';

type Direction = 'louder' | 'quieter';

/** The middle row is always the original decision. A vote never changes what the bell describes. */
export function MessageBell({ m }: { m: P.MessageView }) {
  const t = m.triage;
  if (!t || !isTier(t.decision)) return null;
  const good = t.rating === 'up';
  const said = saidOf(t);
  const notified = t.decision === 'push' || t.decision === 'quiet';
  const icon = good ? 'bell' : !notified ? 'bellOff' : t.decision === 'push' ? 'bellRing' : 'bell';
  const decision = DECISION_LEVEL[t.decision];
  const state = good ? 'Good decision' : said === 'louder' ? 'Louder' : said === 'quieter' ? 'Quieter' : '';
  const label = state ? decision + ' · ' + state : decision;
  const arrow = (value: Direction, name: string) => ({
    value,
    label: (said === value ? 'Undo ' : '') + name,
    leading: <Icon name={value === 'louder' ? 'chevronUp' : 'chevronDown'} size={20} class={said === value ? 'bell-selected' : ''} />,
  });
  return (
    <span
      class="msg-bell"
      data-feedback={good ? 'good' : said ?? ''}
      data-hidden={(!notified && !state) || undefined}
      data-tip={label}
      data-tip-sub={good ? 'Double-click to undo' : 'Double-click if this was right'}
      data-tip-side="top"
    >
      <LazyPicker<Direction | 'original'>
        variant="icon"
        value="original"
        accented={!!state}
        stopClickPropagation
        data-track="notification feedback"
        title=""
        aria-label={'Notification feedback · ' + label}
        options={[
          arrow('louder', 'Louder'),
          { value: 'original', label: decision, leading: <Icon name={icon} size={16} /> },
          arrow('quieter', 'Quieter'),
        ]}
        onChange={(value) => { if (value !== 'original') void answer(m, value); }}
        onDoubleActivate={() => void rateDecision(m, good ? null : 'up')}
      />
    </span>
  );
}
