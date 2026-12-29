// Paths are relative to packages/web. Keep this file data-only so build tools can share it without loading the app.

// Leave the app entry and its HTML outside the shared startup chunk.
export const STARTUP_ENTRIES = ['index.html', 'src/main.tsx'];

// Device registration, prefetch, reaction picker layer and offline picture sends need their static dependencies even on a cold offline start.
export const CRITICAL_STATIC_ENTRIES = ['src/devices.ts', 'src/client/ahead.ts', 'src/client/glances.ts', 'src/prefetch.ts', 'src/progressive/pack.ts', 'src/ui/Reactions.tsx'];

// Reading and replying offline also needs Timeline's non-heavy dynamic imports.
export const CRITICAL_DYNAMIC_ENTRIES = ['src/ui/Timeline.tsx'];

export const CHAT_COMMON_ENTRIES = [
  '../protocol/src/about.ts',
  '../protocol/src/direct.ts',
  // These small chat helpers otherwise get a preload link each, even for
  // a conversation with no matching attachments, mentions or translations.
  '../protocol/src/feed.ts',
  '../protocol/src/matches.ts',
  '../protocol/src/media.ts',
  '../protocol/src/mentions.ts',
  '../protocol/src/translate.ts',
  '../protocol/src/send.ts',
  '../protocol/src/sending.ts',
  'src/markdown.ts',
  'src/invites.ts',
  'src/direct.ts',
  'src/moderate.ts',
  'src/polls.ts',
  // Timeline and the notice and profile panels already load chat-common.
  // Share the destination checks without adding two preload requests.
  'src/aboutValues.ts',
  'src/eventAccount.ts',
  'src/system.ts',
  'src/camera.ts',
  'src/device.ts',
  'src/sending.ts',
  'src/ui/Sticker.tsx',
  'src/ui/Ticks.tsx',
  'src/ui/Marks.tsx',
  'src/ui/fileopen.tsx',
  'src/ui/lazy.ts',
  // Timeline, Search and Mail already load chat-common. Keep these shared helpers
  // there so opening those pages doesn't add two more preload links and requests.
  'src/ui/lifetime.ts',
  'src/ui/SearchError.view.tsx',
  // History and the media pickers share recent reads. Settings and its panels
  // share the visibility hook. Avoid a separate preload and request for each.
  'src/recentReads.ts',
  'src/ui/useSectionVisible.ts',
  'src/ui/CallRoomLazy.tsx',
  'src/ui/SendExtras.tsx',
];

// These features can load after activation even when reachable through Timeline. A shared chunk or asset
// may have no facade, so also recognize the emitted name derived from each source file.
export const HEAVY_OPTIONAL_ENTRIES = {
  sources: [
    'src/ui/files/PdfView.tsx',
    'src/ui/mail/editor/MailEditor.tsx',
    'src/ui/mail/editor/code.ts',
    'src/ui/menus.tsx',
    'src/ui/accountMenu.tsx',
    'src/ui/Forward.tsx',
    'src/ui/Requests.tsx',
    'src/ui/Call.tsx',
    'src/ui/CallRoom.tsx',
    'src/ui/CallPanel.tsx',
    'src/ui/CallWindow.tsx',
    'src/ui/CallSlot.tsx',
    'src/ui/CallBar.tsx',
    'src/ui/CallAvatar.tsx',
    'src/ui/CallControls.tsx',
    'src/ui/CallPage.tsx',
    'src/ui/VoiceLobby.tsx',
    'src/ui/Ringing.tsx',
    'src/ui/InviteCard.tsx',
    'src/ui/Palette.tsx',
    'src/ui/PalettePages.tsx',
    'src/ui/NewMessage.tsx',
    'src/ui/SendLists.tsx',
    'src/ui/AccountPane.tsx',
    'src/ui/AddAccount.tsx',
    'src/ui/Accounts.tsx',
    'src/call.ts',
  ],
  vendors: [/pdf\.worker/i, /(?:^|\/)rfb-/, /lottie_light/, /jsQR/, /@emoji-mart\/data/, /(?:^|\/)native-/],
};

// Knip cannot follow every export read from a stored import() result.
export const LAZY_KNIP_ENTRIES = [
  'src/mail/api.ts',
  'src/prefetch.ts',
  'src/ui/AccountPane.tsx',
  'src/ui/AccountSelf.tsx',
  'src/ui/AddAccount.tsx',
  'src/ui/SystemChanges.tsx',
  'src/ui/CallWindow.tsx',
  'src/ui/ChipLayer.ts',
  'src/ui/kit/index.ts',
  'src/ui/MentionPicker.tsx',
  'src/ui/NativeCamera.tsx',
  'src/ui/PalettePages.tsx',
  'src/ui/panel/Panel.tsx',
  'src/ui/ProfileSelf.tsx',
  'src/ui/SendLists.tsx',
  'src/ui/SignalPeople.tsx',
  'src/ui/Stream.tsx',
  'src/ui/TheirDay.tsx',
  'src/ui/VideoPlayer.tsx',
  'src/voice/discord.ts',
];
