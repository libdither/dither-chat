import { join } from 'node:path';
import { ErrorLog, jobFailed, setErrorLog } from '../errors.ts';
import { NdjsonFile, setSpanThrowHook, setTraceSink } from '../trace.ts';
import type { HubConfig } from './config.ts';

export function openLogs({ dataDir, repoRoot, traceOn, version }: HubConfig) {
  // Every finished span to traces/hub.trace.ndjson, every hold of the event loop to traces/event-loop-stalls.ndjson,
  // both rotated by size (docs/tracing.md; scripts/trace-summary.ts reads them). DITHER_TRACE=0 turns them off.
  const traceFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/hub.trace.ndjson')) : null;
  const stallFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/event-loop-stalls.ndjson'), { maxBytes: 2 * 1024 * 1024, keep: 3 }) : null;
  if (traceFile) setTraceSink(traceFile.push);
  // Every real error, the hub's and the page's, to traces/errors.ndjson (errors.ts; the contract dither-accounts'
  // bugwatch reads, docs/tracing.md "Errors"). Off with the trace.
  const errorFile = traceOn ? new NdjsonFile(join(dataDir, 'traces/errors.ndjson'), { maxBytes: 5 * 1024 * 1024, keep: 5 }) : null;
  const errorLog = errorFile ? new ErrorLog(errorFile.push, { root: repoRoot, version: buildVersion(repoRoot, version) }).start() : null;
  if (errorLog) setErrorLog(errorLog);
  // A span a throw ended is a job that failed, but for a request (its 5xx is reported as one, server.ts) and a command to
  // an adapter (what came of it is its caller's to say: a refusal can be expected).
  if (traceOn) setSpanThrowHook((name, e) => {
    if (!/^[A-Z]+ \//.test(name) && !name.startsWith('command ')) jobFailed(name, e);
  });
  return {
    recordStall: stallFile?.push ?? null,
    close() {
      errorLog?.stop();
      traceFile?.close();
      stallFile?.close();
      errorFile?.close();
      if (traceOn) {
        setErrorLog(null);
        setSpanThrowHook(null);
        setTraceSink(null);
      }
    },
  };
}

/** This build's git short sha: DITHER_VERSION, else the checkout's HEAD; undefined when neither says. */
function buildVersion(repoRoot: string, version?: string): string | undefined {
  const v = version?.trim();
  if (v) return v.slice(0, 40);
  try {
    const r = Bun.spawnSync(['git', 'rev-parse', '--short=8', 'HEAD'], { cwd: repoRoot, stdout: 'pipe', stderr: 'ignore' });
    const sha = r.success ? r.stdout.toString().trim() : '';
    return /^[0-9a-f]{7,40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
