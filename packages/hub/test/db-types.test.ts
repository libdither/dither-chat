import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateDbTypes, renderDbTypes } from '../../../scripts/generate-db-types.ts';
import { MailStore } from '../src/mail/store.ts';
import { Store } from '../src/store.ts';

test('generated rows match all ordinary tables installed by Store and MailStore', async () => {
  const store = new Store(':memory:', () => null);
  try {
    new MailStore(store.db);
    const committed = await Bun.file(join(import.meta.dir, '../src/store/rows.generated.ts')).text();
    expect(renderDbTypes(store.db)).toBe(committed);
  } finally {
    store.db.close();
  }
});

test('SQLite affinity, keys and nullability survive generation in column order', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL, count INTEGER, score REAL, data BLOB);
             CREATE TABLE lookup (key TEXT PRIMARY KEY, value TEXT);`);
    expect(renderDbTypes(db)).toContain(`  lookup: {
    key: string;
    value: string | null;
  };
  sample: {
    id: number;
    label: string;
    count: number | null;
    score: number | null;
    data: Uint8Array | null;
  };`);
  } finally {
    db.close();
  }
});

test('check mode detects drift without overwriting it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-types-'));
  try {
    const path = join(dir, 'rows.ts');
    await generateDbTypes(true, path);
    await generateDbTypes(false, path);
    await Bun.write(path, 'stale');
    await expect(generateDbTypes(false, path)).rejects.toThrow('--write');
    expect(await Bun.file(path).text()).toBe('stale');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
