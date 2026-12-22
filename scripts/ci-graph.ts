/** CI runs this before bun install. Read workspace manifests and source imports with Bun alone. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const workspace = (file: string) => /^packages\/([^/]+)/.exec(file)?.[1];
// Keep test consumers separate. Discord's pipeline test imports the hub, but a Discord change
// cannot affect the demo hub. Hub tests in turn import web sync, kept pages and mail helpers.
function node(file: string) {
  const name = workspace(file);
  return name && (file.startsWith('packages/' + name + '/test/') ? name + '/test' : name);
}

function graph() {
  const names = new Map<string, string>();
  const consumers = new Map<string, Set<string>>();
  const imports = new Map<string, string[]>();
  function edge(dependency: string | undefined, consumer: string) {
    if (!dependency || dependency === consumer) return;
    if (!consumers.has(dependency)) consumers.set(dependency, new Set());
    consumers.get(dependency)!.add(consumer);
  }
  const manifests = [...new Bun.Glob('packages/*/package.json').scanSync(root)].map((file) => {
    const manifest = JSON.parse(read(file));
    names.set(manifest.name, workspace(file)!);
    return manifest;
  });
  for (const manifest of manifests) {
    const name = names.get(manifest.name)!;
    edge(name, name + '/test');
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })) edge(names.get(dep), name);
  }

  // Relative imports are absent from package.json, including the hub's Signal importers.
  const ts = new Bun.Transpiler({ loader: 'ts' });
  const tsx = new Bun.Transpiler({ loader: 'tsx' });
  for (const file of new Bun.Glob('packages/*/{src,test}/**/*.{ts,tsx}').scanSync(root)) {
    const parser = file.endsWith('.tsx') ? tsx : ts;
    const local = [];
    for (const { path } of parser.scanImports(read(file).replace(/^#!.*/, ''))) {
      if (path.startsWith('.')) {
        const target = join(dirname(file), path);
        local.push(target);
        edge(node(target), node(file)!);
      } else {
        edge(names.get(path.split('/', 2).join('/')), node(file)!);
      }
    }
    imports.set(file, local);
  }
  // The load test also uses shared helpers such as the fake clock.
  const load = new Set(['packages/hub/test/mail-load.test.ts']);
  for (const file of load) for (const dep of imports.get(file) ?? []) load.add(dep);
  // Include shared UI and state used directly by mail, even if they move out of a mail directory.
  const mailInputs = new Set<string>();
  for (const [file, deps] of imports) {
    if (/^packages\/web\/src\/.*mail/i.test(file)) for (const dep of deps) mailInputs.add(dep);
  }
  return { workspaces: new Set(names.values()), consumers, load, mailInputs };
}

let cached: ReturnType<typeof graph> | undefined;
export function impact(file: string) {
  const { workspaces, consumers, load, mailInputs } = (cached ??= graph());
  const name = workspace(file);
  if (!name || !workspaces.has(name)) return;
  const affected = new Set([node(file)!]);
  for (const item of affected) for (const consumer of consumers.get(item) ?? []) affected.add(consumer);
  return {
    mail: mailInputs.has(file),
    hub: affected.has('hub/test'),
    hub_mail: load.has(file) || /^packages\/hub\/(package\.json|src\/(mail\/|migrations\/|store[./]|schema))/.test(file),
    packages: [...affected].some((item) => item.endsWith('/test') && item !== 'hub/test'),
    browser: affected.has('hub') || affected.has('web') || file === 'packages/web/test/bundle.test.ts',
  };
}
