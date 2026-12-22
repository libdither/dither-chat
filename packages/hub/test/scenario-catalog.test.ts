import { expect, test } from 'bun:test';
import { catalogProblems, checkScenarioCatalog, workflowOwners } from '../../../scripts/scenario-catalog.ts';

const script = 'scripts/verify-example.ts';
const manual = 'scripts/manual/verify-extra.ts';
const automated = new Map([[script, new Set(['ci.yml/boot[2]'])]]);
const areas = new Map([[manual, 'Extra checks']]);
const workflow = `
jobs:
  boot:
    strategy:
      matrix:
        shard: [1, 2]
    steps:
      - name: verify-ignored.ts
        if: matrix.shard == 2
        run: |
          # bun scripts/verify-obsolete.ts
          bun scripts/verify-example.ts
`;
const owners = workflowOwners({ 'ci.yml': workflow }, '');

test('the project inventory matches the scripts and workflows', () => {
  checkScenarioCatalog();
});

test('uncatalogued scripts and stale catalog entries are both errors', () => {
  expect(catalogProblems([script, manual], owners, automated, areas)).toEqual([]);
  expect(catalogProblems(['scripts/verify-new.ts', 'scripts/manual/verify-other.ts'], owners, automated, areas)).toEqual([
    'uncatalogued: scripts/verify-new.ts', 'uncatalogued: scripts/manual/verify-other.ts',
    'missing file: ' + script, 'missing file: ' + manual,
  ]);
});

test('a moved shard, missing workflow invocation or manual script running in CI fails', () => {
  const changed = workflowOwners({ 'ci.yml': workflow.replace('== 2', '== 1') + '          bun ' + manual }, '');
  expect(catalogProblems([script, manual], changed, automated, areas)).toEqual([
    'unexpected CI owner: ' + script + ' in ci.yml/boot[1]',
    'missing CI owner: ' + script + ' in ci.yml/boot[2]',
    'unexpected CI owner: ' + manual + ' in ci.yml/boot[1]',
  ]);
  expect(catalogProblems([script, manual], new Map(), automated, areas)).toHaveLength(1);
});

test('emulator action scripts carry their driver checks and all matrix shards are accounted for', () => {
  const result = workflowOwners({
    'android-device.yml': 'jobs: {emulator: {steps: [{with: {script: "bun scripts/verify-android.ts"}}]}}',
    'ci.yml': workflow.replace('if: matrix.shard == 2', ''),
  }, "run(['bun', 'scripts/verify-android-media.ts'])");
  expect(result.get('scripts/verify-android-media.ts')).toEqual(new Set(['android-device.yml/emulator']));
  expect(result.get(script)).toEqual(new Set(['ci.yml/boot[1]', 'ci.yml/boot[2]']));
});
