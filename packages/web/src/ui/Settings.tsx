import type * as P from '@dither-chat/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Loading } from './Loader.tsx';
import { dayLabel, type DayDividerStyle } from '../format.ts';
import { liveRules, netName, ruleIcon, ruleName } from '../model.ts';
import { android } from '../android.ts';
import { askConfirm } from '../confirm.ts';
import { accountsRev, api, convNamesRev, db, go, mailRev, pref, rev, setPrefs, setRule, spacesRev, toast } from '../state.ts';
import { addingAccount } from './accountState.ts';
import { RowName } from './Accounts.tsx';
import { FeatureIcons, KindBadge } from './AccountFeatures.tsx';
import { accountRows } from '../accountrows.ts';
import { NetBadge, showSection } from './bits.tsx';
import { drawLater, Later } from './Later.tsx';
import { useSectionVisible } from './useSectionVisible.ts';
import { Icon } from './icons.tsx';
import { HeadOrb } from './Offline.tsx';
import { DeviceRules } from './DeviceRules.tsx';
import { PushSettings } from './Push.tsx';
import { LoudnessSettingsLazy } from './LoudnessLazy.tsx';
import { PrivacySettings } from './Privacy.tsx';
import { SendingSettings } from './SendingSettings.tsx';
import { HistorySettings } from './HistorySettings.tsx';
import { IndexingSettings } from './Indexing.tsx';
import { AdversarialSettings } from './Adversarial.tsx';
import { UsageSettings } from './ButtonCounts.tsx';
import { DeskSettings } from './DeskSettings.tsx';
import { SessionSettings } from './Login.tsx';
import { MailAccessNote, MailAccountRows } from './mail/MailAccounts.tsx';
import { MailReadSetting } from './mail/MailReadSetting.tsx';
import { phone } from '../phone.ts';
import { activeSettingsSection, pickActiveSection, SECTIONS } from './settingsSections.ts';
import { Sheet } from './Sheet.tsx';
import { chosenTheme, followsSystem, Swatch, ThemeList } from './Themes.tsx';
import { themeById } from '../themes.ts';
import { followsArchive, globalPictures, PICTURE_LABELS, setFollowArchive, setGlobalPictures, setSelfNameMode, setSelfPictureMode } from '../arrange.ts';
import { SELF_NAME_OPTIONS, selfNameMode, selfPictureMode } from '../selfdisplay.ts';
import { PICTURE_LAYOUTS, type SelfNameMode } from '@dither-chat/protocol';
import { applyCallCamera, applyCallInput, myInput } from '../call.ts';
import { Picker, Segmented } from './kit/index.ts';
import { TranslateSettings } from './TranslateSettings.tsx';
import { VersionInfo } from './Version.tsx';
import './Settings.css';

/** Settings → Catching up (CatchUp.tsx): a chunk of its own, loaded when Settings draws it, so the first load does not carry it. */
function CatchUpLazy() {
  const [Section, setSection] = useState<(typeof import('./CatchUp.tsx'))['CatchUpSettings'] | null>(null);
  useEffect(() => {
    void import('./CatchUp.tsx').then((m) => setSection(() => m.CatchUpSettings), () => {});
  }, []);
  return Section ? (
    <Section />
  ) : (
    <section class="set-block" id="set-catchup">
      <h3>Catching up</h3>
      <Loading inline label="Loading…" />
    </section>
  );
}

/** Settings → Storage on this device (StorageSettings.tsx): lazy chunk so startup and Settings stay lean. */
function StorageSettingsLazy() {
  const { section, visible } = useSectionVisible();
  const [Section, setSection] = useState<(typeof import('./StorageSettings.tsx'))['StorageSettings'] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    setFailed(false);
    void import('./StorageSettings.tsx').then(
      (m) => live && setSection(() => m.StorageSettings),
      () => live && setFailed(true),
    );
    return () => void (live = false);
  }, [visible, attempt]);
  if (Section) return <Section />;
  return (
    <section class="set-block" id="set-storage" ref={section}>
      <h3>Storage on this device</h3>
      {failed ? (
        <div class="set-rule">
          <span class="set-note" role="alert">Could not load storage settings.</span>
          <button type="button" class="btn ghost small" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : (
        <Loading inline label="Loading…" />
      )}
    </section>
  );
}

/** A phone's way to any section without scrolling past the rest: a button in the header, and the sections in a sheet. */
function SectionsButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        class="btn ghost small set-jump"
        data-track="settings: sections"
        aria-haspopup="dialog"
        onClick={() => {
          // The sheet lists the sections there are: all of them drawn first.
          drawLater();
          requestAnimationFrame(() => setOpen(true));
        }}
      >
        <Icon name="list" size={15} /> Sections
      </button>
      {open && (
        <Sheet onClose={() => setOpen(false)} label="Settings sections">
          <div class="sheet-menu set-sections">
            <div class="menu-title">Go to</div>
            {[['Accounts', 'power', 'set-accounts'] as const, ...SECTIONS]
              // Your rules are there only once there are some.
              .filter(([, , id]) => document.getElementById(id))
              .map(([t, i, id]) => (
                <button
                  class="menu-item"
                  data-section={id}
                  data-track={`settings: section ${t}`}
                  onClick={() => {
                    setOpen(false);
                    showSection(id);
                  }}
                >
                  <Icon name={i} size={18} /> {t}
                </button>
              ))}
          </div>
        </Sheet>
      )}
    </>
  );
}

/** The steps the list's level can be set to: 0.1 to 0.9. */
function ruleLabel(r: P.RuleView): { icon: P.Network | null; text: string } {
  if (r.scope === 'network') return { icon: r.target as P.Network, text: `All of ${netName(r.target as P.Network)}` };
  if (r.scope === 'global') return { icon: null, text: 'Everything' };
  if (r.scope === 'keyword') return { icon: null, text: `Keyword “${r.target}”` };
  if (r.scope === 'account') {
    const a = r.target ? db.accounts.get(r.target) : null;
    return { icon: a?.network ?? null, text: a ? `Account ${a.label} (${netName(a.network)})` : 'Account' };
  }
  if (r.scope === 'person') {
    const p = r.target ? db.persons.get(r.target) : null;
    return { icon: null, text: p ? `Person ${p.name}` : 'Person' };
  }
  if (r.scope === 'space') {
    const s = r.target ? db.spaces.get(r.target) : null;
    return { icon: s?.network ?? null, text: s ? `${s.name} (${netName(s.network)})` : 'Space' };
  }
  const c = r.target ? db.conversations.get(r.target) : null;
  return { icon: c?.network ?? null, text: c ? (c.name ?? 'A conversation') : 'Conversation' };
}

/** Mail (docs/mail.md): whether the hub may read it, and its accounts. Added and changed on the dither-accounts page. */
function MailSettings() {
  const { section, visible } = useSectionVisible();
  mailRev.value;
  if (db.mail.access.state === 'off')
    return (
      <section class="set-block" id="set-mail" ref={section}>
        <h3>Mail</h3>
        <p class="set-help">Mail comes through dither-accounts. Set DITHER_ACCOUNTS_URL on the hub to read it here.</p>
      </section>
    );
  return (
    <section class="set-block" id="set-mail" ref={section}>
      <h3>Mail</h3>
      <MailAccessNote />
      <MailAccountRows />
      {visible && db.mail.access.state === 'granted' && <MailReadSetting />}
    </section>
  );
}

/** A phone has no rail with an accounts button: they head its settings, the way Discord's "You" tab does. */
function AccountsBlock() {
  mailRev.value;
  accountsRev.value;
  spacesRev.value;
  convNamesRev.value;
  const rows = accountRows(db);
  const app = android?.info.value;
  return (
    <section class="set-block phone-only" id="set-accounts">
      <h3>Accounts</h3>
      {rows.map((r) => (
        <button class="link-row acc-link" data-account={r.id} onClick={() => go({ view: 'accounts', account: r.id })}>
          <KindBadge kind={r.kind} size={22} />
          <RowName row={r} />
          <FeatureIcons row={r} size={12} />
          <span class={`status-pill ${r.status.status}`}>{r.status.label}</span>
          {r.note && r.status.status !== 'online' && <small class="acc-attention">{r.note}</small>}
          <Icon name="chevronRight" size={16} class="link-row-go" />
        </button>
      ))}
      <div class="btn-row">
        <button class="btn ghost small" onClick={() => (addingAccount.value = true)}>
          <Icon name="plus" size={13} /> Add account
        </button>
        {app?.opens.includes('linkSettings') && (
          <button class="btn ghost small" onClick={() => android?.open('links')}>
            <Icon name="link" size={13} /> Choose supported links
          </button>
        )}
      </div>
      {app?.opens.includes('linkSettings') && (
        <p class="set-help">
          {app.linkHosts ? 'A bright chain means this account can open links. Tap the account to see which sites.' : 'Choose sites in Android’s Open by default settings. Links need a connected account.'}
        </p>
      )}
    </section>
  );
}

export function SettingsPane() {
  rev.value;
  const [keyword, setKeyword] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const rules = liveRules();
  const keywordRules = rules.filter((r) => r.scope === 'keyword');
  // Every rule on a place or a person, and any wider one kept from before the tiers, so that it can be cleared.
  const scoped = rules.filter((r) => r.scope !== 'keyword');

  const isPhone = phone.value;
  useEffect(() => {
    if (isPhone) {
      activeSettingsSection.value = null;
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const top = el.getBoundingClientRect().top;
      const items: { id: string; top: number }[] = [];
      for (const [, , id] of SECTIONS) {
        const sec = document.getElementById(id);
        if (sec && el.contains(sec)) items.push({ id, top: sec.getBoundingClientRect().top - top });
      }
      const next = pickActiveSection(items, {
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      });
      if (next && activeSettingsSection.value !== next) activeSettingsSection.value = next;
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    el.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    const mo = new MutationObserver(schedule);
    mo.observe(el, { childList: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      mo.disconnect();
      activeSettingsSection.value = null;
    };
  }, [isPhone]);

  return (
    <section class="pane settings">
      <header class="board-head">
        <div>
          <div class="set-title">
            <h2>Settings</h2>
            <div class="set-title-acts">
              {phone.value && <SectionsButton />}
              <HeadOrb />
            </div>
          </div>
          <p>Notification rules apply to every account at once. The most specific rule always wins.</p>
        </div>
      </header>
      <div class="settings-scroll" ref={scrollRef}>
        <AccountsBlock />

        <section class="set-block" id="set-notifications">
          <h3>Notifications</h3>
          <p class="set-help">
            Every message gets a loudness from 0 to 100: Sound buzzes everywhere, Show sits silently in the phone's shade, Inbox waits in the app, and Unread stays quiet.
          </p>
          <div id="set-loudness">
            <LoudnessSettingsLazy />
          </div>
          <button class="link-row set-sorts" data-track="how it sorts" onClick={() => go({ view: 'model' })}>
            <Icon name="sparkles" size={15} />
            <span>
              <b>How it sorts</b>
              <small>Where each conversation's messages landed this week and why, your marks, and what was learned from them</small>
            </span>
            <Icon name="chevronRight" size={15} />
          </button>
          <button class="link-row set-sorts" data-track="your attention" onClick={() => go({ view: 'attention' })}>
            <Icon name="activity" size={15} />
            <span>
              <b>Your attention</b>
              <small>How often notifications sounded, the people waiting on you, and who you talk with, over two weeks</small>
            </span>
            <Icon name="chevronRight" size={15} />
          </button>
          <label class="toggle-row">
            <input type="checkbox" checked={!!pref('notifications')} onChange={async (e) => {
              const on = (e.target as HTMLInputElement).checked;
              if (on && 'Notification' in window && Notification.permission !== 'granted') {
                const r = await Notification.requestPermission();
                if (r !== 'granted') return toast({ kind: 'error', title: 'Notifications blocked', body: 'Allow notifications for this site in your browser.' });
              }
              setPrefs({ notifications: on });
            }} />
            <span>
              <b>Notifications while the app is running</b>
              <small>A system notification for an alert, delivered over the hub's own connection. It stops when the app is closed; for that, turn on push below.</small>
            </span>
          </label>
          <div class="set-model">
            <Icon name="sparkles" size={15} />
            <div>
              <b>Local model</b>
              <small>
                Alerts start from a model on the hub's machine. It reads a message in a conversation and answers one question: does this need you within the next hour or two? Your marks move it from there. Without
                a model only your rules alert: people and places set to Always alert. No message ever leaves the hub's machine.
              </small>
            </div>
          </div>
        </section>

        {/* Below a phone's first screen: drawn once it is up, a part at a time (Later.tsx). */}
        <Later>
          <PushSettings />

          <DeviceRules />

          <section class="set-block" id="set-keywords">
            <h3>Keywords</h3>
            <p class="set-help">A message with one of these words counts as about you, like a mention: a conversation, high on the list, and an alert only when it reads as urgent. Not in a muted place.</p>
            <div class="keyword-list">
              {keywordRules.map((r) => (
                <span class="keyword-chip">
                  {r.target}
                  <button class="icon-btn small" onClick={() => setRule('keyword', r.target, null)} aria-label="Remove">
                    <Icon name="x" size={12} />
                  </button>
                </span>
              ))}
            </div>
            <form
              class="keyword-add"
              onSubmit={(e) => {
                e.preventDefault();
                const k = keyword.trim();
                if (k) {
                  setRule('keyword', k, 'all');
                  setKeyword('');
                }
              }}
            >
              <input class="input" placeholder="Add a keyword (your name, a project, a release)" value={keyword} onInput={(e) => setKeyword((e.target as HTMLInputElement).value)} />
              <button class="btn ghost small" type="submit">
                <Icon name="plus" size={13} /> Add
              </button>
            </form>
          </section>

          {scoped.length > 0 && (
            <section class="set-block" id="set-overrides">
              <h3>Your rules</h3>
              {scoped.map((r) => {
                const l = ruleLabel(r);
                return (
                  <div class="set-rule">
                    <span class="set-rule-label">
                      {l.icon ? <NetBadge network={l.icon} size={16} /> : <Icon name="at" size={15} />} {l.text}
                    </span>
                    <span class={`level-tag ${r.level}`}>
                      <Icon name={ruleIcon(r.level)} size={12} /> {ruleName(r.level)}
                    </span>
                    <button class="icon-btn small" title="Clear" onClick={() => setRule(r.scope, r.target, null)}>
                      <Icon name="x" size={13} />
                    </button>
                  </div>
                );
              })}
            </section>
          )}
        </Later>

        <Later>
          <SendingSettings />
          <PrivacySettings />
          <HistorySettings />
          <IndexingSettings />
          <CatchUpLazy />
          <AdversarialSettings />
        </Later>
        <Later>
          <UsageSettings />

          <section class="set-block" id="set-appearance">
            <h3>Appearance</h3>
            <AppearanceTheme />
            <label class="toggle-row">
              <input type="checkbox" checked={followsArchive()} onChange={(e) => setFollowArchive((e.target as HTMLInputElement).checked)} />
              <span>
                <b>Follow your phone's archive</b>
                <small>A chat you archive or unarchive on a network (Signal) is hidden or shown in the sidebar here too, when that changes. Something that needs you still shows.</small>
              </span>
            </label>
            <label class="toggle-row">
              <input type="checkbox" data-track="settings: plain gifs" checked={pref('plainGifs') !== false} onChange={(e) => setPrefs({ plainGifs: (e.target as HTMLInputElement).checked })} />
              <span>
                <b>Show GIFs as plain GIFs</b>
                <small>A GIF sent as a link (Discord's picker sends them so) shows as just the GIF, with no link or card naming the site it came from, and the GIF videos of Telegram and WhatsApp loop silently with no player, as each app shows them. Off: the link, its card and a player. For this device.</small>
              </span>
            </label>
            <div class="set-rule">
              <span class="set-rule-label">Pictures in chats</span>
              <Picker
                data-track="settings: pictures"
                aria-label="Pictures in chats"
                title="Pictures in chats"
                value={globalPictures()}
                onChange={setGlobalPictures}
                options={PICTURE_LAYOUTS.map((l) => ({ value: l, label: PICTURE_LABELS[l] }))}
              />
            </div>
            <p class="set-help">One person's pictures sent one after another, in one message or several, show as one block, drawn this way. A chat or a server can have its own: Pictures in its menu.</p>
            <div class="set-rule">
              <span class="set-rule-label">Dates in chats</span>
              <Picker
                data-track="settings: day divider"
                aria-label="Dates in chats"
                title="Dates in chats"
                value={(pref('dayDivider') ?? 'date') as DayDividerStyle}
                onChange={(dayDivider) => setPrefs({ dayDivider })}
                options={[
                  { value: 'date' as DayDividerStyle, label: `Weekday + date (${dayLabel(Date.now() - 3 * 86_400_000, Date.now(), 'date')})` },
                  { value: 'relative' as DayDividerStyle, label: `Relative (${dayLabel(Date.now() - 3 * 86_400_000, Date.now(), 'relative')})` },
                  { value: 'full' as DayDividerStyle, label: `Full date (${dayLabel(Date.now() - 3 * 86_400_000, Date.now(), 'full')})` },
                  { value: 'iso' as DayDividerStyle, label: `ISO + weekday (${dayLabel(Date.now() - 3 * 86_400_000, Date.now(), 'iso')})` },
                ]}
              />
            </div>
            <p class="set-help">Shown on day dividers between messages and on timestamps inside collapsed group activity.</p>
            <div class="set-rule">
              <span class="set-rule-label">Your name across chats</span>
              <Picker
                aria-label="Your name across chats"
                title="Your name across chats"
                data-track="settings: self name mode"
                value={selfNameMode()}
                onChange={(m) => setSelfNameMode(m as SelfNameMode)}
                options={SELF_NAME_OPTIONS.map((o) => ({ value: o.mode, label: o.label }))}
              />
            </div>
            <p class="set-help">
              {SELF_NAME_OPTIONS.find((o) => o.mode === selfNameMode())?.help}
              {db.selfPersonId && (
                <>
                  {' '}
                  <button class="link-btn" onClick={() => go({ view: 'profile', person: db.selfPersonId! })}>
                    Edit your default name and picture
                  </button>
                </>
              )}
            </p>
            <label class="toggle-row">
              <input
                type="checkbox"
                data-track="settings: self default picture"
                checked={selfPictureMode() === 'default'}
                onChange={(e) => setSelfPictureMode((e.target as HTMLInputElement).checked ? 'default' : 'platform')}
              />
              <span>
                <b>Use your default picture everywhere</b>
                <small>Show your default profile picture on all your messages, posts, search results and calls. Off: each account shows its own platform picture.</small>
              </span>
            </label>
            <div class="set-rule">
              <span class="set-rule-label">Open group or message in DMs</span>
              <Segmented
                aria-label="Open group or message in DMs"
                value={pref('elsewhereJumpKey') ?? 'shift'}
                onChange={(k) => setPrefs({ elsewhereJumpKey: k })}
                options={(
                  [
                    ['shift', 'Shift + click'],
                    ['ctrl', 'Ctrl + click'],
                    ['alt', 'Alt + click'],
                  ] as const
                ).map(([k, label]) => ({ value: k, label, dataTrack: `settings: elsewhere jump ${k}` }))}
              />
            </div>
            <p class="set-help">
              Clicking a group, earlier-messages row, or message inside a DM expands or collapses it; the button on its left opens it there. Hold{' '}
              {(pref('elsewhereJumpKey') ?? 'shift') === 'ctrl' ? 'Ctrl' : (pref('elsewhereJumpKey') ?? 'shift') === 'alt' ? 'Alt' : 'Shift'} while clicking anywhere on a row or message to open it directly.
            </p>
            <div class="set-rule">
              <span class="set-rule-label">Unread badges</span>
              <Segmented
                aria-label="Unread badges"
                value={pref('unreadBadges') ?? 'dots'}
                onChange={(k) => setPrefs({ unreadBadges: k })}
                options={(
                  [
                    ['dots', 'Quiet dots'],
                    ['off', 'Off'],
                    ['counts', 'App counts'],
                  ] as const
                ).map(([k, label]) => ({ value: k, label, dataTrack: `settings: unread badges ${k}` }))}
              />
            </div>
            <p class="set-help">
              Quiet dots replaces raw unread counts from each app with subtle dots alongside the estimated time (~2m) and direct @ mentions. Switch to App counts to see raw numbers again, or Off to hide dots too.
            </p>
          </section>

          <TranslateSettings />

          <DeskSettings />
          <StorageSettingsLazy />
          <SessionSettings />

          <MailSettings />
        </Later>
        <Later>
          <section class="set-block" id="set-calls">
            <h3>Calls</h3>
            <div class="set-rule">
              <span class="set-rule-label">Connect through</span>
              <Segmented
                aria-label="Connect through"
                value={pref('callMode')}
                onChange={(m) => setPrefs({ callMode: m })}
                options={[
                  { value: 'bridge' as const, label: 'The account' },
                  { value: 'direct' as const, label: 'This device' },
                ]}
              />
            </div>
            <p class="set-help">
              {pref('callMode') === 'bridge'
                ? "The account's own client on the hub joins the call, and its audio is passed to this device. Works the way the network's app does, at the cost of the hub's CPU."
                : "This device joins the call itself, with a one-call token from the account. Its connection still goes through the hub. Lighter on the hub, a little more work for the device. Discord only: calls on other networks still go through the account. Voice only: turning on your camera or screen, watching someone's stream, or someone else's camera coming on moves the call to the account, for the rest of the call, and so does this device failing to connect."}
            </p>
            <CallInputSettings />
          </section>

          <section class="set-block" id="set-about">
            <h3>About</h3>
            <p class="set-help">
              dither-chat runs entirely on your hub and is served to your devices over Tailscale. It aggregates Discord, Signal, Matrix and WhatsApp into one ontology: people, groups, and
              communities with channels and threads, each annotated with the account it came through.
            </p>
            <VersionInfo />
            <div class="btn-row">
              <a class="btn ghost small" href="https://github.com/libdither/dither-chat" target="_blank" rel="noreferrer">
                <Icon name="external" size={13} /> Source
              </a>
              {/* Only a demo hub (started with --demo, its own data dir) has demo accounts. */}
              {[...db.accounts.values()].some((a) => a.demo) && (
                <button
                  class="btn ghost small"
                  onClick={() => {
                    void askConfirm({
                      title: 'Reset demo data?',
                      body: 'Reset the demo world to its starting state?',
                      confirmLabel: 'Reset demo',
                      danger: true,
                    }).then((ok) => {
                      if (ok) void api('/api/demo/reset', { body: {} }).then(() => toast({ kind: 'info', title: 'Demo reset', body: 'Fresh demo data loaded.' }));
                    });
                  }}
                >
                  <Icon name="refresh" size={13} /> Reset demo data
                </button>
              )}
            </div>
          </section>
        </Later>
      </div>
    </section>
  );
}

/** The theme: every theme in a list on a desktop; on a phone, a row that opens them in a sheet. */
function AppearanceTheme() {
  const [open, setOpen] = useState(false);
  const t = chosenTheme();
  if (!phone.value) return <ThemeList />;
  const label = followsSystem() ? `${themeById(pref('themeDark')).name} / ${themeById(pref('themeLight')).name}` : t.name;
  return (
    <>
      <button class="set-rule theme-row" onClick={() => setOpen(true)}>
        <span class="set-rule-label">Theme</span>
        <span class="theme-row-value">
          <Swatch t={t} />
          {label}
          <Icon name="chevronRight" size={15} />
        </span>
      </button>
      {open && (
        <Sheet onClose={() => setOpen(false)} label="Theme" tall>
          <ThemeList />
        </Sheet>
      )}
    </>
  );
}

/** This device's microphone in calls: the browser's noise suppression, and when it counts as speaking. */
function CallInputSettings() {
  const input = myInput();
  const set = (next: P.CallInput) => {
    setPrefs({ callInput: next });
    applyCallInput(next);
  };
  const auto = input.sensitivity === 'auto';
  return (
    <>
      <div class="set-rule">
        <span class="set-rule-label">Noise suppression</span>
        <Segmented
          aria-label="Noise suppression"
          value={input.noiseSuppression}
          onChange={(on) => set({ ...input, noiseSuppression: on })}
          options={[
            { value: true, label: 'On' },
            { value: false, label: 'Off' },
          ]}
        />
      </div>
      <div class="set-rule">
        <span class="set-rule-label">Input sensitivity</span>
        <Segmented
          aria-label="Input sensitivity"
          value={auto}
          onChange={(isAuto) => set({ ...input, sensitivity: isAuto ? 'auto' : auto ? -50 : input.sensitivity })}
          options={[
            { value: true, label: 'Automatic' },
            { value: false, label: 'Set by hand' },
          ]}
        />
      </div>
      {!auto && (
        <div class="set-rule">
          <span class="set-rule-label">Speaking above {input.sensitivity} dB</span>
          <input type="range" min={-100} max={0} step={1} value={input.sensitivity as number} aria-label="Input sensitivity in dB" onChange={(e) => set({ ...input, sensitivity: Number((e.target as HTMLInputElement).value) })} />
        </div>
      )}
      <p class="set-help">
        For this device. Through the account, its own client gets the same choices, as its voice settings; from this device, the device applies them itself. A person's volume and mute for you are in the call: tap them.
      </p>
      <CallDevices />
      <div class="set-rule">
        <span class="set-rule-label">Call sounds</span>
        <Segmented
          aria-label="Call sounds"
          value={pref('callSounds') !== false}
          onChange={(on) => setPrefs({ callSounds: on })}
          options={[
            { value: true, label: 'On' },
            { value: false, label: 'Off' },
          ]}
        />
      </div>
      <p class="set-help">Someone joining or leaving, muting, a camera or a stream starting: Discord's own sounds when the hub has them, short chimes otherwise.</p>
    </>
  );
}

// redraws: only reads browser media devices and prefs; applyCallCamera runs on pick, never while rendering.
/** Which microphone and camera this device uses in calls, and a meter to see the microphone works. */
function CallDevices() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [level, setLevel] = useState<number | null>(null);
  const list = () =>
    navigator.mediaDevices
      ?.enumerateDevices()
      .then(setDevices)
      .catch(() => {});
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    void list();
    navigator.mediaDevices?.addEventListener?.('devicechange', list);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', list);
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);
  // A few seconds of the chosen microphone's loudness, from a click (it asks for the microphone, and names the devices).
  const test = async () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: pref('callMicId') ? { deviceId: { exact: pref('callMicId') } } : true });
    } catch (e) {
      toast({ kind: 'error', title: 'No microphone', body: (e as Error).message });
      return;
    }
    void list();
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const t = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      setLevel(Math.max(0, Math.min(1, (20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9) + 60) / 60)));
    }, 80);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(stopTimer);
      clearInterval(t);
      stream.getTracks().forEach((x) => x.stop());
      void ctx.close();
      setLevel(null);
      if (cleanupRef.current === stop) cleanupRef.current = null;
    };
    const stopTimer = setTimeout(stop, 6000);
    cleanupRef.current = stop;
  };
  const pick = (kind: MediaDeviceKind, label: string, value: string | undefined, set: (id: string | undefined) => void) => {
    const of = devices.filter((d) => d.kind === kind && d.deviceId);
    return (
      <div class="set-rule">
        <span class="set-rule-label">{label}</span>
        <Picker
          aria-label={label}
          title={label}
          value={value ?? ''}
          onChange={(v) => set(v || undefined)}
          options={[
            { value: '', label: "The browser's default" },
            ...of.map((d, i) => ({ value: d.deviceId, label: d.label || `${label} ${i + 1}` })),
          ]}
        />
      </div>
    );
  };
  return (
    <>
      {pick('audioinput', 'Microphone', pref('callMicId'), (id) => setPrefs({ callMicId: id }))}
      {pick('videoinput', 'Camera', pref('callCameraId'), (id) => {
        setPrefs({ callCameraId: id });
        applyCallCamera(id);
      })}
      <div class="set-rule">
        <span class="set-rule-label">Test the microphone</span>
        {level === null ? (
          <button class="chip-btn" onClick={() => void test()}>
            Test for 6 s
          </button>
        ) : (
          <meter class="mic-meter" min={0} max={1} low={0.25} high={0.85} optimum={0.5} value={level} aria-label="Microphone loudness" />
        )}
      </div>
    </>
  );
}
