import type * as P from '@dither-chat/protocol';
import { http, NETWORK_META, RULE_LABEL, RULE_LEVELS } from '@dither-chat/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { AUTOMATIC, AUTOMATIC_HELP, RULE_HELP, authorName, communitiesOf, convLabel, convTitle, deepLink, directsOf, effectiveLevel, faceOf, identityName, kindLabel, linkOpensIn, netName, placeConv, ruleHelp, ruleIcon, ruleName, ruleOn, threadsOf, threadWords } from '../model.ts';
import { callEndpoint, accountsRev, convNamesRev, convRev, db, globalRulesRev, identitiesRev, isSelfIdentity, mailRev, rulesRev, setRule, spacesRev } from '../state.ts';
import { AccountChip, Avatar, NetBadge, NetGlyph } from './bits.tsx';
import { Icon } from './icons.tsx';
import { LazyPicker } from './kit/lazy.tsx';
import { HeadOrb } from './Offline.tsx';
import { detailsShown, showDetails } from './Pager.ts';
import { Menuable } from './menuState.tsx';
import { identityMenu } from './menus.tsx';
import { useNavigation } from './navigation.tsx';
import { ableAccount, threadDialog } from '../threads.ts';

function Section({ title, children }: { title: string; children: any }) {
  return (
    <section class="det-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function Copyable({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  return (
    <button
      class="native-id"
      title="Copy"
      onClick={() => {
        navigator.clipboard?.writeText(text);
        setDone(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setDone(false);
        }, 1200);
      }}
    >
      <code>{text}</code>
      <Icon name={done ? 'check' : 'link'} size={12} />
    </button>
  );
}

const ORDER = ['this conversation', 'thread parent', 'section', 'server / space', 'account'];

export function ConversationDetails({ convId }: { convId: string }) {
  const nav = useNavigation();
  const c = db.conversations.get(convId);
  if (c) convRev(c.id).value;
  else convNamesRev.value;
  rulesRev.value;
  globalRulesRev.value;
  identitiesRev.value;
  accountsRev.value;
  spacesRev.value;
  if (!c) return null;
  const eff = effectiveLevel(c);
  const own = ruleOn('conversation', c.id);
  const base = placeConv(c);
  const coms = communitiesOf(c);
  const link = deepLink(c);
  const parts = c.participantIds.map((id) => db.identities.get(id)).filter((i): i is P.IdentityView => !!i);
  const threads = threadsOf(c.id);
  const words = threadWords(c);
  return (
    <aside class="details">
      <header class="det-head">
        <span class="det-net" style={{ '--net': NETWORK_META[c.network].color } as any}>
          <NetBadge network={c.network} size={28} />
        </span>
        <div>
          <h2>{convLabel(c)}</h2>
          <span class="det-kind">{kindLabel(c)}</span>
        </div>
        {detailsShown() && <HeadOrb />}
        <button class="icon-btn" onClick={() => showDetails(false)} aria-label="Close details">
          <Icon name="x" />
        </button>
      </header>
      <div class="det-scroll">
        <button class="btn ghost small det-about" onClick={() => nav.openAbout('conversation', c.id)}>
          <Icon name="info" size={13} /> About and settings
        </button>
        {c.shape === 'direct' && c.peerPersonId && (
          <div class="btn-row phone-only">
            <button class="btn ghost small" onClick={() => nav.go({ view: 'profile', person: c.peerPersonId! })}>
              <Icon name="info" size={13} /> Profile
            </button>
          </div>
        )}
        <Section title="Source">
          <dl class="kv">
            <dt>Network</dt>
            <dd>
              <NetGlyph network={c.network} size={12} /> {netName(c.network)}
              {c.encrypted && (
                <span class="det-e2ee">
                  <Icon name="lock" size={11} /> end-to-end encrypted
                </span>
              )}
            </dd>
            <dt>Seen through</dt>
            <dd class="det-accs">
              {c.vantages.map((v) => {
                const a = db.accounts.get(v.accountId);
                return a ? (
                  <span class="det-acc">
                    <AccountChip account={a} small />
                    <span class={`status-dot ${a.status}`} title={a.status} />
                    {v.unread > 0 && <small>{v.unread} unread</small>}
                  </span>
                ) : null;
              })}
            </dd>
            {coms.length > 0 && (
              <>
                <dt>{coms.length > 1 ? 'In spaces' : NETWORK_META[c.network].spaceNoun === 'server' ? 'Server' : 'Space'}</dt>
                <dd>
                  {coms.map((s) => (
                    <button class="link-btn" onClick={() => nav.go({ view: 'space', space: s.id })}>
                      {s.name}
                    </button>
                  ))}
                  {base.spaceIds.length > 1 && <small class="det-note">This room is listed in {base.spaceIds.length} spaces; Matrix containment is a graph, not a tree.</small>}
                </dd>
              </>
            )}
            {base !== c && (
              <>
                <dt>Thread of</dt>
                <dd>
                  <button class="link-btn" onClick={() => nav.openConv(base)}>
                    {convLabel(base)}
                  </button>
                </dd>
              </>
            )}
            <dt>Native id</dt>
            <dd>
              <Copyable text={c.nativeId} />
            </dd>
          </dl>
          {link && (
            <a class="btn ghost small" href={link} target="_blank" rel="noreferrer">
              <Icon name="external" size={13} /> {`Open in ${linkOpensIn(c.network)}`}
            </a>
          )}
        </Section>

        <Section title="Notifications">
          <div class={`det-level ${eff.rule ?? 'auto'}`}>
            <Icon name={ruleIcon(eff.rule)} size={18} />
            <div>
              <b>{ruleName(eff.rule)}</b>
              <small>{eff.rule === null ? `${AUTOMATIC_HELP}. ${eff.source}` : `${ruleHelp(eff.rule)}. ${eff.explicit ? 'Set on' : 'From'} ${eff.source}`}</small>
            </div>
          </div>
          <div class="level-row">
            <button class={`chip-btn ${own === null ? 'on' : ''}`} data-rule="" onClick={() => setRule('conversation', c.id, null)} title={AUTOMATIC_HELP}>
              <Icon name={ruleIcon(null)} size={13} /> {AUTOMATIC}
            </button>
            {RULE_LEVELS.map((l) => (
              <button class={`chip-btn ${own === l ? 'on' : ''}`} data-rule={l} onClick={() => setRule('conversation', c.id, l)} title={RULE_HELP[l]}>
                <Icon name={ruleIcon(l)} size={13} /> {RULE_LABEL[l]}
              </button>
            ))}
          </div>
          <details class="det-order">
            <summary>How it is chosen</summary>
            <ol>
              {ORDER.map((o) => (
                <li>{o}</li>
              ))}
            </ol>
            <p>
              The most specific rule wins. With none it is Automatic: a DM, a message about you or a chat you take part in is a conversation, what reads as urgent there is an alert, and the rest reaches the list when it
              is important enough. A place muted on its network is kept to the list. People set to always alert still alert anywhere but in a muted place; a keyword makes a message about you, like a mention.
            </p>
          </details>
        </Section>

        {parts.length > 0 && (
          <Section title={c.shape === 'direct' ? 'Person' : `Members (${parts.length})`}>
            <div class="members">
              {parts.map((i) => {
                const p = i.personId ? db.persons.get(i.personId) : null;
                const self = isSelfIdentity(i.id);
                const face = faceOf(i.id);
                const name = authorName(i.id);
                return (
                  <Menuable build={(scope) => identityMenu(i.id, scope)}>{(ctx) => <button class="member" onClick={() => nav.openProfile(i.id)} {...ctx}>
                    <Avatar id={face.id || i.id} name={name} url={face.url} size={28} />
                    <span>
                      <b>{self ? `${name} (you)` : name}</b>
                      <small>{i.handle ?? i.nativeId}</small>
                    </span>
                    {p && !self && p.identityIds.length > 1 && (
                      <span class="member-nets" title="Also reachable on">
                        {[...new Set(p.identityIds.map((x) => db.identities.get(x)?.network).filter(Boolean))].map((n) => (
                          <NetBadge network={n as P.Network} size={13} />
                        ))}
                      </span>
                    )}
                  </button>}</Menuable>
                );
              })}
            </div>
          </Section>
        )}

        {(threads.length > 0 || (c.shape === 'channel' && !!ableAccount(c, 'listThreads'))) && (
          <Section title={`${words.many.replace(/^./, (x) => x.toUpperCase())} (${threads.length})`}>
            {threads.map((t) => (
              <button class="link-row" onClick={() => nav.openConv(t)}>
                <Icon name="thread" size={13} /> {convTitle(t)}
              </button>
            ))}
            {c.shape === 'channel' && c.variant !== 'voice' && c.variant !== 'stage' && ableAccount(c, 'listThreads') && (
              <button class="link-row" onClick={() => (threadDialog.value = { kind: 'browse', convId: c.id, tab: 'archived' })}>
                <Icon name="archive" size={13} /> Show {words.archived.toLowerCase()} {words.many}
              </button>
            )}
          </Section>
        )}
      </div>
    </aside>
  );
}

export function PersonDetails({ personId }: { personId: string }) {
  const nav = useNavigation();
  identitiesRev.value;
  accountsRev.value;
  rulesRev.value;
  convNamesRev.value;
  mailRev.value;
  const p = db.persons.get(personId);
  const [merging, setMerging] = useState(false);
  if (!p) return null;
  const directs = directsOf(p.id);
  for (const d of directs) convRev(d.id).value;
  const ids = p.identityIds.map((id) => db.identities.get(id)).filter((i): i is P.IdentityView => !!i);
  const always = db.rules.some((r) => r.scope === 'person' && r.target === p.id && r.level === 'all');
  const others = merging ? [...db.persons.values()].filter((x) => x.id !== p.id && !x.isSelf).sort((a, b) => a.name.localeCompare(b.name)) : [];
  return (
    <aside class="details">
      <header class="det-head">
        <Avatar id={p.id} name={p.name} url={p.avatar} size={40} />
        <div>
          <h2>{p.name}</h2>
          <span class="det-kind">
            Person · {ids.length} {ids.length === 1 ? 'identity' : 'identities'}
          </span>
        </div>
        {detailsShown() && <HeadOrb />}
        <button class="icon-btn" onClick={() => showDetails(false)} aria-label="Close details">
          <Icon name="x" />
        </button>
      </header>
      <div class="det-scroll">
        <button class="btn ghost small" onClick={() => nav.go({ view: 'profile', person: p.id })}>
          <Icon name="user" size={13} /> Full profile
        </button>
        <Section title="Identities">
          <p class="det-note">A person is hub-only: it joins identities you know are the same human. Networks never see it.</p>
          {ids.map((i) => (
            <div class="identity">
              {/* Each account by its own picture, its network on it (docs/profile.md). */}
              <Avatar id={i.id} name={identityName(i.id)} url={i.avatar} size={26} network={i.network} />
              <span>
                <b>{identityName(i.id)}</b>
                <small>
                  {netName(i.network)} · {i.handle ?? i.nativeId}
                </small>
              </span>
              {ids.length > 1 && (
                <button class="icon-btn small" title="Split this identity into its own person" onClick={() => callEndpoint(http.splitIdentity, { params: { id: i.id }, body: {} })}>
                  <Icon name="unlink" size={14} />
                </button>
              )}
            </div>
          ))}
          {merging ? (
            <LazyPicker
              value=""
              scrub={false}
              aria-label={`Merge which person into ${p.name}`}
              placeholder={`Merge which person into ${p.name}?`}
              options={others.map((o) => ({
                value: o.id,
                label: `${o.name} (${o.identityIds.map((x) => db.identities.get(x)?.network).filter(Boolean).join(', ')})`,
              }))}
              onChange={(from) => {
                if (from) callEndpoint(http.merge, { body: { into: p.id, from } }).then(() => setMerging(false));
              }}
            />
          ) : (
            <button class="btn ghost small" onClick={() => setMerging(true)}>
              <Icon name="merge" size={13} /> Merge another identity in
            </button>
          )}
        </Section>
        <Section title="Notifications">
          <label class="toggle-row">
            <input
              type="checkbox"
              checked={always}
              onChange={(e) => setRule('person', p.id, (e.target as HTMLInputElement).checked ? 'all' : null)}
            />
            <span>
              <b>Always alert</b>
              <small>Every message from {p.name} is an alert, on every network, even in busy groups.</small>
            </span>
          </label>
        </Section>
        <Section title={`Chats (${directs.length})`}>
          {directs.map((d) => (
            <button class="link-row" onClick={() => nav.go({ view: 'inbox', conv: d.id })}>
              <NetGlyph network={d.network} size={12} /> {kindLabel(d)}
              {d.vantages.map((v) => {
                const a = db.accounts.get(v.accountId);
                return a ? <AccountChip account={a} small /> : null;
              })}
            </button>
          ))}
        </Section>
      </div>
    </aside>
  );
}
