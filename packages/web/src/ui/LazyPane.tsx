/**
 * Panes that are not the first screen are chunks of their own, so the app's first load does not download, parse and
 * run them before the list shows (docs/perf.md "Left out of the first load"): a conversation, a profile, a place's
 * page, Settings, the directory, How it sorts, and layers drawn only once opened (the viewer, the index dialog,
 * Organize, the reaction picker). Each loads when first opened. Once the hub's data is in (or at a first tap or key, if sooner), the
 * conversation's chunk loads at once, as the next thing tapped is usually one, and the rest a few seconds later, one
 * per idle moment, so a first open is drawn at once, as it was when they were in the startup chunk.
 */
import type { FunctionComponent } from 'preact';
import { useEffect } from 'preact/hooks';
import { connectionAllows, schedulePreload } from '../link.ts';
import { updateReady } from '../pwa.ts';
import { inTurn } from '../slices.ts';
import { Empty } from './bits.tsx';
import { lazyChunk } from './lazy.ts';
import { Loading } from './Loader.tsx';

/** How long after the hub's data is in the other panes begin loading at idle. */
const PRELOAD_AFTER_MS = 3000;

const soon: (() => Promise<unknown>)[] = [];
const later: (() => Promise<unknown>)[] = [];
const laterStarted = new Set<() => Promise<unknown>>();
let scheduled = false;
let stopLater: (() => void) | null = null;

let soonStarted = false;
/** Starts loading the panes wanted soon (a conversation), at once: the data is in, or a first tap or key came first. */
function loadSoon() {
  if (soonStarted) return;
  soonStarted = true;
  for (const p of soon) void p().catch(() => {});
}

function pumpLater() {
  const remaining = later.filter((p) => !laterStarted.has(p));
  if (!remaining.length) return;
  let deferred = false;
  for (const p of remaining) {
    inTurn(() => {
      if (!scheduled || updateReady.value || laterStarted.has(p)) return;
      if (!connectionAllows()) {
        if (!deferred) {
          deferred = true;
          stopLater?.();
          stopLater = schedulePreload(pumpLater, PRELOAD_AFTER_MS, () => scheduled && !updateReady.value);
        }
        return;
      }
      laterStarted.add(p);
      void p().catch(() => {
        laterStarted.delete(p);
      });
    });
  }
}

/**
 * Called once the hub's data is in (App.tsx): the conversation's chunk loads at once, the rest a few seconds later,
 * each in an idle moment of its own, when the connection allows background preloads (online, not Save-Data, not 2G).
 * If deferred while offline or on 2G/Save-Data, re-arms automatically when connectivity recovers. Returns a dispose
 * function for unmount cleanup. A tap or key before then starts the conversation's too (`whenTouched`).
 */
export function preloadPanes(): () => void {
  if (scheduled || typeof window === 'undefined') return () => {};
  scheduled = true;
  loadSoon();
  stopLater = schedulePreload(pumpLater, PRELOAD_AFTER_MS, () => scheduled && !updateReady.value);
  return () => {
    scheduled = false;
    stopLater?.();
    stopLater = null;
  };
}

/** Until the data is in: the first pointer down or key starts the conversation's chunk (App.tsx, at mount). */
export function whenTouched(): () => void {
  if (typeof window === 'undefined') return () => {};
  const go = () => (loadSoon(), stop());
  const stop = () => (removeEventListener('pointerdown', go, true), removeEventListener('keydown', go, true));
  addEventListener('pointerdown', go, true);
  addEventListener('keydown', go, true);
  return stop;
}

/**
 * A pane component from a chunk loaded with `load`. Until it is here, the pane shows the loading orb (or, when it could
 * not load, says so); `what` names the page in that message. A `layer` over the app shows nothing meanwhile. A pane
 * loaded `soon` is preloaded as soon as the data is in, the rest a few seconds later.
 */
export function lazyPane<P extends object>(load: () => Promise<FunctionComponent<P>>, what: string, o: { layer?: boolean; soon?: boolean; onFail?: () => void } = {}): FunctionComponent<P> & { preload: () => void } {
  const chunk = lazyChunk(load);
  (o.soon ? soon : later).push(chunk.load);
  function LazyPane(p: P) {
    const { mod: V, failed, retry } = chunk.use();
    useEffect(() => {
      if (o.layer && failed) o.onFail?.();
    }, [failed]);
    if (V) return <V {...p} />;
    if (o.layer) return null;
    return (
      <section class="pane">
        {failed ? (
          <Empty icon="alert" title={`Could not load ${what}`}>
            Check the connection to the hub, then try again.{' '}
            <button class="link-btn" onClick={retry}>
              Try again
            </button>
          </Empty>
        ) : (
          <Loading fill label="Loading…" />
        )}
      </section>
    );
  }
  LazyPane.preload = () => {
    laterStarted.add(chunk.load);
    void chunk.load().catch(() => {
      laterStarted.delete(chunk.load);
    });
  };
  return LazyPane;
}
