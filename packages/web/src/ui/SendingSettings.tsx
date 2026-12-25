/**
 * Settings → Sending, kept on the hub, which is the one that acts on it:
 * - how long a held send counts down before it goes by itself (docs/sync.md "The send queue"), so every device counts
 *   the same: 0 to 120 seconds; 0 means no countdown, a held send waits for you;
 * - "When a picture is cut off" (docs/uploads.md "A send the hub holds"): how long the hub waits for a phone that stopped
 *   uploading a message's pictures before it sends them as far as they came, and how good they must be by then.
 */
import type * as P from '@dither-chat/protocol';
import { CUT_WAITS, HOLD_SECONDS_DEFAULT, HOLD_SECONDS_MAX } from '@dither-chat/protocol';
import { useEffect, useState } from 'preact/hooks';
import { useSectionVisible } from './useSectionVisible.ts';
import { cutSettings, loadCutSettings, setCutSettings } from '../cutsettings.ts';
import { activeScheduled, scheduled, watchScheduled } from '../sending.ts';
import { api, pref, setPrefs, toast } from '../state.ts';
import { Icon } from './icons.tsx';
import { Picker, Segmented } from './kit/index.ts';
import { sendPanel } from './sendExtrasState.ts';

const CHOICES = [0, 5, 10, 15, 20, 30, 60, HOLD_SECONDS_MAX];

const waitName = (ms: number | null) => (ms === null ? 'Never' : `${ms / 60_000} min`);
const QUALITY: [P.CutQuality, string, string][] = [
  ['preview', 'A preview', 'the whole picture, blurry'],
  ['fair', 'Fair', 'looks done on a phone'],
  ['good', 'Good', 'close to the photo'],
];

export function SendingSettings() {
  const { section, visible } = useSectionVisible();
  const [s, setS] = useState<P.SendSettings | null>(null);
  useEffect(() => {
    if (!visible) return;
    api<P.SendSettings>('/api/send-settings').then(setS, () => setS({ holdSeconds: HOLD_SECONDS_DEFAULT }));
    void loadCutSettings();
    watchScheduled();
  }, [visible]);
  const c = cutSettings.value;
  const activeCount = activeScheduled(scheduled.value).length;
  const save = (holdSeconds: number) => {
    const before = s;
    setS({ holdSeconds });
    api<P.SendSettings>('/api/send-settings', { method: 'PUT', body: { holdSeconds } }).then(setS, (e) => {
      setS(before);
      toast({ kind: 'error', title: 'Could not save', body: (e as Error).message });
    });
  };
  const choices = !s || CHOICES.includes(s.holdSeconds) ? CHOICES : [...CHOICES, s.holdSeconds].sort((a, b) => a - b);
  return (
    <section class="set-block" id="set-sending" ref={section}>
      <h3>Sending</h3>
      {s && (
        <>
          <div class="set-rule">
            <span class="set-rule-label">When the chat moved on while a message waited</span>
            <Picker
              aria-label="When the chat moved on while a message waited"
              title="Held send countdown"
              value={s.holdSeconds}
              onChange={save}
              options={choices.map((n) => ({
                value: n,
                label: n === 0 ? 'Wait for me' : `Send after ${n} s`,
              }))}
            />
          </div>
          <p class="set-help">
            A message waits when anything came into its chat after what you could see as you pressed Send. It shows Send, Edit
            and Cancel, and counts down only while one of your devices shows that chat. With nobody looking it waits, and you
            are told.
          </p>
        </>
      )}
      <p class="set-help">
        Photos upload so that whatever part the hub has is the whole picture, sharpening as the rest comes. A message you send while they upload is the hub's to
        send from then on, even if this phone goes away.
      </p>
      <div class="set-rule">
        <span class="set-rule-label">If the phone stops partway, send what the hub has after</span>
        <Segmented
          aria-label="Send what the hub has after"
          data-track="settings: cut wait"
          disabled={!c}
          value={c?.afterMs}
          onChange={(ms) => void setCutSettings({ afterMs: ms })}
          options={CUT_WAITS.map((ms) => ({
            value: ms,
            label: waitName(ms),
            dataAttr: { 'data-wait': String(ms) },
          }))}
        />
      </div>
      <div class="set-rule">
        <span class="set-rule-label">Only if each picture is at least</span>
        <Segmented
          aria-label="Only if each picture is at least"
          data-track="settings: cut quality"
          disabled={!c || c.afterMs === null}
          value={c?.atLeast}
          onChange={(q) => void setCutSettings({ atLeast: q })}
          options={QUALITY.map(([q, name, what]) => ({
            value: q,
            label: name,
            title: what,
            dataAttr: { 'data-quality': q },
          }))}
        />
      </div>
      <p class="set-help">
        {c?.afterMs === null
          ? 'Never: a message whose photos stopped partway waits for this phone, however long.'
          : `${QUALITY.find(([q]) => q === (c?.atLeast ?? 'fair'))![1]}: ${QUALITY.find(([q]) => q === (c?.atLeast ?? 'fair'))![2]}. Videos and other files never go half done: a message with one waits for the phone.`}
      </p>
      <div class="set-rule">
        <span class="set-rule-label">Strip photo metadata (EXIF) when sending</span>
        <Segmented
          aria-label="Strip photo metadata when sending"
          data-track="settings: strip exif"
          value={pref('stripExif')}
          onChange={(v) => setPrefs({ stripExif: v })}
          options={[
            { value: true, label: 'Strip EXIF' },
            { value: false, label: 'Keep EXIF' },
          ]}
        />
      </div>
      <p class="set-help">
        Removes camera details, timestamps and location from sent JPEGs while keeping their colour profile and rotation. Saved copies in your gallery always keep their original EXIF, and you can flip this per photo before sending.
      </p>
      <div class="set-rule">
        <span class="set-rule-label">Save camera photos and videos to gallery</span>
        <Segmented
          aria-label="Save camera photos and videos to gallery"
          data-track="settings: camera save gallery"
          value={pref('cameraSaveGallery')}
          onChange={(v) => setPrefs({ cameraSaveGallery: v })}
          options={[
            { value: true, label: 'Save to DCIM/Camera' },
            { value: false, label: 'Do not save' },
          ]}
        />
      </div>
      <p class="set-help">
        On Android, saves shots from the in-app camera to DCIM/Camera with their full EXIF just like the phone’s own camera app (skipped for View once).
      </p>
      <button class="link-row set-sorts" data-track="settings: scheduled" onClick={() => (sendPanel.value = { kind: 'scheduled' })}>
        <Icon name="repeat" size={15} />
        <span>
          <b>Scheduled & auto-sends</b>
          <small>{activeCount ? `${activeCount} active across your chats` : 'View scheduled, repeating, and conditional sends'}</small>
        </span>
        <Icon name="chevronRight" size={16} class="link-row-go" />
      </button>
    </section>
  );
}
