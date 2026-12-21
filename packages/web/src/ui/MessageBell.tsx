import { useCallback, useRef, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { answer, bellVoteOf, rateDecision, type BellVote } from '../loudness.ts';
import type { PickerOption } from './kit/scrub.ts';
import { LazyPicker } from './kit/lazy.tsx';
import { DECISION_LEVEL } from './Marks.tsx';

type Direction = 'ring' | 'quiet' | 'more' | 'less';
type Stop = Direction | 'current';

const ACTION_META: Record<Direction, { label: string; wanted: string; answer: P.BellAnswer; feedback: string }> = {
  ring: { label: 'Sound', wanted: 'Wanted sound', answer: 'sooner', feedback: 'sound' },
  quiet: { label: 'No sound', wanted: 'Wanted silent alert', answer: 'could_wait', feedback: 'no-sound' },
  more: { label: 'Louder', wanted: 'Louder', answer: 'louder', feedback: 'louder' },
  less: { label: 'Quieter', wanted: 'Quieter', answer: 'quieter', feedback: 'quieter' },
};

/** Exact k=0 dock coordinates (px offset from anchor center + scale) matching each bottom-right corner badge. */
const DOCK_SPEC: Record<Stop, { dx: string; dy: string; scale: string }> = {
  current: { dx: '5.2px', dy: '5.3px', scale: '0.58' },
  more: { dx: '5.4px', dy: '4.9px', scale: '0.63' },
  less: { dx: '5.4px', dy: '4.8px', scale: '0.63' },
  quiet: { dx: '0.8px', dy: '5.1px', scale: '1' },
  ring: { dx: '1.35px', dy: '5.15px', scale: '0.82' },
};

let nextMaskId = 0;

const stopOf = (v: BellVote): Stop => (v === null || v === 'agree' ? 'current' : v);

function BadgePaths({ vote, forMask = false }: { vote: Exclude<BellVote, null>; forMask?: boolean }) {
  const sw = forMask ? 4.6 : 1.75;
  const stroke = forMask ? '#000' : 'currentColor';
  switch (vote) {
    case 'agree':
      return <path d="M14.5 18.5 16.9 20.9 21.9 15.4" stroke={stroke} stroke-width={sw} />;
    case 'more':
      return <path d="M18.5 21.6V14.1M15.4 17.1l3.1-3.1 3.1 3.1" stroke={stroke} stroke-width={sw} />;
    case 'less':
      return <path d="M18.5 14v7.5M15.4 18.5l3.1 3.1 3.1-3.1" stroke={stroke} stroke-width={sw} />;
    case 'quiet':
      return <path d="M15.6 15.4l5.4 5.4M21 15.4l-5.4 5.4" stroke={stroke} stroke-width={sw} />;
    case 'ring':
      return (
        <>
          <circle cx="14.9" cy="18.2" r={forMask ? 2.6 : 1.05} fill={stroke} stroke="none" />
          <path d="M17.6 15.8a3.6 3.6 0 0 1 0 4.8M20.2 13.9a6.3 6.3 0 0 1 0 8.6" stroke={stroke} stroke-width={forMask ? 4.2 : 1.7} />
        </>
      );
  }
}

/** Fixed-geometry bell icon with an SVG-masked bottom-right feedback sub-icon that works on any surface. */
function BellGlyph({ tier, vote }: { tier: P.NotifyTier; vote: BellVote }) {
  const maskIdRef = useRef('');
  if (!maskIdRef.current) maskIdRef.current = `mbm-${++nextMaskId}`;
  const maskId = maskIdRef.current;
  const state = vote === 'agree' ? 'agreed' : vote ? 'corrected' : 'none';
  return (
    <svg class={`icon msg-bell-mark ${state}`} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {vote && (
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="24" height="24" fill="#fff" />
            <g fill="none" stroke-linecap="round" stroke-linejoin="round">
              <BadgePaths vote={vote} forMask />
            </g>
          </mask>
        </defs>
      )}
      <g stroke="currentColor" stroke-width="1.8" mask={vote ? `url(#${maskId})` : undefined} transform="translate(-0.7 -0.6) scale(0.92)">
        {tier === 'digest' || tier === 'drop' ? (
          <>
            <path d="M8.7 3.2A6 6 0 0 1 18 8.2c0 2 .2 3.7.6 5" />
            <path d="M17 17.2H3.2s2.8-2 2.8-9a4.8 4.8 0 0 1 .3-1.7" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
            <path d="m2.8 2.8 18.4 18.4" />
          </>
        ) : (
          <>
            <path d="M6 8.2a6 6 0 0 1 12 0c0 6.8 2.8 8.8 2.8 8.8H3.2S6 15 6 8.2Z" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
            {tier === 'push' && <path d="M2.2 10a9.8 9.8 0 0 1 2.7-6.7M21.8 10a9.8 9.8 0 0 0-2.7-6.7" />}
          </>
        )}
      </g>
      {vote && (
        <g class="msg-bell-badge" fill="none" stroke-linecap="round" stroke-linejoin="round">
          <BadgePaths vote={vote} />
        </g>
      )}
    </svg>
  );
}

const ACTION_STROKE: Record<Stop, number> = { current: 2.15, ring: 1.95, quiet: 1.95, more: 2, less: 2 };
const SPEAKER_CONE = 'M11 5 6 9H2v6h4l5 4V5Z';

/** Action icons inside the open picker; speaker cone unfolds smoothly beside the growing waves or cross. */
function ActionIcon({ stop }: { stop: Stop }) {
  return (
    <svg class="icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={ACTION_STROKE[stop]} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {stop === 'current' && <path d="M20 6 9 17l-5-5" />}
      {stop === 'more' && <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />}
      {stop === 'less' && <path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" />}
      {(stop === 'ring' || stop === 'quiet') && <path class="msg-bell-extra" d={SPEAKER_CONE} />}
      {stop === 'ring' && <path class="msg-bell-core" d="M15.5 8.5a5 5 0 0 1 0 7M18.8 5.8a8.8 8.8 0 0 1 0 12.4" />}
      {stop === 'quiet' && <path class="msg-bell-core" d="m21.5 8.8-6.4 6.4M15.1 8.8l6.4 6.4" />}
    </svg>
  );
}

/**
 * Notification feedback bell anchored on the current selection. The closed bell shows the hub's original decision
 * plus the saved feedback as a bottom-right corner sub-icon that morphs into its full icon when the picker opens.
 */
export function MessageBell({
  m,
  tier,
  compact = false,
  onOpenChange: onParentOpen,
}: {
  m: P.MessageView;
  tier: P.NotifyTier;
  compact?: boolean;
  onOpenChange?: (open: boolean, closedRect?: { left: number; top: number; right: number; bottom: number }) => void;
}) {
  const [closingAnchor, setClosingAnchor] = useState<Stop | null>(null);
  const openRef = useRef(false);

  const onOpenChange = useCallback(
    (on: boolean, closedRect?: { left: number; top: number; right: number; bottom: number }) => {
      openRef.current = on;
      if (!on) setClosingAnchor(null);
      onParentOpen?.(on, closedRect);
    },
    [onParentOpen],
  );

  const vote = bellVoteOf(m.triage);
  const decision = DECISION_LEVEL[tier];
  const stateText = vote === 'agree' ? 'Good decision' : vote ? ACTION_META[vote].wanted : 'No feedback';
  const feedbackAttr = vote === 'agree' ? 'good' : vote ? ACTION_META[vote].feedback : '';
  const order: Stop[] = tier === 'push' ? ['current', 'quiet', 'less'] : ['ring', 'more', 'current', 'less'];
  const rawAnchor = closingAnchor && order.includes(closingAnchor) ? closingAnchor : stopOf(vote);
  const anchorStop: Stop = order.includes(rawAnchor) ? rawAnchor : 'current';
  const anchorIdx = order.indexOf(anchorStop);

  const select = (action: Exclude<BellVote, null>) => {
    const clearing = action === vote;
    if (clearing && openRef.current) setClosingAnchor(stopOf(vote));
    else setClosingAnchor(null);
    if (action === 'agree') {
      void rateDecision(m, clearing ? null : 'up');
    } else {
      void answer(m, ACTION_META[action].answer);
    }
  };

  const options: PickerOption<Stop>[] = order.map((stop, idx) => {
    const dist = idx - anchorIdx;
    const absDist = Math.abs(dist);
    const isAnchor = stop === anchorStop;
    const isSaved = (stop === 'current' && vote === 'agree') || (stop !== 'current' && vote === stop);
    const dock = DOCK_SPEC[stop];
    const label =
      stop === 'current'
        ? vote === 'agree'
          ? 'Clear agreement'
          : 'Good decision'
        : (isSaved ? 'Clear ' : '') + ACTION_META[stop].label;

    if (isAnchor) {
      return {
        value: stop,
        label,
        leading: (
          <span
            class={`msg-bell-anchor${isSaved ? ' msg-bell-saved' : ''}`}
            style={{ '--dock-x': dock.dx, '--dock-y': dock.dy, '--dock-scale': dock.scale } as Record<string, string>}
          >
            <span class="msg-bell-face">
              <BellGlyph tier={tier} vote={vote} />
            </span>
            <span class="msg-bell-action">
              <ActionIcon stop={stop} />
            </span>
          </span>
        ),
      };
    }

    return {
      value: stop,
      label,
      leading: (
        <span
          class={`msg-bell-glyph msg-bell-step-${Math.min(absDist, 3)}${isSaved ? ' msg-bell-saved' : ''}`}
          style={{ '--dist': String(dist) } as Record<string, string>}
        >
          <ActionIcon stop={stop} />
        </span>
      ),
    };
  });

  return (
    <span class={`msg-bell${vote ? ' has-feedback' : ''}`} data-feedback={feedbackAttr}>
      <LazyPicker<Stop>
        variant="icon"
        compact={compact}
        value={anchorStop}
        stopClickPropagation
        data-track="notification feedback"
        title=""
        aria-label={`Notification feedback · ${decision} · ${stateText}`}
        options={options}
        onOpenChange={onOpenChange}
        onSelectCurrent={() => select(anchorStop === 'current' ? 'agree' : anchorStop)}
        onChange={(value) => select(value === 'current' ? 'agree' : value)}
      />
    </span>
  );
}
