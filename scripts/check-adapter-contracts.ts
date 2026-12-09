/**
 * Adapter contract & drift check (docs/adapters.md): bun run check:adapters.
 *
 * Verifies every `packages/adapter-*` package conforms to the protocol contract in
 * `packages/protocol/src/adapter.ts` and `ontology.ts`:
 *   - package.json depends on @dither-chat/protocol
 *   - src/main.ts wires linkHub({ onConnect, onCommand, onShutdown }) from @dither-chat/protocol/{client,runtime}
 *   - emits a `hello` event whose `network` matches both the protocol Network union and the package name,
 *     with `version` and `capabilities`
 *   - every advertised capability is a valid protocol Capability
 *   - every command case in the `switch (cmd.t)` dispatcher is a valid protocol AdapterCommand['t']
 *   - every command-backed advertised capability has a matching command handler
 *
 * Live production extractors live in sibling `dither-accounts/extractors/<kind>` (see docs/accounts.md
 * and docs/adapters.md); `packages/adapter-*` are the self-contained fallback copies checked here.
 *
 *   bun scripts/check-adapter-contracts.ts
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import type { AdapterCommandType, Capability } from '../packages/protocol/src/adapter.ts';

const ROOT = join(import.meta.dir, '..');
const PACKAGES = join(ROOT, 'packages');

/** Capabilities that imply a specific AdapterCommand['t'] handler must exist. */
const CAPABILITY_TO_COMMAND: Partial<Record<Capability, AdapterCommandType>> = {
  send: 'send',
  sendMedia: 'send',
  history: 'history',
  react: 'react',
  edit: 'edit',
  redact: 'redact',
  markRead: 'markRead',
  typing: 'typing',
  media: 'fetchMedia',
  openDirect: 'openDirect',
  calls: 'call',
  forward: 'forward',
  about: 'about',
  configure: 'configure',
  profile: 'profile',
  polls: 'pollVote',
  pollVote: 'pollVote',
  pollCreate: 'pollCreate',
  pollEnd: 'pollEnd',
  moderate: 'moderate',
  home: 'home',
  posts: 'post',
  postActions: 'postAct',
};

function parseFile(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function collectStringLiterals(node: ts.Node, out: Set<string>) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.add(node.text);
  }
  ts.forEachChild(node, (child) => collectStringLiterals(child, out));
}

function extractStringUnion(sf: ts.SourceFile, typeName: string): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isTypeAliasDeclaration(st) && st.name.text === typeName) {
      collectStringLiterals(st.type, out);
    }
  }
  return out;
}

function extractDiscriminatedUnionTags(sf: ts.SourceFile, typeName: string): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isTypeAliasDeclaration(st) || st.name.text !== typeName) continue;
    const visit = (n: ts.Node) => {
      if (ts.isTypeLiteralNode(n)) {
        for (const m of n.members) {
          if (
            ts.isPropertySignature(m) &&
            ts.isIdentifier(m.name) &&
            m.name.text === 't' &&
            m.type &&
            ts.isLiteralTypeNode(m.type) &&
            ts.isStringLiteral(m.type.literal)
          ) {
            out.add(m.type.literal.text);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(st.type);
  }
  return out;
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'test' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkTs(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

function getProp(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) {
      const k = ts.isIdentifier(p.name) ? p.name.text : ts.isStringLiteral(p.name) ? p.name.text : null;
      if (k === name) return p.initializer;
    } else if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) {
      return p.name;
    }
  }
  return null;
}

const ontologySf = parseFile(join(PACKAGES, 'protocol/src/ontology.ts'));
const adapterProtoSf = parseFile(join(PACKAGES, 'protocol/src/adapter.ts'));
const validNetworks = extractStringUnion(ontologySf, 'Network');
const validCapabilities = extractStringUnion(adapterProtoSf, 'Capability');
const validCommands = extractDiscriminatedUnionTags(adapterProtoSf, 'AdapterCommand');

if (validNetworks.size < 4 || validCapabilities.size < 10 || validCommands.size < 10) {
  console.error(
    `check-adapter-contracts: failed to parse protocol definitions (networks=${validNetworks.size}, capabilities=${validCapabilities.size}, commands=${validCommands.size})`,
  );
  process.exit(1);
}

const adapterDirs = readdirSync(PACKAGES)
  .filter((name) => name.startsWith('adapter-') && statSync(join(PACKAGES, name)).isDirectory())
  .sort();

if (!adapterDirs.length) {
  console.error('check-adapter-contracts: no packages/adapter-* directories found');
  process.exit(1);
}

const problems: string[] = [];
const summaries: string[] = [];

for (const dirName of adapterDirs) {
  const networkExpected = dirName.slice('adapter-'.length);
  const pkgDir = join(PACKAGES, dirName);
  const pkgJsonPath = join(pkgDir, 'package.json');
  const mainPath = join(pkgDir, 'src/main.ts');

  if (!existsSync(pkgJsonPath)) {
    problems.push(`${dirName}: missing package.json`);
    continue;
  }
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  if (!pkgJson.dependencies?.['@dither-chat/protocol'] && !pkgJson.devDependencies?.['@dither-chat/protocol']) {
    problems.push(`${dirName}: package.json does not depend on @dither-chat/protocol`);
  }

  if (!existsSync(mainPath)) {
    problems.push(`${dirName}: missing src/main.ts entrypoint`);
    continue;
  }

  // Verify src/main.ts imports and invokes linkHub from @dither-chat/protocol/{client,runtime}.
  const mainSf = parseFile(mainPath);
  let importsLinkHub = false;
  let linkHubCall: ts.CallExpression | null = null;
  const inspectMain = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      if (spec === '@dither-chat/protocol/client' || spec === '@dither-chat/protocol/runtime') {
        const nb = n.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb) && nb.elements.some((e) => e.name.text === 'linkHub')) {
          importsLinkHub = true;
        }
      }
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'linkHub') {
      linkHubCall = n;
    }
    ts.forEachChild(n, inspectMain);
  };
  inspectMain(mainSf);

  if (!importsLinkHub) problems.push(`${dirName}: src/main.ts does not import linkHub from @dither-chat/protocol/client or @dither-chat/protocol/runtime`);
  if (!linkHubCall) {
    problems.push(`${dirName}: src/main.ts does not call linkHub(...)`);
  } else {
    const arg = (linkHubCall as ts.CallExpression).arguments[0];
    if (!arg || !ts.isObjectLiteralExpression(arg)) {
      problems.push(`${dirName}: linkHub() must be called with an options object`);
    } else {
      for (const hook of ['onConnect', 'onCommand', 'onShutdown']) {
        if (!getProp(arg, hook)) problems.push(`${dirName}: linkHub() options missing ${hook}`);
      }
    }
  }

  // Inspect all src/*.ts files for hello emission, CAPABILITIES declarations, and command switch.
  const srcFiles = walkTs(join(pkgDir, 'src'));
  const helloNetworks = new Set<string>();
  const capabilities = new Set<string>();
  const handledCommands = new Set<string>();
  let helloCount = 0;
  let commandSwitchCount = 0;

  for (const file of srcFiles) {
    const sf = parseFile(file);
    const visit = (n: ts.Node) => {
      // CAPABILITIES constant arrays
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'CAPABILITIES' && n.initializer) {
        collectStringLiterals(n.initializer, capabilities);
      }

      // { t: 'hello', network: '...', version: ..., capabilities: ... }
      if (ts.isObjectLiteralExpression(n)) {
        const tProp = getProp(n, 't');
        if (tProp && ts.isStringLiteral(tProp) && tProp.text === 'hello') {
          helloCount++;
          const netProp = getProp(n, 'network');
          if (!netProp || !ts.isStringLiteral(netProp)) {
            problems.push(`${dirName}: hello event is missing a string literal network field`);
          } else {
            helloNetworks.add(netProp.text);
          }
          if (!getProp(n, 'version')) problems.push(`${dirName}: hello event is missing version`);
          const capProp = getProp(n, 'capabilities');
          if (!capProp) {
            problems.push(`${dirName}: hello event is missing capabilities`);
          } else {
            collectStringLiterals(capProp, capabilities);
          }
        }
      }

      // switch (cmd.t) { case '...': ... } inside a command handler (parameter typed as AdapterCommand)
      if (
        ts.isSwitchStatement(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 't' &&
        ts.isIdentifier(n.expression.expression)
      ) {
        const varName = n.expression.expression.text;
        // Walk up to enclosing function/method and check if its parameter matches varName with AdapterCommand type.
        let cur: ts.Node | undefined = n.parent;
        let isAdapterCommandSwitch = false;
        while (cur) {
          if (ts.isFunctionLike(cur)) {
            for (const param of cur.parameters) {
              if (ts.isIdentifier(param.name) && param.name.text === varName && param.type?.getText(sf).includes('AdapterCommand')) {
                isAdapterCommandSwitch = true;
              }
            }
            break;
          }
          cur = cur.parent;
        }
        if (isAdapterCommandSwitch) {
          commandSwitchCount++;
          for (const clause of n.caseBlock.clauses) {
            if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
              handledCommands.add(clause.expression.text);
            }
          }
        }
      }

      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  if (helloCount === 0) {
    problems.push(`${dirName}: no hello event emission found`);
  }
  for (const net of helloNetworks) {
    if (!validNetworks.has(net)) problems.push(`${dirName}: hello network "${net}" is not in protocol Network union`);
    if (net !== networkExpected) problems.push(`${dirName}: hello network "${net}" does not match directory name "${dirName}"`);
  }

  if (capabilities.size === 0) {
    problems.push(`${dirName}: no advertised capabilities found`);
  }
  for (const cap of capabilities) {
    if (!validCapabilities.has(cap)) problems.push(`${dirName}: capability "${cap}" is not in protocol Capability union`);
  }

  if (commandSwitchCount === 0) {
    problems.push(`${dirName}: no AdapterCommand switch (cmd.t) dispatcher found`);
  }
  for (const cmd of handledCommands) {
    if (!validCommands.has(cmd)) problems.push(`${dirName}: handled command "${cmd}" is not in protocol AdapterCommand union`);
  }
  for (const cap of capabilities) {
    const reqCmd = CAPABILITY_TO_COMMAND[cap as Capability];
    if (reqCmd && !handledCommands.has(reqCmd)) {
      problems.push(`${dirName}: advertises capability "${cap}" but does not handle command "${reqCmd}"`);
    }
  }
  if (commandSwitchCount > 0 && !handledCommands.has('action')) {
    problems.push(`${dirName}: command dispatcher does not handle "action"`);
  }

  summaries.push(`${dirName} (network=${[...helloNetworks].join(',') || '?'}, ${capabilities.size} capabilities, ${handledCommands.size} commands)`);
}

if (problems.length) {
  console.error(`check-adapter-contracts: ${problems.length} contract issue${problems.length > 1 ? 's' : ''}:`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

console.log(`check-adapter-contracts: ${summaries.length} adapters verified: ${summaries.join('; ')}`);

const siblingExtractors = join(ROOT, '../dither-accounts/extractors');
if (existsSync(siblingExtractors)) {
  console.log('note: sibling ../dither-accounts/extractors present; run `bun run accounts:check` to compare fallback copies against live extractors');
}
