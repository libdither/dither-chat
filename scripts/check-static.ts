import { runCss } from './check-css.ts';
import { runCycles } from './check-cycles.ts';
import { runEscape } from './check-escape.ts';
import { runRedraws } from './check-redraws.ts';
import { SourceIndex } from './check-source.ts';
import { runTests } from './check-tests.ts';
import { runUi } from './check-ui.ts';
import { generateAndroidBridge } from './generate-android-bridge.ts';
import { generateDbTypes } from './generate-db-types.ts';
import { generateNetworks } from './generate-networks.ts';
import { checkScenarioCatalog } from './scenario-catalog.ts';

checkScenarioCatalog();
await generateAndroidBridge(false);
await generateNetworks(false);
await generateDbTypes(false);
console.log('Generated Android bridge, network tables and SQLite row types are current');

const index = new SourceIndex();
// Build the redraw check's Program first so all the syntax checks use its parent-linked trees.
const start = performance.now();
index.webProgram();
console.log(`Web program (${((performance.now() - start) / 1000).toFixed(2)} s)`);

const checks = { tests: runTests, css: runCss, ui: runUi, cycles: runCycles, escape: runEscape, redraws: runRedraws };
for (const [name, run] of Object.entries(checks)) {
  const t = performance.now();
  const { summary, problems } = run(index);
  console.log(summary);
  console.log(`== check:${name} ${problems ? 'FAILED' : 'ok'} (${((performance.now() - t) / 1000).toFixed(2)} s)`);
  if (problems) process.exitCode = 1;
}
