import { resolve } from 'node:path';
import { build } from 'vite';

/** One classic script for production, dev and worker-scope tests. Keep the three manifest
 * declarations stable for the offline and update checks, independent of compiler formatting. */
export async function compileWorker(): Promise<string> {
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      lib: { entry: resolve(import.meta.dirname, '../src/worker/sw.ts'), formats: ['iife'], name: 'worker' },
    },
  });
  const built = Array.isArray(result) ? result[0] : result;
  if (!('output' in built)) throw new Error('Unexpected worker watch mode');
  const { output } = built;
  if (output.length !== 1 || output[0].type !== 'chunk' || output[0].imports.length || output[0].dynamicImports.length) {
    throw new Error('Expected a single self-contained service worker');
  }
  return `const BUILD = '__BUILD__';
const PRECACHE = '__PRECACHE__';
const LAZY = '__LAZY__';
${output[0].code}`;
}
