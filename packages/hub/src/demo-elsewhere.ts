/**
 * DITHER_DEMO_SCENARIO=elsewhere: a rich set of invented multi-party scenarios for trying out the inline elsewhere UI
 * (soft borderless veil, reply-need cues, in-place morphing, By group / By time, email threads, and jump vs collapse):
 *
 * - Maren Lind: 3-week gap with 30+ messages across 5 places — warm orange direct `@` mention whisper (with 6 messages
 *   so "3 earlier messages" morphs in place), a second waiting group inside the rollup (`Weekend cabin` with accent
 *   conversation odds), an active thread, and two noisy channels folded behind "+N quieter".
 * - Devon Park: conversation-odds waiting whisper (muted purple `↩ 1h XX%`, NO direct `@`) after you asked a question
 *   in a 3-person group (`Synth builders`), plus 1 earlier message and 1 quiet channel.
 * - Priya Nair: completely quiet gap (no waiting whisper at all) across 3 casual groups/channels — neutral soft veil.
 * - Alice Chen (email): extra multi-person email threads (`Cabin split & groceries` with 4 emails, `Spring garden work
 *   party`, and a large Cc: `Building water shutoff notice`) alongside `Move-out checklist` and `Lease renewal`.
 *
 * Off by default so the standard demo world's counts and perf baselines stay unchanged. Everyone here is made up.
 */
import type * as P from '@dither-chat/protocol';
import type { FakeInput, FakeMailBackend } from './mail/fake.ts';
import type { AccountRow } from './store.ts';
import type { InprocAdapter } from './supervisor.ts';

export const DEMO_ELSEWHERE_ACCOUNT = { id: 'acc_demo-elsewhere', network: 'discord' as const, label: 'elsewhere-lab', color: '#8B7AE8' };

/** On only in its scenario: the default world's counts are what the tests and perf baselines expect. */
export const demoElsewhereOn = () => (process.env.DITHER_DEMO_SCENARIO ?? '').split(',').includes('elsewhere');

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;

const SELF = { id: 'ew-you', name: 'zyan', handle: 'zyan' };
const MAREN = { id: 'ew-maren', name: 'Maren Lind', handle: 'maren.l' };
const DEVON = { id: 'ew-devon', name: 'Devon Park', handle: 'devon.synth' };
const PRIYA = { id: 'ew-priya', name: 'Priya Nair', handle: 'priya.n' };
const LEO = { id: 'ew-leo', name: 'Leo Ortiz', handle: 'leo.o' };
const SORA = { id: 'ew-sora', name: 'Sora Sato', handle: 'sora.s' };
const TESSA = { id: 'ew-tessa', name: 'Tessa Cole', handle: 'tessa.c' };
const HUGO = { id: 'ew-hugo', name: 'Hugo Vance', handle: 'hugo.v' };

const EXTRAS = Array.from({ length: 24 }, (_, i) => ({
  id: `ew-crowd-${i}`,
  name: `Member ${i + 1}`,
  handle: `member${i + 1}`,
}));

const svgPic = (bg1: string, bg2: string, shapes: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="480" height="300" fill="url(#g)"/>${shapes}</svg>`,
  )}`;

const PIC_WALL = svgPic(
  '#232436',
  '#191b28',
  '<polygon points="0,300 180,60 480,120 480,300" fill="#2b2e44"/><circle cx="145" cy="210" r="18" fill="#e86f99"/><circle cx="215" cy="155" r="14" fill="#e86f99"/><circle cx="295" cy="120" r="20" fill="#e86f99"/><circle cx="360" cy="75" r="15" fill="#e86f99"/><circle cx="110" cy="145" r="13" fill="#52c99d"/><circle cx="260" cy="215" r="16" fill="#f2a541"/><text x="24" y="40" fill="#c9cbe0" font-family="sans-serif" font-size="16" font-weight="600">Cave Wall · Pink V5</text>',
);

const PIC_CABIN = svgPic(
  '#1d2e3d',
  '#35566e',
  '<rect y="220" width="480" height="80" fill="#1b3c4b"/><polygon points="240,65 115,220 365,220" fill="#2c2420"/><polygon points="240,88 148,220 332,220" fill="#d99452" opacity="0.82"/><rect x="218" y="160" width="44" height="60" fill="#f7cf86"/><polygon points="50,220 82,135 114,220" fill="#224438"/><polygon points="370,220 406,125 442,220" fill="#224438"/><text x="24" y="38" fill="#dceaf2" font-family="sans-serif" font-size="16" font-weight="600">Cedar Point A-frame</text>',
);

const PIC_PCB = svgPic(
  '#112921',
  '#193b2e',
  '<rect x="40" y="35" width="400" height="230" rx="12" fill="#174d3b" stroke="#45b586" stroke-width="3"/><path d="M90 110 H190 V160 H310 M90 190 H240 V120 H380 M150 70 V220" stroke="#76e3b3" stroke-width="4" fill="none"/><rect x="195" y="125" width="70" height="50" rx="4" fill="#1b1d24" stroke="#d9b25f" stroke-width="2"/><circle cx="90" cy="110" r="8" fill="#d9b25f"/><circle cx="90" cy="190" r="8" fill="#d9b25f"/><circle cx="380" cy="120" r="8" fill="#d9b25f"/><text x="58" y="248" fill="#a7ebd0" font-family="monospace" font-size="14">REV 2.1 · LOW-NOISE FILTER</text>',
);

const imgAtt = (url: string, name: string): P.AttachmentFact => ({
  kind: 'image',
  mime: 'image/svg+xml',
  name,
  width: 480,
  height: 300,
  url,
});

export class DemoElsewhere implements InprocAdapter {
  private emit!: (ev: P.AdapterEvent) => void;
  private sent = 0;

  constructor(
    private acc: AccountRow,
    _dir: string,
  ) {}

  start(emit: (ev: P.AdapterEvent) => void) {
    this.emit = emit;
    const now = JSON.parse(this.acc.config || '{}').epoch ?? Date.now();
    emit({ t: 'hello', network: 'discord', version: 'demo', capabilities: ['send', 'history', 'markRead', 'profile'] });
    emit({ t: 'status', status: 'online', self: { nativeId: SELF.id, displayName: SELF.name, handle: SELF.handle, isSelf: true } });

    const people = [MAREN, DEVON, PRIYA, LEO, SORA, TESSA, HUGO, ...EXTRAS];
    for (const p of people) {
      emit({ t: 'identity', identity: { nativeId: p.id, displayName: p.name, handle: p.handle, contact: p.id === MAREN.id || p.id === DEVON.id || p.id === PRIYA.id } });
    }

    const srvGuild = 'ew-srv-guild';
    emit({ t: 'space', space: { nativeId: srvGuild, kind: 'community', name: 'Workbench Guild' } });

    let seq = 0;
    const msg = (
      conv: string,
      author: string,
      agoMs: number,
      body: string,
      extra?: { replyTo?: string; mentionsSelf?: boolean; id?: string; attachments?: P.AttachmentFact[]; embeds?: P.EmbedView[] },
    ) => {
      const nativeId = extra?.id ?? `ew-m-${++seq}`;
      emit({
        t: 'message',
        live: false,
        message: {
          nativeId,
          conversation: conv,
          author,
          ts: now - agoMs,
          body,
          ...(extra?.replyTo ? { replyTo: extra.replyTo } : {}),
          ...(extra?.mentionsSelf ? { mentionsSelf: true } : {}),
          ...(extra?.attachments ? { attachments: extra.attachments } : {}),
          ...(extra?.embeds ? { extra: { embeds: extra.embeds } } : {}),
        },
      });
      return nativeId;
    };

    // =========================================================================
    // 1. MAREN LIND — 3-week heavy gap: direct @ whisper (6 msgs) + 4 places
    // =========================================================================
    const dmMaren = 'ew-dm-maren';
    emit({ t: 'conversation', conversation: { nativeId: dmMaren, shape: 'direct', participants: [SELF.id, MAREN.id], lastMessageAt: now - 15 * MIN } });
    msg(dmMaren, MAREN.id, 38 * DAY + 4 * H, 'did you end up signing up for the autumn bouldering league?');
    msg(dmMaren, SELF.id, 38 * DAY + 3 * H, 'yeah, joined the Thursday night bracket');
    msg(dmMaren, MAREN.id, 35 * DAY + 2 * H, 'awesome, see you on the warm-up wall then');
    msg(dmMaren, SELF.id, 33 * DAY + 5 * H, 'dropped off that spare chalk bucket by the front desk');
    msg(dmMaren, MAREN.id, 33 * DAY + 4 * H, 'grabbed it, thanks!');
    msg(dmMaren, MAREN.id, 30 * DAY + 1 * H, 'how are the forearms holding up after last night’s overhang set?');
    msg(dmMaren, SELF.id, 30 * DAY, 'totally cooked — taking two rest days');
    msg(dmMaren, MAREN.id, 26 * DAY + 3 * H, 'got the new approach shoes broken in yet?');
    msg(dmMaren, SELF.id, 26 * DAY + 2 * H, 'mostly — heels are finally softening up');
    msg(dmMaren, MAREN.id, 21 * DAY + 5 * H, 'see you at the bouldering gym Thursday?');
    msg(dmMaren, SELF.id, 21 * DAY + 4 * H, 'yep, bringing the new chalk bag');
    msg(dmMaren, MAREN.id, 15 * MIN, 'still up for coffee after climbing tonight? https://example.com/northside-roasters', {
      embeds: [
        {
          url: 'https://example.com/northside-roasters',
          provider: 'Northside Roasters',
          title: 'Evening Espresso & Pour-Over Bar',
          description: 'Open late until **9:30 PM** on Thursdays — two blocks east of the climbing gym.',
          color: '#d98a4a',
          fields: [
            { name: 'Hours', value: '7:00 AM – 9:30 PM' },
            { name: 'Walk from gym', value: '4 min' },
          ],
        },
      ],
    });
    emit({ t: 'read', conversation: dmMaren, upToTs: now - 21 * DAY, unread: 1, mentions: 0 });

    // Place 1a: Bouldering crew (4-person small group) — 6 messages from Maren + direct @ mention waiting!
    const grpBoulder = 'ew-grp-boulder';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: grpBoulder,
        shape: 'group',
        name: 'Bouldering crew',
        participants: [SELF.id, MAREN.id, LEO.id, SORA.id],
        lastMessageAt: now - 28 * MIN,
      },
    });
    // Earlier small gap (between 26d and 21d DM) -> single quiet row!
    msg(grpBoulder, MAREN.id, 24 * DAY, 'gym is resetting the slab wall tomorrow morning');
    // Inside the 3-week gap -> 6 messages from Maren, latest directly @mentions you!
    msg(grpBoulder, MAREN.id, 18 * DAY, 'the new pink V5 on the cave wall is brutal');
    msg(grpBoulder, LEO.id, 18 * DAY - 10 * MIN, 'that heel hook on the volume destroyed me');
    msg(grpBoulder, MAREN.id, 11 * DAY, 'anyone have a spare boar-hair brush? mine snapped');
    msg(grpBoulder, SELF.id, 11 * DAY - 20 * MIN, 'I have an extra one in my pack, grab it Thursday');
    msg(grpBoulder, MAREN.id, 5 * DAY, 'Thursday session moved to 7pm so Leo can make it');
    msg(grpBoulder, MAREN.id, 3 * H, 'leaving in 20, north lot is already packed fyi');
    msg(grpBoulder, MAREN.id, 95 * MIN, 'grabbed a spot near the spray wall — they reset the cave overhang too', {
      attachments: [imgAtt(PIC_WALL, 'cave-wall-v5.svg')],
    });
    msg(grpBoulder, MAREN.id, 28 * MIN, '@zyan bringing the extra crash pad — do you still need a ride?', { mentionsSelf: true });
    emit({ t: 'read', conversation: grpBoulder, upToTs: now - 11 * DAY, unread: 4, mentions: 1 });

    // Place 1b: Weekend cabin (5-person small group) — conversation odds waiting INSIDE the rollup!
    const grpCabin = 'ew-grp-cabin';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: grpCabin,
        shape: 'group',
        name: 'Weekend cabin',
        participants: [SELF.id, MAREN.id, LEO.id, SORA.id, TESSA.id],
        lastMessageAt: now - 2 * H,
      },
    });
    msg(grpCabin, MAREN.id, 15 * DAY, 'found a great A-frame near the lake for Sat–Mon');
    msg(grpCabin, MAREN.id, 14 * DAY, 'splits to $135 each if all five of us go');
    msg(grpCabin, TESSA.id, 14 * DAY - 30 * MIN, 'count me in!');
    msg(grpCabin, MAREN.id, 6 * DAY, 'host confirmed firewood and snow chains are included');
    msg(grpCabin, SELF.id, 2 * H + 12 * MIN, 'awesome — should I bring the pour-over kettle and beans?');
    msg(grpCabin, MAREN.id, 2 * H + 4 * MIN, 'yes please, we only have a tiny french press up there');
    msg(grpCabin, MAREN.id, 2 * H, 'do you want the loft bunk or one of the downstairs rooms? https://example.com/cedar-point-aframe', {
      embeds: [
        {
          url: 'https://example.com/cedar-point-aframe',
          provider: 'CabinShare',
          title: 'Cedar Point A-frame — Floor Plan & Check-in',
          description: 'Lakeside cabin with wood stove, snow chains included, and **2h 10m** drive from town.',
          color: '#38a87e',
          fields: [
            { name: 'Upstairs loft', value: '2 twin bunks' },
            { name: 'Downstairs', value: '2 queen bedrooms' },
          ],
          image: PIC_CABIN,
        },
      ],
    });
    emit({ t: 'read', conversation: grpCabin, upToTs: now - 2 * H - 10 * MIN, unread: 2, mentions: 0 });

    // Place 1c: Active thread inside Workbench Guild
    const chNix = 'ew-ch-nix';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chNix,
        shape: 'channel',
        name: 'nix-builds',
        spaces: [{ nativeId: srvGuild, position: '0001' }],
        participants: [SELF.id, MAREN.id, LEO.id, HUGO.id, ...EXTRAS.slice(0, 12).map((x) => x.id)],
        lastMessageAt: now - 4 * H,
      },
    });
    const thrCrane = 'ew-thr-crane';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: thrCrane,
        shape: 'thread',
        name: 'crane deps cache in CI',
        parentConversation: chNix,
        spaces: [{ nativeId: srvGuild, position: '0002' }],
        participants: [SELF.id, MAREN.id, HUGO.id, LEO.id],
        lastMessageAt: now - 4 * H,
      },
    });
    msg(thrCrane, MAREN.id, 12 * DAY, 'cargo-nextest shaved 40s off our linux runner');
    msg(thrCrane, SELF.id, 12 * DAY - 15 * MIN, 'nice, did you pin crane to 0.20?');
    msg(thrCrane, MAREN.id, 8 * DAY, 'yep, plus split buildDepsOnly into its own check');
    msg(thrCrane, MAREN.id, 2 * DAY, 'watch out for vendored git deps busting the cache hash');
    msg(thrCrane, MAREN.id, 4 * H, 'pushed the clean flake snippet to our template repo: https://example.com/workbench/nix-template/pull/142', {
      embeds: [
        {
          url: 'https://example.com/workbench/nix-template/pull/142',
          provider: 'GitHub',
          author: 'maren.l',
          title: 'workbench/nix-template #142 — Cache crane buildDepsOnly separately',
          description: 'Pins `crane` 0.20, isolates cargo deps into its own derivation, and drops redundant vendor hashing.',
          color: '#7c6ef5',
          fields: [
            { name: 'Linux runner', value: '**-40s** median' },
            { name: 'Checks', value: '6 / 6 passed' },
          ],
        },
      ],
    });
    emit({ t: 'read', conversation: thrCrane, upToTs: now - 3 * H, unread: 0, mentions: 0 });

    // Place 1d: Busy large channel (#rust-nightly) — drops into "+N quieter" in By group & fills By time!
    const chRust = 'ew-ch-rust';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chRust,
        shape: 'channel',
        name: 'rust-nightly',
        spaces: [{ nativeId: srvGuild, position: '0003' }],
        participants: [SELF.id, MAREN.id, HUGO.id, LEO.id, ...EXTRAS.map((x) => x.id)],
        lastMessageAt: now - 5 * H,
      },
    });
    const rustLines: [number, string][] = [
      [19 * DAY, 'async closures landed on beta — finally'],
      [17 * DAY, 'clippy caught a subtle lifetime issue in our parser'],
      [14 * DAY, 'new trait solver benchmarks are looking fast'],
      [10 * DAY, 'anyone testing lld as default linker on linux?'],
      [7 * DAY, 'rustc 1.86 cut our incremental rebuild by 18%'],
      [5 * DAY, 'cargo tree --duplicates found three versions of syn'],
      [3 * DAY, 'miri caught an unaligned read in the ring buffer'],
      [2 * DAY, 'diagnostic spans on macro errors are way clearer now'],
      [1 * DAY + 3 * H, 'trying out mold on CI runners this week'],
      [5 * H, 'nightly toolchain bumped, zero breakage on our workspace'],
    ];
    for (const [ago, body] of rustLines) {
      msg(chRust, MAREN.id, ago, body);
      msg(chRust, HUGO.id, ago - 6 * MIN, 'nice, testing that too');
    }
    emit({ t: 'read', conversation: chRust, upToTs: now - 1 * H, unread: 0, mentions: 0 });

    // Place 1e: Second noisy channel (#general-announcements) — also folds behind "+N quieter"
    const chGen = 'ew-ch-gen';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chGen,
        shape: 'channel',
        name: 'general-announcements',
        spaces: [{ nativeId: srvGuild, position: '0004' }],
        participants: [SELF.id, MAREN.id, SORA.id, TESSA.id, ...EXTRAS.map((x) => x.id)],
        lastMessageAt: now - 7 * H,
      },
    });
    const genLines: [number, string][] = [
      [16 * DAY, 'monthly demo night signups are open'],
      [13 * DAY, 'recording from last week is up on the wiki'],
      [9 * DAY, 'server maintenance window Sunday 2am UTC'],
      [4 * DAY, 'new sticker pack uploaded to the server'],
      [1 * DAY + 6 * H, 'reminder: demo slides due Friday afternoon'],
      [7 * H, 'pizza order link is pinned for tonight'],
    ];
    for (const [ago, body] of genLines) {
      msg(chGen, MAREN.id, ago, body);
      msg(chGen, SORA.id, ago - 12 * MIN, 'thanks for the heads up!');
    }
    emit({ t: 'read', conversation: chGen, upToTs: now - 2 * H, unread: 0, mentions: 0 });

    // =========================================================================
    // 2. DEVON PARK — Conversation odds waiting (accent purple ↩ 1h XX%, NO @!)
    // =========================================================================
    const dmDevon = 'ew-dm-devon';
    emit({ t: 'conversation', conversation: { nativeId: dmDevon, shape: 'direct', participants: [SELF.id, DEVON.id], lastMessageAt: now - 22 * MIN } });
    msg(dmDevon, DEVON.id, 14 * DAY + 3 * H, 'finished routing the 4-channel mixer PCB');
    msg(dmDevon, SELF.id, 14 * DAY + 2 * H, 'nice! did you stick with 0603 passives?');
    msg(dmDevon, DEVON.id, 11 * DAY + 4 * H, 'yep, way easier to hand-solder than 0402');
    msg(dmDevon, SELF.id, 8 * DAY + 2 * H, 'let me know when the fab order ships');
    msg(dmDevon, DEVON.id, 5 * DAY + 1 * H, 'tracking says they cleared customs this morning');
    msg(dmDevon, SELF.id, 5 * DAY, 'perfect timing for the weekend');
    msg(dmDevon, DEVON.id, 1 * DAY + 6 * H, 'did the new op-amp boards arrive yet?');
    msg(dmDevon, SELF.id, 1 * DAY + 5 * H, 'just picked them up from the post office');
    msg(dmDevon, DEVON.id, 22 * MIN, 'bringing the soldering iron over around 6');
    emit({ t: 'read', conversation: dmDevon, upToTs: now - 1 * DAY, unread: 1, mentions: 0 });

    // 3-person group where YOU asked a question and Devon answered right after (no @, no replyTo -> continuation!)
    const grpSynth = 'ew-grp-synth';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: grpSynth,
        shape: 'group',
        name: 'Synth builders',
        participants: [SELF.id, DEVON.id, HUGO.id],
        lastMessageAt: now - 52 * MIN,
      },
    });
    msg(grpSynth, DEVON.id, 1 * DAY + 1 * H, 'tested the new filter PCB — zero oscillation bleed', {
      attachments: [imgAtt(PIC_PCB, 'filter-pcb-rev2.svg')],
    });
    msg(grpSynth, SELF.id, 1 * DAY + 50 * MIN, 'nice! did the resonance pot track cleanly?');
    msg(grpSynth, DEVON.id, 18 * H, 'the aluminum front panels came back from anodizing');
    msg(grpSynth, SELF.id, 56 * MIN, 'which power supply did you end up ordering for the 6U case?');
    msg(grpSynth, DEVON.id, 54 * MIN, 'went with the low-noise linear rail — dead silent on the scope');
    msg(grpSynth, DEVON.id, 52 * MIN, 'should I pack the extra +12V headers and ribbon bus board tonight?');
    emit({ t: 'read', conversation: grpSynth, upToTs: now - 55 * MIN, unread: 2, mentions: 0 });

    // One quiet channel for Devon
    const chGear = 'ew-ch-gear';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chGear,
        shape: 'channel',
        name: 'modular-gear',
        spaces: [{ nativeId: srvGuild, position: '0005' }],
        participants: [SELF.id, DEVON.id, HUGO.id, ...EXTRAS.slice(0, 16).map((x) => x.id)],
        lastMessageAt: now - 4 * H,
      },
    });
    msg(chGear, DEVON.id, 9 * H, 'new tape delay firmware adds stereo ping-pong');
    msg(chGear, DEVON.id, 4 * H, 'uploaded a 2-minute patch recording to the shared folder');
    emit({ t: 'read', conversation: chGear, upToTs: now - 3 * H, unread: 0, mentions: 0 });

    // =========================================================================
    // 3. PRIYA NAIR — All quiet (NO reply needed -> neutral soft veil only!)
    // =========================================================================
    const dmPriya = 'ew-dm-priya';
    emit({ t: 'conversation', conversation: { nativeId: dmPriya, shape: 'direct', participants: [SELF.id, PRIYA.id], lastMessageAt: now - 35 * MIN } });
    msg(dmPriya, PRIYA.id, 5 * DAY + 2 * H, 'loved that optical sizing article you sent');
    msg(dmPriya, SELF.id, 5 * DAY + 1 * H, 'right? the comparison plates at 8pt vs 48pt are wild');
    msg(dmPriya, PRIYA.id, 35 * MIN, 'want to grab lunch near the library tomorrow?');
    emit({ t: 'read', conversation: dmPriya, upToTs: now - 5 * DAY, unread: 1, mentions: 0 });

    const grpBooks = 'ew-grp-books';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: grpBooks,
        shape: 'group',
        name: 'Book club',
        participants: [SELF.id, PRIYA.id, TESSA.id, SORA.id, LEO.id],
        lastMessageAt: now - 6 * H,
      },
    });
    msg(grpBooks, PRIYA.id, 4 * DAY, 'finished chapter 4 — the unreliable narrator twist got me');
    msg(grpBooks, PRIYA.id, 2 * DAY, 'bringing tea and shortbread for Sunday');
    msg(grpBooks, PRIYA.id, 6 * H, 'voting link for next month’s pick is up');
    emit({ t: 'read', conversation: grpBooks, upToTs: now - 5 * H, unread: 0, mentions: 0 });

    const chDesign = 'ew-ch-design';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chDesign,
        shape: 'channel',
        name: 'design-crit',
        spaces: [{ nativeId: srvGuild, position: '0006' }],
        participants: [SELF.id, PRIYA.id, TESSA.id, ...EXTRAS.slice(0, 14).map((x) => x.id)],
        lastMessageAt: now - 8 * H,
      },
    });
    msg(chDesign, PRIYA.id, 3 * DAY, 'posted the updated dark-mode contrast checks');
    msg(chDesign, PRIYA.id, 8 * H, 'tiny borderless surface tints feel way calmer than heavy outlines');
    emit({ t: 'read', conversation: chDesign, upToTs: now - 7 * H, unread: 0, mentions: 0 });

    const chRandom = 'ew-ch-random';
    emit({
      t: 'conversation',
      conversation: {
        nativeId: chRandom,
        shape: 'channel',
        name: 'random',
        spaces: [{ nativeId: srvGuild, position: '0007' }],
        participants: [SELF.id, PRIYA.id, SORA.id, ...EXTRAS.map((x) => x.id)],
        lastMessageAt: now - 11 * H,
      },
    });
    msg(chRandom, PRIYA.id, 4 * DAY + 3 * H, 'spotted a heron standing right next to the bike path');
    msg(chRandom, PRIYA.id, 11 * H, 'best croissant in town is officially the cardamom knot on 4th');
    emit({ t: 'read', conversation: chRandom, upToTs: now - 9 * H, unread: 0, mentions: 0 });
  }

  command(cmd: P.AdapterCommand) {
    const reply = (result?: unknown) => 'id' in cmd && this.emit({ t: 'reply', id: cmd.id, ok: true, result });
    switch (cmd.t) {
      case 'send': {
        const nativeId = `ew-sent-${++this.sent}`;
        this.emit({ t: 'message', live: true, message: { nativeId, conversation: cmd.conversation, author: SELF.id, ts: Date.now(), body: cmd.body } });
        return reply({ nativeId });
      }
      case 'profile': {
        const p = [MAREN, DEVON, PRIYA, LEO, SORA, TESSA, HUGO].find((x) => x.id === cmd.who);
        return reply(p ? ({ displayName: p.name, handle: p.handle } satisfies P.PersonAbout) : {});
      }
      case 'history':
        return reply({ count: 0, done: true } satisfies P.HistoryResult);
      case 'markRead':
        return reply({});
      default:
        if ('id' in cmd) this.emit({ t: 'reply', id: cmd.id, ok: false, error: 'the demo account cannot do that' });
    }
  }

  stop() {}
}

/** Extra multi-person email threads for Alice Chen when DITHER_DEMO_SCENARIO=elsewhere is enabled. */
export function seedElsewhereMail(fake: FakeMailBackend, accountId: string, now: number) {
  const ME = { name: 'Zyan', email: 'zyan@dither.example' };
  const alice = { name: 'Alice Chen', email: 'alice.chen@example.org' };
  const jo = { name: 'Jo Park', email: 'jo@park.example' };
  const sam = { name: 'Sam Rivera', email: 'sam@rivera.example' };
  const neighbors = Array.from({ length: 8 }, (_, i) => ({ name: `Neighbor ${i + 1}`, email: `n${i + 1}@maple.example` }));
  const id = (k: string) => `<demo-ew-${k}@dither.example>`;
  const put = (i: FakeInput) => fake.put(accountId, { flags: { seen: true }, ...i });

  // 4-email multi-person thread from Alice (tests "1 earlier email" in-place morph on email!)
  put({
    messageId: id('cabin-1'),
    from: [alice],
    to: [ME, jo],
    subject: 'Cabin split & groceries',
    receivedAt: now - 5 * DAY,
    text: 'I started a shared sheet for the cabin groceries — let me know any allergies or breakfast requests.\n\nAlice',
  });
  put({
    mailboxId: 'Sent',
    messageId: id('cabin-2'),
    inReplyTo: id('cabin-1'),
    references: [id('cabin-1')],
    from: [ME],
    to: [alice, jo],
    subject: 'Re: Cabin split & groceries',
    receivedAt: now - 4 * DAY - 18 * H,
    text: 'Oat milk and sourdough for breakfast sound great. I can bring chili ingredients for Saturday night!',
  });
  put({
    messageId: id('cabin-3'),
    inReplyTo: id('cabin-2'),
    references: [id('cabin-1'), id('cabin-2')],
    from: [alice],
    to: [ME, jo],
    subject: 'Re: Cabin split & groceries',
    receivedAt: now - 3 * DAY - 4 * H,
    text: 'Perfect — added chili + cornbread to Saturday dinner. Jo is bringing soup for Sunday.\n\nAlice',
  });
  put({
    messageId: id('cabin-4'),
    inReplyTo: id('cabin-3'),
    references: [id('cabin-1'), id('cabin-2'), id('cabin-3')],
    from: [alice],
    to: [ME, jo],
    subject: 'Re: Cabin split & groceries',
    receivedAt: now - 1 * DAY - 5 * H,
    text: 'Just grabbed the Costco run — receipt total came to $42 each.\n\nAlice',
  });
  put({
    messageId: id('cabin-5'),
    inReplyTo: id('cabin-4'),
    references: [id('cabin-1'), id('cabin-2'), id('cabin-3'), id('cabin-4')],
    from: [alice],
    to: [ME, jo],
    subject: 'Re: Cabin split & groceries',
    receivedAt: now - 6 * H,
    flags: { seen: false },
    text: 'Zyan, do you still have space in your trunk for the cooler?\n\nAlice',
  });

  // Casual small-group email thread
  put({
    messageId: id('workparty-1'),
    from: [alice],
    to: [ME, jo, sam],
    subject: 'Spring garden work party',
    receivedAt: now - 2 * DAY - 6 * H,
    text: 'We are mulching the raised beds Saturday at 10am — extra gloves and wheelbarrows are in the shed.\n\nAlice',
  });

  // Large Cc: blast (10 recipients -> low relevance, folds behind "+N quieter" in Alice's email DM!)
  put({
    messageId: id('water-1'),
    from: [alice],
    to: [jo],
    cc: [ME, ...neighbors],
    subject: 'Building water shutoff notice',
    receivedAt: now - 2 * DAY - 12 * H,
    text: 'Forwarding the plumber note: hot water will be off Tuesday 9am–11am while they swap the basement valve.\n\nAlice',
  });
  put({
    messageId: id('water-2'),
    inReplyTo: id('water-1'),
    references: [id('water-1')],
    from: [alice],
    to: [jo],
    cc: [ME, ...neighbors],
    subject: 'Re: Building water shutoff notice',
    receivedAt: now - 1 * DAY - 9 * H,
    text: 'Quick update: water is back on early, all clear!\n\nAlice',
  });
}
