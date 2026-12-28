import { expect, it } from 'vitest';
import { queryTypesCost } from './query-types-cost.ts';
import { workspaceTempDir } from './test/temp-dir.js';

// Each ceiling is the count when it was last set, plus a quarter. Raise one for a type that is worth it, or a TypeScript that
// counts otherwise.
const CEILINGS = {
  /** A `Database` over the app's tables as they are (675 517). */
  app: 845_000,
  /** `databaseOf(connections)` over the whole app (704 962). */
  connections: 882_000,
  /** The databases of ten modules (986 113). */
  modules: 1_233_000,
};
/** What `ReadsOf` and `WritesOf` cost: the second count less the first (36 525). */
const HANDLE_CEILING = 46_000;

it('keeps what 500 queries over 200 tables cost the compiler under the ceilings', { timeout: 60_000 }, async () => {
  const cost = await queryTypesCost(workspaceTempDir('marmeon-query-types-'), 200, 500);

  // A handle that became `any` costs next to nothing.
  for (const [root, ceiling] of Object.entries(CEILINGS) as [keyof typeof CEILINGS, number][]) {
    expect.soft(cost[root], root).toBeGreaterThan(ceiling / 2);
    expect.soft(cost[root], root).toBeLessThan(ceiling);
  }

  expect(cost.connections - cost.app).toBeLessThan(HANDLE_CEILING);
});
