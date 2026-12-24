import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { layoutMedia } from './src/layoutMedia.ts';
import { compileWorker } from './build/worker.ts';
import preact from '@preact/preset-vite';
import { defineConfig, normalizePath, type Plugin, type Rollup } from 'vite';
import { CHAT_COMMON_ENTRIES, CRITICAL_DYNAMIC_ENTRIES, CRITICAL_STATIC_ENTRIES, HEAVY_OPTIONAL_ENTRIES, STARTUP_ENTRIES } from './build/entries.ts';

function moduleIds(entries: string[]) {
  return new Set(entries.map((entry) => normalizePath(resolve(import.meta.dirname, entry))));
}

const startup = moduleIds(STARTUP_ENTRIES);
const criticalStatic = moduleIds(CRITICAL_STATIC_ENTRIES);
const criticalDynamic = moduleIds(CRITICAL_DYNAMIC_ENTRIES);
const chatCommon = moduleIds(CHAT_COMMON_ENTRIES);
const optionalModules = moduleIds(HEAVY_OPTIONAL_ENTRIES.sources);
const optionalPrefixes = HEAVY_OPTIONAL_ENTRIES.sources.map((path) => basename(path, extname(path)) + '-');

type ChunkWithMeta = Rollup.OutputChunk & { viteMetadata?: { importedCss?: Set<string>; importedAssets?: Set<string> } };

function isHeavyOptional(fileName: string, item: Rollup.OutputChunk | Rollup.OutputAsset | undefined): boolean {
  const facade = item?.type === 'chunk' ? normalizePath(item.facadeModuleId ?? '') : '';
  const name = basename(fileName);
  return optionalModules.has(facade)
    || optionalPrefixes.some((prefix) => name.startsWith(prefix))
    || HEAVY_OPTIONAL_ENTRIES.vendors.some((re) => re.test(fileName) || re.test(facade));
}

/** Collects referenced assets inside an emitted worker JS asset (e.g. pack.worker-*.js -> jpegtran-*.wasm). */
function workerAssetRefs(bundle: Rollup.OutputBundle, fileName: string, item: Rollup.OutputChunk | Rollup.OutputAsset | undefined): string[] {
  if (item?.type !== 'asset' || !/\.m?js$/.test(fileName) || typeof item.source !== 'string') return [];
  const refs: string[] = [];
  for (const m of item.source.matchAll(/\/assets\/([^'"`\s)]+)/g)) {
    const ref = `assets/${m[1]}`;
    if (ref in bundle && !ref.endsWith('.map')) refs.push(ref);
  }
  return refs;
}

/**
 * Collects `roots` and their transitive imports, CSS, and directly referenced assets (including assets fetched by
 * critical worker scripts such as pack.worker -> jpegtran.wasm). When `followDynamic` is set, also walks
 * `dynamicImports` except across `stopDynamicAt` (e.g. the startup chunk) and skips `HEAVY_OPTIONAL_ENTRIES`.
 */
function assetClosure(
  bundle: Rollup.OutputBundle,
  roots: string[],
  opts: { followDynamic?: boolean; stopDynamicAt?: Set<string> } = {},
): string[] {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop()!;
    if (!f || f.endsWith('.map') || seen.has(f)) continue;
    const item = bundle[f];
    if (opts.followDynamic && isHeavyOptional(f, item)) continue;
    seen.add(f);
    if (!item) continue;
    if (item.type === 'asset') {
      for (const ref of workerAssetRefs(bundle, f, item)) stack.push(ref);
      continue;
    }
    for (const imp of item.imports) stack.push(imp);
    if (opts.followDynamic && !opts.stopDynamicAt?.has(f)) {
      for (const dyn of item.dynamicImports) stack.push(dyn);
    }
    const meta = (item as ChunkWithMeta).viteMetadata;
    if (meta?.importedCss) for (const css of meta.importedCss) seen.add(css);
    if (meta?.importedAssets) for (const asset of meta.importedAssets) stack.push(asset);
  }
  return [...seen];
}

/**
 * Stamps sw.js with this build's id, tiered critical app shell (__PRECACHE__), and remaining built assets (__LAZY__).
 * On install, the SW atomically precaches only the critical shell (index.html, manifest + icons, entry/startup JS & CSS,
 * Timeline + its non-heavy dynamic imports, prefetch, and the picture-send path) so booting and reading/replying/sending
 * photos offline works immediately after a deploy without blocking SW install/update on heavy optional chunks. After
 * activate, sw.js fills __LAZY__ in the background without blocking startup (docs/android.md "Starting fast").
 */
function serviceWorkerBuild(): Plugin {
  return {
    name: 'dither-sw-build',
    configureServer(server) {
      server.middlewares.use('/sw.js', async (_req, res, next) => {
        try {
          const script = await compileWorker();
          res.setHeader('content-type', 'text/javascript; charset=utf-8');
          res.setHeader('cache-control', 'no-cache');
          res.end(script);
        } catch (error) {
          next(error);
        }
      });
    },
    async writeBundle(opts, bundle) {
      const dir = opts.dir!;
      writeFileSync(join(dir, 'build.json'), JSON.stringify({ sha: commit.sha, subject: commit.subject, committed: commit.time }) + '\n');
      const html = readFileSync(join(dir, 'index.html'), 'utf8');
      const linked = [...html.matchAll(/<link [^>]*href="\/([^"]+)"/g)].map((m) => m[1]).filter((f) => !f.startsWith('assets/'));
      const htmlAssets = [
        ...html.matchAll(/<script[^>]* src="\/(assets\/[^"]+)"/g),
        ...html.matchAll(/<link[^>]* href="\/(assets\/[^"]+)"/g),
      ].map((m) => m[1]);
      const manifestIcons: string[] = [];
      const manifestPath = join(dir, 'manifest.webmanifest');
      if (existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { icons?: { src?: string }[] };
          for (const icon of manifest.icons ?? []) {
            if (typeof icon?.src === 'string' && icon.src.startsWith('/')) manifestIcons.push(icon.src.slice(1));
          }
        } catch {}
      }
      const staticRoots: string[] = [...htmlAssets];
      const dynamicRoots: string[] = [];
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type !== 'chunk') continue;
        const facade = normalizePath(item.facadeModuleId ?? '');
        if (item.isEntry || criticalStatic.has(facade)) staticRoots.push(fileName);
        if (criticalDynamic.has(facade)) dynamicRoots.push(fileName);
      }
      const entryStatic = assetClosure(bundle, staticRoots);
      const timelineCritical = assetClosure(bundle, dynamicRoots, { followDynamic: true, stopDynamicAt: new Set(entryStatic) });
      const criticalAssets = [...new Set([...entryStatic, ...timelineCritical])].filter((f) => !f.endsWith('.map'));
      const shell = [...new Set(['index.html', 'manifest.webmanifest', 'build.json', ...linked, ...manifestIcons, ...criticalAssets])].filter((f) => existsSync(join(dir, f))).sort();
      const shellSet = new Set(shell);
      const lazy = Object.keys(bundle)
        .filter((f) => !f.endsWith('.map') && f.startsWith('assets/') && !shellSet.has(f))
        .sort();
      // Hash every emitted non-map build file (shell + lazy) plus non-hashed shell bytes so any change produces a new BUILD id.
      const allBuilt = [...new Set([...shell, ...lazy])].sort();
      const hash = createHash('sha256').update(allBuilt.join('\n'));
      for (const f of shell.filter((f) => !f.startsWith('assets/'))) hash.update(readFileSync(join(dir, f)));
      const sw = join(dir, 'sw.js');
      const precache = JSON.stringify(shell.map((f) => '/' + f)).replace(/'/g, "\\'");
      const lazyJson = JSON.stringify(lazy.map((f) => '/' + f)).replace(/'/g, "\\'");
      writeFileSync(
        sw,
        (await compileWorker())
          .replace('__BUILD__', hash.digest('hex').slice(0, 12))
          .replace('__PRECACHE__', precache)
          .replace('__LAZY__', lazyJson),
      );
    },
  };
}

/**
 * Fails the build on a static import cycle between output chunks: such a cycle can run a chunk before the values it
 * imports exist, which blanks the app at load, and only in a production build (docs/testing.md "Import cycles").
 * After T3 Code's chunkCycleGuardPlugin (apps/web/vite.config.ts).
 */
function chunkCycleGuard(): Plugin {
  return {
    name: 'dither-chunk-cycle-guard',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) this.error(`chunk import cycle: ${[...path.slice(start), fileName].join(' -> ')}`);
        const chunk = bundle[fileName];
        if (chunk?.type !== 'chunk') return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

/**
 * This build's git commit: its short sha, for the page's error reports (src/errors.ts) and Settings' version
 * (src/buildhistory.ts), with its title and time. 'dev' when git cannot say.
 */
function buildCommit(): { sha: string; subject: string; time: number } {
  try {
    const [sha, subject, time] = execFileSync('git', ['log', '-1', '--abbrev=8', '--format=%h%x00%s%x00%ct'], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
      .split('\0');
    return sha ? { sha, subject: subject ?? '', time: Number(time) * 1000 || 0 } : { sha: 'dev', subject: '', time: 0 };
  } catch {
    return { sha: 'dev', subject: '', time: 0 };
  }
}
const commit = buildCommit();

/** Serves `/build.json` during `vite dev` so build metadata matches production without inlining commit strings into JS bundles. */
function devBuildMeta(): Plugin {
  return {
    name: 'dither-dev-build-meta',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/build.json', (_req, res) => {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.end(JSON.stringify({ sha: commit.sha, subject: commit.subject, committed: commit.time }));
      });
    },
  };
}

// Vite warns about any large chunk in decimal kB. Use the same threshold as the lazy JS gate
// when available (a checkout bootstrapping its budgets can still build with Vite's default).
const budgets = join(import.meta.dirname, '../../budgets.json');
const lazyBytes = existsSync(budgets) ? JSON.parse(readFileSync(budgets, 'utf8')).web?.['lazy.maxJs.bytes']?.budget : undefined;

const media = layoutMedia(process.env.VITE_STATIC_DEMO === '1');
const layoutQueries: Record<string, string> = {
  '(--phone)': media.phone,
  '(--desktop)': `not all and ${media.phone}`,
  '(pointer: coarse)': media.coarse,
  '(hover: none) and (pointer: coarse)': media.touchOnly,
};

export default defineConfig({
  plugins: [preact(), devBuildMeta(), serviceWorkerBuild(), chunkCycleGuard()],
  // Expand whole queries after CSS imports, including styles loaded with lazy components. Negating the
  // same query leaves no gap at fractional widths and keeps the CSS in step with phone.ts.
  css: {
    postcss: {
      plugins: [{
        postcssPlugin: 'layout-media',
        AtRule: {
          media(rule) {
            const query = layoutQueries[rule.params];
            if (query && query !== rule.params) rule.params = query;
          },
        },
      }],
    },
  },
  server: {
    port: 5319,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8460', ws: true, changeOrigin: true },
      '/media': { target: 'http://127.0.0.1:8460', changeOrigin: true },
      // dither-calendar through the hub (docs/calendar.md); without it the dev server would answer /calendar/ with this app.
      '/calendar': { target: 'http://127.0.0.1:8460' },
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: lazyBytes ? Math.ceil(lazyBytes / 1000) : undefined,
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'startup', tags: ['$initial'], test: (id) => !startup.has(normalizePath(id)) },
            { name: 'chat-common', test: (id) => chatCommon.has(normalizePath(id)) },
          ],
        },
      },
    },
  },
});
