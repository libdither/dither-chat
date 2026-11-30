/**
 * Servers beyond their channels through the hub (servers.ts, docs/servers.md), against the demo world's adapters run in
 * process: scheduled events kept as an account says them, saying Interested, the calendar's feed, leaving (refused
 * where you own it), a server's rules and onboarding answered step by step, your nickname, and invite links with limits.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { DISCORD_INVITE_OPTIONS, gateAnswerProblem, NETWORK_SPACE_CAP, parseAdd } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Abouts } from '../src/about.ts';
import { Adding } from '../src/add.ts';
import { createDemoAccounts, DEMO_PIXEL_GUILD, demoFactory } from '../src/demo.ts';
import { mediaSigner } from '../src/server.ts';
import { Servers, ServersError } from '../src/servers.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-servers-'));
let store: Store;
let servers: Servers;
let abouts: Abouts;
let adding: Adding;
const adapters = new Map<string, { command: (c: P.AdapterCommand) => void }>();
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const sent: { account: string; cmd: { t: string } }[] = [];
const notes: string[] = [];
const MAIN = 'acc_demo-discord-main';
const ALT = 'acc_demo-discord-alt';

const space = (name: string) => {
  const r = store.one<{ id: string }>(`SELECT id FROM space WHERE network = 'discord' AND name = ?`, name);
  if (!r) throw new Error(`no space ${name}`);
  return r.id;
};
const reject = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ServersError;
  }
  throw new Error('it went through');
};

const deps = {
  get store() {
    return store;
  },
  online: () => true,
  command: <T>(account: string, cmd: any) => {
    sent.push({ account, cmd });
    return new Promise<T>((resolve, rej) => {
      const id = crypto.randomUUID();
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject: rej });
      adapters.get(account)!.command({ ...cmd, id });
    });
  },
  pickAccount: (c: string, requested?: string) => {
    const vs = store.vantageAccounts('conversation', c);
    return requested && vs.includes(requested) ? requested : (vs[0] ?? null);
  },
};

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  store.db.transaction(() => {
    for (const acc of createDemoAccounts(store)) {
      const adir = join(dir, acc.id);
      mkdirSync(adir, { recursive: true });
      const a = demoFactory(acc, adir)!;
      adapters.set(acc.id, a);
      a.start((ev) => {
        if (ev.t === 'reply') {
          const p = pending.get(ev.id);
          pending.delete(ev.id);
          if (ev.ok) p?.resolve(ev.result);
          else p?.reject(new Error(ev.error));
          return;
        }
        store.ingest(store.account(acc.id)!, ev);
      });
    }
  })();
  store.flush();
  abouts = new Abouts({ ...deps });
  adding = new Adding({ ...deps, note: (_a, line) => notes.push(line), flush: () => {}, liveView: () => false });
  servers = new Servers({ ...deps, note: (_a, line) => notes.push(line), aboutView: (k, i, n, a, ab) => abouts.view(k, i, n, a, ab, Date.now(), undefined, true) });
});

afterAll(() => {
  for (const a of adapters.values()) (a as unknown as { stop(): void }).stop();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('scheduled events', () => {
  test('kept as the account said them at start, soonest first, with the place, the counts and your answer', async () => {
    const v = await servers.events(space('libdither'), MAIN);
    expect(v.canRsvp).toBe(true);
    expect(v.events.map((e) => e.name)).toEqual(['Dither sync', 'Meetup at the lab']);
    const sync = v.events[0];
    expect(sync.place).toEqual({ kind: 'voice', conversationId: expect.stringMatching(/^cnv_/) });
    expect(sync).toMatchObject({ interested: 6, youInterested: true, status: 'scheduled', network: 'discord' });
    expect(sync.url).toBe(`https://discord.com/events/${store.nativeOf('space', space('libdither'))!.nativeId}/evt-dither-sync`);
    expect(v.events[1].place).toEqual({ kind: 'external', location: 'Hackerspace, 2nd floor' });
  });

  test('fresh asks the network again; a repeating one keeps its rule and its called-off occurrence', async () => {
    const before = sent.length;
    const v = await servers.events(space('Rust Programming Language'), MAIN, true);
    expect(sent.slice(before).map((s) => s.cmd.t)).toEqual(['scheduledEvents']);
    const office = v.events.find((e) => e.name === 'Rust office hours')!;
    expect(office.rrule).toBe('FREQ=WEEKLY;INTERVAL=1;BYDAY=TU');
    expect(office.exceptions).toEqual([expect.objectContaining({ cancelled: true })]);
  });

  test('Interested and back: through the account, the count follows, and a line in its log', async () => {
    const id = space('Rust Programming Language');
    const office = (await servers.events(id, MAIN)).events.find((e) => e.name === 'Rust office hours')!;
    const on = await servers.rsvp(id, office.id, { interested: true });
    expect(on).toMatchObject({ youInterested: true, interested: 215 });
    expect((await servers.events(id, MAIN)).events.find((e) => e.id === office.id)!.youInterested).toBe(true);
    const off = await servers.rsvp(id, office.id, { interested: false });
    expect(off).toMatchObject({ youInterested: false, interested: 214 });
    expect(notes.at(-1)).toBe('[event] no longer interested in Rust office hours');
  });

  test('one occurrence of a repeating event, and refusals before anything is asked', async () => {
    const id = space('Rust Programming Language');
    const office = (await servers.events(id, MAIN)).events.find((e) => e.name === 'Rust office hours')!;
    const one = await servers.rsvp(id, office.id, { interested: true, occurrence: 'ex-rust-office-2' });
    expect(one.exceptions.find((x) => x.nativeId === 'ex-rust-office-2')?.youInterested).toBe(true);
    expect((await reject(servers.rsvp(id, office.id, { interested: 'yes' }))).status).toBe(400);
    expect((await reject(servers.rsvp(id, hubId('evt', 'discord', 'nope'), { interested: true }))).status).toBe(404);
    const sync = (await servers.events(space('libdither'), MAIN)).events[0];
    expect((await reject(servers.rsvp(space('libdither'), sync.id, { interested: true, occurrence: '1' }))).message).toBe('This event does not repeat');
  });

  test("the calendar's feed: times, the rule, called-off occurrences, the place in words", () => {
    const feed = servers.calendarFeed(0);
    const office = feed.events.find((e) => e.title === 'Rust office hours')!;
    expect(office).toMatchObject({ allDay: false, timeZone: 'UTC', rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=TU', location: 'General · Rust Programming Language', place: 'Rust Programming Language' });
    expect(office.exdates).toHaveLength(1);
    expect(feed.events.find((e) => e.title === 'Meetup at the lab')?.location).toBe('Hackerspace, 2nd floor');
    expect(servers.calendarFeed(Date.now() + 60_000).events).toEqual([]);
    // Every account's, once each: libdither's events are seen by both Discord accounts.
    expect(feed.events.filter((e) => e.title === 'Dither sync')).toHaveLength(1);
  });
});

describe('invite links', () => {
  test('a server lists its links with the dialog\'s choices and its vanity address; a link made with limits, then turned off', async () => {
    const id = space('libdither');
    const v = await abouts.get('space', id, MAIN);
    expect(v.invite?.options).toEqual(DISCORD_INVITE_OPTIONS);
    expect(v.invite?.vanity).toBe('https://discord.gg/libdither');
    const made = await abouts.configure('space', id, { key: 'invite', op: 'create', maxAge: 3600, maxUses: 5 }, MAIN);
    const link = made.invite!.links![0];
    expect(link).toMatchObject({ maxUses: 5, uses: 0, canRevoke: true });
    expect(link.expiresAt! - Date.now()).toBeGreaterThan(3500_000);
    expect(made.invite!.link).toBe(link.url);
    const off = await abouts.configure('space', id, { key: 'invite', op: 'revoke', code: link.code }, MAIN);
    expect(off.invite!.links).toEqual([]);
    await expect(abouts.configure('space', id, { key: 'invite', op: 'create', maxAge: -1 }, MAIN)).rejects.toThrow('an expiry and a use limit are whole numbers');
  });
});

describe('nickname', () => {
  test('set, shown in the About, and cleared; too long is refused before asking', async () => {
    const id = space('libdither');
    const v = (await servers.setNick(id, { nick: ' zyan ', accountId: MAIN })) as P.AboutView;
    expect(v.nick).toMatchObject({ value: 'zyan', canEdit: true });
    expect(((await servers.setNick(id, { nick: '' })) as P.AboutView).nick?.value).toBeNull();
    expect((await reject(servers.setNick(id, { nick: 'x'.repeat(33) }))).status).toBe(400);
  });
});

describe('gates', () => {
  test('rules, then onboarding, each the owner\'s own answer; nothing left after', async () => {
    // As if the account had just joined it (docs/add.md): the hub has the space and the account's vantage.
    const nativeId = DEMO_PIXEL_GUILD;
    store.ingest(store.account(MAIN)!, { t: 'space', space: { nativeId, kind: 'community', name: 'Pixel Art Club' } });
    const id = hubId('spc', 'discord', nativeId);
    const g = await servers.gate(id, MAIN);
    expect(g.gate?.kind).toBe('rules');
    expect(g.gate?.rules).toHaveLength(3);
    // Never answered for the owner: no tick, no request.
    const before = sent.filter((s) => s.cmd.t === 'answerGate').length;
    expect((await reject(servers.answerGate(id, { answer: { kind: 'rules' } }))).message).toBe('Agreeing to the rules is yours to do: tick that you agree');
    expect(sent.filter((s) => s.cmd.t === 'answerGate').length).toBe(before);
    const r = await servers.answerGate(id, { answer: { kind: 'rules', agree: true } });
    expect(r.done).toBe(true);
    expect(r.next?.kind).toBe('onboarding');
    expect((await reject(servers.answerGate(id, { answer: { kind: 'onboarding', picks: [] } }))).message).toBe('Pick something for "What do you make?"');
    const done = await servers.answerGate(id, { answer: { kind: 'onboarding', picks: ['o-sprites', 'o-yes'] } });
    expect(done).toEqual({ done: true, next: null });
    expect((await servers.gate(id, MAIN)).gate).toBeNull();
  });

  test('gateAnswerProblem checks an application\'s questions', () => {
    const gate: P.SpaceGate = { space: 's', kind: 'apply', questions: [{ id: '0', kind: 'text', label: 'Why join?', required: true }, { id: '1', kind: 'choice', label: 'Level', required: false, choices: ['New', 'Old'] }] };
    expect(gateAnswerProblem(gate, { kind: 'apply', answers: {} })).toBe('Answer "Why join?"');
    expect(gateAnswerProblem(gate, { kind: 'apply', answers: { '0': 'art', '1': 5 } })).toBe('Pick one of the answers to "Level"');
    expect(gateAnswerProblem(gate, { kind: 'apply', answers: { '0': 'art', '1': 1 } })).toBeNull();
  });
});

describe('leaving', () => {
  test('refused where you own it, in words, before anything is asked', async () => {
    const e = await reject(servers.leave('space', space('libdither'), { accountId: MAIN }));
    expect(e.status).toBe(403);
    expect(e.message).toMatch(/^You own this server/);
    expect(sent.some((s) => s.cmd.t === 'leave')).toBe(false);
  });

  test('a server you are only in: left & frozen by default, vanity remembered, events cleared, and a line in the log', async () => {
    const id = space('Rust Programming Language');
    const beforeStats = store.spaceStoredStats(id);
    expect(beforeStats.messages).toBeGreaterThan(0);
    const info = await servers.leaveInfo(id, MAIN);
    expect(info).toMatchObject({
      spaceId: id,
      accountId: MAIN,
      leaving: { can: true },
      storedMessages: beforeStats.messages,
      storedChannels: beforeStats.channels,
      canCreateInvite: true,
      accountSpaceCap: NETWORK_SPACE_CAP.discord,
    });
    expect(info.invite?.url).toBe('https://discord.gg/rust-lang');
    expect(info.invite?.source).toBe('vanity');

    const res = await servers.leave('space', id, {});
    expect(res).toMatchObject({ left: true, frozen: true, invite: { url: 'https://discord.gg/rust-lang', source: 'vanity' } });
    expect(store.vantageAccounts('space', id)).toEqual([]);
    expect(store.one(`SELECT 1 FROM conversation WHERE network = 'discord' AND name = 'General' AND id IN (SELECT target_id FROM vantage WHERE account_id = ?)`, MAIN)).toBeNull();
    expect(store.one('SELECT 1 FROM scheduled_event WHERE space_id = ?', id)).toBeNull();
    expect(notes.at(-1)).toBe('[leave] left Rust Programming Language (kept frozen archive)');
    // Stored messages and frozen view stay accessible in bootstrap.
    expect(store.spaceStoredStats(id).messages).toBe(beforeStats.messages);
    const boot = store.bootstrap();
    const sp = boot.spaces.find((s) => s.id === id)!;
    expect(sp.accountIds).toEqual([]);
    expect(sp.frozen).toMatchObject({ accountId: MAIN, reason: 'left', invite: { url: 'https://discord.gg/rust-lang', source: 'vanity' } });
    // Frozen space cannot be deleted via purgeArchive while joined, and rejoin unfreezes it live!
    const ref = parseAdd('https://discord.gg/rust-lang')[0]!;
    const preview = await adding.resolve({ accountId: MAIN, ref });
    expect(preview.joined).toBeNull();
    expect(preview.actions).toContain('join');
    const joined = await adding.add({ accountId: MAIN, ref, action: 'join' });
    expect(joined.spaceId).toBe(id);
    expect(store.vantageAccounts('space', id)).toEqual([MAIN]);
    expect(store.placeArchive('space', id)).toBeNull();
    // Remembered vanity invite stays across leave/rejoin cycles.
    expect(store.placeInvite('space', id)).toMatchObject({ url: 'https://discord.gg/rust-lang', source: 'vanity' });
  });
});

describe('frozen archives, invites and auto-freeze', () => {
  test('auto-creates a never-expiring invite before leaving when none is saved, and rejoins cleanly with it', async () => {
    const id = space('Hollow Knight Speedrunning');
    const info = await servers.leaveInfo(id, ALT);
    expect(info.invite).toBeNull();
    expect(info.canCreateInvite).toBe(true);
    expect(info.storedMessages).toBeGreaterThan(0);

    const res = await servers.leave('space', id, { accountId: ALT, keep: true, createInvite: true });
    expect(res.left).toBe(true);
    expect(res.frozen).toBe(true);
    expect(res.invite?.source).toBe('created');
    expect(res.invite?.url).toMatch(/^https:\/\/discord\.gg\/demo/);
    expect(res.invite?.expiresAt).toBeUndefined();

    // Archive summary exposes message counts, invites and account space counts.
    const summary = servers.archiveInfo();
    expect(summary.messages[id]).toBe(info.storedMessages);
    expect(summary.invites[id]?.url).toBe(res.invite!.url);

    // Rejoin using the created invite unfreezes live.
    const ref = parseAdd(res.invite!.url)[0]!;
    const preview = await adding.resolve({ accountId: ALT, ref });
    expect(preview.joined).toBeNull();
    await adding.add({ accountId: ALT, ref, action: 'join' });
    expect(store.vantageAccounts('space', id)).toEqual([ALT]);
    expect(store.placeArchive('space', id)).toBeNull();
  });

  test('manual invite edit/clear, invalid invite rejection, and purgeArchive refusal while live', async () => {
    const id = space('Hollow Knight Speedrunning');
    expect(() => servers.setInvite('space', id, 'not a link at all !!!')).toThrow(ServersError);
    const saved = servers.setInvite('space', id, 'hk-speed');
    expect(saved).toMatchObject({ url: 'https://discord.gg/hk-speed', source: 'manual' });
    // Refused while live.
    expect(() => servers.purgeArchive('space', id)).toThrow(/Leave this space/);
    servers.clearInvite('space', id);
    expect(store.placeInvite('space', id)).toBeNull();
  });

  test('passive leave auto-freezes places with stored messages, deletes empty ones, and deleteAccount preserves archives', () => {
    const acc = store.createAccount({ network: 'discord', label: 'temp', color: '#888', adapter: 'discord' });
    // Empty space (0 messages): passive leave deletes it.
    store.ingest(acc, { t: 'space', space: { nativeId: 'g-empty', kind: 'community', name: 'Empty Guild' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c-empty', shape: 'channel', name: 'general', spaces: [{ nativeId: 'g-empty' }] } });
    const emptySpace = hubId('spc', 'discord', 'g-empty');
    store.ingest(acc, { t: 'leave', kind: 'space', nativeId: 'g-empty' });
    expect(store.one('SELECT 1 FROM space WHERE id = ?', emptySpace)).toBeNull();
    expect(store.one('SELECT 1 FROM conversation WHERE id = ?', hubId('cnv', 'discord', 'c-empty'))).toBeNull();

    // Populated space (GUILD_DELETE without per-channel leave events): passive leave auto-freezes space + channels.
    store.ingest(acc, { t: 'space', space: { nativeId: 'g-kept', kind: 'community', name: 'Kept Guild' } });
    store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'c-kept', shape: 'channel', name: 'chat', spaces: [{ nativeId: 'g-kept' }] } });
    store.ingest(acc, { t: 'message', message: { nativeId: 'm-kept-1', conversation: 'c-kept', author: 'u1', ts: 1000, body: 'important note' } });
    const keptSpace = hubId('spc', 'discord', 'g-kept');
    const keptConv = hubId('cnv', 'discord', 'c-kept');
    store.ingest(acc, { t: 'leave', kind: 'space', nativeId: 'g-kept' });
    expect(store.vantageAccounts('space', keptSpace)).toEqual([]);
    expect(store.vantageAccounts('conversation', keptConv)).toEqual([]);
    expect(store.placeArchive('space', keptSpace)).toMatchObject({ accountId: acc.id, reason: 'left' });
    expect(store.placeArchive('conversation', keptConv)).toMatchObject({ accountId: acc.id, reason: 'left' });
    expect(store.spaceStoredStats(keptSpace)).toEqual({ messages: 1, channels: 1 });

    // Deleting the account preserves the frozen archive and clears last_account_id.
    store.deleteAccount(acc.id);
    expect(store.placeArchive('space', keptSpace)).toMatchObject({ accountId: null, reason: 'left' });
    expect(store.spaceStoredStats(keptSpace)).toEqual({ messages: 1, channels: 1 });

    // Purging deletes the archive, channels and messages cleanly.
    expect(servers.purgeArchive('space', keptSpace)).toEqual({ deleted: true });
    expect(store.one('SELECT 1 FROM space WHERE id = ?', keptSpace)).toBeNull();
    expect(store.one('SELECT 1 FROM conversation WHERE id = ?', keptConv)).toBeNull();
    expect(store.one('SELECT 1 FROM message WHERE conversation_id = ?', keptConv)).toBeNull();
  });

  test('explicit keep: false wipes stored history when leaving', async () => {
    const id = space('Hollow Knight Speedrunning');
    const res = await servers.leave('space', id, { accountId: ALT, keep: false });
    expect(res.left).toBe(true);
    expect(res.frozen).toBe(false);
    expect(store.one('SELECT 1 FROM space WHERE id = ?', id)).toBeNull();
  });
});
