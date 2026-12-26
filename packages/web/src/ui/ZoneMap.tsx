/**
 * Picking someone's time zone on a world map (docs/profile.md "Their time"): each zone's main city a dot, night shaded
 * where it is night now, the cities on the clock of the guess (or of the one pointed at) lit. Pointing shows the
 * nearest city and its time, a click or a tap picks it, and Set keeps it; a search finds any zone by name. Its own
 * chunk, loaded when the card's Set time zone opens it.
 */
import type * as P from '@dither-chat/protocol';
import { useMemo, useRef, useState } from 'preact/hooks';
import { zoneOffset } from '../format.ts';
import { wallClock } from '../theirclock.ts';
import { CITIES, LAND, MAP_H, MAP_NORTH, MAP_SCALE, MAP_W } from './zonemap-data.ts';
import './zonemap.css';

const DEG = Math.PI / 180;
const mod = (a: number, n: number) => ((a % n) + n) % n;
const signedDiff = (a: number, b: number) => mod(a - b + 12, 24) - 12;
const wrapOffsetHour = (h: number) => mod(h + 11, 24) - 11;
/** Interpolate 24-offset posterior (-11..+12) smoothly for half-hour offsets and wrapped offsets (e.g. UTC+13). */
function postAt(post: readonly number[], offsetMin: number): number {
  const hrs = offsetMin / 60;
  const loH = Math.floor(hrs);
  const hiH = Math.ceil(hrs);
  const loIdx = wrapOffsetHour(loH) + 11;
  if (loH === hiH) return post[loIdx] ?? 0;
  const frac = hrs - loH;
  const hiIdx = wrapOffsetHour(hiH) + 11;
  return (1 - frac) * (post[loIdx] ?? 0) + frac * (post[hiIdx] ?? 0);
}
/** Whether a city's offset matches a whole-hour suggested offset (allowing ±30 min for half-hour zones and UTC+13 wrap). */
function matchesSuggested(cityOffMin: number, suggestedMin: number): boolean {
  const diff = Math.abs(mod(cityOffMin - suggestedMin + 720, 1440) - 720);
  return diff <= 30;
}
/** "Asia/Ho_Chi_Minh" → "Ho Chi Minh". */
const cityOf = (zone: string) => zone.slice(zone.lastIndexOf('/') + 1).replace(/_/g, ' ');
/** "UTC+5:30", "UTC−3", "UTC". */
function utcLabel(min: number): string {
  if (!min) return 'UTC';
  const a = Math.abs(min);
  return `UTC${min < 0 ? '−' : '+'}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
}
/** What sleep schedule their quiet midpoint implies if they live at `offsetMin`. */
function impliedSchedule(quietUtcMid: number, offsetMin: number): string {
  const localMid = mod(quietUtcMid + offsetMin / 60, 24);
  const d = signedDiff(localMid, 4);
  if (Math.abs(d) <= 1.8) return 'typical schedule';
  if (d < -1.8 && d >= -5) return 'early schedule';
  if (d > 1.8 && d <= 5) return 'late schedule';
  return 'daytime quiet';
}

/**
 * Where it is night at `ts`, as a polygon on the map: the line where the sun sets, from the sun's declination and the
 * longitude it is overhead at, closed off at the pole that is dark.
 */
function nightPath(ts: number): string {
  const d = new Date(ts);
  const day = (ts - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86_400_000;
  let decl = -23.44 * Math.cos(((2 * Math.PI) / 365) * (day + 10));
  if (Math.abs(decl) < 0.1) decl = decl < 0 ? -0.1 : 0.1;
  const sunLon = -15 * ((ts % 86_400_000) / 3_600_000 - 12);
  const pts: string[] = [];
  for (let lon = -180; lon <= 180; lon += 4) {
    const lat = Math.atan(-Math.cos((lon - sunLon) * DEG) / Math.tan(decl * DEG)) / DEG;
    pts.push(`${((lon + 180) * MAP_SCALE).toFixed(0)},${((MAP_NORTH - lat) * MAP_SCALE).toFixed(1)}`);
  }
  // Northern summer: the south pole is dark, so the night runs from the line down to the bottom edge.
  const edge = decl > 0 ? MAP_H + 2 : -2;
  return `M${pts.join('L')}L${MAP_W},${edge}L0,${edge}Z`;
}

export function ZoneMap({
  current,
  pinned,
  guess,
  post,
  suggested,
  quietUtcMid,
  onPick,
}: {
  /** The zone they have now, if it is a named one (set by you or from a profile). */
  current: string | null;
  pinned: boolean;
  /** Their clock as guessed from when they are around: its cities are lit. */
  guess: Extract<P.TheirClock, { source: 'rhythm' }> | null;
  /** 24-offset Bayesian posterior (-11..+12) to shade likely zones across the map. */
  post?: number[];
  /** Suggested whole-hour offset (minutes east of UTC) when feedback flags a shift/mismatch. */
  suggested?: number;
  /** Observed UTC quiet midpoint (hours 0..24), to explain what schedule a hovered city implies. */
  quietUtcMid?: number;
  onPick: (zone: string | null) => void;
}) {
  const now = Date.now();
  const svg = useRef<SVGSVGElement>(null);
  // Keep user-picked zone separate from `current` so suggested amber dots and posterior shading stay visible on open.
  const [picked, setPicked] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Each city's offset now, worked out once.
  const offsets = useMemo(() => new Map(CITIES.map(([z]) => [z, zoneOffset(z, now)])), []);
  const night = useMemo(() => nightPath(now), []);
  const allZones = useMemo(() => (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? CITIES.map(([z]) => z), []);
  const where = useMemo(() => new Map(CITIES.map(([z, x, y]) => [z, [x, y] as const])), []);

  const active = hover ?? picked;
  const activeOffset = active ? zoneOffset(active, now) : null;
  const maxPost = post?.length === 24 ? Math.max(...post, 0.01) : 0;
  // Lit: cities on the hovered/picked clock, else suggested/guessed clock.
  const lit = activeOffset ?? suggested ?? guess?.offset ?? null;

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/[\s_]+/g, ' ');
    if (!q) return [];
    const hits = allZones.filter((z) => z.toLowerCase().replace(/_/g, ' ').includes(q));
    // A city's own name first ("paris" before "America/Paris…"), then by name.
    return hits.sort((a, b) => +!cityOf(a).toLowerCase().startsWith(q) - +!cityOf(b).toLowerCase().startsWith(q) || a.localeCompare(b)).slice(0, 6);
  }, [query]);

  /** The city nearest a pointer, in map units; none when the nearest is far off (out at sea, say). */
  const nearest = (e: PointerEvent): string | null => {
    const r = svg.current?.getBoundingClientRect();
    if (!r) return null;
    const mx = ((e.clientX - r.left) / r.width) * MAP_W;
    const my = ((e.clientY - r.top) / r.height) * MAP_H;
    let best: string | null = null;
    let bestD = 30 ** 2;
    for (const [z, x, y] of CITIES) {
      const d = (x - mx) ** 2 + (y - my) ** 2;
      if (d < bestD) [best, bestD] = [z, d];
    }
    return best;
  };

  const pick = (z: string) => {
    setPicked(z);
    setHover(null);
    setQuery('');
  };

  const markedZone = active ?? current;
  const mark = markedZone ? where.get(markedZone) : undefined;
  const activeProb = activeOffset !== null && post?.length === 24 ? Math.round(postAt(post, activeOffset) * 100) : null;
  const activeSchedule = activeOffset !== null && quietUtcMid !== undefined ? impliedSchedule(quietUtcMid, activeOffset) : null;

  return (
    <div class="td-zone">
      <svg
        ref={svg}
        class="zm-map"
        viewBox={`0 0 ${MAP_W} ${MAP_H}`}
        role="img"
        aria-label="World map of time zones: point at a city to see its time, click to pick it"
        onPointerMove={(e) => e.pointerType === 'mouse' && setHover(nearest(e))}
        onPointerLeave={() => setHover(null)}
        onClick={(e) => {
          const z = nearest(e as unknown as PointerEvent);
          if (z) pick(z);
        }}
      >
        <path class="zm-land" d={LAND} />
        <path class="zm-night" d={night} />
        {CITIES.map(([z, x, y]) => {
          const off = offsets.get(z) ?? 0;
          if (activeOffset !== null) {
            const on = off === activeOffset;
            return <circle key={z} class={`zm-city${on ? ' lit' : ''}`} cx={x} cy={y} r={on ? 4 : 2.5} />;
          }
          if (suggested !== undefined && matchesSuggested(off, suggested)) {
            return <circle key={z} class="zm-city suggested" cx={x} cy={y} r={4.2} />;
          }
          if (post?.length === 24 && maxPost > 0.05) {
            const p = postAt(post, off);
            const rel = p / maxPost;
            const hot = p >= 0.04;
            return <circle key={z} class={`zm-city${hot ? ' lit' : ''}`} cx={x} cy={y} r={hot ? 2.4 + 2.2 * rel : 2.2} style={hot ? { opacity: 0.35 + 0.65 * rel } : undefined} />;
          }
          const on = lit !== null && off === lit;
          return <circle key={z} class={`zm-city${on ? ' lit' : ''}`} cx={x} cy={y} r={on ? 4 : 2.6} />;
        })}
        {mark && <circle class="zm-mark" cx={mark[0]} cy={mark[1]} r={9} />}
      </svg>
      <div class="zm-status" aria-live="polite">
        {active ? (
          <>
            <b>{cityOf(active)}</b> {wallClock(now, activeOffset ?? 0, true)}{' '}
            <span>
              · {utcLabel(activeOffset ?? 0)}
              {activeSchedule ? ` · ${activeSchedule}` : ''}
              {activeProb != null && activeProb >= 1 ? ` (${activeProb}%)` : ''}
            </span>
          </>
        ) : suggested !== undefined ? (
          <span>Highlighted: {utcLabel(suggested)}, closest to recent activity. Point at a city, or search.</span>
        ) : post?.length === 24 && maxPost > 0.05 ? (
          <span>Shaded by likely time zone. Point at a city to see its implied schedule, or search.</span>
        ) : guess ? (
          <span>Lit: cities on the guessed clock, {utcLabel(guess.offset)}. Point at one, or search.</span>
        ) : current ? (
          <>
            <b>{cityOf(current)}</b> {wallClock(now, zoneOffset(current, now) ?? 0, true)} <span>· {utcLabel(zoneOffset(current, now) ?? 0)}</span>
          </>
        ) : (
          <span>Point at a city, or search.</span>
        )}
      </div>
      <input
        class="zm-search"
        type="search"
        placeholder="Search a city or zone"
        aria-label="Search time zones"
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && matches[0]) {
            e.preventDefault();
            pick(matches[0]);
          }
        }}
      />
      {matches.length > 0 && (
        <div class="zm-matches" role="listbox" aria-label="Matching time zones">
          {matches.map((z) => (
            <button key={z} type="button" role="option" aria-selected={z === (picked ?? current)} onClick={() => pick(z)}>
              <b>{cityOf(z)}</b> <span>{z.replace(/_/g, ' ')}</span>
            </button>
          ))}
        </div>
      )}
      <div class="zm-actions">
        <button type="button" class="zm-set" disabled={!picked || picked === current} onClick={() => picked && onPick(picked)}>
          {picked ? `Set to ${cityOf(picked)}` : current ? `Set to ${cityOf(current)}` : 'Set'}
        </button>
        {pinned && (
          <button type="button" class="link-btn" onClick={() => onPick(null)}>
            Use what they say, or the guess
          </button>
        )}
      </div>
    </div>
  );
}
