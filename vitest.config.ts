import { globSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { marmeon } from '@marmeon/vite';
import { defineConfig } from 'vitest/config';
import { slotSettings } from './scripts/test/slots.ts';
import { groupByServices,processFiles, serviceFiles, splitTiming, timingEnv, tripwireEnv } from './scripts/test/services.ts';

const include = ['packages/*/src/**/*.test.{ts,tsx}', 'apps/*/modules/**/*.test.{ts,tsx}', 'apps/*/build/**/*.test.ts', 'scripts/**/*.test.ts'];
const root = import.meta.dirname;
const found = globSync(include, { cwd: root, exclude: (name) => name === 'node_modules' || name === 'dist' || name.startsWith('.') }).sort();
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
// grows with the load next to it. At most half the cores, and no more than the run's share (below): with a third of the cores
// the local run got noticeably slower, because this phase runs alone at the end.
//
// A local run shares the machine with others: it takes `floor((cores - 1) / slots)` workers (`slotSettings`), and a big run (at
// least 50 test files) waits for one of the machine's test slots first (`scripts/test/slots.ts`, the first global setup).
// `MARMEON_TEST_SLOTS=1` gives a run all the cores but one, `0` turns slots and the share off. `VITEST_MAX_WORKERS` replaces the
// share for the other projects; `MARMEON_TEST_PROCESS_WORKERS` (a positive integer) replaces it for the process projects.
// CI takes neither.
const slotWorkers = slotSettings(process.env, availableParallelism()).workers;
const override = process.env.MARMEON_TEST_PROCESS_WORKERS;
if (override !== undefined && !/^[1-9]\d*$/.test(override)) throw new Error(`MARMEON_TEST_PROCESS_WORKERS must be a positive integer, got '${override}'`);
const processWorkers =
  override === undefined ? Math.min(Math.max(1, Math.floor(availableParallelism() / 2)), slotWorkers ?? Infinity) : Number(override);
const starting = processFiles(root, candidates);
const projects = [...groupByServices(serviceFiles(root, candidates), starting)].map(([name, { services, process: starts, files }]) => ({
  extends: true as const,
  test: {
    name,
    include: files,
    env: tripwireEnv(services),
    // The root's global setup runs once per run, not once per project.
    globalSetup: [],
    ...(starts ? { maxWorkers: processWorkers, sequence: { groupOrder: 1 }, testTimeout: 30_000, hookTimeout: 60_000 } : {}),
  },
}));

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
    ...(slotWorkers !== undefined && process.env.VITEST_MAX_WORKERS === undefined ? { maxWorkers: slotWorkers } : {}),
    // A temporary directory per run (TMPDIR for every worker and process), and a red run when a test leaves a `marmeon-*` entry in it.
    // With Postgres or MySQL: drops the test databases the run left behind (this run's `_<tag>_` ones, then those of dead runs of this host, on the server of MARMEON_TEST_PGSQL_URL or the MySQL URL; a run that still lives on this host keeps its own).
    globalSetup: ['scripts/test/slots.ts', 'scripts/test/temp-hygiene.ts', 'scripts/test/ship-docs.ts', 'packages/database/src/__fixtures__/test-databases.ts'],
    projects: [...projects, timing],
  },
});
