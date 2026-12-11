/**
 * Tests for packages/approvals/src/cli.ts (dither-ask CLI).
 * Covers argument parsing, exit codes (0/64/69/75/76/77), JSON/text output formatting,
 * request/alert/status/cancel/keys/verify/card subcommands against a local port-0 mock hub.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT } from '../src/cli.ts';
import type { RequestView } from '../src/client.ts';
import { cleanTitle, displayHash, keysLine, type Kind, sha256hex } from '../src/statement.ts';
import { FakeDevice } from './helpers.ts';

const CLI = resolve(import.meta.dir, '../src/cli.ts');

let dir: string;
let tokenFile: string;
let keysFile: string;
let device: FakeDevice;
let servers: ReturnType<typeof Bun.serve>[];

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      DITHER_ASK_URL: '',
      DITHER_ASK_TOKEN_FILE: '',
      ...env,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

async function signRequest(view: RequestView, dev: FakeDevice): Promise<RequestView> {
  const { statement, signature } = await dev.answer(
    {
      id: view.id,
      kind: view.kind as Kind,
      asker: view.asker,
      created: view.created,
      expires: view.expires,
      payloadSha256: sha256hex(view.payload),
      displaySha256: displayHash(cleanTitle(view.title), view.body.replace(/\r\n/g, '\n')),
    },
    view.action!,
    view.message,
    view.created + 1000,
  );
  return { ...view, signed: true, device: { id: dev.id, name: 'Test phone', kind: 'phone' }, via: 'device', statement, signature };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'approvals-cli-'));
  tokenFile = join(dir, 'api.token');
  keysFile = join(dir, 'keys.txt');
  writeFileSync(tokenFile, 'cli_demo_token\n');
  device = await FakeDevice.make('dev_CliPhone001');
  writeFileSync(keysFile, `${keysLine(device.key())}\n`);
  servers = [];
});

afterEach(() => {
  for (const s of servers) s.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test('argument parsing and usage exit codes (help, missing args, unknown command, invalid flags)', async () => {
  const noArgs = await runCli([]);
  expect(noArgs.exitCode).toBe(EXIT.usage);
  expect(noArgs.stdout).toContain('dither-ask:');

  const helpBare = await runCli(['--help']);
  expect(helpBare.exitCode).toBe(EXIT.usage);
  expect(helpBare.stdout).toContain('dither-ask:');

  const helpSub = await runCli(['request', '--help']);
  expect(helpSub.exitCode).toBe(EXIT.ok);
  expect(helpSub.stdout).toContain('dither-ask:');

  const badCmd = await runCli(['bogus']);
  expect(badCmd.exitCode).toBe(EXIT.usage);
  expect(badCmd.stderr).toContain('no command bogus');

  const missingFlagVal = await runCli(['request', '--kind']);
  expect(missingFlagVal.exitCode).toBe(EXIT.usage);
  expect(missingFlagVal.stderr).toContain('--kind needs a value');

  const badKind = await runCli(['request', '--kind', 'invalid', '--title', 'Hi']);
  expect(badKind.exitCode).toBe(EXIT.usage);
  expect(badKind.stderr).toContain('--kind is one of');

  const badAction = await runCli(['request', '--kind', 'deploy', '--title', 'Hi', '--action', 'BAD!ACTION']);
  expect(badAction.exitCode).toBe(EXIT.usage);
  expect(badAction.stderr).toContain('--action');

  const badNum = await runCli(['status', 'apr_1', '--wait', '-5', '--url', 'http://127.0.0.1:1', '--token-file', tokenFile]);
  expect(badNum.exitCode).toBe(EXIT.usage);
  expect(badNum.stderr).toContain('--wait is a number of seconds');

  const badCardLimit = await runCli(['card', '--account', 'acc_1', '--op', 'create', '--limit', '-10']);
  expect(badCardLimit.exitCode).toBe(EXIT.usage);
  expect(badCardLimit.stderr).toContain('--limit is a non-negative USD amount');
});

test('request, alert, status, cancel, keys, and card subcommands format output and return exact exit codes', async () => {
  let mode: 'approved' | 'denied' | 'waiting' | 'tampered' | 'server_500' | 'bad_400' = 'approved';
  const created = 1_700_000_000_000;
  let lastCreated: RequestView | null = null;

  const reqId = 'apv_0123456789abcdef012345';
  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (mode === 'server_500') return new Response('boom', { status: 500 });
      if (mode === 'bad_400') return Response.json({ error: 'invalid request' }, { status: 400 });

      if (url.pathname === '/api/approvals/keys') {
        return new Response(`${keysLine(device.key())}\n`, { headers: { 'content-type': 'text/plain' } });
      }
      if (url.pathname === '/api/approvals' && req.method === 'POST') {
        const b = (await req.json()) as { kind: Kind; title: string; body?: string; payload?: string; actions?: { id: string; needs: 'signed' | 'any' }[] };
        const base: RequestView = {
          id: reqId,
          kind: b.kind,
          asker: 'cli-test',
          title: b.title,
          body: b.body ?? '',
          payload: b.payload ?? '',
          actions: b.actions ?? [
            { id: 'approve', needs: 'signed' },
            { id: 'deny', needs: 'any' },
          ],
          topic: null,
          created,
          expires: created + 300_000,
          state: b.kind === 'alert' ? 'sent' : mode === 'waiting' ? 'waiting' : 'answered',
          action: b.kind === 'alert' || mode === 'waiting' ? null : mode === 'denied' ? 'deny' : 'approve',
          message: mode === 'approved' ? 'ship it' : null,
          signed: false,
          device: null,
          via: null,
          statement: null,
          signature: null,
          cancelReason: null,
          ask: '',
        };
        if (base.state === 'answered' && base.action === 'approve') {
          lastCreated = await signRequest(base, device);
          if (mode === 'tampered') lastCreated = { ...lastCreated, message: 'tampered' };
        } else {
          lastCreated = base;
        }
        return Response.json(lastCreated);
      }
      if (url.pathname === `/api/approvals/${reqId}` && req.method === 'GET') {
        return Response.json(lastCreated!);
      }
      if (url.pathname === `/api/approvals/${reqId}/cancel` && req.method === 'POST') {
        return Response.json({ ...lastCreated!, state: 'cancelled', cancelReason: 'nevermind' });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(srv);
  const baseFlags = ['--url', `http://127.0.0.1:${srv.port}`, '--token-file', tokenFile];

  // 1. Verified signed approval -> exit 0, JSON has verified: true.
  mode = 'approved';
  const ok = await runCli(['request', '--kind', 'deploy', '--title', 'Run task', '--keys', keysFile, ...baseFlags]);
  expect(ok.exitCode).toBe(EXIT.ok);
  const okJson = JSON.parse(ok.stdout);
  expect(okJson).toMatchObject({ id: reqId, state: 'answered', action: 'approve', verified: true, message: 'ship it' });
  expect(ok.stderr).toContain("The user's message: ship it");

  // 2. Denied -> exit 77.
  mode = 'denied';
  const denied = await runCli(['request', '--kind', 'deploy', '--title', 'Delete data', '--keys', keysFile, ...baseFlags]);
  expect(denied.exitCode).toBe(EXIT.denied);
  expect(JSON.parse(denied.stdout)).toMatchObject({ action: 'deny', verified: true });

  // 3. Unanswered (waiting) -> exit 75.
  mode = 'waiting';
  const waiting = await runCli(['request', '--kind', 'deploy', '--title', 'Later', ...baseFlags]);
  expect(waiting.exitCode).toBe(EXIT.noAnswer);
  expect(waiting.stderr).toContain('no answer yet');

  // 4. Tampered signature -> exit 76, verified: false.
  mode = 'tampered';
  const badSig = await runCli(['request', '--kind', 'deploy', '--title', 'Tamper check', '--keys', keysFile, ...baseFlags]);
  expect(badSig.exitCode).toBe(EXIT.unverified);
  expect(JSON.parse(badSig.stdout).verified).toBe(false);
  expect(badSig.stderr).toContain('does not verify');

  // 5. Alert -> exit 0 (state: 'sent').
  mode = 'approved';
  const alert = await runCli(['alert', '--title', 'Backup done', ...baseFlags]);
  expect(alert.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(alert.stdout).state).toBe('sent');

  // 6. Status, cancel, and keys subcommands.
  const status = await runCli(['status', reqId, ...baseFlags]);
  expect(status.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(status.stdout).id).toBe(reqId);

  const cancel = await runCli(['cancel', reqId, '--reason', 'nevermind', ...baseFlags]);
  expect(cancel.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(cancel.stdout)).toEqual({ id: reqId, state: 'cancelled' });

  const keys = await runCli(['keys', ...baseFlags]);
  expect(keys.exitCode).toBe(EXIT.ok);
  expect(keys.stdout).toContain('dev_CliPhone001');

  // 7. Card subcommand builds card payload/title and verifies signed approval.
  const card = await runCli([
    'card',
    '--account',
    'acc_demo',
    '--op',
    'create',
    '--memo',
    'Cloud Hosting',
    '--type',
    'single-use',
    '--limit',
    '25.50',
    '--duration',
    'monthly',
    '--wait',
    '0',
    '--keys',
    keysFile,
    ...baseFlags,
  ]);
  expect(card.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(card.stdout)).toMatchObject({ kind: 'card', action: 'approve', verified: true });

  // 8. Standalone verify subcommand (valid, `--json <file>` before `verify`, `--json=<file>`, missing value, and invalid).
  const jsonFile = join(dir, 'answer.json');
  writeFileSync(jsonFile, card.stdout);
  const verified = await runCli(['verify', '--keys', keysFile, '--json', jsonFile]);
  expect(verified.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(verified.stdout).ok).toBe(true);

  const verifiedBefore = await runCli(['--json', jsonFile, '--keys', keysFile, 'verify']);
  expect(verifiedBefore.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(verifiedBefore.stdout).ok).toBe(true);

  const verifiedEq = await runCli(['--json=' + jsonFile, 'verify', '--keys', keysFile]);
  expect(verifiedEq.exitCode).toBe(EXIT.ok);
  expect(JSON.parse(verifiedEq.stdout).ok).toBe(true);

  const missingJsonVal = await runCli(['verify', '--keys', keysFile, '--json']);
  expect(missingJsonVal.exitCode).toBe(EXIT.usage);
  expect(missingJsonVal.stderr).toContain('--json needs a value');

  const stmtFile = join(dir, 'stmt.txt');
  writeFileSync(stmtFile, JSON.parse(card.stdout).statement);
  const badVerify = await runCli(['verify', '--keys', keysFile, '--statement-file', stmtFile, '--signature', 'invalid_sig']);
  expect(badVerify.exitCode).toBe(EXIT.unverified);
  expect(JSON.parse(badVerify.stdout).ok).toBe(false);

  // 9. Hub 500 maps to EXIT.unavailable (69); hub 400 maps to EXIT.usage (64).
  mode = 'server_500';
  expect((await runCli(['keys', ...baseFlags])).exitCode).toBe(EXIT.unavailable);
  mode = 'bad_400';
  expect((await runCli(['keys', ...baseFlags])).exitCode).toBe(EXIT.usage);
});
