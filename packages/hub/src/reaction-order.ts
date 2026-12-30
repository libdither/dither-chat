import { dot, type EmbeddingStore } from './embeddings.ts';
import type { Store } from './store.ts';

interface Context {
  id: string;
  network: string;
  conversation_id: string;
  author_id: string | null;
}

interface Vote {
  message_id: string;
  key: string;
  at: number;
}

const HISTORY = 512;

/**
 * Rank the picker's existing candidates. Each earlier use is a vote, weighted by the setting, how
 * recently it happened and how similar the messages are. The only embedding work here is a lookup
 * and a dot product on the notification model's centred unit vectors. Missing vectors are neutral.
 */
export function reactionOrder(store: Store, vectors: EmbeddingStore | undefined, id: string, keys: string[], now = Date.now()): string[] {
  const target = store.one<Context>('SELECT id, network, conversation_id, author_id FROM message WHERE id = ? AND deleted = 0', id);
  if (!target || keys.length < 2) return keys;

  // Read backwards in the per-identity index. Limit before merging accounts so a long import
  // cannot turn opening the picker into a scan. Untimed uses already count toward the shortlist.
  const selves = store.raw<{ self_identity: string }>(
    'SELECT DISTINCT self_identity FROM account WHERE self_identity IS NOT NULL AND (demo = 0 OR NOT EXISTS (SELECT 1 FROM account WHERE demo = 0))',
  );
  const scores = new Map(keys.map((key) => [key, 0]));
  const votes = selves
    .flatMap(({ self_identity }) =>
      store.raw<Vote>(
        'SELECT message_id, key, at FROM reaction WHERE identity_id = ? AND at > 0 AND at <= ? ORDER BY at DESC LIMIT ?',
        self_identity, now, HISTORY,
      ),
    )
    .sort((a, b) => b.at - a.at)
    .slice(0, HISTORY)
    .filter((r) => r.message_id !== id && scores.has(r.key));
  if (!votes.length) return keys;

  const ids = [...new Set(votes.map((r) => r.message_id))];
  const rows = store.raw<Context>(
    'SELECT id, network, conversation_id, author_id FROM message WHERE id IN (SELECT value FROM json_each(?)) AND deleted = 0',
    JSON.stringify(ids),
  );
  const messages = new Map(rows.map((m) => [m.id, m]));
  const query = vectors?.vector(id);
  const past = query && vectors?.many([...messages.keys()]);
  for (const r of votes) {
    const m = messages.get(r.message_id);
    if (!m) continue;
    const days = (now - r.at) / 86_400_000;
    // Keep a long-term vote, with extra weight for habits over the last week, day and hour.
    const recent = 1 + 2 * 2 ** (-days / 7) + 4 * 2 ** -days + 8 * 2 ** (-24 * days);
    const network = m.network === target.network ? 2 : 1;
    const chat = m.conversation_id === target.conversation_id ? 2 : 1;
    const author = m.author_id && m.author_id === target.author_id ? 2 : 1;
    const prior = past?.get(m.id);
    const similar = query && prior ? Math.exp(4 * dot(query.v, prior.v)) : 1;
    scores.set(r.key, scores.get(r.key)! + recent * network * chat * author * similar);
  }
  // Stable sort keeps the original frequency order for ties, including keys with no timed history.
  return [...keys].sort((a, b) => scores.get(b)! - scores.get(a)!);
}
