/** Build once for the bundle checks and browser jobs. Only dist is uploaded. */
import { writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { buildWeb } from '../packages/web/build/measure.ts';

const [flag, path] = process.argv.slice(2);
if (flag !== '--record' || !path) throw new Error('Usage: bun scripts/build-web-ci.ts --record <file>');
const dist = join(import.meta.dir, '../packages/web/dist');
const record = resolve(path);
if (record === dist || record.startsWith(dist + sep)) throw new Error('Build record must be outside dist');
// Vite resolves worker source map paths from cwd, as in bun run web:build.
process.chdir(join(dist, '..'));
writeFileSync(record, JSON.stringify(await buildWeb(dist)) + '\n');
