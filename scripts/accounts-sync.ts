/** bun scripts/accounts-sync.ts [--check] [--json] [path to dither-accounts] (docs/accounts.md). */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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

function mailUpdate({ chat, accounts }: Roots) {
  const upstream = join(accounts, 'packages/interfaces/src/mail.ts');
  const target = join(chat, 'packages/protocol/src/mail-iface.ts');
  if (!existsSync(upstream)) return;
  const local = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const { tree, types } = mailTypes(local, 'mail-iface.ts');
  const required = new Set(['MailAddress', ...types.map((t) => t.name.text)]);
  const next = extractMailInterfaceDecls(readFileSync(upstream, 'utf8'), [...required]);
  const header = types.length ? local.slice(0, types[0].getStart(tree)) : local;
  const content = header + next + '\n';
  if (local !== content) return { target, content };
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
  if (!existsSync(join(roots.accounts, 'packages/chat-protocol'))) throw new Error(`no dither-accounts at ${roots.accounts}`);
  return mailUpdate(roots);
}

export function checkAccounts(roots: Roots) {
  const mailDiffers = !!inspect(roots);
  const protocol = protocolDrift(roots);
  const compatible = !mailDiffers && !protocol.different.length && !protocol.extra.length;
  return { compatible, mailDiffers, protocol, adapters: adapterDrift(roots) };
}

export function syncAccounts(roots: Roots) {
  // Refresh the type copy first so one run publishes the new interface to both packages.
  const update = inspect(roots);
  if (update) {
    mkdirSync(dirname(update.target), { recursive: true });
    writeFileSync(update.target, update.content);
  }
  const copied = protocolDrift(roots).different;
  for (const file of copied) {
    const target = join(roots.accounts, 'packages/chat-protocol', file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(roots.chat, 'packages/protocol', file), target);
  }
  return { ...checkAccounts(roots), copied, mailUpdated: !!update };
}

function report(result: ReturnType<typeof checkAccounts> | ReturnType<typeof syncAccounts>) {
  if ('copied' in result) {
    if (result.mailUpdated) console.log('mail interface: copied the types from dither-accounts into src/mail-iface.ts');
    for (const file of result.copied) console.log(`protocol: copied ${file}`);
  }
  if (result.mailDiffers) console.log('mail interface differs: packages/protocol/src/mail-iface.ts is not a copy of packages/interfaces/src/mail.ts there');
  for (const file of result.protocol.different) console.log(`protocol differs: ${file}`);
  for (const file of result.protocol.extra) console.log(`protocol only in dither-accounts: ${file} (left alone)`);
  for (const { kind, total, different } of result.adapters) {
    if (different.length) console.log(`adapter-${kind}: ${different.length} of ${total} files differ from dither-accounts (${different.slice(0, 5).join(', ')}${different.length > 5 ? ', …' : ''})`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const chat = resolve(import.meta.dir, '..');
  const accounts = resolve(args.find((a) => !a.startsWith('--')) ?? join(chat, '..', 'dither-accounts'));
  const check = args.includes('--check');
  const json = args.includes('--json');
  try {
    const result = check ? checkAccounts({ chat, accounts }) : syncAccounts({ chat, accounts });
    if (json) console.log(JSON.stringify(result, null, 2));
    else report(result);
    if (check && !result.compatible) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(json ? JSON.stringify({ error: message }) : message);
    process.exitCode = 2;
  }
}
