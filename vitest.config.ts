import { globSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { marmeon } from '@marmeon/vite';
import { defineConfig } from 'vitest/config';
import { groupByServices, processFiles, serviceFiles, splitTiming, timingEnv, tripwireEnv } from './scripts/test/services.ts';

const include = [
  'packages/*/src/**/*.test.{ts,tsx}',
  'apps/*/modules/**/*.test.{ts,tsx}',
  'apps/*/build/**/*.test.ts',
  'scripts/**/*.test.ts',
];
const root = import.meta.dirname;
const found = globSync(include, {
  cwd: root,
  exclude: (name) => name === 'node_modules' || name === 'dist' || name.startsWith('.'),
}).sort();
const { timing: timingFiles, other: candidates } = splitTiming(found);

// One project per set of services the tests need, derived from the source (scripts/test/services.ts). `pnpm test:pgsql`,
// `test:redis`, `test:s3` and `test:mysql` run the projects that include their service; `pnpm test` runs all of them.
//
// Every project gets tripwire values for the services it was not selected for: a test the derivation missed turns the plain
// `pnpm test` red with a host name ending in `.invalid` (RFC 6761: never resolves, so no connection to a service is opened), where it would otherwise lose
// its Postgres, Redis, S3 or MySQL coverage without anyone noticing.
//
// The tests that start processes or render through Vite (`processFiles`) get a project of their own per set of services, named
// `<services>-process`. It runs after the others with bounded workers: such a test takes as long as its child's work, and that
// grows with the load next to it. Half the cores: with a third of them the local run got noticeably slower, because this
// phase runs alone at the end. `MARMEON_TEST_PROCESS_WORKERS` (a positive integer) overrides the limit.
const override = process.env.MARMEON_TEST_PROCESS_WORKERS;

if (override !== undefined && !/^[1-9]\d*$/.test(override))
  throw new Error(`MARMEON_TEST_PROCESS_WORKERS must be a positive integer, got '${override}'`);
const processWorkers = override === undefined ? Math.max(1, Math.floor(availableParallelism() / 2)) : Number(override);
const starting = processFiles(root, candidates);
const projects = [...groupByServices(serviceFiles(root, candidates), starting)].map(
  ([name, { services, process: starts, files }]) => ({
    extends: true as const,
    test: {
      name,
      include: files,
      env: tripwireEnv(services),
      // The root's global setup runs once per run, not once per project.
      globalSetup: [],
      ...(starts ? { maxWorkers: processWorkers, sequence: { groupOrder: 1 }, testTimeout: 30_000, hookTimeout: 60_000 } : {}),
    },
  }),
);

// The tests that assert something about wall-clock time (`*.timing.test.ts`) run last and alone: a ratio or a bound holds on a
// machine that does nothing else. They need no service, so they run on SQLite and in memory with the tripwires of every service.
// Vitest wants a `groupOrder` of its own for a project with other worker limits; the others stay at 0.
const timing = {
  extends: true as const,
  test: { name: 'timing', include: timingFiles, env: timingEnv(), globalSetup: [], maxWorkers: 1, sequence: { groupOrder: 2 } },
};

export default defineConfig({
  // Workspace sources instead of built `dist/` output, and constructor injection for code Vitest loads
  // (the Node hook does not see it).
  plugins: [marmeon({ test: true })],
  test: {
    // Console output of passing tests (the default logger prints every query) stays out of the CI log; a failing test still shows its own.
    silent: 'passed-only',
    // A temporary directory per run (TMPDIR for every worker and process), and a red run when a test leaves a `marmeon-*` entry in it.
    // With Postgres or MySQL: drops the test databases the run left behind (only this checkout's `<database>_test_<tag>_*` ones on the server of MARMEON_TEST_PGSQL_URL or the MySQL URL; another checkout's run keeps its own).
    globalSetup: [
      'scripts/test/temp-hygiene.ts',
      'scripts/test/ship-docs.ts',
      'packages/database/src/__fixtures__/test-databases.ts',
    ],
    projects: [...projects, timing],
  },
});
