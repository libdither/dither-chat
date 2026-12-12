// Preloaded only in verify-pictures' disposable demo hub. Advance one upload's idle
// clock after the browser sees the countdown. The queue, JPEG cut and delivery are real.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Uploads } from '../packages/hub/src/uploads.ts';

const data = process.argv.indexOf('--data');
if (data < 0 || !process.argv.includes('--demo')) throw new Error('the picture clock needs a demo hub');
const dir = process.argv[data + 1];
const idle = Uploads.prototype.idle;
Uploads.prototype.idle = function (id, now = Date.now()) {
  return idle.call(this, id, now + (existsSync(join(dir, 'advance-' + id)) ? 60_000 : 0));
};
