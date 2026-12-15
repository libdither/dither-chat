/** Approximate seconds per page from the interaction logs, including hub startup and reloads.
 * Estimates affect placement only. Missing or new pages still run exactly once. */
const seconds = new Map<string, number>([
  ['a channel', 85], ['a channel, details open', 51], ['a channel, a message hovered', 13], ["a channel's stream", 15],
  ['a DM', 23], ['a DM, details open', 59], ['a group', 21], ['For you', 16], ['a server', 20], ['a folder', 62],
  ['People', 31], ['a person', 88], ["a person's profile", 36], ["a channel's About", 30], ['Search', 16],
  ['Notices', 13], ['Requests', 13], ['Accounts', 16], ['Settings', 15], ['the directory', 28],
  ['a mail list', 8], ['Feed', 8], ['Notification calibration', 8],
]);

/** Keep the first page on shard one. Every other shard also loads it to identify shared controls. */
export function responseShards(pages: { name: string }[], count: number): number[] {
  if (!Number.isInteger(count) || count < 1 || count > pages.length) throw new Error('invalid response shard count');
  const loads = Array<number>(count).fill(10);
  loads[0] = 0;
  const assigned: number[] = [];
  const order = pages.map(({ name }, i) => ({ i, cost: seconds.get(name) ?? 20 }));
  order.sort((a, b) => Number(b.i === 0) - Number(a.i === 0) || b.cost - a.cost);
  for (const { i, cost } of order) {
    const shard = loads.indexOf(Math.min(...loads));
    loads[shard] += cost;
    assigned[i] = shard + 1;
  }
  return assigned;
}
