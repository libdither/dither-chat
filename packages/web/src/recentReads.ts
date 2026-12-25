import { logoutHooks } from './login.ts';
import { eventHooks } from './state.ts';
import { onBootstrapReset } from './versions.ts';

/** A few recent answers in this tab only. Dropping the promise also retires an unfinished read. */
export function recentReads<K, V>(limit: number, ttl = 15_000) {
  const entries = new Map<K, { answer: Promise<V>; expires: number; timer: ReturnType<typeof setTimeout> }>();
  function drop(key: K) {
    clearTimeout(entries.get(key)?.timer);
    entries.delete(key);
  }
  function clear() {
    for (const key of entries.keys()) drop(key);
  }
  logoutHooks.add(clear);
  onBootstrapReset(clear);
  eventHooks.add((ev) => {
    if (ev.t === 'retention' || ev.t === 'account.removed' || ev.t === 'conversation.removed') clear();
  });
  function read(key: K, load: () => Promise<V>): Promise<V> {
    const hit = entries.get(key);
    if (hit && hit.expires > Date.now()) return hit.answer;
    if (hit) drop(key);
    if (entries.size >= limit) drop(entries.keys().next().value!);
    const answer = load();
    const forget = () => {
      if (entries.get(key)?.answer === answer) drop(key);
    };
    entries.set(key, { answer, expires: Date.now() + ttl, timer: setTimeout(forget, ttl) });
    void answer.catch(forget);
    return answer;
  }
  return { read, clear, drop, keys: () => entries.keys() };
}
