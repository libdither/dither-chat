import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildProtocolManifest, checkAccounts, extractMailInterfaceDecls, runCli, syncAccounts } from '../../../scripts/accounts-sync.ts';

let root: string, chat: string, accounts: string, protocol: string, copy: string;
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, 'utf8');
const types = 'export interface MailAddress { email: string }';
const mail = 'src/mail-iface.ts';
const wire = `
export const PROTOCOL_VERSION = 1;
export type AdapterCommand = { t: 'answer'; id: string; request: string };
export type AdapterEvent = { t: 'hello'; capabilities: 'chat'[] } | { t: 'reply'; id: string; ok: boolean };
`;
const pkg = '@dither-chat/protocol';
function fixture(dir: string, manager: boolean) {
  const entries = {
    '.': './src/index.ts', './client': './src/adapter-client.ts', './mail-iface': './src/mail-iface.ts',
    './ids': './src/ids.ts', './secret-file': './src/secret-file.ts', './compose': './src/compose.ts',
    ...(manager ? { './outlive': './src/outlive.ts', './article': './src/article.ts' } : { './validate': './src/validate.ts' }),
  };
  put(join(dir, 'package.json'), JSON.stringify({ name: pkg, type: 'module', exports: entries }));
  put(join(dir, 'src/index.ts'), "export * from './adapter.ts';");
  put(join(dir, 'src/adapter.ts'), manager ? wire.replace("'chat'[]", "readonly ('chat' | 'extra')[]").replace("request: string }", "request: string } | { t: 'extra' }") : wire);
  put(join(dir, mail), (manager ? '// Manager copy\n' : '// Chat copy\n') + types + '\n');
  put(join(dir, 'src/ids.ts'), 'export const hubId = String;');
  put(join(dir, 'src/compose.ts'), 'export {};');
  put(join(dir, 'src/secret-file.ts'), 'export const readSecretFile = String, writeSecretFile = String;');
  if (manager) {
    put(join(dir, 'src/article.ts'), 'export const htmlToMarkdown = String, htmlPreview = String;');
    put(join(dir, 'src/outlive.ts'), `
      export const exitWhenManagerGone = Boolean, recordExitCode = Number, reconnectDelay = Number;
      export function managerHandshake() {
        let held = false;
        return {
          message: (t: string) => t === 'manager-going' && (held = true) && 'holding',
          opened: () => ({t: 'resumed', held}),
        };
      }
    `);
    put(join(dir, 'src/adapter-client.ts'), `
      import { managerHandshake } from './outlive.ts';
      export class RefusalError extends Error {}
      export function linkHub() {
        const h = managerHandshake();
        return { ask: String, opened: h.opened, receive: (m: {t:string; aid?:string}) =>
          h.message(m.t) || (m.t === 'answer' && m.aid ? 'manager' : 'command') };
      }
    `);
  } else {
    put(join(dir, 'src/validate.ts'), 'export const validateHubCommand = Boolean;');
    put(join(dir, 'src/adapter-client.ts'), "export const linkHub = () => 'local';");
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'accounts-sync-'));
  chat = join(root, 'chat');
  accounts = join(root, 'dither-accounts');
  protocol = join(chat, 'packages/protocol');
  copy = join(accounts, 'packages/chat-protocol');
  fixture(protocol, false);
  fixture(copy, true);
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('the manifest is ordered, covers nested sources and package metadata and ignores build debris', () => {
  put(join(protocol, 'src/.hidden'), '');
  put(join(protocol, 'src/node_modules/vendor/index.ts'), '');
  put(join(protocol, 'dist/index.js'), '');
  put(join(protocol, 'src/http/index.ts'), 'export {};');
  const manifest = buildProtocolManifest(protocol);
  const paths = manifest.map((f) => f.path);
  expect(paths).toEqual([...paths].sort());
  expect(paths).toContain('src/http/index.ts');
  expect(paths.some((p) => /hidden|vendor|dist/.test(p))).toBe(false);
  expect(manifest[0].sha256).toBe(new Bun.CryptoHasher('sha256').update(read(join(protocol, 'package.json'))).digest('hex'));
});

test('sync preserves both import graphs and the manager handover, and converges in one pass', () => {
  const next = types + '\n\n/** Names */\nexport type Names = string[];';
  put(join(accounts, 'packages/interfaces/src/mail.ts'), 'import "builder";\n' + next + '\nconst ops = {};');
  const before = [protocol, copy].map(buildProtocolManifest);
  const result = syncAccounts({ chat, accounts });
  expect(result).toMatchObject({ compatible: true, mailUpdated: true, copied: [mail] });
  expect(result.protocol.extra).toEqual(['src/article.ts', 'src/outlive.ts']);
  expect(result.protocol.different).toContain('src/adapter-client.ts');
  for (const [i, dir] of [protocol, copy].entries()) {
    expect(buildProtocolManifest(dir).filter((f) => f.path !== mail)).toEqual(before[i].filter((f) => f.path !== mail));
    expect(read(join(dir, mail))).toBe((i === 1 ? '// Manager copy\n' : '// Chat copy\n') + next + '\n');
  }
  // Resolve the actual package subpaths in fresh processes, outside Bun's import cache.
  for (const [cwd, dir, code] of [
    [chat, protocol, "import { linkHub } from '@dither-chat/protocol/client'; console.log(linkHub());"],
    [accounts, copy, `
      import { linkHub } from '@dither-chat/protocol/client';
      import { managerHandshake } from '@dither-chat/protocol/outlive';
      import { htmlToMarkdown } from '@dither-chat/protocol/article';
      const c = linkHub();
      console.log(htmlToMarkdown('post'), c.receive({t:'manager-going'}), c.opened().held,
        c.receive({t:'answer',aid:'a'}), c.receive({t:'answer',id:'c'}), typeof managerHandshake);
    `],
  ]) {
    mkdirSync(join(cwd, 'node_modules/@dither-chat'), { recursive: true });
    symlinkSync(dir, join(cwd, 'node_modules', pkg));
    const run = Bun.spawnSync([process.execPath, '-e', code], { cwd });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe(cwd === chat ? 'local' : 'post holding true manager command function');
  }
  expect(syncAccounts({ chat, accounts })).toMatchObject({ compatible: true, mailUpdated: false, copied: [] });
});

test('only exported declarations survive reordered builders and misleading comments', () => {
  const alias = 'export type Addresses = MailAddress[];';
  const source = `// export interface MailAddress\ninterface Hidden {}\n${alias}\nconst ids = [];\n${types}\nexport const mail = {};`;
  expect(extractMailInterfaceDecls(source)).toBe(alias + '\n\n' + types);
  expect(() => extractMailInterfaceDecls('// ' + types + '\n' + alias)).toThrow('MailAddress');
});

test('an output linked to another source is never overwritten', () => {
  rmSync(join(copy, mail));
  symlinkSync(join(protocol, mail), join(copy, mail));
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  expect(() => syncAccounts({ chat, accounts })).toThrow('ordinary generated file');
  expect(read(join(protocol, mail))).not.toContain('More');
});

test('a runtime statement in a generated file stops both writes', () => {
  const path = join(copy, mail);
  put(path, read(path) + 'export const runtime = true;\n');
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  expect(() => syncAccounts({ chat, accounts })).toThrow('only exported mail types');
  expect(read(path)).toContain('runtime');
  expect(read(join(protocol, mail))).not.toContain('More');
});

test('after an interruption, sync writes only the outstanding copy', () => {
  const next = types + '\n\nexport type More = string;';
  put(join(accounts, 'packages/interfaces/src/mail.ts'), next);
  put(join(protocol, mail), '// Chat copy\n' + next + '\n');
  put(join(copy, 'src/.mail-iface.ts.old.tmp'), 'interrupted');
  expect(syncAccounts({ chat, accounts })).toMatchObject({ compatible: true, mailUpdated: false, copied: [mail] });
  expect(read(join(copy, mail))).toBe('// Manager copy\n' + next + '\n');
  expect(buildProtocolManifest(copy).some((f) => f.path.endsWith('.tmp'))).toBe(false);
});

test('a failed second rename rolls back the first copy and removes temporary files', () => {
  const before = [protocol, copy].map(buildProtocolManifest);
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  const rename = fs.renameSync;
  const spy = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === join(copy, mail)) throw new Error('second rename failed');
    rename(from, to);
  });
  try {
    expect(() => syncAccounts({ chat, accounts })).toThrow('second rename failed');
    expect(spy.mock.calls.map(([, to]) => to)).toEqual([join(protocol, mail), join(copy, mail), join(protocol, mail)]);
  } finally {
    spy.mockRestore();
  }
  expect([protocol, copy].map(buildProtocolManifest)).toEqual(before);
  for (const dir of [protocol, copy]) expect(fs.readdirSync(join(dir, 'src')).some((f) => f.endsWith('.tmp'))).toBe(false);
});

test('rollback preserves an intervening edit and reports both failures', () => {
  const local = join(protocol, mail);
  const edit = '// Updated header\n' + types + '\n';
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  const rename = fs.renameSync;
  const spy = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === join(copy, mail)) {
      put(local, edit);
      throw new Error('second rename failed');
    }
    rename(from, to);
  });
  try {
    expect(() => syncAccounts({ chat, accounts })).toThrow(/second rename failed.*File changed during sync/);
  } finally {
    spy.mockRestore();
  }
  expect(read(local)).toBe(edit);
  expect(read(join(copy, mail))).toBe('// Manager copy\n' + types + '\n');
});

test('an upstream type removed from either generated copy stops both writes', () => {
  const path = join(copy, mail);
  put(path, read(path) + 'export type Names = string[];\n');
  expect(() => syncAccounts({ chat, accounts })).toThrow('Names');
  expect(read(path)).toContain('Names');
});

for (const [name, breakContract, problem] of [
  ['new chat command', () => put(join(protocol, 'src/adapter.ts'), wire.replace('request: string }', "request: string } | { t: 'added' }")), 'added'],
  ['unversioned manager', () => put(join(copy, 'src/adapter.ts'), wire.replace('const PROTOCOL_VERSION', 'let PROTOCOL_VERSION')), 'assignable'],
  ['command narrowed by the manager', () => put(join(copy, 'src/adapter.ts'), wire.replace('request: string', 'request: number')), 'request'],
  ['event unknown to chat', () => put(join(copy, 'src/adapter.ts'), wire.replace("'reply'", "'other'")), 'other'],
  ['protocol version changed', () => put(join(protocol, 'src/adapter.ts'), wire.replace('= 1', '= 2')), 'assignable'],
  ['lost manager link', () => put(join(copy, 'src/adapter-client.ts'), read(join(protocol, 'src/adapter-client.ts'))), 'ask'],
  ['unresolved import in a nested entry point', () => put(join(protocol, 'src/validate.ts'), "export * from './missing.ts'"), 'missing'],
  ['a type required by the proposed mail copy', () => put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type Names = MissingType;'), 'MissingType'],
] as const) {
  test(`no writes with an unsafe candidate: ${name}`, () => {
    put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
    breakContract();
    const before = [protocol, copy].map(buildProtocolManifest);
    const result = syncAccounts({ chat, accounts });
    expect(result.issues.join('\n')).toContain(problem);
    expect(result).toMatchObject({ compatible: false, mailUpdated: false, copied: [] });
    expect([protocol, copy].map(buildProtocolManifest)).toEqual(before);
  });
}

test('adapter-only differences are advisory in both directions', () => {
  const fallback = join(chat, 'packages/adapter-signal/src');
  const live = join(accounts, 'extractors/signal/src');
  put(join(fallback, 'a.ts'), 'local');
  put(join(live, 'a.ts'), 'live');
  put(join(fallback, 'b.ts'), '');
  put(join(live, 'c.ts'), '');
  const result = checkAccounts({ chat, accounts });
  expect(result.compatible).toBe(true);
  expect(result.adapters).toContainEqual({ kind: 'signal', total: 3, different: ['a.ts', 'b.ts', 'c.ts'] });
  expect(read(join(fallback, 'a.ts'))).toBe('local');
  expect(read(join(live, 'a.ts'))).toBe('live');
});

function cli(...args: string[]) {
  const stdout: string[] = [], stderr: string[] = [];
  const exitCode = runCli(chat, ['--json', ...args], { log: (s) => stdout.push(s), error: (s) => stderr.push(s) });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

test('help and invalid arguments never start a write', () => {
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  const before = [protocol, copy].map(buildProtocolManifest);
  const help = cli('--help');
  expect(help.exitCode).toBe(0);
  expect(JSON.parse(help.stdout).usage).toContain('--check');
  const typo = cli('--chcek');
  expect(typo.exitCode).toBe(2);
  expect(JSON.parse(typo.stderr).error).toContain('--check');
  expect(cli('--dry-run').exitCode).toBe(2);
  expect(cli(accounts, 'extra').exitCode).toBe(2);
  expect(cli('').exitCode).toBe(2);
  expect([protocol, copy].map(buildProtocolManifest)).toEqual(before);
});

test('CLI --check --json reports a missing checkout as invalid input', () => {
  expect(cli('--check', join(root, 'missing')).exitCode).toBe(2);
});

test('CLI --check --json reports stale mail declarations without touching either package', () => {
  put(join(accounts, 'packages/interfaces/src/mail.ts'), types + '\nexport type More = string;');
  const before = [protocol, copy].map(buildProtocolManifest);
  const drift = cli('--check');
  expect(drift.exitCode).toBe(1);
  expect(JSON.parse(drift.stdout)).toMatchObject({ compatible: false, mailDiffers: true });
  expect([protocol, copy].map(buildProtocolManifest)).toEqual(before);
});

test('CLI succeeds with independently maintained package implementations', () => {
  const script = join(chat, 'scripts/accounts-sync.ts');
  put(script, read(join(import.meta.dir, '../../../scripts/accounts-sync.ts')));
  mkdirSync(join(chat, 'node_modules'));
  symlinkSync(join(import.meta.dir, '../../../node_modules/typescript'), join(chat, 'node_modules/typescript'));
  const result = Bun.spawnSync([process.execPath, script, '--json', '--check', accounts], { cwd: chat });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).compatible).toBe(true);
});

test('write mode exits 1 when the manager has lost its public article export', () => {
  const path = join(copy, 'package.json');
  const manifest = JSON.parse(read(path));
  delete manifest.exports['./article'];
  put(path, JSON.stringify(manifest));
  const failed = cli(accounts);
  expect(failed.exitCode).toBe(1);
  expect(JSON.parse(failed.stdout).issues.join('\n')).toContain('manager/article');
});
