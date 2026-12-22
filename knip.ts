import type { KnipConfig } from 'knip';
import { LAZY_KNIP_ENTRIES } from './packages/web/build/entries.ts';

export default {
  workspaces: {
    '.': {
      entry: ['scripts/**/*.ts', '!scripts/manual/**'],
      project: ['scripts/**/*.ts', '!scripts/manual/**'],
    },
    'packages/hub': {
      entry: ['src/cli.ts', 'src/**/*-worker.ts', 'test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/web': {
      entry: ['index.html', 'test/**/*.{ts,tsx}', 'src/worker/sw.ts', ...LAZY_KNIP_ENTRIES],
      project: ['src/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
    },
    'packages/protocol': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/adapter-discord': {
      entry: ['src/main.ts', 'src/lab/*.{ts,js}', 'src/extension/**/*.{ts,js}', 'test/**/*.ts'],
      project: ['src/**/*.{ts,js}', 'test/**/*.ts'],
    },
    'packages/adapter-matrix': {
      entry: ['src/main.ts', 'testbed/*.ts', 'test/**/*.ts'],
      project: ['src/**/*.ts', 'testbed/**/*.ts', 'test/**/*.ts'],
    },
    'packages/adapter-signal': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/adapter-whatsapp': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/approvals': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/deploy': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
    'packages/desk': {
      entry: ['test/**/*.ts'],
      project: ['src/**/*.ts', 'test/**/*.ts'],
    },
  },
} satisfies KnipConfig;
