/**
 * What the deployer (deployer.ts, docs/deploy.md "Deploying itself") decides, with no git, network or systemd in it:
 * which commit of a branch to ship, and what to tell you about it.
 */
import { createHash } from 'node:crypto';

/** A commit on the branch, newest first, with its CI `check` run. */
export interface Candidate {
  sha: string;
  /** The `check` run on this commit: success, failure (or cancelled), still running, or none at all yet. */
  check: 'success' | 'failure' | 'pending' | 'none';
  /** The pull request it came from, when that has the `hold-deploy` label: it, and all after it, wait for a hand. */
  held?: number;
}

type Pick = { ship: string } | { wait: string } | { none: string; held?: number };

/**
 * The commit to ship: the newest one whose `check` passed, if it is newer than what runs and has not failed here
 * before. `branch` is newest first and stops at (excludes) the deployed commit, or holds the whole recent history when
 * the deployed one is not on it. A newer commit still in CI is waited for only when nothing newer than the deployed one
 * has passed: a passed commit ships at once, and the next one follows when its CI is done. A pull request labelled
 * `hold-deploy` holds its commit and every one after it (they contain it) for a deploy by hand (deployer.ts ship).
 */
export function pick(all: Candidate[], failed: ReadonlySet<string>): Pick {
  if (!all.length) return { none: 'nothing new' };
  let oldestHeld = -1;
  for (let i = all.length - 1; i >= 0 && oldestHeld < 0; i--) if (all[i].held !== undefined) oldestHeld = i;
  const branch = oldestHeld >= 0 ? all.slice(oldestHeld + 1) : all;
  if (oldestHeld >= 0 && !branch.some((c) => c.check === 'success' && !failed.has(c.sha))) return { none: `#${all[oldestHeld].held} has the hold-deploy label`, held: all[oldestHeld].held };
  if (!branch.length) return { none: 'nothing new' };
  const ok = branch.find((c) => c.check === 'success' && !failed.has(c.sha));
  if (ok) return { ship: ok.sha };
  if (branch.some((c) => c.check === 'pending' || c.check === 'none')) return { wait: `${short(branch[0].sha)}'s CI has not finished` };
  return { none: branch.every((c) => failed.has(c.sha)) ? 'every new commit failed here before' : 'no new commit passed CI' };
}

/**
 * What GitHub said of a commit once its CI was final (state.json `known`), so it is not asked every run. A pass is
 * final. A failure is not: a rerun of a flaky job can still pass it (2026-11-14, e6d94b3 kept its first answer and
 * never shipped after its rerun went green), so a failure keeps when it was first seen and last asked.
 */
export interface Known {
  check: 'success' | 'failure';
  /** Legacy field from older state files; hold-deploy is always checked live now. */
  held?: number;
  first?: number;
  asked?: number;
}

/**
 * The commits whose CI failed that would ship if it passed: those newer than what ships now, and not held. Only these
 * are worth asking about again; an older failure would not ship even after a rerun.
 */
export function worthAsking(all: Candidate[], failed: ReadonlySet<string>): string[] {
  return all
    .filter((c, i) => {
      if (c.check !== 'failure' || failed.has(c.sha)) return false;
      const p = pick(all.map((d, j) => (j === i ? { ...d, check: 'success' as const } : d)), failed);
      return 'ship' in p && p.ship === c.sha;
    })
    .map((c) => c.sha);
}

/** How long a CI failure is trusted before GitHub is asked again: a tenth of its age, from a minute up to an hour. */
export function recheckAfter(age: number): number {
  return Math.min(60 * 60_000, Math.max(60_000, age / 10));
}

/** Whether a failure worth asking about (`worthAsking`) is due to be asked again; one with no times (older state) is. */
export function askAgain(k: Known, now: number): boolean {
  if (k.check !== 'failure') return false;
  if (k.first === undefined || k.asked === undefined) return true;
  return now - k.asked >= recheckAfter(now - k.first);
}

export const short = (sha: string) => sha.slice(0, 7);

/** The pull requests in these commit subjects (a squash merge ends "(#123)"), oldest first, each once. */
export function pullsOf(subjects: string[]): { number: number; title: string }[] {
  const out: { number: number; title: string }[] = [];
  for (const s of [...subjects].reverse()) {
    const m = s.match(/^(.*?)\s*\(#(\d+)\)\s*$/);
    if (!m || out.some((p) => p.number === Number(m[2]))) continue;
    out.push({ number: Number(m[2]), title: m[1] });
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/**
 * A commit subject's first clause, short: up to its first "; ", or its second ": " (the first ends the area,
 * "Chats: …"): "Chats: where you came from guesses the route only when they are there".
 */
function gist(title: string): string {
  const first = title.split('; ')[0];
  const parts = first.split(': ');
  return clip((parts.length > 2 ? parts.slice(0, 2).join(': ') : first).trim(), 90);
}

/** What the notice says after a deploy: the app, the commit, and what came with it. */
export function deployedNotice(app: string, to: string, subjects: string[]): { title: string; body: string } {
  const pulls = pullsOf(subjects);
  const rest = subjects.length - pulls.length;
  const lines = pulls.map((p) => `#${p.number} ${gist(p.title)}`);
  if (rest > 0) lines.push(`${rest} other commit${rest === 1 ? '' : 's'}`);
  return { title: `Deployed ${app} ${short(to)}`, body: lines.join('\n') || 'No new commits on its branch.' };
}

/** What the notice says when a deploy did not hold: what was tried, why, and what runs now. */
export function failedNotice(app: string, tried: string, why: string, runs: string | null, rolledBack: boolean): { title: string; body: string } {
  const now = runs ? `${app} runs ${short(runs)}${rolledBack ? ' again' : ''}.` : `${app} may be down: check its service.`;
  return {
    title: rolledBack ? `Rolled back ${app} from ${short(tried)}` : `Did not deploy ${app} ${short(tried)}`,
    body: `${clip(why, 300)}\n${now} It will not try ${short(tried)} again; the next commit that passes CI is tried.`,
  };
}

/** A process as /proc shows it: its working directory and command line. */
export interface ProcView {
  cwd: string | null;
  cmdline: string[];
}

/**
 * The releases in `releasesDir` that a running process uses: its working directory or an argument of its command line
 * is inside one. dither-accounts' extractors outlive the manager's restarts (its docs/supervisor.md), so one started
 * many deploys ago still runs, and loads files, from the release it started in.
 */
export function releasesInUse(releasesDir: string, procs: ProcView[]): Set<string> {
  const base = releasesDir.replace(/\/+$/, '') + '/';
  const used = new Set<string>();
  const add = (p: string | null) => {
    if (!p || !p.startsWith(base)) return;
    const name = p.slice(base.length).split('/')[0];
    if (name && !name.startsWith('.')) used.add(name);
  };
  for (const p of procs) {
    add(p.cwd);
    for (const a of p.cmdline) add(a);
  }
  return used;
}

/**
 * dither-accounts' restarts for changed code after a deploy, as its /api/health says (its docs/supervisor.md): adopted
 * extractors whose code changed restart one at a time, minutes after the manager is up. Absent (a manager before them):
 * nothing to wait for.
 */
export interface CodeRestarts {
  queued: number;
  /** Restarts under way now (one per kind at most). */
  active: number;
  restarted: number;
  online: number;
  crashed: number;
}

/** Whether those restarts are done. */
export function codeRestartsSettled(c: CodeRestarts | null | undefined): boolean {
  return !c || (c.queued === 0 && !Number(c.active));
}
/** Restarted extractors that crashed on the new code: what rolls a deploy back (a slow restart does not). */
export function codeRestartsProblem(c: CodeRestarts | null | undefined): string | null {
  if (!c || !c.crashed) return null;
  return `${c.crashed} of the ${c.restarted} extractor${c.restarted === 1 ? '' : 's'} restarted for changed code crashed since`;
}
/**
 * Once every restart for changed code is done (none queued or under way), each restarted extractor must be online: one
 * that is not, after a grace, is new code that does not come up (the manager stops restarting its kind then).
 */
export function codeRestartsOffline(c: CodeRestarts | null | undefined): string | null {
  if (!c || !codeRestartsSettled(c) || c.online >= c.restarted) return null;
  const n = c.restarted - c.online;
  return `${n} of the ${c.restarted} extractor${c.restarted === 1 ? '' : 's'} restarted for changed code did not come online`;
}

/**
 * A release folder without the `.deploy-built` marker: a folder something runs from (current, previous, an extractor
 * that outlived the manager), or one with its dependencies installed, is a working build from before the marker and is
 * marked; only one nothing uses and without them is a half-built leftover, made again.
 */
export function unmarkedRelease(inUse: boolean, installed: boolean): 'mark' | 'rebuild' {
  return inUse || installed ? 'mark' : 'rebuild';
}

/** Extractors whose restart for changed code has not finished: waiting, under way, or not back online yet. */
export function codeRestartsUnfinished(c: CodeRestarts | null | undefined): number {
  if (!c) return 0;
  return c.queued + Number(c.active) + Math.max(0, c.restarted - c.online);
}

/**
 * A run's time (docs/deploy.md "Time"): the unit gives it TimeoutStartSec (40 min) and kills it after. Everything a run
 * does fits in RUN_BUDGET_MS, with ROLLBACK_MS kept for a rollback and its check: a forward check must be done by
 * `check`, a rollback by `end`. An app is not restarted when its check would have less than MIN_CHECK_MS.
 */
export const RUN_BUDGET_MS = 32 * 60_000;
export const ROLLBACK_MS = 12 * 60_000;
export const MIN_CHECK_MS = 6 * 60_000;
export function deadlines(runStart: number, budgetMs = RUN_BUDGET_MS, rollbackMs = ROLLBACK_MS): { check: number; end: number } {
  const end = runStart + budgetMs;
  return { check: end - rollbackMs, end };
}
export function timeToShip(now: number, d: { check: number }, min = MIN_CHECK_MS): boolean {
  return d.check - now >= min;
}

/**
 * A release being checked, saved before its restart: a run killed before the check ended leaves it for the next.
 * `phase`: restarting (saved before `current` moves), checking (it runs), rolling back.
 */
export interface Pending {
  rel: string;
  previous: string;
  target: string;
  at: string;
  phase?: 'restarting' | 'checking' | 'rolling-back';
}
/**
 * What the next run does with a check that did not finish. A release that never ran (killed before `current` moved)
 * is just forgotten: its commit is not failed. Otherwise it counts as failed, and the release before comes back
 * (`relink` unless a rollback had already moved it), restarted and checked as a rollback.
 */
export function interrupted(p: Pending | undefined, current: string | null): { drop: true } | { drop: false; relink: boolean; why: string } | null {
  if (!p) return null;
  if ((p.phase ?? 'checking') === 'restarting' && current !== p.rel) return { drop: true };
  return { drop: false, relink: current !== p.previous, why: `its check did not finish (the deployer stopped at ${p.at.slice(11, 16)} UTC)` };
}

/**
 * The release a killed chat check left is the one this deployer runs from (its unit runs chat/current's): it must not
 * judge itself. Then the run is handed to the release before's deployer, when that one can resolve it.
 */
export function reexecFrom(pendingChat: Pending | undefined, ownRelease: string | null, previousCanResolve: boolean, already: boolean): string | null {
  if (already || !pendingChat || !ownRelease || pendingChat.rel !== ownRelease || pendingChat.previous === ownRelease) return null;
  return previousCanResolve ? pendingChat.previous : null;
}

/** Whether a deployer lock ({pid, start}) belongs to a run still going (`alive` checks pid and start time). */
export function lockHeld(lock: { pid?: unknown; start?: unknown } | null, self: number, alive: (pid: number, start: string | undefined) => boolean): number | null {
  if (!lock || typeof lock.pid !== 'number' || lock.pid === self) return null;
  return alive(lock.pid, typeof lock.start === 'string' ? lock.start : undefined) ? lock.pid : null;
}

/**
 * Whether a change leaves what the hub runs as it is, so the deploy swaps in the new web build without a restart
 * (docs/deploy.md "The web app alone"): the web app, docs, tests, CI, scripts and this deployer, which each run starts
 * afresh from `current`. Anything else (the hub, the protocol, an adapter, the lockfile) restarts it. Nothing changed:
 * false, so an empty diff never skips a restart that something else asked for.
 */
export function webAlone(files: string[]): boolean {
  const spared = (f: string) => /^(packages\/(web|deploy)\/|docs\/|\.github\/|scripts\/|packages\/[^/]+\/test\/)/.test(f) || /^[^/]+\.md$|^budgets\.json$/.test(f);
  return files.length > 0 && files.every(spared);
}

/**
 * How often the deployer refreshes backups/pre-deploy.sqlite on a routine restart. A schema change refreshes it
 * regardless, so the copy runs online while the old hub still serves instead of blocking the new hub's startup.
 */
export const BACKUP_EVERY = 6 * 3_600_000;

/**
 * Whether to copy the hub's database to backups/pre-deploy.sqlite before restarting it: always when the schema or
 * migration version changed (so the new hub sees a fresh copy and skips its blocking pre-migrate copy), otherwise at
 * most every BACKUP_EVERY.
 */
export function shouldBackup(preDeployAgeMs: number | null, schemaChanged: boolean, everyMs = BACKUP_EVERY): boolean {
  if (schemaChanged) return true;
  return preDeployAgeMs === null || preDeployAgeMs >= everyMs;
}

/** Mail's schema files under packages/hub/src/mail/, matching Store's mailSchemaText(). */
export const MAIL_SCHEMA_FILE = /^schema(?:-[\w-]+)?\.sql$/;

/**
 * The hub's schema signature, matching Store's schema_sig in packages/hub/src/store.ts: MIGRATIONS + schema.sql +
 * sorted mail/schema*.sql. Returns null if MIGRATIONS cannot be read from store.ts, so callers fail safe and back up.
 */
export function hubSchemaSig(storeSource: string, schema: string, mailSchemas: readonly { name: string; text: string }[]): string | null {
  const m = storeSource.match(/^\s*(?:export\s+)?const\s+MIGRATIONS\s*=\s*(\d+)\s*;/m);
  if (!m) return null;
  const mail = [...mailSchemas]
    .filter((f) => MAIL_SCHEMA_FILE.test(f.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((f) => f.text)
    .join('\n');
  return createHash('sha256').update(`${m[1]}\n${schema}\n${mail}`).digest('hex').slice(0, 16);
}
