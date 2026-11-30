/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
/**
 * A poll on a post being written (docs/feed.md "A poll on a post"): its choices, as many as the network takes, and
 * how long it runs. The post's words are its question. Drawn in both composers; what stops it from going is said by
 * the composer, in the same words the hub would use (protocol postpoll.ts postPollProblem).
 */
import { h } from 'preact';
import type * as P from '@dither-chat/protocol';
import type { PostRules } from '@dither-chat/protocol/compose';
import { pollLengthLabel } from '@dither-chat/protocol/postpoll';
import type { Kit } from './lazy.tsx';

type PollRules = NonNullable<PostRules['poll']>;

/** A poll just opened: two empty choices and the network's usual length. */
export const newPoll = (rules: PollRules): P.PostPollDraft => ({ options: ['', ''], minutes: rules.defaultMinutes });

/** The poll as it is sent: the choices written, trimmed. */
export const pollToSend = (poll: P.PostPollDraft): P.PostPollDraft => ({ options: poll.options.map((o) => o.trim()).filter(Boolean), minutes: poll.minutes });

export function PollForm({ poll, rules, kit, onChange, onRemove, disabled }: { poll: P.PostPollDraft; rules: PollRules; kit: Kit; onChange: (p: P.PostPollDraft) => void; onRemove: () => void; disabled?: boolean }) {
  const set = (i: number, v: string) => {
    const options = poll.options.map((o, j) => (j === i ? v : o));
    // A new empty row once the last is used, up to the network's most.
    if (i === options.length - 1 && v && options.length < rules.maxOptions) options.push('');
    onChange({ ...poll, options });
  };
  const drop = (i: number) => onChange({ ...poll, options: poll.options.filter((_, j) => j !== i) });
  return (
    <div class="compose-poll" data-poll-form>
      <div class="compose-poll-head">
        <kit.Icon name="list" size={13} /> Poll
        <span class="compose-poll-limit">
          {rules.minOptions} to {rules.maxOptions} choices
        </span>
        <button type="button" class="icon-btn small" aria-label="Remove the poll" title="Remove the poll" onClick={onRemove} disabled={disabled}>
          <kit.Icon name="x" size={13} />
        </button>
      </div>
      {poll.options.map((o, i) => (
        <div class="compose-poll-row">
          <input value={o} maxLength={rules.optionMax} placeholder={i < rules.minOptions ? `Choice ${i + 1}` : 'Add a choice'} aria-label={`Choice ${i + 1}`} onInput={(e) => set(i, (e.currentTarget as HTMLInputElement).value)} disabled={disabled} />
          <span class="compose-poll-left" aria-hidden="true">
            {rules.optionMax - [...o].length}
          </span>
          {poll.options.length > rules.minOptions && !!o && (
            <button type="button" class="icon-btn small" aria-label={`Remove choice ${i + 1}`} onClick={() => drop(i)} disabled={disabled}>
              <kit.Icon name="x" size={12} />
            </button>
          )}
        </div>
      ))}
      <label class="compose-poll-length">
        <kit.Icon name="clock" size={13} /> Runs for
        <select value={poll.minutes} aria-label="How long the poll runs" onChange={(e) => onChange({ ...poll, minutes: Number((e.currentTarget as HTMLSelectElement).value) })} disabled={disabled}>
          {rules.lengths.map((m) => (
            <option value={m}>{pollLengthLabel(m)}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
