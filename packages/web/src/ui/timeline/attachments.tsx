import { showsInline, type PictureLayout } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { android } from '../../android.ts';
import { desk } from '../../desk.ts';
import { fileFacts, fileIcon, fileKind, openFileViewer, VIEWABLE } from '../../files.ts';
import { fullTime } from '../../format.ts';
import { plainGifs } from '../../gifs.ts';
import { renderMarkdown } from '../../markdown.ts';
import { touchOnly } from '../../phone.ts';
import { isPicture, onlyPictures, picturesOf } from '../../pictures.ts';
import { embedSummary, pinAnchor, useHeldState } from '../Elsewhere.tsx';
import { openAttachment } from '../fileopen.tsx';
import { Icon } from '../icons.tsx';
import { AttachmentNote, played } from '../MessageExtras.tsx';
import { openViewer, Pictures } from '../Pictures.tsx';
import { RemovePreview } from '../RemovePreview.tsx';
import { EmbedVideo, Sound, Veil, veiled, Voice } from '../rich/parts.tsx';
import { isSticker, Sticker } from '../Sticker.tsx';
import { Video } from '../Video.tsx';
import { useMdContext } from './body.tsx';

/**
 * Default-expanded collapsible wrapper for embeds and pictures/attachments in chat messages, matching the inline
 * elsewhere UI's left-side `⤡` / `⇕` morph + soft-veiled 1-line collapsed pill and downward-expanding `pinAnchor`.
 */
export function MediaFold({
  stateKey,
  label,
  accent,
  clickToFold = false,
  children,
}: {
  stateKey: string;
  label: string;
  accent?: string;
  clickToFold?: boolean;
  children: ComponentChildren;
}) {
  const [open, setOpen] = useHeldState(stateKey, true);
  const [stubMounted, setStubMounted] = useState(!open);
  if (!open && !stubMounted) setStubMounted(true);
  const toggle = (e: MouseEvent, next: boolean) => {
    pinAnchor((e.currentTarget as HTMLElement).closest<HTMLElement>('.media-morph'));
    setOpen(next);
  };
  const onOpenClick = clickToFold
    ? (e: MouseEvent) => {
        if (window.getSelection()?.toString()) return;
        const el = e.target as HTMLElement | null;
        if (el?.closest('a, button, img, video, audio, .spoiler, .vp, .sound, .voice, .pics-rail')) return;
        toggle(e, false);
      }
    : undefined;

  return (
    <div class={`media-morph ${open ? 'open' : ''}`}>
      {stubMounted && (
        <div class={`media-acc ${!open ? 'open' : ''}`} aria-hidden={open}>
          <div class="media-acc-in">
            <button
              class="media-stub"
              aria-expanded={false}
              title={`Expand ${label}`}
              style={accent ? { borderLeftColor: accent } : undefined}
              onClick={(e) => toggle(e, true)}
            >
              <span class="media-stub-ic" aria-hidden="true">
                <Icon name="unfold" size={11} />
              </span>
              <span class="media-stub-label">{label}</span>
            </button>
          </div>
        </div>
      )}
      <div class={`media-acc ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div class="media-acc-in">
          <div class={`media-open ${clickToFold ? 'media-click-fold' : ''}`} onClick={onOpenClick}>
            <button
              class="media-fold"
              aria-label={`Collapse ${label}`}
              title={`Collapse ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(e, false);
              }}
            >
              <Icon name="fold" size={11} />
              <span class="media-stitch" aria-hidden="true" />
            </button>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A message's files. Its pictures are drawn as one block the way the chat says (ui/Pictures.tsx): with the pictures
 * of the run it ends (`run`, docs/pictures.md), or not at all when a later message of its run draws them (`absorbed`).
 */
export function Attachments({ m, run, absorbed, layout, switchable, collapsible }: { m: P.MessageView; run?: P.MessageView[]; absorbed?: boolean; layout: PictureLayout; switchable?: boolean; collapsible?: boolean }) {
  if (!m.attachments.length) return null;
  // A file the network called just a file whose bytes are a picture, a video or a sound shows as one (files.ts).
  const media = (a: P.AttachmentView) => (a.kind === 'file' && a.info && /^(image|video|audio)$/.test(a.info.kind) ? (a.info.kind as P.AttachmentKind) : a.kind);
  const pics = absorbed ? [] : (run ?? [m]).flatMap(picturesOf);
  const rest = m.attachments.map((a, i) => [a, i] as const).filter(([a]) => !isPicture(m, a));
  if (!pics.length && !rest.length) return null;
  const content = (
    <>
      {pics.length > 0 && <Pictures pics={pics} layout={layout} runKey={(run ?? [m])[0].id} anchors={run?.slice(0, -1).filter(onlyPictures).map((x) => x.id)} convId={switchable ? m.conversationId : undefined} rail={!touchOnly.value} />}
      {rest.map(([a, i]) => {
        const kind = media(a);
        if (isSticker(m, a)) return <Sticker a={a} index={i} />;
        if (kind === 'video') {
          // A GIF the network sent as a video loops silently, as a GIF, with no player (docs/media-kinds.md "GIFs").
          const video =
            a.gif && plainGifs() ? (
              <video class="att-video att-gif" data-att={i} src={a.url} autoplay loop muted playsInline preload="auto" aria-label={a.alt ?? 'GIF'} style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
            ) : (
              <Video src={a.url} att={i} name={a.name} facts={fileFacts(a)} width={a.width ?? a.info?.width} height={a.height ?? a.info?.height} label={a.alt} onPlay={() => played(m)} />
            );
          return withNote(a, veiled(a) ? <Veil a={a}>{video}</Veil> : video);
        }
        // A voice message with its waveform and length (docs/rich-messages.md).
        if (a.voice) return withNote(a, <Voice m={m} a={a} index={i} />);
        if (kind === 'audio') return withNote(a, <Sound m={m} a={a} index={i} onPlay={() => played(m)} />);
        const fk = fileKind(a);
        // A kind with a viewer opens in it (Viewer.tsx); any other opens in its app when the helper or the phone can,
        // else downloads (a type the hub won't show, HTML or SVG, straight away rather than through an empty tab).
        const open = (e: MouseEvent) => {
          if (VIEWABLE.has(fk)) e.preventDefault(), openFileViewer(a, m);
          else if (desk.value?.files || android?.opensFiles()) e.preventDefault(), openAttachment(a);
        };
        return withNote(
          a,
          <a class="att-file" data-att={i} data-kind={fk} href={a.url} target="_blank" rel="noreferrer" download={showsInline(a.mime) ? undefined : (a.name ?? true)} onClick={open}>
            <Icon name={fileIcon(fk, a.info?.language)} size={22} />
            <span>
              <b>{a.name ?? 'file'}</b>
              <small>{fileFacts(a)}</small>
            </span>
          </a>,
        );
      })}
    </>
  );
  if (!collapsible) return <div class="atts">{content}</div>;
  const parts: string[] = [];
  if (pics.length) parts.push(pics.length === 1 ? '1 photo' : `${pics.length} photos`);
  for (const [a] of rest) {
    const kind = media(a);
    if (isSticker(m, a)) parts.push('sticker');
    else if (kind === 'video') parts.push(a.gif ? 'GIF' : 'video');
    else if (a.voice) parts.push('voice note');
    else if (kind === 'audio') parts.push('audio');
    else parts.push(a.name ?? 'file');
  }
  return (
    <div class="atts">
      <MediaFold stateKey={`tl:att:${(run ?? [m])[0].id}`} label={parts.join(' · ') || 'Attachment'} clickToFold>
        <div class="atts-body">{content}</div>
      </MediaFold>
    </div>
  );
}

/** A file with its voice-note label or caption under it (MessageExtras.tsx), or the file alone. */
const withNote = (a: P.AttachmentView, el: ComponentChildren) =>
  a.voiceNote || a.caption ? (
    <div class="att-with-note">
      {el}
      <AttachmentNote a={a} />
    </div>
  ) : (
    el
  );

/** A Discord GIF drawn as just the GIF: a looping silent video (a picture in the demo world). */
export function PlainGif({ e, m }: { e: P.EmbedView; m: P.MessageView }) {
  const v = e.video!;
  const ratio = v.width && v.height ? `${v.width} / ${v.height}` : undefined;
  const label = e.title ?? 'GIF';
  return (
    <div class="embed-host embed-gif">
      <RemovePreview m={m} />
      {v.url.startsWith('data:image/') ? (
        <img class="plain-gif" src={v.url} alt={label} style={ratio ? { aspectRatio: ratio } : undefined} />
      ) : (
        <video class="plain-gif" src={v.url} autoplay loop muted playsInline preload="auto" aria-label={label} style={ratio ? { aspectRatio: ratio } : undefined} />
      )}
    </div>
  );
}

export function Embeds({ m, collapsible }: { m: P.MessageView; collapsible?: boolean }) {
  if (!m.embeds.length) return null;
  const ctx = useMdContext(m.network);
  const md = (text: string) => ({ __html: renderMarkdown(text, ctx) });
  return (
    <div class="embeds">
      {m.embeds.map((e, idx) => {
        const accent = e.color && /^#[0-9a-f]{6}$/i.test(e.color) ? e.color : undefined;
        const card = (
          <div class="embed embed-host" style={accent ? { borderLeftColor: accent } : undefined}>
            <RemovePreview m={m} />
            {(e.provider || e.author) && (
              <small class="embed-by">
                {e.authorIcon && <img class="embed-icon" src={e.authorIcon} alt="" loading="lazy" onError={(ev) => ev.currentTarget.remove()} />}
                {[e.provider, e.author].filter(Boolean).join(' · ')}
              </small>
            )}
            {e.title && (e.url && /^https?:\/\//i.test(e.url) ? <a class="embed-title" href={e.url} target="_blank" rel="noreferrer noopener">{e.title}</a> : <b class="embed-title">{e.title}</b>)}
            {e.description && <div class="msg-body" dangerouslySetInnerHTML={md(e.description)} />}
            {e.fields?.map((f) => (
              <div class="embed-field">
                <b>{f.name}</b>
                <div class="msg-body" dangerouslySetInnerHTML={md(f.value)} />
              </div>
            ))}
            {e.video ? (
              <EmbedVideo e={e} />
            ) : (
              e.image && <img class="embed-image" src={e.image} alt="" loading="lazy" onClick={(ev) => openViewer(ev, [{ url: e.image!, name: e.title }], 0)} onError={(ev) => ev.currentTarget.remove()} />
            )}
            {(e.footer || e.timestamp) && (
              <small class="embed-by">
                {e.footerIcon && <img class="embed-icon" src={e.footerIcon} alt="" loading="lazy" onError={(ev) => ev.currentTarget.remove()} />}
                {[e.footer, e.timestamp ? fullTime(e.timestamp) : null].filter(Boolean).join(' · ')}
              </small>
            )}
          </div>
        );
        return collapsible ? (
          <MediaFold key={idx} stateKey={`tl:emb:${m.id}:${idx}`} label={embedSummary(e)} accent={accent} clickToFold>
            {card}
          </MediaFold>
        ) : (
          card
        );
      })}
    </div>
  );
}
