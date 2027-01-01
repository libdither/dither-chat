/**
 * Notices in the unified inbox (docs/notices.md, docs/inbox.md): every unread notice the physical attention/value
 * engine rated inbox, show, or sound joins `Attention.inbox` as an `AttentionView` with `kind: 'notice'`.
 * Reading a notice removes it immediately; below-the-list (`drop`) and muted (`silent`) notices stay out of the inbox.
 */
import type * as P from '@dither-chat/protocol';
import { inboxImportance, storedValue, type MessageValue } from '../value.ts';
import { ALERT_PIN, PIN_FOR, sameView, type AttentionSource } from '../attention.ts';
import type { Store } from '../store.ts';
import { preview } from '../preference-score.ts';
import { sourceName } from './triage.ts';

type Row = Record<string, any>;

const DAY = 86_400_000;
/** Unread notices stay in the unified inbox for at most 30 days (matching Notices retention). */
const KEEP_MS = 30 * DAY;
/** Recency half-life for unread notices so older unread notices gently settle below fresh ones. */
const HALF_LIFE_MS = 3 * DAY;

const json = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export class NoticeAttention implements AttentionSource {
  private views = new Map<string, P.AttentionView>();
  private dirty = true;

  constructor(
    private store: Store,
    private now: () => number = Date.now,
    private readily: () => P.AttentionPrefs['readily'] = () => 'learned',
  ) {}

  /** Mark notice attention dirty after an arrival, decision, or read. */
  touch() {
    this.dirty = true;
  }

  get busy(): boolean {
    return this.dirty;
  }

  private current(r: Row, now: number) {
    return preview(this.store.db, r.id, now, this.readily(), r)?.loud ??
      json<{ messageValue?: MessageValue; reasons?: { text: string }[]; shadowVal?: { estMin?: number; endorsedMin?: number; band?: string } } | null>(r.loud_view, null);
  }

  private viewOf(r: Row, now: number, lv = this.current(r, now)): P.AttentionView {
    const sv = lv?.shadowVal;
    const band = sv?.band ?? (r.decision === 'push' ? 'sound' : r.decision === 'quiet' ? 'show' : 'inbox');
    const endorsed = Math.max(0, sv?.endorsedMin ?? 0);
    const age = now - Number(r.at ?? now);
    const decay = 2 ** (-Math.max(0, age) / HALF_LIFE_MS);
    const base =
      band === 'sound'
        ? 72 + Math.min(20, endorsed * 4)
        : band === 'show'
          ? 40 + Math.min(22, endorsed * 6)
          : 18 + Math.min(22, endorsed * 8);
    const pin = r.decision === 'push' && r.delivered && age <= PIN_FOR ? ALERT_PIN : 0;
    const value = storedValue(lv?.messageValue);
    const points = value ? 18 + 72 * inboxImportance(value, age) : base * (0.35 + 0.65 * decay);
    const score = Math.round(points * 10) / 10 + pin;
    const estMin = Math.max(0.1, Math.round((typeof sv?.estMin === 'number' && sv.estMin > 0 ? sv.estMin : 0.4) * 10) / 10);
    const lvReasons = (lv?.reasons ?? []).map((x) => x.text).filter(Boolean);
    const rowReasons = json<string[]>(r.reasons, []).filter(Boolean);
    const reasons = (lvReasons.length ? lvReasons : rowReasons.length ? rowReasons : [`${sourceName(String(r.source ?? 'notice'))} notice`]).slice(0, 4);
    return {
      id: r.id,
      kind: 'notice',
      score,
      needs: true,
      reasons,
      owedSince: null,
      estMin,
      at: now,
    };
  }

  rescore(now: number, all: boolean): { items: P.AttentionView[]; removed: string[] } {
    if (!all && !this.dirty) return { items: [], removed: [] };
    this.dirty = false;
    const rows = this.store.db
      .query(
        `SELECT id, source, context, title, urgency, at, decision, importance, reasons, facts, words, loud_view, delivered, decided_at
         FROM notice
         WHERE account != 'approvals' AND unread = 1 AND at >= ? AND decision IN ('push', 'quiet', 'digest')
         ORDER BY at DESC
         LIMIT 100`,
      )
      .all(now - KEEP_MS) as Row[];
    const seen = new Set<string>();
    const items: P.AttentionView[] = [];
    const removed: string[] = [];
    for (const r of rows) {
      seen.add(r.id);
      const v = this.viewOf(r, now);
      const prev = this.views.get(r.id);
      if (!prev || !sameView(prev, v)) {
        this.views.set(r.id, v);
        items.push(v);
      }
    }
    for (const id of [...this.views.keys()]) {
      if (!seen.has(id)) {
        this.views.delete(id);
        removed.push(id);
      }
    }
    return { items, removed };
  }

  view(id: string): P.AttentionView | undefined {
    return this.views.get(id);
  }

  list(): P.AttentionView[] {
    return [...this.views.values()];
  }

  explain(id: string, now = this.now()) {
    if (!id.startsWith('ntc_')) return null;
    const r = this.store.db.query('SELECT * FROM notice WHERE id = ?').get(id) as Row | null;
    if (!r || !r.unread || !['push', 'quiet', 'digest'].includes(r.decision)) return null;
    const loudView = this.current(r, now);
    const v = this.viewOf(r, now, loudView);
    return {
      ...v,
      listed: true,
      source: r.source,
      context: r.context,
      decision: r.decision,
      loudView,
    };
  }
}
