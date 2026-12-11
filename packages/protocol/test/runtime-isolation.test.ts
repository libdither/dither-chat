/**
 * Verifies pure browser-safe wire exports (`@dither-chat/protocol`) stay cleanly isolated from
 * Bun/Node runtime helpers (`@dither-chat/protocol/runtime`: ids.ts, secret-file.ts, adapter-client.ts).
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as runtime from '../src/runtime.ts';

const SRC = join(import.meta.dir, '..', 'src');
const RUNTIME_ONLY = new Set(['ids.ts', 'secret-file.ts', 'adapter-client.ts', 'runtime.ts']);

function collectImports(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1]!;
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      if (existsSync(target)) stack.push(target);
    }
  }
  return seen;
}

test('protocol main entrypoint never imports Bun/Node runtime modules or APIs', () => {
  const reachable = collectImports(join(SRC, 'index.ts'));
  expect(reachable.size).toBeGreaterThan(20);
  for (const file of reachable) {
    const rel = file.slice(SRC.length + 1);
    expect(RUNTIME_ONLY.has(rel)).toBe(false);
    const src = readFileSync(file, 'utf8');
    expect(src).not.toMatch(/from\s+['"]node:/);
    expect(src).not.toMatch(/\bBun\./);
    expect(src).not.toMatch(/\bprocess\./);
    expect(src).not.toMatch(/\bBuffer\b/);
  }
});

test('protocol/runtime exports the Node/Bun runtime helpers', () => {
  expect(typeof runtime.hubId).toBe('function');
  expect(typeof runtime.mailId).toBe('function');
  expect(typeof runtime.randomId).toBe('function');
  expect(typeof runtime.readSecretFile).toBe('function');
  expect(typeof runtime.writeSecretFile).toBe('function');
  expect(typeof runtime.linkHub).toBe('function');
  expect(typeof runtime.RingQueue).toBe('function');
});
