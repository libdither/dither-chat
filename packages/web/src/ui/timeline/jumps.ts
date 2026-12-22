import { useEffect, useRef } from 'preact/hooks';

/** Mounted timelines' jump handlers, so the composer's edit bar can scroll/reveal its message in place. */
const timelineJumps = new Set<{ has: (convId: string) => boolean; jump: (id: string, convId?: string) => void }>();

export function useTimelineJump(convIds: string[], quote: { current: (id: string, convId?: string) => void }) {
  const convIdsRef = useRef(convIds);
  convIdsRef.current = convIds;
  useEffect(() => {
    const entry = { has: (cid: string) => convIdsRef.current.includes(cid), jump: (id: string, cid?: string) => quote.current(id, cid) };
    timelineJumps.add(entry);
    return () => void timelineJumps.delete(entry);
  }, []);
}

export function revealMessage(convId: string, id: string) {
  for (const t of timelineJumps) if (t.has(convId)) return t.jump(id, convId);
  document.getElementById(`m-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
