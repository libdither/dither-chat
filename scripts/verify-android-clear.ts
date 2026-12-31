/**
 * Notification clear-vs-show races in the Android app (docs/notifications.md, "Read elsewhere, gone here"), end to end
 * on an emulator against a local gate server + demo hub:
 *   1. FIFO clear-during-render race: a message push starts fetching its avatar from the hub (held at a gate); while
 *      its background thread is in flight, a `{ clear, upTo }` push arrives synchronously; the avatar then completes —
 *      the notification must NOT appear and the app must report `suppressed` (not `shown`);
 *   2. Out-of-order delivery: a `{ clear, upTo }` push arrives BEFORE the message push for `ts <= upTo` — the late
 *      message push must be suppressed, and `dither-shade` must not appear;
 *   3. Partial clear, newer messages, and `keep`: with `clearedUpTo == T`, a push with lines `[T, T+1000]` shows only
 *      the newer message, a `keep: true` reminder still shows, and a fresh message at `T+2000` shows and clears cleanly
 *      (taking `dither-shade` with it);
 *   4. Process restart persistence: `{ clear, upTo }` survives `am force-stop`, suppressing a late message push for
 *      `ts <= upTo` delivered after the process restarts;
 *   5. Unconditional local clear (`upTo = null`, e.g. opening the chat locally while a push is fetching its avatar):
 *      suppresses the in-flight push without blocking a newer push that arrives afterwards;
 *   6. List row (`tier: 'digest'`) clear-during-render race: suppressed without posting `list:<conv>` or `dither-list`;
 *   7. Catch-up tidy on app open: a stale notification already sitting in Android's shade for a chat that is read on
 *      the hub clears automatically when the app opens and catches up (while an unread chat's notification stays);
 *   8. No crash or ANR of the app in logcat.
 *
 *   bun run web:build && (cd apps/android && ./gradlew :app:assembleDebug)
 *   bun scripts/verify-android-clear.ts [--serial emulator-5584] [--apk <path>] [--skip-tidy]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { androidDevice } from './android-device.ts';

const REPO = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const opt = (name: string, d?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : d;
};
const flag = (name: string) => args.includes(`--${name}`);
const serial = opt('serial', process.env.ANDROID_SERIAL ?? 'emulator-5584')!;
const apk = opt('apk', 'apps/android/app/build/outputs/apk/debug/app-debug.apk')!;
const PKG = opt('package', 'org.libdither.chat.verify')!;
const skipTidy = flag('skip-tidy');

const t0 = performance.now();
const at = () => `+${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(7);
let failed = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${at()} ${what}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
  return !!ok;
};

// Minimal valid 1x1 PNG bytes for deterministic avatar responses.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

interface OutcomeEvent {
  id: string;
  device?: string;
  event: string;
  at: number;
}

const outcomes: OutcomeEvent[] = [];
type Gate = { promise: Promise<void>; resolve: () => void };
function makeGate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const avatarGates = new Map<string, { requested: Gate; release: Gate }>();

function gateAvatar(path: string) {
  const requested = makeGate();
  const release = makeGate();
  avatarGates.set(path, { requested, release });
  return { requested: requested.promise, release: () => release.resolve() };
}

// Local mock hub server for deterministic push/clear race scenarios (1-6).
const gateServer = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api/activity/notifications' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { events?: OutcomeEvent[] } | null;
      if (Array.isArray(body?.events)) outcomes.push(...body.events);
      return Response.json({ applied: body?.events?.length ?? 0, enabled: true });
    }
    if (url.pathname === '/api/messages/msg_race_partial_2/context' && url.searchParams.get('preview') === '1') {
      return Response.json({ preview: true, hasNewer: false, messages: [
        { id: 'msg_race_partial_2', conversationId: 'cnv_race_partial', kind: 'text' },
      ] });
    }
    const gate = avatarGates.get(url.pathname);
    if (gate) {
      gate.requested.resolve();
      await gate.release.promise;
      return new Response(TINY_PNG, { headers: { 'content-type': 'image/png' } });
    }
    return new Response('not found', { status: 404 });
  },
});

const gateUrl = `http://127.0.0.1:${gateServer.port}`;
const phone = androidDevice({ serial, pkg: PKG, hub: gateUrl });
const { adb, sh, deaths, waitFor, notification } = phone;

const push = (d: unknown, extraArgs: string[] = []) => {
  const out = sh(
    `am broadcast --include-stopped-packages -a org.libdither.chat.DEBUG_PUSH -n ${PKG}/org.libdither.chat.DebugPushReceiver --es b64 ${Buffer.from(JSON.stringify(d)).toString('base64')} ${extraArgs.join(' ')}`,
  );
  if (!/Broadcast completed/.test(out)) throw new Error(`the push was not delivered: ${out.trim()}`);
};

const waitOutcome = async (nid: string, events: string[], ms = 10_000): Promise<OutcomeEvent | null> => {
  let found: OutcomeEvent | null = null;
  await waitFor(() => {
    found = outcomes.find((e) => e.id === nid && events.includes(e.event)) ?? null;
    return !!found;
  }, ms);
  return found;
};

/** Lines shown in dumpsys for this notification's MessagingStyle (or empty). */
const notifText = (tag: string): string => {
  const all = sh('dumpsys notification --noredact');
  const head = all.split('\n').findIndex((l) => l.includes('NotificationRecord(') && l.includes(`pkg=${PKG} `) && l.includes(` tag=${tag} `));
  if (head < 0) return '';
  const lines = all.split('\n').slice(head);
  const end = lines.findIndex((l, i) => i > 0 && l.includes('NotificationRecord('));
  return lines.slice(0, end < 0 ? undefined : end).join('\n');
};

try {
  adb('install', '-r', apk);
  adb('logcat', '-c');
  sh(`am force-stop ${PKG}`);
  sh(`pm clear ${PKG} >/dev/null`);
  sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
  adb('reverse', `tcp:${gateServer.port}`, `tcp:${gateServer.port}`);

  // Point the app at the gate server without launching MainActivity (background push path).
  const baseTs = Date.now() - 2_000;

  // 1. FIFO clear-during-render race: Push #1 starts fetching avatar -> Push #2 clears -> avatar returns.
  {
    const conv = 'cnv_race_fifo';
    const nid = 'nid_race_fifo';
    const avatar = '/media/race-fifo-avatar';
    const gate = gateAvatar(avatar);
    push(
      {
        title: 'Ada',
        body: 'ping during race',
        conversationId: conv,
        messageId: 'msg_race_fifo',
        tier: 'quiet',
        alert: false,
        nid,
        device: 'sub_emu',
        icon: avatar,
        conv: { title: 'Ada', shape: 'direct', icon: avatar },
        sender: { name: 'Ada', key: 'ada', icon: avatar },
        lines: [{ author: 'Ada', key: 'ada', body: 'ping during race', ts: baseTs }],
        icons: { ada: avatar },
      },
      ['--es', 'hub', gateUrl],
    );
    await Promise.race([
      gate.requested,
      Bun.sleep(10_000).then(() => {
        throw new Error('avatar request never reached gate server');
      }),
    ]);
    // Push #1 is paused inside Looks.pictures(); deliver Push #2 (clear) in FIFO order.
    push({ clear: conv, upTo: baseTs, device: 'sub_emu' });
    gate.release();
    const out = await waitOutcome(nid, ['shown', 'suppressed']);
    check(out?.event === 'suppressed', '1. FIFO clear during render suppresses notification', { out, notif: notification(conv) });
    check(!notification(conv), '1b. no notification posted for cleared chat', notification(conv));
    check(!notification('dither-shade'), '1c. no orphaned dither-shade summary', notification('dither-shade'));
  }

  // 2. Out-of-order delivery: clear arrives BEFORE message push.
  {
    const conv = 'cnv_race_ooo';
    const nid = 'nid_race_ooo';
    push({ clear: conv, upTo: baseTs, device: 'sub_emu' });
    push({
      title: 'Bo',
      body: 'arrived after clear',
      conversationId: conv,
      messageId: 'msg_race_ooo',
      tier: 'quiet',
      alert: false,
      nid,
      device: 'sub_emu',
      conv: { title: 'Bo', shape: 'direct' },
      sender: { name: 'Bo', key: 'bo' },
      lines: [{ author: 'Bo', key: 'bo', body: 'arrived after clear', ts: baseTs }],
      icons: {},
    });
    const out = await waitOutcome(nid, ['shown', 'suppressed']);
    check(out?.event === 'suppressed', '2. out-of-order clear before message suppresses notification', out);
    check(!notification(conv), '2b. no notification posted after earlier clear', notification(conv));
  }

  // 3. Partial clear, keep=true reminder, and newer message after clear.
  {
    const conv = 'cnv_race_partial';
    push({ clear: conv, upTo: baseTs, device: 'sub_emu' });
    // Push with one read line (baseTs) and one newer unread line (baseTs + 1000).
    push({
      title: 'Cy',
      body: 'second line',
      conversationId: conv,
      messageId: 'msg_race_partial_2',
      canReply: true,
      tier: 'quiet',
      alert: false,
      nid: 'nid_race_partial',
      device: 'sub_emu',
      conv: { title: 'Cy', shape: 'direct' },
      sender: { name: 'Cy', key: 'cy' },
      lines: [
        { author: 'Cy', key: 'cy', body: 'older read line', ts: baseTs },
        { author: 'Cy', key: 'cy', body: 'newer unread line', ts: baseTs + 1000 },
      ],
      icons: {},
    });
    const out = await waitOutcome('nid_race_partial', ['shown', 'suppressed']);
    check(out?.event === 'shown', '3a. push with a line newer than clearedUpTo still shows', out);
    const dump = notifText(conv);
    check(dump.includes('newer unread line') && !dump.includes('older read line'), '3b. only lines newer than clearedUpTo remain');

    const cached = () => sh(`run-as ${PKG} cat files/arrived.json 2>/dev/null || true`).includes('p:cnv_race_partial');
    check(await waitFor(cached, 10_000), 'the background push kept its matching text window');
    const update = (ts: number, text: string) => push({
      refreshOf: baseTs + 1000, ts, conversationId: conv, messageId: 'msg_race_follow', alert: false,
      lines: [{ author: 'Cy', key: 'cy', body: 'newer unread line', ts: baseTs + 1000 }, { author: 'Cy', key: 'cy', body: text, ts }],
    });
    update(baseTs + 1500, 'fresh follow-up');
    check(await waitFor(() => notifText(conv).includes('fresh follow-up'), 10_000), 'a refresh updates the active conversation');
    check(notification(conv)?.actions.includes('Reply'), 'the updated row still offers Reply');
    update(baseTs + 1400, 'delayed update');
    push({ clear: conv, upTo: baseTs + 1400, device: 'sub_emu' });
    check(await waitFor(() => {
      const text = notifText(conv);
      return text.includes('fresh follow-up') && !text.includes('newer unread line');
    }, 10_000), 'a delayed refresh and partial read preserve only the newest line');
    push({ clear: conv, upTo: baseTs + 1500, device: 'sub_emu' });
    check(await waitFor(() => !notification(conv) && !notification('dither-shade'), 5_000), '3c. clearing the newer line removes notification and shade summary');

    // A keep=true reminder is never suppressed by clearedUpTo.
    push({
      title: 'Reminder',
      body: 'kept reminder',
      conversationId: conv,
      tier: 'push',
      alert: false,
      keep: true,
      nid: 'nid_race_keep',
      device: 'sub_emu',
      conv: { title: 'Cy', shape: 'direct' },
      sender: { name: 'Cy', key: 'cy' },
      lines: [{ author: 'Cy', key: 'cy', body: 'kept reminder', ts: baseTs }],
      icons: {},
    });
    const keepOut = await waitOutcome('nid_race_keep', ['shown', 'suppressed']);
    check(keepOut?.event === 'shown' && !!notification(conv), '3d. keep=true reminder is not suppressed by earlier clear', keepOut);
    // Clean up kept reminder via debug cancel.
    sh(`am broadcast -a org.libdither.chat.DEBUG_PUSH -n ${PKG}/org.libdither.chat.DebugPushReceiver --es cancel ${conv} >/dev/null`);
    await waitFor(() => !notification(conv), 5_000);
  }

  // 4. Process death / restart persistence: clearedUpTo survives am force-stop.
  {
    const conv = 'cnv_race_persist';
    const nid = 'nid_race_persist';
    push({ clear: conv, upTo: baseTs, device: 'sub_emu' });
    sh(`am force-stop ${PKG}`);
    push({
      title: 'Dee',
      body: 'late after restart',
      conversationId: conv,
      messageId: 'msg_race_persist',
      tier: 'quiet',
      alert: false,
      nid,
      device: 'sub_emu',
      conv: { title: 'Dee', shape: 'direct' },
      sender: { name: 'Dee', key: 'dee' },
      lines: [{ author: 'Dee', key: 'dee', body: 'late after restart', ts: baseTs }],
      icons: {},
    });
    const out = await waitOutcome(nid, ['shown', 'suppressed']);
    check(out?.event === 'suppressed' && !notification(conv), '4. clearedUpTo survives process restart', out);
  }

  // 5. Unconditional clear (upTo omitted) during render suppresses in-flight push without blocking future pushes.
  {
    const conv = 'cnv_race_uncond';
    const nid1 = 'nid_race_uncond_1';
    const nid2 = 'nid_race_uncond_2';
    const avatar = '/media/race-uncond-avatar';
    const gate = gateAvatar(avatar);
    push({
      title: 'Eli',
      body: 'in-flight before local clear',
      conversationId: conv,
      messageId: 'msg_race_uncond_1',
      tier: 'quiet',
      alert: false,
      nid: nid1,
      device: 'sub_emu',
      icon: avatar,
      conv: { title: 'Eli', shape: 'direct', icon: avatar },
      sender: { name: 'Eli', key: 'eli', icon: avatar },
      lines: [{ author: 'Eli', key: 'eli', body: 'in-flight before local clear', ts: baseTs + 5000 }],
      icons: { eli: avatar },
    });
    await Promise.race([
      gate.requested,
      Bun.sleep(10_000).then(() => {
        throw new Error('uncond avatar request never reached gate server');
      }),
    ]);
    // Clear without upTo (as local read does).
    push({ clear: conv, device: 'sub_emu' });
    gate.release();
    const out1 = await waitOutcome(nid1, ['shown', 'suppressed']);
    check(out1?.event === 'suppressed' && !notification(conv), '5a. unconditional clear during render suppresses in-flight push', out1);

    // A later message push arriving after the unconditional clear must still show.
    push({
      title: 'Eli',
      body: 'after local clear',
      conversationId: conv,
      messageId: 'msg_race_uncond_2',
      tier: 'quiet',
      alert: false,
      nid: nid2,
      device: 'sub_emu',
      conv: { title: 'Eli', shape: 'direct' },
      sender: { name: 'Eli', key: 'eli' },
      lines: [{ author: 'Eli', key: 'eli', body: 'after local clear', ts: baseTs + 6000 }],
      icons: {},
    });
    const out2 = await waitOutcome(nid2, ['shown', 'suppressed']);
    check(out2?.event === 'shown' && !!notification(conv), '5b. message arriving after unconditional clear still shows', out2);
    push({ clear: conv, upTo: baseTs + 6000, device: 'sub_emu' });
    await waitFor(() => !notification(conv), 5_000);
  }

  // 6. List row (tier: 'digest') clear-during-render race.
  {
    const conv = 'cnv_race_list';
    const nid = 'nid_race_list';
    const avatar = '/media/race-list-avatar';
    const gate = gateAvatar(avatar);
    push({
      title: 'Club',
      body: 'list row during race',
      conversationId: conv,
      messageId: 'msg_race_list',
      tier: 'digest',
      importance: 0.7,
      nid,
      device: 'sub_emu',
      icon: avatar,
      conv: { title: 'Club', shape: 'group', icon: avatar },
      sender: { name: 'Fay', key: 'fay', icon: avatar },
      lines: [{ author: 'Fay', key: 'fay', body: 'list row during race', ts: baseTs }],
      icons: { fay: avatar },
    });
    await Promise.race([
      gate.requested,
      Bun.sleep(10_000).then(() => {
        throw new Error('list avatar request never reached gate server');
      }),
    ]);
    push({ clear: conv, upTo: baseTs, device: 'sub_emu' });
    gate.release();
    const out = await waitOutcome(nid, ['shown', 'suppressed']);
    check(out?.event === 'suppressed' && !notification(`list:${conv}`) && !notification('dither-list'), '6. list row clear during render suppresses row and summary', out);
  }

  // 7. Catch-up tidy on app open: stale notification for a chat read on the hub clears when the app opens.
  if (!skipTidy) {
    const data = mkdtempSync(join(tmpdir(), 'dither-android-clear-hub-'));
    const port = await new Promise<number>((done) => {
      const s = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
      const p = s.port;
      s.stop(true);
      done(p);
    });
    const hubUrl = `http://127.0.0.1:${port}`;
    const web = process.env.DITHER_WEB_DIST ? ['--web', process.env.DITHER_WEB_DIST] : [];
    const hub = Bun.spawn(['bun', 'packages/hub/src/main.ts', '--demo', '--data', data, '--port', String(port), '--host', '127.0.0.1', ...web], {
      cwd: REPO,
      env: { ...process.env, DITHER_CALENDAR_URL: 'off', DITHER_DEMO_CHATTER: '0' },
      stdout: 'ignore',
      stderr: 'inherit',
    });
    const hubPhone = androidDevice({ serial, pkg: PKG, hub: hubUrl });
    try {
      const end = Date.now() + 60_000;
      while (!(await fetch(`${hubUrl}/api/health`).then((r) => r.ok, () => false))) {
        if (Date.now() > end) throw new Error('the demo hub did not answer in 60 s');
        await Bun.sleep(200);
      }
      const boot = (await (await fetch(`${hubUrl}/api/bootstrap`)).json()) as { conversations: P.ConversationView[] };
      const readConv = boot.conversations.find((c) => c.shape === 'direct' && c.lastMessageAt);
      const unreadConv = boot.conversations.find((c) => c.id !== readConv?.id && c.vantages.some((v) => v.unread > 0) && c.lastMessageAt);
      if (!readConv || !unreadConv) throw new Error('demo world lacks read/unread test conversations');
      const readAt = Date.now();
      await fetch(`${hubUrl}/api/conversations/${readConv.id}/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: hubUrl },
        body: JSON.stringify({ upToTs: readAt }),
      });

      // Clear app state and point at demo hub with app closed; post one stale (read) and one unread notification.
      sh(`am force-stop ${PKG}`);
      sh(`pm clear ${PKG} >/dev/null`);
      sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`);
      adb('reverse', `tcp:${port}`, `tcp:${port}`);
      const staleTs = readAt - 5_000;
      const unreadTs = unreadConv.lastMessageAt!;
      push(
        {
          title: readConv.name ?? 'Read Chat',
          body: 'stale read message',
          conversationId: readConv.id,
          messageId: 'msg_tidy_read',
          tier: 'quiet',
          alert: false,
          conv: { title: readConv.name ?? 'Read Chat', shape: 'direct' },
          sender: { name: 'Peer', key: 'peer1' },
          lines: [{ author: 'Peer', key: 'peer1', body: 'stale read message', ts: staleTs }],
          icons: {},
        },
        ['--es', 'hub', hubUrl],
      );
      push({
        title: unreadConv.name ?? 'Unread Chat',
        body: 'still unread message',
        conversationId: unreadConv.id,
        messageId: 'msg_tidy_unread',
        tier: 'quiet',
        alert: false,
        conv: { title: unreadConv.name ?? 'Unread Chat', shape: 'direct' },
        sender: { name: 'Peer', key: 'peer2' },
        lines: [{ author: 'Peer', key: 'peer2', body: 'still unread message', ts: unreadTs }],
        icons: {},
      });
      check(await waitFor(() => !!notification(readConv.id) && !!notification(unreadConv.id), 10_000), '7a. both stale and unread notifications are up before opening the app');

      // Open the app on the inbox (NOT into readConv): catch-up should tidy readConv while keeping unreadConv.
      sh(`am start -W -n ${PKG}/org.libdither.chat.MainActivity >/dev/null`);
      await hubPhone.attach();
      check(await hubPhone.until(`performance.getEntriesByName('dither:fresh').length > 0`, 60_000), '7b. app opens and catches up with the hub');
      check(await waitFor(() => !notification(readConv.id), 15_000), '7c. catch-up tidies the stale notification for the read chat', notification(readConv.id));
      check(!!notification(unreadConv.id), '7d. catch-up leaves the unread chat notification alone', notification(unreadConv.id));
    } finally {
      try {
        adb('reverse', '--remove', `tcp:${port}`);
        if (hubPhone.cdpPort) adb('forward', '--remove', `tcp:${hubPhone.cdpPort}`);
      } catch {}
      hub.kill('SIGKILL');
      await hub.exited;
      rmSync(data, { recursive: true, force: true });
    }
  }

  // 8. Nothing died.
  const dead = deaths();
  check(dead.length === 0, '8. no crash or ANR of the app in logcat', dead.slice(0, 3));
} catch (e) {
  check(false, e instanceof Error ? e.message : String(e));
} finally {
  try {
    sh(`am force-stop ${PKG}`);
    sh(`pm clear ${PKG} >/dev/null`);
    adb('reverse', '--remove', `tcp:${gateServer.port}`);
  } catch {}
  gateServer.stop(true);
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
