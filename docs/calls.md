# Calls

Choose how this device carries a call in Settings → Calls → Connect through. Both modes keep the account's
login token in its sandbox.

**The account** (bridge, the default) uses the account's own client, such as [Signal Desktop](#signal) or
Discord in Chromium, to join the network call. The device talks to that client over one WebRTC connection.
The hub passes the signalling messages between them. Any adapter that advertises `calls` and implements
the `call` command can use the same bridge. For calls away from the tailnet, see [TURN](#turn-for-bridge-and-direct-calls) and
[Android setup](android.md#using-the-same-hub-without-a-vpn).

**This device** (direct) is for Discord voice only. The device speaks Discord's voice protocol. On other
networks the hub uses the bridge and says so in `joined`. A direct call that turns on video or loses its
connection [switches to the bridge](#switching-mid-call). The two modes on Discord compare as follows.

| | Bridge (default) | Direct |
|---|---|---|
| Who joins the call | the account's own Discord client, in its sandbox | this device |
| Media path | Discord ↔ sandbox Chromium ↔ WebRTC ↔ device | Discord ↔ configured TURN relay (if any) ↔ device |
| Encryption (DAVE) | Discord's client, in the sandbox | Discord's libdave, in an opaque-origin worker on the device |
| What the device gets from the account | nothing | one voice-server token for this one connection |
| Discord code on the device | none | libdave (extracted by the hub, never in this repo) |
| Breaks when Discord changes | the in-page join and audio tap | the in-page join, the voice protocol, or libdave's API |

## How a call starts

1. The device opens `/api/call` and sends `join` with the account, conversation and mode while the browser asks for
   the microphone. A device with no microphone joins listening only, muted.
2. The hub asks the account's adapter to join. For a bridge it fetches TURN credentials at the same time.
   On Discord the adapter's hook first sets mute and deafen to match the device, overriding any values the client
   kept from a previous session. It enables audio if needed, then calls Discord's own `selectVoiceChannel` so the
   client manages voice state and the participant list.
3. On a bridge the device offers and the sandbox answers. The device can start receiving audio while the microphone
   opens. It reserves an audio slot in the offer, then attaches the microphone with `replaceTrack` when available.
   The call stays in the connecting phase until the microphone request settles so Android can ask for notifications
   without interrupting it. On Discord the hook supplies a Web Audio track from the bridge when the client asks
   for a microphone. It patches both the prototype of `navigator.mediaDevices` and the page's own wrapper, which
   captured the original `getUserMedia` at load. It mixes the client's incoming audio and sends it back over the bridge.
4. In Direct mode a Dispatcher interceptor takes `VOICE_SERVER_UPDATE` and passes the endpoint and token to the
   device. The page's own voice connection never gets an endpoint. The device opens its voice socket through the
   hub (`/api/call/<id>/voice`, forwarded only to `*.discord.media`) and uses TURN for media when configured
   (`iceTransportPolicy: relay`).

In a one-on-one Discord call, the hub leaves automatically when the other person departs. It waits until both
people have appeared together in the voice roster, so it can ring while you are alone. An explicit end to the
invitation you answered also ends the call, even before the roster arrives. Group calls and voice channels stay
open when you are alone.

**Deafen** silences the call and mutes your microphone. Press it again to listen and restore your previous
microphone setting. A microphone you muted yourself stays muted, including after moving the call.

### Moving a call to another device

Open the app on the device you want to use. The call bar shows the chat and **Move here**. The new device asks for
microphone access before taking the call. Mute and deafen carry over. The camera and screen share stop. Hang up on
the device now carrying the call to end it everywhere.

The hub publishes the calls available to move in `active` on the `calls` event and in `GET /api/calls/ringing`.
Each has an account, conversation, mode and key. A join with `move` must name that exact key. The hub changes the key
when ownership changes and ignores the former socket, including a late leave or close. In bridge mode the account
stays connected and the new device offers a replacement WebRTC peer. In direct mode the account reconnects without
ringing anyone, as when switching modes.

### Switching mid-call

A call can move from direct to bridge mode while it goes on, on the same `/api/call` socket: the device stops its media
and sends `{op: 'switch', mode, muted, deafened, input}`; the hub has the account leave (and waits for it: the account
is in the channel until then), then join again in the new mode under a new call id, never ringing, and sends a new
`joined` (calls.ts `rejoin`). The call takes its new id before the leave, so nothing the adapter says about the old id
reaches the device: the leave itself can end the old call from the client's side ("disconnected"), and that must not
end this one. The device's in-call messages are dropped while it moves (it says its mute again once in). The call keeps its clock. Others in the channel
see the account leave and join again, about a second apart.

The device switches by itself, each time saying why in a toast:

- **Video.** Direct mode has none, so a direct call shows Camera and Share anyway (their tooltips say they switch), and
  pressing one, or Watch on someone's Go Live, switches first. The browser is asked for the camera or the screen before
  the switch, while the click still counts; it goes on the bridge once the bridge's link is connected (`Transport.ready`),
  since the account refuses a camera its link has not brought yet. "Switched to the account's connection for video."
- **Someone's camera.** Another person's camera coming on in a direct call switches it once, so their video shows
  (only once this device carries the call: a state before `joined` may already be from the account's connection).
- **A failed direct connection.** The voice socket closing for anything but Discord putting the account out of the
  channel (4014 disconnected, 4021 rate limited, 4022 call over), the media link failing, or the direct client failing
  to start: the call switches once, and the note says what failed.

The hub falls back the same way at the start: a direct join the adapter refuses, or one that gives no usable voice
server, is tried once more in bridge mode, and its `joined` carries a `note` saying why. A call never switches back to
direct mode by itself. On Discord the hook hands the voice server back to the page at once when a bridge join follows a
direct leave (its interceptor otherwise keeps swallowing voice servers for a few seconds after a direct call, for one
already on its way). Its leave stops watching the client's stores before it disconnects (or it would take its own leave
for the client dropping out), and answers once Discord says the account is out of the channel: a join sent sooner is
undone by that late answer.

What every network's call body has to take (any adapter that answers the `call` command): a `leave` can come while
its `join` is still waiting (the device's socket closed: its app crashed, the network dropped, the person hung up at
once), and the join then starts nothing more (no ring, no channel joined), lets go of what it opened, and fails. And on
the device, the call starts before the microphone is allowed: the Android app's call service must not need it to start
(docs/android.md, "The call service"). `scripts/verify-android-call.ts` runs the app's side against any account that
makes calls (`--account`, `--conversation`), on a hub with a far end of its own.

Participants and mute state come from the client's own stores in both modes. Speaking comes from the client in
bridge mode and from the voice server's SPEAKING messages in direct mode. The call's state also carries the client's
own state (`self`: connected, muted, deafened, camera, streaming, the streams it watches): in bridge mode the dock says
"Connecting to Discord…" until the client's own voice connection is up, since only then do others hear the device.

The call page, bar and dock show which step is pending. Opening the socket reaches Dither. The page then says
“Waiting for Dither…” until the hub processes the join. Devices request `progress` on join so the hub can say when
it is asking the account or getting the audio relay ready. The device tracks microphone permission and the actual
audio connection separately. After three seconds on one step the page shows the seconds spent there. A confirmed
outgoing ring stays visible even if local audio is slow. A dropped socket or a refused join gives a reason.

Each step of joining is timed from the click (`ActiveCall.timing`: socket, accepted, mic, joined, live, audio, connected, firstAudio;
the dock's `data-call-timing`). Between the two test accounts on one machine (2026-11-14, bridge): the call socket at
0.12 s, joined 0.28 s, the bridge live 0.31 s, the call heard 0.73 s, Discord's voice connection up 0.97 s; direct:
connected 0.22 s, heard 0.63 s.

## Discord's voice protocol, as the web client speaks it

What the direct client implements (`packages/web/src/voice/`), from a study of the public web client's behaviour:

- Voice gateway `wss://<endpoint>/?v=9`, JSON `{op, d}` frames plus binary frames for DAVE
  (server → client `[seq u16][op u8][payload]`, client → server `[op u8][payload]`).
  Identify (0) with `max_dave_protocol_version`; heartbeat (3) `{t, seq_ack}` at most every 5 s;
  select protocol (1) with `protocol: "webrtc"` and the local offer filtered to its ICE, extension, fingerprint
  and codec lines; session description (4) carries the server's single transport description and
  `dave_protocol_version`; speaking (5) maps users to SSRCs; clients connect/disconnect (11/13).
- The server is ICE-lite and gets no candidates. The client builds the remote answer itself from the server's
  description: every section copies the server transport, `a=setup:passive`, directions mirrored, and each remote
  user's audio gets a receive-only section naming its SSRC. Renegotiation after that never reaches the server.
- DAVE ops 21–31 drive an MLS group (libdave `Session`); the key ratchets go to an `Encryptor` and one
  `Decryptor` per user, which an `RTCRtpScriptTransform` runs on every frame. Our own key is installed on the
  first commit or welcome, or when a prepared transition executes.
- A client alone in a channel has no group and therefore no key: Discord's client sends no audio until someone
  joins, and neither does ours. A channel that requires DAVE closes a client that offers none with 4017.

## The DAVE library (direct mode only)

`scripts/dave/update.ts` fetches the public web client anonymously, finds the libdave glue and wasm by stable anchors
(export names and emscripten strings, never module ids or file names), wraps them as an ES module, runs a smoke test
that builds a real MLS group and round-trips encrypted frames, and only then promotes them. It keeps the last good
pair and records a fingerprint of the voice protocol so a breaking change is reported even when libdave itself is
unchanged. See `scripts/dave/README.md`. A newer libdave whose API the smoke test no longer drives is not promoted,
and the last good copy keeps serving; should Discord's voice servers stop taking it, direct joins fail and the call
goes through the account ("Switching mid-call").

libdave's API changed shape once, in a build after 663810 (first seen 2026-11-14, by build 673764): byte results (key
package, commit and welcome, epoch authenticator, a key ratchet's `baseSecret`) used to come back as plain number
arrays and now come back as `ArrayBuffer`s, and `ProcessWelcome` returns `{rosterUpdate, memberIds}` instead of the
roster itself. Method names and arguments stayed the same. The worker and the smoke test read both shapes, so either
copy can be current. The same builds added voice gateway ops 34 (the client asks for WebTransport) and 35 (the
server's certificates and token for it): a media transport we don't use, so direct mode never sends 34 and ignores 35.

The output lives in `DITHER_DAVE_DIR` (default `<data>/dave`) and must never be committed. The hub serves it at
`/voice/dave/<id>/libdave.mjs`. The device imports it inside a worker created from a `data:` URL, whose origin is
opaque: it cannot read the app's storage or make credentialed requests to the hub. So the library's two files answer
without a session (docs/login.md): it is Discord's public code, named by its hash. Until 2026-11-17 they did not, the
worker got a 401, and direct mode joined offering no DAVE, which a channel that requires it closes with 4017.

Run it on a timer:

```ini
# ~/.config/systemd/user/dither-dave.service
[Service]
Type=oneshot
WorkingDirectory=%h/Projects/dither-chat
ExecStart=/path/to/bun scripts/dave/update.ts --root %h/.local/share/dither-chat/dave

# ~/.config/systemd/user/dither-dave.timer
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
```

## TURN for bridge and direct calls

HTTPS and WebSockets carry the app and call signalling. WebRTC needs a separate media path. On a bridge the
device and the sandbox both get the hub's ICE servers and can use a direct path or a TURN relay. The device
offers all eight [media slots](#video-bridge-mode-as-built) with [`max-bundle`](https://www.w3.org/TR/webrtc/#rtcbundlepolicy-enum)
so it gathers one set of ICE candidates. Every candidate sent through the hub costs an account write. Gathering
for each slot separately can hit the manager's write limit during pickup.

For devices off the tailnet, configure a publicly reachable relay. The hub can fetch
[short-lived Cloudflare Realtime TURN credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/#create-credentials)
per call with `DITHER_CF_TURN_KEY_ID` and `DITHER_CF_TURN_API_TOKEN` (optional `DITHER_CF_TURN_TTL`, in seconds).
Keep the key and token on the hub. The device gets the temporary credentials in `joined` and forwards the ICE
servers with its bridge offer. A configured local coturn server is also included and remains available if the
credential request fails. A tailnet-only relay requires a route to the tailnet.

For Discord Direct, the hub waits for a usable voice server before requesting credentials. With a relay configured
the device uses relay candidates only, so Discord sees the relay's address. Without ICE servers Discord can see
the device's address.

### Local coturn

coturn as a user service, listening on the tailnet address and relaying from the LAN address. It refuses to relay
into private, tailnet or loopback ranges, so a device cannot use it to reach anything but the internet. The hub mints
credentials per call from the shared secret (coturn's `use-auth-secret`).

```sh
nix profile add nixpkgs#coturn
# config: ~/.config/dither-chat/turnserver.conf (0600), unit: ~/.config/systemd/user/dither-turn.service
```

Set `DITHER_TURN_URLS=turn:<tailnet ip>:3478?transport=udp,turn:<tailnet ip>:3478?transport=tcp` and
`DITHER_TURN_SECRET=<static-auth-secret>` on the hub.

## Testing

```sh
bun scripts/manual/verify-call.ts <hub> <voice conversation id> bridge|direct [seconds] [speech.wav]
bun scripts/measure-call.ts <hub> <conversation> <account> <data dir> [seconds] [speech.wav] [bridge,direct]
```

Only join a voice channel the test account owns. Media only flows with a second participant in the channel.

### Demo calls

A demo hub's Discord accounts have calls too (`calls`, `callVideo`, `watchStreams`). The far end of every demo call is
the **call room** (`packages/hub/src/demo-callroom.html`, served at `/demo/callroom.html` on demo hubs only, talking
to the hub over `/api/demo/callroom`; `democalls.ts`): open it in any browser tab and it plays the account's client for
every call at once. It answers each device's bridge offer, mixes everyone's microphone for everyone else, carries
cameras and shared screens between devices on the bridge's slots, and brings a bot (Lev) who talks, has a camera on and
is live. Without it, a join is refused in words.

```sh
bun packages/hub/src/main.ts --demo --data /tmp/x --port 8579 --web packages/web/dist
bun scripts/manual/verify-calls-demo.ts http://127.0.0.1:8579
```

The script runs two devices as the two demo Discord accounts and the room, each in headless Chromium with fake
devices, and checks joining (opening the Main Call Page, and how fast), hearing and being heard, the bot's speaking ring
(round, with words a screen reader hears), the join, leave, mute and camera sounds, the mic button's note when talking
while muted (moving nothing else), mute reaching the far end and the other device, the camera both ways, sharing a
screen and watching it from the other device, watching the bot's Go Live, leaving, and a device with no microphone
joining to listen. A last device, at phone size, checks the Main Call Page and slim call bar (below): joining opens the
Main Call Page, Back minimizes to the slim bar at the top on every page (without Leave on the slim bar, buttons at least
44 px across), the row's mark, mute from the bar, a tap reopening the Main Call Page (with its People drawer and Chat
button); then at computer size with the list hidden, the bar under the page, the dock over it on a tap, Escape folding
it, and leaving from there. Last, a ring on the main account's DM shows the ring card and rings aloud on the page in
front, stops when the caller gives up, and with the chat muted shows the card quietly.

The libdither server also has a stage, `office-hours` (`demostage.ts`), with the topic "Office hours: routing
questions": the room's bot and two invented people speaking (their speaking takes turns), an audience of twenty
invented people, two of them with a hand up (each with when it went up), and the main demo account a moderator there.
A speaker's camera and Go Live show (the bot's camera is on); a listener's never do. The call room carries the devices'
audio and video as for any call; the demo stage lays the
roles and ranks over the room's state, tells each device what it may do (`can`, `canOn`), and answers the stage
actions by the same rule the device's buttons follow (`stageRights`), so a hand, an invitation, speaking and moving back
to the audience all work from either device, and a simulated person invited to speak says yes a moment later. Everyone
joins in the audience, and the stage starts over once the last device leaves.

```sh
bun scripts/manual/verify-stage-demo.ts http://127.0.0.1:8579 [screenshot dir]
```

It joins the stage from both demo Discord accounts and checks the room beside the channel's chat, the zones, the
counts and the ranks, that a listener has no microphone open (the browser is never asked until they speak) and no
camera or screen button, one Leave on screen at each width, "+N more" opening the whole audience (search, Esc, a
moderator's Invite there), a moderator's Speak without Ask to speak, the requests oldest first, a hand going up, the
invitation said aloud, Speak opening the microphone, the moderator moving the speaker back (the microphone closes), a
simulated person accepting, on a narrow desktop pane the Room / Chat switch with the requests' count and the requests
above the audience, and on a phone joining from the lobby into the Main Call Page (embedded stage room, Chat minimizing
to the slim Call Bar without Leave, tapping the bar to return, and Leave quietly). With a directory it saves the room
listening (beside the chat), with a hand up, invited, speaking, as the moderator with requests, the whole audience, and
at phone width (the stage in the Main Call Page and the chat).

`bun scripts/manual/verify-call-window.ts <hub>` checks the video window the same way ("The video window" below).

A demo account can also be rung: the account action `ring` (`{conversation, caller?, video?}`, the conversation's
native id) makes the caller ring it there, as a network's ring would, and `ringStop` is the caller giving up
(`DemoRings`). Answering joins the room's call, and declining ends it as declined. The Android run uses it
([android.md](android.md#testing-calls)).

## Call lab

`scripts/call-lab.ts` measures latency, quality and cost with real media both ways between two Discord
accounts. Run it against a separate hub, never the one your devices use:

- start a hub with its own data dir, on loopback, with `DITHER_LAB=1`;
- add two Discord accounts to it with `"lab": true` in their config (copies of existing sandbox profiles work);
- put both accounts in a voice channel you own.

Lab sandboxes get `src/lab/probe.js` and `src/lab/lab.js` inside their hook, and the hub answers
`POST /api/lab/<account>` from loopback. Lab commands can run arbitrary code in the account's client, so
neither exists unless both the hub's environment and the account's config ask for it.

Scenarios `bridgeVideo` and `bridgeGoLive` run the device through dither-chat's own UI in a bridge call: its camera
on and the peer's, each seeing the other; then the device shares its screen and the peer watches it, and the peer goes
live and the device presses Watch.

Every sender loops a speech recording (Discord's default noise cancellation and voice activity detection pass
only speech, not test tones) or draws a test card whose top rows carry the send time in milliseconds. Every
receiver records the loudness envelope of each incoming track and decodes the test card of each incoming
frame. Both ends run on one machine, so latency is arrival minus send on a single clock; audio latency comes
from correlating 2 s windows of the received envelope with the recording's.

### Results (2026-11-02, one machine, Discord voice servers ~10 ms away)

Audio, mouth to ear, median of ~45 windows each (p10–p90 within ±15 ms). "The device" is the account under test; in the first row it is that account's own Discord client:

| Path | To the device | From the device | Device link |
|---|---|---|---|
| Discord client ↔ Discord client | 181 ms | 192 ms | Opus 62 kbit/s |
| Bridge (device ↔ sandbox client ↔ Discord) | 309 ms | 304 ms | Opus 30 kbit/s to the sandbox |
| Direct (device ↔ TURN ↔ Discord) | 203 ms | 80 ms | Opus 61–68 kbit/s |

- About 100 ms of every path that leaves a Discord client is that client's own send-side processing (noise
  cancellation and its buffers): direct mode's device sends without it and arrives in 80 ms.
- The bridge adds about 95 ms each way on top of the sandbox client (the sandbox heard the far end at 213 ms,
  the device at 309 ms): a second jitter buffer, a Web Audio mix, and a second Opus encode at the browser's
  default 30 kbit/s.
- No loss in any run; concealment under 0.7 %, jitter 2–5 ms, jitter buffers 30–65 ms.

Cost while talking (CPU as % of one core, on this machine):

| | Bridge | Direct |
|---|---|---|
| Device (test browser, with the probe) | 22 % | 21–24 % |
| The account's sandbox | 37 % | 6 % (idle client) |
| Hub | 0.7 % | 0.6 % |
| TURN | 0 | 0.7 % |

Video, both clients' own (not yet through dither-chat):

| | Camera (both ways) | Go Live |
|---|---|---|
| Glass to glass, median (p10–p90) | 64–70 ms (47–110) | 50 ms (36–65) |
| Codec, size, rate | H.264 1280×720 at 27–29 fps | H.264 1280×720 at 29 fps |
| Bitrate | 2.0 Mbit/s each way | 2.0 Mbit/s |
| Encode / decode per frame | 8 ms / 1.2 ms (software) | 8 ms / 1.2 ms |
| Sandbox CPU | ~155 % per client | 113 % streamer, 143 % viewer |

Go Live is a second peer connection to a separate stream server. A sandbox that relays video would
spend one to one and a half cores per call on software encoding, decoding and drawing the call view, so video
belongs in direct mode.

### Results (2026-11-14, the two test accounts, one machine, quiet)

| | Audio to the device | Audio from the device | Video to the device | Video from the device |
|---|---|---|---|---|
| Bridge | 251–288 ms | 283–299 ms | camera 74–77 ms at 25–26 fps; Go Live 61 ms at 30 fps | camera 59 ms at 26 fps; Go Live 58 ms at 28 fps |
| Direct | 187 ms | 101 ms | — | — |

Video is 1280×720 (the bridge sends VP8 to the device; Discord's leg is H.264). Before the fix of 2026-11-14 nothing the
device said reached the far end in bridge mode (0 of 27 speech windows): the sandboxed client was muted.

Cost (CPU, % of one core): an audio call through the bridge, device 29 %, its account's sandbox 39 %; cameras both ways,
the sandbox 196–208 % (it decodes the peer's camera and encodes it again for the device, and the device's for Discord),
the device's test browser 116–118 %; one Go Live each way, the sandbox 129–139 %. The hub stays under 4 %.

## Ringing: calls you are not in from here

Every call the networks tell an account about, apart from the ones a device joined through the hub, goes through one
model (`packages/hub/src/callstate.ts`, the adapter's `callState` event, `CallFact` in `packages/protocol/src/call.ts`):
ringing, going on, or over, with how it ended for you (answered, answered on another device, missed, declined, busy,
no answer) and how long it lasted where the network says.

- **A ring alerts once.** A call that rings you is an alert on every device (the highest tier), titled "Ann is
  calling", with Answer where the account can join calls from here and Decline where it can stop the ringing. Open
  pages show the ring in place (`ui/Ringing.tsx`): on a phone, the first answerable call opens full screen with a large
  pulsing caller avatar, an Open chat button that collapses the ring to a compact card so you can peek at messages, and
  large circular Decline and Answer buttons in the bottom thumb zone (passive/external rings that cannot be answered
  here stay compact top cards); on a computer, a centered card sits below the title bar, clear of the header's buttons.
  A computer's service worker closes the notification while a page is in front, and the Android app skips it while it is
  on screen, so the page in sight rings aloud itself (`ringtone.ts`, loaded with the first such call) while this device
  is in no call. A mute on the chat, the caller, the account, the network or everything, and a device's own rules keep
  it off devices and keep the page quiet (the call's `alerts`); the card shows either way. A page nobody has clicked yet
  may not be let make sound by the browser: its card still shows (`ringGate`). Each ring sent is logged as a notification
  of kind `ring` (docs/activity.md), so the phones' delivered and shown reports say whether it rang there; one that is
  held says so in the hub's log (`ring: <id> not sent`).
- **Answer from a notification.** Android and browsers with notification actions open the chat and pass the page
  the exact call id on Answer. Opening the notification body just opens the chat. The page checks that the invitation
  is still ringing for this account, waits for the account on a cold start, then sends its id with the join.
  No chat link, reload or replayed tap can answer an invitation that is over. A slow invitation check says what
  it is waiting for. An expired invitation explains why the call could not be answered.
- **Answer gets priority.** The page hides that invitation while its answer is in flight. A failed attempt can show
  the same card again if it is still ringing. The hub gives socket events a turn between message decisions and
  defers background chat notification decisions during a fresh answerable ring and call setup. Messages still
  arrive and pending decisions keep their order. The hub dispatches the join before flushing other updates.
  The ring holds work until it stops or reaches 90 seconds of age. Each socket has its own limit of 10 seconds
  before the join and 45 seconds after it. The device releases its hold with `ready` for that join's key when
  its audio connects. Closing the socket or ending the call also releases it. Older devices release it at `joined`.
- **It stops everywhere.** The hub accepts the first Answer for that account, chat and invitation and clears the ring
  before asking the adapter to join. A late Answer or Decline leaves the active call alone. Open pages stop the ringtone
  and dismiss their notifications. Android remembers recent clears even if they arrive before the push or caller picture.
  Closed desktop browsers receive a clear where [browser limits](notifications.md#read-elsewhere-gone-here) allow.
  A delayed browser push checks the invitation with the hub before sounding.
- **Never again.** The hub remembers each call it rang for, so an adapter reconnecting and saying it all again rings
  nothing. A call that started more than 90 s (`RING.freshMs`) before the hub heard it ring is old news and never
  rings: the call's own time, not the hub's. A ring left hanging for 3 minutes (`RING.maxMs`) is over, as missed.
- **Forward only.** A call goes ringing → going on → over; an over call heard ringing again (an old event replayed)
  stays over. Declined here stays declined, though Discord only says you were not in it.
- **The call line.** Each call's own message in the timeline is worded as the call went, the same on every network
  (`callLine`): "📞 Missed call", "📞 Call, 12 min", "📞 Declined call", "📞 Call, answered on another device".
  Rewording it is not an edit. In a timeline (including a person's unified chat), `kind: 'call'` renders as a compact
  call row (`.msg.call`) with an audio/video icon, direction where the wording doesn't already state it, network mark
  in multi-network chats, and time; missed, declined and unanswered calls tint red. Calls also appear in a person's
  profile under Between you (both incoming and outgoing in direct chats, with a Calls chip).

`GET /api/calls/ringing` (what rings and goes on now, and the last hour's; `?conversation=` for one chat's), `POST
/api/calls/<id>/decline`, and the `calls` client event. `GET /api/calls` is the calls this hub carries (`Calls.stats`).

### Discord

The hook listens to what the gateway tells the client: `CALL_CREATE`/`CALL_UPDATE` (`ongoingRings`: who is rung, and by
whom), `CALL_DELETE`, and the voice states of the call's channel. A call is its call message (type 3), so its start
time is the message's snowflake. Decline is the client's own incoming-call Decline, `CallActions.stopRinging(channel)`
(`POST /channels/{id}/call/stop-ringing`). Answer is the existing join. The header's Call button in a DM or group DM
(capability `ringCalls`) joins, then rings the others with the client's own `CallActions.ring`, as its call button
does; with a call going on there it says Join. The call message reads its `call.participants` and `ended_timestamp`.

### Signal

signal-cli reports one-to-one offers and hangups. Even without media, the hub can show a ring and tell whether
the call was missed, declined, busy or answered on another device.

With calls enabled in dither-accounts, a linked Signal Desktop in the account's sandbox
handles incoming and outgoing calls. While its hook is connected the account advertises `calls`, `declineCall`,
`ringCalls` and `callVideo`. Desktop also reports group rings.

For outgoing one-to-one calls, the page, bar and dock show **Calling…** while Signal Desktop waits for a
response. The local call tone can start during this step. The label changes to **Ringing…** when Signal
reports the other end ringing (`self.outgoingState`). The timer appears once the call connects.

Answer joins a ringing call through Desktop. Decline uses Desktop's own decline action. Signal's RingRTC handles
the network call. The WebRTC bridge sends the device's microphone to the sandbox's audio input and returns
the call mix. It carries cameras and screen sharing on the same fixed slots as other bridges. The device plays
its own chimes. See [Calls through Signal Desktop](https://github.com/libdither/dither-accounts/blob/master/docs/signal.md#calls-through-signal-desktop).

### Voice channels

Who is in which Discord voice channel when you are not in it comes from `VOICE_STATE_UPDATES` for the servers the
client has loaded, and the client's voice state store after it connects: what it was sent anyway, never a request. It is
someone's behaviour, so the hub keeps it only with the adversarial `voice` setting on (docs/history.md): who is in each
channel now, on the channel's row, its page and its chat, and each join and leave in the change log under the person,
like presence (their newest 1000). A channel's status line ("playing chess", `VOICE_CHANNEL_STATUS_UPDATE` and the
client's own `CHANNEL_INFO`) is the channel's, kept whatever the setting. `GET /api/voice`, the `voice` client event.

Opening a voice or stage channel shows a **lobby preview** (`ui/VoiceLobby.tsx`) pinned above the channel's text chat:
who is currently in the channel (with `LIVE` tags where streaming), the channel's status line, and a prominent **Join
voice** or **Join stage** button (or **Move here** if another device carries that call, or a compact **Connected · Open
call** banner while you are already in it with the Main Call Page minimized).

Not built: voice history and hangouts (`/channels/{id}/voice-history`): a request of ours, not something the client is
sent.

## The main call page

Answering an incoming call, starting a 1:1 or group call, or joining a server voice channel (and, on a phone, joining a
stage) opens the **Main Call Page** (`ui/CallPage.tsx`, a lazy chunk) immediately—even while microphone permission is
still pending and audio connects ahead of it:

- **Foreground surface.** On a phone it fills the whole screen; on a computer it covers the center pane while leaving
  the rail and sidebar clickable (desktop stages keep their side-by-side room view in `.room-pane` instead).
- **Stage area.** Adapts to the call kind: a large centered avatar and speaking state for 1:1 audio calls, a participant
  tile grid (with `LIVE` badges and **Watch**) for group calls and server voice channels, the embedded stage room on a
  phone stage, or the live video window (`CallPageSlot`) whenever anyone's camera or screen share is on.
- **Large thumb-zone controls & bottom Hang Up.** Big circular media toggles (`Mute`, `Deafen`, `Camera`, `Share`, and
  Android's `Speaker` route button, with labels underneath) sit in a generous bottom deck above a large centered bottom
  **End call** (1:1 DM), **Leave** (group / voice), or soft **Leave quietly** (stage audience) button.
  In one-on-one calls on phones, **Deafen** moves next to Back in the header and stays at the top left when you
  expand video. Groups, voice channels and stages keep it in the bottom row even when only two people are present.
- **Back = background, never hang up.** The top-left Back button, Android/browser Back, swipe-back, or `Escape`
  minimizes the Main Call Page into the background without hanging up. On a phone it collapses into the slim top Call
  Bar; on a computer it returns to the sidebar dock (and floating/docked video). Navigating to a conversation—including
  tapping the caller's row while in a call—opens their text chat with the call kept in the background.
- **In-page details & chat.** The top-right buttons open the in-page People / volume / soundboard drawer (`CallPanel`,
  whose own layer closes on Back before minimizing the call page) and jump straight to the call's text chat.

## The call bar

### On a phone

While the Main Call Page is minimized, a slim **Call Bar** (`ui/CallBar.tsx`, choices in `callbar.ts` `phoneBarKinds`)
stays above the lists, the call's own chat, other chats and docked video. It shows the featured speaker or conversation,
connection status, duration (and pending stage requests count for moderators), and 1–2 thumb-safe quick controls—**never
Leave**, so an accidental tap while browsing never hangs up:

- **Tap to return** anywhere on the bar's left side brings back the Main Call Page without leaving your current route.
- **Quick controls by role.** A speaker gets **Mute**, plus **Camera** or **Share** while one is active (or Android's
  **Speaker** route toggle when neither video nor share is on). Listening without a microphone shows **Deafen**; a
  stage listener gets **Deafen** and **Raise hand** / **Speak**.
- **Sound output** in the Android app shows the actual route. With two outputs, tap to switch. With more, tap
  to choose. A single output is named beside the time. See [Android audio routing](android.md#call-audio).
  Browsers leave output selection to the system.
- Hanging up closes the Main Call Page, bar and video together, without a toast. The phone still shows a
  specific reason if the call fails, such as a dropped audio connection.

### On a computer

The dock (`CallDock` in `ui/Call.tsx`) sits at the list's foot. It shows the call's status, elapsed time,
conversation and server. Clicking its header opens the Main Call Page (or toggles the inline panel when the Main Call
Page or a stage room is already shown); the people button at top right toggles the inline participant, volume and
soundboard panel (`CallPanel`). While the Main Call Page or a stage room is open, the dock omits its duplicate button
row; when minimized, Leave sits at top right and the media buttons sit below. Where the list is hidden or 260 px or
narrower, the slim bar replaces the dock.

The bar (`ui/CallBar.tsx`, its choices in `callbar.ts`) is the call while you look at something else, like a music
player: a slim row with whoever is talking (call.ts `featuredSpeaker`, drawn with `CallAvatar` and the shared speaking
ring), how long the call has gone (`callStatus`, so also Connecting to Discord… and the still-muted hint), and at most
two buttons from `callControls`. Nobody talking, the face is a few of the others' pictures overlapping (the call's
own picture when nobody else is in it), with the call's phase as a dot in the corner.

- **Its buttons, by role.** Never Leave: that is in the Main Call Page or expanded dock, away from where a thumb rests.
  A speaker (or anyone in a call without an audience) gets mute and deafen, or mute and the camera or the screen while
  one is on, so it can be turned off from anywhere. With no microphone, deafen alone. A stage's audience gets deafen and
  its hand, or Speak once invited. Mute and deafen keep one name with `aria-pressed`; their tooltips say what a press does.
- **A row of the layout.** On a computer the bar sits below the list or, with the list hidden, below the page. The call's
  video stands above it. Tap the bar to show the dock above it, and tap again or press Escape to fold it.

### On every device

- **No account online.** When a call needs an offline account, the header keeps Call or Join greyed out.
  Press it to see which account is offline. Where no account can call, the button stays hidden.
- **Voice channels in the sidebar** (`Sidebars.tsx` → `VoicePeople`) list each member with their avatar, name and
  badges; when you are connected to a voice channel, its row also merges `activeCall.participants` even if the
  adversarial `voice` setting is off.
- **The call mark** shows three small bars on the chat or voice channel in the list. They turn green when you
  join and move while anyone talks. A conversation with a call going on that you aren't in (the hub's calls,
  `callIn`) gets them in grey.

### In a call now

Who is in a call or a voice channel right now shows on their rows: a small green speaker (the `voice` icon,
`VoiceNowMark` in ui/CallBar.tsx) beside a person's name on People, on their DM or chat row in the inbox, and on a
voice or stage channel's own row in the inbox when someone is in it. Its tooltip says where: "In voice in #hangout ·
Dither", "In a call with you" (a one-to-one call going on), "In a call in Weekend plans" (a group's), or on a
channel's row "In voice: Lev, Mara"; one line a place when someone is in two. A place the row's own call mark already
shows (the call in that DM) is left out, as is the call you're in on its channel's row. You are never marked.

It is one lookup, `voiceNow` (voicenow.ts, built by voiceplaces.ts), from the voice channels' people (`voice`,
ringing.ts), the hub's calls that are going on and not ringing (`liveCalls`) and the call this device is in
(`activeCall`), with names and people from `db` behind `metaRev`. It is made as text first, so a mute, a camera or a
speaking light changes nothing and no row hears of it; a join or a leave redraws only the icons. The voice channels'
people come only with the adversarial `voice` setting on ("Voice channels" above): with it off, the icon shows for
calls alone. The demo has Lev, Mara and Alice in the hangout now, where Alice's rows show the icon and follow a `voice`
frame without a reload.

## In a call: what each of Discord's call features takes here

Plan and state for the rows of docs/research/discord-gaps.md "Voice, video, calls, streaming" beyond ringing and
presence (net-gaps, package discord-video). Nothing here has been tested live: only against fakes (the hook's
replica clients, the hub's tests, the web's unit tests). The client modules named are as read from Discord's web
build of 2026-11-12, never copied or run.

How audio flows decides most of it:

- **Bridge mode**: the sandbox's own Discord client is in the call. It receives every person's audio on its own peer
  connection and plays each through an `<audio>` element of its own (its browser engine's per-user output: that is
  where its per-user volume and local mute apply). The hook taps those same remote tracks, mixes them in its own
  Web Audio graph and sends one mixed track to the device. So the device cannot tell people apart: anything per
  person happens in the sandbox. Anything the client does for itself (settings, soundboard, stage requests,
  moderator actions) is the client's own action, as a click would run it.
- **Direct mode**: the device speaks the voice protocol, with one receive slot per person (`voice/discord.ts`
  `assigned`: mid → user). Per-person audio exists on the device. The page in the sandbox joined the channel but
  never connected media, so it still has the voice states, and its actions that are plain gateway or REST requests
  (stage, moderation, soundboard) work the same in both modes.

| Row | Bridge mode | Direct mode | Here |
|---|---|---|---|
| Per-user volume, mute for me | The client's own `AudioActions.setLocalVolume(user, volume)` and `toggleLocalMute(user)` (its user menu's slider and Mute). Its browser engine applies them to its own `<audio>` elements, which the bridge does not hear, so the hook also puts a gain per tapped track in its mix: it finds the track's owner among the client's per-user outputs (`MediaEngineStore.getMediaEngine().eachConnection` → `outputs[user].stream`) and reads the volume back from `MediaEngineStore.getLocalVolume/isLocalMute`. A track whose owner it cannot find stays at full volume, as before | The same client settings are kept (so both modes and Discord's own app on that profile agree), and the device applies them itself: a muted person's track is left out of what plays, and a person at another volume plays through a gain node | **built** |
| Input sensitivity, noise suppression | The device's microphone keeps the browser's noise suppression (or not), and the client's own `AudioActions.setNoiseSuppression` and `setMode('VOICE_ACTIVITY', {threshold, autoThreshold})` decide when it sends: it is the client that transmits | The browser's noise suppression on the microphone, and the device's own level gate (`startVad`) at the chosen threshold | **built**, per device (Settings → Calls) |
| Server mute, deafen, move, disconnect | The client's own `GuildActions.setServerMute`, `setServerDeaf`, `setChannel` (null disconnects), as its member menu runs them, after `PermissionStore.can(MUTE_MEMBERS / DEAFEN_MEMBERS / MOVE_MEMBERS, channel)` | the same: it is the page's action, not the media's | **built** as `moderate` actions (voiceMute, voiceDeafen, move, disconnect), one click and a confirm each |
| Stage channels | Who speaks and who listens, and raised hands, are voice-state fields (`suppress`, `requestToSpeakTimestamp`); the topic is the stage instance's (`StageInstanceStore`). Raise or lower your hand, become a speaker when invited, move back to the audience: `PATCH /guilds/{g}/voice-states/@me`, the requests the client's stage module sends; a moderator's invite to speak and move to the audience: `PATCH /guilds/{g}/voice-states/{user}` | the same | **built** |
| Seeing camera and Go Live | `selfVideo` and `selfStream` on voice states | the same | **built**: shown on the call's people and in voice channels |
| Receiving camera video | The client's call view (opened once someone has video) asks for people's video; each remote video track on its own connection is put on one of the bridge's receive slots (see "Video") | Needs: identify with `video: true` and a `streams` list; codecs H264/VP8/VP9 with RTX in select protocol; the server's op 12 (each user's video SSRCs) and op 15 media sink wants to ask for a stream; a receive-only video section per wanted SSRC in the made-up answer; and DAVE decryption of video frames (libdave's Decryptor is codec-aware; the worker is told the audio codec only) | **built** in bridge mode; direct mode: design in "Video in direct mode" |
| Watching Go Live | The client's own watch (`STREAM_WATCH`, stream key `guild:<g>:<channel>:<user>` or `call:<channel>:<user>`) opens a second connection (context `stream`); its video track goes on a slot like a camera | A second voice-gateway session to the stream server (`STREAM_SERVER_UPDATE`'s endpoint and token, `server_id` = the stream's `rtc_server_id`), with its own DAVE group: the hook would intercept `STREAM_SERVER_UPDATE` the way it intercepts `VOICE_SERVER_UPDATE` | **built** in bridge mode (Watch on someone LIVE in the open dock) |
| Sending camera video, sharing a screen | The device's camera and screen come up the bridge and become the client's camera (`getUserMedia` with video, `setVideoEnabled`) and its Go Live (`getDisplayMedia`, its web Share Your Screen start); the client encodes again | op 12 with our own video SSRCs, simulcast encodings, DAVE encryption of video frames; Go Live a second session again | **built** in bridge mode (the dock's camera and screen buttons; a window or a tab is the browser's own choice in its picker) |
| Soundboard | Play: `POST /channels/{id}/send-soundboard-sound` with the sound's id (and its server, when not a default sound), as the client's soundboard sends it, from the sounds `SoundboardStore` has for this server and Discord's defaults, where `USE_SOUNDBOARD` allows. Hear: a sound is not in anyone's audio; every client plays it itself on `VOICE_CHANNEL_EFFECT_SEND`, so the hook plays it into the bridge's mix | Play the same way. Hear: the device would fetch the sound itself, which shows Discord the device's address: not done | **built** (play; heard in bridge mode only) |
| Voice channel effects (emoji bursts) | Shown: `VOICE_CHANNEL_EFFECT_SEND` with an emoji, in the call you are in | the same | **built** (shown); sending one is **not built**: its animation ids and Nitro-only kinds come from the client's own tables |
| Activities | An app in an iframe from the activity's own origin, with its own SDK talking to the client over postMessage | the same | **built**, as a picture: the account's own client runs the app and the page shows that part of its screen ([surfaces.md](surfaces.md)). Never run on the device, and one in a voice channel only once the client is in that call |
| Clips | A desktop-app feature (it records the last seconds of the call locally) | — | **not built**: not in the web client |
| Call sounds | Discord's own join, leave, mute, deafen, camera and stream sounds, played on the device (see "Sounds") | the same | **built** |
| Custom call sounds | The join sound someone with Nitro picked, played by each client (`CUSTOM_CALL_SOUNDS`) | — | **not built**: cosmetic, Nitro-only |

Whatever shows other people's behaviour beyond the call you are in (who is in voice elsewhere, who is streaming
there) stays behind the adversarial `voice` setting, as before. What happens in the call you are in (who speaks,
raised hands, sounds and effects played in it) is shown as Discord's own call view shows it.

### As built

Device → hub, on `/api/call` (protocol call.ts), each only where the account's adapter has the capability; the hub
checks the shape, turns hub identity ids into native ones and refuses the rest in words:

| Message | Capability | Does |
|---|---|---|
| `join` with `input` | `callInput` | the microphone's handling from the start (bridge: the account client's voice settings) |
| `{op: 'local', user, volume?, muted?}` | `callVolume` | one person's volume (0 to 200 %) or mute, for this account only |
| `{op: 'input', input}` | `callInput` | noise suppression on or off; sensitivity automatic or a level in dB |
| `{op: 'stage', action, user?}` | `stage` | `raiseHand`, `lowerHand`, `speak` (when invited, or with a rank), `listen`; a moderator's `invite` and `audience` for `user` (each only as the stage's `can` and `canOn` allow) |
| `{op: 'sounds'}` → `{t: 'sounds', sounds, reason?}` | `soundboard` | this server's sounds and Discord's defaults, as the client has them, where Use Soundboard allows |
| `{op: 'sound', sound, guild}` | `soundboard` | play one to everyone in the call |
| `{op: 'video', camera, screen, screenAudio?}` | `callVideo` | this device's camera and screen are on or off (bridge mode only) |
| `{op: 'watch', user, on}` | `watchStreams` | watch someone's Go Live, or stop (bridge mode only) |
| `{op: 'switch', mode, muted?, deafened?, input?}` | `calls` | carry the call the other way from now on ("Switching mid-call"); answered with a new `joined` |

The call's state adds, per person: `streaming`, `serverMuted`, `serverDeafened`, `volume` and `localMute` (the
client's own values, so the device and the client agree), `stage` (`speaker`, `audience`, `hand`, `invited`),
`stageRank` (`host`, `cohost` or `moderator`, where the adapter knows) and `askedAt` (ms epoch a hand went up, so
requests are answered oldest first); and for a stage:

```ts
stage: {
  topic: string | null;
  can?: ('raiseHand' | 'lowerHand' | 'speak' | 'listen')[]; // what this account may do now, for itself
  canOn?: ('invite' | 'audience')[];                         // what it may do to others (each where it fits their role)
  listeners?: number;                                        // how many listen in all, when only some are sent (a Space)
}
```

The device draws its buttons from `can` and `canOn` alone. An adapter that leaves them out gets them worked out from
your role and rank (`stageRights`, protocol call.ts): listening, Ask to speak, or Speak with a rank; hand up, Lower hand
(and Speak, with a rank); invited, Speak or Stay in the audience; speaking, Move to the audience; any rank invites and
moves others. An adapter from before `can` sent `moderator: boolean`; the hub reads that as `canOn` (`hubStage`,
calls.ts). `{t: 'effect', effect: {who, emoji?, sound?}}` is a sound or emoji someone
sent in the call. Server mute, deafen, move and disconnect are `moderate` actions (docs/moderation.md), offered from
the voice channel's About.

The web: the open call dock is a chunk of its own (`ui/CallPanel.tsx`): tap someone for their volume and mute for you,
a stage moderator's invite or move to the audience, and a server moderator's actions, each after a confirm; a stage's
topic, your role and Speak or Move to the audience at the top (your hand is a button on the dock's bar); the
soundboard below. Someone's Go Live shows as a LIVE tag there and on the voice channel's people (cameras show in the
video window, so the dock has no camera icon). Settings → Calls has this device's noise suppression and sensitivity,
its microphone and camera (with a six-second microphone test), and the call sounds on or off. The dock's mute button
has a ring that follows the microphone's level (from what WebRTC says it sends), so a silent microphone shows.

### Who is speaking

Every place that shows a call (the dock now; the call bar, a room and the video window as they come) reads the same
pieces, so none works these out again:

- **Held, so it doesn't blink** (`speakingHold`, `callmarks.ts`). Voice activity switches off between words. `call.ts`
  holds what the network says where it changes the call's people: each participant's `speaking` in `activeCall` is
  the held value, on at once and still on 250 ms after the last word; then the ring fades over 180 ms (CSS). Nothing
  else needs to remember a hold.
- **Who to feature** (`featuredPicker`, `call.ts` `featuredSpeaker`): the latest person to start talking, never you,
  kept at least 1.5 s before someone else (or nobody) takes it, and while they still talk someone else takes over only
  after a second of talking (`FEATURE_TAKE_MS`), so a quick "yeah" doesn't snatch it. The dock names
  them first in its "is talking" line; the call bar's face and the video window's Speaker use it.
- **The face** (`ui/CallAvatar.tsx`): `CallAvatar` draws only what it's given (id, name, picture, size, speaking,
  level, tone, badge): the picture in a fixed square box with the ring 4 px around it, so it's round at every size.
  `callMarks(call, person)` works those out for someone in the call you're in, or (with no call) for someone a voice
  channel lists, as the list's voice channels do. Its words ("Lev, speaking, muted") are what a screen reader hears.
- **One ring** (`.speak-ring`, `ui/Call.css`): a layer around its element, or inside its edge (`--ring-inset: inset`, as
  video tiles have it), with its distance, width, colour, corner and strength as CSS variables.
- **Its strength**: in direct mode each person has a receive slot of their own, so while someone speaks their ring's
  strength follows their level (read on the microphone meter's own tick, only while someone speaks; yours is your
  microphone's). Bridge mode gets one mixed stream, so it never shows a level per person: the ring is on or off.
- **One badge**, bottom right, the most important way someone differs from their role's default (`callBadge`): in a
  stage's audience, where muted is normal, a hand up and then an invitation; for a speaker, or anyone in a call without
  an audience, muted or deafened by a moderator (filled red), deafened, muted, then muted for you. It grows with the
  face (`badgeSize`, a third of it). No network badge: the call already names its network. The dock also keeps a ✋
  beside the name of someone asking to speak.
- **Muted but talking**, for you only: while you are muted, a copy of your microphone is listened to here (a Web Audio
  analyser, only while muted) against your sensitivity, or the automatic gate's −36 dB (`AUTO_GATE_DB`). After about
  half a second of talk (`talkGate`; gaps between words don't restart it) the mic button gets an amber ring and a
  small "You're muted" note anchored to it, which moves nothing else; three seconds of quiet clears it. A live region
  beside the button, always there, says it to a screen reader.
- **The buttons and the status line** (`callControls`, `callStatus` in `call.ts`; `ui/CallControls.tsx` draws them).
  Your role gets its buttons: a speaker, or anyone in a call without an audience, gets mute, deafen, camera and share
  where video goes, and Leave; on a stage the rest are what the stage lets you do (`stageCan`, from `can` and
  `canOn`): a hand to raise or lower, Speak, Move to the audience (Stay in the audience when invited). The audience
  never gets the microphone, a camera or a screen, and leaves quietly. The status line shows the pending step,
  Calling… or Ringing… for outgoing one-to-one Signal calls, the time
  (1:15:03 past the hour) or why it ended, with a clickable "The account is still muted: tap to try again" retry button
  (and the Mute button itself retrying unmute rather than toggling muted) when the account's own client stayed muted.
  Incoming soundboard sounds and emoji bursts (`CallEffects`) render in both the Main Call Page and the minimized dock.

### The room view

Every live audio thing is a room with roles: a call is a room where everyone speaks, a stage (a Discord stage, later an
X Space) one where a few speak and the rest listen. `web/src/room.ts` sorts a call's people into the room's zones by
role (`CallParticipant.stage`), with nothing network-specific in it, and `ui/CallRoom.tsx` (a chunk of its own, with Try
again when it could not load) draws them:

- the header: the network, the stage's topic, "N speakers · N listening" (the stage's `listeners` when it sends only
  some of them);
- Speakers: the call window's tiles ("The video window" below), moved into the room at its size: each speaker's
  camera, or their face (`CallAvatar`, ringed while speaking, its one badge), named by rank (Host, Co-host, Moderator)
  or Speaker, with a moderator's moves in a menu on each tile; 64 px faces while the window floats instead or is still
  loading;
- who asks to speak, oldest first (`askedAt`): for someone who may invite, "Asking to speak" with Invite on each; for
  others, "Hands up" by name. Above the audience at every width;
- Audience: 32 px faces, you first, then hands up, then the invited, then the rest; past 18, "+N more" opens everyone
  listening, searchable, people you know first (starred, then those you have a direct chat with), with Invite on each
  for a moderator; Esc or Done closes it;
- the buttons: the call's own (`CallControls`, by your role and what the stage lets you do), with "You're invited to
  speak" said in a status line above them.

A face with something you may do to them (a moderator's Invite to speak or Move to the audience) is a button that opens
a menu; otherwise it is a plain element. Joining a stage channel (the header's Join, where the account has `calls` and
`stage`) makes the room the conversation's page. On a wide pane the channel's chat (the real timeline and composer)
sits beside it; on a narrow pane (a container query on the pane, not the screen) a Room / Chat switch shows one of
them, and Room carries a count of the requests for someone who may invite (`roomRequests`, call.ts, for a call bar
too). A room with no chat has only the room. Opening a stage you are not in shows its chat, as before.

On a computer the room carries the controls while it is visible, and the dock takes them back on Chat. On a phone,
joining a stage opens it inside the Main Call Page (`CallRoom` embedded above the big bottom controls and **Leave
quietly**); pressing Back or the Chat button minimizes into the stage's text chat with the slim Call Bar at the top
(carrying Deafen and Raise hand/Speak, never Leave), and tapping the bar returns to the stage.

A stage is joined listening, without the microphone: the browser is not asked for one, and the call sends a silent
track. Speak asks for it (from the click) and goes ahead once it is open; being made a speaker opens it too. Going back
to the audience, by your own button or a moderator's move, closes it again (`takeMic`, `releaseMic`, call.ts; the
transports swap the track they send, `setMic`).

Direct mode's sensitivity is the device's own level gate: the level in dB is the microphone's loudness (RMS, dBFS);
"automatic" is the gate's own −36 dB. Discord's own slider is on its own scale, so the same number may not feel the
same in the two modes.

Not tested live: the client modules and requests named here are as read from its bundle, and the hook was run
against replicas of them (extractors/discord/test/hook-incall.test.ts in dither-accounts). In particular unknown:
whether a soundboard sound's link plays into the bridge's mix (it needs the CDN to allow it cross-origin; if not, the
device hears nothing of it and nothing else changes), and whether the client's per-person outputs keep the shape the
mix reads (if not, every track stays at full volume, as before).

### Video (bridge mode), as built

The bridge's peer connection has a fixed m-line for each kind of media (protocol `BRIDGE_MIDS`), offered by the device
up front, so turning a camera on or a remote video changing never renegotiates:

| mid | Direction (device) | Carries |
|---|---|---|
| 0 | sendrecv | the device's microphone up, the call's mix down |
| 1 | sendonly | the device's camera |
| 2 | sendonly | the device's screen, a window or a tab |
| 3 | sendonly | the screen's sound, when the browser shares one |
| 4–7 | recvonly | others' video: cameras, and the streams the device watches |

- **Sending.** The device `replaceTrack`s its camera (1280×720 at up to 30 fps, 1.5 Mbit/s) or screen (2.5 Mbit/s,
  content hint `detail`) into its m-line and sends `video`. The hook hands those tracks to the client: its
  `getUserMedia` with video answers with the device's camera (with a stand-in camera in `enumerateDevices` when the
  sandbox has none, or the client never asks), its `getDisplayMedia` with the device's screen; then the client's own
  camera setting (`setVideoEnabled`) and its web Go Live start (the module that picks the quality, calls
  `getDesktopSource` and starts the stream) send them as Discord's own client would. Off: `setVideoEnabled(false)`
  and the streaming module's stop. The browser's own "Stop sharing" ends it on the device too.
- **Receiving.** Once someone in the call has video (or the device watches a stream), the hook opens the call's
  channel in the client (an audio call never pays for drawing it): its call view is what asks the voice server for
  people's video. Each remote video track on the client's connections says whose it is (its stream id is
  `<user>-<ssrc>`), and the connection says what (context `default`: a camera, `stream`: a Go Live). The hook puts
  them on the slots, streams first, then cameras, keeping what plays where it is, and the state's `video` says whose is
  on which; a camera turned off or a stream no longer watched frees its slot.
- **On the device.** Video shows in one window ("The video window" below): others' cameras and streams with their
  names, and what it sends (its own camera mirrored). A click shows a tile big. Someone LIVE has Watch in the open dock.
  The dock's camera and screen buttons show where the account can (`callVideo`), in a direct call too, where a press
  switches it to bridge mode first ("Switching mid-call"); screen sharing only where the browser has `getDisplayMedia`
  (not phones).
- **Cost.** The sandbox decodes and encodes each video again (measured above). Discord's own clients send H.264; the
  bridge sends the device VP8.

### The video window

The call is one window of tiles (`ui/CallWindow.tsx`, a chunk of its own loaded once the call has video or a room is on
the page; the layout itself is `src/callLayout.ts`, pure and unit-tested). A tile is a person, not a video: everyone in
the call (on a stage, its speakers), drawn as their camera when it is on and otherwise as their face (`CallAvatar`, with
the same speaking ring and badge), and a tile for each screen being shared. A camera's ring is drawn inside its edge
(`.call-video.speak-ring`); its badge sits in the caption. Your own tile and your own screen are yours (`mine`), so
neither is ever the big tile by itself.

It has no title bar. Its buttons sit at its top right, shown on hover (always on a touch screen): Switch camera (when
your camera is on and the device has more than one, flipping between front and rear without tearing down the window;
front and desktop cameras mirror your self-view, rear cameras do not), Move (a grip that
takes the arrow keys), Full screen (falling back to a page full-screen layer in Android WebView, where native full
screen shows nothing), and the layout menu, which opens upward when there is no room below it. The menu
has three rows of radios (one tab stop a row, the arrow keys move through it):

- **Arrange**: Auto, Grid (everyone the same size, each between 4:3 and 16:9, in the columns that make them largest,
  the grid in the middle; `tileIn`) or Speaker (one fills the
  window, the rest in a strip below). Speaker's big tile is someone else's shared screen, else whom the call features
  (`featuredSpeaker`, call.ts: the latest to start talking, never you, kept at least 1.5 s, and while they still talk
  someone else takes over only after a second of talking), else the one it showed last, else the first that isn't
  yours. Auto is Grid, or Speaker while someone shares a screen, and on a phone.
- **Your camera**: your tile like the others, a small inset in a corner (drag it; it settles in the nearest corner), or
  hidden. Auto puts you in a corner in a call of two, else among the tiles; Grid picked yourself puts you among them
  too, so with two people it is the two side by side. When it is the only tile, it is shown whatever the choice. In a window narrower than a phone's (420 px of
  tiles), with a shared screen big, the inset joins the strip instead of covering the screen.
- **Place**: Floating over the app (it first opens at the top right under the page's header, over older messages and
  clear of the newest ones and the message box; drag it anywhere on it, its move button included; resize from its lower right corner, or by the
  arrow keys on that corner; it stays on screen and never covers the call bar), Above chat, or Fill. While the Main Call
  Page is open, the video window fills its stage slot (`CallPageSlot`, hiding the Place radio row). Once minimized,
  Above chat and Fill apply on the call's own chat only: there the page has a slot under its header (`ui/CallSlot.tsx`),
  and the window moves into it, animating from where it was. Above chat is a strip in the chat's flow, the header and
  its buttons above it and the messages below, with a divider at its foot (a separator in the tab order that takes the
  arrow keys) for its height. Fill is the whole page under the header. On a desktop stage the room is the window at full
  size: Above chat, Fill and Auto put it in the room's speakers zone. On any other page (another chat, Settings) the
  window steps down: to the floating window on a computer, to the slim call bar on a phone. Dragging the floating window
  to the top of the call's chat docks it; dragging a docked or filling window down floats it.

A click on a tile (or Enter on it) shows it big, as Speaker, and another puts it back; the tile is marked with a pin
and its name says "shown big". That is never kept as a choice: Arrange stays what you picked. F on a tile, or the
Full screen button, puts the whole window full screen, with its captions, your inset and the call's buttons. A resize
or a divider drag ends with the height that fits the tiles with no bars around them (of the heights that do, the
nearest). No picture is ever cropped: a tile is between 4:3 and 16:9, so a camera shown whole leaves at most a thin
bar. A tile in Speaker's strip has a smaller name.

On a phone, video fills the Main Call Page while it is open. Minimizing onto the call's chat docks the video under the
header in the Speaker layout with you in the corner, beneath the slim call bar. In full screen, the window itself
carries the call controls.

Every change moves the same tile elements to their new places with a transition, so a switch morphs rather than
redraws. The choices are kept on the device (`dither-chat:call-window` in localStorage, with the floating window's
place and size and the docked height); each is absent until you pick it, and Auto takes it out again.

`scripts/verify-call-phone.ts` runs in CI on a demo hub against `/demo/callroom.html` with two fake cameras at phone
width. It checks the full-screen incoming ring, answering straight into the Main Call Page (with big circular bottom
controls and a bottom End call button while incoming audio starts ahead of mic permission), camera video + camera flip +
page full-screen fallback inside the Main Call Page, People drawer Back stacking, Back minimizing to the slim Call Bar
(without Leave), opening the caller's DM onto text chat (`PersonChat`) with docked video, layout menu (Grid/Tile/Fill
and back), inset drag without swipe-back, `#/people/<id>` and sibling routes, returning via the slim bar, and opening a
Discord voice channel's lobby preview (`VoiceLobby`) and joining into the voice Main Call Page.
`scripts/manual/verify-call-window.ts` checks the desktop and phone layouts more broadly: tiles as people, the menu and its keys, each arrangement and
camera choice moving the tiles, showing a tile big by click and by Enter without keeping it, full screen, moving,
resizing (by pointer and keys), the menu opening upward, docking into the chat's slot under the header, the divider,
another chat floating it, Fill, floating again, the choices kept, a call ending mid-drag, and a phone (docked video, the slim bar on every page, tapping to reopen the Main Call Page). `--shots <dir>` saves screenshots of each. `scripts/manual/verify-stage-demo.ts`
checks the room's speakers as the window's tiles.

### Sounds

The device plays the sounds a call makes, named as Discord names its own (protocol `CALL_SOUNDS`): `user_join` when the
account is in (its client's voice connection is up) and when someone joins, `user_leave`, `disconnect` on leaving,
`mute`/`unmute`, `deafen`/`undeafen`, `camera_on`/`camera_off`, `stream_started` (yours, or someone going live) and
`stream_ended`. A burst of the same news plays once (`callsounds.ts`). They play through the call's own AudioContext,
on this device only.

The recordings are Discord's own: `scripts/dave/update.ts` copies them from the public web client next to libdave
(`scripts/dave/sounds.ts`: the client's sound table is a webpack context module keyed `./user_join.mp3` and so on, each
entry a module exporting the file's URL; found by that anchor, never by module ids), into `DITHER_DAVE_DIR/sounds`.
The hub serves them at `/voice/sounds/<name>.mp3` and lists them at `/api/voice/sounds`; never commit them. A hub
without them, and every demo hub, plays short chimes of the device's own instead. Settings → Calls turns them off.

### Video in direct mode: what it would take

Nothing of this is built: video goes through bridge mode, and a direct call switches to it for video ("Switching
mid-call").

**Direct mode, receiving.** `voice/discord.ts` would need, in order:

1. Identify (op 0) with `video: true` and a `streams` list (`[{type: 'video', rid: '100', quality: 100}]`).
2. Select protocol (op 1) with video codecs (H264, VP8, VP9, AV1 as the browser offers them, each with its RTX
   payload type) beside Opus.
3. Read op 12 from the server (each user's `video_ssrc`, `rtx_ssrc` and streams) and give each a receive-only video
   section in the answer it makes up, as audio slots are given now.
4. Ask for the video with op 15 media sink wants (`{<ssrc>: 100}`; today it sends `{any: 100}` for audio).
5. DAVE: tell the worker each video SSRC's codec, so libdave's decryptor leaves the codec's unencrypted ranges (H264
   NAL headers) alone; today it is told the audio codec only. The smoke test in `scripts/dave/update.ts` would need a
   video round trip.
6. Go Live: a second voice-gateway session to `STREAM_SERVER_UPDATE`'s endpoint, with `server_id` the stream's
   `rtc_server_id` and a DAVE group of its own; the hook would swallow `STREAM_SERVER_UPDATE` as it swallows
   `VOICE_SERVER_UPDATE` today, and hand the device the endpoint and token.

The test accounts in the call lab are a real voice server to check it against; the bridge carries video in the
meantime.

**Direct mode, sending a camera or a screen.** Op 12 with our own video SSRCs and simulcast encodings, DAVE encryption
of video frames, and for Go Live the second session again.
