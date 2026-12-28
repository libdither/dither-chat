/** bun scripts/accounts-sync.ts [--check] [--json] [path to dither-accounts] (docs/accounts.md). */
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

interface Roots {
  chat: string;
  accounts: string;
}

function files(root: string): string[] {
  const out: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(root, path));
    }
  }
  if (existsSync(root)) walk(root);
  return out.sort();
}

function mailTypes(source: string, file: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const types = tree.statements.filter((s): s is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
    (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  return { tree, types };
}

/** Keep field comments and declaration docs, leaving imports, builders and operation tables behind. */
export function extractMailInterfaceDecls(source: string, required: string[] = ['MailAddress']): string {
  const { tree, types } = mailTypes(source, 'mail.ts');
  const names = new Set(types.map((t) => t.name.text));
  const missing = required.filter((name) => !names.has(name));
  if (!types.length || missing.length) throw new Error(`mail.ts missing exported declarations: ${missing.join(', ') || 'no mail types'}`);
  return types.map((t, i) => source.slice(t.getStart(tree, i > 0), t.end)).join('\n\n');
}

const MAIL = 'src/mail-iface.ts';

/** Only the generated mail declarations have one source of truth. Never replace either package's implementation. */
function mailCopy(root: string, upstream: string) {
  const path = join(root, MAIL);
  if (!lstatSync(path).isFile()) throw new Error(`Expected an ordinary generated file at ${path}`);
  const before = readFileSync(path, 'utf8');
  const { tree, types } = mailTypes(before, path);
  if (!types.length || tree.statements.length !== types.length) throw new Error(`${path} must contain only exported mail types`);
  const required = new Set(['MailAddress', ...types.map((t) => t.name.text)]);
  const content = before.slice(0, types[0].getStart(tree)) + extractMailInterfaceDecls(upstream, [...required]) + '\n';
  return { path, before, content };
}

type Copy = ReturnType<typeof mailCopy>;

// Compile against each package's actual public entry points. No code from either checkout is executed.
// The manager can accept more commands and advertise more capabilities (hello accepts a string array).
// Its events must fit chat, and chat's commands must fit the manager.
const contract = `
import * as Chat from 'chat';
import * as Manager from 'manager';
import { linkHub as localLink } from 'chat/client';
import type { MailAddress as LocalMail } from 'chat/mail-iface';
import type { MailAddress as RemoteMail } from 'manager/mail-iface';
import { linkHub, RefusalError } from 'manager/client';
import { managerHandshake, exitWhenManagerGone, recordExitCode, reconnectDelay } from 'manager/outlive';
import { htmlToMarkdown, htmlPreview } from 'manager/article';
import { hubId } from 'manager/ids';
import { readSecretFile, writeSecretFile } from 'manager/secret-file';
declare const client: ReturnType<typeof linkHub>;
client.ask('check');
type Version<V extends number> = number extends V ? never : V;
const version: Version<typeof Chat.PROTOCOL_VERSION> = Manager.PROTOCOL_VERSION;
const otherVersion: Version<typeof Manager.PROTOCOL_VERSION> = Chat.PROTOCOL_VERSION;
declare const command: Chat.AdapterCommand;
const accepted: Manager.AdapterCommand = command;
type Hello = Extract<Chat.AdapterEvent, { t: 'hello' }>;
type Incoming = Exclude<Chat.AdapterEvent, Hello> | (Omit<Hello, 'capabilities'> & { capabilities: readonly string[] });
declare const event: Manager.AdapterEvent;
const received: Incoming = event;
// Check both directions: an optional member missing from one MessageFact is otherwise invisible.
type Notice<E> = E extends { t: 'message', message: infer M } ? M extends { system?: infer S } ? S : never : never;
declare const localNotice: Notice<Chat.AdapterEvent>;
declare const remoteNotice: Notice<Manager.AdapterEvent>;
const outboundNotice: typeof remoteNotice = localNotice;
const inboundNotice: typeof localNotice = remoteNotice;
`;

function entryPoints(root: string, alias: string) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@dither-chat/protocol' || !pkg.exports?.['.']) throw new Error(`Invalid protocol package in ${root}`);
  const paths: Record<string, string[]> = {};
  for (const [key, file] of Object.entries(pkg.exports)) {
    if ((key !== '.' && !key.startsWith('./')) || typeof file !== 'string' || !file.startsWith('./src/') || file.split('/').includes('..')) {
      throw new Error(`Unsupported protocol export ${key} in ${root}`);
    }
    paths[alias + key.slice(1)] = [join(root, file)];
  }
  return paths;
}

// Only the standard library shipped with this compiler is immutable across checks.
// Always read both packages and their dependencies again, including after a write.
const libraries = new Map<string, ts.SourceFile>();

function checkCandidate(source: string, target: string, copies: Copy[]): string[] {
  const paths = { ...entryPoints(source, 'chat'), ...entryPoints(target, 'manager') };
  const probe = join(source, 'check-contract.ts');
  const overlay = new Map(copies.map((c) => [c.path, c.content]));
  overlay.set(probe, contract);
  // Resolve the workspace's ambient types, never those of an unrelated caller or parent directory.
  const typeRoot = resolve(source, '../../node_modules/@types');
  const options: ts.CompilerOptions = {
    noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, verbatimModuleSyntax: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths, lib: ['lib.es2022.d.ts'], typeRoots: [typeRoot], types: existsSync(join(typeRoot, 'bun')) ? ['bun'] : [],
  };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (path) => overlay.get(path) ?? read(path);
  const lib = dirname(ts.getDefaultLibFilePath(options));
  const load = host.getSourceFile;
  host.getSourceFile = (file, ...rest) => {
    if (dirname(file) !== lib || !file.endsWith('.d.ts')) return load(file, ...rest);
    const sourceFile = libraries.get(file) ?? load(file, ...rest);
    if (sourceFile) libraries.set(file, sourceFile);
    return sourceFile;
  };
  const program = ts.createProgram([...Object.values(paths).flat(), ...overlay.keys()], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const file = d.file && d.file.fileName !== probe ? d.file.fileName : 'protocol contract';
    return `${file}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
  });
}

/** The manifest is the sorted wire package inventory itself. No generated files in either checkout. */
export function buildProtocolManifest(root: string) {
  const paths = files(join(root, 'src')).map((name) => join('src', name));
  if (existsSync(join(root, 'package.json'))) paths.unshift('package.json');
  return paths.map((path) => ({ path, sha256: Bun.SHA256.hash(readFileSync(join(root, path)), 'hex') }));
}

function protocolDrift({ chat, accounts }: Roots) {
  const manifest = buildProtocolManifest(join(chat, 'packages/protocol'));
  if (manifest[0]?.path !== 'package.json') throw new Error('missing packages/protocol/package.json');
  const actual = new Map(buildProtocolManifest(join(accounts, 'packages/chat-protocol')).map((f) => [f.path, f.sha256]));
  const different: string[] = [];
  for (const { path, sha256 } of manifest) {
    if (actual.get(path) !== sha256) different.push(path);
    actual.delete(path);
  }
  return { manifest, different, extra: [...actual.keys()] };
}

function adapterDrift({ chat, accounts }: Roots) {
  return ['discord', 'matrix', 'signal', 'whatsapp'].map((kind) => {
    const live = join(accounts, 'extractors', kind, 'src');
    const copy = join(chat, 'packages', `adapter-${kind}`, 'src');
    const all = [...new Set([...files(live), ...files(copy)])].sort();
    const different = all.filter((file) => {
      const a = join(live, file);
      const b = join(copy, file);
      return !existsSync(a) || !existsSync(b) || !readFileSync(a).equals(readFileSync(b));
    });
    return { kind, total: all.length, different };
  });
}

function inspect(roots: Roots) {
  const source = resolve(roots.chat, 'packages/protocol');
  const target = resolve(roots.accounts, 'packages/chat-protocol');
  if (!existsSync(target)) throw new Error(`no dither-accounts at ${roots.accounts}`);
  const upstream = readFileSync(join(roots.accounts, 'packages/interfaces/src/mail.ts'), 'utf8');
  const copies = [mailCopy(source, upstream), mailCopy(target, upstream)];
  const protocol = protocolDrift(roots);
  const issues = checkCandidate(source, target, copies);
  const adapters = adapterDrift(roots);
  const mailDiffers = copies.some((c) => c.content !== c.before);
  return { copies, result: { compatible: !mailDiffers && !issues.length, mailDiffers, protocol, issues, adapters } };
}

export function checkAccounts(roots: Roots) {
  return inspect(roots).result;
}

// Publish each file by rename. An interrupted run can finish on the next sync.
// Avoid truncating either copy or rolling back over an intervening edit.
function replace(path: string, before: string, after: string) {
  const temp = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(temp, after, { flag: 'wx' });
    if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== before) throw new Error(`File changed during sync: ${path}`);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function syncAccounts(roots: Roots) {
  const { copies, result } = inspect(roots);
  if (!result.mailDiffers || result.issues.length) return { ...result, copied: [], mailUpdated: false };

  const [chat, accounts] = copies;
  const changed = copies.filter((c) => c.content !== c.before);
  const applied: Copy[] = [];
  try {
    for (const c of changed) {
      replace(c.path, c.before, c.content);
      applied.push(c);
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const c of applied.reverse()) {
      try {
        replace(c.path, c.content, c.before);
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `${error}. Could not restore all copies: ${failures.join(', ')}`);
    throw error;
  }
  // Once both writes succeeded, a failed verification should leave them in place for the next check.
  return { ...checkAccounts(roots), copied: accounts.before === accounts.content ? [] : [MAIL], mailUpdated: chat.before !== chat.content };
}

type Output = Pick<Console, 'log' | 'error'>;

function report(out: Output, result: ReturnType<typeof checkAccounts> | ReturnType<typeof syncAccounts>) {
  if ('copied' in result) {
    if (result.mailUpdated) out.log('mail interface: copied the types from dither-accounts into src/mail-iface.ts');
    for (const file of result.copied) out.log(`protocol: copied ${file}`);
  }
  for (const issue of result.issues) out.error(issue);
  if (result.mailDiffers) out.log('mail interface differs from the generated declarations in one or both packages');
  const { different, extra } = result.protocol;
  if (different.length || extra.length) out.log(`Separate protocol packages: ${different.length} changed or chat-only files, ${extra.length} accounts-only. See --json for paths.`);
  for (const { kind, total, different } of result.adapters) {
    if (different.length) out.log(`adapter-${kind}: ${different.length} of ${total} files differ from dither-accounts (${different.slice(0, 5).join(', ')}${different.length > 5 ? ', …' : ''})`);
  }
}

const usage = 'Usage: bun scripts/accounts-sync.ts [--check] [--json] [path to dither-accounts]';

export function runCli(chat: string, args: string[], out: Output = console): number {
  const json = args.includes('--json');
  try {
    const paths = args.filter((a) => !a.startsWith('-'));
    const unknown = args.find((a) => a.startsWith('-') && !['--check', '--json', '--help', '-h'].includes(a));
    if (unknown || paths.length > 1 || paths[0] === '') throw new Error(usage);
    if (args.includes('--help') || args.includes('-h')) {
      out.log(json ? JSON.stringify({ usage }) : usage);
      return 0;
    }
    const accounts = resolve(paths[0] ?? join(chat, '..', 'dither-accounts'));
    const result = args.includes('--check') ? checkAccounts({ chat, accounts }) : syncAccounts({ chat, accounts });
    if (json) out.log(JSON.stringify(result, null, 2));
    else report(out, result);
    return result.compatible ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    out.error(json ? JSON.stringify({ error: message }) : message);
    return 2;
  }
}

if (import.meta.main) process.exitCode = runCli(resolve(import.meta.dir, '..'), process.argv.slice(2));
