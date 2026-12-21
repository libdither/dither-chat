/**
 * Same person? (docs/same-person.md), the hub's side: runs matches.ts on a thread of its own, asks jev about the pairs
 * it is unsure of, keeps your decisions, merges what you pick, takes the picture hashes the browser makes; and, while
 * the adversarial `profiles` switch is on, collects profiles in the background (ProfileCollector).
 */
import type * as P from '@dither-chat/protocol';
import { NETWORK_META } from '@dither-chat/protocol';
import { type ClosenessRun, MATCH_TIES_KEY, sideCloseness } from './closeness.ts';
import { MATCH_HISTORY_KEY } from './match-history.ts';
import { cachedAvatarPath } from './match-vision.ts';
import { type MatchRun, runWithRollups } from './matches.ts';
import type { People } from './people.ts';
import type { ReadingPace } from './readingpace.ts';
import { deleteRollups, readRollup, writePackedRollups, writeRollup, writeRollups, type PackedRollup, type RollupSave } from './rollup-cache.ts';
import type { MergeSnapshot, Store } from './store.ts';
import type { VisionWorkerReq, VisionWorkerRes } from './vision-worker.ts';

const MATCHES_LAST_KEY = 'same_matches_last';
const MATCHES_LAST_VER = 1;

type Row = Record<string, any>;

/** A run this old is redone when the list is asked for. */
const STALE_MS = 15 * 60_000;
/** After a merge or a decision, the list is worked out again this soon (several clicks make one run). */
const SETTLE_MS = 4000;
const JEV_QUESTION = 'Do these two chat accounts belong to the same person?';
const JEV_INSTRUCT = 'Given two chat accounts (their names, handles, networks and bios), judge whether one person owns both';
const UNDO_KEEP = 100;
const VISION_BATCH = 24;
const VISION_MAX_PER_WAKE = 96;
const VISION_IDLE_MS = 2 * 60_000;
const VISION_BACKOFF_MS = 10 * 60_000;

interface MergeUndo {
  snapshot: MergeSnapshot;
  createdPersons: string[];
  mergedInto: string[];
  decisionKeys: string[];
  priorDecisions: Row[];
  removedSuggestions: P.MatchSuggestion[];
  removedFaint: P.MatchSuggestion[];
  removedGroups: P.MatchGroup[];
}

interface MatchesDeps {
  store: Store;
  /** The database file, for the worker's own connection; null (a test's in-memory hub): run here. */
  file: string | null;
  /** jev, the machine's yes/no model, for unsure pairs; null: not asked. */
  jevUrl: string | null;
  /** Hub data directory for on-demand local CLIP avatar embeddings (`media-cache/` + `models/`); null disables vision embedding. */
  visionDir?: string | null;
  /** Latest closeness run, for ranking matches by closeness to you without blocking. */
  closeness?: () => ClosenessRun | null;
  log?: (line: string) => void;
  /** People changed (a merge): send the changes out. */
  flush?: () => void;
  /** A match run finished: broadcast a live event so open pages reload without 2s polling. */
  onDone?: (at: number | null, running: boolean) => void;
}

export class SameMatches {
  private last: MatchRun | null = null;
  private at: number | null = null;
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private settle: Timer | null = null;
  private worker: Worker | null = null;
  private workerIdle: Timer | null = null;
  private visionWorker: Worker | null = null;
  private visionIdle: Timer | null = null;
  private embedding = false;
  private visionBackoffUntil = 0;
  private stopped = false;
  private asking = false;
  private postRunRerun = false;
  private viewRev = 0;
  private cachedView: { key: string; at: number; view: P.MatchesView } | null = null;
  private undoLog = new Map<string, MergeUndo>();
  private undoSeq = 0;

  constructor(private d: MatchesDeps) {
    // Hydrate the last persisted MatchRun immediately so restarts serve suggestions at once while catching up.
    const cached = readRollup<{ at: number }, MatchRun>(d.store.db, MATCHES_LAST_KEY, MATCHES_LAST_VER);
    if (cached) {
      this.last = cached.data;
      this.at = cached.watermark.at ?? cached.updatedAt;
    }
  }

  /** Cheap monotonic stamp for profile bundle ETag checks without triggering a refresh. */
  get stamp(): string {
    return `${this.at ?? 0}:${this.running ? 1 : 0}:${this.viewRev}`;
  }

  /** The list, as last worked out; starts a run when there is none or it is old. */
  view(opts: { side?: string } = {}): P.MatchesView {
    if (!this.running && (!this.at || Date.now() - this.at > STALE_MS)) void this.refresh();
    const s = this.d.store;
    const r = this.last;
    const ret = s.retention();
    const close = this.d.closeness?.() ?? null;
    const now = Date.now();
    const aboutStamp = opts.side
      ? ''
      : (() => {
          const ab = s.db.query(`SELECT COUNT(*) AS c, COALESCE(MAX(fetched_at), 0) AS m FROM about WHERE target_id LIKE 'idn_%'`).get() as Row;
          const dc = s.db.query('SELECT COUNT(*) AS c, COALESCE(MAX(at), 0) AS m FROM match_decision').get() as Row;
          return `${ab.c}:${ab.m}:${dc.c}:${dc.m}`;
        })();
    if (!opts.side) {
      const cacheKey = `${this.at ?? 0}|${this.running ? 1 : 0}|${this.viewRev}|${close?.ms ?? 0}|${close ? 1 : 0}|${ret.adversarial ? 1 : 0}|${ret.profiles ? 1 : 0}|${s.graphRev}|${aboutStamp}`;
      if (this.cachedView && this.cachedView.key === cacheKey && now - this.cachedView.at < 60_000) {
        return this.cachedView.view;
      }
      const built = this.buildView(r, opts, ret, close, now);
      this.cachedView = { key: cacheKey, at: now, view: built };
      return built;
    }
    return this.buildView(r, opts, ret, close, now);
  }

  private buildView(r: MatchRun | null, opts: { side?: string }, ret: P.RetentionSettings, close: ClosenessRun | null, now: number): P.MatchesView {
    const s = this.d.store;
    const rawSuggestions = opts.side ? (r?.suggestions ?? []).filter((x) => x.a.id === opts.side || x.b.id === opts.side) : (r?.suggestions ?? []);
    const rawFaint = opts.side ? (r?.faint ?? []).filter((x) => x.a.id === opts.side || x.b.id === opts.side) : (r?.faint ?? []);
    const decided = new Map<string, Row>((s.db.query('SELECT key, decision, until FROM match_decision').all() as Row[]).map((x) => [x.key, x]));
    // The run may be older than a merge made elsewhere (a profile's merge box, the details panel, or during the run
    // itself): a pair now one person, or with a side merged away, is not offered again.
    const all = [...rawSuggestions, ...rawFaint];
    const wanted = all.length ? JSON.stringify([...new Set(all.flatMap((x) => [x.a.id, x.b.id, ...x.a.identities.map((i) => i.id), ...x.b.identities.map((i) => i.id)]))]) : '[]';
    const holder = all.length
      ? new Map((s.db.query('SELECT id, person_id FROM identity WHERE id IN (SELECT value FROM json_each(?))').all(wanted) as Row[]).map((x) => [x.id as string, (x.person_id as string | null) ?? (x.id as string)]))
      : new Map<string, string>();
    const persons = all.length ? new Set((s.db.query('SELECT id FROM person WHERE id IN (SELECT value FROM json_each(?))').all(wanted) as Row[]).map((x) => x.id as string)) : new Set<string>();
    const heldBy = (x: P.MatchSide) => new Set(x.identities.map((i) => holder.get(i.id) ?? i.id));
    const standing = (x: P.MatchSuggestion) => {
      if (x.a.id.startsWith('per_') && !persons.has(x.a.id)) return false;
      if (x.b.id.startsWith('per_') && !persons.has(x.b.id)) return false;
      const a = heldBy(x.a);
      return ![...heldBy(x.b)].some((id) => a.has(id));
    };
    const open = (x: P.MatchSuggestion) => {
      if (!standing(x)) return false;
      const d = decided.get(x.key);
      return !d || (d.decision === 'later' && !!d.until && d.until < now);
    };
    const suggestions = rawSuggestions.filter(open);
    const faintOpen = rawFaint.filter(open);
    const faint = opts.side ? faintOpen.slice(0, 8) : faintOpen.slice(0, 60);
    const ids = new Set(suggestions.flatMap((x) => [x.a.id, x.b.id]));
    const live = (r?.groups ?? []).filter((g) => g.sides.every((id) => ids.has(id)));

    // Batch avatar + person name lookups across only the returned sides (2 SQL queries total instead of ~1,000 N+1s).
    const shownPairs = [...suggestions, ...faint];
    const idnIds = [...new Set(shownPairs.flatMap((x) => [...x.a.identities.map((i) => i.id), ...x.b.identities.map((i) => i.id)]))];
    const perIds = [...new Set(shownPairs.flatMap((x) => [x.a.id, x.b.id]).filter((id) => id.startsWith('per_')))];
    const avatars = new Map<string, { url: string; via: string | null }>();
    if (idnIds.length) {
      for (const row of s.db.query('SELECT id, avatar_url, seen_via FROM identity WHERE id IN (SELECT value FROM json_each(?)) AND avatar_url IS NOT NULL').all(JSON.stringify(idnIds)) as Row[]) {
        avatars.set(row.id as string, { url: row.avatar_url as string, via: (row.seen_via as string | null) ?? null });
      }
    }
    const personNames = new Map<string, string>();
    if (perIds.length) {
      for (const row of s.db.query('SELECT id, name FROM person WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(perIds)) as Row[]) {
        if (row.name) personNames.set(row.id as string, row.name as string);
      }
    }
    const nowDate = new Date(now);
    const decorate = (x: P.MatchSide): P.MatchSide => {
      let av: { url: string; via: string | null } | undefined;
      for (const i of x.identities) {
        av = avatars.get(i.id);
        if (av) break;
      }
      const pName = x.id.startsWith('per_') ? personNames.get(x.id) : undefined;
      let c = 0;
      if (close) {
        c = sideCloseness(close, x.identities.map((i) => i.id), nowDate);
      } else if (x.directMessages) {
        const monthsAgo = x.lastDirectAt ? Math.max(0, (nowDate.getTime() - x.lastDirectAt) / (30.4375 * 86_400_000)) : 0;
        c = Math.round(x.directMessages * Math.exp(-monthsAgo / 18) * 10) / 10;
      } else if (x.direct) {
        c = 1;
      }
      return { ...x, name: pName ?? x.name, avatar: av ? s.mediaUrl(av.url, av.via) : null, ...(c > 0 ? { closeness: c } : {}) };
    };
    return {
      suggestions: suggestions.map((x) => ({ ...x, a: decorate(x.a), b: decorate(x.b) })),
      groups: opts.side ? live.filter((g) => g.sides.includes(opts.side!)) : live,
      faint: faint.map((x) => ({ ...x, a: decorate(x.a), b: decorate(x.b) })),
      at: this.at,
      running: !!this.running,
      picturesWaiting: opts.side ? 0 : this.picturesWaitingCount(),
      learned: r?.learned ?? { yes: 0, no: 0, fitted: false },
      profiles: {
        kept: opts.side ? 0 : ((s.db.query(`SELECT COUNT(DISTINCT target_id) AS n FROM about WHERE target_id LIKE 'idn_%'`).get() as Row).n as number),
        collecting: !!(ret.adversarial && ret.profiles),
      },
    };
  }

  /** Fast count of unhashed pictures without HMAC-signing 10,000 URLs. */
  private picturesWaitingCount(): number {
    const list = this.last?.pictures;
    if (!list?.length) return 0;
    const s = this.d.store;
    const done = new Map<string, string>((s.db.query('SELECT identity_id, url FROM picture_hash').all() as Row[]).map((r) => [r.identity_id, r.url]));
    const fast = !!s.mediaUrl('https://example.invalid/a', null);
    let n = 0;
    for (const p of list) {
      if (n >= 10_000) break;
      if (done.get(p.identityId) === p.url) continue;
      if (fast ? !!p.url : !!s.mediaUrl(p.url, p.via)) n++;
    }
    return n;
  }

  /**
   * Unfetched identity ids belonging to uncertain match pairs (25%–88% or moderated by epistemic uncertainty),
   * ranked by highest information gain (closest to 50% and closest to you) so ProfileCollector resolves them first.
   */
  uncertainIdentities(): string[] {
    if (!this.last) return [];
    const pairs = [...this.last.suggestions, ...this.last.faint]
      .filter((s) => (s.p >= 0.25 && s.p <= 0.88) || s.uncertaintyDelta !== undefined)
      .sort((x, y) => {
        const ux = (x.uncertaintyDelta !== undefined ? 1 : 0) + (1 - Math.abs(x.p - 0.55));
        const uy = (y.uncertaintyDelta !== undefined ? 1 : 0) + (1 - Math.abs(y.p - 0.55));
        return uy - ux;
      });
    const out: string[] = [];
    const seen = new Set<string>();
    for (const pair of pairs) {
      for (const side of [pair.a, pair.b]) {
        if (side.hasProfile !== false) continue;
        for (const id of side.identities) {
          if (seen.has(id.id)) continue;
          seen.add(id.id);
          out.push(id.id);
        }
      }
    }
    return out;
  }

  /**
   * Work the list out again (on the worker). One run at a time: asked during one, it resolves once a run that began
   * after the ask is done (several asks during one share that next run), so what changed before the ask is in it.
   */
  refresh(): Promise<void> {
    if (this.running) {
      return (this.next ??= this.running.then(() => {
        this.next = null;
        return this.refresh();
      }));
    }
    this.running = this.once()
      .catch((e) => this.d.log?.(`same person: the run failed: ${(e as Error).message}`))
      .finally(() => {
        this.running = null;
        this.viewRev++;
        this.cachedView = null;
        this.d.onDone?.(this.at, false);
      });
    this.viewRev++;
    this.cachedView = null;
    return this.running;
  }

  private async once() {
    const { run: r, saves, packed, at } = await this.compute();
    const now = at ?? Date.now();
    this.last = r;
    this.at = now;
    this.viewRev++;
    this.cachedView = null;
    if (packed?.length) {
      writePackedRollups(this.d.store.db, packed, now);
    } else {
      if (saves.length) writeRollups(this.d.store.db, saves, now);
      writeRollup(this.d.store.db, MATCHES_LAST_KEY, MATCHES_LAST_VER, { at: now }, r, now);
    }
    this.d.log?.(`same person: ${r.suggestions.length} pairs, ${r.groups.length} groups in ${r.ms} ms; ${r.ask.length} for jev, ${r.pictures.length} pictures to hash`);
    if (r.ask.length) void this.askJev(r.ask);
    if (r.embedPictures.length) void this.embedAvatars(r.embedPictures);
  }

  private scheduleWorkerIdle() {
    if (this.workerIdle) clearTimeout(this.workerIdle);
    if (!this.worker || this.stopped) return;
    this.workerIdle = setTimeout(() => {
      this.workerIdle = null;
      if (!this.running && !this.next && this.worker) {
        this.worker.terminate();
        this.worker = null;
      }
    }, 5_000);
    (this.workerIdle as { unref?: () => void }).unref?.();
  }

  private compute(): Promise<{ run: MatchRun; saves: RollupSave[]; packed?: PackedRollup[]; at?: number }> {
    if (!this.d.file) return Promise.resolve(runWithRollups(this.d.store.db));
    if (this.workerIdle) {
      clearTimeout(this.workerIdle);
      this.workerIdle = null;
    }
    this.worker ??= this.startWorker();
    const w = this.worker;
    return new Promise((resolve, reject) => {
      w.onmessage = (e: MessageEvent<{ t: 'done'; run: MatchRun; saves?: RollupSave[]; packed?: PackedRollup[]; at?: number } | { t: 'failed'; error: string }>) => {
        this.scheduleWorkerIdle();
        if (e.data.t === 'done') resolve({ run: e.data.run, saves: e.data.saves ?? [], packed: e.data.packed, at: e.data.at });
        else reject(new Error(e.data.error));
      };
      w.onerror = (e) => {
        this.worker = null;
        reject(new Error(e.message));
      };
      w.postMessage({ file: this.d.file });
    });
  }

  private startWorker(): Worker {
    const w = new Worker(new URL('./matches-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    return w;
  }

  /** jev reads the unsure pairs' cards; its answers count in the next run. */
  private async askJev(ask: MatchRun['ask']) {
    if (!this.d.jevUrl || this.asking) return;
    this.asking = true;
    try {
      const res = await fetch(`${this.d.jevUrl}/v1/judge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: JEV_QUESTION, texts: ask.map((a) => a.card), instruct: JEV_INSTRUCT }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`jev answered ${res.status}`);
      const p = ((await res.json()) as { p?: (number | null)[] }).p;
      if (!Array.isArray(p) || p.length !== ask.length) throw new Error('jev gave no answers');
      const put = this.d.store.db.query('INSERT INTO match_model (key, card, p, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET card = excluded.card, p = excluded.p, at = excluded.at');
      let n = 0;
      this.d.store.db.transaction(() => {
        ask.forEach((a, i) => {
          const v = p[i];
          if (typeof v === 'number' && Number.isFinite(v)) {
            put.run(a.key, a.hash, Math.min(0.999, Math.max(0.001, v)), Date.now());
            n++;
          }
        })
      })();
      if (n) this.postRunRerun = true;
    } catch (e) {
      this.d.log?.(`same person: jev: ${(e as Error).message}`);
    } finally {
      this.asking = false;
      if (!this.embedding && this.postRunRerun) {
        this.postRunRerun = false;
        this.soon();
      }
    }
  }

  /** Embed locally cached prioritized avatars in small background batches via vision-worker.ts (terminates when idle). */
  private async embedAvatars(list: MatchRun['embedPictures']) {
    const dataDir = this.d.visionDir;
    if (!dataDir || this.embedding || this.stopped || Date.now() < this.visionBackoffUntil) return;
    const ready: { identityId: string; url: string; filePath: string }[] = [];
    for (const item of list) {
      if (ready.length >= VISION_MAX_PER_WAKE) break;
      const filePath = cachedAvatarPath(dataDir, item.url);
      if (filePath) ready.push({ identityId: item.identityId, url: item.url, filePath });
    }
    if (!ready.length) return;
    this.embedding = true;
    if (this.visionIdle) {
      clearTimeout(this.visionIdle);
      this.visionIdle = null;
    }
    let saved = 0;
    try {
      const put = this.d.store.db.query(
        'INSERT INTO picture_embed (identity_id, url, model, vec, scale, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (identity_id) DO UPDATE SET url = excluded.url, model = excluded.model, vec = excluded.vec, scale = excluded.scale, at = excluded.at',
      );
      for (let i = 0; i < ready.length && !this.stopped; i += VISION_BATCH) {
        const chunk = ready.slice(i, i + VISION_BATCH);
        const rows = await this.runVisionBatch({ dataDir, items: chunk });
        if (this.stopped) break;
        const now = Date.now();
        this.d.store.db.transaction(() => {
          for (const r of rows) {
            put.run(r.identityId, r.url, r.model, r.vec, r.scale, now);
            if (r.vec) saved++;
          }
        })();
        if (i + VISION_BATCH < ready.length) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (saved) {
        this.d.log?.(`same person: embedded ${saved} cached avatars (CLIP)`);
        this.postRunRerun = true;
      }
    } catch (e) {
      this.visionBackoffUntil = Date.now() + VISION_BACKOFF_MS;
      this.d.log?.(`same person: vision embed: ${(e as Error).message}`);
      this.visionWorker?.terminate();
      this.visionWorker = null;
    } finally {
      this.embedding = false;
      if (!this.asking && this.postRunRerun) {
        this.postRunRerun = false;
        this.soon();
      }
      if (this.visionWorker && !this.stopped) {
        this.visionIdle = setTimeout(() => {
          this.visionIdle = null;
          if (!this.embedding) {
            this.visionWorker?.terminate();
            this.visionWorker = null;
          }
        }, VISION_IDLE_MS);
        (this.visionIdle as { unref?: () => void }).unref?.();
      }
    }
  }

  private runVisionBatch(req: VisionWorkerReq): Promise<NonNullable<VisionWorkerRes['results']>> {
    this.visionWorker ??= this.startVisionWorker();
    const w = this.visionWorker;
    return new Promise((resolve, reject) => {
      w.onmessage = (e: MessageEvent<VisionWorkerRes>) => (e.data.t === 'done' ? resolve(e.data.results ?? []) : reject(new Error(e.data.error ?? 'vision worker failed')));
      w.onerror = (e) => {
        this.visionWorker = null;
        reject(new Error(e.message));
      };
      w.postMessage(req);
    });
  }

  private startVisionWorker(): Worker {
    const w = new Worker(new URL('./vision-worker.ts', import.meta.url).href);
    (w as { unref?: () => void }).unref?.();
    return w;
  }

  /** People were merged or split somewhere else (a profile, the details panel): the list is worked out again soon. */
  changed() {
    this.viewRev++;
    this.cachedView = null;
    this.soon();
  }

  private soon() {
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = null;
      void this.refresh();
    }, SETTLE_MS);
    (this.settle as { unref?: () => void }).unref?.();
  }

  /** Not the same (for good), or Later (a month). */
  decide(key: string, decision: P.MatchDecision) {
    const sug = this.last?.suggestions.find((x) => x.key === key) ?? this.last?.faint.find((x) => x.key === key);
    const until = decision === 'later' ? Date.now() + 30 * 86_400_000 : null;
    this.d.store.db
      .query('INSERT INTO match_decision (key, decision, until, features, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET decision = excluded.decision, until = excluded.until, features = excluded.features, at = excluded.at')
      .run(key, decision, until, sug ? JSON.stringify(byKind(sug)) : null, Date.now());
    this.viewRev++;
    this.cachedView = null;
    if (decision === 'no') this.soon();
  }

  /** The demo world was put back as it began (POST /api/demo/reset): what was decided and hashed goes with it. */
  forget(): Promise<void> {
    for (const t of ['match_decision', 'match_model', 'picture_hash', 'picture_embed']) this.d.store.db.run(`DELETE FROM ${t}`);
    deleteRollups(this.d.store.db, [MATCHES_LAST_KEY, MATCH_HISTORY_KEY, MATCH_TIES_KEY]);
    this.undoLog.clear();
    this.last = null;
    this.at = null;
    this.viewRev++;
    this.cachedView = null;
    return this.refresh();
  }

  /** Undo a decision (the toast's Undo): the pair comes back once the list is worked out again. */
  undecide(key: string): Promise<void> {
    this.d.store.db.query(`DELETE FROM match_decision WHERE key = ? AND decision != 'yes'`).run(key);
    this.viewRev++;
    this.cachedView = null;
    return this.refresh();
  }

  /**
   * Make these sides one person: the first person among them keeps its name; an identity no person holds gets one.
   * Each suggested pair among them is kept as a yes, to learn from. Returns the person.
   */
  merge(sides: string[]): string {
    return this.mergeManyWithUndo([sides]).persons[0];
  }

  /** Merge one or more independent groups of sides in a single pass, returning the resulting person ids. */
  mergeMany(batches: string[][]): string[] {
    return this.mergeManyWithUndo(batches).persons;
  }

  /**
   * Merge one or more independent groups of sides in a single pass, with one flush, one scheduled re-run, and a
   * snapshot-backed `undoId` so the merge can be reversed cleanly via `unmerge(undoId)`.
   */
  mergeManyWithUndo(batches: string[][]): { persons: string[]; undoId: string } {
    const s = this.d.store;
    if (!batches.length || batches.length > 200) throw Object.assign(new Error('pick one or more sets to merge'), { status: 400 });
    const cleaned = batches.map((sides) => {
      const ids = [...new Set(sides)].filter((id) => /^(per|idn)_[\w-]+$/.test(id));
      if (ids.length < 2) throw Object.assign(new Error('pick two or more'), { status: 400 });
      return ids;
    });
    // Everything is checked before anything changes: none of them may be you, or one of your own accounts.
    for (const ids of cleaned) {
      for (const id of ids) {
        const row = id.startsWith('per_')
          ? s.one<Row>('SELECT is_self FROM person WHERE id = ?', id)
          : s.one<Row>(
              `SELECT (EXISTS (SELECT 1 FROM account WHERE self_identity = i.id) OR COALESCE(p.is_self, 0)) AS is_self FROM identity i LEFT JOIN person p ON p.id = i.person_id WHERE i.id = ?`,
              id,
            );
        if (!row) throw Object.assign(new Error(`no such person: ${id}`), { status: 404 });
        if (row.is_self) throw Object.assign(new Error('That is you'), { status: 400 });
      }
    }
    const allSideIds = [...new Set(cleaned.flat())];
    const snapshot = s.snapshotPersonsForMerge(allSideIds);
    const existedBefore = new Set(snapshot.persons.map((p) => p.id as string));
    const allPairs = [...(this.last?.suggestions ?? []), ...(this.last?.faint ?? [])];
    const pairsToYes: P.MatchSuggestion[] = [];
    for (const ids of cleaned) {
      const set = new Set(ids);
      for (const x of allPairs) if (set.has(x.a.id) && set.has(x.b.id)) pairsToYes.push(x);
    }
    const decisionKeys = [...new Set(pairsToYes.map((x) => x.key))];
    const priorDecisions = decisionKeys.length
      ? (s.db.query('SELECT * FROM match_decision WHERE key IN (SELECT value FROM json_each(?))').all(JSON.stringify(decisionKeys)) as Row[])
      : [];
    const put = s.db.query('INSERT INTO match_decision (key, decision, until, features, at) VALUES (?, ?, NULL, ?, ?) ON CONFLICT (key) DO UPDATE SET decision = excluded.decision, features = excluded.features, at = excluded.at');
    const touched = new Set<string>();
    const createdPersons: string[] = [];
    const results: string[] = [];
    for (const ids of cleaned) {
      const persons = ids.map((id) => {
        if (id.startsWith('per_')) return id;
        const pid = s.ensurePerson(id);
        if (!existedBefore.has(pid)) createdPersons.push(pid);
        return pid;
      });
      const into = persons[0];
      for (const from of persons.slice(1)) s.mergePersons(into, from);
      for (const id of ids) touched.add(id);
      results.push(into);
    }
    const now = Date.now();
    for (const x of pairsToYes) put.run(x.key, 'yes', JSON.stringify(byKind(x)), now);
    // What they were part of is out of date at once; keep a copy for instant undo.
    const removedSuggestions = this.last ? this.last.suggestions.filter((x) => touched.has(x.a.id) || touched.has(x.b.id)) : [];
    const removedFaint = this.last ? this.last.faint.filter((x) => touched.has(x.a.id) || touched.has(x.b.id)) : [];
    const removedGroups = this.last ? this.last.groups.filter((g) => g.sides.some((id) => touched.has(id))) : [];
    if (this.last) {
      this.last = {
        ...this.last,
        suggestions: this.last.suggestions.filter((x) => !touched.has(x.a.id) && !touched.has(x.b.id)),
        faint: this.last.faint.filter((x) => !touched.has(x.a.id) && !touched.has(x.b.id)),
        groups: this.last.groups.filter((g) => !g.sides.some((id) => touched.has(id))),
      };
    }
    const undoId = `u_${now.toString(36)}_${++this.undoSeq}`;
    this.undoLog.set(undoId, {
      snapshot,
      createdPersons: [...new Set(createdPersons)],
      mergedInto: [...new Set(results)],
      decisionKeys,
      priorDecisions,
      removedSuggestions,
      removedFaint,
      removedGroups,
    });
    if (this.undoLog.size > UNDO_KEEP) {
      const oldest = this.undoLog.keys().next().value;
      if (oldest) this.undoLog.delete(oldest);
    }
    this.viewRev++;
    this.cachedView = null;
    this.d.flush?.();
    this.soon();
    return { persons: results, undoId };
  }

  /** Undo a merge made via `merge`/`mergeManyWithUndo`: restores persons, identities, prefs, decisions, and cached cards. */
  unmerge(undoId: string): { restoredKeys: string[] } {
    const entry = this.undoLog.get(undoId);
    if (!entry) throw Object.assign(new Error('Nothing to undo for that merge'), { status: 404 });
    const s = this.d.store;
    s.restoreMergeSnapshot(entry.snapshot, entry.createdPersons, entry.mergedInto);
    if (entry.decisionKeys.length) {
      s.db.transaction(() => {
        const del = s.db.query('DELETE FROM match_decision WHERE key = ?');
        for (const k of entry.decisionKeys) del.run(k);
        const ins = s.db.query('INSERT OR REPLACE INTO match_decision (key, decision, until, features, at) VALUES (?, ?, ?, ?, ?)');
        for (const d of entry.priorDecisions) ins.run(d.key, d.decision, d.until, d.features, d.at);
      })();
    }
    this.undoLog.delete(undoId);
    if (this.last) {
      const existedBefore = new Set(entry.snapshot.persons.map((p) => p.id as string));
      const gone = new Set(entry.createdPersons.filter((id) => !existedBefore.has(id)));
      const restorePairs = (cur: P.MatchSuggestion[], add: P.MatchSuggestion[]) => {
        const keep = cur.filter((x) => !gone.has(x.a.id) && !gone.has(x.b.id));
        const have = new Set(keep.map((x) => x.key));
        for (const x of add) if (!have.has(x.key)) keep.push(x);
        keep.sort((a, b) => b.p - a.p);
        return keep;
      };
      const gKeep = this.last.groups.filter((g) => !g.sides.some((id) => gone.has(id)));
      const gHave = new Set(gKeep.map((g) => g.sides.join('+')));
      for (const g of entry.removedGroups) if (!gHave.has(g.sides.join('+'))) gKeep.push(g);
      gKeep.sort((a, b) => b.p - a.p);
      this.last = {
        ...this.last,
        suggestions: restorePairs(this.last.suggestions, entry.removedSuggestions),
        faint: restorePairs(this.last.faint, entry.removedFaint),
        groups: gKeep,
      };
    }
    this.viewRev++;
    this.cachedView = null;
    this.d.flush?.();
    this.soon();
    return { restoredKeys: [...new Set([...entry.removedSuggestions, ...entry.removedFaint].map((x) => x.key))] };
  }

  /** Pictures for the browser to hash, those of pairs first; a picture hashed since the run is left out. */
  pictures(limit: number): P.PictureToHash[] {
    const s = this.d.store;
    const done = new Map<string, string>((s.db.query('SELECT identity_id, url FROM picture_hash').all() as Row[]).map((r) => [r.identity_id, r.url]));
    const out: P.PictureToHash[] = [];
    for (const p of this.last?.pictures ?? []) {
      if (out.length >= limit) break;
      if (done.get(p.identityId) === p.url) continue;
      const src = s.mediaUrl(p.url, p.via);
      if (src) out.push({ identityId: p.identityId, url: p.url, src });
    }
    return out;
  }

  /** Hashes the browser made: 16 hex digits, or null for a picture that would not load. */
  savePictures(items: { identityId: string; url: string; hash: string | null }[]): number {
    const put = this.d.store.db.query('INSERT INTO picture_hash (identity_id, url, hash, at) VALUES (?, ?, ?, ?) ON CONFLICT (identity_id) DO UPDATE SET url = excluded.url, hash = excluded.hash, at = excluded.at');
    let n = 0;
    this.d.store.db.transaction(() => {
      for (const it of items.slice(0, 500)) {
        if (typeof it?.identityId !== 'string' || typeof it.url !== 'string') continue;
        if (it.hash !== null && !/^[0-9a-f]{16}$/.test(it.hash)) continue;
        put.run(it.identityId, it.url, it.hash, Date.now());
        n++;
      }
    })();
    if (n) {
      this.viewRev++;
      this.cachedView = null;
      this.soon();
    }
    return n;
  }

  stop() {
    this.stopped = true;
    if (this.settle) clearTimeout(this.settle);
    if (this.workerIdle) clearTimeout(this.workerIdle);
    if (this.visionIdle) clearTimeout(this.visionIdle);
    this.worker?.terminate();
    this.worker = null;
    this.visionWorker?.terminate();
    this.visionWorker = null;
  }
}

/** A suggestion's raw (unscaled) evidence summed by kind: what a decision is learned from. */
function byKind(x: P.MatchSuggestion): Record<string, number> {
  const out: Record<string, number> = { _v: 3 };
  for (const e of x.evidence) out[e.kind] = (out[e.kind] ?? 0) + (e.rawWeight ?? e.weight);
  return out;
}

// ------------------------------------------------------------------ collecting profiles

/**
 * How often each network is asked for a profile, per account, and how many a day at most: slower than a person
 * clicking through profiles, so collecting never looks like a scraper.
 */
export const COLLECT_PACE: Partial<Record<P.Network, { gapMs: number; perDay: number }>> = {
  discord: { gapMs: 90_000, perDay: 400 },
  x: { gapMs: 300_000, perDay: 120 },
  telegram: { gapMs: 60_000, perDay: 500 },
  signal: { gapMs: 20_000, perDay: 1500 },
  whatsapp: { gapMs: 360_000, perDay: 100 },
  matrix: { gapMs: 30_000, perDay: 800 },
  messenger: { gapMs: 300_000, perDay: 100 },
  mastodon: { gapMs: 120_000, perDay: 200 },
  reddit: { gapMs: 300_000, perDay: 120 },
  lemmy: { gapMs: 120_000, perDay: 200 },
  substack: { gapMs: 300_000, perDay: 120 },
  bluesky: { gapMs: 120_000, perDay: 200 },
  lesswrong: { gapMs: 300_000, perDay: 120 },
  // One GET /users/<id> a profile (its custom fields are asked once): about 1 of the 200 requests a minute Zulip
  // gives the account, which everything else the extractor does shares.
  zulip: { gapMs: 90_000, perDay: 400 },
  // Event sites rate-limit hard and forbid scraping (docs/events.md): a profile now and then, never a crawl.
  luma: { gapMs: 600_000, perDay: 60 },
  partiful: { gapMs: 600_000, perDay: 60 },
  // Patreon: one GET /api/user/<id> a profile, inside its signed-in tab, slow enough not to meet a captcha.
  patreon: { gapMs: 600_000, perDay: 60 },
};
const DAY_MS = 86_400_000;
/** Tiered freshness TTLs by queue rank: active DMs/mutuals/uncertain matches refreshed sooner than cold members. */
const freshMsFor = (rank: number) => (rank <= 0 ? 14 * DAY_MS : rank === 1 ? 30 * DAY_MS : rank === 2 ? 60 * DAY_MS : 90 * DAY_MS);
/** Durable failure backoff steps (ms): 24 h → 72 h → 7 d. */
const BACKOFF_STEPS = [DAY_MS, 3 * DAY_MS, 7 * DAY_MS] as const;
const BACKOFF_KEEP = 2000;
const RATE_LIMIT_DEFER_MS = 30 * 60_000;
const TICK_MS = 15_000;

interface CollectorDeps {
  store: Store;
  people: Pick<People, 'get'>;
  online: (accountId: string) => boolean;
  /** Shared circadian reading pace (awake hours, sessions, breaks, circuit breaker); optional in unit tests. */
  pace?: ReadingPace;
  /** High-value unfetched identities (e.g. from uncertain Same person? pairs) placed ahead of bulk scans. */
  prioritize?: () => string[];
  now?: () => number;
  log?: (line: string) => void;
}

interface QueueItem {
  id: string;
  rank: number;
}

interface BackoffEntry {
  until: number;
  tries: number;
}

/**
 * Profiles collected in the background (adversarial `profiles`, docs/same-person.md): uncertain match pairs first,
 * then direct chats and friends/contacts, then groups and follows, then channels, then recorded members — never-fetched
 * and oldest first inside each rank. One profile at a time per account, obeying COLLECT_PACE and (when wired) the
 * shared circadian ReadingPace, with lightweight metadata-only reads (`light: true`) and selective `mutuals`.
 */
export class ProfileCollector {
  private timer: Timer | null = null;
  private lastAt = new Map<string, number>();
  private today = new Map<string, { day: string; n: number }>();
  private deferUntil = new Map<string, number>();
  private failed: Map<string, BackoffEntry> | null = null;
  private queue: Map<P.Network, QueueItem[]> | null = null;
  private queueAt = 0;
  private busy = false;
  collected = 0;

  constructor(private d: CollectorDeps) {}

  private now = () => (this.d.now ?? Date.now)();

  start() {
    this.timer ??= setInterval(() => void this.tick(), TICK_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  on(): boolean {
    const r = this.d.store.retention();
    return !!(r.adversarial && r.profiles);
  }

  private loadBackoff(now: number): Map<string, BackoffEntry> {
    if (this.failed) return this.failed;
    const m = new Map<string, BackoffEntry>();
    try {
      const row = this.d.store.db.query(`SELECT value FROM meta WHERE key = 'collector:backoff'`).get() as { value: string } | null;
      const parsed = row ? (JSON.parse(row.value) as Record<string, BackoffEntry>) : {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.until === 'number' && v.until > now && typeof v.tries === 'number') m.set(k, v);
      }
    } catch {}
    this.failed = m;
    return m;
  }

  private saveBackoff(now: number) {
    if (!this.failed) return;
    const entries = [...this.failed.entries()].filter(([, v]) => v.until > now).slice(-BACKOFF_KEEP);
    this.failed = new Map(entries);
    try {
      this.d.store.db
        .query(`INSERT INTO meta (key, value) VALUES ('collector:backoff', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
        .run(JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  }

  private noteFailure(id: string, now: number) {
    const m = this.loadBackoff(now);
    const prev = m.get(id)?.tries ?? 0;
    const tries = Math.min(prev + 1, BACKOFF_STEPS.length);
    const wait = BACKOFF_STEPS[tries - 1] ?? BACKOFF_STEPS.at(-1)!;
    m.set(id, { until: now + wait, tries });
    this.saveBackoff(now);
  }

  private clearFailure(id: string, now: number) {
    const m = this.loadBackoff(now);
    if (!m.delete(id)) return;
    this.saveBackoff(now);
  }

  private deferAccount(accountId: string, ms: number, now: number) {
    const clamped = Math.min(Math.max(Math.round(ms), 5_000), 24 * 3_600_000);
    this.deferUntil.set(accountId, Math.max(this.deferUntil.get(accountId) ?? 0, now + clamped));
    this.d.pace?.defer(accountId, clamped);
  }

  /** One step: for each online profile-capable account free to ask, the next profile due. Returns the identities asked. */
  async tick(): Promise<string[]> {
    if (!this.on() || this.busy) return [];
    this.busy = true;
    const asked: string[] = [];
    try {
      const now = this.now();
      if (!this.queue || now - this.queueAt > 3600_000) this.build();
      const day = new Date(now).toISOString().slice(0, 10);
      const accounts = this.d.store.db.query('SELECT id, network, capabilities FROM account').all() as Row[];
      for (const acc of accounts) {
        const network = acc.network as P.Network;
        const pace = COLLECT_PACE[network];
        if (!pace || !this.d.online(acc.id)) continue;
        let caps: string[] = [];
        try {
          caps = JSON.parse(acc.capabilities ?? '[]');
        } catch {}
        if (!caps.includes('profile')) continue;
        if (now < (this.deferUntil.get(acc.id) ?? 0)) continue;
        if (now - (this.lastAt.get(acc.id) ?? 0) < pace.gapMs) continue;
        const t = this.today.get(acc.id);
        if (t && t.day === day && t.n >= pace.perDay) continue;
        if (this.d.pace && this.d.pace.wait(acc.id, 'profiles') > 0) continue;
        const item = this.next(network, now);
        if (!item) {
          this.d.pace?.release(acc.id, 'profiles');
          continue;
        }
        this.lastAt.set(acc.id, now);
        this.today.set(acc.id, { day, n: (t?.day === day ? t.n : 0) + 1 });
        asked.push(item.id);
        try {
          const v = await this.d.people.get(item.id, { light: true, mutuals: item.rank <= 0, accountId: acc.id });
          if (v.deferMs && v.deferMs > 0) {
            this.deferAccount(acc.id, v.deferMs, now);
            this.queue?.get(network)?.unshift(item);
          } else if (v.stale) {
            if (/429|rate.?limit|too many/i.test(v.stale)) {
              this.deferAccount(acc.id, RATE_LIMIT_DEFER_MS, now);
              this.queue?.get(network)?.unshift(item);
            } else {
              this.noteFailure(item.id, now);
            }
          } else {
            this.clearFailure(item.id, now);
            this.collected++;
            this.d.pace?.read(acc.id, 'profiles', 1);
          }
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          if (/429|rate.?limit|too many/i.test(msg)) {
            this.deferAccount(acc.id, RATE_LIMIT_DEFER_MS, now);
            this.queue?.get(network)?.unshift(item);
          } else {
            this.noteFailure(item.id, now);
          }
        } finally {
          this.d.pace?.release(acc.id, 'profiles');
        }
      }
    } finally {
      this.busy = false;
    }
    return asked;
  }

  /** The next identity on a network whose active profile is missing or older than its rank's TTL (skipping gone ones). */
  private next(network: P.Network, now: number): QueueItem | null {
    const q = this.queue?.get(network);
    if (!q) return null;
    const backoff = this.loadBackoff(now);
    const active = this.d.store.db.query(
      `SELECT MAX(fetched_at) AS at, MAX(CASE WHEN json_extract(data, '$.gone') IS NOT NULL THEN 1 ELSE 0 END) AS gone
         FROM about WHERE target_id = ? AND COALESCE(json_extract(data, '$.unasked'), 0) != 1`,
    );
    while (q.length) {
      const item = q.shift()!;
      const f = backoff.get(item.id);
      if (f && now < f.until) continue;
      const row = active.get(item.id) as Row | null;
      if (row?.gone) continue;
      if (row?.at && now - row.at < freshMsFor(item.rank)) continue;
      return item;
    }
    return null;
  }

  /** Who to ask, in order: uncertain match pairs, direct chats + friends/contacts, groups + follows, channels, members. */
  private build() {
    const s = this.d.store;
    const self = new Set((s.db.query('SELECT self_identity AS id FROM account WHERE self_identity IS NOT NULL').all() as Row[]).map((r) => r.id));
    const order = new Map<string, number>();
    for (const id of this.d.prioritize?.() ?? []) if (!order.has(id) && !self.has(id)) order.set(id, -1);
    const rank = (sql: string, n: number) => {
      try {
        for (const r of s.db.query(sql).all() as Row[]) if (!order.has(r.id) && !self.has(r.id)) order.set(r.id, n);
      } catch {}
    };
    rank(`SELECT DISTINCT p.identity_id AS id FROM participant p JOIN conversation c ON c.id = p.conversation_id WHERE c.shape = 'direct'`, 0);
    rank(`SELECT DISTINCT identity_id AS id FROM person_link WHERE relationship IN ('friend', 'contact')`, 0);
    rank(`SELECT DISTINCT p.identity_id AS id FROM participant p JOIN conversation c ON c.id = p.conversation_id WHERE c.shape = 'group'`, 1);
    rank(`SELECT DISTINCT identity_id AS id FROM person_link WHERE relationship = 'following'`, 1);
    rank(`SELECT DISTINCT p.identity_id AS id FROM participant p JOIN conversation c ON c.id = p.conversation_id WHERE c.shape = 'channel'`, 2);
    if (s.recordsMembers()) rank('SELECT DISTINCT identity_id AS id FROM membership', 3);
    const lastActive = new Map<string, number>(
      (s.db.query(`SELECT target_id AS id, MAX(fetched_at) AS at FROM about WHERE COALESCE(json_extract(data, '$.unasked'), 0) != 1 GROUP BY target_id`).all() as Row[]).map((r) => [r.id as string, r.at as number]),
    );
    const nets = new Map<string, P.Network>((s.db.query('SELECT id, network FROM identity WHERE is_bot = 0').all() as Row[]).map((r) => [r.id, r.network]));
    const queue = new Map<P.Network, QueueItem[]>();
    const sorted = [...order].sort((a, b) => a[1] - b[1] || (lastActive.get(a[0]) ?? 0) - (lastActive.get(b[0]) ?? 0));
    for (const [id, r] of sorted) {
      const net = nets.get(id);
      if (!net || !COLLECT_PACE[net]) continue;
      (queue.get(net) ?? queue.set(net, []).get(net)!).push({ id, rank: r });
    }
    this.queue = queue;
    this.queueAt = this.now();
  }

  /** For the settings page: on or off, how many kept, collected since start, waiting by network. */
  status(): P.ProfileCollectStatus {
    const s = this.d.store;
    const now = this.now();
    if (this.on() && (!this.queue || now - this.queueAt > 3600_000)) this.build();
    const kept = (s.db.query(`SELECT COUNT(DISTINCT target_id) AS n FROM about WHERE target_id LIKE 'idn_%'`).get() as Row).n;
    const versions = (s.db.query('SELECT COUNT(*) AS n FROM profile_version').get() as Row).n;
    const day = new Date(now).toISOString().slice(0, 10);
    const accNet = new Map<string, P.Network>((s.db.query('SELECT id, network FROM account').all() as Row[]).map((r) => [r.id as string, r.network as P.Network]));
    const todayByNet = new Map<P.Network, number>();
    for (const [accId, t] of this.today) {
      if (t.day !== day) continue;
      const net = accNet.get(accId);
      if (net) todayByNet.set(net, (todayByNet.get(net) ?? 0) + t.n);
    }
    return {
      on: this.on(),
      kept,
      versions,
      collected: this.collected,
      networks: Object.entries(COLLECT_PACE).map(([network, pace]) => ({
        network: network as P.Network,
        name: NETWORK_META[network as P.Network]?.name ?? network,
        waiting: this.queue?.get(network as P.Network)?.length ?? 0,
        today: todayByNet.get(network as P.Network) ?? 0,
        perDay: pace!.perDay,
        everySeconds: Math.round(pace!.gapMs / 1000),
      })),
    };
  }
}

