/**
 * Chats (chats.ts, docs/chats.md) through the hub with a stand-in supervisor: a person's routes, the route a message
 * goes through when nobody says, the one you chose and what a merge or a split does to it, paging across
 * conversations that share a time, searching and reading every route, and names: nicknames by account, the person's
 * name made of them, and where old names came from.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as P from '@dither-chat/protocol';
import { hubId } from '@dither-chat/protocol/ids';
import { defaultRoute } from '../src/chats.ts';
import { HubServer, mediaSigner } from '../src/server.ts';
import { Store, type AccountRow } from '../src/store.ts';
import { Triage } from '../src/triage.ts';

const dir = mkdtempSync(join(tmpdir(), 'dither-chats-'));
const sent: { account: string; cmd: any }[] = [];
let store: Store;
let hub: HubServer;
let url = '';
let main: AccountRow, alt: AccountRow, sig: AccountRow;
let kit = '';
const cnv = (net: 'discord' | 'signal', id: string) => hubId('cnv', net, id);
const idn = (net: 'discord' | 'signal', id: string) => hubId('idn', net, id);
const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
  const res = await fetch(url + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (await res.json().catch(() => null)) as T };
};
const chat = () => call<P.ChatView>('GET', `/api/chats/person:${kit}`).then((r) => r.json);

beforeAll(() => {
  store = new Store(join(dir, 'hub.sqlite'), mediaSigner('s'));
  const sup = {
    authorize: () => null,
    online: () => true,
    command: async (account: string, cmd: any) => {
      sent.push({ account, cmd });
      return { nativeId: `n${sent.length}` };
    },
  } as any;
  hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: dir, webDist: dir, open: true, secret: 's' });
  url = `http://127.0.0.1:${hub.start().port}`;
  const acc = (network: 'discord' | 'signal', label: string, self: string) => {
    const a = store.createAccount({ network, label, color: '#000', adapter: network });
    store.ingest(a, { t: 'hello', network, version: '1', capabilities: ['send', 'markRead'] as any });
    store.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, isSelf: true, displayName: label } });
    return store.account(a.id)!;
  };
  main = acc('discord', 'zyansheep', 'me1');
  alt = acc('discord', 'zyn', 'me2');
  sig = acc('signal', 'phone', 'aci-me');
  // Kit: kit.exe talks with both Discord accounts, kit.work with main only, and Kit on Signal.
  store.ingest(main, { t: 'identity', identity: { nativeId: 'k-exe', handle: 'kit.exe', displayName: 'Kit' } });
  store.ingest(main, { t: 'identity', identity: { nativeId: 'k-work', handle: 'kit.work', displayName: 'Kit (work)' } });
  store.ingest(sig, { t: 'identity', identity: { nativeId: 'aci-kit', handle: '+15550100', displayName: 'Kit' } });
  store.ingest(main, { t: 'conversation', conversation: { nativeId: 'dm-exe-main', shape: 'direct', participants: ['k-exe', 'me1'] } });
  store.ingest(alt, { t: 'conversation', conversation: { nativeId: 'dm-exe-alt', shape: 'direct', participants: ['k-exe', 'me2'] } });
  store.ingest(main, { t: 'conversation', conversation: { nativeId: 'dm-work-main', shape: 'direct', participants: ['k-work', 'me1'] } });
  store.ingest(sig, { t: 'conversation', conversation: { nativeId: 'dm-kit', shape: 'direct', participants: ['aci-kit', 'aci-me'] } });
  const m = (a: AccountRow, conversation: string, nativeId: string, author: string, ts: number) => store.ingest(a, { t: 'message', message: { nativeId, conversation, author, ts, body: nativeId } });
  m(main, 'dm-exe-main', 'a1', 'k-exe', 1000);
  m(alt, 'dm-exe-alt', 'b1', 'k-exe', 2000);
  // Two messages at the same time in two conversations: paging one at a time must give both.
  m(main, 'dm-work-main', 'c1', 'k-work', 3000);
  m(sig, 'dm-kit', 'd1', 'aci-kit', 3000);
  m(main, 'dm-exe-main', 'a2', 'me1', 4000);
  store.flush();
  const p = (id: string) => store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id)!.person_id;
  kit = p(idn('discord', 'k-exe'));
  store.mergePersons(kit, p(idn('discord', 'k-work')));
  store.mergePersons(kit, p(idn('signal', 'aci-kit')));
  store.flush();
});

afterAll(() => {
  hub.stop();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('routes', () => {
  test('every direct conversation with them, once per account of yours in it, the latest first', async () => {
    const c = await chat();
    expect(c).toMatchObject({ id: `person:${kit}`, kind: 'person', personId: kit, name: 'Kit', nameSource: 'merge' });
    expect(c.routes.map((r) => [r.conversationId, r.accountId])).toEqual([
      [cnv('discord', 'dm-exe-main'), main.id],
      [cnv('signal', 'dm-kit'), sig.id],
      [cnv('discord', 'dm-work-main'), main.id],
      [cnv('discord', 'dm-exe-alt'), alt.id],
    ]);
    expect(c.routes[0]).toMatchObject({ network: 'discord', theirIdentityId: idn('discord', 'k-exe'), myIdentityId: idn('discord', 'me1'), lastTs: 4000 });
  });

  test('nobody chose: the latest message’s route', async () => {
    expect((await chat()).route).toEqual({ conversationId: cnv('discord', 'dm-exe-main'), accountId: main.id, why: 'latest' });
  });

  test('a chosen route is kept, one the chat does not have is refused, and null forgets it', async () => {
    const r = { conversationId: cnv('discord', 'dm-exe-alt'), accountId: alt.id };
    expect((await call('PATCH', `/api/chats/person:${kit}`, { route: r })).json.route).toMatchObject({ ...r, why: 'chosen' });
    expect((await chat()).route).toEqual({ ...r, why: 'chosen', at: expect.any(Number) });
    expect((await call('PATCH', `/api/chats/person:${kit}`, { route: { conversationId: cnv('discord', 'dm-exe-alt'), accountId: main.id } })).status).toBe(409);
    expect((await call('PATCH', `/api/chats/person:${kit}`, { route: null })).json.route.why).toBe('latest');
  });

  test('a chosen route gives way once a message comes on another route after it, and holds against older ones', () => {
    const route = (conversationId: string, accountId: string, lastTs: number): P.ChatRoute =>
      ({ conversationId, accountId, network: 'discord', theirIdentityId: null, myIdentityId: null, lastTs, unread: 0, mentions: 0 }) as P.ChatRoute;
    const id = 'person:pick-test';
    store.db.query('INSERT INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, 5000)').run(id, 'disc', main.id);
    // Chose Discord at 5000; Signal's latest is from before: Discord holds.
    expect(defaultRoute(store, id, [route('disc', main.id, 4000), route('sig', sig.id, 4500)])).toEqual({ conversationId: 'disc', accountId: main.id, why: 'chosen', at: 5000 });
    // She wrote on Signal at 6000: the chat moved on, and it goes where she wrote.
    expect(defaultRoute(store, id, [route('sig', sig.id, 6000), route('disc', main.id, 4000)])).toEqual({ conversationId: 'sig', accountId: sig.id, why: 'latest' });
    // A newer message on the chosen route itself keeps it.
    expect(defaultRoute(store, id, [route('disc', main.id, 7000), route('sig', sig.id, 4500)])?.why).toBe('chosen');
    store.db.query('DELETE FROM chat_route WHERE chat_id = ?').run(id);
  });

  test('a conversation is a chat of its own, and an unknown id is not one', async () => {
    const c = (await call<P.ChatView>('GET', `/api/chats/${cnv('discord', 'dm-work-main')}`)).json;
    expect(c).toMatchObject({ kind: 'conversation', personId: null, nameSource: null, route: { accountId: main.id, why: 'latest' } });
    expect(c.routes[0].theirIdentityId).toBe(idn('discord', 'k-work'));
    expect((await call('GET', '/api/chats/person:per_nobody')).status).toBe(404);
    expect((await call('GET', '/api/chats/cnv_nothing')).status).toBe(404);
  });

  test('deleting the latest message on one platform falls back to the platform with the latest non-deleted message', async () => {
    const d2 = mkdtempSync(join(tmpdir(), 'dither-chats-del-'));
    let h2: HubServer | null = null;
    try {
      const s2 = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
      s2.setRetention({ ...s2.retention(), adversarial: true, deleted: true, disappearing: true });
      const sent2: { account: string; cmd: any }[] = [];
      const sup2 = {
        authorize: () => null,
        online: () => true,
        command: async (account: string, cmd: any) => {
          sent2.push({ account, cmd });
          return { nativeId: `n${sent2.length}` };
        },
      } as any;
      h2 = new HubServer(s2, sup2, new Triage(s2), { port: 0, hostname: '127.0.0.1', dataDir: d2, webDist: d2, open: true, secret: 's' });
      const base = `http://127.0.0.1:${h2.start().port}`;
      const req = async <T = any>(method: string, path: string, body?: unknown) => {
        const res = await fetch(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, json: (await res.json().catch(() => null)) as T };
      };
      const mkAcc = (network: 'discord' | 'signal', label: string, self: string) => {
        const a = s2.createAccount({ network, label, color: '#000', adapter: network });
        s2.ingest(a, { t: 'hello', network, version: '1', capabilities: ['send', 'markRead'] as any });
        s2.ingest(a, { t: 'status', status: 'online', self: { nativeId: self, isSelf: true, displayName: label } });
        return s2.account(a.id)!;
      };
      const dc1 = mkAcc('discord', 'dc-main', 'me-dc1');
      const dc2 = mkAcc('discord', 'dc-alt', 'me-dc2');
      const sg = mkAcc('signal', 'sg', 'me-sg');

      s2.ingest(dc1, { t: 'identity', identity: { nativeId: 'peer-dc', handle: 'peer.dc', displayName: 'Peer' } });
      s2.ingest(sg, { t: 'identity', identity: { nativeId: 'peer-sg', handle: '+15550101', displayName: 'Peer' } });
      s2.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'dm-dc', shape: 'direct', participants: ['peer-dc', 'me-dc1'] } });
      s2.ingest(sg, { t: 'conversation', conversation: { nativeId: 'dm-sg', shape: 'direct', participants: ['peer-sg', 'me-sg'] } });
      const pDc = s2.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', idn('discord', 'peer-dc'))!.person_id;
      const pSg = s2.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', idn('signal', 'peer-sg'))!.person_id;
      s2.mergePersons(pDc, pSg);

      const say = (a: AccountRow, conversation: string, nativeId: string, author: string, ts: number, body: string) =>
        s2.ingest(a, { t: 'message', message: { nativeId, conversation, author, ts, body }, live: true });

      // Older Discord message at 500, Signal message at 1000, newer Discord message at 2000.
      say(dc1, 'dm-dc', 'dc-old', 'peer-dc', 500, 'older on discord');
      say(sg, 'dm-sg', 'sg-1', 'peer-sg', 1000, 'latest on signal');
      say(dc1, 'dm-dc', 'dc-del', 'peer-dc', 2000, 'accidentally sent file');
      s2.flush();

      const dcConv = cnv('discord', 'dm-dc');
      const sgConv = cnv('signal', 'dm-sg');
      expect((await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json.route).toEqual({ conversationId: dcConv, accountId: dc1.id, why: 'latest' });

      // Peer deletes the 2000 Discord message (even with adversarial retention keeping its body):
      // Discord rewinds to 500, and default send returns to Signal (1000).
      s2.ingest(dc1, { t: 'delete', conversation: 'dm-dc', nativeId: 'dc-del' });
      const evs = s2.flush();
      expect(evs.some((e) => e.t === 'conversation' && e.conversation.id === dcConv && e.conversation.lastMessageAt === 500)).toBe(true);
      expect(s2.conversationView(dcConv)).toMatchObject({ lastMessageAt: 500, lastMessage: { id: hubId('msg', 'discord', 'dc-old'), text: 'older on discord' } });

      const afterDel = (await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json;
      expect(afterDel.routes.map((r) => [r.conversationId, r.lastTs])).toEqual([
        [sgConv, 1000],
        [dcConv, 500],
      ]);
      expect(afterDel.route).toEqual({ conversationId: sgConv, accountId: sg.id, why: 'latest' });
      await req('POST', `/api/chats/person:${pDc}/messages`, { body: 'reply' });
      expect(sent2.at(-1)).toMatchObject({ account: sg.id, cmd: { conversation: 'dm-sg', body: 'reply' } });

      // Re-ingesting the deleted message shell or a stale ConversationFact.lastMessageAt must not bump Discord back.
      s2.ingest(dc1, { t: 'message', message: { nativeId: 'dc-del', conversation: 'dm-dc', author: 'peer-dc', ts: 2000, body: '' } });
      s2.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'dm-dc', shape: 'direct', participants: ['peer-dc', 'me-dc1'], lastMessageAt: 2000 } });
      expect(s2.conversationView(dcConv)?.lastMessageAt).toBe(500);
      expect((await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json.route?.conversationId).toBe(sgConv);

      // Deleting the only remaining message on Discord rewinds lastMessageAt/lastMessage to null.
      s2.ingest(dc1, { t: 'delete', conversation: 'dm-dc', nativeId: 'dc-old' });
      expect(s2.conversationView(dcConv)).toMatchObject({ lastMessageAt: null, lastMessage: null });

      // A deleted message on another route does not supersede a chosen route once deleted.
      s2.db.query('INSERT INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, 1500)').run(`person:${pDc}`, sgConv, sg.id);
      say(dc1, 'dm-dc', 'dc-temp', 'peer-dc', 2500, 'oops');
      expect((await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json.route).toEqual({ conversationId: dcConv, accountId: dc1.id, why: 'latest' });
      s2.ingest(dc1, { t: 'delete', conversation: 'dm-dc', nativeId: 'dc-temp' });
      expect((await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json.route).toEqual({ conversationId: sgConv, accountId: sg.id, why: 'chosen', at: 1500 });
      s2.db.query('DELETE FROM chat_route WHERE chat_id = ?').run(`person:${pDc}`);

      // Disappearing messages whose timer expired keep their place so disappearing-timer chats stay the default route.
      say(sg, 'dm-sg', 'sg-exp', 'peer-sg', 3000, 'vanishes later');
      s2.ingest(sg, { t: 'delete', conversation: 'dm-sg', nativeId: 'sg-exp', reason: 'expired' });
      expect(s2.conversationView(sgConv)).toMatchObject({ lastMessageAt: 3000, lastMessage: { text: 'Message disappeared' } });
      expect((await req<P.ChatView>('GET', `/api/chats/person:${pDc}`)).json.route).toEqual({ conversationId: sgConv, accountId: sg.id, why: 'latest' });

      // Multi-account conversation: deleting your latest message from alt falls back to main's last non-deleted message.
      s2.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'grp-both', shape: 'group', name: 'Both', participants: ['me-dc1', 'me-dc2', 'peer-dc'] } });
      s2.ingest(dc2, { t: 'conversation', conversation: { nativeId: 'grp-both', shape: 'group', name: 'Both', participants: ['me-dc1', 'me-dc2', 'peer-dc'] } });
      say(dc1, 'grp-both', 'g-1', 'me-dc1', 1000, 'from main');
      say(dc2, 'grp-both', 'g-2', 'me-dc2', 2000, 'from alt');
      const grpConv = cnv('discord', 'grp-both');
      expect((await req<P.ChatView>('GET', `/api/chats/${grpConv}`)).json.route?.accountId).toBe(dc2.id);
      s2.ingest(dc2, { t: 'delete', conversation: 'grp-both', nativeId: 'g-2' });
      expect((await req<P.ChatView>('GET', `/api/chats/${grpConv}`)).json.route?.accountId).toBe(dc1.id);

      // Startup migration repairs pre-fix conversations whose last_message_id pointed to a deleted message,
      // leaves disappeared ones intact, and records repaired conversations in the sync journal.
      say(dc1, 'dm-dc', 'dc-mig-1', 'peer-dc', 400, 'kept');
      say(dc1, 'dm-dc', 'dc-mig-2', 'peer-dc', 4000, 'deleted before fix');
      const delMigId = hubId('msg', 'discord', 'dc-mig-2');
      s2.db.query(`UPDATE message SET deleted = 1, gone_how = 'deleted' WHERE id = ?`).run(delMigId);
      s2.db.query('UPDATE conversation SET last_message_id = ?, last_message_at = 4000 WHERE id = ?').run(delMigId, dcConv);
      s2.ingest(dc1, { t: 'conversation', conversation: { nativeId: 'dm-only-del', shape: 'direct', participants: ['peer-dc', 'me-dc1'] } });
      say(dc1, 'dm-only-del', 'dc-only-1', 'peer-dc', 4500, 'legacy deleted');
      const onlyDelId = hubId('msg', 'discord', 'dc-only-1');
      const onlyDelConv = cnv('discord', 'dm-only-del');
      s2.db.query('UPDATE message SET deleted = 1, gone_how = NULL WHERE id = ?').run(onlyDelId);
      s2.db.query('UPDATE conversation SET last_message_id = ?, last_message_at = 4500 WHERE id = ?').run(onlyDelId, onlyDelConv);
      s2.db.query(`DELETE FROM meta WHERE key = 'last_message_non_deleted'`).run();
      s2.flush();
      const seqBefore = s2.journal.seq;
      s2.journal.close();
      h2.stop();
      h2 = null;
      s2.db.close();

      const s3 = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
      expect(s3.conversationView(dcConv)).toMatchObject({ lastMessageAt: 400, lastMessage: { id: hubId('msg', 'discord', 'dc-mig-1') } });
      expect(s3.conversationView(onlyDelConv)).toMatchObject({ lastMessageAt: null, lastMessage: null });
      expect(s3.conversationView(sgConv)).toMatchObject({ lastMessageAt: 3000 });
      const synced = s3.journal.since(seqBefore).filter((r) => r.kind === 'conversation').map((r) => r.id).sort();
      expect(synced).toEqual([dcConv, onlyDelConv].sort());
      s3.db.close();
    } finally {
      h2?.stop();
      rmSync(d2, { recursive: true, force: true });
    }
  });
});

describe('messages', () => {
  test('paging one at a time across conversations that share a time skips nothing and repeats nothing', async () => {
    const seen: string[] = [];
    let before = '';
    for (let i = 0; i < 10; i++) {
      const page = (await call<P.MessagePage>('GET', `/api/chats/person:${kit}/messages?limit=1${before ? `&before=${before}` : ''}`)).json;
      if (!page.messages.length) break;
      const m = page.messages[0];
      seen.push(m.body);
      before = `${m.ts}:${m.id}`;
      if (!page.hasMore) break;
    }
    expect(seen[0]).toBe('a2');
    expect(seen.slice(1, 3).sort()).toEqual(['c1', 'd1']);
    expect(seen.slice(3)).toEqual(['b1', 'a1']);
  });

  test('a time alone still works, as before', async () => {
    const page = (await call<P.MessagePage>('GET', `/api/chats/person:${kit}/messages?before=3000`)).json;
    expect(page.messages.map((m) => m.body)).toEqual(['a1', 'b1']);
  });

  test('a search in the person is a search in every chat with them', () => {
    expect(store.search(`in:${kit}`, 50).hits.map((h) => h.message.nativeId).sort()).toEqual(['a1', 'a2', 'b1', 'c1', 'd1']);
    expect(store.search(`in:${cnv('signal', 'dm-kit')}`, 50).hits.map((h) => h.message.nativeId)).toEqual(['d1']);
  });

  test('a send without a route goes through the chat’s; with one, through that; a reply, where it was said', async () => {
    let r = await call('POST', `/api/chats/person:${kit}/messages`, { body: 'hello' });
    expect(r.status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ account: main.id, cmd: { t: 'send', conversation: 'dm-exe-main', body: 'hello' } });
    r = await call('POST', `/api/chats/person:${kit}/messages`, { body: 'on signal', route: { conversationId: cnv('signal', 'dm-kit') } });
    expect(sent.at(-1)).toMatchObject({ account: sig.id, cmd: { conversation: 'dm-kit' } });
    r = await call('POST', `/api/chats/person:${kit}/messages`, { body: 'yes', replyTo: hubId('msg', 'discord', 'b1') });
    expect(sent.at(-1)).toMatchObject({ account: alt.id, cmd: { conversation: 'dm-exe-alt', replyTo: 'b1' } });
    r = await call('POST', `/api/chats/person:${kit}/messages`, { body: 'x', route: { conversationId: cnv('discord', 'dm-exe-alt'), accountId: main.id } });
    expect(r.status).toBe(409);
  });

  test('a person chat retry remembers the original route and rejects an explicit switch', async () => {
    const path = `/api/chats/person:${kit}/messages`;
    const before = sent.length;
    const b = { clientId: 'person-retry', body: 'on signal' };
    const original = await call('POST', path, { ...b, route: { conversationId: cnv('signal', 'dm-kit') } });
    expect(original.status).toBe(200);
    expect(await call('POST', path, b)).toEqual(original);
    const other = await call('POST', path, { ...b, route: { conversationId: cnv('discord', 'dm-exe-main') } });
    expect(other.status).toBe(409);
    expect(sent.slice(before).map((s) => s.account)).toEqual([sig.id]);
  });

  test('reading the chat reads every route', async () => {
    const unread = () => store.db.query(`SELECT SUM(unread) AS n FROM vantage WHERE target_kind = 'conversation'`).get() as { n: number };
    expect(unread().n).toBeGreaterThan(0);
    expect((await call('POST', `/api/chats/person:${kit}/read`, {})).status).toBe(200);
    expect(unread().n).toBe(0);
  });
});

describe('names', () => {
  const kitName = () => store.one<{ name: string; name_source: string }>('SELECT name, name_source FROM person WHERE id = ?', kit)!;
  const nick = (id: string) => store.identitiesByIds([id])[0].nickname;

  test('a nickname is one account’s: it names that account, and the person only where their name was that account’s', async () => {
    const work = idn('discord', 'k-work');
    const exe = idn('discord', 'k-exe');
    expect(kitName()).toEqual({ name: 'Kit', name_source: 'merge' });
    // Kit (work) becomes Kitty: Kit is still Kit, named after another account.
    let r = await call<{ identity: P.IdentityView }>('PATCH', `/api/identities/${work}`, { nickname: ' Kitty ' });
    expect(r.status).toBe(200);
    expect(r.json.identity).toMatchObject({ id: work, nickname: 'Kitty', displayName: 'Kit (work)' });
    expect(kitName().name).toBe('Kit');
    // kit.exe is the account Kit was named after: the name follows its nickname, and back.
    await call('PATCH', `/api/identities/${exe}`, { nickname: 'Kitkat' });
    expect(kitName()).toEqual({ name: 'Kitkat', name_source: 'merge' });
    expect((await chat()).name).toBe('Kitkat');
    await call('PATCH', `/api/identities/${exe}`, { nickname: '' });
    expect(nick(exe)).toBeUndefined();
    expect(kitName().name).toBe('Kit');
    expect((await call('PATCH', `/api/identities/${work}`, { nickname: null })).status).toBe(200);
    expect(nick(work)).toBeUndefined();
    // Nobody else's to set, and only a name or null.
    expect((await call('PATCH', `/api/identities/${work}`, { nickname: 3 })).status).toBe(400);
    expect((await call('PATCH', '/api/identities/idn_nobody', { nickname: 'x' })).status).toBe(404);
    expect((await call('PATCH', `/api/identities/${idn('discord', 'me1')}`, { nickname: 'me' })).status).toBe(400);
  });

  test('a person has no nickname of their own: the old routes say where it went, and a note still saves', async () => {
    let r = await call<{ error: string }>('PATCH', `/api/chats/person:${kit}`, { name: 'Kitty' });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('/api/identities/:id');
    r = await call<{ error: string }>('PATCH', `/api/persons/${kit}`, { name: 'Kitty' });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('nickname');
    expect(kitName().name).toBe('Kit');
    expect((await call('PATCH', `/api/persons/${kit}`, { note: 'met at the meetup' })).status).toBe(200);
    expect(store.one<{ note: string }>('SELECT note FROM person WHERE id = ?', kit)!.note).toBe('met at the meetup');
    expect((await call('PATCH', `/api/chats/person:${kit}`, { route: null })).status).toBe(200);
  });

  test('one account: its name as you see it is theirs, and stays yours while the network renames it', async () => {
    store.ingest(main, { t: 'identity', identity: { nativeId: 'solo', handle: 'solo.one', displayName: 'Solo', contact: true } });
    const id = idn('discord', 'solo');
    const pid = store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', id)!.person_id;
    const name = () => store.one<{ name: string; name_source: string }>('SELECT name, name_source FROM person WHERE id = ?', pid)!;
    await call('PATCH', `/api/identities/${id}`, { nickname: 'Sol' });
    expect(name()).toEqual({ name: 'Sol', name_source: 'network' });
    store.ingest(main, { t: 'identity', identity: { nativeId: 'solo', handle: 'solo.one', displayName: 'Solo Again' } });
    expect(name().name).toBe('Sol');
    await call('PATCH', `/api/identities/${id}`, { nickname: null });
    expect(name()).toEqual({ name: 'Solo Again', name_source: 'network' });
  });

  test('a merge and a split keep each account’s nickname; the chosen route goes along with the merge', () => {
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-3', handle: 'kit3', displayName: 'k3' } });
    store.ingest(main, { t: 'conversation', conversation: { nativeId: 'dm-3', shape: 'direct', participants: ['k-3', 'me1'] } });
    const k3 = idn('discord', 'k-3');
    const other = store.one<{ person_id: string }>('SELECT person_id FROM identity WHERE id = ?', k3)!.person_id;
    store.setIdentityNickname(k3, 'Kit three');
    expect(store.one('SELECT name FROM person WHERE id = ?', other)).toEqual({ name: 'Kit three' });
    store.db.query('INSERT INTO chat_route (chat_id, conversation_id, account_id, set_at) VALUES (?, ?, ?, 1)').run(`person:${other}`, cnv('discord', 'dm-3'), main.id);
    store.mergePersons(kit, other);
    expect(kitName()).toEqual({ name: 'Kit', name_source: 'merge' });
    expect(nick(k3)).toBe('Kit three');
    expect(store.one('SELECT conversation_id FROM chat_route WHERE chat_id = ?', `person:${kit}`)).toEqual({ conversation_id: cnv('discord', 'dm-3') });
    expect(store.one('SELECT 1 FROM chat_route WHERE chat_id = ?', `person:${other}`)).toBeNull();
  });

  test('a split leaves the chosen route behind: the chat goes back to the latest message’s', async () => {
    const pid = store.splitIdentity(idn('discord', 'k-3'))!;
    expect(nick(idn('discord', 'k-3'))).toBe('Kit three');
    expect(store.one('SELECT name, name_source FROM person WHERE id = ?', pid)).toEqual({ name: 'Kit three', name_source: 'network' });
    expect(kitName().name).toBe('Kit');
    expect((await chat()).route?.why).toBe('latest');
  });
});

describe('faces: one account shows them, its name and its picture', () => {
  const kitRow = () => store.one<{ name: string; avatar_url: string | null; face_id: string; face_pinned: number }>('SELECT name, avatar_url, face_id, face_pinned FROM person WHERE id = ?', kit)!;
  const exe = idn('discord', 'k-exe');
  const work = idn('discord', 'k-work');
  const sigKit = idn('signal', 'aci-kit');

  test('a merged person’s picture follows their face’s, and comes from another of theirs while it has none', () => {
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe, face_pinned: 0 });
    // kit.exe has no picture: Kit (work)'s stands in, until kit.exe has one, and then follows it.
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-work', handle: 'kit.work', displayName: 'Kit (work)', avatarUrl: 'https://cdn.example/work.png' } });
    expect(kitRow().avatar_url).toBe('https://cdn.example/work.png');
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-exe', handle: 'kit.exe', displayName: 'Kit', avatarUrl: 'https://cdn.example/exe1.png' } });
    expect(kitRow().avatar_url).toBe('https://cdn.example/exe1.png');
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-exe', handle: 'kit.exe', displayName: 'Kit', avatarUrl: 'https://cdn.example/exe2.png' } });
    expect(kitRow()).toMatchObject({ name: 'Kit', avatar_url: 'https://cdn.example/exe2.png' });
    // Another account's new name or picture does not change them.
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-work', handle: 'kit.work', displayName: 'K at work', avatarUrl: 'https://cdn.example/work2.png' } });
    expect(kitRow()).toMatchObject({ name: 'Kit', avatar_url: 'https://cdn.example/exe2.png' });
  });

  test('you choose their face: name and picture both come from it, and null lets the hub choose again', async () => {
    let r = await call('PATCH', `/api/persons/${kit}`, { face: work });
    expect(r.status).toBe(200);
    expect(kitRow()).toEqual({ name: 'K at work', avatar_url: 'https://cdn.example/work2.png', face_id: work, face_pinned: 1 });
    const view = store.personView(store.one('SELECT * FROM person WHERE id = ?', kit)!);
    expect(view).toMatchObject({ name: 'K at work', faceId: work, facePinned: true });
    // Another person's account, a bad value, nobody.
    expect((await call('PATCH', `/api/persons/${kit}`, { face: idn('discord', 'solo') })).status).toBe(400);
    expect((await call('PATCH', `/api/persons/${kit}`, { face: 3 })).status).toBe(400);
    expect((await call('PATCH', '/api/persons/per_nobody', { face: work })).status).toBe(404);
    // Chosen again: the one talked with last (Kit on Signal and kit.work both at 3000, kit.exe's DM at 4000).
    r = await call('PATCH', `/api/persons/${kit}`, { face: null });
    expect(r.status).toBe(200);
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe, face_pinned: 0 });
  });

  test('a nickname on another account names only it, even when the hub chooses again', async () => {
    await call('PATCH', `/api/identities/${sigKit}`, { nickname: 'Kit, raid nights' });
    expect(kitRow().name).toBe('Kit');
    await call('PATCH', `/api/persons/${kit}`, { face: null });
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe });
    await call('PATCH', `/api/identities/${sigKit}`, { nickname: null });
  });

  test('a picture from another account: refused whole when either account is not theirs, and cleared once made main', async () => {
    const before = kitRow();
    expect((await call('PATCH', `/api/persons/${kit}`, { face: work, picture: idn('discord', 'solo') })).status).toBe(400);
    expect(kitRow()).toEqual(before);
    expect((await call('PATCH', `/api/persons/${kit}`, { picture: 7 })).status).toBe(400);
    expect((await call('PATCH', `/api/persons/${kit}`, { picture: work })).status).toBe(200);
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe, avatar_url: 'https://cdn.example/work2.png' });
    await call('PATCH', `/api/persons/${kit}`, { face: work });
    expect(store.one('SELECT picture_identity_id FROM person WHERE id = ?', kit)).toEqual({ picture_identity_id: null });
    await call('PATCH', `/api/persons/${kit}`, { face: null });
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe, face_pinned: 0, avatar_url: 'https://cdn.example/exe2.png' });
  });

  test('a name of your choosing: one account’s nickname, display name or handle, checked whole before it is saved', async () => {
    const before = kitRow();
    // Not theirs, a field that is not a name, a name the account lacks (kit.exe has no nickname): refused, nothing saved.
    expect((await call('PATCH', `/api/persons/${kit}`, { picture: work, nameFrom: { identityId: idn('discord', 'solo'), field: 'handle' } })).status).toBe(400);
    expect((await call('PATCH', `/api/persons/${kit}`, { nameFrom: { identityId: work, field: 'avatar' } })).status).toBe(400);
    expect((await call('PATCH', `/api/persons/${kit}`, { nameFrom: { identityId: exe, field: 'nickname' } })).status).toBe(400);
    expect((await call('PATCH', `/api/persons/${kit}`, { nameFrom: 'kit.work' })).status).toBe(400);
    expect(kitRow()).toEqual(before);
    // Another account's handle names them; their face and picture stay.
    expect((await call('PATCH', `/api/persons/${kit}`, { nameFrom: { identityId: work, field: 'handle' } })).status).toBe(200);
    expect(kitRow()).toMatchObject({ name: 'kit.work', face_id: exe, avatar_url: before.avatar_url });
    expect(store.personView(store.one('SELECT * FROM person WHERE id = ?', kit)!).nameFrom).toEqual({ identityId: work, field: 'handle' });
    // Null: the face's name again.
    expect((await call('PATCH', `/api/persons/${kit}`, { nameFrom: null })).status).toBe(200);
    expect(kitRow()).toEqual(before);
    expect(store.personView(store.one('SELECT * FROM person WHERE id = ?', kit)!).nameFrom).toBeUndefined();
  });

  test('your nickname for the person: no account’s, over every name of theirs, and a pick from their names takes its place', async () => {
    const before = kitRow();
    const view = () => store.personView(store.one('SELECT * FROM person WHERE id = ?', kit)!);
    expect((await call('PATCH', `/api/persons/${kit}`, { nickname: 7 })).status).toBe(400);
    // It replaces a name chosen from an account, and no account gets it.
    await call('PATCH', `/api/persons/${kit}`, { nameFrom: { identityId: work, field: 'handle' } });
    expect((await call('PATCH', `/api/persons/${kit}`, { nickname: '  Kit the Tester ' })).status).toBe(200);
    expect(kitRow()).toMatchObject({ name: 'Kit the Tester', face_id: exe, avatar_url: before.avatar_url });
    expect(view()).toMatchObject({ name: 'Kit the Tester', nickname: 'Kit the Tester' });
    expect(view().nameFrom).toBeUndefined();
    expect(store.one('SELECT COUNT(*) AS n FROM identity WHERE person_id = ? AND nickname IS NOT NULL', kit)).toEqual({ n: 0 });
    // It stays over their accounts' names as they change, and when the hub chooses their face again.
    await call('PATCH', `/api/persons/${kit}`, { face: null });
    expect(kitRow().name).toBe('Kit the Tester');
    // A name picked from theirs takes its place.
    await call('PATCH', `/api/persons/${kit}`, { nameFrom: { identityId: work, field: 'handle' } });
    expect(view()).toMatchObject({ name: 'kit.work', nameFrom: { identityId: work, field: 'handle' } });
    expect(view().nickname).toBeUndefined();
    // Set again, then taken away (null or ''): the face's name again.
    await call('PATCH', `/api/persons/${kit}`, { nickname: 'Kit the Tester' });
    expect((await call('PATCH', `/api/persons/${kit}`, { nickname: '' })).status).toBe(200);
    expect(kitRow()).toEqual(before);
    expect(view().nickname).toBeUndefined();
  });

  test('a merge keeps the kept one’s nickname for the person, else takes the other’s', () => {
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-nick', handle: 'kit.nick', displayName: 'Kit Nick' } });
    const other = store.ensurePerson(idn('discord', 'k-nick'));
    store.setPersonNickname(other, 'Kitten');
    store.mergePersons(kit, other);
    expect(kitRow().name).toBe('Kitten');
    store.setPersonNickname(kit, null);
    store.splitIdentity(idn('discord', 'k-nick'));
    expect(kitRow().name).toBe('Kit');
  });

  test('splitting off their face: another of theirs shows them, with its own picture', () => {
    store.ingest(main, { t: 'identity', identity: { nativeId: 'k-solo', handle: 'kit.solo', displayName: 'Kit Solo', avatarUrl: 'https://cdn.example/solo.png' } });
    const solo = idn('discord', 'k-solo');
    const other = store.ensurePerson(solo);
    store.mergePersons(kit, other);
    // The one kept keeps its face.
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe });
    store.setPersonFace(kit, solo);
    expect(kitRow()).toMatchObject({ name: 'Kit Solo', avatar_url: 'https://cdn.example/solo.png', face_pinned: 1 });
    const pid = store.splitIdentity(solo)!;
    expect(kitRow()).toMatchObject({ name: 'Kit', face_id: exe, face_pinned: 0, avatar_url: 'https://cdn.example/exe2.png' });
    expect(store.one('SELECT name, avatar_url FROM person WHERE id = ?', pid)).toEqual({ name: 'Kit Solo', avatar_url: 'https://cdn.example/solo.png' });
  });
});

test('faces, once: a merged person is shown by the account they are named after, and takes its picture', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-faces-'));
  try {
    const path = join(d2, 'hub.sqlite');
    let s = new Store(path, mediaSigner('s'));
    const a = s.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    const fact = (id: string, name: string, pic: string) => s.ingest(s.account(a.id)!, { t: 'identity', identity: { nativeId: id, handle: name.toLowerCase(), displayName: name, avatarUrl: pic } });
    fact('f1', 'Fay', 'https://cdn.example/f1.png');
    fact('f2', 'Fae', 'https://cdn.example/f2.png');
    const i = (n: string) => hubId('idn', 'discord', n);
    const fay = s.ensurePerson(i('f1'));
    s.mergePersons(fay, s.ensurePerson(i('f2')));
    // As a hub from before faces: named after Fae (by handle), the picture left from before, no face.
    s.db.query(`UPDATE person SET name = '@fae', avatar_url = 'https://cdn.example/stale.png', face_id = NULL WHERE id = ?`).run(fay);
    s.db.query(`DELETE FROM meta WHERE key = 'person_faces'`).run();
    s.db.close();
    s = new Store(path, mediaSigner('s'));
    expect(s.one('SELECT name, avatar_url, face_id FROM person WHERE id = ?', fay)).toEqual({ name: 'Fae', avatar_url: 'https://cdn.example/f2.png', face_id: i('f2') });
    s.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

test('where old names came from: merged under an account’s name is a merge, anything else a nickname, on their account', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-names-'));
  try {
    const path = join(d2, 'hub.sqlite');
    let s = new Store(path, mediaSigner('s'));
    const a = s.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    for (const [id, name] of [['u1', 'Ann'], ['u2', 'Bo'], ['u3', 'Cy']]) s.ingest(s.account(a.id)!, { t: 'identity', identity: { nativeId: id, handle: name.toLowerCase(), displayName: name } });
    const pid = (n: string) => s.ensurePerson(hubId('idn', 'discord', n));
    const [ann, bo, cy] = [pid('u1'), pid('u2'), pid('u3')];
    // As a hub from before name_source wrote them: renamed (Bo), merged under a handle (Ann), untouched (Cy).
    s.db.query(`UPDATE person SET manual = 1, name = 'Bobby' WHERE id = ?`).run(bo);
    s.db.query(`UPDATE person SET manual = 1, name = '@ann' WHERE id = ?`).run(ann);
    s.db.query(`UPDATE person SET name_source = 'network'`).run();
    s.db.query(`DELETE FROM meta WHERE key IN ('name_source_set', 'nicknames_by_account')`).run();
    s.db.close();
    s = new Store(path, mediaSigner('s'));
    const src = (id: string) => s.one<{ name: string; name_source: string }>('SELECT name, name_source FROM person WHERE id = ?', id)!;
    // Bobby was a nickname of the person's, and is their one account's now.
    expect([src(ann), src(bo), src(cy)]).toEqual([
      { name: '@ann', name_source: 'merge' },
      { name: 'Bobby', name_source: 'network' },
      { name: 'Cy', name_source: 'network' },
    ]);
    expect(s.identitiesByIds([hubId('idn', 'discord', 'u2')])[0].nickname).toBe('Bobby');
    s.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

test('nicknames move onto the accounts, once: a named person’s name goes to each of their accounts without one', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-nicks-'));
  try {
    const path = join(d2, 'hub.sqlite');
    let s = new Store(path, mediaSigner('s'));
    const a = s.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    for (const [id, name] of [['v1', 'Dee'], ['v2', 'Dee two'], ['v3', 'Dee three'], ['w1', 'Eve']]) s.ingest(s.account(a.id)!, { t: 'identity', identity: { nativeId: id, handle: name.toLowerCase().replace(' ', '.'), displayName: name } });
    const i = (n: string) => hubId('idn', 'discord', n);
    const pid = (n: string) => s.ensurePerson(i(n));
    const [dee, eve] = [pid('v1'), pid('w1')];
    s.mergePersons(dee, pid('v2'));
    s.mergePersons(dee, pid('v3'));
    s.setIdentityNickname(i('v3'), 'D3');
    // As a hub from before 2026-11-11 wrote them: a nickname on the person (Dee as "Deedee", Eve as "Evie").
    s.db.query(`UPDATE person SET name = 'Deedee', name_source = 'user' WHERE id = ?`).run(dee);
    s.db.query(`UPDATE person SET name = 'Evie', name_source = 'user', manual = 1 WHERE id = ?`).run(eve);
    s.db.query(`DELETE FROM meta WHERE key = 'nicknames_by_account'`).run();
    s.db.close();
    s = new Store(path, mediaSigner('s'));
    const nick = (n: string) => s.identitiesByIds([i(n)])[0].nickname;
    expect([nick('v1'), nick('v2'), nick('v3'), nick('w1')]).toEqual(['Deedee', 'Deedee', 'D3', 'Evie']);
    const row = (id: string) => s.one('SELECT name, name_source, manual FROM person WHERE id = ?', id);
    expect(row(dee)).toEqual({ name: 'Deedee', name_source: 'merge', manual: 1 });
    expect(row(eve)).toEqual({ name: 'Evie', name_source: 'network', manual: 0 });
    expect(s.one(`SELECT COUNT(*) AS n FROM person WHERE name_source = 'user'`)).toEqual({ n: 0 });
    // Once: a name set the old way afterwards stays as it is.
    s.db.query(`UPDATE person SET name_source = 'user' WHERE id = ?`).run(eve);
    s.db.close();
    s = new Store(path, mediaSigner('s'));
    expect(s.one('SELECT name_source FROM person WHERE id = ?', eve)).toEqual({ name_source: 'user' });
    s.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

test('a picture account: their picture from one account, their name from their face, until cleared or split off', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-main-'));
  try {
    const s = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
    const a = s.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    const acc = () => s.account(a.id)!;
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'r1', handle: 'rowan.k', displayName: 'Rowan', avatarUrl: 'https://pics.example/r1.png' } });
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'r2', handle: 'rkestrel', displayName: 'rowan kestrel', avatarUrl: 'https://pics.example/r2.png' } });
    const [r1, r2] = [hubId('idn', 'discord', 'r1'), hubId('idn', 'discord', 'r2')];
    const pid = s.ensurePerson(r1);
    s.mergePersons(pid, s.ensurePerson(r2));
    const row = () => s.one<{ name: string; avatar_url: string }>('SELECT name, avatar_url FROM person WHERE id = ?', pid)!;

    // Their main account (a pinned face) names them; the picture can come from another of theirs, and follows it.
    expect(s.setPersonFace(pid, r2)).toBe(true);
    expect(s.setPersonPicture(pid, r1)).toBe(true);
    expect(row()).toEqual({ name: 'rowan kestrel', avatar_url: 'https://pics.example/r1.png' });
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'r1', handle: 'rowan.k', displayName: 'Rowan', avatarUrl: 'https://pics.example/r1b.png' } });
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'r2', handle: 'rkestrel', displayName: 'Rowan K', avatarUrl: 'https://pics.example/r2b.png' } });
    expect(row()).toEqual({ name: 'Rowan K', avatar_url: 'https://pics.example/r1b.png' });
    const view = s.personView(s.one('SELECT * FROM person WHERE id = ?', pid)!);
    expect(view).toMatchObject({ faceId: r2, facePinned: true, pictureIdentityId: r1 });

    // Cleared, the face's picture again.
    s.setPersonPicture(pid, null);
    expect(row()).toEqual({ name: 'Rowan K', avatar_url: 'https://pics.example/r2b.png' });
    // Not theirs: refused.
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'z9', handle: 'z9', displayName: 'Zed' } });
    expect(s.setPersonPicture(pid, hubId('idn', 'discord', 'z9'))).toBe(false);

    // Split off, the picture account no longer gives them its picture.
    s.setPersonPicture(pid, r1);
    s.splitIdentity(r1);
    expect(s.one('SELECT picture_identity_id FROM person WHERE id = ?', pid)).toEqual({ picture_identity_id: null });
    expect(row()).toEqual({ name: 'Rowan K', avatar_url: 'https://pics.example/r2b.png' });
    s.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

test('a chosen name follows its account, gives way to the face’s while the account lacks it, and goes when split off', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-name-'));
  try {
    const s = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
    const a = s.createAccount({ network: 'discord', label: 'x', color: '#000', adapter: 'discord' });
    const acc = () => s.account(a.id)!;
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'm1', handle: 'mira.j', displayName: 'Mira' } });
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'm2', handle: 'mjay', displayName: 'mira jay' } });
    const [m1, m2] = [hubId('idn', 'discord', 'm1'), hubId('idn', 'discord', 'm2')];
    const name = (pid: string) => (s.one<{ name: string }>('SELECT name FROM person WHERE id = ?', pid)!).name;

    // One account: your nickname names them, until you choose its display name or its handle.
    const solo = s.ensurePerson(m1);
    s.setIdentityNickname(m1, 'Mimi');
    expect(name(solo)).toBe('Mimi');
    expect(s.setPersonName(solo, { identityId: m1, field: 'display' })).toBe(true);
    expect(name(solo)).toBe('Mira');
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'm1', handle: 'mira.j', displayName: 'Mira J' } });
    expect(name(solo)).toBe('Mira J');
    s.setPersonName(solo, { identityId: m1, field: 'handle' });
    expect(name(solo)).toBe('mira.j');
    expect(s.setPersonName(solo, null)).toBe(true);
    expect(name(solo)).toBe('Mimi');

    // Several: another account's name, whatever the face; while it lacks that name, the face's shows.
    const pid = solo;
    s.mergePersons(pid, s.ensurePerson(m2));
    s.setPersonFace(pid, m1);
    expect(s.setPersonName(pid, { identityId: m2, field: 'nickname' })).toBe(false);
    s.setIdentityNickname(m2, 'MJ');
    expect(s.setPersonName(pid, { identityId: m2, field: 'nickname' })).toBe(true);
    expect(name(pid)).toBe('MJ');
    s.setIdentityNickname(m2, null);
    expect(name(pid)).toBe('Mimi');
    s.setIdentityNickname(m2, 'MJ');
    expect(name(pid)).toBe('MJ');

    // Not theirs: refused. Split off: the choice goes with it.
    s.ingest(acc(), { t: 'identity', identity: { nativeId: 'z9', handle: 'z9', displayName: 'Zed' } });
    expect(s.setPersonName(pid, { identityId: hubId('idn', 'discord', 'z9'), field: 'display' })).toBe(false);
    s.splitIdentity(m2);
    expect(s.one('SELECT name_identity_id, name_field FROM person WHERE id = ?', pid)).toEqual({ name_identity_id: null, name_field: null });
    expect(name(pid)).toBe('Mimi');
    s.db.close();
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});

test('your own person: default name, chosen account name, main account, picture, and arrange self display settings', async () => {
  const d2 = mkdtempSync(join(tmpdir(), 'dither-self-'));
  let hub: HubServer | null = null;
  try {
    const store = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
    const a1 = store.createAccount({ network: 'discord', label: 'dc', color: '#5865f2', adapter: 'discord' });
    const a2 = store.createAccount({ network: 'signal', label: 'sg', color: '#3a76f0', adapter: 'signal' });
    store.ingest(store.account(a1.id)!, { t: 'status', status: 'online', self: { nativeId: 'self-dc', handle: 'robin.dc', displayName: 'Robin DC', avatarUrl: 'https://cdn.example/self-dc.png', isSelf: true } });
    store.ingest(store.account(a2.id)!, { t: 'status', status: 'online', self: { nativeId: 'self-sg', handle: '+15550199', displayName: 'Robin SG', avatarUrl: 'https://cdn.example/self-sg.png', isSelf: true } });
    const selfId = store.one<{ id: string }>('SELECT id FROM person WHERE is_self = 1')!.id;
    const dcId = hubId('idn', 'discord', 'self-dc');
    const sgId = hubId('idn', 'signal', 'self-sg');
    const row = () => store.one<{ name: string; avatar_url: string | null; face_id: string | null; face_pinned: number; nickname: string | null }>('SELECT name, avatar_url, face_id, face_pinned, nickname FROM person WHERE id = ?', selfId)!;
    // Initial face and picture are populated from your own identities.
    expect(row().face_id).toBe(dcId);
    expect(row().avatar_url).toBe('https://cdn.example/self-dc.png');

    const sup = { authorize: () => null, online: () => true, command: async () => ({}) } as any;
    hub = new HubServer(store, sup, new Triage(store), { port: 0, hostname: '127.0.0.1', dataDir: d2, webDist: d2, open: true, secret: 's' });
    const base = `http://127.0.0.1:${hub.start().port}`;
    const patch = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    // Custom default name overrides account names without touching individual identities.
    expect((await patch(`/api/persons/${selfId}`, { nickname: '  Robin  ' })).status).toBe(200);
    expect(row()).toMatchObject({ name: 'Robin', nickname: 'Robin', face_id: dcId });
    expect(store.one('SELECT nickname FROM identity WHERE id = ?', dcId)).toEqual({ nickname: null });

    // Choosing an account's name replaces the custom default name and follows that account.
    expect((await patch(`/api/persons/${selfId}`, { nameFrom: { identityId: sgId, field: 'display' } })).status).toBe(200);
    expect(row()).toMatchObject({ name: 'Robin SG', nickname: null });

    // Choosing main account and picture works on your own profile.
    expect((await patch(`/api/persons/${selfId}`, { face: sgId })).status).toBe(200);
    expect(row()).toMatchObject({ face_id: sgId, face_pinned: 1, avatar_url: 'https://cdn.example/self-sg.png' });
    expect((await patch(`/api/persons/${selfId}`, { picture: dcId })).status).toBe(200);
    expect(row().avatar_url).toBe('https://cdn.example/self-dc.png');

    // Resetting custom default name returns to the face's name.
    expect((await patch(`/api/persons/${selfId}`, { nickname: 'Custom Self' })).status).toBe(200);
    expect(row().name).toBe('Custom Self');
    expect((await patch(`/api/persons/${selfId}`, { nickname: null })).status).toBe(200);
    expect(row().name).toBe('Robin SG');

    // ArrangeSettings persists selfName and selfPicture, ignoring invalid values.
    const aRes = await patch('/api/arrange', { selfName: 'both', selfPicture: 'platform' });
    expect(aRes.status).toBe(200);
    expect(await aRes.json()).toMatchObject({ selfName: 'both', selfPicture: 'platform' });
    const badRes = await patch('/api/arrange', { selfName: 'bogus', selfPicture: 'nope' });
    expect(badRes.status).toBe(200);
    expect(await badRes.json()).toMatchObject({ selfName: 'both', selfPicture: 'platform' });

    // Existing DB backfill (selfFaceOnce): picks the account matching per_self.name and fills avatar_url.
    store.db.query(`UPDATE person SET name = 'Robin SG', avatar_url = NULL, face_id = NULL, face_pinned = 0, picture_identity_id = NULL, name_identity_id = NULL, name_field = NULL, nickname = NULL WHERE id = ?`).run(selfId);
    store.db.query(`DELETE FROM meta WHERE key = 'self_person_face'`).run();
    hub.stop();
    hub = null;
    store.db.close();
    const s2 = new Store(join(d2, 'hub.sqlite'), mediaSigner('s'));
    expect(s2.one('SELECT name, avatar_url, face_id FROM person WHERE id = ?', selfId)).toEqual({
      name: 'Robin SG',
      avatar_url: 'https://cdn.example/self-sg.png',
      face_id: sgId,
    });
    s2.db.close();
  } finally {
    hub?.stop();
    rmSync(d2, { recursive: true, force: true });
  }
});

test('ordinary history pages and context traverse tied timestamps in both directions', async () => {
  const id = cnv('discord', 'tied');
  store.ingest(main, { t: 'conversation', conversation: { nativeId: 'tied', shape: 'group', name: 'Ties' } });
  const at = 1000;
  const add = (nativeId: string, ts: number) => {
    store.ingest(main, { t: 'message', live: false, message: { nativeId, conversation: 'tied', author: 'peer', ts, body: 'hi' } });
    return hubId('msg', 'discord', nativeId);
  };
  const tied = Array.from({ length: 121 }, (_, i) => add(`tie-${i}`, at)).sort();
  // A replay at the same time cannot move the sidebar preview away from the end of the page.
  const first = store.messageView(tied[0]!)!;
  add(first.nativeId, at);
  expect(store.conversationView(id)?.lastMessage?.id).toBe(tied.at(-1));
  const all = [add('before', at - 1), ...tied, add('after', at + 1)];
  const get = async (query: string) => (await call<P.MessagePage>('GET', `/api/conversations/${id}/messages?limit=60&${query}`)).json;
  const ids = (page: P.MessagePage) => page.messages.map((m) => m.id);
  const cursor = (m: P.MessageView) => `${m.ts}:${encodeURIComponent(m.id)}`;
  const newest = await get('');
  const middle = await get('before=' + cursor(newest.messages[0]!));
  const oldest = await get('before=' + cursor(middle.messages[0]!));
  expect([...ids(oldest), ...ids(middle), ...ids(newest)]).toEqual(all);
  expect([oldest.hasMore, middle.hasMore, newest.hasMore]).toEqual([false, true, true]);
  const next = await get('after=' + cursor(oldest.messages.at(-1)!));
  const last = await get('after=' + cursor(next.messages.at(-1)!));
  expect([...ids(next), ...ids(last)]).toEqual(all.slice(3));
  expect([next.hasMore, last.hasMore]).toEqual([true, false]);
  const context = (await call<P.MessageContext>('GET', `/api/messages/${tied[60]}/context?around=2`)).json;
  expect(ids(context)).toEqual(tied.slice(58, 63));
  expect(context).toMatchObject({ hasMore: true, hasNewer: true });
  expect(ids(await get('before=' + at))).toEqual(all.slice(0, 1));
  expect(ids(await get('after=' + at))).toEqual(all.slice(-1));

  // A fresh history row with the same time as the edge has no journal entry. A delta can still find it.
  hub.flush();
  const { v, epoch, seq } = store.journal.position();
  const t = { key: 'c:' + id, seq, oldest: at, newest: at, oldestId: tied[58], newestId: tied[118] };
  const sync = async (req: P.SyncTimelineRequest) => {
    const { json } = await call<P.SyncResponse>('POST', '/api/sync', { v, epoch, timelines: [req] });
    if (json.full) throw new Error(json.reason);
    return json.timelines[0]!.messages.map((m) => m.id);
  };
  expect(await sync(t)).toEqual([...tied.slice(119), all.at(-1)!]);
  // Journal changes just outside a detached window must not move either page boundary.
  for (const mid of [tied[56], tied[60], tied[119]]) store.dirty.messages.set(mid!, false);
  hub.flush();
  expect(await sync({ ...t, newer: false })).toEqual([tied[60]!]);
  // At the live end a tied arrival sorting earlier must reach the client too.
  expect(await sync(t)).toEqual([tied[56]!, tied[60]!, ...tied.slice(119), all.at(-1)!]);
});
