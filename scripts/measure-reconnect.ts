/**
 * Silent socket plus a network change in headless Chromium. Linux only, opt-in, never a CI gate.
 *   bun run web:build
 *   bun scripts/measure-reconnect.ts --runs 20 --rtt 80 --loss 5
 * Each trial starts with a working socket. Black-hole just that socket, then signal an available
 * network. netem affects packets to and from the demo proxy, including the new TCP handshake.
 */
import { readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { launch } from './browser.ts';
import { startDemoHub, until } from './demo-harness.ts';
import { linkProxy } from './link-proxy.ts';
import { readSpans, summarizeRecoveries } from './trace-summary.ts';

const args = process.argv.slice(2);
const net = readlinkSync('/proc/self/ns/net');
if (args[0] !== '--isolated') {
  const child = Bun.spawnSync(['unshare', '--user', '--map-root-user', '--net', process.execPath, import.meta.path, '--isolated', net, ...args], {
    stdout: 'inherit', stderr: 'inherit',
  });
  process.exit(child.exitCode);
}

// Refuse to touch the caller's network even when invoked directly with the internal flag.
if (!args[1]?.startsWith('net:[') || args[1] === net) throw new Error('requires a private network namespace');
const option = (key: string, fallback: number, min: number, max: number) => {
  const i = args.indexOf(key);
  const n = i < 0 ? fallback : Number(args[i + 1]);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${key} must be in [${min}, ${max}]`);
  return n;
};
const runs = option('--runs', 10, 1, 1000);
if (!Number.isInteger(runs)) throw new Error('--runs must be an integer');
const rtt = option('--rtt', 80, 0, 2000);
const loss = option('--loss', 0, 0, 50);
function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { stderr: 'inherit' });
  if (result.exitCode) throw new Error(`${cmd[0]} failed`);
  return result.stdout.toString();
}
const devices = JSON.parse(run('ip', '-json', 'link', 'show'));
if (devices.length !== 1 || devices[0].ifname !== 'lo' || devices[0].flags.includes('UP')) throw new Error('requires an unused loopback device');
run('ip', 'link', 'set', 'lo', 'up');
const demo = await startDemoHub({ env: { DITHER_TRACE: '1' } });
try {
  const link = await linkProxy(demo.port);
  try {
    const { page, close } = await launch();
    try {
      await page.goto(`http://127.0.0.1:${link.port}/?perf=1#/inbox`);
      await page.until('window.__ditherAhead?.idle && __ditherAhead.pages.length', 60_000);
      const reports = () => readSpans(join(demo.dataDir, 'traces'), 0).filter((s) => s.name === 'client recovery');
      await until(() => reports().some((s) => s.attrs.reason === 'start'), 'the initial catch-up report');

      // All other flows (DevTools, the hub behind the proxy) stay in the first, unimpaired band.
      run('tc', 'qdisc', 'add', 'dev', 'lo', 'root', 'handle', '1:', 'prio', 'bands', '3', 'priomap', ...Array(16).fill('0'));
      run('tc', 'qdisc', 'add', 'dev', 'lo', 'parent', '1:3', 'handle', '30:', 'netem', 'delay', `${rtt / 2}ms`, 'loss', `${loss}%`, 'seed', '123');
      for (const [i, field] of ['src_port', 'dst_port'].entries()) {
        run('tc', 'filter', 'add', 'dev', 'lo', 'parent', '1:', 'protocol', 'ip', 'prio', String(i + 1), 'flower', 'ip_proto', 'tcp', field, String(link.port), 'flowid', '1:3');
      }

      const trials = [];
      for (let i = 0; i < runs; i++) {
        const seen = new Set(reports().map((s) => s.spanId));
        link.stall((c) => c.kind === 'ws');
        await page.eval("window.dispatchEvent(new Event('online'))");
        const row = await until(() => reports().find((s) => !seen.has(s.spanId)), { what: `recovery ${i + 1}`, timeoutMs: 60_000 });
        if (row.attrs.reason !== 'network') throw new Error(`unexpected recovery: ${row.attrs.reason}`);
        trials.push(row);
        console.log(JSON.stringify(row.attrs));
      }
      console.log(JSON.stringify({ rtt, loss, runs, summary: summarizeRecoveries(trials) }));
    } finally {
      await close();
    }
  } finally {
    await link.close();
  }
} finally {
  await demo.stop();
}
