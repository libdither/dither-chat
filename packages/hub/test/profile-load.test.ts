import { expect, test } from 'bun:test';
import type { ChangeView, ProfileView } from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { Abouts } from '../src/about.ts';
import { closeness } from '../src/closeness.ts';
import { FakeMailBackend } from '../src/mail/fake.ts';
import { MailHub } from '../src/mail/index.ts';
import { mailPeople } from '../src/mail/people.ts';
import { mailPlaces } from '../src/mail/places.ts';
import { keepAbout, People } from '../src/people.ts';
import { Router } from '../src/router.ts';
import type { HubRouteContext } from '../src/routes/context.ts';
import { buildApiRouter } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Clocks } from '../src/theirclock.ts';
import { Triage } from '../src/triage.ts';
import { FakeClock } from './fixtures/clock.ts';
import { recordPlans, type RecordedQuery } from './fixtures/query-plans.ts';

// A registration counts only when dispatch actually reaches its handler. Use the server's own router
// so a new file under routes/ cannot fall outside the inventory.
class ReadRouter extends Router<HubRouteContext> {
  readonly unseen = new Set<string>();

  override on(...[methods, pattern, handler]: Parameters<Router<HubRouteContext>['on']>) {
    if (!methods.includes('GET')) return super.on(methods, pattern, handler);
    const name = typeof pattern === 'string' ? pattern : pattern.source.replaceAll('\\/', '/').replace(/^\^|\$$/g, '').replace(/\((?:tx_)?\[[^)]*\)/g, ':id');
    const path = name.replace(/:id\([^)]*\)/g, ':id').replace(/^\/api\//, '');
    if (this.unseen.has(path)) throw new Error(`Two GET registrations share the inventory key ${path}`);
    this.unseen.add(path);
    return super.on(methods, pattern, (call) => {
      if (call.method === 'GET') this.unseen.delete(path);
      return handler(call);
    });
  }
}

// Other pages, global reports, network reads and administration are outside the profile and chat read budget.
// Keep the list exact. A new GET must be exercised below or explicitly classified here.
const exempt = [
  // Account settings, session state, devices and calls. Bootstrap has its own perf pass.
  'health bootstrap plans calls voice/dave voice/sounds sessions devices push push/still-unread accounts/kinds accounts/:id/log',
  // Directory-wide graphs, matching jobs and the reply estimate over all direct chats.
  'graph graph/activity graph/time graph/tuning matches matches/pictures profiles/collect people/:id/answer persons/candidates',
  // Search and message actions, composer, feed and translation.
  'search/network/:id search messages/:id/context messages/:id/changes messages/:id/history messages/:id/thread messages/:id/reactors',
  'conversations/:id/mentionables conversations/:id/reaction-context send-settings sending/cut read-all',
  'posts/:id/:id/thread posts/:id/:id/reactors posts/:id/:id/activity posts/:id/:id/follow events/:id/:id feed/sources feed/entries feed/drafts translate/settings',
  // Inbox, ranking, training and reports.
  'inbox attention attention/waiting attention/model attention/needs-reply attention/questions attention/worth/:id attention/report attention/:id',
  'foryou foryou/fresh foryou/stats triage/policy model/scores loudness/state loudness/feed/count loudness/feed messages/:id/loudness',
  'activity activity/features activity/export activity/examples',
  // Media, network lookups and uploads.
  'attachments/:id/info conversations/:id/stickers gifs gifs/yours stories uploads/tools uploads/transforms/:id uploads/:id/file uploads/:id',
  // Place settings, directory, jobs, imports and usage.
  'conversations/:id/stream conversations/:id/notify (conversations|spaces)/:id/about conversations/:id/members/candidates groups/candidates directory/stats',
  'jobs jobs/:id catch-up catch-up/gaps catch-up/:id history-gaps/:id imports imports/:id/files imports/:id/conflicts imports/:id',
  'retention retention/log retention/kept privacy usage arrange usage/clicks',
].flatMap((s) => s.split(' '));

const growing = new Set([
  'message', 'reaction', 'receipt', 'poll_vote', 'call_log', 'change_log', 'message_event', 'attachment', 'mail_thread', 'mail_party',
  'mail_message', 'triage', 'visit', 'sync_change', 'conversation', 'identity', 'person', 'participant', 'membership',
]);

function hazards(path: string, { sql, plan, sorts }: RecordedQuery): string[] {
  // SQLite reports the alias, including for a full walk of an index ("SCAN m USING INDEX message_ts").
  const names = new Set(growing);
  const normalized = sql.toLowerCase().replace(/["`\[\]]/g, '').replace(/\bmain\./g, '');
  // Look ahead for an alias so an unaliased table cannot consume the next JOIN.
  for (const [, table, alias] of normalized.matchAll(/\b(?:from|join)\s+(\w+)(?=\s+(?:as\s+)?(\w+))/g)) {
    if (growing.has(table)) names.add(alias);
  }
  const bad = plan.filter((line) => {
    const scan = /^SCAN (\w+)/i.exec(line);
    if (!scan || !names.has(scan[1].toLowerCase())) return false;
    // The graph folds identities into people once per cached closeness run, across all its ties.
    return !((path.endsWith('/close') || path.startsWith('profiles/')) && sql === 'SELECT id, person_id FROM identity');
  });
  if (sorts && /\b(?:from|join)\s+(?:message|change_log)\b/.test(normalized) && /\blimit\b/.test(normalized)) bad.push('full sort before LIMIT');
  if (/^(insert|replace|update|delete)\b/.test(normalized)) bad.push('write in GET');
  return bad;
}

async function seed(store: Store, mail: MailHub, clock: FakeClock) {
  const now = Date.now();
  store.setRetention({ ...store.retention(), changes: true, adversarial: true, presence: true, statuses: true, voice: true, members: true });
  const acc = store.createAccount({ network: 'discord', label: 'Chat', color: '#123', adapter: 'demo' });
  store.ingest(acc, { t: 'identity', identity: { nativeId: 'me', isSelf: true } });
  store.ingest(acc, { t: 'identity', identity: { nativeId: 'peer', contact: true } });
  store.ingest(acc, { t: 'space', space: { nativeId: 'club', kind: 'community', name: 'Club' } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'room', shape: 'channel', spaces: [{ nativeId: 'club' }] } });
  store.ingest(acc, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['me', 'peer'] } });
  const id = hubId('idn', acc.network, 'peer');
  const dm = hubId('cnv', acc.network, 'dm');
  const room = hubId('cnv', acc.network, 'room');
  const space = hubId('spc', acc.network, 'club');
  const person = store.ensurePerson(id);
  for (const [nativeId, conversation, author] of [['in', 'dm', 'peer'], ['out', 'dm', 'me'], ['post', 'room', 'peer'], ['dm', 'dm', 'peer']]) {
    store.ingest(acc, { t: 'message', message: { nativeId, conversation, author, body: nativeId, kind: ['in', 'out'].includes(nativeId) ? 'call' : 'text', ts: now - 1000 } });
  }
  const msg = hubId('msg', acc.network, 'out');
  store.db.query("INSERT INTO reaction(message_id, identity_id, key, at) VALUES (?, ?, 'ok', ?)").run(msg, id, now);
  store.db.query("INSERT INTO receipt VALUES (?, ?, 'read', ?)").run(msg, id, now);
  store.db.query("INSERT INTO membership(space_id, identity_id, source, first_seen, last_seen) VALUES (?, ?, 'seen', ?, ?)").run(space, id, now, now);
  const change = store.db.query('INSERT INTO change_log(target_kind, target_id, field, new, at) VALUES (?, ?, ?, ?, ?)');
  change.run('identity', id, 'presence', '{"state":"online"}', now - 1000);
  change.run('identity', id, 'status', '{"text":"Online"}', now - 1000);
  change.run('identity', id, 'voice', JSON.stringify(room), now - 600_000);
  change.run('identity', id, 'voice', null, now - 1000);
  change.run('space', space, 'role', JSON.stringify({ identityId: id }), now);
  keepAbout(store, id, acc.id, acc.network, { mutualFriends: ['friend'] }, now);

  const contacts = mailPeople(mail)!;
  contacts.connect(store);
  mail.start();
  const sync = mail.sync('acc_test')!;
  await clock.wait(sync.whenSynced());
  // Background mailbox writes must finish before the query recorder measures the GET handlers.
  await clock.until(() => !sync.backfill.running, 60_000, 'mail backfill');
  sync.stop();
  contacts.settle();
  mailPlaces(mail)!.ensureOwn();
  store.mergePersons(person, store.ensurePerson(hubId('idn', 'email', 'peer@example.org')));

  const signal = store.createAccount({ network: 'signal', label: 'Signal', color: '#123', adapter: 'demo' });
  store.ingest(signal, { t: 'hello', version: 'test', network: 'signal', capabilities: ['safetyNumbers'] });
  store.ingest(signal, { t: 'status', status: 'online', self: { nativeId: 'me', isSelf: true } });
  store.ingest(signal, { t: 'identity', identity: { nativeId: 'peer' } });
  store.ingest(signal, { t: 'conversation', conversation: { nativeId: 'dm', shape: 'direct', participants: ['me', 'peer'] } });
  const safety = `identities/${hubId('idn', 'signal', 'peer')}/safety?accountId=${signal.id}&conversationId=${hubId('cnv', 'signal', 'dm')}`;
  return { id, person, dm, room, space, signal, safety };
}

test('profile and chat GETs use indexed reads', async () => {
  const store = new Store(':memory:', () => null);
  const db = store.db;
  const clock = new FakeClock();
  const backend = new FakeMailBackend();
  backend.clock = clock;
  const me = { name: 'Me', email: 'me@example.org' };
  backend.addAccount('acc_test', me);
  backend.put('acc_test', { mailboxId: 'Sent', messageId: '<note@example.org>', from: [me], to: [{ name: 'Peer', email: 'peer@example.org' }], subject: 'Note', receivedAt: Date.now() });
  const mail = new MailHub({ db, backend, clock, log: () => {} });
  try {
    const { id, person, dm, room, space, signal, safety } = await seed(store, mail, clock);
    const router = new ReadRouter();
    buildApiRouter(router);
    const run = closeness(db);
    const ctx = {
      store,
      opts: { mail },
      triage: new Triage(store),
      clocks: new Clocks({ db }),
      people: new People({
        store, online: account => account === signal.id,
        command: async <T>(account: string, cmd: { t: string; who?: string }) => {
          if (account !== signal.id || cmd.t !== 'profile' || cmd.who !== 'peer') throw new Error('unexpected network');
          return { safety: { digits: '1'.repeat(60), trust: 'verified' } } as T;
        },
      }),
      abouts: new Abouts({ store, online: () => false, pickAccount: (_cid, req) => req ?? null, command: async () => { throw new Error('unexpected network'); } }),
      closeness: { get: async () => run, lastAt: 1 },
      matches: { stamp: '1:0:0', view: () => ({ suggestions: [], groups: [], faint: [], at: 1, running: false, picturesWaiting: 0, learned: { yes: 0, no: 0, fitted: false }, profiles: { kept: 0, collecting: false } }) },
      kinds: { stories: () => [] },
      flush() {},
    } as unknown as HubRouteContext;
    const paths = [
      safety,
      ...['profile', 'activity', 'close', 'voice', 'changes?fields=presence', 'changes?fields=status', 'changes?except=status,presence,voice'].flatMap((tail) =>
        [`persons/${person}/${tail}`, `identities/${id}/${tail}`]),
      `profiles/p:${person}?offset=0`,
      `profiles/i:${id}?offset=0`,
      `profiles/c:${room}`,
      `profiles/s:${space}`,
      `persons/${person}/changes?limit=1`,
      `conversations/${room}/changes`,
      `spaces/${space}/changes`,
      `identities/${id}/about`,
      `people/${person}/activity?offset=0`,
      `people/${person}/day?offset=0`,
      `people/clocks?ids=${person}&offset=0`,
      `persons/${person}/timeline`,
      `chats/person:${person}`,
      `chats/person:${person}/messages`,
      `conversations/${dm}/messages`,
    ];
    // SQLite also catches writes through an already prepared statement or exec.
    db.exec('PRAGMA query_only = ON');
    const failures: string[] = [];
    for (const path of paths) {
      const url = new URL('http://localhost/api/' + path);
      const finish = recordPlans(db);
      let queries;
      try {
        const response = await router.dispatch(new Request(url), url, ctx);
        expect(response?.status, path).toBe(200);
        if (path === safety) {
          expect(response!.headers.get('Cache-Control')).toBe('no-store');
          expect(await response!.json()).toMatchObject({ accountId: signal.id, safety: { trust: 'verified' } });
        }
        if (path === `persons/${person}/profile`) {
          const profile = (await response!.json()) as ProfileView;
          expect(profile.recent.filter((m) => m.kind === 'call')).toHaveLength(2);
          expect(profile.mail?.total).toBe(1);
          expect(profile.abouts[0]?.identities).toHaveLength(1);
          expect(profile.memberOf).toHaveLength(1);
        }
        if (path === `persons/${person}/changes?limit=1`) {
          const { changes } = (await response!.json()) as { changes: ChangeView[] };
          expect(changes.map((c) => c.field)).toEqual(['role']);
        }
      } finally {
        queries = finish();
      }
      expect(queries.length, path).toBeGreaterThan(0);
      if (path.endsWith('/profile')) {
        // A generic author/time index would still SEARCH, but read every non-call of a frequent writer.
        const plans = queries.flatMap((q) => q.plan).join('\n');
        expect(plans).toContain('message_call_author');
        expect(plans).toContain('message_call_conv');
      }
      for (const q of queries) {
        const bad = hazards(path, q);
        if (bad.length) failures.push(`${path}: ${bad.join(', ')} in ${q.sql}`);
      }
    }
    expect(failures).toEqual([]);
    expect([...router.unseen].sort()).toEqual(exempt.sort());
  } finally {
    db.exec('PRAGMA query_only = OFF');
    mail.stop();
    db.close();
  }
});
