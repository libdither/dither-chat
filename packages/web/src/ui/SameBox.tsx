/**
 * A profile's "Maybe the same person" card (docs/same-person.md): the Same person? suggestions with this person in
 * them, with why, Merge and Not the same. The whole list is at People → Same person?.
 */
import type * as P from '@dither-chat/protocol';
import { MATCH_STRONG } from '@dither-chat/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, go, toast } from '../state.ts';
import { Avatar, NetBadge } from './bits.tsx';
import { Icon } from './icons.tsx';
import { Card } from './ProfileShell.tsx';

interface SideMatches {
  suggestions: P.MatchSuggestion[];
  faint: P.MatchSuggestion[];
  busy: string | null;
  merge: (s: P.MatchSuggestion) => Promise<void>;
  no: (s: P.MatchSuggestion) => Promise<void>;
}

/** Shared `/api/matches?side=` state for a profile's "Maybe the same person" card and Accounts merge box. */
export function useSideMatches(side: string | null): SideMatches {
  const [suggestions, setSuggestions] = useState<P.MatchSuggestion[]>([]);
  const [faint, setFaint] = useState<P.MatchSuggestion[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (!side) {
      setSuggestions([]);
      setFaint([]);
      return;
    }
    let alive = true;
    const load = () =>
      api<P.MatchesView>(`/api/matches?side=${encodeURIComponent(side)}`)
        .then((v) => {
          if (!alive) return;
          setSuggestions(v.suggestions);
          setFaint(v.faint ?? []);
          if (v.running) timer.current = setTimeout(load, 2000);
        })
        .catch(() => {
          if (!alive) return;
          setSuggestions([]);
          setFaint([]);
        });
    void load();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [side]);
  const drop = (key: string) => {
    setSuggestions((xs) => xs.filter((x) => x.key !== key));
    setFaint((xs) => xs.filter((x) => x.key !== key));
  };
  const merge = async (s: P.MatchSuggestion) => {
    setBusy(s.key);
    try {
      const r = await api<{ person: string; undoId?: string }>('/api/matches/merge', { body: { sides: [s.a.id, s.b.id] } });
      drop(s.key);
      toast(
        {
          kind: 'info',
          title: 'Merged',
          body: `${s.a.name} and ${s.b.name} are one person now.`,
          ...(r.undoId
            ? {
                actionLabel: 'Undo',
                action: () =>
                  void api('/api/matches/unmerge', { body: { undoId: r.undoId } }).then(
                    () => toast({ kind: 'info', title: 'Undone', body: `${s.a.name} and ${s.b.name} are separate again.` }, 4000),
                    (e) => toast({ kind: 'error', title: 'Could not undo merge', body: (e as Error).message }),
                  ),
              }
            : {}),
        },
        6000,
      );
      go({ view: 'profile', person: r.person });
    } catch (e) {
      toast({ kind: 'error', title: 'Could not merge', body: (e as Error).message });
    }
    setBusy(null);
  };
  const no = async (s: P.MatchSuggestion) => {
    setBusy(s.key);
    const inSugs = suggestions.some((x) => x.key === s.key);
    const inFaint = faint.some((x) => x.key === s.key);
    try {
      await api('/api/matches/decide', { body: { key: s.key, decision: 'no' } });
      drop(s.key);
      toast(
        {
          kind: 'info',
          title: 'Not the same',
          body: `${s.a.name} and ${s.b.name} won't be suggested together again.`,
          actionLabel: 'Undo',
          action: () =>
            void api('/api/matches/decide', { body: { key: s.key, undo: true } }).then(
              () => {
                if (inSugs) setSuggestions((xs) => (xs.some((x) => x.key === s.key) ? xs : [s, ...xs]));
                if (inFaint) setFaint((xs) => (xs.some((x) => x.key === s.key) ? xs : [s, ...xs]));
                toast({ kind: 'info', title: 'Undone', body: 'Suggestion restored.' }, 4000);
              },
              (e) => toast({ kind: 'error', title: 'Could not undo that', body: (e as Error).message }),
            ),
        },
        6000,
      );
    } catch (e) {
      toast({ kind: 'error', title: 'Could not save that', body: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  return { suggestions, faint, busy, merge, no };
}

const ICON: Record<P.MatchEvidenceKind, string> = {
  claims: 'link',
  contact: 'phone',
  bridge: 'merge',
  picture: 'image',
  name: 'idBadge',
  friends: 'users',
  bio: 'fileText',
  handoff: 'repeat',
  model: 'sparkles',
  against: 'alert',
};

/** `side`: the person's id, or the identity's when no person holds it. */
export function SameBox({ side, matches }: { side: string; matches: SideMatches }) {
  const list = matches.suggestions.slice(0, 4);
  if (!list.length) return null;
  return (
    <Card title="Maybe the same person" icon="merge" count={list.length} extra={<button class="link-btn" onClick={() => go({ view: 'people', same: true })}>All</button>}>
      {list.map((s) => {
        const other = s.a.id === side ? s.b : s.a;
        return (
          <div class="pf-same-row">
            <button class="sp-side" onClick={() => go(other.id.startsWith('per_') ? { view: 'profile', person: other.id } : { view: 'profile', identity: other.id })}>
              <Avatar id={other.id} name={other.name} url={other.avatar} size={32} />
              <span class="sp-side-text">
                <b>{other.name}</b>
                <span class="sp-ids">
                  {other.identities.slice(0, 3).map((i) => (
                    <span class="sp-id">
                      <NetBadge network={i.network} size={12} />
                      <span>{i.handle ?? i.name ?? ''}</span>
                    </span>
                  ))}
                </span>
              </span>
            </button>
            <span class={`sp-odds ${s.p >= MATCH_STRONG ? 'strong' : s.p >= 0.6 ? 'mid' : 'weak'}`} style={{ '--p': String(s.p) }}>
              {Math.round(s.p * 100)}%
            </span>
            <ul class="sp-evs">
              {s.evidence.slice(0, 3).map((e) => (
                <li class={`sp-ev ${e.weight < 0 ? 'against' : e.weight >= 4 ? 'strong' : ''}`}>
                  <Icon name={ICON[e.kind]} size={13} />
                  <span>{e.text}</span>
                </li>
              ))}
            </ul>
            <div class="sp-actions">
              <button class="btn small" disabled={matches.busy === s.key} onClick={() => void matches.merge(s)}>
                <Icon name="merge" size={14} /> Merge
              </button>
              <button class="btn small ghost" disabled={matches.busy === s.key} onClick={() => void matches.no(s)}>
                Not the same
              </button>
            </div>
          </div>
        );
      })}
    </Card>
  );
}
