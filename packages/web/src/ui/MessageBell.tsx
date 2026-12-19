import type { Signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';
import { answer, rateDecision, saidOf } from '../loudness.ts';
import { Icon } from './icons.tsx';
import { LazyPicker } from './kit/lazy.tsx';
import { DECISION_LEVEL } from './Marks.tsx';

const directions = { louder: 'Louder', quieter: 'Quieter' };
type Direction = keyof typeof directions;

/** The middle row is always the original decision. A vote never changes what the bell describes. */
export function MessageBell({ m, tier, reveal }: { m: P.MessageView; tier: P.NotifyTier; reveal?: Signal<boolean> }) {
  const good = m.triage?.rating === 'up';
  const said = saidOf(m.triage);
  // Most long timelines have many held-back messages. Only the row in use needs a picker.
  if (reveal && !good && !said && !reveal.value) return null;
  const icon = good || tier === 'quiet' ? 'bell' : tier === 'push' ? 'bellRing' : 'bellOff';
  const decision = DECISION_LEVEL[tier];
  const state = good ? 'Good decision' : said && directions[said];
  const label = state ? decision + ' · ' + state : decision;
  const arrow = (value: Direction) => ({
    value,
    label: (said === value ? 'Undo ' : '') + directions[value],
    leading: <Icon name={value === 'louder' ? 'chevronUp' : 'chevronDown'} size={20} class={said === value ? 'bell-selected' : ''} />,
  });
  return (
    <span
      class="msg-bell"
      data-feedback={good ? 'good' : said ?? ''}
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
          arrow('louder'),
          { value: 'original', label: decision, leading: <Icon name={icon} size={16} /> },
          arrow('quieter'),
        ]}
        onChange={(value) => { if (value !== 'original') void answer(m, value); }}
        onDoubleActivate={() => void rateDecision(m, good ? null : 'up')}
      />
    </span>
  );
}
