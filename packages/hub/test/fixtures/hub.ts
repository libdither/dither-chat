import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHubConfig } from '../../src/runtime/config.ts';
import { createHub, type HubInstance } from '../../src/runtime/create-hub.ts';

/** A disposable demo hub, isolated from the CLI's environment, web build and data. */
export async function startTestHub(): Promise<HubInstance & { dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'test-hub-'));
  const clean = () => rmSync(dataDir, { recursive: true, force: true });
  try {
    const config = parseHubConfig(['--demo', '--data', dataDir, '--port', '0', '--host', '127.0.0.1', '--web', join(dataDir, 'web')], {
      DITHER_TRACE: '0', DITHER_DEMO_CHATTER: '0',
    });
    const hub = await createHub(config);
    let stopped: Promise<void> | undefined;
    const stop = () => stopped ??= hub.stop().finally(clean);
    return { ...hub, dataDir, stop, [Symbol.asyncDispose]: stop };
  } catch (error) {
    clean();
    throw error;
  }
}
