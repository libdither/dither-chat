/**
 * The heavier part of rich messages (docs/rich-messages.md), a chunk loaded the first time a message needs it: a bot's
 * buttons and selects (pressed and chosen from here where the account can, docs/apps.md; link buttons open their link), an activity invite,
 * quotes of the stored messages a message links to, the voice-message and sound-file players and the embed video player.
 */
import '../ChatTimeline.css';
import { useComputed } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import type * as P from '@dither-chat/protocol';
import { waveformPoints } from '@dither-chat/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { canPress, picksOf, press, pressState, stateWords } from '../../apps.ts';
import { fileFacts } from '../../files.ts';
import { clock } from '../../format.ts';
import { renderMarkdown } from '../../markdown.ts';
import { authorName, plainBody } from '../../model.ts';
import { fileKey, playback, playFile, playingKey } from '../../nowplaying.ts';
import { metaRev, openMessage } from '../../state.ts';
import { Icon } from '../icons.tsx';
import { Video } from '../Video.tsx';
import './rich.css';

const NOT_YET = 'None of your accounts here can press this from dither: open the message on its network to use it';

/** A label or emoji written as body Markdown (custom emoji as <:name:id>), drawn as the body draws it. */
function Label({ text, network }: { text: string; network: P.Network }) {
  return <span dangerouslySetInnerHTML={{ __html: renderMarkdown(text, { network, user: () => null, room: () => null }) }} />;
}

function Button({ c, m }: { c: P.ButtonFact; m: P.MessageView }) {
  metaRev.value;
  const inner = (
    <>
      {c.emoji && <Label text={c.emoji} network={m.network} />}
      {c.label && <span>{c.label}</span>}
      {c.style === 'link' && <Icon name="external" size={12} />}
    </>
  );
  if (c.style === 'link' && c.url && /^https?:\/\//i.test(c.url) && !c.disabled)
    return (
      <a class="rc-btn link" href={c.url} target="_blank" rel="noreferrer noopener" title={c.url}>
        {inner}
      </a>
    );
  // Pressed only by a click of the owner's, once: no press goes while the last one on this message waits.
  const pressable = !c.disabled && !!c.id && c.style !== 'link' && c.style !== 'premium' && canPress(m);
  const busy = pressState(m.id)?.state === 'sending';
  return (
    <button class={`rc-btn ${c.style}`} disabled={!pressable || busy} title={c.disabled ? 'Turned off by the bot' : pressable ? undefined : NOT_YET} data-track="bot button" onClick={() => pressable && !busy && void press(m, c.id!)}>
      {inner}
    </button>
  );
}

const WHAT: Record<P.SelectKind, string> = { string: 'an option', user: 'people', role: 'roles', mentionable: 'people or roles', channel: 'channels' };

/** A select: its options (or the place's people, roles or channels) to choose from, sent once when chosen. */
function Select({ c, m }: { c: P.SelectFact; m: P.MessageView }) {
  metaRev.value; // account capabilities can change while open
  const usable = !c.disabled && !!c.id && canPress(m);
  const min = c.min ?? 1;
  const max = c.max ?? 1;
  const [picked, setPicked] = useState<string[]>(() => (c.options ?? []).filter((o) => o.default).map((o) => o.value));
  const [names, setNames] = useState<Record<string, string>>({});
  const [q, setQ] = useState('');
  const [picks, setPicks] = useState<P.AppPickView[]>([]);
  const box = useRef<HTMLDetailsElement>(null);
  const busy = pressState(m.id)?.state === 'sending';
  const fromPlace = c.select !== 'string';
  useEffect(() => {
    if (!usable || !fromPlace) return;
    const t = setTimeout(() => void picksOf(m.conversationId, c.select, q).then(setPicks, () => setPicks([])), 250);
    return () => clearTimeout(t);
  }, [q, usable]);
  const send = (values: string[]) => {
    if (busy || values.length < min || values.length > max) return;
    if (box.current) box.current.open = false;
    void press(m, c.id!, values);
  };
  const toggle = (value: string, name: string) => {
    setNames((n) => ({ ...n, [value]: name }));
    if (max === 1) return send([value]);
    setPicked((p) => (p.includes(value) ? p.filter((x) => x !== value) : p.length >= max ? p : [...p, value]));
  };
  const label = picked.length ? picked.map((v) => c.options?.find((o) => o.value === v)?.label ?? names[v] ?? v).join(', ') : (c.placeholder ?? `Pick ${WHAT[c.select]}`);
  const rows: { value: string; label: string; description?: string }[] = fromPlace ? picks.map((p) => ({ value: p.value, label: p.kind === 'channel' ? `#${p.name}` : p.kind === 'role' ? `@${p.name}` : p.name })) : (c.options ?? []).map((o) => ({ value: o.value, label: o.label, description: o.description }));
  return (
    <details class="rc-select" ref={box}>
      <summary title={usable ? undefined : NOT_YET} data-track="bot select">
        <span>{label}</span>
        <Icon name="chevronDown" size={14} />
      </summary>
      {usable && fromPlace && <input class="rc-find" type="search" placeholder={`Find ${WHAT[c.select]} you know here`} value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />}
      {rows.length ? (
        <ul>
          {rows.map((o) =>
            usable ? (
              <li class={picked.includes(o.value) ? 'picked' : ''}>
                <button class="rc-opt" disabled={busy} aria-pressed={picked.includes(o.value)} onClick={() => toggle(o.value, o.label)}>
                  <b>{o.label}</b>
                  {o.description && <small>{o.description}</small>}
                </button>
              </li>
            ) : (
              <li class={picked.includes(o.value) ? 'picked' : ''}>
                <b>{o.label}</b>
                {o.description && <small>{o.description}</small>}
              </li>
            ),
          )}
        </ul>
      ) : (
        <p class="rc-note">{fromPlace ? (usable ? `No ${WHAT[c.select]} the hub knows here match.` : `Picks ${WHAT[c.select]} of this place.`) : 'No options.'}</p>
      )}
      {usable && max > 1 && (
        <p class="rc-choose">
          <button class="btn small" disabled={busy || picked.length < min || picked.length > max} data-track="bot select (choose)" onClick={() => send(picked)}>
            Choose{picked.length ? ` ${picked.length}` : ''}
          </button>
          <small>{min === max ? `Pick ${min}` : `Pick ${min} to ${max}`}</small>
        </p>
      )}
      {!usable && <p class="rc-note">{c.disabled ? 'Turned off by the bot.' : `${NOT_YET}.`}</p>}
    </details>
  );
}

/** What became of the last press on this message from here. */
function PressState({ m }: { m: P.MessageView }) {
  const v = pressState(m.id);
  if (!v) return null;
  return (
    <div class={`rc-state ${v.state}`} role="status">
      {stateWords(v)}
    </div>
  );
}

function Linked({ l, network }: { l: P.LinkedMessageView; network: P.Network }) {
  const text = plainBody(l.text, network).slice(0, 200) || (l.attachments ? `${l.attachments} file${l.attachments === 1 ? '' : 's'}` : '');
  return (
    <button class="reply-quote rich-linked" onClick={() => openMessage(l.conversationId, l.messageId)} title="Open this message">
      <Icon name="link" size={12} />
      <b>{l.authorId ? authorName(l.authorId) : 'Someone'}</b>
      <span>{text}</span>
      <small>{clock(l.ts)}</small>
    </button>
  );
}

const ACTIVITY: Record<P.ActivityInviteFact['kind'], string> = { join: 'Invited you to join', spectate: 'Invited you to watch', listen: 'Invited you to listen along to', request: 'Asked to join' };

export function RichFoot({ m, rich }: { m: P.MessageView; rich: P.RichView }) {
  return (
    <>
      {rich.activity && (
        <div class="rich-line">
          <Icon name="gamepad" size={12} />
          {ACTIVITY[rich.activity.kind] ?? 'Invited you'} {rich.activity.name ?? 'an activity'}: answer it on {m.network === 'discord' ? 'Discord' : 'its network'}.
        </div>
      )}
      {rich.components?.length ? (
        <div class="rc-rows">
          {rich.components.map((row) => (
            <div class="rc-row">{row.map((c) => (c.kind === 'button' ? <Button c={c} m={m} /> : <Select c={c} m={m} />))}</div>
          ))}
          <PressState m={m} />
        </div>
      ) : null}
      {rich.linked?.map((l) => <Linked l={l} network={m.network} />)}
    </>
  );
}

const time = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/**
 * Where the app's player is in this message's file, when it holds that file (nowplaying.ts playback). Read only by
 * the parts that move as it plays: the buttons go by `playingKey`, so they are not drawn again with each step. Through
 * a computed of its own, so the rows of other files, which stay null, are not drawn again either.
 */
function usePlace(m: P.MessageView, index: number) {
  const key = fileKey(m.id, index);
  return useComputed(() => {
    const p = playback.value;
    return p && p.key === key ? p : null;
  }).value;
}

/** A tap on a position bar: play from there. */
function seekTo(e: MouseEvent, go: (fraction: number) => void) {
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
  if (box.width) go(Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)));
}

/** A position bar's keys: the arrows step 5 seconds, Home and End go to either end. */
function seekKey(e: KeyboardEvent, at: number, length: number, go: (fraction: number) => void) {
  if (!length) return;
  const to = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? at - 5 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? at + 5 : e.key === 'Home' ? 0 : e.key === 'End' ? length : null;
  if (to === null) return;
  e.preventDefault();
  go(Math.max(0, Math.min(1, to / length)));
}

/** A position bar, for the mouse, a tap and the keys. */
function Position({ at, length, go, class: cls, children }: { at: number; length: number; go: (fraction: number) => void; class: string; children: ComponentChildren }) {
  return (
    <div
      class={cls}
      onClick={(e) => seekTo(e, go)}
      onKeyDown={(e) => seekKey(e, at, length, go)}
      tabIndex={length ? 0 : -1}
      role="slider"
      aria-label="Position"
      aria-valuemin={0}
      aria-valuemax={length ? Math.round(length) : undefined}
      aria-valuenow={Math.round(at)}
      aria-valuetext={length ? `${time(at)} of ${time(length)}` : time(at)}
    >
      {children}
    </div>
  );
}

/** Play or pause, saying what: "Play voice message", "Pause voice message". */
function PlayButton({ playing, what, onClick }: { playing: boolean; what: string; onClick: () => void }) {
  return (
    <button class="icon-btn voice-play" onClick={onClick} aria-label={`${playing ? 'Pause' : 'Play'} ${what}`}>
      <Icon name={playing ? 'pause' : 'play'} size={16} />
    </button>
  );
}

/**
 * A voice message: its waveform and length, and the controls of the app's player for it (nowplaying.ts playFile), so
 * it goes on playing when you leave the chat, and shows where it got to when you come back.
 */
export function VoicePlayer({ m, a, index }: { m: P.MessageView; a: P.AttachmentView; index: number }) {
  const playing = playingKey.value === fileKey(m.id, index);
  return (
    <div class="voice-msg" data-att={index}>
      <PlayButton playing={playing} what="voice message" onClick={() => playFile(m, index)} />
      <VoicePlace m={m} a={a} index={index} />
    </div>
  );
}

/** The waveform, lit as far as it has played, and the time. */
function VoicePlace({ m, a, index }: { m: P.MessageView; a: P.AttachmentView; index: number }) {
  const place = usePlace(m, index);
  const at = place?.at ?? 0;
  const points = waveformPoints(a.voice?.waveform);
  // At most 64 bars, each the loudest of the points it covers.
  const bars: number[] = [];
  const per = Math.max(1, Math.ceil(points.length / 64));
  for (let i = 0; i < points.length; i += per) bars.push(Math.max(...points.slice(i, i + per)));
  const length = a.voice?.seconds || place?.length || 0;
  const done = length ? at / length : 0;
  return (
    <>
      <Position class="voice-wave" at={at} length={length} go={(f) => playFile(m, index, f)}>
        {bars.length ? bars.map((b, i) => <span class={i / bars.length < done ? 'on' : ''} style={{ height: `${Math.max(12, Math.round(b * 100))}%` }} />) : <span class="voice-line" style={{ width: `${Math.round(done * 100)}%` }} />}
      </Position>
      <small class="voice-time">{time(place?.playing || at ? at : length)}</small>
    </>
  );
}

/** A sound file: its name, a position bar and the controls of the app's player for it, as a voice message has. */
export function SoundPlayer({ m, a, index, onPlay }: { m: P.MessageView; a: P.AttachmentView; index: number; onPlay?: () => void }) {
  const playing = playingKey.value === fileKey(m.id, index);
  const play = (from?: number) => {
    if (!playing) onPlay?.();
    playFile(m, index, from);
  };
  return (
    <div class="voice-msg sound-file" data-att={index}>
      <PlayButton playing={playing} what={a.name ?? 'the sound'} onClick={() => play()} />
      <SoundPlace m={m} a={a} index={index} play={play} />
      <a class="icon-btn" href={a.url} download={a.name ?? true} aria-label="Download" title="Download">
        <Icon name="download" size={16} />
      </a>
    </div>
  );
}

/**
 * The file's name over what it is (its type and size) until the player holds it, then over its position bar; and the
 * time, where its length is known.
 */
function SoundPlace({ m, a, index, play }: { m: P.MessageView; a: P.AttachmentView; index: number; play: (from?: number) => void }) {
  const place = usePlace(m, index);
  const at = place?.at ?? 0;
  const length = place?.length || a.info?.duration || 0;
  const done = length ? at / length : 0;
  return (
    <>
      <div class="sound-body">
        <b class="sound-name">{a.name ?? 'Sound'}</b>
        {place ? (
          <Position class="voice-wave sound-line" at={at} length={length} go={play}>
            <span class="voice-line" style={{ width: `${Math.round(done * 100)}%` }} />
          </Position>
        ) : (
          <small class="sound-facts">{fileFacts(a)}</small>
        )}
      </div>
      {(place || length > 0) && <small class="voice-time">{place?.playing || at ? time(at) : time(length)}</small>}
    </>
  );
}

/** Player pages loaded only once clicked, from hosts known to make them; anything else opens as a link. */
const PLAYERS: [RegExp, (u: URL) => string][] = [
  // YouTube's no-cookie host serves the same player without its tracking cookies.
  [/^(www\.)?youtube(-nocookie)?\.com$/, (u) => `https://www.youtube-nocookie.com${u.pathname}?autoplay=1`],
  // Twitch's player asks to be told which page holds it.
  [/^(player|clips)\.twitch\.tv$/, (u) => (u.searchParams.set('parent', location.hostname), u.searchParams.set('autoplay', 'true'), u.href)],
  [/^player\.vimeo\.com$/, (u) => (u.searchParams.set('autoplay', '1'), u.href)],
];

export function playerUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    if (/youtube/.test(u.hostname) && !u.pathname.startsWith('/embed/')) return null;
    const p = PLAYERS.find(([host]) => host.test(u.hostname));
    return p ? p[1](u) : null;
  } catch {
    return null;
  }
}

export function EmbedVideo({ e }: { e: P.EmbedView }) {
  const v = e.video!;
  const [on, setOn] = useState(false);
  const ratio = v.width && v.height ? `${v.width} / ${v.height}` : '16 / 9';
  if (!v.player)
    return v.gifv ? (
      // A GIF (Discord's gifv) loops silently; the demo world's are pictures.
      v.url.startsWith('data:image/') ? (
        <img class="embed-video" src={v.url} alt="" style={{ aspectRatio: ratio }} />
      ) : (
        <video class="embed-video" src={v.url} autoplay loop muted playsinline style={{ aspectRatio: ratio }} />
      )
    ) : (
      <Video src={v.url} poster={e.image} width={v.width ?? 16} height={v.height ?? 9} label={e.title ?? 'Video'} />
    );
  const page = playerUrl(v.url);
  if (on && page)
    return <iframe class="embed-video" src={page} style={{ aspectRatio: ratio }} allow="autoplay; encrypted-media; fullscreen; picture-in-picture" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups" referrerpolicy="strict-origin-when-cross-origin" title={e.title ?? 'Video'} />;
  return (
    <button
      class="embed-video embed-poster"
      style={{ aspectRatio: ratio, ...(e.image ? { backgroundImage: `url("${e.image.replace(/"/g, '%22')}")` } : {}) }}
      onClick={() => (page ? setOn(true) : e.url && window.open(e.url, '_blank', 'noopener,noreferrer'))}
      title={page ? `Play here (loads ${new URL(page).hostname})` : 'Open the video'}
      aria-label="Play video"
    >
      <Icon name="play" size={28} />
    </button>
  );
}
