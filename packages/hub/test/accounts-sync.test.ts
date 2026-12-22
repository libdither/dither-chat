import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildProtocolManifest, checkAccounts, extractMailInterfaceDecls, syncAccounts } from '../../../scripts/accounts-sync.ts';

let root: string, chat: string, accounts: string, protocol: string, copy: string;
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, 'utf8');
const types = 'export interface MailAddress { email: string }';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'accounts-sync-'));
  chat = join(root, 'chat');
  accounts = join(root, 'dither-accounts');
  protocol = join(chat, 'packages/protocol');
  copy = join(accounts, 'packages/chat-protocol');
  mkdirSync(copy, { recursive: true });
  put(join(protocol, 'package.json'), '{}');
  put(join(protocol, 'src/mail-iface.ts'), '// Generated copy\n' + types + '\n');
  put(join(protocol, 'src/http/index.ts'), 'export {};');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('the manifest is ordered, covers nested sources and package metadata and ignores build debris', () => {
  put(join(protocol, 'src/.hidden'), '');
  put(join(protocol, 'src/node_modules/vendor/index.ts'), '');
  put(join(protocol, 'dist/index.js'), '');
  const manifest = buildProtocolManifest(protocol);
  expect(manifest.map((f) => f.path)).toEqual(['package.json', 'src/http/index.ts', 'src/mail-iface.ts']);
  expect(manifest[0].sha256).toBe(new Bun.CryptoHasher('sha256').update('{}').digest('hex'));
  expect(checkAccounts({ chat, accounts }).protocol.different).toEqual(manifest.map((f) => f.path));
  expect(syncAccounts({ chat, accounts }).compatible).toBe(true);
  expect(buildProtocolManifest(copy)).toEqual(manifest);
  expect(syncAccounts({ chat, accounts }).copied).toEqual([]);
});

test('drift and extra files are reported separately and an extra is never deleted', () => {
  syncAccounts({ chat, accounts });
  put(join(copy, 'src/extra.ts'), 'extra');
  put(join(copy, 'src/http/index.ts'), 'old');
  const result = checkAccounts({ chat, accounts });
  expect(result.compatible).toBe(false);
  expect(result.protocol).toMatchObject({ extra: ['src/extra.ts'], different: ['src/http/index.ts'] });
  expect(read(join(copy, 'src/http/index.ts'))).toBe('old');
  expect(syncAccounts({ chat, accounts }).copied).toEqual(['src/http/index.ts']);
  expect(read(join(copy, 'src/extra.ts'))).toBe('extra');
  expect(checkAccounts({ chat, accounts }).compatible).toBe(false);
});

test('only exported declarations survive reordered builders and misleading comments', () => {
  const alias = 'export type Addresses = MailAddress[];';
  const source = `// export interface MailAddress\ninterface Hidden {}\n${alias}\nconst ids = [];\n${types}\nexport const mail = {};`;
  expect(extractMailInterfaceDecls(source)).toBe(alias + '\n\n' + types);
  expect(() => extractMailInterfaceDecls('// ' + types + '\n' + alias)).toThrow('MailAddress');
});

test('check leaves both copies alone, then sync publishes the refreshed types in one pass', () => {
  const path = join(protocol, 'src/mail-iface.ts');
  const next = types + '\n\n/** Names */\nexport type Names = string[];';
  put(join(accounts, 'packages/interfaces/src/mail.ts'), 'import "builder";\n' + next + '\nconst ops = {};');
  expect(checkAccounts({ chat, accounts }).mailDiffers).toBe(true);
  expect(read(path)).toBe('// Generated copy\n' + types + '\n');
  expect(syncAccounts({ chat, accounts })).toMatchObject({ compatible: true, mailUpdated: true });
  expect(read(path)).toBe('// Generated copy\n' + next + '\n');
  expect(read(join(copy, 'src/mail-iface.ts'))).toBe(read(path));
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types);
  expect(() => syncAccounts({ chat, accounts })).toThrow('Names');
  expect(read(path)).toContain('Names');
});

test('adapter-only differences are advisory in both directions', () => {
  const fallback = join(chat, 'packages/adapter-signal/src');
  const live = join(accounts, 'extractors/signal/src');
  put(join(fallback, 'a.ts'), 'local');
  put(join(live, 'a.ts'), 'live');
  put(join(fallback, 'b.ts'), '');
  put(join(live, 'c.ts'), '');
  const result = syncAccounts({ chat, accounts });
  expect(result.compatible).toBe(true);
  expect(result.adapters).toContainEqual({ kind: 'signal', total: 3, different: ['a.ts', 'b.ts', 'c.ts'] });
  expect(read(join(fallback, 'a.ts'))).toBe('local');
  expect(read(join(live, 'a.ts'))).toBe('live');
});

test('CLI --check --json distinguishes missing checkout, drift and compatibility', () => {
  // Run the actual entry point against two fixtures, including its default sibling resolution.
  const script = join(chat, 'scripts/accounts-sync.ts');
  put(script, read(join(import.meta.dir, '../../../scripts/accounts-sync.ts')));
  const run = (...args: string[]) => Bun.spawnSync(['bun', script, '--check', '--json', ...args], {
    cwd: chat, env: { ...process.env, NODE_PATH: join(import.meta.dir, '../../../node_modules') },
  });
  expect(run(join(root, 'missing')).exitCode).toBe(2);
  const drift = run();
  expect(drift.exitCode).toBe(1);
  expect(JSON.parse(drift.stdout.toString()).compatible).toBe(false);
  syncAccounts({ chat, accounts });
  expect(run(accounts).exitCode).toBe(0);
});
