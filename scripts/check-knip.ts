export {};

// The exports pass covers only the workspaces with a complete set of entry points.
const workspaces = ['.', 'packages/hub', 'packages/web', 'packages/protocol', 'packages/desk', 'packages/deploy', 'packages/approvals'];
const passes = [
  ['--include', 'files,dependencies,unlisted,unresolved,binaries', '--no-progress', '--treat-config-hints-as-errors'],
  ['--exports', ...workspaces.flatMap((name) => ['--workspace', name]), '--no-progress', '--no-config-hints'],
];
const codes = await Promise.all(passes.map((args) =>
  Bun.spawn(['knip', ...args], { stdout: 'inherit', stderr: 'inherit' }).exited,
));
if (codes.some((code) => code !== 0)) process.exitCode = 1;
